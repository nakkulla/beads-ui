import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { watchProgress } from './repo-operation-runner-watchdog.js';
import { createRepoOperationRunner } from './repo-operation-runner.js';

// Real detached processes under a parallel suite: size waits for load.
vi.setConfig({ testTimeout: 30_000 });

const PROCESS_WAIT_MS = 15_000;

/** @type {string} */
let root;
/** @type {Array<import('node:child_process').ChildProcess>} */
let bystanders = [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-operation-cancel-'));
  process.env.XDG_STATE_HOME = path.join(root, 'state');
  bystanders = [];
});

afterEach(() => {
  for (const child of bystanders) {
    child.kill('SIGKILL');
  }
  delete process.env.XDG_STATE_HOME;
  removeTempDir(root);
});

/**
 * @param {() => unknown} check
 */
async function eventually(check) {
  const deadline = Date.now() + PROCESS_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      check();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  check();
}

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Start one isolated script that records its own and a same-group child's pid
 * and then waits far longer than the test.
 *
 * @param {{ kind?: 'verify'|'deploy', ignore_term?: boolean }} [options]
 */
async function launchLongScript(options = {}) {
  const script = path.join(root, 'long.cjs');
  const ready = path.join(root, 'ready.json');
  const trap = options.ignore_term ? "process.on('SIGTERM', () => {});" : '';
  fs.writeFileSync(
    script,
    `#!${process.execPath}
const fs = require('node:fs');
const child = require('node:child_process').spawn(process.execPath, ['-e',
  ${JSON.stringify(`${trap} setTimeout(() => {}, 60000);`)}
], { stdio: 'ignore' });
${trap}
fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, child: child.pid }));
setTimeout(() => {}, 60000);
`,
    { mode: 0o755 }
  );
  const runner = createRepoOperationRunner({
    term_grace_ms: 300,
    processController: {
      capture: () => ({
        ok: true,
        identity: { pid: 1, pgid: 1, started_at: 1 }
      }),
      probe: () => ({ state: 'owned' }),
      signal: () => ({ ok: true, state: 'owned' }),
      terminate: async () => ({ ok: true, state: 'gone', forced: false })
    }
  });
  const started = await runner.start({
    workspace: root,
    operation_id: 'long',
    attempt_id: 'one',
    script_path: script,
    cwd: root,
    target_sha: 'a'.repeat(40),
    target_base: 'main',
    timeout_ms: 20_000,
    ...(options.kind
      ? { kind: options.kind, timeout_mode: /** @type {const} */ ('progress') }
      : {})
  });
  if (!started.ok) {
    throw new Error('runner did not start');
  }
  /** @type {{pid: number, child: number}|null} */
  let pids = null;
  await eventually(() => {
    pids = JSON.parse(fs.readFileSync(ready, 'utf8'));
  });
  const launch = runner.readLaunchMarker(root, 'long', 'one');
  if (!launch || !pids) {
    throw new Error('script did not report readiness');
  }
  return {
    launch,
    pids: /** @type {{pid: number, child: number}} */ (pids),
    marker: () => runner.readMarker(root, 'long', 'one')
  };
}

describe('RepoOperation running cancel', () => {
  test('advertises the cancel capability in the launch handshake', async () => {
    const run = await launchLongScript({ kind: 'verify' });

    expect(run.launch.cancel).toBe(true);

    process.kill(run.launch.pid, 'SIGUSR2');
    await eventually(() => expect(run.marker()).not.toBeNull());
  });

  test.each(/** @type {const} */ (['verify', undefined]))(
    'ends the whole script group and marks the run cancelled (%s mode)',
    async (kind) => {
      const run = await launchLongScript(kind ? { kind } : {});

      process.kill(run.launch.pid, 'SIGUSR2');

      await eventually(() => expect(run.marker()).not.toBeNull());
      expect(run.marker()).toMatchObject({
        cancelled: true,
        timed_out: false,
        cleanup_unconfirmed: false
      });
      expect(alive(run.pids.pid)).toBe(false);
      expect(alive(run.pids.child)).toBe(false);
    }
  );

  test('leaves an unrelated process running while cancelling', async () => {
    const bystander = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)'],
      { stdio: 'ignore', detached: true }
    );
    bystanders.push(bystander);
    const run = await launchLongScript({ kind: 'deploy' });

    process.kill(run.launch.pid, 'SIGUSR2');
    await eventually(() => expect(run.marker()?.cancelled).toBe(true));

    expect(alive(Number(bystander.pid))).toBe(true);
  });

  test.each(/** @type {const} */ (['deploy', undefined]))(
    'kills a script group that ignores TERM before recording cancel (%s mode)',
    async (kind) => {
      const run = await launchLongScript({
        ignore_term: true,
        ...(kind ? { kind } : {})
      });

      process.kill(run.launch.pid, 'SIGUSR2');

      await eventually(() => expect(run.marker()?.cancelled).toBe(true));
      expect(alive(run.pids.child)).toBe(false);
    }
  );

  test('refuses a cancel that arrives after the script already exited', () => {
    const settle = vi.fn();
    const watcher = watchProgress({
      child: /** @type {never} */ ({ stdio: [] }),
      kind: 'verify',
      script_start: performance.now(),
      timeout_ms: 60_000,
      repo: root,
      settle
    });
    watcher.exited(0, null);

    const accepted = watcher.cancel();

    expect(accepted).toBe(false);
  });
});
