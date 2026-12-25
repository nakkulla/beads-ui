import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { readInstall, sinceSeatWait } from './verification-records.js';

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
