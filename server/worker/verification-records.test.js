import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  createRunIssues,
  displayRun,
  readInstall,
  readVerificationRecords,
  sinceSeatWait,
  verificationGroup,
  workspaceName
} from './verification-records.js';

const TARGET = 'a'.repeat(40);
/** @type {string} */
let home;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-records-'));
  vi.stubEnv('HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(home);
});

/**
 * @param {string} run_id
 * @param {object} row
 * @param {number} [mode]
 */
function writeRun(run_id, row, mode = 0o600) {
  const directory = path.join(
    home,
    '.local/state/verification-resources/v1/runs'
  );
  const name = createHash('sha256')
    .update('beads-ui\n' + run_id)
    .digest('hex');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(row));
  // A strict umask would make even an open file private.
  fs.chmodSync(file, mode);
}

/** @param {number} at_ms */
function writeWaiting(at_ms) {
  writeRun('run-1/test', {
    version: 1,
    at_ms,
    workspace: 'beads-ui',
    run_id: 'run-1/test',
    target_sha: TARGET,
    state: 'waiting',
    since_ms: 1000
  });
}

const NOW = 50000;
/** The record the host writes for an installation without an issue. */
const INSTALL = {
  version: 1,
  at_ms: NOW - 1000,
  workspace: 'beads-ui',
  run_id: 'one/install',
  kind: 'install',
  bead_id: null,
  attempt_id: null,
  requested: 1,
  granted: 0,
  state: 'waiting',
  reason: 'repo_limit',
  since_ms: NOW - 9000,
  next_check_ms: NOW
};
const PRESSURE = {
  reason: 'capacity',
  wait_kind: 'resource_wait',
  wait_started_ms: NOW - 9000,
  wait_deadline_ms: NOW - 9000 + 120000,
  next_check_ms: NOW + 4000
};

test('reads a new workspace waiting for its operation without inventing counts', async () => {
  const directory = path.join(
    home,
    '.local/state/verification-resources/v1/runs'
  );
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const workspace of [
    '분석 A',
    '.',
    '..',
    'bad/name',
    'x\\y',
    'x\n',
    'a'.repeat(256)
  ]) {
    const key = createHash('sha256')
      .update(workspace + '\nstep')
      .digest('hex');
    fs.writeFileSync(
      path.join(directory, key + '.json'),
      JSON.stringify({
        ...INSTALL,
        kind: 'test',
        workspace,
        run_id: 'step',
        reason: 'repo_operation',
        effective_scope: 'full',
        origin: 'repo-ops',
        diagnostic_gap: true,
        pending: -1,
        running: null
      }),
      { mode: 0o600 }
    );
  }

  const { runs } = await readVerificationRecords(home, NOW);

  expect(runs).toHaveLength(1);
  const projected = displayRun(runs[0]);
  expect(projected).toMatchObject({
    workspace: '분석 A',
    reason: 'repo_operation',
    effective_scope: 'full',
    origin: 'repo-ops',
    diagnostic_gap: true
  });
  expect(projected).not.toHaveProperty('pending');
  expect(projected).not.toHaveProperty('running');
});

test('keeps the waiting issue when a queue contains large file lists', async () => {
  const run = /** @type {import('./verification-records.js').Run} */ (INSTALL);
  const run_key = createHash('sha256')
    .update('beads-ui\none/install')
    .digest('hex');
  const rows = {
    first: {
      run_key,
      runner_pid: 42,
      allocation: { pending: Array(1200).fill('0'.repeat(64)) }
    }
  };
  fs.writeFileSync(
    path.join(home, 'queue.json'),
    JSON.stringify({ version: 1, at_ms: NOW, rows }),
    { mode: 0o600 }
  );
  const resolve = createRunIssues(
    async (pids) =>
      new Map(pids.map((pid) => [pid, '/repo/.worktrees/UI-1234']))
  );

  const issues = await resolve(
    home,
    [run],
    new Map([[42, { pgid: 42, started_at: 1 }]]),
    NOW
  );

  expect(issues).toEqual([{ id: 'UI-1234', source: 'folder' }]);
});

test('sees a wait whose record the host replaces during the lookup', () => {
  let now_ms = 5000;
  writeWaiting(now_ms);
  // Every reading of the clock is followed by a newer record.
  const clock = () => {
    const at_ms = now_ms;
    now_ms += 10;
    writeWaiting(now_ms);
    return at_ms;
  };

  const waited = sinceSeatWait({
    workspace: 'beads-ui',
    run_id: 'run-1',
    target_sha: TARGET,
    clock
  });

  expect(waited).toBe(0);
});

test('finds the runner of a repository registered under another name', () => {
  const repo = path.join(home, 'beads-ui');
  const alias = path.join(home, 'alias');
  fs.mkdirSync(repo);
  fs.symlinkSync(repo, alias);
  writeRun('attempt', {
    version: 1,
    origin: 'repo-ops',
    workspace: 'beads-ui',
    run_id: 'attempt',
    attempt_id: 'attempt',
    target_sha: TARGET,
    state: 'running',
    since_ms: 1000,
    pgid: 4242
  });

  const group = verificationGroup(
    {
      VERIFICATION_REPO_ROOT: alias,
      VERIFICATION_RUN_ID: 'attempt',
      VERIFICATION_ATTEMPT_ID: 'attempt',
      REPO_OPS_TARGET_SHA: TARGET
    },
    1000
  );

  expect(group).toBe(4242);
});

test('keeps the registered name of a repository that is gone', () => {
  expect(workspaceName(path.join(home, 'gone'))).toBe('gone');
});

test.each(['bd-release-guard', 'bd-release-tier'])(
  'sees the wait of the extra dotfiles stage %s',
  (stage) => {
    writeRun('run-1/' + stage, {
      version: 1,
      at_ms: NOW,
      workspace: 'beads-ui',
      run_id: 'run-1/' + stage,
      target_sha: TARGET,
      state: 'waiting',
      since_ms: 1000
    });

    const waited = sinceSeatWait({
      workspace: 'beads-ui',
      run_id: 'run-1',
      target_sha: TARGET,
      clock: () => NOW
    });

    expect(waited).toBe(0);
  }
);

test.each([
  ['repo_limit', {}],
  ['capacity', { reason: 'capacity' }],
  ['reserved', { reason: 'reserved' }],
  ['cpu_delay', { ...PRESSURE, wait_reason: 'cpu_delay' }],
  ['critical_memory', { ...PRESSURE, wait_reason: 'critical_memory' }],
  ['sampling', { ...PRESSURE, wait_reason: 'sampling' }]
])('tells that an installation waits for %s', (reason, change) => {
  writeRun('one/install', { ...INSTALL, ...change });

  const seen = readInstall('one/install', () => NOW);

  expect(seen).toEqual({ state: 'waiting', reason });
});

test.each([
  ['the host does not know the reason', { reason: 'unknown' }],
  ['the reason is absent', { reason: null }],
  ['a load wait names no usable cause', { ...PRESSURE, wait_reason: 'other' }]
])('tells only that an installation waits when %s', (_name, change) => {
  writeRun('one/install', { ...INSTALL, ...change });

  const seen = readInstall('one/install', () => NOW);

  expect(seen).toEqual({ state: 'waiting' });
});

test('tells that an installation runs once it holds a seat', () => {
  writeRun('one/install', {
    ...INSTALL,
    state: 'running',
    granted: 1,
    reason: null,
    next_check_ms: null
  });

  const seen = readInstall('one/install', () => NOW);

  expect(seen).toEqual({ state: 'running' });
});

test.each([
  ['stopped being replaced', { at_ms: NOW - 15000, since_ms: 0 }],
  ['comes from the future', { at_ms: NOW + 1 }],
  ['names another run', { run_id: 'two/install' }],
  ['names another workspace', { workspace: 'dotfiles' }],
  ['is no installation', { kind: 'test' }],
  ['has ended', { state: 'finished' }],
  ['has another version', { version: 2 }]
])('knows nothing of an installation whose record %s', (_name, change) => {
  writeRun('one/install', { ...INSTALL, ...change });

  const seen = readInstall('one/install', () => NOW);

  expect(seen).toBeNull();
});

test('knows nothing of an installation without a private record', () => {
  writeRun('open/install', { ...INSTALL, run_id: 'open/install' }, 0o644);

  const seen = ['open/install', 'missing/install'].map((run_id) =>
    readInstall(run_id, () => NOW)
  );

  expect(seen).toEqual([null, null]);
});
