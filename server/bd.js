import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  recordBdProtocolObservation,
  resolveBdWorkspaceIdentity
} from './bd-capability.js';
import {
  BD_EXIT_ERROR,
  BD_JSON_INVALID,
  BD_JSON_SHAPE_INVALID,
  bdJsonFailure,
  describeJsonType,
  normalizeBdComments,
  normalizeBdConfigMap,
  normalizeBdDependencyRows,
  normalizeBdIssue,
  normalizeBdIssueHistory,
  normalizeBdIssueList,
  normalizeBdJsonTransport,
  normalizeBdReadyExplain,
  normalizeBdReadyRows,
  normalizeBdVersionCapability
} from './bd-json.js';
import { resolveDbPath } from './db.js';
import { debug } from './logging.js';
import { spawnCommand } from './worker/command-cpu.js';
import { startPhase } from './ws/request-timing.js';

/**
 * @import { BdJsonError, BdProtocol } from './bd-json.js'
 */

/**
 * Result of {@link runBdJson}: exactly one of the two discriminated shapes.
 *
 * @typedef {{ ok: true, data: unknown, protocol: BdProtocol } | { ok: false, error: BdJsonError }} BdJsonResult
 */

const log = debug('bd');
const DEFAULT_BD_CONCURRENCY = 4;
let mutation_epoch = 0;
// Subcommands that only read. Anything unlisted keeps counting as a mutation.
const READ_ONLY_VERBS = new Set(['show', 'ready', 'list', 'count', 'version']);
const READ_ONLY_SUBVERBS = new Set(['kv get', 'kv list', 'dep list']);
const COMMAND_STATS_LIMIT = 512;
const COMMAND_STATS_OVERFLOW = '(other)';
const command_stats_since = Date.now();
/** @type {Map<string, { family: string, workspace: string, runs: number, failures: number, duration_ms: number }>} */
const command_stats = new Map();
const SHOW_CALLER_LIMIT = 128;
const SHOW_CALLER_FRAMES = 3;
const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.dirname(path.dirname(THIS_FILE));
/** @type {Map<string, { caller: string, runs: number, duration_ms: number }>} */
const show_callers = new Map();

/**
 * Nearest call sites outside this module, innermost first, as
 * repository-relative `file:line` joined by ` < `. Frames outside the
 * repository and under node_modules are skipped.
 *
 * @returns {string}
 */
function showCaller() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 24;
  const stack = new Error().stack || '';
  Error.stackTraceLimit = limit;
  /** @type {string[]} */
  const sites = [];
  for (const line of stack.split('\n').slice(1)) {
    const match = /\(?(?:file:\/\/)?(\/[^():]+):(\d+):\d+\)?$/.exec(line);
    if (!match) {
      continue;
    }
    const file = match[1];
    if (
      file === THIS_FILE ||
      !file.startsWith(REPO_ROOT + path.sep) ||
      file.includes(`${path.sep}node_modules${path.sep}`)
    ) {
      continue;
    }
    sites.push(`${path.relative(REPO_ROOT, file)}:${match[2]}`);
    if (sites.length === SHOW_CALLER_FRAMES) {
      break;
    }
  }
  return sites.join(' < ') || '(unknown)';
}

/**
 * Whether a bd invocation can change workspace data.
 *
 * @param {string[]} args
 * @returns {boolean}
 */
function isMutatingBdCommand(args) {
  if (READ_ONLY_VERBS.has(args[0])) {
    return false;
  }
  return !READ_ONLY_SUBVERBS.has(`${args[0]} ${args[1]}`);
}

/**
 * Count one finished bd process. Only the command family and the workspace
 * are kept; arguments and output never enter the record.
 *
 * @param {string[]} args
 * @param {string} cwd
 * @param {number} started_at
 * @param {boolean} failed
 * @param {string} caller
 */
function recordBdCommand(args, cwd, started_at, failed, caller) {
  const family = bdCommandFamily(args);
  const duration_ms = Math.max(0, Date.now() - started_at);
  if (caller) {
    let name = caller;
    if (!show_callers.has(name) && show_callers.size >= SHOW_CALLER_LIMIT) {
      name = COMMAND_STATS_OVERFLOW;
    }
    let site = show_callers.get(name);
    if (!site) {
      site = { caller: name, runs: 0, duration_ms: 0 };
      show_callers.set(name, site);
    }
    site.runs += 1;
    site.duration_ms += duration_ms;
  }
  let workspace = path.resolve(cwd);
  let key = JSON.stringify([family, workspace]);
  if (!command_stats.has(key) && command_stats.size >= COMMAND_STATS_LIMIT) {
    workspace = COMMAND_STATS_OVERFLOW;
    key = JSON.stringify([family, workspace]);
  }
  let row = command_stats.get(key);
  if (!row) {
    row = { family, workspace, runs: 0, failures: 0, duration_ms: 0 };
    command_stats.set(key, row);
  }
  row.runs += 1;
  row.failures += failed ? 1 : 0;
  row.duration_ms += duration_ms;
}

/**
 * Cumulative bd process counts since this server process started. `failures`
 * is every non-zero exit, which includes a `kv get` of an absent key.
 * `callers` counts `show` runs by the code path that asked for them.
 *
 * @returns {{ since_ms: number, commands: Array<{ family: string, workspace: string, runs: number, failures: number, duration_ms: number }>, callers: Array<{ caller: string, runs: number, duration_ms: number }> }}
 */
export function bdCommandStats() {
  return {
    since_ms: command_stats_since,
    commands: [...command_stats.values()].map((row) => ({ ...row })),
    callers: [...show_callers.values()].map((row) => ({ ...row }))
  };
}

// Unknown verbs and workspace aliases may also change the runnable set.
export function bdMutationEpoch() {
  return mutation_epoch;
}
/** @type {Map<string, Promise<void>>} */
const bd_run_lanes = new Map();
/** @type {Map<string, ReturnType<typeof runBd>>} */
const panel_reads = new Map();
/** @type {Array<() => void>} */
const bd_semaphore_waiters = [];
let bd_semaphore_active = 0;

/**
 * Resolve the global bd process limit from `BDUI_BD_CONCURRENCY`.
 *
 * @returns {number}
 */
function bdConcurrencyLimit() {
  const raw = process.env.BDUI_BD_CONCURRENCY;
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    return DEFAULT_BD_CONCURRENCY;
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    return DEFAULT_BD_CONCURRENCY;
  }
  return value;
}

/**
 * Get the git user name from git config.
 *
 * @param {{ cwd?: string }} [options]
 * @returns {Promise<string>}
 */
export async function getGitUserName(options = {}) {
  return new Promise((resolve) => {
    const child = spawnCommand('git', ['config', 'user.name'], {
      cwd: options.cwd || process.cwd(),
      shell: false,
      windowsHide: true
    });

    /** @type {string[]} */
    const chunks = [];

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => chunks.push(String(chunk)));
    }

    child.on('error', () => resolve(''));
    child.on('close', (code) => {
      if (code !== 0) {
        resolve('');
        return;
      }
      resolve(chunks.join('').trim());
    });
  });
}

/**
 * Resolve the bd executable path.
 *
 * @returns {string}
 */
export function getBdBin() {
  const env_value = process.env.BD_BIN;
  if (env_value && env_value.length > 0) {
    return env_value;
  }
  return 'bd';
}

/**
 * Run the `bd` CLI with provided arguments.
 * Shell is not used to avoid injection; args must be pre-split.
 *
 * @param {string[]} args - Arguments to pass (e.g., ["list", "--json"]).
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number, sandbox?: boolean }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timed_out?: boolean }>}
 */
export function runBd(args, options = {}) {
  // Fence at enqueue time. An unrecognized command or a workspace alias can
  // also change the value before the next panel read runs.
  panel_reads.clear();
  const lane_key = path.resolve(options.cwd || process.cwd());
  const mutable = isMutatingBdCommand(args);
  if (mutable) {
    mutation_epoch++;
  }
  // Read here: once the lane queues the run, the stack no longer names the caller.
  const caller = args[0] === 'show' ? showCaller() : '';
  return withBdRunLane(lane_key, async () => {
    try {
      return await runBdUnlocked(args, options, caller);
    } finally {
      if (mutable) {
        mutation_epoch++;
      }
    }
  });
}

/**
 * Run the `bd` CLI with provided arguments without queueing.
 *
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number, sandbox?: boolean }} [options]
 * @param {string} [caller]
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timed_out?: boolean }>}
 */
function runBdUnlocked(args, options = {}, caller = '') {
  const bin = getBdBin();

  // Set BEADS_DB only when the workspace has a local SQLite DB.
  // Do not force BEADS_DB from global fallback paths; this can override
  // backend autodetection in non-SQLite workspaces (for example Dolt).
  const db_path = resolveDbPath({
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env
  });
  const env_with_db = { ...(options.env || process.env) };
  if (db_path.source === 'nearest' && db_path.exists) {
    env_with_db.BEADS_DB = db_path.path;
  }

  const spawn_opts = {
    cwd: options.cwd || process.cwd(),
    env: env_with_db,
    shell: false,
    windowsHide: true
  };

  /** @type {string[]} */
  const final_args = buildBdArgs(args, options);

  return new Promise((resolve) => {
    const started_at = Date.now();
    const finishCommand = startPhase('command');
    const child = spawnCommand(
      bin,
      final_args,
      spawn_opts,
      ['show', 'update', 'close', 'reopen'].includes(args[0])
        ? (args[1] ?? null)
        : null
    );

    /** @type {string[]} */
    const out_chunks = [];
    /** @type {string[]} */
    const err_chunks = [];

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        out_chunks.push(String(chunk));
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        err_chunks.push(String(chunk));
      });
    }

    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {ReturnType<typeof setImmediate> | undefined} */
    let timeout_check;
    let settled = false;
    let timed_out = false;
    if (options.timeout_ms && options.timeout_ms > 0) {
      timer = setTimeout(() => {
        // Drain pending child exits before judging a timer delayed by a busy loop.
        timeout_check = setImmediate(() => {
          if (settled || child.exitCode != null || child.signalCode != null) {
            return;
          }
          timed_out = true;
          if (child.stdio?.[3]) {
            terminateProcessGroup(child);
          } else {
            child.kill('SIGKILL');
          }
        });
      }, options.timeout_ms);
      timer.unref?.();
    }

    /**
     * A signalled child closes with a null code, even if stdout already
     * contains valid JSON. Treat that as failure and keep 124 for timeouts.
     *
     * @param {number | string | null} code
     */
    const finish = (code) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (timeout_check) {
        clearImmediate(timeout_check);
      }
      const exit_code = Number(code ?? (timed_out ? 124 : 1));
      finishCommand(timed_out ? 'timeout' : exit_code === 0 ? 'ok' : 'error');
      recordBdCommand(
        args,
        spawn_opts.cwd,
        started_at,
        timed_out || exit_code !== 0,
        caller
      );
      resolve({
        code: timed_out && exit_code === 0 ? 124 : exit_code,
        stdout: out_chunks.join(''),
        stderr: err_chunks.join(''),
        timed_out
      });
    };

    child.on('error', (err) => {
      // Treat spawn error as an immediate non-zero exit; log for diagnostics.
      log('spawn error running %s %o', bin, err);
      finish(127);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

/**
 * Build final bd CLI arguments.
 * bdui defaults to sandbox mode to avoid sync/autopush overhead on interactive
 * UI requests. Set `BDUI_BD_SANDBOX=0` (or "false") to opt out.
 *
 * @param {string[]} args
 * @param {{ sandbox?: boolean }} [options]
 * @returns {string[]}
 */
function buildBdArgs(args, options = {}) {
  const arg_set = new Set(args);
  if (options.sandbox === false) {
    return args.slice();
  }

  if (options.sandbox === true) {
    if (arg_set.has('--sandbox')) {
      return args.slice();
    }

    return ['--sandbox', ...args];
  }

  const raw_sandbox = String(process.env.BDUI_BD_SANDBOX || '').toLowerCase();
  const sandbox_disabled = raw_sandbox === '0' || raw_sandbox === 'false';
  const should_prepend_sandbox = !sandbox_disabled && !arg_set.has('--sandbox');

  if (!should_prepend_sandbox) {
    return args.slice();
  }

  return ['--sandbox', ...args];
}

/**
 * Serialize `bd` invocations per workspace lane.
 * Dolt embedded mode can crash when multiple `bd` processes run concurrently
 * against the same workspace.
 *
 * The lane is the workspace (the resolved cwd): that crash only concerns
 * processes sharing one workspace, so calls within a lane stay strictly
 * serial and ordered, while different workspaces run in parallel under a
 * global process limit. The lane is acquired before the global slot, so one
 * busy workspace can hold at most one slot. The registry backend mode is not
 * read, which keeps an embedded workspace safe as well.
 *
 * @template T
 * @param {string} lane_key
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function withBdRunLane(lane_key, operation) {
  const previous = bd_run_lanes.get(lane_key) || Promise.resolve();
  /** @type {() => void} */
  let release_lane = () => {};
  const current = new Promise((resolve) => {
    release_lane = () => resolve(undefined);
  });
  const tail = previous.then(() => current);
  bd_run_lanes.set(lane_key, tail);

  const finishLane = startPhase('lane');
  await previous;
  finishLane();
  const finishSlot = startPhase('slot');
  await acquireBdSlot();
  finishSlot();
  try {
    return await operation();
  } finally {
    releaseBdSlot();
    release_lane();
    if (bd_run_lanes.get(lane_key) === tail) {
      bd_run_lanes.delete(lane_key);
    }
  }
}

/**
 * Wait for a free global bd process slot (FIFO).
 *
 * @returns {Promise<void>}
 */
function acquireBdSlot() {
  if (bd_semaphore_active < bdConcurrencyLimit()) {
    bd_semaphore_active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    bd_semaphore_waiters.push(() => {
      bd_semaphore_active += 1;
      resolve();
    });
  });
}

/**
 * Release one global bd process slot and wake the next waiter.
 */
function releaseBdSlot() {
  bd_semaphore_active -= 1;
  const next = bd_semaphore_waiters.shift();
  if (next) {
    next();
  }
}

/**
 * Run an arbitrary binary and capture stdout/stderr/exit code.
 *
 * Behavior follows {@link runBd} (no shell, ENOENT normalized to non-zero
 * code), but does not pass through the bd run queue or BEADS_DB env injection.
 * Intended for non-bd binaries such as `git`.
 *
 * `options.input`, when given, is written to the child's stdin which is then
 * closed; a stdin write error (for example EPIPE) is ignored because the exit
 * code and stdout stay the result.
 *
 * `options.on_spawn` is told the child's pid as soon as it runs: a detached
 * child can outlive this process, and a caller that has to recognize it later
 * must save its identity before the result exists.
 *
 * @param {string} bin - Binary name or absolute path.
 * @param {string[]} args - Arguments (pre-split, no shell).
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number, input?: string, on_spawn?: (pid: number) => void }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runShell(bin, args, options = {}) {
  const spawn_opts = {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32'
  };

  return new Promise((resolve) => {
    const child =
      path.basename(bin) === 'git'
        ? spawnCommand(bin, args, spawn_opts)
        : spawn(bin, args, spawn_opts);
    if (options.on_spawn && typeof child.pid === 'number') {
      options.on_spawn(child.pid);
    }

    /** @type {string[]} */
    const out_chunks = [];
    /** @type {string[]} */
    const err_chunks = [];

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        out_chunks.push(String(chunk));
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        err_chunks.push(String(chunk));
      });
    }
    if (typeof options.input === 'string' && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }

    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    let timed_out = false;
    if (options.timeout_ms && options.timeout_ms > 0) {
      timer = setTimeout(() => {
        timed_out = true;
        terminateProcessGroup(child);
      }, options.timeout_ms);
      timer.unref?.();
    }

    let settled = false;
    /**
     * @param {number | string | null} code
     */
    const finish = (code) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolve({
        code: timed_out ? 124 : Number(code ?? 1),
        stdout: out_chunks.join(''),
        stderr: err_chunks.join('')
      });
    };

    child.on('error', (err) => {
      log('spawn error running %s %o', bin, err);
      finish(127);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

/**
 * Kill a spawned command and every child it created. A timed-out `git fetch`
 * may otherwise leave its transport child alive after the direct child exits.
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function terminateProcessGroup(child) {
  if (process.platform !== 'win32' && typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Fall through to the direct child.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Completion remains owned by the child close/error event.
  }
}

/**
 * Return the last non-empty line of `text`, truncated to at most 200 chars.
 *
 * Used to surface a single-line summary of stderr/stdout from `runBd` /
 * `runShell` results to clients without leaking large or sensitive output.
 *
 * @param {string | null | undefined} text
 * @returns {string}
 */
export function stderrTail(text) {
  if (!text) return '';
  const lines = String(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line.length > 0) {
      return line.length > 200 ? line.slice(0, 200) : line;
    }
  }
  return '';
}

/**
 * Run `bd` with a JSON flag and normalize the transport envelope.
 *
 * The result is discriminated: a JSON protocol failure is never a success, even
 * when bd exited 0.
 *
 * @param {string[]} args - Must include flags that cause JSON to be printed (e.g., `--json`).
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number, sandbox?: boolean, command_family?: string }} [options]
 * @returns {Promise<BdJsonResult>}
 */
export async function runBdJson(args, options = {}) {
  const command_family = options.command_family || bdCommandFamily(args);
  const result = await runBd(args, options);
  const finish = startPhase('decode');
  const decoded = decodeBdJson(result, args, command_family);
  finish(decoded.ok ? 'ok' : 'error');
  return decoded;
}

/**
 * @param {Awaited<ReturnType<typeof runBd>>} result
 * @param {string[]} args
 * @param {string} command_family
 * @returns {BdJsonResult}
 */
function decodeBdJson(result, args, command_family) {
  if (result.timed_out === true) {
    log('bd timed out (args=%o)', args);
    return bdJsonFailure(
      BD_EXIT_ERROR,
      'bd did not finish before its timeout',
      {
        command_family,
        timed_out: true,
        exit_code: result.code
      }
    );
  }

  if (result.code !== 0) {
    log(
      'bd exited with code %d (args=%o) stderr=%s',
      result.code,
      args,
      result.stderr
    );
    return bdJsonFailure(
      BD_EXIT_ERROR,
      stderrTail(result.stderr) || `bd exited with code ${result.code}`,
      { command_family, exit_code: result.code }
    );
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(result.stdout || 'null');
  } catch (err) {
    log('bd returned invalid JSON (args=%o): %o', args, err);
    return bdJsonFailure(BD_JSON_INVALID, 'bd returned invalid JSON', {
      command_family
    });
  }

  const transport = normalizeBdJsonTransport(parsed);
  if (!transport.ok) {
    log('bd JSON transport rejected (args=%o): %s', args, transport.error.code);
    return transport;
  }

  return { ok: true, data: transport.data, protocol: transport.protocol };
}

/**
 * Command family to typed projector. The family a caller declares IS the shape
 * contract it gets, which is what keeps `docs/bd-json-compatibility.md` and the
 * code from drifting apart.
 *
 * @type {Record<string, (value: unknown, options: { expected_id?: string, expected_issue_id?: string }) => { ok: true, data: any } | { ok: false, error: BdJsonError }>}
 */
const BD_PROJECTORS = {
  list: (value) => normalizeBdIssueList(value),
  history: (value, options) => normalizeBdIssueHistory(value, options),
  show: (value, options) =>
    normalizeBdIssue(value, { expected_id: options.expected_id }),
  ready: (value) => normalizeBdReadyRows(value),
  'ready-explain': (value) => normalizeBdReadyExplain(value),
  config: (value) => normalizeBdConfigMap(value),
  dep: (value) => normalizeBdDependencyRows(value),
  comments: (value, options) =>
    normalizeBdComments(value, {
      expected_issue_id: options.expected_issue_id
    }),
  version: (value) => normalizeBdVersionCapability(value)
};

/**
 * Run `bd` with a JSON flag, project the payload for its command family, and
 * record the observation.
 *
 * This is the single owner of protocol observation: both the transport result
 * and the typed projection result are recorded before the value reaches a
 * consumer, so a shape failure cannot stay invisible to `/healthz` or to the
 * workspace's effect preflight.
 *
 * @param {string} command_family - A key of the projector table.
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number, sandbox?: boolean, expected_id?: string, expected_issue_id?: string }} [options]
 * @returns {Promise<{ ok: true, data: any, protocol: BdProtocol } | { ok: false, error: BdJsonError }>}
 */
export async function runBdJsonProjected(command_family, args, options = {}) {
  const projector = BD_PROJECTORS[command_family];
  if (projector === undefined) {
    return bdJsonFailure(
      BD_JSON_SHAPE_INVALID,
      `no typed projector is declared for the ${command_family} command family`,
      { command_family }
    );
  }

  const workspace_key = observationWorkspaceKey(command_family, options.cwd);
  const transport = await runBdJson(args, { ...options, command_family });

  if (transport.ok !== true) {
    recordBdProtocolObservation({
      workspace_key,
      command_family,
      result: transport
    });
    return transport;
  }

  const projected = projector(transport.data, options);
  recordBdProtocolObservation({
    workspace_key,
    command_family,
    result: projected
  });
  if (!projected.ok) {
    return { ok: false, error: projected.error };
  }

  return { ok: true, data: projected.data, protocol: transport.protocol };
}

/**
 * Resolve the observation scope for a call.
 *
 * `version` describes the binary rather than a workspace, so it is recorded
 * process-wide; everything else is scoped to the workspace it read.
 *
 * @param {string} command_family
 * @param {string} [cwd]
 * @returns {string | undefined}
 */
function observationWorkspaceKey(command_family, cwd) {
  if (command_family === 'version') {
    return undefined;
  }
  const identity = resolveBdWorkspaceIdentity({
    root_dir: cwd || process.cwd()
  });
  return identity.ok ? identity.data.workspace_key : undefined;
}

/**
 * Derive a bounded command family label from bd arguments, for diagnostics.
 *
 * @param {string[]} args
 * @returns {string}
 */
function bdCommandFamily(args) {
  for (const arg of args) {
    if (!arg.startsWith('-')) {
      return arg;
    }
  }
  return 'unknown';
}

/**
 * @typedef {Object} KvGetResult
 * @property {boolean} ok - False only when `bd` itself failed; an absent or
 * unparsable value is a successful read of "no usable layer".
 * @property {boolean} [found] - Present on successful reads, including unusable values.
 * @property {Record<string, unknown>|undefined} [value] - The decoded JSON
 * object, or undefined when the key is absent or its value is unusable.
 * @property {string} [warning] - Stable warning code for a present-but-unusable
 * value. The workspace-defaults layer is not an explicit pin, so a broken value
 * is skipped rather than failing the read (spec §A/F).
 * @property {string} [error] - Present when `ok` is false.
 */

/**
 * Share only the raw output of authorized panel reads. Each caller decodes
 * its own value and observes protocol failures.
 *
 * @param {string[]} args
 * @param {string} cwd
 */
async function runPanelRead(args, cwd) {
  const workspace_key = observationWorkspaceKey('kv', cwd);
  if (!workspace_key) {
    return runBd(args, { cwd });
  }
  const key = JSON.stringify([cwd, workspace_key, args]);
  const pending = panel_reads.get(key);
  if (pending) {
    return pending;
  }
  const run = withBdRunLane(path.resolve(cwd), () =>
    runBdUnlocked(args, { cwd })
  );
  panel_reads.set(key, run);
  try {
    return await run;
  } finally {
    if (panel_reads.get(key) === run) {
      panel_reads.delete(key);
    }
  }
}

/**
 * Read one `bd kv` entry whose value is a JSON object.
 *
 * @param {string} key
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number, panel?: boolean }} [options]
 * @returns {Promise<KvGetResult>}
 */
export async function kvGetJson(key, options = {}) {
  const args = ['kv', 'get', key, '--json'];
  const result =
    options.panel === true &&
    options.cwd &&
    Object.keys(options).every((name) => name === 'cwd' || name === 'panel')
      ? await runPanelRead(args, options.cwd)
      : await runBd(args, options);
  const finish = startPhase('decode');
  const decoded = decodeKvRead(result, key, options.cwd);
  finish(decoded.ok ? 'ok' : 'error');
  return decoded;
}

/**
 * @param {Awaited<ReturnType<typeof runBd>>} result
 * @param {string} key
 * @param {string} [cwd]
 * @returns {KvGetResult}
 */
function decodeKvRead(result, key, cwd) {
  const workspace_key = observationWorkspaceKey('kv', cwd);

  /**
   * Record the protocol observation and return the failure.
   *
   * @param {{ ok: false, error: BdJsonError }} failure
   * @returns {KvGetResult}
   */
  const protocolFailure = (failure) => {
    log('bd kv get protocol failure (key=%s): %s', key, failure.error.code);
    recordBdProtocolObservation({
      workspace_key,
      command_family: 'kv',
      result: failure
    });
    return { ok: false, error: failure.error.code };
  };

  // The transport envelope is stripped BEFORE the exit code is judged: under
  // `BD_JSON_ENVELOPE=1` the `{found,value}` record sits inside `data`, and
  // reading `found` off the outer object would report a stored key as absent.
  /**
   * An ordinary CLI failure, reported with bd's own message.
   *
   * @returns {KvGetResult}
   */
  const cliFailure = () => ({
    ok: false,
    error: stderrTail(result.stderr) || `bd kv get exited ${result.code}`
  });

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(result.stdout || 'null');
  } catch {
    // Order matters: bd that already failed is an ordinary CLI failure whose
    // message the caller needs. Only garbage printed on a SUCCESSFUL run is a
    // protocol fault, and neither is ever "the key is absent" — bd reports
    // absence with a well-formed `{found: false}` record.
    if (result.code !== 0) {
      return cliFailure();
    }
    return protocolFailure(
      bdJsonFailure(BD_JSON_INVALID, 'bd kv get returned invalid JSON', {
        command_family: 'kv'
      })
    );
  }

  const transport = normalizeBdJsonTransport(payload);
  if (!transport.ok) {
    return protocolFailure(transport);
  }

  const record =
    transport.data &&
    typeof transport.data === 'object' &&
    !Array.isArray(transport.data)
      ? /** @type {Record<string, unknown>} */ (transport.data)
      : null;
  if (record === null || typeof record.found !== 'boolean') {
    if (result.code !== 0) {
      return cliFailure();
    }
    // A payload without a boolean `found` on a successful run is a shape this
    // consumer does not understand; softening it to absent would hide a stored
    // value.
    return protocolFailure(
      bdJsonFailure(
        BD_JSON_SHAPE_INVALID,
        'bd kv get payload has no boolean found flag',
        {
          command_family: 'kv',
          expected: 'boolean found',
          actual: describeJsonType(
            record === null ? transport.data : record.found
          )
        }
      )
    );
  }

  recordBdProtocolObservation({
    workspace_key,
    command_family: 'kv',
    result: { ok: true }
  });

  // An ABSENT key is a successful read of "no layer": bd prints a valid
  // `{found: false}` record but exits 1, so the record is authoritative over
  // the exit code here.
  if (record.found === false) {
    return { ok: true, found: false, value: undefined };
  }
  if (result.code !== 0) {
    return cliFailure();
  }

  return decodeKvValue(record.value);
}

/**
 * Decode one stored `bd kv` value string into a KvGetResult.
 *
 * Shared by kvGetJson and kvListJson so both read paths judge a value the
 * same way: an empty string is a found-but-empty layer, a non-object or
 * unparsable value is skipped with the `kv_value_unparsable` warning.
 *
 * @param {unknown} raw_value
 * @returns {KvGetResult}
 */
export function decodeKvValue(raw_value) {
  if (typeof raw_value !== 'string' || raw_value.length === 0) {
    return { ok: true, found: true, value: undefined };
  }
  /** @type {unknown} */
  let decoded;
  try {
    decoded = JSON.parse(raw_value);
  } catch {
    log('bd kv value is not JSON');
    return {
      ok: true,
      found: true,
      value: undefined,
      warning: 'kv_value_unparsable'
    };
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return {
      ok: true,
      found: true,
      value: undefined,
      warning: 'kv_value_unparsable'
    };
  }
  return {
    ok: true,
    found: true,
    value: /** @type {Record<string, unknown>} */ (decoded)
  };
}

/**
 * @typedef {{ ok: true, entries: Record<string, KvGetResult> } | { ok: false, error: string }} KvListResult
 */

/**
 * Read every `bd kv` entry of a workspace with one `bd kv list --json`.
 *
 * Stored keys are arbitrary strings (a key named `data` is possible), so the
 * generic transport normalizer is not used. The payload is an envelope only
 * when it has exactly an object-valued `data` and an integer
 * `schema_version`; otherwise the top-level object itself is the listing.
 * Listing values are always strings, so a string `data` is a stored key.
 *
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number }} [options]
 * @returns {Promise<KvListResult>}
 */
export async function kvListJson(options = {}) {
  const result = await runBd(['kv', 'list', '--json'], options);
  if (result.code !== 0) {
    return {
      ok: false,
      error: stderrTail(result.stderr) || `bd kv list exited ${result.code}`
    };
  }
  const workspace_key = observationWorkspaceKey('kv', options.cwd);

  /**
   * Record the protocol observation and return the failure.
   *
   * @param {{ ok: false, error: BdJsonError }} failure
   * @returns {KvListResult}
   */
  const protocolFailure = (failure) => {
    log('bd kv list protocol failure: %s', failure.error.code);
    recordBdProtocolObservation({
      workspace_key,
      command_family: 'kv',
      result: failure
    });
    return { ok: false, error: failure.error.code };
  };

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(result.stdout || 'null');
  } catch {
    return protocolFailure(
      bdJsonFailure(BD_JSON_INVALID, 'bd kv list returned invalid JSON', {
        command_family: 'kv'
      })
    );
  }
  if (!isPlainObject(payload)) {
    return protocolFailure(
      bdJsonFailure(
        BD_JSON_SHAPE_INVALID,
        'bd kv list payload is not an object',
        {
          command_family: 'kv',
          expected: 'object',
          actual: describeJsonType(payload)
        }
      )
    );
  }

  /** @type {Record<string, unknown>} */
  let listing = payload;
  const keys = Object.keys(payload);
  if (
    isPlainObject(payload.data) &&
    Number.isInteger(payload.schema_version) &&
    keys.every((key) => key === 'data' || key === 'schema_version')
  ) {
    listing = /** @type {Record<string, unknown>} */ (payload.data);
  }

  // Stored keys are arbitrary strings: a null prototype keeps a key such as
  // `__proto__` as an own entry instead of a prototype assignment.
  /** @type {Record<string, KvGetResult>} */
  const entries = Object.create(null);
  for (const [key, raw_value] of Object.entries(listing)) {
    if (key === 'schema_version') {
      continue;
    }
    if (typeof raw_value !== 'string') {
      return protocolFailure(
        bdJsonFailure(
          BD_JSON_SHAPE_INVALID,
          'bd kv list entry value is not a string',
          {
            command_family: 'kv',
            expected: 'string',
            actual: describeJsonType(raw_value)
          }
        )
      );
    }
    entries[key] = decodeKvValue(raw_value);
  }

  recordBdProtocolObservation({
    workspace_key,
    command_family: 'kv',
    result: { ok: true }
  });
  return { ok: true, entries };
}

/**
 * Look up one key of a kvListJson listing as a KvGetResult.
 *
 * @param {Record<string, KvGetResult>} entries
 * @param {string} key
 * @returns {KvGetResult}
 */
export function entryFor(entries, key) {
  if (Object.prototype.hasOwnProperty.call(entries, key)) {
    return entries[key];
  }
  return { ok: true, found: false, value: undefined };
}

/**
 * Check for a non-null, non-array object.
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Write one `bd kv` entry as a JSON object value.
 *
 * @param {string} key
 * @param {Record<string, unknown>} value
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeout_ms?: number }} [options]
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function kvSetJson(key, value, options = {}) {
  const result = await runBd(
    ['kv', 'set', key, JSON.stringify(value)],
    options
  );
  if (result.code !== 0) {
    return {
      ok: false,
      error: stderrTail(result.stderr) || `bd kv set exited ${result.code}`
    };
  }
  return { ok: true };
}
