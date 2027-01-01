/**
 * Judge the files that failed in one normally finished full Vitest run by
 * running each of them alone, once, inside the same execution.
 *
 * @import { ChildProcess } from 'node:child_process'
 * @import { VerificationSeats } from './verification-seats.js'
 * @typedef {{file:string,project:string,state:string,errors?:{test:string,message:string,diff?:string,expected?:string,actual?:string}[]}} ModuleResult
 * @typedef {{full:ModuleResult,alone:ModuleResult}} Failure
 * @typedef {{base_sha:string,deadline_ms?:number,root?:string}} BaseCheck
 * @typedef {(argv:string[],modules_file:string,cwd?:string)=>Promise<number|null>} Isolate
 * @typedef {{digest:string,files:{file:string,error:string}[]}} RunFailure
 * @typedef {{version:number,failed:string[],retried:string[],baseline:string[],warnings:string[],final:boolean,run_failures?:{full:RunFailure,alone:RunFailure}}} RerunRecord
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { failureHead } from './failure-class.js';
import {
  createVerificationQueue,
  privateDirectory,
  privateRecord,
  savePrivate
} from './verification-queue.js';

export { createSeats } from './verification-seats.js';

// The common runner marks an item it saw this often in its recorded week.
const REPEATED = 3;
export const IDLE_MS = 300000;
const execute = promisify(execFile);
export const ADVISORY = 'warning: advisory: ';

// Keep option arity aligned with priority.effective_scope in the host.
const VALUES = new Set([
  '--config',
  '-c',
  '--root',
  '--project',
  '--pool',
  '--reporter',
  '--maxWorkers',
  '--minWorkers',
  '--max-workers',
  '--min-workers',
  '--environment',
  '--dir',
  '--mode',
  '--testTimeout',
  '--outputFile',
  '--retry',
  '--exclude',
  '--coverage.provider'
]);

/**
 * Classify the original argv, before adding reporters or capping workers.
 *
 * @param {string} kind
 * @param {string[]} command
 * @param {string} [declared]
 */
export function effectiveScope(kind, command, declared = 'short') {
  if (kind !== 'test') {
    return 'short';
  }
  let [tool, ...args] = command;
  tool = path.basename(tool);
  while (args.length) {
    if (
      ['bash', 'sh', 'python', 'python3', 'node', 'npx'].includes(tool) &&
      !args[0].startsWith('-')
    ) {
      tool = path.basename(args[0]);
      args = args.slice(1);
    } else if (
      tool === 'run-verification.js' &&
      args.length > 1 &&
      ['leased-test', 'managed-child'].includes(args[0])
    ) {
      tool = path.basename(args[1]);
      args = args.slice(2);
    } else {
      break;
    }
  }
  if (
    tool === 'tsc' ||
    (tool === 'npm' && args[0] === 'run' && ['tsc', 'build'].includes(args[1]))
  ) {
    return 'short';
  }
  if (tool === 'verify' || tool === 'run-tests.sh') {
    return (args.length === 1 && args[0] === 'bd-release-guard') ||
      args.some((arg) => /\.(py|sh)$/.test(arg))
      ? 'short'
      : 'full';
  }
  if (tool === 'npm' && args[0] === 'test') {
    tool = 'vitest';
    args = args.slice(1);
  }
  if (tool !== 'vitest' && tool !== 'vitest.mjs') {
    return declared;
  }
  for (let i = 0; i < args.length; i++) {
    if (VALUES.has(args[i])) {
      i++;
    } else if (args[i] !== 'run' && !args[i].startsWith('-')) {
      return 'short';
    }
  }
  return 'full';
}

/**
 * Join an option with its separate value so one rule reads both forms.
 *
 * @param {string[]} options
 */
export function joinOptions(options) {
  const joined = [...options];
  for (let i = 0; i < joined.length; i++) {
    if (/^--(?:maxWorkers|max-workers|reporter)$/.test(joined[i])) {
      joined[i] += '=' + joined.splice(i + 1, 1)[0];
    }
  }
  return joined;
}

/** @param {string[]} command */
export function serialCommand(command) {
  const serial = [...command];
  for (let i = 2; i < serial.length && serial[i] !== '--'; i++) {
    if (/^--(?:maxWorkers|max-workers)$/.test(serial[i])) {
      serial[++i] = '1';
    } else {
      serial[i] = serial[i].replace(
        /^(--(?:maxWorkers|max-workers))=.*/,
        '$1=1'
      );
    }
  }
  return serial;
}

/**
 * Only a run without a file or name filter reports on every file.
 *
 * @param {string[]} command
 */
export function wholeSuite(command) {
  return (
    command[0] === 'vitest' &&
    command[1] === 'run' &&
    joinOptions(command.slice(2)).every((arg) =>
      /^--(?:reporter=.+|max(?:Workers|-workers)=[1-9]\d*%?|no-file-parallelism)$/.test(
        arg
      )
    )
  );
}

/**
 * Add the reporter that leaves the result of each file, beside the caller's
 * own reporters.
 *
 * @param {string[]} command
 */
export function reportModules(command) {
  const end = command.indexOf('--');
  const options = command.slice(0, end === -1 ? undefined : end);
  command.splice(
    options.length,
    0,
    ...(options.some((arg) => /^--reporter(?:=|$)/.test(arg))
      ? []
      : ['--reporter=default']),
    '--reporter=' + path.join(import.meta.dirname, 'verification-reporter.js')
  );
}

/**
 * Open a progress channel nobody reads. Node leaves an ignored descriptor
 * above stderr closed, so the reporter would write into an unrelated one.
 */
export function discardProgress() {
  return fs.openSync(os.devNull, 'w');
}

/**
 * Read what the reporter left at the end of one run. A file without its own
 * result makes the whole record unusable.
 *
 * @param {string} file
 * @returns {{reason:string,errors:number,modules:ModuleResult[],advisories?:string[]}|null}
 */
function runRecord(file) {
  try {
    const record = privateRecord(file);
    if (
      record?.version !== 1 ||
      !Array.isArray(record.modules) ||
      record.modules.length !== record.total ||
      !record.modules.every(
        (/** @type {any} */ module) =>
          typeof module?.file === 'string' &&
          path.isAbsolute(module.file) &&
          typeof module.project === 'string' &&
          ['passed', 'skipped', 'failed'].includes(module.state)
      )
    ) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

/** @param {ReturnType<typeof runRecord>} record */
function failedModules(record) {
  if (record?.reason !== 'failed' || record.errors !== 0) {
    return [];
  }
  const failed = record.modules.filter(({ state }) => state === 'failed');
  return failed.length < record.modules.length
    ? failed.sort((a, b) => (a.file < b.file ? -1 : 1))
    : [];
}

/** @param {ReturnType<typeof runRecord>} record */
function advisoryLines(record) {
  return Array.isArray(record?.advisories)
    ? record.advisories.filter(
        (line) => typeof line === 'string' && line.startsWith(ADVISORY)
      )
    : [];
}

/**
 * The result of one file from its isolated run, or null when that run cannot
 * tell.
 *
 * @param {string} file
 * @param {ModuleResult} module
 * @param {number|null} code
 */
function aloneResult(file, module, code) {
  const record = runRecord(file);
  const [only] = record?.modules ?? [];
  // An error outside the tests says nothing about the file itself.
  if (
    record?.modules.length !== 1 ||
    record.errors !== 0 ||
    only.file !== module.file ||
    only.project !== module.project
  ) {
    return null;
  }
  const expected = code === 0 ? 'passed' : code === 1 ? 'failed' : null;
  return record.reason === expected && only.state === expected ? only : null;
}

/** @param {string} value */
export function oneLine(value) {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
}

/**
 * @param {{file:string}} module
 * @param {string} [root]
 */
export function label({ file }, root = process.cwd()) {
  return oneLine(path.relative(root, file));
}

/** @param {ModuleResult} module */
function namedErrors({ errors }) {
  return Array.isArray(errors)
    ? errors
        .filter(
          (error) =>
            typeof error?.test === 'string' && typeof error.message === 'string'
        )
        .map(({ test, message }) => ({
          test,
          line: (test ? test + ': ' : '') + failureHead(message)
        }))
    : [];
}

/**
 * Describe how the files that failed alone failed in each run, so that equal
 * digests mean the same failure happened twice. A test that failed only beside
 * other files says nothing about the isolated failure.
 *
 * @param {Failure[]} failed
 * @param {string} root
 * @returns {{full:RunFailure,alone:RunFailure}|undefined} undefined when a file
 * left no error of its own.
 */
function runFailures(failed, root) {
  const files = failed.map(({ full, alone }) => {
    const errors = namedErrors(alone);
    const tests = new Set(errors.map(({ test }) => test));
    return {
      file: label(alone, root),
      project: alone.project,
      full: namedErrors(full)
        .filter(({ test }) => tests.has(test))
        .map(({ line }) => line)
        .sort(),
      alone: errors.map(({ line }) => line).sort()
    };
  });
  if (!files.length || files.some(({ alone }) => !alone.length)) {
    return undefined;
  }
  /** @param {'full'|'alone'} run */
  function runFailure(run) {
    return {
      digest: createHash('sha256')
        .update(
          JSON.stringify(
            files.map((entry) => [entry.file, entry.project, entry[run]])
          )
        )
        .digest('hex'),
      files: files.map((entry) => ({
        file: entry.file,
        error: entry[run][0] ?? ''
      }))
    };
  }
  return { full: runFailure('full'), alone: runFailure('alone') };
}

/** @param {string[]} parts */
function itemKey(...parts) {
  return createHash('sha256')
    .update(['beads-ui', ...parts].join(':'))
    .digest('hex');
}

/**
 * Leave the warnings of one run to the common runner in a single record and
 * show each on its own line. Neither step can change the verdict.
 *
 * @param {ModuleResult[]} retried
 * @param {ModuleResult[]} baseline
 * @param {string} base_sha
 * @param {string} root
 * @param {string[]} advisories
 * @param {(line:string)=>void} say
 */
async function warn(retried, baseline, base_sha, root, advisories, say) {
  const items = [...baseline, ...retried].map((module, index) => ({
    file: label(module, root),
    kind: index < baseline.length ? 'baseline' : 'retried',
    key: itemKey(module.project, label(module, root))
  }));
  /** @type {string[]} */
  const lines = [];
  // The measured size moves with ordinary edits, so only the name before it
  // identifies an advisory.
  const limits = new Map(
    advisories.map((line) => [
      itemKey('advisory', line.slice(ADVISORY.length).split(' — ')[0]),
      line
    ])
  );
  if (!items.length && !limits.size) {
    return lines;
  }
  let available = true;
  /** @type {any} */
  let seen = {};
  try {
    const file = process.env.VERIFICATION_WARNING_FILE;
    if (!file) {
      throw new Error('warning record not offered');
    }
    savePrivate(file, {
      version: 1,
      items: Object.fromEntries([
        ...items.map(({ key, kind }) => [key, kind]),
        ...[...limits.keys()].map((key) => [key, 'advisory'])
      ])
    });
  } catch {
    available = false;
  }
  try {
    if (items.length) {
      seen = (await createVerificationQueue().history()).warning_items ?? {};
    }
  } catch {
    available = false;
  }
  lines.push(
    `warnings: ${items.length + limits.size} (retried=${retried.length} baseline=${baseline.length} advisory=${limits.size})`
  );
  for (const { file, key, kind } of items) {
    const count =
      1 +
      (Number(seen[key]?.retried) || 0) +
      (Number(seen[key]?.baseline) || 0);
    lines.push(
      (kind === 'baseline'
        ? `warning: baseline: ${file} fails the same way on base ${base_sha.slice(0, 12)}`
        : `warning: retried: ${file} failed in the full run and passed alone`) +
        (count >= REPEATED ? ` repeated=${count}` : '')
    );
  }
  lines.push(...limits.values());
  for (const line of lines) {
    say(line);
  }
  if (!available) {
    say('verification: warn: warning items unavailable');
  }
  return lines;
}

/**
 * @param {string[]} command
 * @param {ModuleResult} module
 * @param {string} file
 * @param {Isolate} isolate
 * @param {string} cwd
 */
async function runAlone(command, module, file, isolate, cwd) {
  const argv = [
    command[0],
    'run',
    module.file,
    ...(module.project ? ['--project=' + module.project] : []),
    ...command.slice(2)
  ];
  return aloneResult(file, module, await isolate(argv, file, cwd));
}

/**
 * Keep all error detail except the run-specific values removed by dotfiles'
 * test-evidence.py. The repair digest above intentionally uses just the head.
 *
 * @param {ModuleResult} module
 * @param {string} root
 */
function errorDetails({ errors }, root) {
  if (!Array.isArray(errors) || !errors.length) {
    return null;
  }
  /** @param {string} value */
  const steady = (value) =>
    value
      .replaceAll(root, '<tree>')
      .replace(
        /(?:\/private)?(?:\/var\/folders\/[^/\s]+\/[^/\s]+\/[TC]|\/var\/tmp|\/tmp)\/[^/\s'":]+(?:\/pytest-\d+)?/gu,
        '<tmp>'
      )
      .replace(/\b(pid[ =:]*)\d+/gu, '$1<pid>')
      .replace(/\b0x[0-9a-fA-F]{8,}\b/gu, '<address>');
  /** @type {string[]} */
  const details = [];
  for (const error of errors) {
    if (
      typeof error?.test !== 'string' ||
      typeof error.message !== 'string' ||
      !error.message.trim()
    ) {
      return null;
    }
    const { test, message, diff, expected, actual } = error;
    if (
      [diff, expected, actual].some(
        (value) => value !== undefined && typeof value !== 'string'
      )
    ) {
      return null;
    }
    details.push(
      JSON.stringify([
        steady(test),
        steady(message),
        diff
          ? steady(diff)
          : [
              expected === undefined ? null : steady(expected),
              actual === undefined ? null : steady(actual)
            ]
      ])
    );
  }
  return JSON.stringify(details.sort());
}

/** @param {unknown} name */
function inputPath(name) {
  return (
    typeof name === 'string' &&
    !/[\0\r\n\\]/u.test(name) &&
    name
      .replace(/\/$/u, '')
      .split('/')
      .every((part) => part && part !== '.' && part !== '..')
  );
}

/**
 * @param {string} text
 * @returns {{common:string[],tests:Record<string,string[]>}}
 */
function declaration(text) {
  const data = JSON.parse(text);
  /** @param {unknown} list */
  const valid = (list) =>
    Array.isArray(list) && list.length > 0 && list.every(inputPath);
  if (
    data.version !== 1 ||
    !valid(data.common) ||
    !data.tests ||
    typeof data.tests !== 'object' ||
    Array.isArray(data.tests) ||
    !Object.entries(data.tests).every(
      ([file, list]) => inputPath(file) && !file.endsWith('/') && valid(list)
    )
  ) {
    throw new Error('invalid verification inputs');
  }
  return data;
}

/**
 * Only a declaration from the bound base can exempt an isolated failure.
 * No checkout is needed until a changed path set proves one file unrelated.
 *
 * @param {BaseCheck} base
 * @param {string} root
 * @param {Failure[]} failures
 * @param {string[]} command
 * @param {string} output
 * @param {Isolate} isolate
 */
async function checkBase(
  { base_sha, deadline_ms },
  root,
  failures,
  command,
  output,
  isolate
) {
  /** @type {Set<ModuleResult>} */
  const confirmed = new Set();
  if (!/^[a-f0-9]{40}$/u.test(base_sha)) {
    return confirmed;
  }
  /**
   * @param {string} cwd
   * @param {...string} args
   */
  async function git(cwd, ...args) {
    const timeout = Math.min(IDLE_MS, (deadline_ms ?? Infinity) - Date.now());
    if (!(timeout > 0)) {
      throw new Error('baseline deadline');
    }
    const { stdout } = await execute('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL'
    });
    return stdout;
  }
  /** @type {string|undefined} */
  let directory;
  try {
    const { common, tests } = declaration(
      await git(root, 'show', base_sha + ':scripts/verification-inputs.json')
    );
    const diff = ['diff', '--name-only', '--no-renames', '-z'];
    const changed = [
      await git(root, ...diff, base_sha, '--'),
      await git(root, ...diff, '--cached', base_sha, '--'),
      await git(root, 'ls-files', '--others', '--exclude-standard', '-z')
    ].flatMap((result) => result.split('\0').filter(Boolean));
    if (!changed.length) {
      return confirmed;
    }
    for (const [index, { alone }] of failures.entries()) {
      const name = path.relative(root, alone.file);
      if (!Object.hasOwn(tests, name)) {
        continue;
      }
      const inputs = [name, ...common, ...tests[name]];
      if (
        changed.some((file) =>
          inputs.some((input) =>
            input.endsWith('/') ? file.startsWith(input) : file === input
          )
        )
      ) {
        continue;
      }
      const details = errorDetails(alone, root);
      if (!details) {
        continue;
      }
      if (!directory) {
        directory = fs.mkdtempSync(
          path.join(fs.realpathSync(os.tmpdir()), 'verification-base-')
        );
        await git(
          root,
          'clone',
          '--shared',
          '--no-checkout',
          '--',
          root,
          directory
        );
        await git(directory, 'checkout', '--detach', base_sha);
        // Disposable tests never bundle source maps. The lockfile is a common input.
        fs.symlinkSync(
          fs.realpathSync(path.join(root, 'node_modules')),
          path.join(directory, 'node_modules'),
          'dir'
        );
      }
      const cwd = directory;
      const clean = async () =>
        (await git(cwd, 'rev-parse', 'HEAD')).trim() === base_sha &&
        !(await git(cwd, 'status', '--porcelain', '--untracked-files=no'));
      if (!(await clean())) {
        break;
      }
      try {
        const module = { ...alone, file: path.join(cwd, name) };
        const result = await runAlone(
          command,
          module,
          output + '.base-' + index,
          isolate,
          cwd
        );
        if (
          result?.state === 'failed' &&
          (await clean()) &&
          details === errorDetails(result, cwd)
        ) {
          confirmed.add(alone);
        }
      } catch {
        // A missing file result cannot clear this failure.
      }
    }
  } catch {
    // An unreadable declaration, change set or checkout proves nothing.
  } finally {
    if (directory) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // Cleanup cannot change an observed result.
      }
    }
  }
  return confirmed;
}

/**
 * Judge a full run that ended by itself. An isolated run without a readable
 * result leaves the full run's failure open. Only a file that also failed
 * alone makes that failure final.
 *
 * @param {string[]} command
 * @param {string} output
 * @param {number|null} code
 * @param {Isolate} isolate
 * @param {(line:string)=>void} say
 * @param {BaseCheck} [base]
 * @returns {Promise<{passed:boolean,record:RerunRecord}|null>}
 */
export async function judgeSuite(command, output, code, isolate, say, base) {
  if (code !== 0 && code !== 1) {
    return null;
  }
  const record = runRecord(output + '.modules');
  if (!record) {
    return null;
  }
  const root = base?.root ?? process.cwd();
  const modules = code === 1 ? failedModules(record) : [];
  /** @type {Failure[]} */
  const failures = [];
  /** @type {ModuleResult[]} */
  const retried = [];
  for (const [index, module] of modules.entries()) {
    const file = output + '.modules-' + (index + 1);
    say('verification: rerunning alone: ' + label(module, root));
    const alone = await runAlone(command, module, file, isolate, root);
    if (!alone) {
      break;
    }
    if (alone.state === 'passed') {
      retried.push(module);
    } else {
      failures.push({ full: module, alone });
    }
  }
  /** @type {Set<ModuleResult>} */
  const baseline =
    base && failures.length
      ? await checkBase(base, root, failures, command, output, isolate)
      : new Set();
  const remaining = failures.filter(({ alone }) => !baseline.has(alone));
  const warnings = await warn(
    retried,
    [...baseline],
    base?.base_sha ?? '',
    root,
    advisoryLines(record),
    say
  );
  const failed = remaining.map(({ alone }) => label(alone, root));
  if (failed.length) {
    say('verification: failed alone: ' + failed.join(','));
  }
  const run_failures = runFailures(remaining, root);
  const cleared = retried.length + baseline.size;
  return {
    passed: code === 0 || (modules.length > 0 && cleared === modules.length),
    record: {
      version: 1,
      failed,
      retried: retried.map((module) => label(module, root)),
      baseline: [...baseline].map((module) => label(module, root)),
      warnings,
      final: failed.length > 0 && failed.length + cleared === modules.length,
      ...(run_failures ? { run_failures } : {})
    }
  };
}

/**
 * Hand a failure that the isolated runs made final to the operation that
 * asked for this check. A lost file only leaves its ordinary retry in place.
 *
 * @param {RerunRecord|undefined} record
 */
export function reportFinalFailure(record) {
  const file = process.env.VERIFICATION_VERDICT_FILE;
  if (!file || record?.final !== true) {
    return;
  }
  try {
    savePrivate(file, {
      version: 1,
      target_sha: process.env.REPO_OPS_TARGET_SHA,
      failed: record.failed,
      ...(record.run_failures ? { run_failures: record.run_failures } : {})
    });
  } catch {
    // The exit still reports the failure.
  }
}

/**
 * Run a full suite nobody manages and judge it like a managed one, inside the
 * caller's own host lease and deadline.
 *
 * @param {string[]} command
 * @param {boolean} whole
 * @param {VerificationSeats|null} seats
 * @param {number} requested
 * @returns {Promise<{code:number|null,signal:NodeJS.Signals|null}>}
 */
export async function runSuite(command, whole, seats, requested) {
  const dir = path.join(os.tmpdir(), 'verification-' + randomUUID());
  const output = path.join(dir, 'run');
  // Only this run may name warning items or a final failure. A test that
  // starts another check must not write into them.
  const env = { ...process.env };
  delete env.VERIFICATION_WARNING_FILE;
  delete env.VERIFICATION_VERDICT_FILE;
  delete env.VERIFICATION_MODULES_FILE;
  delete env.VERIFICATION_SEATS;
  try {
    privateDirectory(dir);
  } catch {
    // Without the per-file results only the exit decides.
  }
  const progress = discardProgress();
  /** @type {ChildProcess|undefined} */
  let child;
  let stopped = false;
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
    process.once(signal, () => {
      stopped = true;
      seats?.stop();
      child?.kill(signal);
    });
  }
  /**
   * @param {string[]} argv
   * @param {string} modules_file
   * @param {boolean} [first]
   * @returns {Promise<{code:number|null,signal:NodeJS.Signals|null}>}
   */
  function phase(argv, modules_file, first = false) {
    return new Promise((resolve) => {
      const pool = first ? seats : null;
      child = spawn(argv[0], argv.slice(1), {
        env: {
          ...env,
          ...(whole ? { VERIFICATION_MODULES_FILE: modules_file } : {}),
          ...(pool ? { VERIFICATION_SEATS: String(requested) } : {}),
          ...(!first && seats?.active ? { VITEST_MAX_WORKERS: '1' } : {})
        },
        stdio: [
          'inherit',
          'inherit',
          'inherit',
          progress,
          pool ? 'pipe' : 'ignore'
        ]
      });
      pool?.attach(child, whole, false);
      child.once('error', (error) => {
        console.error(error.message);
        resolve({ code: 127, signal: null });
      });
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
  }
  try {
    const argv = [...command];
    reportModules(argv);
    const end = await phase(argv, output + '.modules', true);
    await seats?.finishFiles();
    if (seats?.lost) {
      return { code: 125, signal: null };
    }
    if (!whole) {
      return end;
    }
    const judged = await judgeSuite(
      argv,
      output,
      end.code,
      async (alone, modules_file) => {
        if (stopped || (seats && !(await seats.begin('alone')))) {
          return null;
        }
        return (
          await phase(
            seats?.active ? serialCommand(alone) : alone,
            modules_file
          )
        ).code;
      },
      (line) => process.stdout.write(line + '\n')
    ).catch(() => null);
    await seats?.finish('alone');
    if (seats?.lost) {
      return { code: 125, signal: null };
    }
    reportFinalFailure(judged?.record);
    return judged?.passed ? { code: 0, signal: null } : end;
  } finally {
    fs.closeSync(progress);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
