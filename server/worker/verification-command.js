/**
 * The provider owns admission and the child group. Only the repository
 * launcher records and confirms the actual command's output and exit.
 *
 * @import { VerificationQueue } from './verification-queue.js'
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
  createVerificationQueue,
  digest,
  privateBytes,
  privateDirectory,
  privateRecord,
  privateSequence,
  savePrivate
} from './verification-queue.js';
import { joinOptions, rerunAlone, wholeSuite } from './verification-rerun.js';
import {
  currentOperationTurn,
  transitionPrCheck
} from './verification-turns.js';

/** @param {()=>void} stop */
export function watchModules(stop) {
  const completed = new Set();
  const timer = setTimeout(stop, 300000);
  return {
    /** @param {string} id */
    complete(id) {
      if (id && !completed.has(id)) {
        completed.add(id);
        timer.refresh();
      }
    },
    close() {
      clearTimeout(timer);
    }
  };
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
 * Name a PR check by what it runs. Reporters decide nothing, and a base whose
 * script is older gives each run a reporter file of its own.
 *
 * @param {string} kind
 * @param {string[]} command
 */
function checkDigest(kind, command) {
  return digest([
    kind,
    joinOptions(command).filter((arg) => !arg.startsWith('--reporter='))
  ]);
}

/**
 * Include ignored and untracked inputs, the installed dependency tree and
 * executable bytes. Never follow an unenumerated link to share a success.
 *
 * @param {string[]} command
 * @param {string} host
 */
function commandInputs(command, host) {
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
  const content = state.copy().digest('hex');
  const tool = command[0].includes(path.sep)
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
  if (!tool) {
    throw new Error('verification tool missing');
  }
  for (const file of [
    process.execPath,
    tool,
    host,
    import.meta.filename,
    path.join(import.meta.dirname, 'verification-reporter.js'),
    path.join(import.meta.dirname, 'verification-rerun.js')
  ]) {
    const real = fs.realpathSync(file);
    state.update(
      JSON.stringify([
        file,
        real,
        fs.statSync(real).mode,
        hash(fs.readFileSync(real))
      ])
    );
  }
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
    '_',
    'SHLVL',
    'PWD'
  ];
  const tree = state.copy().digest('hex');
  state.update(
    JSON.stringify([
      command,
      process.platform,
      process.arch,
      process.versions,
      Object.keys(process.env)
        .sort()
        .filter((key) => !transient.includes(key))
        .map((key) => [key, process.env[key]])
    ])
  );
  return { key: state.digest('hex'), tree, content, shareable };
}

/**
 * A shared execution needs a live consumer even when the first Worker
 * has paused. Only a confirmed link to these exact inputs counts.
 *
 * @param {string} file
 * @param {any} receipt
 */
async function verificationAuthorized(file, receipt) {
  if (!receipt.worker_control) {
    return true;
  }
  const { request } = receipt;
  if (request.obligation !== 'shared-execution') {
    return workerVerificationOwner(request, receipt.worker_control);
  }
  const host = createVerificationQueue();
  for (const name of fs.readdirSync(file + '.consumers')) {
    try {
      const consumer = privateRecord(path.join(file + '.consumers', name));
      if (!consumer || digest(consumer.request_id) !== name) {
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
        return true;
      }
    } catch {
      // Continue checking independent consumers of the same execution.
    }
  }
  return false;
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
  const { request, inputs, output } = receipt;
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
  if (
    receipt.check_inputs &&
    commandInputs(command, receipt.host).tree !== inputs
  ) {
    throw new Error('verification inputs changed before start');
  }
  if (request.kind === 'test') {
    const grant = Number(process.env.VERIFICATION_GRANTED);
    if (Number.isSafeInteger(grant) && grant > 0) {
      workers(command, grant);
    }
  }
  const progress =
    request.stage === 'pre-handoff' &&
    request.kind === 'test' &&
    request.scope === 'full';
  const whole =
    request.kind === 'test' && request.scope === 'full' && wholeSuite(command);
  if (progress || whole) {
    if (!command.some((arg) => /^--reporter(?:=|$)/.test(arg))) {
      command.push('--reporter=default');
    }
    command.push(
      '--reporter=' + path.join(import.meta.dirname, 'verification-reporter.js')
    );
  }
  const fd = fs.openSync(output + '.capture', 'wx', 0o600);
  const captured = createHash('sha256');
  let complete = true;
  /**
   * @param {NodeJS.WriteStream} stream
   * @param {Buffer} bytes
   */
  function record(stream, bytes) {
    stream.write(bytes);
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
  const base_env = { ...process.env };
  for (const key of [
    'VERIFICATION_EXECUTION',
    'VERIFICATION_QUEUE_FILE',
    'VERIFICATION_PR_CONTEXT',
    'VERIFICATION_PR_ADAPTER',
    'VERIFICATION_WARNING_FILE',
    'VERIFICATION_VERDICT_FILE',
    'VERIFICATION_MODULES_FILE'
  ]) {
    delete base_env[key];
  }
  /**
   * Run one process of this check to its end. The full run and every isolated
   * run after it have the same inactivity limit of their own.
   *
   * @param {string[]} argv
   * @param {string} modules_file
   */
  async function phase(argv, modules_file) {
    let timed_out = false;
    let lost = false;
    const child = spawn(argv[0], argv.slice(1), {
      env: whole
        ? { ...base_env, VERIFICATION_MODULES_FILE: modules_file }
        : base_env,
      stdio: ['inherit', 'pipe', 'pipe', progress ? 'pipe' : 'ignore']
    });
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
      createInterface({ input: stream }).on('line', (line) => {
        if (/^[0-9a-f]{64}$/.test(line)) {
          watch.complete(line);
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
    return { code, timed_out, lost };
  }
  const { code, timed_out, lost } = await phase(command, output + '.modules');
  // Only a full run that ended by itself with failed files is judged further.
  // Without a readable isolated result its own exit stays the result.
  const rerun =
    whole && complete && !lost && !timed_out && code === 1
      ? await rerunAlone(
          createVerificationQueue(),
          output,
          async (module, modules_file) => {
            const alone = await phase(
              [
                command[0],
                'run',
                module.file,
                ...(module.project ? ['--project=' + module.project] : []),
                ...command.slice(2)
              ],
              modules_file
            );
            return complete && !alone.lost && !alone.timed_out
              ? alone.code
              : null;
          },
          (line) => record(process.stdout, Buffer.from(line + '\n'))
        ).catch(() => null)
      : null;
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  if (!complete || lost) {
    return 125;
  }
  const exit = timed_out ? 124 : rerun?.passed ? 0 : (code ?? 125);
  if (code !== null || timed_out) {
    savePrivate(output + '.exit', {
      binding: digest(receipt),
      exit,
      hash: captured.digest('hex'),
      ...(rerun ? { rerun: rerun.record } : {})
    });
  }
  return exit;
}

/**
 * Hand a failure that the isolated runs made final to the operation that
 * asked for this check. A lost file only leaves its ordinary retry in place.
 *
 * @param {any} rerun
 */
function reportFinalFailure(rerun) {
  const file = process.env.VERIFICATION_VERDICT_FILE;
  if (!file || rerun?.final !== true) {
    return;
  }
  try {
    savePrivate(file, {
      version: 1,
      target_sha: process.env.REPO_OPS_TARGET_SHA,
      failed: rerun.failed
    });
  } catch {
    // The exit still reports the failure.
  }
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
  return (
    status.state === 'paused' &&
    ['approval', 'owner_gone'].includes(status.reason) &&
    status.child_live === false &&
    !status.void_hold &&
    returned(status)
  );
}

/**
 * The launcher refused this allocation before it opened the command's output,
 * so its exit is not a result of the command.
 *
 * @param {any} receipt
 * @param {any} status
 */
function neverStarted({ output }, status) {
  return (
    status.state === 'finished' &&
    status.exit !== 0 &&
    !fs.existsSync(output + '.capture') &&
    !fs.existsSync(output + '.exit')
  );
}

/**
 * Withdraw a finished run that is unusable only because a tool outside the
 * checkout changed under it. The host alone returns the attempt and holds a
 * repeated fault. Without its answer the attempt stays spent as before.
 *
 * @param {VerificationQueue} host
 * @param {any} receipt
 * @param {any} status
 * @param {ReturnType<typeof commandInputs>} current
 */
async function reportVoid(host, receipt, status, current) {
  const { request, inputs, content } = receipt;
  if (
    !content ||
    current.content !== content ||
    current.tree === inputs ||
    status.state !== 'finished' ||
    status.child_live !== false ||
    status.confirmed_ms ||
    (status.exit !== 0 && !neverStarted(receipt, status))
  ) {
    return;
  }
  try {
    if (await host.supports('void')) {
      await host.call('void', {
        ...request,
        cause: 'tool_version',
        evidence_sha256: digest([inputs, current.tree]),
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
 * @param {VerificationQueue} host
 * @param {any} receipt
 * @param {any} status
 * @param {boolean} replay
 */
async function confirm(host, receipt, status, replay) {
  const { request, output } = receipt;
  const admission = privateRecord(output + '.accepted');
  const late_exit = status.state === 'unknown';
  status = await reconcileExit(host, request, status);
  if (status.state === 'expired') {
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
  if (late_exit && status.exit === 0 && receipt.check_inputs) {
    const current = commandInputs(receipt.command, host.path);
    if (current.key !== receipt.environment) {
      await reportVoid(host, receipt, status, current);
      return 125;
    }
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
      if (receipt.check_inputs) {
        const current = commandInputs(receipt.command, host.path);
        if (current.key !== receipt.environment) {
          await reportVoid(host, receipt, status, current);
          return 125;
        }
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
    return true;
  }
  if (status.child_live !== false) {
    throw new Error('shared child unconfirmed');
  }
  if (status.state === 'finished') {
    if (status.exit !== 0) {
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
    (status.state === 'paused' &&
      status.reason === 'owner_gone' &&
      status.attempts === 0)
  ) {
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
    const refunded = withdrawn(status);
    if (
      status.child_live !== false ||
      (!refunded &&
        !['finished', 'cancelled', 'expired'].includes(status.state))
    ) {
      throw new Error('shared attempt outcome unconfirmed');
    }
    if (!counted.has(status.ticket)) {
      counted.add(status.ticket);
      attempts += status.attempts;
    }
    if (i === prior.generation) {
      failed = !refunded && (status.state !== 'finished' || status.exit !== 0);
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
 * @param {string} shared
 * @param {string} name
 * @param {any} status
 * @param {{script:string,kind:string,command:string[],requested:number}} options
 */
async function shareCheck(host, receipt, shared, name, status, options) {
  const { request } = receipt;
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
  const supervise = async () =>
    (await managedCommand({
      ...options,
      file: execution_file,
      supervisor: { subscribers, consumer: request }
    })) ?? 125;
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
        if (
          status.reason !== 'yielded' ||
          (!request.worker_round &&
            !isDeepStrictEqual(privateRecord(link + '.confirmed'), relation))
        ) {
          return 125;
        }
        exit = await observe(host, source);
        if (request.worker_round) {
          await checkSharedResult(host, request, original, exit);
        }
        return exit;
      }
      exit = withdrawn(await host.call('status', execution))
        ? await supervise()
        : await observe(host, source, request);
    }
    if (exit === 125) {
      const ended = await host.call('status', execution).catch(() => null);
      if (ended?.state === 'paused' && returned(ended)) {
        // The host returned the execution to its consumers. A yield would
        // bind this one to a result that does not exist.
        return exit;
      }
    }
    const consumer = await host.call('status', request);
    if (
      consumer.state !== 'waiting' ||
      consumer.ticket !== status.ticket ||
      commandInputs(receipt.command, host.path).key !== receipt.environment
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
 * @param {{script:string,kind:string,command:string[],requested:number,file:string,supervisor?:{subscribers:string,consumer:any}}} input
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
      adopted.checks[kind]?.check === checkDigest(kind, command)
    ) {
      console.log('verification: reusing the confirmed result: ' + kind);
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
      scope: kind === 'test' ? 'full' : 'short',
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
          request.worker_repair.command_sha256 !==
            commandDigest([
              process.execPath,
              script,
              'managed-child',
              ...command
            ])))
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
  const inputs = suite
    ? commandInputs(command, host.path)
    : {
        key: digest([kind, command, requested, process.version]),
        tree: null,
        content: null,
        shareable: false
      };
  const identity = digest([
    request.owner,
    request.candidate,
    request.stage,
    request.kind,
    request.scope,
    request.worktree,
    request.obligation,
    request.turn,
    inputs.key,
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
    return 125;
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
    const rebind =
      operation &&
      prior.state === 'paused' &&
      ['turn_lost', 'candidate_unconfirmed', 'owner_gone'].includes(
        prior.reason
      );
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
        (prior.reason === 'turn_lost' ||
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
      prior = operation
        ? await transitionPrCheck(host, 'retarget', request, prior)
        : await host.call('retarget', request);
    }
    name = receiptName(prior.generation);
    if (
      prior.state === 'paused' &&
      (['owner_gone', 'approval'].includes(prior.reason) ||
        (progress && prior.reason === 'candidate_unconfirmed')) &&
      !prior.child_live
    ) {
      const bound = privateRecord(name + '.json');
      if (bound && bound.identity !== identity) {
        // Other inputs cannot take over this receipt. Resuming first would
        // leave its ticket waiting for a command that nobody starts.
        return 125;
      }
      prior = operation
        ? await transitionPrCheck(host, 'resume', request, prior)
        : supervisor
          ? // Only this call names the new supervisor. Its consumers are bound
            // to the request as recorded, and one of them may resume it first.
            await host
              .call('resume', { ...request, owner_pid: process.pid })
              .catch(() => host.call('status', original))
          : await host.call('resume', request);
    }
  }
  const record = {
    request,
    identity,
    ...(worker_control ? { worker_control } : {}),
    command,
    inputs: inputs.tree,
    content: inputs.content,
    environment: inputs.key,
    check_inputs: suite,
    output: name + '-' + randomUUID(),
    pid: process.pid,
    host: host.path,
    operation
  };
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
  const status = await host.call('submit', request).catch(async () => {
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
  if (shared) {
    return shareCheck(host, receipt, shared, name, status, {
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
    if (
      live ||
      !savePrivate(name + '.resume-' + receipt.pid, { pid: process.pid }, true)
    ) {
      return observe(host, name + '.json');
    }
    receipt.pid = process.pid;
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
  const leased = [process.execPath, script, 'managed-child', ...command];
  if (operation) {
    // A later turn asks the host about exactly what this one ran.
    savePrivate(root + '.command', {
      command_sha256: commandDigest(leased),
      check: checkDigest(kind, command),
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
      void host.call('cancel', supervisor?.consumer || request).catch(() => {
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
    const ended = await host.call('status', request);
    if (suite && (ended.exit === 0 || neverStarted(receipt, ended))) {
      const current = commandInputs(command, host.path);
      if (current.key !== inputs.key) {
        await reportVoid(host, receipt, ended, current);
        return 125;
      }
    }
    exit = await confirm(host, receipt, ended, false);
    return exit;
  } finally {
    await handoff?.finish(exit);
  }
}
