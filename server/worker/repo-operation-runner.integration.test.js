import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { acquireDeployLock } from './deploy-lock.js';
import { createLockManager } from './locks.js';
import { createProcessController } from './process-controller.js';
import { createQueueStore } from './queue-store.js';
import { createRepoOperationCoordinator } from './repo-operation-coordinator.js';
import {
  liveLogTimesPath,
  parseRepoOperationLog,
  scanBoundaryLines,
  stripBoundaryLines
} from './repo-operation-log.js';
import { watchProgress } from './repo-operation-runner-watchdog.js';
import { createRepoOperationRunner } from './repo-operation-runner.js';
import { repoOperationLogDir, repoOperationMarkerPath } from './state-paths.js';

// These tests spawn REAL node processes and wait for the marker a detached
// grandchild writes after its own sleep. One test costs ~1s on an idle machine,
// and this file is one of 282 the suite runs in parallel — under that load the
// default 5s per-test budget is not patience, it is a coin flip. The assertions
// are unchanged; only the waiting is sized for the load the suite creates.
vi.setConfig({ testTimeout: 30_000 });

/**
 * How long {@link eventually} may wait for a REAL spawned process to reach an
 * observable state. The poll returns the moment the check passes, so an idle
 * machine pays nothing for the headroom.
 */
const PROCESS_WAIT_MS = 15_000;

/**
 * Kill budget for a spawned script the test expects to RUN TO COMPLETION.
 * The script's own sleep is under a second; the rest is node startup under
 * suite load. The deliberate-timeout test keeps its own tiny budget.
 *
 * Must stay below {@link PROCESS_WAIT_MS}: the child is detached, so a budget
 * larger than the observation window would leave it writing into a directory
 * afterEach has already removed.
 */
const SCRIPT_BUDGET_MS = 10_000;

/** @type {string} */
let root;

/**
 * @param {string} marker_path
 */
function runnerMarkerExit(marker_path) {
  return JSON.parse(fs.readFileSync(marker_path, 'utf8')).exit_code;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-operation-runner-'));
  process.env.XDG_STATE_HOME = path.join(root, 'state');
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.XDG_STATE_HOME;
  removeTempDir(root);
});

/**
 * @param {() => unknown} check
 * @param {number} [timeout_ms]
 */
async function eventually(check, timeout_ms = PROCESS_WAIT_MS) {
  const deadline = Date.now() + timeout_ms;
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

/**
 * @param {string|null} code
 * @param {string} [id]
 * @param {'verify'|'deploy'} [kind]
 * @param {Partial<Parameters<ReturnType<typeof createRepoOperationRunner>['start']>[0]>} [overrides]
 */
async function launchScript(code, id = 'live', kind, overrides = {}) {
  const script = path.join(root, 'live.cjs');
  if (code !== null) {
    fs.writeFileSync(script, `#!${process.execPath}\n${code}\n`, {
      mode: 0o755
    });
  }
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
    operation_id: id,
    attempt_id: 'one',
    script_path: script,
    cwd: root,
    target_sha: 'a'.repeat(40),
    target_base: 'main',
    timeout_ms: kind ? 900 : SCRIPT_BUDGET_MS,
    ...(kind ? { kind, timeout_mode: /** @type {const} */ ('progress') } : {}),
    ...overrides
  });
  if (!started.ok || typeof started.log_path !== 'string') {
    throw new Error('runner did not start');
  }
  const log = started.log_path;
  return {
    log,
    marker: () => runner.readMarker(root, id, 'one'),
    launch: () => runner.readLaunchMarker(root, id, 'one'),
    times: () => JSON.parse(fs.readFileSync(liveLogTimesPath(log), 'utf8'))
  };
}

describe('RepoOperation runner', () => {
  test('serializes only pinned operations across concurrent pre-handoff Vitest runs', async () => {
    const { rehearse } = await import('./repo-verification-rollout.js');

    const [result] = await rehearse(['order']);

    expect(result.peak).toBeGreaterThanOrEqual(4);
    expect(result.runs.filter((row) => row.origin === 'repo-ops')).toHaveLength(
      3
    );
    expect(result.runs.filter((row) => row.origin === 'issue')).toHaveLength(2);
  }, 90000);

  test.each(['cancel', 'timeout'])(
    'reaps a wrapped script group after %s',
    async (reason) => {
      const { rehearse } = await import('./repo-verification-rollout.js');

      const [result] = await rehearse([reason]);

      expect(result.runs[0].exit).toBe(reason === 'timeout' ? 124 : null);
      expect(result.remaining).toBe(0);
    },
    60000
  );

  test('uses the same lock during an outage and refuses duplicate fallback', async () => {
    const { rehearse } = await import('./repo-verification-rollout.js');

    const [result] = await rehearse(['outage']);

    expect(result.peak).toBe(1);
    expect(result.runs.map((row) => row.exit)).toEqual([0, 0, 125, 124]);
  }, 60000);

  test('ranks only a linked click and an approved conversation above an earlier ordinary test', async () => {
    const { rehearse } = await import('./repo-verification-rollout.js');

    const [result] = await rehearse(['priority']);

    expect(result.runs.filter((row) => row.priority === 'worker')).toHaveLength(
      2
    );
    expect(result.runs.at(-1)?.exit).toBe(125);
  }, 90000);

  test('counts a nested verification against its parent once', async () => {
    const { rehearse } = await import('./repo-verification-rollout.js');

    const [result] = await rehearse(['nested']);

    expect(result.peak).toBe(1);
    expect(result.runs).toHaveLength(1);
  }, 60000);

  test('runs the check of another repository without this workspace admission', async () => {
    const run = await launchScript(
      "console.log('root=' + process.env.VERIFICATION_REPO_ROOT);",
      'foreign',
      'verify',
      { repo: path.join(root, 'elsewhere') }
    );

    await eventually(() => expect(run.marker()).toBeTruthy());

    expect(run.marker()?.exit_code).toBe(0);
    expect(fs.readFileSync(run.log, 'utf8')).toContain('root=undefined');
  });

  test('binds a child pressure decision to the original deployment request and target', async () => {
    const script = path.join(root, 'script.js');
    fs.writeFileSync(
      script,
      `#!${process.execPath}
console.log(process.env.REPO_OPS_DEPLOY_REQUEST_ID, process.env.REPO_OPS_PRESSURE_CHECKED);
`,
      { mode: 0o755 }
    );
    const runner = createRepoOperationRunner();
    const target_sha = 'a'.repeat(40);

    const started = await runner.start({
      workspace: root,
      operation_id: 'replacement-id',
      attempt_id: 'attempt',
      deploy_request_id: 'original',
      kind: 'deploy',
      repo: path.join(root, 'beads-ui'),
      script_path: script,
      cwd: root,
      target_sha,
      target_base: 'main',
      timeout_ms: SCRIPT_BUDGET_MS
    });
    await eventually(() =>
      expect(
        runner.readMarker(root, 'replacement-id', 'attempt')?.exit_code
      ).toBe(0)
    );

    const digest = createHash('sha256')
      .update('beads-ui\noriginal\n' + target_sha)
      .digest('hex');
    expect(
      stripBoundaryLines(fs.readFileSync(String(started.log_path)))
        .toString('utf8')
        .trim()
    ).toBe('original ' + digest);
  });
  test('extends only verification on split and batched progress beyond two budgets', async () => {
    const run = await launchScript(
      `const { writeSync } = require('node:fs');
const env = process.env;
console.log(env.REPO_OPS_VERIFY_PROGRESS_FD, env.REPO_OPS_VERIFY_IDLE_MS,
  env.VERIFICATION_IDLE_MS, env.VERIFICATION_DEADLINE_MS, env.REPO_OPS_DEPLOY_PROGRESS_FD);
writeSync(3, '1');
setTimeout(() => writeSync(3, '\\n2\\n'), 300);
setTimeout(() => writeSync(3, '3\\n'), 900);
setTimeout(() => writeSync(3, '9\\n'), 1500);
setTimeout(() => {}, 2050);`,
      'progress',
      'verify'
    );

    await eventually(() => expect(run.marker()).not.toBeNull());
    const bytes = fs.readFileSync(run.log);

    expect(run.marker()).toMatchObject({ exit_code: 0 });
    expect(run.launch()?.script_identity).toMatchObject({
      pgid: expect.any(Number),
      started_at: expect.any(Number)
    });
    expect(stripBoundaryLines(bytes).toString()).toBe(
      '3 900 900 undefined undefined\n'
    );
    expect(scanBoundaryLines(bytes)[0].payload).toMatchObject({
      timeout_mode: 'progress',
      timeout_ms: 900
    });
  });

  test('does not credit noise, malformed numbers, stale steps or a closed channel', async () => {
    const run = await launchScript(
      `const fs = require('node:fs');
fs.writeSync(3, '1\\n4\\n');
setTimeout(() => {
  fs.writeSync(3, '4\\n3\\nlock-wait\\n-5\\n5.0\\n9007199254740992\\n1111111111111111111111');
  fs.writeSync(3, '7\\n');
  fs.closeSync(3);
}, 500);
setInterval(() => { console.log('5'); console.error('6'); }, 100).unref();
setTimeout(() => {}, 1200);`,
      'noise',
      'verify'
    );

    await eventually(() => expect(run.marker()).not.toBeNull());

    expect(run.marker()).toMatchObject({ exit_code: 124, timed_out: true });
  });

  test('records a late leader exit as a timeout before the timer callback runs', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const settle = vi.fn();
    try {
      const watcher = watchProgress({
        child: /** @type {never} */ ({ stdio: [] }),
        kind: 'deploy',
        script_start: 100,
        timeout_ms: 900,
        repo: root,
        settle
      });

      clock.mockReturnValue(1000);
      watcher.exited(0, null);

      expect(settle).toHaveBeenCalledExactlyOnceWith(0, null, true, false);
    } finally {
      clock.mockRestore();
    }
  });

  test('records timeout once even when TERM yields exit zero and a child ignores it', async () => {
    const run = await launchScript(
      `const fs = require('node:fs');
const child = require('node:child_process').spawn(process.execPath, ['-e',
  "process.on('SIGTERM', () => {}); setTimeout(() => {}, 6500);"
], { stdio: 'ignore' });
process.on('SIGTERM', () => process.exit(0));
fs.writeSync(3, '1\\n');
setTimeout(() => {}, 6000);`,
      'orphan',
      'verify'
    );

    await eventually(() => expect(run.marker()).not.toBeNull());

    expect(run.marker()).toMatchObject({
      exit_code: 124,
      raw_exit_code: 0,
      timed_out: true
    });
    const pgid = run.launch()?.script_identity?.pgid;
    expect(pgid).toBeGreaterThan(1);
    expect(() => process.kill(-Number(pgid), 0)).toThrow();
    expect(
      scanBoundaryLines(fs.readFileSync(run.log)).map((line) => line.event)
    ).toEqual(['start', 'end']);
  });

  test('excludes actual deploy lock contention before the first step', async () => {
    const held = await acquireDeployLock({
      repo: root,
      timeout_ms: SCRIPT_BUDGET_MS
    });
    if (!held.ok) {
      throw new Error(held.code);
    }
    const run = await launchScript(
      `const fs = require('node:fs');
console.log(process.env.REPO_OPS_DEPLOY_PROGRESS_FD, process.env.REPO_OPS_DEPLOY_IDLE_MS, process.env.REPO_OPS_VERIFY_PROGRESS_FD);
fs.writeSync(3,'lock-wait\\n');
const timer = setInterval(() => {
  if (fs.existsSync('released')) {
    clearInterval(timer);
    fs.writeSync(3, '1\\n');
    setTimeout(() => fs.writeSync(3, '2\\n'), 500);
    setTimeout(() => {}, 1100);
  }
}, 20);
setTimeout(() => clearInterval(timer), 5000).unref();`,
      'locked',
      'deploy'
    );
    try {
      await eventually(() => expect(run.launch()).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 1450));
    } finally {
      await held.release();
      fs.writeFileSync(path.join(root, 'released'), '');
    }
    await eventually(() => expect(run.marker()).not.toBeNull());

    expect(run.marker()?.exit_code).toBe(0);
    expect(stripBoundaryLines(fs.readFileSync(run.log)).toString()).toBe(
      '3 900 undefined\n'
    );
  });

  test('times out when a released deploy lock never leads to acquisition', async () => {
    const held = await acquireDeployLock({
      repo: root,
      timeout_ms: SCRIPT_BUDGET_MS
    });
    if (!held.ok) {
      throw new Error(held.code);
    }
    const run = await launchScript(
      `const fs = require('node:fs');
fs.writeSync(3,'lock-wait\\n');
setInterval(() => { fs.writeSync(3, 'lock-wait\\n'); console.log('1'); }, 150).unref();
setTimeout(() => {}, 4000);`,
      'stuck',
      'deploy'
    );
    try {
      await eventually(() => expect(run.launch()).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 1200));
    } finally {
      await held.release();
    }
    await eventually(() => expect(run.marker()).not.toBeNull());

    expect(run.marker()).toMatchObject({ exit_code: 124, timed_out: true });
    expect(
      Number(run.marker()?.finished_at) - Number(run.marker()?.started_at)
    ).toBeGreaterThan(1500);
  });

  test('records a new output time when the same line is written again', async () => {
    const gate = path.join(root, 'continue');
    const run = await launchScript(`const fs = require('node:fs');
console.log('repeat');
const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(timer); console.error('repeat'); } }, 20);`);

    await eventually(() =>
      expect(run.times().output.deploy?.at).toBeGreaterThan(0)
    );
    const first = run.times().output.deploy.at;
    fs.writeFileSync(gate, '');
    await eventually(() => expect(run.marker()?.exit_code).toBe(0));

    expect(run.times().output.deploy.at).toBeGreaterThan(first);
  });

  test('keeps the last ordinary output time across empty, ANSI and step lines', async () => {
    const run = await launchScript(`console.log('first');
setTimeout(() => console.log('\\n\\x1b[31m\\x1b[0m\\nrepo-ops deploy: step 1/5: 설치'), 120);`);

    await eventually(() =>
      expect(run.times().output.deploy?.at).toBeGreaterThan(0)
    );
    const first = run.times().output.deploy;
    await eventually(() => expect(run.marker()?.exit_code).toBe(0));

    expect(run.times().output.deploy).toEqual(first);
    expect(run.times().output.deploy.offset).toBe(run.times().body_offset + 6);
  });

  test('copies stdout and stderr bytes in write order before settling a nonzero exit', async () => {
    const run = await launchScript(`const { writeSync } = require('node:fs');
writeSync(1, 'stdout\\n'); writeSync(2, 'stderr\\n'); writeSync(1, Buffer.from([255, 195, 169])); process.exitCode = 7;`);

    await eventually(() => expect(run.marker()?.exit_code).toBe(7));
    const bytes = fs.readFileSync(run.log);

    expect(stripBoundaryLines(bytes)).toEqual(
      Buffer.concat([
        Buffer.from('stdout\nstderr\n'),
        Buffer.from([255, 195, 169])
      ])
    );
    expect(scanBoundaryLines(bytes).at(-1)?.end).toBe(bytes.length);
  });

  test.each(/** @type {const} */ ([undefined, 'deploy']))(
    'settles at script exit while a descendant still owns stdout (%s)',
    async (kind) => {
      const gate = path.join(root, 'release-descendant');
      const descendant = `const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { console.log('descendant output'); clearInterval(timer); } }, 25); setTimeout(() => clearInterval(timer), 8000).unref();`;
      const run = await launchScript(
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' }).unref();
console.log('before exit');`,
        'live',
        kind
      );

      try {
        await eventually(() => expect(run.marker()?.exit_code).toBe(0), 3000);
      } finally {
        fs.writeFileSync(gate, '');
      }

      expect(
        parseRepoOperationLog(fs.readFileSync(run.log)).attempts[0]?.lines
      ).toContain('before exit');
      await eventually(() =>
        expect(fs.readFileSync(run.log, 'utf8')).toMatch(
          /"event":"end"[^\n]+\ndescendant output\n$/
        )
      );
    }
  );

  test('keeps copying output when the timestamp publication fails', async () => {
    const log_path = path.join(repoOperationLogDir(root), 'live.log');
    fs.mkdirSync(liveLogTimesPath(log_path), { recursive: true });

    const run = await launchScript(
      "console.log('still runs'); console.error('still writes');"
    );
    await eventually(() => expect(run.marker()?.exit_code).toBe(0));

    expect(stripBoundaryLines(fs.readFileSync(run.log)).toString()).toBe(
      'still runs\nstill writes\n'
    );
  });

  test('preserves the spawn failure record and diagnostic', async () => {
    const run = await launchScript(null);

    await eventually(() => expect(run.marker()?.exit_code).toBe(-2));

    expect(stripBoundaryLines(fs.readFileSync(run.log)).toString()).toBe(
      'repo operation spawn failed\n'
    );
  });

  test('runs shell-free with a pinned environment and writes an atomic terminal marker', async () => {
    const script = path.join(root, 'script.js');
    fs.writeFileSync(
      script,
      `#!${process.execPath}\nsetTimeout(() => { console.log(JSON.stringify(process.env)); console.error("stderr"); }, 100);\n`
    );
    fs.chmodSync(script, 0o755);
    const runner = createRepoOperationRunner({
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
      operation_id: 'op',
      attempt_id: 'one',
      script_path: script,
      cwd: root,
      target_sha: 'a'.repeat(40),
      target_base: 'main',
      timeout_ms: SCRIPT_BUDGET_MS
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    if (typeof started.log_path !== 'string') return;

    await eventually(() =>
      expect(runner.readMarker(root, 'op', 'one')?.exit_code).toBe(0)
    );
    // The runner's attempt boundary lines (UI-i8cy §5.1) frame the script
    // output; what the script itself printed is the log without them.
    const log = stripBoundaryLines(fs.readFileSync(started.log_path)).toString(
      'utf8'
    );
    const environment = JSON.parse(log.split('\n')[0]);
    expect(
      Object.keys(environment)
        .filter((key) => key !== '__CF_USER_TEXT_ENCODING')
        .sort()
    ).toEqual([
      'HOME',
      'LOGNAME',
      'PATH',
      'REPO_OPS_REPO_ROOT',
      'REPO_OPS_TARGET_BASE',
      'REPO_OPS_TARGET_SHA',
      'USER'
    ]);
    expect(log).toContain('stderr');
  });

  test('gives the script the account name when the server has no USER', async () => {
    const script = path.join(root, 'script.js');
    fs.writeFileSync(
      script,
      `#!${process.execPath}\nconsole.log(JSON.stringify(process.env));\n`
    );
    fs.chmodSync(script, 0o755);
    vi.stubEnv('USER', '');
    const runner = createRepoOperationRunner({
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
      operation_id: 'op',
      attempt_id: 'user',
      script_path: script,
      cwd: root,
      target_sha: 'a'.repeat(40),
      target_base: 'main',
      timeout_ms: SCRIPT_BUDGET_MS
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    if (typeof started.log_path !== 'string') return;
    await eventually(() =>
      expect(runner.readMarker(root, 'op', 'user')?.exit_code).toBe(0)
    );

    const log = stripBoundaryLines(fs.readFileSync(started.log_path)).toString(
      'utf8'
    );
    const environment = JSON.parse(log.split('\n')[0]);
    expect(environment.USER).toBe(os.userInfo().username);
    expect(environment.LOGNAME).toBe(os.userInfo().username);
  });

  test('records exit 124 after killing a timed-out script process group', async () => {
    const script = path.join(root, 'sleeper.js');
    fs.writeFileSync(
      script,
      '#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n'
    );
    fs.chmodSync(script, 0o755);
    const runner = createRepoOperationRunner({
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
      operation_id: 'slow',
      attempt_id: 'one',
      script_path: script,
      cwd: root,
      target_sha: 'a'.repeat(40),
      target_base: 'main',
      timeout_ms: 200
    });

    expect(started.ok).toBe(true);
    await eventually(() =>
      expect(runner.readMarker(root, 'slow', 'one')?.exit_code).toBe(124)
    );
  });

  test('records the process group of a script under a fixed limit', async () => {
    const run = await launchScript(
      'console.log(process.pid);',
      'group',
      undefined,
      { kind: 'deploy', timeout_mode: 'total' }
    );

    await eventually(() => expect(run.marker()?.exit_code).toBe(0));

    const pid = Number(stripBoundaryLines(fs.readFileSync(run.log)).toString());
    expect(run.launch()?.script_identity).toMatchObject({ pid, pgid: pid });
  });

  /**
   * End a script while a child it started keeps running in the same group.
   *
   * @param {string} ending - The statement that ends the script.
   * @param {{ kind: 'verify'|'deploy', timeout_mode: 'progress'|'total' }} options
   */
  async function leaveChildBehind(ending, options) {
    const run = await launchScript(
      `const child = require('node:child_process').spawn(process.execPath, ['-e',
  'setTimeout(() => {}, 20000)'
], { stdio: 'ignore' });
console.log(process.pid);
child.once('spawn', () => { ${ending} });`,
      'leftover',
      undefined,
      { ...options, timeout_ms: SCRIPT_BUDGET_MS }
    );
    await eventually(() => expect(run.marker()).not.toBeNull());
    const pgid = Number(
      stripBoundaryLines(fs.readFileSync(run.log)).toString()
    );
    return { ...run, stop: () => process.kill(-pgid, 'SIGKILL') };
  }

  const SELF_SIGNAL = "process.kill(process.pid, 'SIGKILL');";

  test.each(
    /** @type {const} */ ([
      ['progress', 'a signal', SELF_SIGNAL],
      ['progress', 'exit 124', 'process.exit(124);'],
      ['total', 'a signal', SELF_SIGNAL],
      ['total', 'exit 124', 'process.exit(124);']
    ])
  )(
    'reports what a %s deploy ended by %s left running',
    async (timeout_mode, _name, ending) => {
      const run = await leaveChildBehind(ending, {
        kind: 'deploy',
        timeout_mode
      });
      const marker = run.marker();
      run.stop();

      expect(marker?.cleanup_unconfirmed).toBe(true);
    }
  );

  test('confirms the end of a deploy that a signal ended with nothing left', async () => {
    const run = await launchScript(SELF_SIGNAL, 'alone', undefined, {
      kind: 'deploy',
      timeout_mode: 'total'
    });

    await eventually(() => expect(run.marker()?.signal).toBe('SIGKILL'));

    expect(run.marker()?.cleanup_unconfirmed).toBe(false);
  });

  test('lets a later probe see when the rest of a deploy script ends', async () => {
    const controller = createProcessController();
    const run = await leaveChildBehind(SELF_SIGNAL, {
      kind: 'deploy',
      timeout_mode: 'total'
    });
    const identity =
      /** @type {{ pid: number, pgid: number, started_at: number }} */ (
        run.launch()?.script_identity
      );
    const before = controller.probe(identity).state;
    run.stop();

    await eventually(() =>
      expect([before, controller.probe(identity).state]).toEqual([
        'unknown',
        'gone'
      ])
    );
  });

  test('leaves what a verify script left running to its existing handling', async () => {
    const run = await leaveChildBehind(SELF_SIGNAL, {
      kind: 'verify',
      timeout_mode: 'total'
    });
    const marker = run.marker();
    run.stop();

    expect(marker?.cleanup_unconfirmed).toBe(false);
  });

  test.each([
    { kind: 'verify', output: 'steady', exit_code: 0 },
    { kind: 'deploy', output: 'steady', exit_code: 0 },
    { kind: 'verify', output: 'stopped', exit_code: 124 },
    { kind: 'job', output: 'steady', exit_code: 124 }
  ])(
    'ends a $kind without a progress channel and with $output output by exit $exit_code',
    async ({ kind, output, exit_code }) => {
      const run = await launchScript(
        `console.log('working');
if (${output === 'steady'}) {
  const timer = setInterval(() => console.log('working'), 100);
  setTimeout(() => clearInterval(timer), 4000);
} else {
  setTimeout(() => {}, 60000);
}`,
        'silence',
        undefined,
        {
          kind: /** @type {'verify'|'deploy'|'job'} */ (kind),
          timeout_mode: 'total',
          timeout_ms: 2000
        }
      );

      await eventually(() => expect(run.marker()).not.toBeNull());

      expect(run.marker()).toMatchObject({
        exit_code,
        timed_out: exit_code === 124
      });
    }
  );

  /**
   * Script source that publishes the record the host runner keeps for this run.
   * `seat(state, fields)` replaces it the way the host does.
   */
  const HOST_RECORD = `const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const directory = path.join(process.env.HOME, '.local', 'state', 'verification-resources', 'v1', 'runs');
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
function seat(state, fields = {}) {
  const row = {
    version: 1,
    at_ms: Date.now(),
    workspace: path.basename(process.cwd()),
    run_id: process.env.VERIFICATION_RUN_ID + '/test',
    target_sha: process.env.REPO_OPS_TARGET_SHA,
    state,
    since_ms: Date.now(),
    ...fields
  };
  const name = createHash('sha256')
    .update(path.basename(process.cwd()) + '\\n' + process.env.VERIFICATION_RUN_ID + '/test')
    .digest('hex');
  const file = path.join(directory, name + '.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(row), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}
`;
  const SEAT_LIMIT_MS = 2000;

  /**
   * @param {string} code
   * @param {'progress'|'total'} timeout_mode
   */
  function launchSeatScript(code, timeout_mode) {
    vi.stubEnv('HOME', root);
    return launchScript(HOST_RECORD + code, 'seat', undefined, {
      kind: 'verify',
      timeout_mode,
      timeout_ms: SEAT_LIMIT_MS
    });
  }

  test.each(/** @type {const} */ (['progress', 'total']))(
    'keeps a check in %s mode while it waits for a seat past its silence limit',
    async (timeout_mode) => {
      const run = await launchSeatScript(
        `seat('waiting');
setTimeout(() => {
  seat('running');
  setTimeout(() => {}, 300);
}, 3000);`,
        timeout_mode
      );

      await eventually(() => expect(run.marker()).not.toBeNull());

      expect(run.marker()).toMatchObject({ exit_code: 0, timed_out: false });
    }
  );

  test.each(/** @type {const} */ (['progress', 'total']))(
    'measures the silence of a check in %s mode from its start after the wait',
    async (timeout_mode) => {
      const seated = path.join(root, 'seated');
      const run = await launchSeatScript(
        `seat('waiting');
setTimeout(() => {
  seat('running');
  fs.writeFileSync(${JSON.stringify(seated)}, String(Date.now()));
  setTimeout(() => {}, 60000);
}, 3000);`,
        timeout_mode
      );

      await eventually(() => expect(run.marker()).not.toBeNull());
      const ran_ms =
        Number(run.marker()?.finished_at) -
        Number(fs.readFileSync(seated, 'utf8'));

      expect(run.marker()).toMatchObject({ exit_code: 124, timed_out: true });
      expect(ran_ms).toBeGreaterThanOrEqual(SEAT_LIMIT_MS - 100);
    }
  );

  test.each([
    ['a waiter that stopped updating', '{ at_ms: Date.now() - 15000 }'],
    ['another run', "{ run_id: 'other/test' }"],
    ['another target', `{ target_sha: '${'b'.repeat(40)}' }`]
  ])('keeps the silence limit beside a record of %s', async (_name, fields) => {
    const run = await launchSeatScript(
      `seat('waiting', ${fields});
setTimeout(() => {}, 60000);`,
      'progress'
    );

    await eventually(() => expect(run.marker()).not.toBeNull());

    expect(run.marker()).toMatchObject({ exit_code: 124, timed_out: true });
  });

  test('cancels a check that still waits for a seat past its silence limit', async () => {
    const run = await launchSeatScript(
      `seat('waiting');
setTimeout(() => fs.writeFileSync(${JSON.stringify(path.join(root, 'late'))}, ''), 3000);
setTimeout(() => {}, 60000);`,
      'progress'
    );
    await eventually(() =>
      expect(fs.existsSync(path.join(root, 'late'))).toBe(true)
    );

    process.kill(Number(run.launch()?.pid), 'SIGUSR2');

    await eventually(() =>
      expect(run.marker()).toMatchObject({ cancelled: true, timed_out: false })
    );
  });

  test('gives a check without a progress channel a silence limit and no end time', async () => {
    const run = await launchScript(
      'console.log(process.env.VERIFICATION_IDLE_MS, process.env.VERIFICATION_DEADLINE_MS);',
      'limit',
      undefined,
      { kind: 'verify', timeout_mode: 'total' }
    );

    await eventually(() => expect(run.marker()?.exit_code).toBe(0));

    expect(stripBoundaryLines(fs.readFileSync(run.log)).toString()).toBe(
      `${SCRIPT_BUDGET_MS} undefined\n`
    );
  });

  /**
   * A check whose entry point leaves a verdict before it ends.
   *
   * @param {Record<string, unknown>} fields
   * @param {number} code
   */
  function verdictScript(fields, code) {
    const verdict = {
      version: 1,
      target_sha: 'a'.repeat(40),
      failed: ['b.test.js'],
      ...fields
    };
    return `const fs = require('node:fs');
const path = require('node:path');
const file = process.env.VERIFICATION_VERDICT_FILE;
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
fs.writeFileSync(file, ${JSON.stringify(JSON.stringify(verdict))}, { mode: 0o600 });
process.exitCode = ${code};`;
  }

  test.each([
    { name: 'for the same target', target: 'a', code: 1, final: true },
    { name: 'for another target', target: 'b', code: 1, final: false },
    { name: 'of a script that passed', target: 'a', code: 0, final: false }
  ])(
    'records a final failure only from the verdict $name',
    async ({ target, code, final }) => {
      const run = await launchScript(
        verdictScript({ target_sha: target.repeat(40) }, code),
        'verdict',
        undefined,
        { kind: 'verify', timeout_mode: 'total' }
      );

      await eventually(() => expect(run.marker()?.exit_code).toBe(code));

      expect(run.marker()?.final_failure).toBe(final);
    }
  );

  test.each([
    { name: 'passes on', digest: 'd'.repeat(64), kept: true },
    { name: 'drops an unreadable record of', digest: 'unknown', kept: false }
  ])(
    '$name how the failed files failed in both runs',
    async ({ digest, kept }) => {
      const run_failures = {
        full: {
          digest: 'c'.repeat(64),
          files: [{ file: 'b.test.js', error: 'b fails: AssertionError: 1' }]
        },
        alone: {
          digest,
          files: [{ file: 'b.test.js', error: 'b fails: AssertionError: 2' }]
        }
      };

      const run = await launchScript(
        verdictScript({ run_failures }, 1),
        'both-runs',
        undefined,
        { kind: 'verify', timeout_mode: 'total' }
      );
      await eventually(() => expect(run.marker()?.exit_code).toBe(1));

      expect(run.marker()).toMatchObject({
        final_failure: true,
        run_failures: kept ? run_failures : null
      });
    }
  );

  test('does not reuse the verdict of an earlier run of the same operation', async () => {
    const options = {
      kind: /** @type {const} */ ('verify'),
      timeout_mode: /** @type {const} */ ('total')
    };
    const first = await launchScript(
      'console.log(process.env.VERIFICATION_VERDICT_FILE);',
      'again',
      undefined,
      options
    );
    await eventually(() => expect(first.marker()?.exit_code).toBe(0));
    const file = stripBoundaryLines(fs.readFileSync(first.log))
      .toString()
      .trim();
    expect(path.isAbsolute(file)).toBe(true);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        target_sha: 'a'.repeat(40),
        failed: ['b.test.js']
      }),
      { mode: 0o600 }
    );

    const second = await launchScript(
      'process.exitCode = 1;',
      'again',
      undefined,
      options
    );
    await eventually(() => expect(second.marker()?.exit_code).toBe(1));

    expect(second.marker()?.final_failure).toBe(false);
  });

  test('keeps the operation process alive after its launching parent dies', async () => {
    const script = path.join(root, 'survivor.js');
    fs.writeFileSync(
      script,
      '#!/usr/bin/env node\nsetTimeout(() => { console.log("survived"); }, 500);\n'
    );
    fs.chmodSync(script, 0o755);
    const child_path = fileURLToPath(
      new URL('./repo-operation-runner-child.js', import.meta.url)
    );
    const log_path = path.join(root, 'survivor.log');
    const marker_path = repoOperationMarkerPath(root, 'survivor', 'one');
    const parent_path = path.join(root, 'parent.cjs');
    fs.writeFileSync(
      parent_path,
      "const { spawn } = require('node:child_process');\n" +
        'const child = spawn(process.execPath, [process.argv[2], process.argv[3]], {\n' +
        "  detached: true, stdio: 'ignore'\n" +
        '});\nchild.unref();\n'
    );
    const payload = JSON.stringify({
      script_path: script,
      cwd: root,
      env: {
        REPO_OPS_TARGET_SHA: 'a'.repeat(40),
        REPO_OPS_TARGET_BASE: 'main',
        REPO_OPS_REPO_ROOT: root
      },
      log_path,
      marker_path,
      timeout_ms: SCRIPT_BUDGET_MS
    });

    execFileSync(process.execPath, [parent_path, child_path, payload]);

    expect(fs.existsSync(marker_path)).toBe(false);
    await eventually(() => expect(runnerMarkerExit(marker_path)).toBe(0));
    expect(fs.readFileSync(log_path, 'utf8')).toContain('survived');
  });

  test('restarted worker adopts the live operation and settles its real marker', async () => {
    const script = path.join(root, 'adopted.js');
    fs.writeFileSync(
      script,
      '#!/usr/bin/env node\nsetTimeout(() => { console.log("done"); }, 700);\n'
    );
    fs.chmodSync(script, 0o755);
    const runner_a = createRepoOperationRunner();
    const store_a = createQueueStore({
      filePathFor: (workspace) => path.join(workspace, 'queue.json')
    });
    store_a.ensureRepoOperation(root, {
      operation_id: 'op-adopt',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'a'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40)
    });
    const attempt_id =
      store_a.snapshot(root).repo_operations['op-adopt'].attempt_id;
    const started = await runner_a.start({
      workspace: root,
      operation_id: 'op-adopt',
      attempt_id,
      script_path: script,
      cwd: root,
      target_sha: 'a'.repeat(40),
      target_base: 'main',
      timeout_ms: SCRIPT_BUDGET_MS
    });
    expect(started.ok).toBe(true);
    if (!started.ok || !started.process_identity) return;
    store_a.startRepoOperation(root, {
      operation_id: 'op-adopt',
      attempt_id,
      process_identity: started.process_identity,
      log_path: started.log_path ?? '',
      target_sha: 'a'.repeat(40)
    });

    // A "restarted" Worker: fresh store and coordinator instances that only
    // share the durable queue file and marker directory on disk.
    const store_b = createQueueStore({
      filePathFor: (workspace) => path.join(workspace, 'queue.json')
    });
    const coordinator = createRepoOperationCoordinator({
      workspace: root,
      repo: root,
      store: store_b,
      locks: createLockManager(),
      gitRun: async () => ({ code: 0, stdout: '', stderr: '' }),
      deployWorktree: /** @type {never} */ ({
        bindTarget: async () => ({ ok: true, target_sha: 'a'.repeat(40) }),
        ensureAligned: async () => ({ ok: true, path: root }),
        verifyAligned: async () => ({ ok: true })
      })
    });

    await coordinator.reconcile(root);
    const adopted = store_b.snapshot(root).repo_operations['op-adopt'];
    expect(adopted.state).toBe('running');

    await eventually(() => {
      expect(
        fs.existsSync(repoOperationMarkerPath(root, 'op-adopt', attempt_id))
      ).toBe(true);
    });
    await coordinator.reconcile(root);
    expect(store_b.snapshot(root).repo_operations['op-adopt']).toMatchObject({
      state: 'succeeded',
      exit_code: 0
    });
  });

  test('frames two runs of one operation with two start/end pairs in order', async () => {
    const script = path.join(root, 'twice.js');
    fs.writeFileSync(
      script,
      '#!/usr/bin/env node\nconsole.log("run");\nprocess.exitCode = 1;\n'
    );
    fs.chmodSync(script, 0o755);
    const runner = createRepoOperationRunner({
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
    /** @type {string} */
    let log_path = '';
    for (const attempt_id of ['op-twice:1', 'op-twice:2']) {
      const started = await runner.start({
        workspace: root,
        operation_id: 'op-twice',
        attempt_id,
        script_path: script,
        cwd: root,
        target_sha: 'a'.repeat(40),
        target_base: 'main',
        timeout_ms: SCRIPT_BUDGET_MS
      });
      if (started.ok && typeof started.log_path === 'string') {
        log_path = started.log_path;
      }
      await eventually(() =>
        expect(runner.readMarker(root, 'op-twice', attempt_id)?.exit_code).toBe(
          1
        )
      );
    }

    const boundaries = scanBoundaryLines(fs.readFileSync(log_path));

    expect(
      boundaries.map((entry) => [entry.event, entry.payload.attempt_id])
    ).toEqual([
      ['start', 'op-twice:1'],
      ['end', 'op-twice:1'],
      ['start', 'op-twice:2'],
      ['end', 'op-twice:2']
    ]);
    expect(
      parseRepoOperationLog(fs.readFileSync(log_path)).attempts.map(
        (attempt) => [attempt.exit_code, attempt.lines]
      )
    ).toEqual([
      [1, ['run']],
      [1, ['run']]
    ]);
  });

  test('marks an end line sep after output that ended without a newline', async () => {
    const script = path.join(root, 'no-newline.js');
    fs.writeFileSync(
      script,
      '#!/usr/bin/env node\nprocess.stdout.write("unterminated");\n'
    );
    fs.chmodSync(script, 0o755);
    const runner = createRepoOperationRunner({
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
      operation_id: 'op-sep',
      attempt_id: 'one',
      script_path: script,
      cwd: root,
      target_sha: 'a'.repeat(40),
      target_base: 'main',
      timeout_ms: SCRIPT_BUDGET_MS
    });
    if (!started.ok || typeof started.log_path !== 'string') {
      throw new Error('runner did not start');
    }
    await eventually(() =>
      expect(runner.readMarker(root, 'op-sep', 'one')?.exit_code).toBe(0)
    );

    const bytes = fs.readFileSync(started.log_path);
    const end_line = scanBoundaryLines(bytes).find(
      (entry) => entry.event === 'end'
    );

    expect(end_line?.payload.sep).toBe(true);
    expect(stripBoundaryLines(bytes).toString('utf8')).toBe('unterminated');
  });

  test('records timed_out on the end line of a killed script', async () => {
    const script = path.join(root, 'slow-boundary.js');
    fs.writeFileSync(
      script,
      '#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n'
    );
    fs.chmodSync(script, 0o755);
    const runner = createRepoOperationRunner({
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
      operation_id: 'op-slow-boundary',
      attempt_id: 'one',
      script_path: script,
      cwd: root,
      target_sha: 'a'.repeat(40),
      target_base: 'main',
      timeout_ms: 200
    });
    if (!started.ok || typeof started.log_path !== 'string') {
      throw new Error('runner did not start');
    }
    await eventually(() =>
      expect(
        runner.readMarker(root, 'op-slow-boundary', 'one')?.exit_code
      ).toBe(124)
    );

    const attempts = parseRepoOperationLog(
      fs.readFileSync(started.log_path)
    ).attempts;

    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ exit_code: 124, timed_out: true });
  });

  test('does not read a stale marker from another attempt', () => {
    const runner = createRepoOperationRunner();
    const marker = repoOperationMarkerPath(root, 'op', 'one');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(
      marker,
      JSON.stringify({
        exit_code: 0,
        signal: null,
        started_at: 1,
        finished_at: 2
      })
    );
    expect(runner.readMarker(root, 'op', 'one')?.exit_code).toBe(0);
    expect(runner.readMarker(root, 'op', 'two')).toBeNull();
  });
});
