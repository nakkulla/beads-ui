/**
 * Only the local Worker can establish ownership. Host diagnostics grant none.
 *
 * @import { VerificationResource, MachineResources, ResourceWait, RunIssue, HistorySummary } from '../../types/worker-resources.js'
 * @import { InstallProgress } from '../../app/protocol.js'
 * @typedef {{instance_id:string,seq:number,at_ms:number,cpu_idle_pct:number|null,loop_delay_ms:number|null,memory_pressure:MachineResources['memory_pressure']}} PressurePoint
 * @typedef {VerificationResource & {workspace:string,run_id:string,bead_id:string|null,attempt_id:string|null,target_sha?:string,pgid?:number,at_ms:number}} Run
 * @typedef {Pick<MachineResources,'target'|'mode'|'recommended'|'reason'|'limits'>} Policy
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { privateRecord } from './verification-queue.js';

const WORKSPACES = ['beads-ui', 'dotfiles', 'hermes-ops'];
const UID = process.getuid?.();
const execute = promisify(execFile);
const HOST = path.join(os.homedir(), 'bin', 'verification-resources');
export const WAIT_LIMIT_MS = 120000;
/** The host replaces the record of a waiting or running check well within this. */
const RECORD_FRESH_MS = 15000;
/** What the host records about the wait of one check for its first seat. */
const SEAT_WAIT_FIELDS = /** @type {const} */ ([
  'seat_deadline_ms',
  'seat_resubmits_used',
  'seat_resubmitted_ms',
  'promoted_ms'
]);
/**
 * What the checks of one operation add to its run id. The last two are the
 * extra stages of dotfiles.
 */
const CHECK_SUFFIXES = [
  '',
  '/test',
  '/typecheck',
  '/install',
  '/build',
  '/bd-release-guard',
  '/bd-release-tier'
];
const SAMPLE_PERIOD = 5000;
const SAMPLES_PER_FILE = 180;
const MAX_SAMPLES = 120960;

/** @param {string} repo */
export function supportsPressure(repo) {
  return (
    process.platform === 'darwin' && WORKSPACES.includes(path.basename(repo))
  );
}

/**
 * @param {string} [home]
 * @param {number} [timeout]
 */
export async function readPressure(home = os.homedir(), timeout = 1000) {
  const { stdout } = await execute(HOST, ['pressure', '--json'], {
    env: { HOME: home, PATH: process.env.PATH },
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 4096
  });
  const { state, reason, at_ms } = JSON.parse(stdout);
  const now = Date.now();
  if (state === 'inactive' && reason === 'policy' && at_ms === null) {
    return { state, reason, at_ms };
  }
  if (
    Number.isSafeInteger(at_ms) &&
    at_ms <= now &&
    now - at_ms < 15000 &&
    ((state === 'overloaded' &&
      ['cpu_delay', 'critical_memory'].includes(reason)) ||
      (state === 'intermediate' && reason === 'sampling') ||
      (state === 'recovered' && reason === 'recovery'))
  ) {
    return { state, reason, at_ms };
  }
  return { state: 'unknown', reason: 'pressure_unavailable', at_ms: null };
}

/** @param {any} value
 * @returns {ResourceWait|undefined}
 */
export function pressureWait(value) {
  if (
    !value ||
    !Number.isSafeInteger(value.wait_started_ms) ||
    value.wait_started_ms < 0 ||
    !Number.isSafeInteger(value.wait_deadline_ms) ||
    value.wait_deadline_ms !== value.wait_started_ms + WAIT_LIMIT_MS ||
    !Number.isSafeInteger(value.next_check_ms) ||
    value.next_check_ms <= value.wait_started_ms ||
    value.next_check_ms > value.wait_deadline_ms ||
    !['cpu_delay', 'critical_memory', 'sampling'].includes(value.wait_reason)
  ) {
    return undefined;
  }
  const { wait_started_ms, wait_deadline_ms, next_check_ms, wait_reason } =
    value;
  return { wait_started_ms, wait_deadline_ms, next_check_ms, wait_reason };
}

/** @param {unknown} n */
function count(n) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new Error('invalid history count');
  }
  return n;
}

/** @param {any} values
 * @param {string[]} keys
 */
function counts(values, keys) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('invalid history counters');
  }
  return Object.fromEntries(
    keys
      .filter((key) => Object.hasOwn(values, key))
      .map((key) => [key, count(values[key])])
  );
}

/**
 * Keep deduplication, UTC boundaries and candidate identity in the host.
 *
 * @param {string} home
 * @returns {Promise<HistorySummary>}
 */
export async function readHistorySummary(home) {
  const { stdout } = await execute(HOST, ['history', '--json'], {
    env: { HOME: home, PATH: process.env.PATH },
    timeout: 10000,
    killSignal: 'SIGKILL',
    maxBuffer: 65536
  });
  const data = JSON.parse(stdout);
  if (
    data?.version !== 1 ||
    !Array.isArray(data.days) ||
    data.days.length > 8
  ) {
    throw new Error('invalid history');
  }
  const days = data.days.map((/** @type {any} */ row) => {
    if (typeof row.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.day)) {
      throw new Error('invalid history date');
    }
    return {
      day: row.day,
      wait_count: count(row.wait_count),
      pressure_wait_ms: count(row.pressure_wait_ms),
      capacity_wait_ms: count(row.capacity_wait_ms),
      repeat_ms: count(row.repeat_ms),
      failure_then_success: count(row.failure_then_success),
      unknown_pressure: count(row.unknown_pressure),
      outcomes: counts(row.outcomes, [
        'success',
        'failed',
        'unknown',
        'expired',
        'cancelled',
        'skipped',
        'condition_wait'
      ]),
      misses: counts(row.misses, [
        'changed',
        'missing',
        'failed',
        'pending',
        'unavailable',
        'policy',
        'explicit'
      ])
    };
  });
  return { warnings: count(data.warnings), days };
}

/**
 * @param {string} directory
 * @param {boolean} [private_dir]
 */
async function safeDirectory(directory, private_dir = true) {
  const stat = await lstat(directory);
  return (
    stat.isDirectory() &&
    stat.uid === UID &&
    (private_dir ? (stat.mode & 0o7777) === 0o700 : (stat.mode & 0o022) === 0)
  );
}

/** @param {import('node:fs').Stats} stat
 * @param {number} [limit]
 */
function privateFile(stat, limit = 65536) {
  return (
    stat.uid === UID &&
    stat.nlink === 1 &&
    stat.isFile() &&
    (stat.mode & 0o7777) === 0o600 &&
    stat.size <= limit
  );
}

/**
 * @param {string} file
 * @param {number} now
 */
async function record(file, now) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const limit =
      path.basename(file) === 'queue.json' ? 4 * 1024 * 1024 : 65536;
    if (!privateFile(await handle.stat(), limit)) {
      return null;
    }
    const data = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile())
    );
    return data?.version === 1 &&
      Number.isSafeInteger(data.at_ms) &&
      data.at_ms >= 0 &&
      data.at_ms <= now
      ? data
      : null;
  } finally {
    await handle.close();
  }
}

/**
 * @param {any} row
 * @param {string} name
 * @param {number} now
 */
function validRun(row, name, now) {
  return (
    row &&
    now - row.at_ms < RECORD_FRESH_MS &&
    typeof row.workspace === 'string' &&
    row.workspace.length > 0 &&
    row.workspace.length <= 510 &&
    [...row.workspace].length <= 255 &&
    !['.', '..'].includes(row.workspace) &&
    !/[/\\\p{C}\p{Z}]/u.test(row.workspace.replaceAll(' ', '')) &&
    typeof row.run_id === 'string' &&
    row.run_id.length > 0 &&
    name ===
      createHash('sha256')
        .update(row.workspace + '\n' + row.run_id)
        .digest('hex') +
        '.json' &&
    ['test', 'typecheck', 'install', 'build'].includes(row.kind) &&
    [row.bead_id, row.attempt_id].every(
      (value) => typeof value === 'string' || value === null
    ) &&
    Number.isSafeInteger(row.requested) &&
    row.requested > 0 &&
    (row.granted === null ||
      (Number.isSafeInteger(row.granted) &&
        row.granted >= 0 &&
        row.granted <= row.requested)) &&
    ['waiting', 'running'].includes(row.state) &&
    [
      'capacity',
      'repo_limit',
      'repo_operation',
      'reserved',
      'unknown',
      null
    ].includes(row.reason) &&
    Number.isSafeInteger(row.since_ms) &&
    row.since_ms >= 0 &&
    row.since_ms <= row.at_ms &&
    (row.next_check_ms === null ||
      (Number.isSafeInteger(row.next_check_ms) && row.next_check_ms >= 0))
  );
}

/**
 * The host's record of one run, read by its exact name.
 *
 * @param {string} workspace
 * @param {string} run_id
 */
function readRun(workspace, run_id) {
  const name =
    createHash('sha256')
      .update(workspace + '\n' + run_id)
      .digest('hex') + '.json';
  const row = privateRecord(
    path.join(
      os.homedir(),
      '.local',
      'state',
      'verification-resources',
      'v1',
      'runs',
      name
    )
  );
  return { name, row };
}

/**
 * The name the host files the runs of a repository under. It resolves links,
 * and a repository can be registered through one with another name.
 *
 * @param {string} repo
 */
export function workspaceName(repo) {
  try {
    return path.basename(realpathSync(repo));
  } catch {
    return path.basename(repo);
  }
}

/** @param {Record<string,string>} env
 * @param {number} started_at
 * @returns {number|null}
 */
export function verificationGroup(env, started_at) {
  const workspace = workspaceName(env.VERIFICATION_REPO_ROOT);
  try {
    const { row } = readRun(workspace, env.VERIFICATION_RUN_ID);
    if (
      row?.version === 1 &&
      row.origin === 'repo-ops' &&
      row.workspace === workspace &&
      row.run_id === env.VERIFICATION_RUN_ID &&
      row.attempt_id === env.VERIFICATION_ATTEMPT_ID &&
      row.target_sha === env.REPO_OPS_TARGET_SHA &&
      row.since_ms >= started_at &&
      row.state === 'running' &&
      Number.isSafeInteger(row.pgid) &&
      row.pgid > 1 &&
      row.pgid < 2 ** 31
    ) {
      return row.pgid;
    }
  } catch {
    // The group still needs an independent ownership check before a signal.
  }
  return null;
}

/**
 * How long ago the current check of an operation stopped waiting for a host
 * seat, or 0 while it still waits. The wait is no silence of the check, so a
 * silence limit starts here. Null leaves that limit alone: only a fresh record
 * of this exact run and target counts, so a dead waiter extends nothing.
 *
 * @param {{ workspace: string, run_id: string, target_sha: string|null, clock?: () => number }} run
 * @returns {number|null}
 */
export function sinceSeatWait({
  workspace,
  run_id,
  target_sha,
  clock = Date.now
}) {
  /** @type {number|null} */
  let latest = null;
  for (const suffix of CHECK_SUFFIXES) {
    try {
      const { row } = readRun(workspace, run_id + suffix);
      // The host may replace the record at any time. Only a clock read after
      // it can judge its age.
      const now = clock();
      if (
        row?.version !== 1 ||
        row.workspace !== workspace ||
        row.run_id !== run_id + suffix ||
        row.target_sha !== target_sha ||
        !(row.at_ms <= now && now - row.at_ms < RECORD_FRESH_MS) ||
        !(row.since_ms <= now)
      ) {
        continue;
      }
      if (row.state === 'waiting') {
        return 0;
      }
      if (row.state === 'running') {
        latest = Math.min(latest ?? Infinity, now - row.since_ms);
      }
    } catch {
      // An unreadable record is no evidence of a wait.
    }
  }
  return latest;
}

/**
 * Whether the host ended a check of this operation before its command began.
 * Only the record tells that from a check that ran and exited with the same
 * 124, and an earlier host never writes it. The record is final, so its age
 * does not matter, but one from before `since_ms` is about an earlier run.
 *
 * @param {{ workspace: string, run_id: string, target_sha: string|null, since_ms: number }} run
 */
export function checkNotRun({ workspace, run_id, target_sha, since_ms }) {
  return CHECK_SUFFIXES.some((suffix) => {
    try {
      const { row } = readRun(workspace, run_id + suffix);
      return (
        row?.version === 1 &&
        row.workspace === workspace &&
        row.run_id === run_id + suffix &&
        row.target_sha === target_sha &&
        row.state === 'finished' &&
        row.not_run === true &&
        Number.isSafeInteger(row.at_ms) &&
        !(row.at_ms < since_ms)
      );
    } catch {
      // An unreadable record proves nothing about the command.
      return false;
    }
  });
}

/**
 * What the host last recorded about one installation of this repository. The
 * run id is made for that installation alone, so no other issue's wait can be
 * taken for it. Null means that nothing current is known.
 *
 * @param {string} run_id
 * @param {() => number} [clock]
 * @returns {InstallProgress|null}
 */
export function readInstall(run_id, clock = Date.now) {
  try {
    const { name, row } = readRun('beads-ui', run_id);
    // As in sinceSeatWait, only a clock read after the record can judge it.
    const now = clock();
    if (
      row?.version !== 1 ||
      row.kind !== 'install' ||
      !(row.at_ms <= now) ||
      !validRun(row, name, now)
    ) {
      return null;
    }
    if (row.state === 'running') {
      return { state: 'running' };
    }
    const shown = displayRun(/** @type {Run} */ (row));
    // A load wait is recorded as a lack of seats too. Without its own cause it
    // is only a wait.
    const reason = row.wait_kind ? shown.wait_reason : shown.reason;
    return reason && reason !== 'unknown' && reason !== 'repo_operation'
      ? { state: 'waiting', reason }
      : { state: 'waiting' };
  } catch {
    // An unreadable record leaves the installation undescribed.
    return null;
  }
}

/**
 * @param {any} row
 * @returns {Policy}
 */
function policyOf(row) {
  const initial = /** @type {const} */ ({
    mode: 'observe',
    target: null,
    reason: null,
    recommended: null
  });
  if (
    !row ||
    !['observe', 'auto', 'fixed'].includes(row.mode) ||
    !Number.isSafeInteger(row.target) ||
    row.target < 1 ||
    typeof row.reason !== 'string' ||
    !row.revision ||
    typeof row.revision !== 'object' ||
    Array.isArray(row.revision) ||
    !(
      (row.comparison_id === null && Object.keys(row.revision).length === 0) ||
      (typeof row.comparison_id === 'string' &&
        /^[0-9a-f]{64}$/.test(row.comparison_id) &&
        WORKSPACES.every((repo) => /^[0-9a-f]{40}$/.test(row.revision[repo])))
    ) ||
    !(row.mode === 'fixed' ? ['beads-ui'] : WORKSPACES).every(
      (repo) =>
        Number.isSafeInteger(row.limits?.[repo]) &&
        row.limits[repo] > 0 &&
        Number.isSafeInteger(row.recommended?.[repo]) &&
        row.recommended[repo] >= 0 &&
        row.recommended[repo] <= row.limits[repo]
    )
  ) {
    return initial;
  }
  const reason = [
    'initial',
    'owner',
    'sampling',
    'pressure_unavailable',
    'cpu_delay',
    'critical_memory',
    'recovery',
    'criteria',
    'insufficient',
    'rollback',
    'simulation'
  ].includes(row.reason)
    ? row.reason
    : null;
  return {
    mode: row.mode,
    target: row.target,
    reason,
    recommended: row.recommended['beads-ui'],
    limits: Object.fromEntries(
      WORKSPACES.filter(
        (repo) => Number.isSafeInteger(row.limits[repo]) && row.limits[repo] > 0
      ).map((repo) => [repo, row.limits[repo]])
    )
  };
}

/**
 * @param {string} home
 * @param {number} now
 */
export async function readVerificationRecords(home, now) {
  const base = path.join(
    home,
    '.local',
    'state',
    'verification-resources',
    'v1'
  );
  /** @type {Run[]} */
  const runs = [];
  const missing = {
    base: null,
    policy: policyOf(null),
    runs,
    available: false
  };
  try {
    let current = home;
    for (const dir of ['.local', 'state', 'verification-resources', 'v1']) {
      current = path.join(current, dir);
      if (
        !(await safeDirectory(current, dir !== 'state' && dir !== '.local'))
      ) {
        return missing;
      }
    }
  } catch {
    return missing;
  }
  const policy = policyOf(
    await record(path.join(base, 'policy.json'), now).catch(() => null)
  );
  const directory = path.join(base, 'runs');
  const unavailable = { base, policy, runs, available: false };
  if (!(await safeDirectory(directory).catch(() => false))) {
    return unavailable;
  }
  const stat = await lstat(directory).catch(() => null);
  if (!stat) {
    return unavailable;
  }
  // All writes replace the directory entry. No recent replacements means
  // that even the newest heartbeat has expired.
  if (now - stat.mtimeMs < 15000) {
    const files = await readdir(directory).catch(() => null);
    if (!files) {
      return unavailable;
    }
    const names = files.filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
    // Keep finished receipts out of the read path without opening every file.
    for (let i = 0; i < names.length; i += 32) {
      await Promise.all(
        names.slice(i, i + 32).map(async (name) => {
          const file = path.join(directory, name);
          try {
            const stat = await lstat(file);
            if (!privateFile(stat) || now - stat.mtimeMs > 15000) {
              return;
            }
            const row = await record(file, now);
            if (validRun(row, name, now)) {
              runs.push(row);
            }
          } catch {
            // A concurrent replacement or unreadable record affects only this run.
          }
        })
      );
    }
  }
  runs.sort(
    (a, b) => a.since_ms - b.since_ms || a.run_id.localeCompare(b.run_id)
  );
  return { base, policy, runs, available: true };
}

/** @type {Record<string,string>} */
const ISSUE_PREFIXES = {
  'beads-ui': 'UI',
  dotfiles: 'dotfiles',
  'hermes-ops': 'hermes-ops'
};

/**
 * Only a folder below `.worktrees` can name an issue. Review and verification
 * folders sit one level deeper and may use lowercase or a leading word.
 *
 * @param {string} workspace
 * @param {string} directory
 * @returns {RunIssue|null}
 */
export function folderIssue(workspace, directory) {
  const parts = directory.split(path.sep);
  const start = parts.lastIndexOf('.worktrees') + 1;
  const prefix = Object.hasOwn(ISSUE_PREFIXES, workspace)
    ? ISSUE_PREFIXES[workspace]
    : null;
  if (!start || !prefix) {
    return null;
  }
  const nested = parts[start]?.startsWith('.');
  const name = parts[nested ? start + 1 : start] ?? '';
  const id = '-([0-9a-z]{3,5}(?:\\.\\d+)*)(?=-|$)';
  const match = nested
    ? new RegExp('(?:^|-)' + prefix + id, 'i').exec(name)
    : new RegExp('^' + prefix + id).exec(name);
  return match
    ? { id: prefix + '-' + match[1].toLowerCase(), source: 'folder' }
    : null;
}

/**
 * Read the working folders of several processes in one call.
 *
 * @param {number[]} pids
 * @returns {Promise<Map<number,string>>}
 */
async function readFolders(pids) {
  // lsof exits 1 when any one process is gone but still prints the others.
  const { stdout } = await execute(
    '/usr/sbin/lsof',
    ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn'],
    { timeout: 1000, killSignal: 'SIGKILL' }
  ).catch((error) => ({ stdout: String(error.stdout ?? '') }));
  /** @type {Map<number,string>} */
  const folders = new Map();
  let pid = 0;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
    } else if (line.startsWith('n/')) {
      folders.set(pid, line.slice(1));
    }
  }
  return folders;
}

/**
 * Name the issue of each run for display. This never establishes ownership:
 * usage and slots still follow the verified process tree only.
 *
 * @param {(pids:number[])=>Promise<Map<number,string>>} [read]
 */
export function createRunIssues(read = readFolders) {
  /** @type {Map<string,RunIssue|null>} */
  let known = new Map();
  /**
   * @param {string} base
   * @param {Run[]} runs
   * @param {Map<number,{pgid:number,started_at:number}>} table
   * @param {number} now
   * @returns {Promise<(RunIssue|null|undefined)[]>}
   */
  return async function resolve(base, runs, table, now) {
    /** @type {typeof known} */
    const next = new Map();
    /** @type {Map<string,number>} */
    const pending = new Map();
    const keys = runs.map((run) =>
      createHash('sha256')
        .update(run.workspace + '\n' + run.run_id)
        .digest('hex')
    );
    /** @type {any[]|undefined} */
    let queue;
    for (const [index, run] of runs.entries()) {
      const key = keys[index];
      if (run.bead_id && run.bead_id !== 'manual') {
        if (/^[A-Za-z][\w.-]{0,63}$/.test(run.bead_id)) {
          next.set(key, { id: run.bead_id, source: 'record' });
        }
        continue;
      }
      // An operation that covers several issues has an attempt but no issue.
      if (run.attempt_id) {
        continue;
      }
      const saved = known.get(key);
      if (saved !== undefined) {
        next.set(key, saved);
        continue;
      }
      if (!queue) {
        const data = await record(path.join(base, 'queue.json'), now).catch(
          () => null
        );
        queue = Object.values(data?.rows ?? {});
      }
      const runner = queue.find((row) => row?.run_key === key)?.runner_pid;
      const parent = table.get(runner);
      const leader = run.pgid ? table.get(run.pgid) : undefined;
      if (parent && parent.started_at <= run.since_ms + 1000) {
        pending.set(key, runner);
      } else if (
        run.pgid &&
        leader?.pgid === run.pgid &&
        leader.started_at >= run.since_ms - 1000 &&
        leader.started_at <= run.at_ms
      ) {
        pending.set(key, run.pgid);
      }
    }
    if (pending.size) {
      const folders = await read([...new Set(pending.values())]).catch(
        () => new Map()
      );
      for (const [index, run] of runs.entries()) {
        const folder = folders.get(pending.get(keys[index]) ?? 0);
        if (folder) {
          next.set(keys[index], folderIssue(run.workspace, folder));
        }
      }
    }
    known = next;
    return keys.map((key) => next.get(key));
  };
}

/**
 * @param {Run} run
 * @param {RunIssue|null} [issue]
 */
export function displayRun(run, issue) {
  const {
    workspace,
    at_ms,
    state,
    reason,
    since_ms,
    next_check_ms,
    kind,
    granted,
    requested
  } = run;
  const pressure =
    state === 'waiting' &&
    reason === 'capacity' &&
    granted === 0 &&
    run.wait_kind === 'resource_wait' &&
    run.wait_started_ms === since_ms &&
    pressureWait(run);
  const seat = Object.fromEntries(
    SEAT_WAIT_FIELDS.filter(
      (name) => state === 'waiting' && Number.isSafeInteger(run[name])
    ).map((name) => [name, run[name]])
  );
  const metrics = /** @type {const} */ ([
    'initial_granted',
    'current_granted',
    'peak_granted',
    'issue_granted',
    'pending',
    'running'
  ]);
  const { effective_scope, origin, diagnostic_gap, parallelism_known } = run;
  return {
    workspace,
    at_ms,
    state,
    reason,
    since_ms,
    next_check_ms,
    kind,
    granted,
    requested,
    ...(effective_scope === 'full' || effective_scope === 'short'
      ? { effective_scope }
      : {}),
    ...(origin === 'repo-ops' || origin === 'issue' || origin === 'direct'
      ? { origin }
      : {}),
    ...Object.fromEntries(
      metrics.flatMap((name) => {
        const value = run[name];
        return typeof value === 'number' &&
          Number.isSafeInteger(value) &&
          value >= 0
          ? [[name, value]]
          : [];
      })
    ),
    ...(typeof diagnostic_gap === 'boolean' ? { diagnostic_gap } : {}),
    ...(typeof parallelism_known === 'boolean' ? { parallelism_known } : {}),
    ...(pressure
      ? { wait_kind: /** @type {const} */ ('resource_wait'), ...pressure }
      : {}),
    ...seat,
    ...(issue === undefined ? {} : { issue })
  };
}

/**
 * @param {string} base
 * @param {object} sample
 * @param {string} [name]
 */
export async function writePressure(base, sample, name = 'pressure.json') {
  if (!(await safeDirectory(base))) {
    throw new Error('unsafe pressure directory');
  }
  const target = path.join(base, name);
  const previous = await lstat(target).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return null;
  });
  if (previous && !privateFile(previous)) {
    throw new Error('unsafe pressure file');
  }
  const temp = path.join(base, '.pressure-' + randomUUID());
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(sample));
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

/**
 * A 15-minute file stays within the v1 read limit. Keep at most one sample
 * per five-second interval even across restarts. This archive is never used
 * to reconstruct the live decision window.
 *
 * @param {string} base
 * @param {PressurePoint} point
 */
export async function archivePressure(base, point) {
  const directory = path.join(base, 'machine-samples');
  await mkdir(directory, { mode: 0o700 }).catch((err) => {
    if (err.code !== 'EEXIST') {
      throw err;
    }
  });
  if (!(await safeDirectory(directory))) {
    throw new Error('unsafe archive directory');
  }
  const tick = Math.floor(point.at_ms / SAMPLE_PERIOD);
  const cutoff = tick - MAX_SAMPLES + 1;
  const first = Math.floor(cutoff / SAMPLES_PER_FILE);
  const current = Math.floor(tick / SAMPLES_PER_FILE);
  const files = await readdir(directory);
  for (const file of files) {
    if (/^\d+\.json$/.test(file) && Number(file.slice(0, -5)) < first) {
      const expired = path.join(directory, file);
      if (privateFile(await lstat(expired))) {
        await unlink(expired);
      }
    }
  }
  for (const index of [current, first]) {
    const name = index + '.json';
    const row = files.includes(name)
      ? await record(path.join(directory, name), point.at_ms)
      : null;
    const samples = Array.isArray(row?.samples) ? row.samples : [];
    const kept = samples.filter((/** @type {PressurePoint} */ sample) => {
      const slot = Math.floor(sample.at_ms / SAMPLE_PERIOD);
      return (
        slot >= cutoff &&
        slot < tick &&
        Math.floor(slot / SAMPLES_PER_FILE) === index
      );
    });
    if (index === current) {
      kept.push(point);
    } else if (kept.length === samples.length) {
      continue;
    } else if (!kept.length) {
      await unlink(path.join(directory, name));
      continue;
    }
    await writePressure(
      directory,
      {
        version: 1,
        at_ms: point.at_ms,
        samples: kept.slice(-SAMPLES_PER_FILE)
      },
      name
    );
  }
}
