import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../test/remove-temp-dir.js';

// Waits on REAL child processes (git, node, python), so wall time here is
// process startup under the load the parallel suite creates, not product work.
// Assertions are unchanged; only the waiting budget is sized for that load.
vi.setConfig({ testTimeout: 30_000 });

/** @type {string[]} */
const temporary_repos = [];
// Assembled rather than written so this test file is not itself a reader of
// the retired vocabulary the checker forbids.
const CHECKER_NAME = ['check', 'repo', 'deploy', 'provider', 'retired.js'].join(
  '-'
);

afterEach(() => {
  for (const repo of temporary_repos.splice(0)) {
    removeTempDir(repo);
  }
});

/**
 * @param {string} name
 * @param {string} source
 */
function createTree(name, source) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `bdui-check-${name}-`));
  temporary_repos.push(repo);
  const scripts = path.join(repo, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.copyFileSync(
    path.join(process.cwd(), 'scripts', CHECKER_NAME),
    path.join(scripts, CHECKER_NAME)
  );
  fs.chmodSync(path.join(scripts, CHECKER_NAME), 0o755);
  fs.mkdirSync(path.join(repo, 'server'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'server', 'fixture.js'), source);
  execFileSync('git', ['init', '--quiet'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], {
    cwd: repo
  });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: repo });
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: repo });
  return repo;
}

/**
 * @param {string[]} args
 * @param {string} [root]
 */
function runChecker(args, root = process.cwd()) {
  return spawnSync('node', [`scripts/${CHECKER_NAME}`, ...args], {
    cwd: root,
    encoding: 'utf8'
  });
}

test('accepts a clean current checkout', () => {
  const result = runChecker([]);

  expect(result.status).toBe(0);
});

test('checks a pinned repository tree reference', () => {
  const repo = createTree('clean', 'export const value = 1;\n');
  const result = runChecker(['--repo', repo, '--ref', 'HEAD']);

  expect(result.status).toBe(0);
});

test('accepts a checker only its owner can execute', () => {
  const repo = createTree('owner-only', 'export const value = 1;\n');
  fs.chmodSync(path.join(repo, 'scripts', CHECKER_NAME), 0o700);

  const result = runChecker([], repo);

  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

test('rejects a checker file without execute permission', () => {
  const repo = createTree('non-executable', 'export const value = 1;\n');
  fs.chmodSync(path.join(repo, 'scripts', CHECKER_NAME), 0o644);

  const result = runChecker([], repo);

  expect(result.status).toBe(1);
  expect(result.stderr).toBe(`not executable: scripts/${CHECKER_NAME}\n`);
});

test('rejects a checker recorded as non-executable in a pinned tree', () => {
  const repo = createTree('recorded-mode', 'export const value = 1;\n');
  execFileSync(
    'git',
    ['update-index', '--chmod=-x', `scripts/${CHECKER_NAME}`],
    { cwd: repo }
  );
  execFileSync('git', ['commit', '--quiet', '-m', 'drop mode'], { cwd: repo });

  const result = runChecker(['--repo', repo, '--ref', 'HEAD']);

  expect(result.status).toBe(1);
  expect(result.stderr).toBe(`not executable: scripts/${CHECKER_NAME}\n`);
});

test.each([
  ['provider client module', ['deployment', 'job'].join('-')],
  ['recovery saga module', ['deployment', 'recovery'].join('-')],
  ['provider control binary', ['repo', 'deployctl'].join('-')],
  ['provider status call', ['deployment', 'Status'].join('')],
  ['row generation field', ['deployment', 'generation'].join('_')],
  ['retired declaration reader', ['resolve', 'Verify', 'At'].join('')],
  ['retired ws message', ['worker', 'deployment', 'retry'].join('-')]
])('rejects a forbidden %s in a pinned repository tree', (_, token) => {
  const repo = createTree('forbidden', `export const value = '${token}';\n`);
  const result = runChecker(['--repo', repo, '--ref', 'HEAD']);

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`server/fixture.js: ${token}`);
});

test('rejects a retired module that came back', () => {
  const repo = createTree('resurrected', 'export const value = 1;\n');
  fs.mkdirSync(path.join(repo, 'server', 'worker'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'server', 'worker', 'repo-ops.js'),
    'export const value = 1;\n'
  );
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '--quiet', '-m', 'resurrect'], { cwd: repo });

  const result = runChecker(['--repo', repo, '--ref', 'HEAD']);

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'deleted file remains: server/worker/repo-ops.js'
  );
});
