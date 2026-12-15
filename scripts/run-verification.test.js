import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createLockManager } from '../server/worker/locks.js';
import { createWorktreeManager } from '../server/worker/worktree.js';
import { removeTempDir } from '../test/remove-temp-dir.js';

const RUNNER = fileURLToPath(new URL('./run-verification.js', import.meta.url));
const CORES = os.availableParallelism();
/** @type {string} */
let home;
/** @type {string} */
let cwd;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-lease-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  cwd = path.join(home, 'beads-ui', '.worktrees', 'UI-1');
  fs.mkdirSync(path.join(cwd, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({
      name: 'beads-ui',
      scripts: {
        'ci:verified': 'node scripts/run-verification.js install npm ci'
      }
    })
  );
  fs.writeFileSync(path.join(cwd, 'package-lock.json'), '{}');
  fs.writeFileSync(
    path.join(cwd, 'scripts', 'run-verification.js'),
    'process.exit(99)'
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('VERIFICATION_') || key === 'VITEST_MAX_WORKERS') {
      vi.stubEnv(key, undefined);
    }
  }
  fs.writeFileSync(
    path.join(bin, 'verification-resources'),
    `#!/bin/sh
printf "%s\\n" "$@" > "$HOME/lease"
while [ "$1" != -- ]; do
  if [ "$1" = --requested ]; then requested=$2; fi
  shift
done
shift
export VERIFICATION_GRANTED=\${FAKE_GRANT:-$requested} VERIFICATION_MODE=\${FAKE_MODE:-observe}
if [ "$EXPIRE" = yes ]; then export VERIFICATION_DEADLINE_MS=1; fi
exec "$@"
`,
    { mode: 0o755 }
  );
  for (const tool of ['npm', 'vitest']) {
    fs.writeFileSync(
      path.join(bin, tool),
      `#!/bin/sh
printf "%s\\n" "$@" >> "$HOME/command"
if [ "$FAIL_NPM" = yes ]; then echo 'install failure' >&2; exit 3; fi
`,
      { mode: 0o755 }
    );
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(home);
});

/** @param {string} name */
function read(name) {
  const file = path.join(home, name);
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n')
    : [];
}

/** @param {string[]} args */
function runTest(args) {
  const result = spawnSync(
    process.execPath,
    [RUNNER, 'test', 'vitest', ...args],
    { cwd, encoding: 'utf8' }
  );
  expect(result.status, result.stderr).toBe(0);
  const lease = read('lease');
  return {
    requested: Number(lease[lease.indexOf('--requested') + 1]),
    args: read('command')
  };
}

test('preserves explicit concurrency above the default in observe', () => {
  const args = ['run', '--maxWorkers=' + String(CORES + 2), 'one.test.js'];

  const result = runTest(args);

  expect(result).toEqual({ requested: CORES + 2, args });
});

test('keeps a filtered watch at its original concurrency without rewriting observe arguments', () => {
  const args = ['one.test.js', '--reporter=dot'];

  const result = runTest(args);

  expect(result).toEqual({
    requested: Math.max(1, Math.floor(CORES / 2)),
    args
  });
});

test.each(['fixed', 'auto'])(
  'caps explicit Vitest workers at the %s grant',
  (mode) => {
    vi.stubEnv('FAKE_MODE', mode);
    vi.stubEnv('FAKE_GRANT', '2');

    const result = runTest(['run', '--max-workers', '8']);

    expect(result).toEqual({
      requested: 8,
      args: ['run', '--max-workers', '2']
    });
  }
);

test('keeps serial file execution regardless of a following explicit worker count', () => {
  vi.stubEnv('FAKE_MODE', 'auto');

  const result = runTest(['run', '--no-file-parallelism', '--maxWorkers=8']);

  expect(result).toEqual({
    requested: 1,
    args: ['run', '--no-file-parallelism', '--maxWorkers=1']
  });
});

test('runs the trusted installer in the fresh beads-ui checkout with the original options and deadline', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toBe('ok');
  const lease = read('lease');
  expect(lease.slice(0, 5)).toEqual([
    'run',
    '--workspace',
    'beads-ui',
    '--kind',
    'install'
  ]);
  expect(Number(lease[lease.indexOf('--wait-seconds') + 1])).toBeGreaterThan(0);
  expect(
    Number(lease[lease.indexOf('--wait-seconds') + 1])
  ).toBeLessThanOrEqual(300);
  expect(read('command')).toEqual([
    'ci',
    '--prefer-offline',
    '--no-audit',
    '--no-fund'
  ]);
});

test('keeps the fresh checkout optional install error visible', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });
  vi.stubEnv('FAIL_NPM', 'yes');

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toBe('failed:install failure');
});

test('starts no install after a lease waits beyond the outer deadline', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });
  vi.stubEnv('EXPIRE', 'yes');

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toMatch(/^failed:/);
  expect(read('command')).toEqual([]);
});

test('preserves plain npm ci for an unrelated checkout advertising a script', async () => {
  const manager = createWorktreeManager({ locks: createLockManager() });
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ name: 'other', scripts: { 'ci:verified': 'exit 55' } })
  );

  const outcome = await manager.installDependencies({ path: cwd });

  expect(outcome).toBe('ok');
  expect(read('lease')).toEqual([]);
  expect(read('command')).toEqual([
    'ci',
    '--prefer-offline',
    '--no-audit',
    '--no-fund'
  ]);
});
