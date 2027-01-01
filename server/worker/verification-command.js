/**
 * The provider owns admission and the child group. Only the repository
 * launcher records and confirms the actual command's output and exit.
 *
 * @import { VerificationQueue } from './verification-queue.js'
 * @typedef {{file:string,project:string,finished:number,last:string|null}} UnfinishedModule
 * @typedef {{limit_seconds:number,granted:number|null,unfinished:UnfinishedModule[]|null}} StoppedCheck
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { inspectProcess } from './process-controller.js';
import { groupMembers } from './repo-operation-runner-watchdog.js';
import {
  offerVerification,
  workerVerificationOwner
} from './verification-handoff.js';
import {
  APPROVAL_MISSING,
  createVerificationQueue,
  digest,
  privateBytes,
  privateDirectory,
  privateRecord,
  privateSequence,
  savePrivate
} from './verification-queue.js';
import {
  IDLE_MS,
  createSeats,
  discardProgress,
  effectiveScope,
  joinOptions,
  judgeSuite,
  oneLine,
  reportFinalFailure,
  reportModules,
  serialCommand,
  wholeSuite
} from './verification-rerun.js';
import {
  awaitsPerson,
  currentOperationTurn,
  transitionPrCheck
} from './verification-turns.js';

/** @param {()=>void} stop */
export function watchModules(stop) {
  // A null entry remembers a completed file without retaining all its tests.
  /** @type {Map<string, {file:string,project:string,ids:Set<string>,last:string|null}|null>} */
  const modules = new Map();
  const timer = setTimeout(stop, IDLE_MS);
  return {
    /** @param {string} line */
    receive(line) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const { type, file, project, id, name } = event ?? {};
      if (
        typeof file !== 'string' ||
        !file ||
        path.isAbsolute(file) ||
        typeof project !== 'string' ||
        !['queued', 'test', 'end'].includes(type) ||
        (type === 'test' &&
          (typeof id !== 'string' || !id || typeof name !== 'string'))
      ) {
        return;
      }
      const key = JSON.stringify([project, file]);
      const previous = modules.get(key);
      if (previous === null) {
        return;
      }
      if (type === 'end') {
        modules.set(key, null);
      } else {
        const active = previous ?? {
          file,
          project,
          ids: new Set(),
          last: null
        };
        modules.set(key, active);
        if (type === 'queued' || active.ids.has(id)) {
          return;
        }
        active.ids.add(id);
        active.last = name;
      }
      timer.refresh();
    },
    /** @returns {UnfinishedModule[]|null} null until a file has been observed. */
    unfinished() {
      if (!modules.size) {
        return null;
      }
      /** @type {UnfinishedModule[]} */
      const files = [];
      for (const active of modules.values()) {
        if (active) {
          const { file, project, ids, last } = active;
          files.push({ file, project, finished: ids.size, last });
        }
      }
      return files;
    },
    close() {
      clearTimeout(timer);
    }
  };
}

/** @param {StoppedCheck} stopped */
function stopLine({ limit_seconds, granted, unfinished }) {
  const workers = granted === 1 ? '1 worker' : `${granted ?? '?'} workers`;
  const files = unfinished?.map(({ file, project, finished, last }) => {
    const prefix = project ? '[' + project + '] ' : '';
    const detail = last === null ? '' : ', last: ' + last;
    return oneLine(`${prefix}${file} (${finished} finished${detail})`);
  });
  return (
    `verification: stopped after ${limit_seconds}s without a finished test (${workers}): ` +
    (files ? files.join(', ') || '없음' : '확인하지 못함')
  );
}

/** @param {Buffer} bytes */
function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Match receipt_store.digest(argv), including Python's ASCII escaping.
 *
 * @param {string[]} command
 */
function commandDigest(command) {
  const argv = command.map((arg) =>
    JSON.stringify(arg).replace(
      /[\u007f-\uffff]/g,
      (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
    )
  );
  return hash(Buffer.from('[[' + argv.join(', ') + ']]'));
}

/**
 * Identify one program file, or give null when it cannot be read.
 *
 * @param {string|undefined} file
 */
function programVersion(file) {
  try {
    const real = fs.realpathSync(String(file));
    return digest([
      file,
      real,
      fs.statSync(real).mode,
      hash(fs.readFileSync(real))
    ]);
  } catch {
    return null;
  }
}

/**
 * Identify the programs that run a check. One that lies inside the checkout
 * is part of the candidate too, and there its change counts first.
 *
 * @param {string[]} command
 * @returns {Record<string,string|null>}
 */
function toolVersions(command) {
  const program = command[0].includes(path.sep)
    ? path.resolve(command[0])
    : process.env.PATH?.split(path.delimiter)
        .map((dir) => path.resolve(dir, command[0]))
        .find((file) => {
          try {
            fs.accessSync(file, fs.constants.X_OK);
            return fs.statSync(file).isFile();
          } catch {
            return false;
          }
        });
  const checkers = [
    import.meta.filename,
    path.join(import.meta.dirname, 'verification-reporter.js'),
    path.join(import.meta.dirname, 'verification-seats.js'),
    path.join(import.meta.dirname, 'verification-seat-pool.js'),
    path.join(import.meta.dirname, 'verification-rerun.js')
  ].map(programVersion);
  return {
    node: programVersion(process.execPath),
    command: programVersion(program),
    checker: checkers.includes(null) ? null : digest(checkers)
  };
}

/**
 * A tool that can no longer be read counts as changed.
 *
 * @param {Record<string,string|null>} before
 * @param {Record<string,string|null>} after
 */
function changedTools(before, after) {
  return Object.keys(before).filter(
    (kind) => after[kind] === null || after[kind] !== before[kind]
  );
}

/**
 * Identify the candidate by its commit, every file of its checkout and the
 * command that checks it. Include ignored and untracked files and the
 * installed dependency tree. Never follow an unenumerated link to share a
 * success.
 *
 * @param {string[]} command
 */
function candidateContent(command) {
  const root = process.cwd();
  const state = createHash('sha256');
  if (fs.existsSync(path.join(root, '.git'))) {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    if (!/^[0-9a-f]{40}$/.test(head)) {
      throw new Error('unconfirmed verification head');
    }
    state.update(head);
  }
  let shareable = true;
  /** @param {string} file */
  function visit(file) {
    const stat = fs.lstatSync(file);
    state.update(JSON.stringify([file, stat.mode]));
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (
          (file === root &&
            ['.git', '.worktrees', '.beads', '.dolt', '.bdui'].includes(
              name
            )) ||
          (file === path.join(root, 'node_modules') &&
            ['.vite', '.vite-temp'].includes(name))
        ) {
          continue;
        }
        visit(path.join(file, name));
      }
    } else if (stat.isFile()) {
      state.update(hash(fs.readFileSync(file)));
    } else if (stat.isSymbolicLink()) {
      state.update(fs.readlinkSync(file));
      try {
        if (!fs.realpathSync(file).startsWith(root + path.sep)) {
          shareable = false;
        }
      } catch {
        shareable = false;
      }
    } else {
      shareable = false;
    }
  }
  visit(root);
  state.update(JSON.stringify(command));
  return { content: state.digest('hex'), shareable };
}

/**
 * Only another request's success needs every input to match, down to the
 * environment and the common runner's own program. The same request is
 * recognized by its candidate alone, so a missing tool only means that no run
 * can be prepared, and an unread common runner only that nothing is shared.
 *
 * @param {string[]} command
 * @param {string} host
 */
function commandInputs(command, host) {
  const tools = toolVersions(command);
  const host_version = programVersion(host);
  const { content, shareable } = candidateContent(command);
  // The shell's logical PWD can differ from the physical cwd after exec
  // (notably /var versus /private/var). The physical root is already bound.
  const transient = [
    'VERIFICATION_QUEUE_FILE',
    'VERIFICATION_RUN_ID',
    'VERIFICATION_REQUEST_ID',
    'VERIFICATION_GRANTED',
    'VERIFICATION_MODE',
    'VERIFICATION_EXECUTION',
    'VERIFICATION_ATTEMPT_ID',
    'VERIFICATION_BEAD_ID',
    'VERIFICATION_DEADLINE_MS',
    'VERIFICATION_PARENT',
    'VERIFICATION_WARNING_FILE',
    'VERIFICATION_VERDICT_FILE',
    'VERIFICATION_MODULES_FILE',
    'VERIFICATION_RESUBMIT_ID',
    '_',
    'SHLVL',
    'PWD'
  ];
  const key = digest([
    content,
    tools,
    host_version,
    process.platform,
    process.arch,
    process.versions,
    Object.keys(process.env)
      .sort()
      .filter((name) => !transient.includes(name))
      .map((name) => [name, process.env[name]])
  ]);
  return {
    key,
    content,
    tools,
    shareable: shareable && host_version !== null,
    runnable: !Object.values(tools).includes(null)
  };
}

/**
 * Preparing a run needs what the run will start with. Reading the result of
 * an admitted request does not.
 *
 * @param {{runnable:boolean}} inputs
 */
function requireRunnable({ runnable }) {
  if (!runnable) {
    throw new Error('verification run cannot be prepared');
  }
}

/**
 * A checkout that cannot be read is not the admitted candidate either.
 *
 * @param {any} receipt
 */
function contentKept(receipt) {
  try {
    return candidateContent(receipt.command).content === receipt.content;
  } catch {
    return false;
  }
}

/**
 * A written limit can be the user's own, so it allows no second run.
 *
 * @param {any} request
 */
function repeatable({ obligation, attempt_limit }) {
  return obligation === 'automatic' && (attempt_limit ?? null) === null;
}

/**
 * A shared execution needs a live consumer even when the first Worker
 * has paused. Only a confirmed link to these exact inputs counts. A second
 * run also needs an owner whose own request allows one.
 *
 * @param {string} file
 * @param {any} receipt
 * @param {boolean} [again]
 */
async function verificationAuthorized(file, receipt, again = false) {
  const { request, worker_control } = receipt;
  if (request.obligation !== 'shared-execution') {
    return (
      (!again || repeatable(request)) &&
      (!worker_control || workerVerificationOwner(request, worker_control))
    );
  }
  if (!again && !worker_control) {
    return true;
  }
  const host = createVerificationQueue();
  for (const name of fs.readdirSync(file + '.consumers')) {
    try {
      const consumer = privateRecord(path.join(file + '.consumers', name));
      if (
        !consumer ||
        digest(consumer.request_id) !== name ||
        (again && !repeatable(consumer))
      ) {
        continue;
      }
      const status = await host.call('status', consumer);
      if (
        status.state !== 'waiting' ||
        status.candidate !== request.candidate
      ) {
        continue;
      }
      const base = path.join(
        host.directory,
        name + (status.generation === 1 ? '' : '-' + status.generation)
      );
      const record = privateRecord(base + '.json');
      const relation = privateRecord(base + '.link');
      if (
        record &&
        relation?.source === file &&
        relation.ticket === status.ticket &&
        relation.inputs === receipt.environment &&
        relation.execution === digest(request) &&
        relation.consumer === digest(record) &&
        isDeepStrictEqual(record.request, consumer) &&
        (!record.worker_control ||
          (await workerVerificationOwner(consumer, record.worker_control)))
      ) {
        // The owner lookup reads the issue and takes time. A consumer that
        // left meanwhile no longer asks for this execution.
        const latest = await host.call('status', consumer);
        if (
          latest.state === 'waiting' &&
          latest.ticket === status.ticket &&
          latest.generation === status.generation
        ) {
          return true;
        }
      }
    } catch {
      // Continue checking independent consumers of the same execution.
    }
  }
  return false;
}

/**
 * Whether every process an ended run started is gone. One may still be
 * exiting, so give it a moment.
 */
async function processesEnded() {
  for (const wait of [0, 100, 200, 400, 800]) {
    await delay(wait);
    const members = groupMembers(process.pid);
    if (!members.length) {
      // The listing itself runs in this group. Without it nothing was seen.
      return false;
    }
    if (
      members.every(({ pid, started_at }) => {
        const seen = inspectProcess(pid);
        return seen.ok && (!seen.alive || seen.started_at !== started_at);
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Read right before a second run what the first one was started on. The host
 * watches the execution only at intervals, and anything unconfirmed leaves
 * the first run without a result. It never watches the process that owns a
 * running check. It names that process for a Worker request, and any other
 * one is in the request this run was prepared with.
 *
 * @param {string} file
 * @param {any} receipt
 */
async function mayRunAgain(file, receipt) {
  const { request, output } = receipt;
  if (process.env.HERMES_CRON_SESSION || !(await processesEnded())) {
    return false;
  }
  try {
    if (!(await verificationAuthorized(file, receipt, true))) {
      return false;
    }
    const host = createVerificationQueue();
    if (request.turn) {
      const turn = await host.call('status', request.turn);
      if (
        turn.state !== 'held' ||
        turn.cancelled ||
        turn.fence !== request.turn.fence
      ) {
        return false;
      }
    }
    const admission = privateRecord(output + '.accepted');
    // The consumers just confirmed above own a shared execution.
    const direct = request.obligation !== 'shared-execution';
    const inspected = direct && !!request.worker_repair;
    if (direct && !inspected) {
      const { owner_pid } = privateRecord(file.replace(/\.json$/, '.request'));
      const owner = inspectProcess(owner_pid);
      if (!owner.ok || !owner.alive) {
        return false;
      }
    }
    const status = await host.call(
      'status',
      inspected ? { ...request, inspect_worker: true } : request
    );
    return (
      (!inspected || status.owner_alive === true) &&
      status.state === 'running' &&
      !status.cancelled &&
      status.ticket === admission?.ticket &&
      status.generation === admission.generation &&
      status.attempts === admission.attempts + 1 &&
      (status.deadline_ms ?? Infinity) > Date.now()
    );
  } catch {
    return false;
  }
}

/**
 * @param {string} file
 * @param {string[]} command
 * @param {(argv:string[],grant:number)=>number} workers
 */
export async function executeLeased(file, command, workers) {
  const receipt = privateRecord(file);
  if (!receipt || !isDeepStrictEqual(command, receipt.command)) {
    throw new Error('verification command changed');
  }
  const { request, output } = receipt;
  if (!(await verificationAuthorized(file, receipt))) {
    throw new Error('worker_owner_unconfirmed');
  }
  if (receipt.operation) {
    const { checkout, tree, token } = receipt.operation;
    if (
      !(await currentOperationTurn(receipt.operation, checkout, token.head_sha))
    ) {
      throw new Error('PR landing turn expired');
    }
    process.chdir(checkout);
    const options = { encoding: /** @type {const} */ ('utf8'), timeout: 10000 };
    if (
      execFileSync('git', ['write-tree'], options).trim() !== tree ||
      execFileSync(
        'git',
        ['diff', '--no-ext-diff', '--name-only'],
        options
      ).trim()
    ) {
      throw new Error('PR verification checkout changed');
    }
  }
  // The tools may differ from the admitted ones. The run is then judged by
  // those it starts with.
  let tools = receipt.check_inputs ? toolVersions(receipt.command) : null;
  if (tools && (Object.values(tools).includes(null) || !contentKept(receipt))) {
    throw new Error('verification inputs changed before start');
  }
  const scope = effectiveScope(request.kind, command, request.scope);
  const grant = Number(process.env.VERIFICATION_GRANTED);
  const granted = Number.isSafeInteger(grant) && grant > 0 ? grant : null;
  let requested = 1;
  if (request.kind === 'test' && granted !== null) {
    requested = workers(command, granted);
  }
  const progress =
    request.stage === 'pre-handoff' &&
    request.kind === 'test' &&
    scope === 'full';
  const whole =
    request.kind === 'test' && scope === 'full' && wholeSuite(command);
  const seats = await createSeats(command, requested);
  if (progress || whole || seats) {
    reportModules(command);
  }
  const fd = fs.openSync(output + '.capture', 'wx', 0o600);
  const captured = createHash('sha256');
  let complete = true;
  let at_line_start = true;
  /**
   * @param {NodeJS.WriteStream} stream
   * @param {Buffer} bytes
   */
  function record(stream, bytes) {
    stream.write(bytes);
    at_line_start = bytes.at(-1) === 10;
    try {
      if (fs.writeSync(fd, bytes) !== bytes.length) {
        complete = false;
      }
      captured.update(bytes);
    } catch {
      complete = false;
    }
  }
  // Keep the launcher in the host's recorded group and alive to persist
  // the timeout. A late, reused PID cannot authorize a KILL.
  function stopMembers() {
    for (const member of groupMembers(process.pid)) {
      const observed = inspectProcess(member.pid);
      if (
        observed.ok &&
        observed.alive &&
        observed.pgid === process.pid &&
        observed.started_at === member.started_at
      ) {
        try {
          process.kill(member.pid, 'SIGKILL');
        } catch {
          // Only the provider's final group observation settles a race.
        }
      }
    }
  }
  const unwatched =
    (whole || seats) && !progress ? discardProgress() : 'ignore';
  const base_env = { ...process.env };
  for (const key of [
    'VERIFICATION_EXECUTION',
    'VERIFICATION_QUEUE_FILE',
    'VERIFICATION_PR_CONTEXT',
    'VERIFICATION_PR_ADAPTER',
    'VERIFICATION_WARNING_FILE',
    'VERIFICATION_VERDICT_FILE',
    'VERIFICATION_MODULES_FILE',
    'VERIFICATION_SEATS',
    'VERIFICATION_RESUBMIT_ID'
  ]) {
    delete base_env[key];
  }
  /**
   * Run one process of this check to its end. Every full run and every
   * isolated run after it have the same inactivity limit of their own.
   *
   * @param {string[]} argv
   * @param {string} modules_file
   * @param {boolean} [first]
   * @param {string} [cwd]
   */
  async function phase(argv, modules_file, first = false, cwd) {
    let timed_out = false;
    let lost = false;
    const pool = first ? seats : null;
    const serial = !first && seats?.active;
    const actual = serial ? serialCommand(argv) : argv;
    const child = spawn(actual[0], actual.slice(1), {
      cwd,
      env: {
        ...base_env,
        ...(cwd ? { PWD: cwd } : {}),
        ...(whole ? { VERIFICATION_MODULES_FILE: modules_file } : {}),
        ...(pool ? { VERIFICATION_SEATS: String(requested) } : {}),
        ...(serial ? { VITEST_MAX_WORKERS: '1' } : {})
      },
      stdio: [
        'inherit',
        'pipe',
        'pipe',
        progress ? 'pipe' : unwatched,
        pool ? 'pipe' : 'ignore'
      ]
    });
    pool?.attach(child, whole, receipt.check_inputs);
    /** @type {NodeJS.Timeout|undefined} */
    let escalation;
    /** @type {NodeJS.Timeout|undefined} */
    let cleanup;
    /** @type {()=>void} */
    let abandon;
    /** @type {Promise<number|null>} */
    const closed = new Promise((resolve) => {
      abandon = () => {
        lost = true;
        for (const stream of child.stdio) {
          stream?.destroy();
        }
        child.unref();
        resolve(null);
      };
      child.once('error', () => {
        lost = true;
      });
      child.once('close', resolve);
    });
    const watch = progress
      ? watchModules(() => {
          timed_out = true;
          seats?.stop();
          try {
            process.once('SIGTERM', () => {});
            process.kill(-process.pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
          escalation = setTimeout(() => {
            stopMembers();
            child.kill('SIGKILL');
            cleanup = setTimeout(abandon, 2000);
          }, 2000);
        })
      : null;
    if (watch) {
      const stream = /** @type {import('node:stream').Readable} */ (
        child.stdio[3]
      );
      const lines = createInterface({ input: stream });
      lines.on('error', () => lines.close());
      lines.on('line', (line) => {
        if (!timed_out) {
          watch.receive(line);
        }
      });
    }
    child.stdout?.on('data', (bytes) => record(process.stdout, bytes));
    child.stderr?.on('data', (bytes) => record(process.stderr, bytes));
    const code = await closed;
    clearTimeout(escalation);
    clearTimeout(cleanup);
    if (timed_out) {
      stopMembers();
    }
    watch?.close();
    if (pool) {
      await pool.finishFiles();
    }
    /** @type {StoppedCheck|undefined} */
    let stopped;
    if (timed_out && watch) {
      try {
        stopped = {
          limit_seconds: 300,
          granted: seats?.grant ?? granted,
          unfinished: watch.unfinished()
        };
        say((at_line_start ? '' : '\n') + stopLine(stopped));
      } catch {
        // Diagnostics are optional even when the watchdog ended this phase.
      }
    }
    return { code, timed_out, lost, stopped };
  }
  /** @param {string} line */
  function say(line) {
    record(process.stdout, Buffer.from(line + '\n'));
  }
  /**
   * Whether the output file still holds every recorded byte. A write to an
   * open file succeeds even after someone deleted or cut it.
   */
  function captureKept() {
    try {
      fs.fsyncSync(fd);
      return (
        hash(privateBytes(output + '.capture')) ===
        captured.copy().digest('hex')
      );
    } catch {
      return false;
    }
  }
  /**
   * Run the whole command once and judge the files that failed in it.
   *
   * @param {string} base - Where this run leaves its per-file results
   */
  async function fullRun(base) {
    const first = base === output;
    const { code, timed_out, lost, stopped } = await phase(
      command,
      base + '.modules',
      first
    );
    // Only a full run that ended by itself is judged further. Without a
    // readable isolated result its own exit stays the result.
    const rerun =
      whole && complete && !lost && !timed_out && !seats?.lost
        ? await judgeSuite(
            command,
            base,
            code,
            async (argv, modules_file, cwd) => {
              if (first && seats && !(await seats.begin('alone'))) {
                return null;
              }
              const alone = await phase(argv, modules_file, false, cwd);
              return complete && !alone.lost && !alone.timed_out
                ? alone.code
                : null;
            },
            say,
            request.base_sha && (request.turn || request.worker_round)
              ? { base_sha: request.base_sha, deadline_ms: request.deadline_ms }
              : undefined
          ).catch(() => null)
        : null;
    if (first) {
      await seats?.finish('alone');
    }
    return {
      ended: !lost && !seats?.lost && (code !== null || timed_out),
      exit: timed_out ? 124 : rerun?.passed ? 0 : (code ?? 125),
      stopped,
      rerun
    };
  }
  /** @type {Set<string>} */
  const changed = new Set(tools ? changedTools(receipt.tools, tools) : []);
  let run = await fullRun(output);
  // Every later reader takes the state of the tools from this record. The exit
  // stays the command's own, so the host and the record keep agreeing on it.
  /** @type {Record<string,unknown>} */
  let judged = {};
  for (let runs = 1; tools; runs++) {
    const after = toolVersions(receipt.command);
    const drift = changedTools(tools, after);
    drift.forEach((kind) => changed.add(kind));
    const passed = complete && run.ended && run.exit === 0;
    const content_kept = contentKept(receipt);
    const tool_void = passed && content_kept && drift.length > 0;
    judged = {
      runs,
      changed_tools: [...changed].sort(),
      admitted_tools:
        passed && !drift.length && !changedTools(receipt.tools, tools).length,
      tool_void,
      content_kept
    };
    if (!tool_void || runs > 1) {
      break;
    }
    if (!captureKept()) {
      complete = false;
      break;
    }
    if (!(await mayRunAgain(file, receipt))) {
      break;
    }
    if (seats && !(await seats.begin('recheck'))) {
      break;
    }
    // Those answers took time. The second run is judged by what is there when
    // it starts, not by what the first one left.
    if (!contentKept(receipt)) {
      judged = { ...judged, tool_void: false, content_kept: false };
      break;
    }
    const next = toolVersions(receipt.command);
    if (Object.values(next).includes(null)) {
      break;
    }
    changedTools(after, next).forEach((kind) => changed.add(kind));
    say(
      'verification: rerunning in full, tools changed during the run: ' +
        drift.join(',')
    );
    tools = next;
    run = await fullRun(output + '.recheck');
  }
  await seats?.finish('recheck');
  if (typeof unwatched === 'number') {
    fs.closeSync(unwatched);
  }
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  if (!complete || !run.ended || seats?.lost) {
    return 125;
  }
  savePrivate(output + '.exit', {
    binding: digest(receipt),
    exit: run.exit,
    hash: captured.digest('hex'),
    ...(run.stopped ? { stopped: run.stopped } : {}),
    ...(run.rerun ? { rerun: run.rerun.record } : {}),
    ...judged
  });
  return run.exit;
}

/**
 * The host returned an execution of this round because it never held. Its
 * output says nothing about the round and must not block the next one.
 *
 * @param {any} status
 */
function returned(status) {
  return !!status.voided?.some(
    (/** @type {any} */ run) => run.generation === status.generation
  );
}

/**
 * The shared execution can be prepared again under its own ticket. A repeated
 * fault stays held until the host has new evidence.
 *
 * @param {any} status
 */
function withdrawn(status) {
  if (
    status.state !== 'paused' ||
    status.child_live !== false ||
    status.void_hold
  ) {
    return false;
  }
  if (returned(status)) {
    return ['approval', 'owner_gone'].includes(status.reason);
  }
  return (
    ['candidate_unconfirmed', 'owner_gone'].includes(status.reason) &&
    status.attempts === 0 &&
    status.started_ms == null &&
    status.runner_active === false
  );
}

/**
 * Withdraw a finished run whose own record says that only its tools changed
 * under it. The host alone returns the attempt and holds a repeated fault.
 * Without its answer the attempt stays spent as before.
 *
 * @param {VerificationQueue} host
 * @param {any} request
 * @param {any} status
 * @param {any} evidence
 */
async function reportVoid(host, request, status, evidence) {
  if (status.confirmed_ms) {
    return;
  }
  try {
    if (await host.supports('void')) {
      await host.call('void', {
        ...request,
        cause: 'tool_version',
        evidence_sha256: digest(evidence),
        generation: status.generation,
        started_ms: status.started_ms
      });
    }
  } catch {
    // The run stays unusable whether or not its attempt was returned.
  }
}

/**
 * @param {VerificationQueue} host
 * @param {any} request
 * @param {any} status
 */
async function reconcileExit(host, request, status) {
  // The host can record the leader's exit while the last member of its
  // group is still exiting, or lose its own runner before that exit. Observe
  // only that attempt, without a new lease.
  const pending = () =>
    status.state === 'unknown' &&
    ['child_live', 'exit_missing'].includes(status.reason);
  const until = Math.min(Date.now() + 2000, status.deadline_ms ?? Infinity);
  for (const wait of [100, 200, 400, 800]) {
    if (!pending() || status.child_live !== true || Date.now() + wait > until) {
      break;
    }
    await delay(wait);
    const next = await host.call('status', request);
    if (
      next.ticket !== status.ticket ||
      next.generation !== status.generation ||
      next.attempts !== status.attempts ||
      next.started_ms !== status.started_ms
    ) {
      return status;
    }
    status = next;
  }
  if (pending() && status.child_live === false) {
    // A sibling can settle the same exit between status and reconcile.
    return host
      .call('reconcile', request)
      .catch(() => host.call('status', request));
  }
  return status;
}

/**
 * Only the candidate is compared with what it is now. Whether the tools of a
 * run held is in the record that run left, so a reader with other tools or
 * another environment recovers the same result.
 *
 * @param {VerificationQueue} host
 * @param {any} receipt
 * @param {any} status
 * @param {boolean} replay
 */
async function confirm(host, receipt, status, replay) {
  const { request, output } = receipt;
  const admission = privateRecord(output + '.accepted');
  status = await reconcileExit(host, request, status);
  if (status.state === 'expired' || awaitsPerson(status)) {
    return 124;
  }
  if (
    !admission ||
    admission.ticket !== status.ticket ||
    admission.generation !== status.generation ||
    admission.attempts + 1 !== status.attempts ||
    admission.accepted_ms !== status.accepted_ms ||
    status.state !== 'finished' ||
    status.child_live !== false ||
    !Number.isInteger(status.exit) ||
    status.attempts < 1 ||
    !Number.isSafeInteger(status.started_ms) ||
    status.started_ms < status.accepted_ms ||
    !Number.isSafeInteger(status.finished_ms) ||
    status.finished_ms < status.started_ms
  ) {
    return 125;
  }
  if (status.exit === 0 && receipt.check_inputs && !contentKept(receipt)) {
    return 125;
  }
  const evidence = privateRecord(output + '.exit');
  const capture = privateBytes(output + '.capture');
  if (
    !evidence ||
    evidence.binding !== digest(receipt) ||
    evidence.exit !== status.exit ||
    evidence.hash !== hash(capture)
  ) {
    return 125;
  }
  if (evidence.tool_void) {
    await reportVoid(host, request, status, evidence);
    return 125;
  }
  if (
    evidence.content_kept === false &&
    (status.exit === 0 || request.obligation === 'shared-execution')
  ) {
    return 125;
  }
  const result = await host.call(
    'result',
    request.worker_round
      ? { ...request, capture_sha256: evidence.hash }
      : request
  );
  if (
    result.state !== 'finished' ||
    result.child_live !== false ||
    result.ticket !== status.ticket ||
    result.generation !== status.generation ||
    result.exit !== status.exit ||
    result.finished_ms !== status.finished_ms ||
    result.started_ms !== status.started_ms ||
    !Number.isSafeInteger(result.confirmed_ms) ||
    result.confirmed_ms < result.finished_ms
  ) {
    return 125;
  }
  if (replay) {
    process.stdout.write(capture);
  }
  if (result.exit !== 0) {
    reportFinalFailure(evidence.rerun);
  }
  return result.exit;
}

/**
 * Waiters have their own tickets. The execution ticket is private to this
 * supervisor so cancelling even the first waiter cannot cancel a sibling.
 *
 * @param {VerificationQueue} host
 * @param {string} file
 * @param {any} [consumer]
 */
async function observe(host, file, consumer) {
  const { request } = privateRecord(file);
  for (;;) {
    const status = await host.call('status', request);
    if (consumer && (await host.call('status', consumer)).state !== 'waiting') {
      return 125;
    }
    // Whoever prepares a returned execution again names its next output.
    const receipt = privateRecord(file);
    if (!['ready', 'running', 'waiting'].includes(status.state)) {
      if (receipt.check_inputs && status.exit !== 0 && !contentKept(receipt)) {
        return 125;
      }
      return confirm(host, receipt, status, true);
    }
    if (status.state === 'waiting') {
      try {
        process.kill(receipt.pid, 0);
      } catch {
        return 125;
      }
    }
    await delay(
      Math.max(
        100,
        Math.min(5000, (status.next_check_ms ?? Date.now() + 1000) - Date.now())
      )
    );
  }
}

/**
 * @param {VerificationQueue} host
 * @param {any} execution
 */
async function reusableSource(host, execution) {
  const source = path.join(
    host.directory,
    digest(execution.request_id) + '.json'
  );
  const record = privateRecord(source);
  if (!record || !privateRecord(record.output + '.accepted')) {
    // The command is spawned only after both records were durably written.
    try {
      process.kill(execution.owner_pid, 0);
      return true;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') {
        return false;
      }
      throw error;
    }
  }
  if (digest(record.request) !== digest(execution)) {
    throw new Error('shared source mismatch');
  }
  // A new request takes over only what ran with everything it asks for.
  const same_environment = record.run_environment === record.environment;
  let status = await host.call('status', execution);
  if (status.cancelled && status.state === 'running') {
    // Cancellation is asynchronous. Until the old group has settled it
    // is neither a source for this consumer nor permission to start again.
    for (let i = 0; i < 4 && status.state === 'running'; i++) {
      await delay(750);
      status = await host.call('status', execution);
    }
  }
  status = await reconcileExit(host, execution, status);
  if (
    !status.cancelled &&
    ['waiting', 'ready', 'running'].includes(status.state)
  ) {
    return same_environment;
  }
  if (status.child_live !== false) {
    throw new Error('shared child unconfirmed');
  }
  if (status.state === 'finished') {
    if (
      status.exit !== 0 ||
      !same_environment ||
      !privateRecord(record.output + '.exit')?.admitted_tools
    ) {
      return false;
    }
    try {
      return (await confirm(host, record, status, false)) === 0;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }
  if (withdrawn(status)) {
    // The host starts a round's execution only for the consumer that reserved
    // it. Without that consumer nobody can prepare this one again.
    return (
      !execution.worker_round ||
      (
        await host.call('status', {
          version: 1,
          request_id: execution.worker_repair.request_id,
          owner: execution.owner
        })
      ).state === 'waiting'
    );
  }
  if (
    ['cancelled', 'expired'].includes(status.state) ||
    ((awaitsPerson(status) ||
      (status.state === 'paused' && status.reason === 'owner_gone')) &&
      status.attempts === 0)
  ) {
    // A new request has a wait of its own and never opens a held one.
    return false;
  }
  throw new Error('shared outcome unconfirmed');
}

/**
 * Consumer tickets do not launch a child. Charge their linked physical
 * attempts across candidate changes before asking the host to retarget.
 *
 * @param {VerificationQueue} host
 * @param {string} root
 * @param {any} prior
 */
async function sharedBudget(host, root, prior) {
  let attempts = prior.attempts;
  let failed = !!prior.exit;
  /** @type {Set<number>} */
  const counted = new Set();
  for (let i = 1; i <= prior.generation; i++) {
    const name = root + (i === 1 ? '' : '-' + i);
    const link = privateRecord(name + '.link');
    if (!link) {
      continue;
    }
    const record = privateRecord(name + '.json');
    const original = privateRecord(link.source);
    if (
      !record ||
      !original ||
      link.consumer !== digest(record) ||
      link.execution !== digest(original.request) ||
      link.ticket !== prior.ticket ||
      original.request.candidate !== record.request.candidate ||
      original.environment !== record.environment
    ) {
      throw new Error('shared attempt binding missing');
    }
    const status = await host.call('status', original.request);
    const unspent = withdrawn(status) || awaitsPerson(status);
    if (
      status.child_live !== false ||
      (!unspent && !['finished', 'cancelled', 'expired'].includes(status.state))
    ) {
      throw new Error('shared attempt outcome unconfirmed');
    }
    if (!counted.has(status.ticket)) {
      counted.add(status.ticket);
      attempts += status.attempts;
    }
    if (i === prior.generation) {
      failed = !unspent && (status.state !== 'finished' || status.exit !== 0);
    }
  }
  return { attempts, failed };
}

/**
 * @param {VerificationQueue} host
 * @param {any} execution
 * @param {any} request
 */
function subscribe(host, execution, request) {
  const subscribers = privateDirectory(
    path.join(host.directory, digest(execution.request_id) + '.json.consumers')
  );
  savePrivate(
    path.join(subscribers, digest(request.request_id)),
    request,
    true
  );
  return subscribers;
}

/**
 * @param {VerificationQueue} host
 * @param {any} receipt
 * @param {string} name
 * @param {any} status
 * @param {any} inputs - What this process reads now
 * @param {{script:string,kind:string,command:string[],requested:number}} options
 */
async function shareCheck(host, receipt, name, status, inputs, options) {
  const { request, shared } = receipt;
  if (
    !['waiting', 'paused'].includes(status.state) ||
    (request.worker_round
      ? status.started_ms != null
      : status.attempts !== 0) ||
    (status.state === 'paused' && status.reason !== 'yielded')
  ) {
    return 125;
  }
  const proposed = {
    ...request,
    owner_pid: process.pid,
    request_id: randomUUID(),
    handoff: false,
    obligation: 'shared-execution'
  };
  const link = name + '.link';
  const prior = privateRecord(link);
  if (!prior) {
    requireRunnable(inputs);
  }
  const { history, files, file: next } = privateSequence(shared);
  // An existing consumer always follows the first execution it attached
  // to, even after a different request has replaced the shared source.
  let execution = prior
    ? history.find((item) => digest(item) === prior.execution)
    : history.at(-1);
  let first = false;
  let execution_file = files[history.indexOf(execution)] ?? next;
  if (!prior && (!execution || !(await reusableSource(host, execution)))) {
    execution_file = next;
    first = savePrivate(next, proposed, true);
    execution = first ? proposed : privateRecord(next);
  }
  if (
    execution?.obligation !== 'shared-execution' ||
    execution.candidate !== request.candidate ||
    execution.stage !== request.stage ||
    execution.scope !== request.scope ||
    execution.turn
  ) {
    return 125;
  }
  const source = path.join(
    host.directory,
    digest(execution.request_id) + '.json'
  );
  const relation = {
    source,
    consumer: digest(receipt),
    execution: digest(execution),
    ticket: status.ticket,
    inputs: receipt.environment
  };
  if (prior && !isDeepStrictEqual(prior, relation)) {
    return 125;
  }
  if (!prior && !savePrivate(link, relation, true)) {
    return 125;
  }
  const subscribers = subscribe(host, execution, request);
  const handoff = offerVerification(host, request, status, name + '.json');
  let exit = 125;
  const supervise = async () => {
    requireRunnable(inputs);
    return (
      (await managedCommand({
        ...options,
        file: execution_file,
        supervisor: { subscribers, consumer: receipt, inputs }
      })) ?? 125
    );
  };
  try {
    if (first) {
      exit = await supervise();
    } else {
      let original = privateRecord(source);
      while (!original || !privateRecord(original.output + '.accepted')) {
        if (execution.owner_pid === process.pid) {
          return 125;
        }
        if ((await host.call('status', request)).state !== 'waiting') {
          return 125;
        }
        try {
          process.kill(execution.owner_pid, 0);
        } catch {
          return 125;
        }
        await delay(200);
        original = privateRecord(source);
      }
      if (
        original.environment !== receipt.environment ||
        digest(original.request) !== relation.execution
      ) {
        return 125;
      }
      if (status.state === 'paused') {
        exit = await observe(host, source);
        if (request.worker_round) {
          await checkSharedResult(host, request, original, exit);
        } else if (
          exit === 0 &&
          !isDeepStrictEqual(privateRecord(link + '.confirmed'), relation)
        ) {
          // Only a success needs the mark its consumer left. A failure is the
          // original one however often this request reads it.
          exit = 125;
        }
        return exit;
      }
      const current = await host.call('status', execution);
      exit =
        withdrawn(current) ||
        (awaitsPerson(current) && process.env.VERIFICATION_RESUBMIT_ID)
          ? await supervise()
          : await observe(host, source, request);
    }
    if (exit === 124 || exit === 125) {
      const ended = await host.call('status', execution).catch(() => null);
      if (
        ended?.state === 'paused' &&
        (returned(ended) || withdrawn(ended) || awaitsPerson(ended))
      ) {
        // The host returned the execution to its consumers, or never ran it. A
        // yield would bind this one to a result that does not exist.
        return exit;
      }
    }
    const consumer = await host.call('status', request);
    if (
      consumer.state !== 'waiting' ||
      consumer.ticket !== status.ticket ||
      !contentKept(receipt)
    ) {
      exit = 125;
      return exit;
    }
    // The original journal must remain explicit that this ticket did not
    // run. A verified local link carries the originating result instead.
    const stopped = await host.call('yield', request);
    if (
      stopped.state !== 'paused' ||
      stopped.reason !== 'yielded' ||
      stopped.attempts !== status.attempts ||
      stopped.ticket !== status.ticket
    ) {
      exit = 125;
      return exit;
    }
    if (exit === 0) {
      savePrivate(link + '.confirmed', relation);
    }
    if (request.worker_round) {
      await checkSharedResult(host, request, privateRecord(source), exit);
    }
    return exit;
  } finally {
    await handoff?.finish(exit);
  }
}

/**
 * @param {VerificationQueue} host
 * @param {any} request
 * @param {any} source
 * @param {number} exit
 */
async function checkSharedResult(host, request, source, exit) {
  const result = await host.call('result', {
    ...request,
    include_shared: true
  });
  const original = result.shared_result;
  if (
    !original ||
    original.exit !== exit ||
    original.state !== 'finished' ||
    original.candidate !== request.candidate ||
    original.capture_sha256 !==
      hash(privateBytes(source.output + '.capture')) ||
    !Number.isSafeInteger(original.confirmed_ms) ||
    result.child_live
  ) {
    throw new Error('unconfirmed shared round');
  }
}

/**
 * @param {VerificationQueue} host
 * @param {string} subscribers
 * @param {any} execution
 */
function monitorConsumers(host, subscribers, execution) {
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) {
      return;
    }
    checking = true;
    try {
      const files = fs.readdirSync(subscribers);
      for (const file of files) {
        const consumer = privateRecord(path.join(subscribers, file));
        if (
          !consumer ||
          (await host.call('status', consumer)).state === 'waiting'
        ) {
          return;
        }
      }
      // A sibling may have registered while these status reads were in
      // flight. Its ticket must also be checked before cancelling the child.
      if (fs.readdirSync(subscribers).some((file) => !files.includes(file))) {
        return;
      }
      clearInterval(timer);
      await host.call('cancel', execution);
    } catch {
      // Unknown subscribers cannot authorize cancellation.
    } finally {
      checking = false;
    }
  }, 1000);
  timer.unref();
  return timer;
}

/**
 * Replay only the original test output that feeds the PR notification.
 * The host already counted those items when the run finished.
 *
 * @param {string} directory
 * @param {any} operation
 */
function replayWarnings(directory, { reference, token }) {
  try {
    const { generation, fence } = reference.adopted.checks.test;
    const request_id = reference.request_id + '/test';
    const name =
      digest(request_id) +
      (generation === 1 ? '' : '-' + generation) +
      '-fence-' +
      fence;
    const receipt = privateRecord(path.join(directory, name + '.json'));
    const request = receipt?.request;
    if (
      !request ||
      request.request_id !== request_id ||
      request.owner !== token.owner ||
      request.turn?.fence !== fence ||
      request.candidate !== token.candidate ||
      request.base_sha !== token.base_sha
    ) {
      throw new Error('warning receipt mismatch');
    }
    const evidence = privateRecord(receipt.output + '.exit');
    const lines = evidence?.rerun?.warnings;
    if (
      evidence?.binding !== digest(receipt) ||
      evidence.exit !== 0 ||
      !Array.isArray(lines) ||
      !lines.every(
        (line) =>
          typeof line === 'string' &&
          /^(?:warnings: |warning: (?:baseline|retried|advisory): )/.test(
            line
          ) &&
          !/[\r\n]/.test(line)
      )
    ) {
      throw new Error('warning evidence missing');
    }
    for (const line of lines) {
      console.log(line);
    }
  } catch {
    console.log('verification: warn: warning items unavailable');
  }
}

/**
 * @param {{script:string,kind:string,command:string[],requested:number,file:string,supervisor?:{subscribers:string,consumer:any,inputs:any}}} input
 * @returns {Promise<number|null>}
 */
export async function managedCommand({
  script,
  kind,
  command,
  requested,
  file,
  supervisor
}) {
  const host = createVerificationQueue();
  const operation = process.env.VERIFICATION_PR_CONTEXT
    ? privateRecord(process.env.VERIFICATION_PR_CONTEXT)
    : null;
  if (
    process.env.VERIFICATION_PR_CONTEXT !== undefined &&
    (!operation || file)
  ) {
    throw new Error('missing or conflicting operation binding');
  }
  let request = file ? privateRecord(file) : null;
  const leased = [process.execPath, script, 'managed-child', ...command];
  if (operation) {
    const { token, checkout } = operation;
    if (
      fs.realpathSync(checkout) !== process.cwd() ||
      !process.env.VERIFICATION_REQUEST_ID ||
      token.workspace !== 'beads-ui' ||
      token.route !== 'pr' ||
      process.env.VERIFICATION_PR_CONTEXT !==
        path.join(
          host.directory,
          'operation-' +
            digest(process.env.VERIFICATION_REQUEST_ID.replace(/\/retry$/, ''))
        ) ||
      process.env.REPO_OPS_TARGET_SHA !== token.head_sha ||
      process.env.REPO_OPS_TARGET_BASE !== token.branch ||
      (operation.priority_required && !(await host.supports('priority')))
    ) {
      throw new Error('PR verification context mismatch');
    }
    const adopted = operation.reference?.adopted;
    if (
      adopted?.fence === token.fence &&
      adopted.candidate === token.candidate &&
      adopted.base_sha === token.base_sha &&
      adopted.checks[kind]?.command_sha256 === commandDigest(leased)
    ) {
      console.log('verification: reusing the confirmed result: ' + kind);
      if (kind === 'test') {
        replayWarnings(host.directory, operation);
      }
      return 0;
    }
    // Queue from the stable owner worktree. The leased adapter enters the
    // detached squash only after validating the pinned tree and live fence.
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: token.worktree,
      encoding: 'utf8',
      timeout: 10000
    }).trim();
    request = {
      version: 1,
      workspace: 'beads-ui',
      owner: token.owner,
      owner_pid: process.pid,
      route: 'check',
      stage: 'repo-ops-' + kind,
      request_id: process.env.VERIFICATION_REQUEST_ID + '/' + kind,
      kind,
      scope: effectiveScope(kind, command, 'full'),
      bead_id: token.bead_id,
      attempt_id: process.env.VERIFICATION_ATTEMPT_ID,
      turn: { ...token, head },
      worktree: token.worktree,
      candidate: token.candidate,
      base_sha: token.base_sha,
      remote: token.remote,
      branch: token.branch
    };
  }
  if (
    !request ||
    request.version !== 1 ||
    ![request.owner, request.request_id, request.stage, request.worktree].every(
      (value) =>
        typeof value === 'string' &&
        value.trim() &&
        !/[\r\n\0]/.test(value) &&
        value.length <= 4096
    ) ||
    !Number.isSafeInteger(request.owner_pid) ||
    request.owner_pid <= 1 ||
    !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(request.candidate) ||
    (request.obligation === 'shared-execution' && !supervisor) ||
    (request.stage === 'pre-handoff' &&
      (kind !== 'test' || request.scope !== 'full')) ||
    request.workspace !== 'beads-ui' ||
    request.route !== 'check' ||
    request.kind !== kind ||
    !['short', 'full'].includes(request.scope) ||
    (!operation && fs.realpathSync(request.worktree) !== process.cwd()) ||
    (request.turn &&
      (request.turn.version !== 1 ||
        !Number.isSafeInteger(request.turn.fence) ||
        request.turn.fence < 1 ||
        request.turn.candidate !== request.candidate ||
        request.turn.base_sha !== request.base_sha)) ||
    (process.env.VERIFICATION_ATTEMPT_ID &&
      request.attempt_id !== process.env.VERIFICATION_ATTEMPT_ID) ||
    (process.env.VERIFICATION_BEAD_ID &&
      request.bead_id !== process.env.VERIFICATION_BEAD_ID)
  ) {
    throw new Error('verification request mismatch');
  }
  const suite =
    kind === 'test' &&
    request.scope === 'full' &&
    request.stage === 'pre-handoff';
  const options = joinOptions(command.slice(2));
  if (
    suite &&
    (command[0] !== 'vitest' ||
      command[1] !== 'run' ||
      options.some(
        (arg) =>
          !/^--(?:reporter=(?:dot|default|verbose)|max(?:Workers|-workers)=[1-9]\d*%?|no-file-parallelism)$/.test(
            arg
          )
      ))
  ) {
    throw new Error('invalid final verification command');
  }
  const dir = host.directory;
  const root = path.join(dir, digest(request.request_id));
  const progress = request.worker_repair?.progress_version === 1;
  const shared_command =
    progress && request.worker_repair.command_sha256 === commandDigest(command);
  // A direct session names no Worker attempt. Its private approval, which the
  // host reads at the first submission, is what shows who owns the check.
  const session =
    progress &&
    request.worker_repair.authority === 'session' &&
    request.attempt_id === undefined;
  const owned = session
    ? !process.env.BDUI_ATTEMPT_ID &&
      !process.env.BDUI_WORKER_DECISION &&
      /^[0-9a-f]{64}$/.test(request.worker_repair.approval)
    : request.worker_repair?.authority === undefined &&
      process.env.BDUI_WORKER_DECISION === '1' &&
      !!request.attempt_id &&
      !!process.env.BDUI_ATTEMPT_ID &&
      (request.attempt_id === process.env.BDUI_ATTEMPT_ID ||
        request.attempt_id === process.env.BDUI_WORKER_ORIGINAL_ATTEMPT) &&
      request.bead_id === process.env.WORKFLOW_BEAD_ID;
  if (
    (request.worker_round !== undefined ||
      request.worker_repair?.progress_version !== undefined) &&
    (!progress ||
      !suite ||
      !owned ||
      !Number.isSafeInteger(request.worker_round) ||
      request.worker_round < 1 ||
      (shared_command
        ? !!request.turn
        : supervisor ||
          request.worker_repair.command_sha256 !== commandDigest(leased)))
  ) {
    return 125;
  }
  const binding = {
    owner: request.owner,
    stage: request.stage,
    scope: request.scope,
    kind,
    worktree: request.worktree,
    bead_id: request.bead_id ?? null,
    turn: request.turn?.request_id ?? null,
    target: request.remote ?? null,
    branch: request.branch ?? null,
    obligation: request.obligation ?? null,
    ...(progress
      ? {
          worker_repair: request.worker_repair,
          attempt_id: request.attempt_id ?? null,
          attempt_limit: request.attempt_limit ?? null
        }
      : {})
  };
  const saved = privateRecord(root + '.binding');
  if (saved && !isDeepStrictEqual(saved, binding)) {
    return 125;
  }
  const worker_control = operation
    ? undefined
    : process.env.BDUI_SESSION_CONTROL;
  if (
    worker_control &&
    !saved &&
    !supervisor &&
    !(await workerVerificationOwner(request, worker_control))
  ) {
    throw new Error('worker_owner_unconfirmed');
  }
  const needed = session ? 'session_progress' : progress ? 'progress' : 'run';
  if (!(await host.supports(needed))) {
    if (
      progress ||
      saved ||
      supervisor ||
      request.turn ||
      request.accepted_ms ||
      request.ticket
    ) {
      throw new Error('managed verification cannot fall back');
    }
    return null;
  }
  privateDirectory(dir);
  if (
    !saved &&
    !savePrivate(root + '.binding', binding, true) &&
    !isDeepStrictEqual(privateRecord(root + '.binding'), binding)
  ) {
    return 125;
  }
  const deadline = Math.min(
    request.deadline_ms ?? Infinity,
    Number(process.env.VERIFICATION_DEADLINE_MS ?? Infinity)
  );
  if (deadline !== Infinity) {
    if (!Number.isSafeInteger(deadline)) {
      return 125;
    }
    request.deadline_ms = deadline;
  }
  const automatic =
    suite &&
    request.obligation === 'automatic' &&
    !request.turn &&
    !process.env.HERMES_CRON_SESSION;
  const inputs =
    supervisor?.inputs ??
    (suite
      ? commandInputs(command, host.path)
      : {
          key: digest([kind, command, requested, process.version]),
          tools: null,
          content: null,
          shareable: false,
          runnable: true
        });
  const identity = digest([
    request.owner,
    request.candidate,
    request.stage,
    request.kind,
    request.scope,
    request.worktree,
    request.obligation,
    request.turn,
    inputs.content ?? inputs.key,
    requested,
    script
  ]);
  const shared =
    automatic && inputs.shareable && (!progress || shared_command)
      ? path.join(
          dir,
          'shared-' +
            digest([
              request.candidate,
              inputs.key,
              requested,
              script,
              ...(progress
                ? [
                    request.remote,
                    request.branch,
                    request.base_sha,
                    request.worker_round,
                    ...(request.worker_round > 1 ? [request.request_id] : [])
                  ]
                : [])
            ])
        )
      : null;
  if (shared_command && !shared && !supervisor) {
    // The host starts this command only as a shared execution.
    inputs.runnable = false;
  }
  const original = {
    version: 1,
    request_id: request.request_id,
    owner: request.owner
  };
  /** @param {number} generation */
  const receiptName = (generation) =>
    root +
    (generation === 1 ? '' : '-' + generation) +
    (request.turn ? '-fence-' + request.turn.fence : '');
  // The host opens a held check for a person's own answer, and once for each.
  // This one passes it on and never makes one up.
  const resubmit_id = operation
    ? operation.reference?.resubmit_id
    : process.env.VERIFICATION_RESUBMIT_ID;
  let name = receiptName(1);
  if (saved || (progress && !supervisor)) {
    // The workflow helper has already admitted the consumer, including any
    // pre-start retarget. Inspect its current round before selecting a file.
    // A shared execution has one round of its own and never a successor.
    const rounds = progress && !supervisor;
    let prior = await host.call(
      'status',
      rounds
        ? {
            ...original,
            // A resumed check must prove its checkout and original landing turn.
            worktree: request.worktree,
            bead_id: request.bead_id,
            branch: request.branch,
            turn: request.turn,
            worker_repair: request.worker_repair,
            attempt_id: request.attempt_id,
            worker_round: request.worker_round,
            attempt_limit: request.attempt_limit,
            inspect_worker: true,
            obligation: request.obligation
          }
        : original
    );
    const successor = rounds && request.worker_round === prior.generation + 1;
    if (rounds && !successor && request.worker_round !== prior.generation) {
      return 125;
    }
    if (awaitsPerson(prior) && !resubmit_id) {
      return 124;
    }
    const rebind =
      operation &&
      prior.state === 'paused' &&
      [
        'turn_lost',
        'candidate_unconfirmed',
        'owner_gone',
        'seat_wait'
      ].includes(prior.reason);
    if (operation) {
      if (
        operation.reference?.tickets?.[kind] &&
        operation.reference.tickets[kind] !== prior.ticket
      ) {
        return 125;
      }
      request.attempt_limit = prior.attempt_limit;
      request.previous_candidate = prior.candidate;
      if (prior.deadline_ms) {
        request.deadline_ms = Math.min(deadline, prior.deadline_ms);
      }
    }
    if (
      successor ||
      prior.candidate !== request.candidate ||
      rebind ||
      (request.turn &&
        prior.state === 'paused' &&
        (['turn_lost', 'seat_wait'].includes(prior.reason) ||
          (progress &&
            prior.reason === 'candidate_unconfirmed' &&
            prior.turn_fence !== request.turn.fence)))
    ) {
      const budget = progress
        ? {
            attempts: prior.used_attempts,
            failed: !!prior.exit || prior.shared_yield
          }
        : request.obligation === 'automatic' && !request.turn
          ? await sharedBudget(host, root, prior)
          : { attempts: prior.attempts, failed: !!prior.exit };
      if (
        request.previous_candidate !== prior.candidate ||
        prior.child_live ||
        !['paused', 'finished'].includes(prior.state) ||
        (prior.attempt_limit !== null &&
          budget.attempts >= prior.attempt_limit) ||
        (progress &&
          (prior.cancelled ||
            prior.runner_active ||
            (budget.failed && prior.repair_generation !== prior.generation))) ||
        (budget.failed && request.approved !== true)
      ) {
        return 125;
      }
      requireRunnable(inputs);
      prior = operation
        ? await transitionPrCheck(host, 'retarget', request, prior)
        : await host.call('retarget', request);
    }
    name = receiptName(prior.generation);
    if (
      prior.state === 'paused' &&
      (['owner_gone', 'approval', 'seat_wait'].includes(prior.reason) ||
        (progress && prior.reason === 'candidate_unconfirmed')) &&
      !prior.child_live
    ) {
      const bound = privateRecord(name + '.json');
      if (bound && bound.identity !== identity) {
        // Another candidate cannot take over this receipt. Resuming first
        // would leave its ticket waiting for a command that nobody starts.
        return 125;
      }
      if (!bound?.shared || !privateRecord(name + '.link')) {
        // A linked consumer only goes on to read the execution it joined.
        requireRunnable(inputs);
      }
      const held = awaitsPerson(prior);
      // Kept out of the request, which is saved and sent again.
      const resume = held ? { ...request, resubmit_id } : request;
      prior = operation
        ? await transitionPrCheck(host, 'resume', resume, prior)
        : supervisor
          ? // Only this call names the new supervisor. Its consumers are bound
            // to the request as recorded, and one of them may resume it first.
            await host
              .call('resume', { ...resume, owner_pid: process.pid })
              .catch(() => host.call('status', original))
          : await host.call('resume', resume).catch((error) => {
              if (held) {
                return host.call('status', original);
              }
              throw error;
            });
      if (awaitsPerson(prior)) {
        // The answer was already used. Only another one opens the wait.
        return 124;
      }
    }
  }
  // A shared execution is admitted with what its first consumer read, so that
  // both receipts name the same inputs even if a tool changed in between.
  const { content, tools, environment } = supervisor?.consumer ?? {
    ...inputs,
    environment: inputs.key
  };
  const record = {
    request,
    identity,
    ...(worker_control ? { worker_control } : {}),
    command,
    content,
    tools,
    environment,
    run_environment: inputs.key,
    shared,
    check_inputs: suite,
    output: name + '-' + randomUUID(),
    pid: process.pid,
    host: host.path,
    operation
  };
  if (!privateRecord(name + '.json')) {
    requireRunnable(inputs);
  }
  const fresh = savePrivate(name + '.json', record, true);
  const receipt = fresh ? record : privateRecord(name + '.json');
  if (receipt?.identity !== identity) {
    return 125;
  }
  if (shared && fresh) {
    // Announce the join before the host publishes this consumer's waiting
    // ticket. An unacknowledged join cannot authorize a cancellation.
    const current = privateSequence(shared).history.at(-1);
    if (current) {
      subscribe(host, current, request);
    }
  }
  // Reading a result again must not admit a request that nobody can run.
  const action = inputs.runnable ? 'submit' : 'status';
  const status = await host.call(action, request).catch(async (error) => {
    if (supervisor && session && error.cause === APPROVAL_MISSING) {
      // This host does not carry the session approval over to the shared
      // execution. The direct command is the approved request itself.
      console.error(
        'verification-resources: approve the direct command instead: ' +
          JSON.stringify(leased)
      );
    }
    // Only a lost acknowledgement of our already-bound, identical request
    // can be recovered. A mismatched submission never launches a command.
    if (!fresh) {
      throw new Error('verification submission conflict');
    }
    return host.call('status', request);
  });
  if (status.state === 'expired' || deadline <= Date.now()) {
    return 124;
  }
  if (receipt.shared) {
    // A process that reads this request again can have other tools or another
    // environment. It still follows the sequence the request first joined.
    return shareCheck(host, receipt, name, status, inputs, {
      script,
      kind,
      command,
      requested
    });
  }
  const admission = {
    ticket: status.ticket,
    generation: status.generation,
    attempts: status.attempts,
    accepted_ms: status.accepted_ms
  };
  if (!fresh && status.state === 'waiting' && !status.child_live) {
    let live = true;
    try {
      process.kill(receipt.pid, 0);
    } catch (error) {
      live = /** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH';
    }
    if (!live) {
      requireRunnable(inputs);
    }
    if (
      live ||
      !savePrivate(name + '.resume-' + receipt.pid, { pid: process.pid }, true)
    ) {
      return observe(host, name + '.json');
    }
    receipt.pid = process.pid;
    receipt.run_environment = inputs.key;
    if (returned(status)) {
      // Keep what the lost run left. Its files belong to no result, and this
      // run writes beside them.
      receipt.output = name + '-' + randomUUID();
      savePrivate(receipt.output + '.accepted', admission, true);
    }
    savePrivate(name + '.json', receipt);
  }
  if (status.state !== 'waiting') {
    return observe(host, name + '.json');
  }
  savePrivate(receipt.output + '.accepted', admission, true);
  savePrivate(name + '.request', request);
  if (operation) {
    // A later turn asks the host about exactly what this one ran.
    savePrivate(root + '.command', {
      command_sha256: commandDigest(leased),
      fence: request.turn.fence
    });
  }
  const args = [
    'run',
    '--workspace',
    'beads-ui',
    '--kind',
    kind,
    '--scope',
    request.scope,
    '--run-id',
    (process.env.VERIFICATION_RUN_ID || digest(request.request_id)) +
      '/' +
      kind,
    '--request-id',
    request.request_id,
    '--requested',
    String(requested),
    '--queue-file',
    name + '.request',
    '--',
    ...leased
  ];
  const handoff = suite
    ? offerVerification(host, request, status, name + '.json')
    : null;
  const child = spawn(host.path, args, {
    cwd: request.worktree,
    // A terminal interrupt belongs to its consumer. The shared executor
    // remains awaited and is cancelled only after all subscribers leave.
    detached: !!supervisor,
    stdio: 'inherit',
    env: { ...process.env, VERIFICATION_EXECUTION: name + '.json' }
  });
  const consumers = supervisor
    ? monitorConsumers(host, supervisor.subscribers, request)
    : null;
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGHUP', 'SIGTERM'])) {
    process.once(signal, () => {
      void host
        .call('cancel', supervisor?.consumer.request ?? request)
        .catch(() => {
          if (!supervisor) {
            child.kill(signal);
          }
        });
    });
  }
  await new Promise((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  if (consumers) {
    clearInterval(consumers);
  }
  let exit = 125;
  try {
    exit = await confirm(
      host,
      receipt,
      await host.call('status', request),
      false
    );
    return exit;
  } finally {
    await handoff?.finish(exit);
  }
}
