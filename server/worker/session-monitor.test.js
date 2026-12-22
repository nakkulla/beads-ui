import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { guardInvokedMarkerPath } from './guard-hook.js';
import { hubAttemptDirectory, writeHubRecord } from './hub-attempt.js';
import { createQueueStore } from './queue-store.js';
import { createSessionLog } from './session-log.js';
import {
  MONITOR_USAGE_FANOUT_MS,
  createSessionMonitors
} from './session-monitor.js';
import { beadSessionLogPath, guardHookDir } from './state-paths.js';
import { createUsageStore } from './usage-store.js';

/** @type {string} */
let tmp_state;
/** @type {string} */
let WS;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-monitor-'));
  process.env.XDG_STATE_HOME = tmp_state;
  WS = path.join(tmp_state, 'workspace');
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

/**
 * Persist a `running` attempt exactly as the PRIOR server process left it.
 *
 * @param {any} store
 * @param {Partial<import('./queue-store.js').Attempt>} [patch]
 */
function seedRunningAttempt(store, patch = {}) {
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
  });
  store.updateAttempt(WS, {
    attempt_id: 'att-1',
    patch: {
      status: 'running',
      pid: 4242,
      started_at: 1000,
      repo: '/repo',
      ...patch
    }
  });
  return store.snapshot(WS).attempts['att-1'];
}

/**
 * Write raw lines the way the ORPHAN session does: straight to its log file,
 * with no server in the path.
 *
 * @param {any} session_log
 * @param {string} text
 */
function sessionWrites(session_log, text) {
  const file = session_log.pathFor(WS, 'att-1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, text);
}

/**
 * @param {string} text
 * @returns {string}
 */
function assistantText(text) {
  return `${JSON.stringify({
    type: 'assistant',
    message: { id: 'm1', content: [{ type: 'text', text }] }
  })}\n`;
}

/**
 * @param {string} command
 * @returns {string}
 */
function bashLine(command) {
  return `${JSON.stringify({
    type: 'assistant',
    message: {
      id: 'm2',
      content: [{ type: 'tool_use', name: 'Bash', input: { command } }]
    }
  })}\n`;
}

/**
 * Start a monitor the way startup recovery does: at the line boundary the usage
 * replay consumed up to.
 *
 * @param {any} env
 * @param {any} attempt
 */
function startAtBoundary(env, attempt) {
  return env.monitors.start(WS, attempt, {
    start_offset: env.session_log.lineBoundaryOf(WS, 'att-1') ?? 0
  });
}

/**
 * @param {{ fs?: typeof fs, probe?: { alive: boolean, started_at: number|null }, usage?: boolean, processController?: any, observeCodexChildren?: any }} [options]
 */
function setup(options = {}) {
  const store = createQueueStore();
  const session_log = createSessionLog();
  const usage = options.usage === false ? undefined : createUsageStore();
  const kill_impl = vi.fn();
  const notifyChanged = vi.fn();
  const onCodexLimit = vi.fn();
  const probe = options.probe || { alive: true, started_at: 1000 };
  const monitors = createSessionMonitors({
    fs: options.fs,
    store,
    sessionLog: session_log,
    usage,
    probePid: () => probe,
    kill_impl,
    processController: options.processController,
    notifyChanged,
    onCodexLimit,
    ...(options.observeCodexChildren
      ? { observeCodexChildren: options.observeCodexChildren }
      : {}),
    now: () => 5000,
    poll_ms: 5
  });
  return {
    store,
    session_log,
    usage,
    kill_impl,
    notifyChanged,
    onCodexLimit,
    monitors
  };
}

describe('worker/session-monitor (UI-o2yt §3.3)', () => {
  test('resumes the drawer live follow of an orphan session', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);
    sessionWrites(env.session_log, assistantText('before the restart'));
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    startAtBoundary(env, attempt);
    sessionWrites(env.session_log, assistantText('after the restart'));
    env.monitors.stop(WS, 'att-1');

    // Only what arrived AFTER the reattach: the drawer restores the past from
    // its own snapshot read, so replaying it here would duplicate every line.
    expect(pushed).toHaveLength(1);
    expect(pushed[0].attempt_id).toBe('att-1');
    expect(pushed[0].event.message.content[0].text).toBe('after the restart');
  });

  test('keeps tallying usage into the usage store', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(
      env.session_log,
      `${JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm9',
          content: [{ type: 'text', text: 'hi' }],
          usage: { input_tokens: 7, output_tokens: 2 }
        }
      })}\n`
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.usage?.get(WS, 'att-1')).toMatchObject({
      input_tokens: 7,
      output_tokens: 2
    });
  });

  test('tallies a codex turn total for an attempt that ran on codex', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, { runner: 'codex' });

    env.monitors.start(WS, attempt);
    sessionWrites(
      env.session_log,
      `${JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 34610,
          cached_input_tokens: 16128,
          cache_write_input_tokens: 0,
          output_tokens: 62
        }
      })}\n`
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.usage?.get(WS, 'att-1')).toMatchObject({
      input_tokens: 34610,
      output_tokens: 62,
      cache_read_input_tokens: 16128
    });
  });

  // Characterization: an attempt written before the runner field carried a value
  // still monitors, through the claude adapter.
  test('monitors an attempt with no recorded runner through claude', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(
      env.session_log,
      `${JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm7',
          content: [{ type: 'text', text: 'hi' }],
          usage: { input_tokens: 3, output_tokens: 1 }
        }
      })}\n`
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.usage?.get(WS, 'att-1')).toMatchObject({
      input_tokens: 3,
      output_tokens: 1
    });
  });

  test('drains the tail to EOF on stop so the last lines still count', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);
    env.monitors.start(WS, attempt);

    // Written after the last poll would have run — only the drain sees it.
    sessionWrites(
      env.session_log,
      `${JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: { input_tokens: 100, output_tokens: 20 },
        total_cost_usd: 0.5
      })}\n`
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.usage?.get(WS, 'att-1')).toMatchObject({
      input_tokens: 100,
      output_tokens: 20
    });
  });

  test('records a merge warning without signaling', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('gh pr merge 304 --squash'));
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(record.guard_warnings?.[0]).toMatchObject({
      reason: 'merge_to_base_blocked',
      command: 'gh pr merge 304 --squash',
      at: 5000
    });
    expect(record.guard_kill).toBeNull();
    // NEGATIVE pid: the whole session process group, exactly like the engine.
    expect(env.kill_impl).not.toHaveBeenCalled();
  });

  test('kills on an interactive question the same way', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(
      env.session_log,
      `${JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm3',
          content: [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]
        }
      })}\n`
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.store.snapshot(WS).attempts['att-1'].guard_kill).toBeTruthy();
    expect(env.kill_impl).toHaveBeenCalledWith(-4242, 'SIGTERM');
  });

  test('signals a Codex usage limit on refusal and again on hub exit', async () => {
    /** @type {Set<import('node:fs').WatchListener<string>>} */
    const listeners = new Set();
    /**
     * @param {string} directory
     * @param {unknown} _options
     * @param {import('node:fs').WatchListener<string>} listener
     */
    function fakeWatch(directory, _options, listener) {
      if (directory === dir) {
        listeners.add(listener);
      }
      return { on: vi.fn(), close: () => listeners.delete(listener) };
    }
    const env = setup({
      fs: {
        ...fs,
        watch: /** @type {typeof fs.watch} */ (
          /** @type {unknown} */ (fakeWatch)
        )
      }
    });
    const attempt = seedRunningAttempt(env.store, {
      runner: 'codex',
      transport: 'hub'
    });
    const { attempt_id } = attempt;
    const dir = hubAttemptDirectory(WS, attempt_id);
    fs.mkdirSync(dir, { recursive: true });
    const failure = {
      type: 'turn.failed',
      error: { message: "You've hit your usage limit." }
    };
    const args = [WS, attempt_id];
    env.monitors.start(WS, attempt);
    try {
      sessionWrites(env.session_log, JSON.stringify(failure) + '\n');

      await vi.waitFor(() =>
        expect(env.onCodexLimit.mock.calls).toEqual([args])
      );

      writeHubRecord(dir, 'exit.json', { attempt_id, code: 1 });
      for (const listener of listeners) {
        listener('rename', 'exit.json');
      }

      expect(env.onCodexLimit.mock.calls).toEqual([args, args]);
    } finally {
      env.monitors.stop(WS, attempt_id);
    }
  });

  test.each([
    [true, false],
    [false, false],
    [true, true]
  ])(
    'guards a tagged question according to hub readiness (%s) and technical_wait pin (%s)',
    (ready, negotiated) => {
      const env = setup();
      const review = { state: 'held', launch_id: 'leaf-1' };
      const attempt = seedRunningAttempt(env.store, {
        transport: 'hub',
        leaf_limit_question_ready: ready,
        ...(negotiated
          ? { worker_decision: /** @type {any} */ ({ version: 1 }) }
          : {}),
        cause_detail: { agy_review: /** @type {any} */ (review) }
      });
      const question = {
        question:
          '한도 질문 태그: leaf_limit · UI-1 · q=deadbeef · launch=leaf-1'
      };

      env.monitors.start(WS, attempt);
      sessionWrites(
        env.session_log,
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'AskUserQuestion',
                input: { questions: [question] }
              }
            ]
          }
        }) + '\n'
      );
      env.monitors.stop(WS, 'att-1');

      const record = env.store.snapshot(WS).attempts['att-1'];
      if (ready && !negotiated) {
        expect(record.guard_kill).toBeNull();
        expect(record.cause_detail?.agy_review).toMatchObject(review);
        expect(env.kill_impl).not.toHaveBeenCalled();
      } else {
        expect(record.guard_kill).toBeTruthy();
        expect(env.kill_impl).toHaveBeenCalledWith(-4242, 'SIGTERM');
      }
    }
  );

  // UI-1xcd §1/§3: the restart path judges a base merge exactly as the live one
  // does now — no kill, and the fact written where it outlives the session.
  test('records a base merge durably instead of killing, on any attempt', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('git merge origin/main --no-edit'));
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(record.guard_kill).toBe(null);
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(record.guard_warnings).toEqual([
      {
        reason: 'base_merge_blocked',
        command: 'git merge origin/main --no-edit',
        at: 5000
      }
    ]);
  });

  test('accumulates repeat warnings in order on one attempt', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('git merge origin/main'));
    sessionWrites(env.session_log, bashLine('git merge --ff-only origin/main'));
    env.monitors.stop(WS, 'att-1');

    expect(
      (env.store.snapshot(WS).attempts['att-1'].guard_warnings || []).map(
        (w) => w.command
      )
    ).toEqual(['git merge origin/main', 'git merge --ff-only origin/main']);
  });

  test('the warning survives a cold reload of the store', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('git merge origin/main'));
    env.monitors.stop(WS, 'att-1');

    expect(
      createQueueStore().load(WS).attempts['att-1'].guard_warnings
    ).toHaveLength(1);
  });

  test('writes the evidence but sends NO signal when the pid stopped being ours', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);
    env.monitors.start(WS, attempt);
    // The session died between the reattach and the violation; the number may
    // now belong to an unrelated process.
    env.store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { started_at: 999999 }
    });

    sessionWrites(
      env.session_log,
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]
        }
      }) + '\n'
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.store.snapshot(WS).attempts['att-1'].guard_kill).toBeTruthy();
    expect(env.kill_impl).not.toHaveBeenCalled();
  });

  test('revalidates durable process identity through the controller before signaling', () => {
    const processController = {
      probe: vi.fn(() => ({ state: 'owned' })),
      signal: vi.fn(() => ({ ok: true, state: 'owned' }))
    };
    const env = setup({ processController });
    const attempt = seedRunningAttempt(env.store, {
      process_identity: { pid: 4242, pgid: 4242, started_at: 1000 }
    });

    env.monitors.start(WS, attempt);
    sessionWrites(
      env.session_log,
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]
        }
      }) + '\n'
    );
    env.monitors.stop(WS, 'att-1');

    expect(processController.signal).toHaveBeenCalledWith(
      { pid: 4242, pgid: 4242, started_at: 1000 },
      'SIGTERM'
    );
    expect(env.kill_impl).not.toHaveBeenCalled();
  });

  test('fails closed without signaling when durable identity is recycled', () => {
    const processController = {
      probe: vi.fn(() => ({ state: 'recycled' })),
      signal: vi.fn()
    };
    const env = setup({ processController });
    const attempt = seedRunningAttempt(env.store, {
      process_identity: { pid: 4242, pgid: 4242, started_at: 1000 }
    });

    expect(env.monitors.start(WS, attempt)).toBe(false);

    expect(processController.signal).not.toHaveBeenCalled();
  });

  test('sends NO signal when the blocker evidence did not become durable', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);
    env.monitors.start(WS, attempt);
    const write_spy = vi
      .spyOn(env.store, 'updateAttempt')
      .mockImplementation(() => {
        throw new Error('queue write failed');
      });

    sessionWrites(
      env.session_log,
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }]
        }
      }) + '\n'
    );
    env.monitors.stop(WS, 'att-1');
    write_spy.mockRestore();

    // Killing without the record would let the reconcile pass read an already
    // pushed PR as success — the exact laundering the evidence prevents.
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).attempts['att-1'].guard_kill).toBe(null);
  });

  test('refuses to monitor an attempt whose pid is already dead', () => {
    const env = setup({ probe: { alive: false, started_at: null } });
    const attempt = seedRunningAttempt(env.store);

    expect(env.monitors.start(WS, attempt)).toBe(false);
    expect(env.monitors.size()).toBe(0);
  });

  test('refuses to monitor a recycled pid', () => {
    const env = setup({ probe: { alive: true, started_at: 999999 } });
    const attempt = seedRunningAttempt(env.store);

    expect(env.monitors.start(WS, attempt)).toBe(false);
  });

  test('never starts a second monitor for the same attempt', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    expect(env.monitors.start(WS, attempt)).toBe(true);
    expect(env.monitors.start(WS, attempt)).toBe(false);
    expect(env.monitors.size()).toBe(1);
    env.monitors.stopAll();
  });

  test('reattaches mid-line and emits the completed line exactly once', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);
    const half = assistantText('half-written');
    const cut = half.length - 6;
    sessionWrites(env.session_log, half.slice(0, cut));
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    startAtBoundary(env, attempt);
    sessionWrites(env.session_log, half.slice(cut));
    env.monitors.stop(WS, 'att-1');

    expect(pushed).toHaveLength(1);
    expect(pushed[0].event.message.content[0].text).toBe('half-written');
  });

  test('stop is inert for an attempt nothing monitors', () => {
    const env = setup();

    expect(env.monitors.stop(WS, 'att-nope')).toBe(false);
  });

  test('skips malformed lines instead of failing the tail', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, 'not json\n');
    sessionWrites(env.session_log, assistantText('still going'));
    env.monitors.stop(WS, 'att-1');

    expect(pushed).toHaveLength(1);
  });
});

describe('worker/session-monitor guard effect parity (guard-enforcement-layer-replacement Phase 2)', () => {
  // The attempt's own repo/base — findMergeViolation's cross-repo allowlist
  // (isExemptCrossRepoPush) requires `ctx.repo` to actually be a real,
  // resolvable path, so this mirrors session.merge-guard.test.js's REPO.
  const REPO = path.join(os.homedir(), 'Documents/GitHub/beads-ui');

  test("warns without killing on a push to the attempt repo's own declared base", () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, {
      repo: REPO,
      target_base: 'main'
    });
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('git push origin main'));
    env.monitors.stop(WS, 'att-1');

    // No kill: guardEffect('git_push_base') is 'warn', not 'kill'.
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).attempts['att-1'].guard_kill).toBe(null);
    // The raw bash line, THEN the synthesized warning — the monitor stays
    // alive and keeps re-broadcasting to the drawer.
    expect(pushed).toHaveLength(2);
    expect(pushed[1].event).toMatchObject({
      kind: 'error',
      reason: 'merge_to_base_blocked'
    });
    expect(pushed[1].event.message).toContain('git push origin main');
  });

  test('allows a quick_fix base push without recording a guard warning', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, {
      repo: REPO,
      target_base: 'main',
      quickfix_lane: true
    });
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('git push origin main'));
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(record.guard_warnings).toBeNull();
    expect(pushed).toHaveLength(1);
  });

  test('renders no verdict at all for a cross-repo publication that leaves the attempt repo', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, {
      repo: REPO,
      target_base: 'main'
    });
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    env.monitors.start(WS, attempt);
    sessionWrites(
      env.session_log,
      bashLine('cd ~/GitHub/thalamus && git push origin main')
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).attempts['att-1'].guard_kill).toBe(null);
    // Only the raw line — no warning was synthesized (no violation at all).
    expect(pushed).toHaveLength(1);
  });

  test('does not apply the base-push judgment to a disposition session', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, {
      repo: REPO,
      target_base: 'main',
      disposition: 'revise_fix'
    });
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('git push origin main'));
    env.monitors.stop(WS, 'att-1');

    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).attempts['att-1'].guard_kill).toBe(null);
    expect(pushed).toHaveLength(1);
  });

  test('warns for a quick_fix attempt on gh pr merge', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, {
      repo: REPO,
      target_base: 'main',
      quickfix_lane: true
    });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLine('gh pr merge 42 --squash'));
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(record.guard_warnings?.[0]).toMatchObject({
      reason: 'merge_to_base_blocked',
      command: 'gh pr merge 42 --squash'
    });
    expect(env.kill_impl).not.toHaveBeenCalled();
  });
});

describe('worker/session-monitor — attempt log_path (record-timeline-retention §4)', () => {
  test('persists the resolved log_path onto a record that stores none', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    env.monitors.stop(WS, 'att-1');

    expect(env.store.snapshot(WS).attempts['att-1'].log_path).toBe(
      env.session_log.pathFor(WS, 'att-1')
    );
  });

  test('follows the log_path the record stores instead of the default', () => {
    const env = setup();
    const stored = path.join(tmp_state, 'elsewhere', 'att-1.jsonl');
    const attempt = seedRunningAttempt(env.store, { log_path: stored });
    fs.mkdirSync(path.dirname(stored), { recursive: true });
    fs.writeFileSync(stored, '');
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    env.monitors.start(WS, attempt);
    fs.appendFileSync(stored, assistantText('from the recorded path'));
    env.monitors.stop(WS, 'att-1');

    expect(pushed).toHaveLength(1);
    expect(pushed[0].event.message.content[0].text).toBe(
      'from the recorded path'
    );
  });

  test('keeps tailing the same inode after the log is renamed', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);
    sessionWrites(env.session_log, assistantText('before the move'));
    const from = env.session_log.pathFor(WS, 'att-1');
    const to = beadSessionLogPath(WS, 'UI-1', 'att-1');
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    startAtBoundary(env, attempt);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    fs.appendFileSync(to, assistantText('after the move'));
    env.monitors.stop(WS, 'att-1');

    expect(pushed).toHaveLength(1);
    expect(pushed[0].event.message.content[0].text).toBe('after the move');
  });
});

describe('worker/session-monitor native children (UI-mn5u §6.3)', () => {
  /** @type {import('./codex-children/accumulate.js').CodexChildRow} */
  const CHILD_ROW = {
    thread_id: 'child-thread',
    parent_thread_id: 'root-thread',
    launch_id: 'call_1',
    agent_path: '/root/note',
    model: 'gpt-5.6-terra',
    effort: 'low',
    status: 'done',
    started_at: 10,
    completed_at: 20,
    last_event_at: 20,
    usage: { total_tokens: 42 }
  };

  test('republishes an observed native child as a source-tagged record', () => {
    /** @type {any[]} */
    const observed = [];
    const observe = vi.fn((/** @type {any} */ input) => {
      observed.push(input);
      return [CHILD_ROW];
    });
    const env = setup({ observeCodexChildren: observe });
    const attempt = seedRunningAttempt(env.store, {
      runner: 'codex',
      session_id: 'root-thread'
    });
    /** @type {any[]} */
    const pushed = [];
    env.session_log.subscribe((a) => pushed.push(a));

    startAtBoundary(env, attempt);
    env.monitors.stop(WS, 'att-1');

    expect(observed[0].parent_terminated).toBe(true);
    expect(pushed.map((entry) => entry.event.kind)).toContain('codex_child');
    expect(
      pushed.find((entry) => entry.event.kind === 'codex_child').event
    ).toMatchObject({ source: 'codex_rollout', child: CHILD_ROW });
  });

  test('scans for children on its own cadence with no parent log line', async () => {
    vi.useFakeTimers();
    try {
      const observe = vi.fn(() => [CHILD_ROW]);
      const env = setup({ observeCodexChildren: observe });
      const attempt = seedRunningAttempt(env.store, {
        runner: 'codex',
        session_id: 'root-thread'
      });

      sessionWrites(env.session_log, assistantText('부모 첫 줄'));

      startAtBoundary(env, attempt);
      await vi.advanceTimersByTimeAsync(MONITOR_USAGE_FANOUT_MS + 10);

      expect(observe).toHaveBeenCalledWith(
        expect.objectContaining({ parent_terminated: false })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('re-arms the child scan until the monitor stops', async () => {
    vi.useFakeTimers();
    try {
      const observe = vi.fn(() => [CHILD_ROW]);
      const env = setup({ observeCodexChildren: observe });
      const attempt = seedRunningAttempt(env.store, {
        runner: 'codex',
        session_id: 'root-thread'
      });

      sessionWrites(env.session_log, assistantText('부모 첫 줄'));

      startAtBoundary(env, attempt);
      await vi.advanceTimersByTimeAsync(3 * MONITOR_USAGE_FANOUT_MS + 10);
      const during = observe.mock.calls.length;
      env.monitors.stop(WS, 'att-1');
      const after_stop = observe.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5 * MONITOR_USAGE_FANOUT_MS);

      expect(during).toBeGreaterThan(1);
      expect(observe.mock.calls.length).toBe(after_stop);
    } finally {
      vi.useRealTimers();
    }
  });

  test('observes no native children for a claude attempt', () => {
    const observe = vi.fn(() => [CHILD_ROW]);
    const env = setup({ observeCodexChildren: observe });
    const attempt = seedRunningAttempt(env.store, { runner: 'claude' });

    startAtBoundary(env, attempt);
    env.monitors.stop(WS, 'att-1');

    expect(observe).not.toHaveBeenCalled();
  });
});

/**
 * The deferred one-shot verdict on the tail path
 * (guard-hook-bypass-result-judgment §3/§4). The monitor holds the same verdict
 * the live runner does, writes it to the attempt record, and settles it against
 * the paired `tool_result` — including the one written before a restart.
 */
const ONE_SHOT_CMD = 'git -c core.hooksPath=/dev/null diff --stat';

/**
 * A Bash tool_use line carrying the id a deferral pairs on.
 *
 * @param {string} command
 * @param {string} id
 * @returns {string}
 */
function bashLineWithId(command, id) {
  return `${JSON.stringify({
    type: 'assistant',
    message: {
      id: 'm9',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }]
    }
  })}\n`;
}

/**
 * @param {string} tool_use_id
 * @param {{ is_error?: boolean, content?: unknown }} result
 * @returns {string}
 */
function toolResultLine(tool_use_id, result) {
  return `${JSON.stringify({
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id,
          ...(result.is_error === true ? { is_error: true } : {}),
          content: result.content ?? 'ok'
        }
      ]
    }
  })}\n`;
}

const MIRROR_REFUSAL = {
  is_error: true,
  content: 'PreToolUse:Bash hook error: [hook]: BLOCKED: …'
};

describe('worker/session-monitor deferred hook-bypass verdict (§3)', () => {
  test('does not kill when the mirror refused the command', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, { guard_mirror: 'verified' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    sessionWrites(env.session_log, toolResultLine('toolu_1', MIRROR_REFUSAL));
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(record.guard_kill).toBe(null);
    expect(record.guard_pending).toBe(null);
    expect(record.guard_warnings?.[0].reason).toBe('hook_bypass_blocked');
  });

  test('warns for once the tool_result proves the command ran', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, { guard_mirror: 'verified' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    sessionWrites(
      env.session_log,
      toolResultLine('toolu_1', { content: '3 files changed' })
    );
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(record.guard_warnings?.[0]).toMatchObject({
      reason: 'hook_bypass_blocked',
      command: ONE_SHOT_CMD
    });
    expect(record.guard_kill).toBeNull();
  });

  test('records the held verdict on the attempt while it waits', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, { guard_mirror: 'verified' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    env.monitors.stop(WS, 'att-1');

    expect(
      env.store.snapshot(WS).attempts['att-1'].guard_pending
    ).toMatchObject([{ tool_use_id: 'toolu_1', command: ONE_SHOT_CMD }]);
  });

  test('keeps the held verdict across a stop with no termination', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, { guard_mirror: 'verified' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect((record.guard_pending || []).length).toBe(1);
    expect(record.guard_warnings?.[0].reason).toBe('hook_bypass_blocked');
  });

  test('turns a still-held verdict into a warning when the session ends', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, { guard_mirror: 'verified' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    sessionWrites(
      env.session_log,
      `${JSON.stringify({ type: 'result', subtype: 'success' })}\n`
    );
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(record.guard_pending).toBe(null);
    expect(record.guard_warnings).toEqual([
      { reason: 'hook_bypass_blocked', command: ONE_SHOT_CMD, at: 5000 },
      {
        reason: 'hook_bypass_unresolved',
        command: ONE_SHOT_CMD,
        at: 5000
      }
    ]);
  });

  test('warns for a one-shot relocation at once on an unverified attempt', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store, { guard_mirror: 'absent' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    env.monitors.stop(WS, 'att-1');

    expect(env.kill_impl).not.toHaveBeenCalled();
  });

  test('warns for a one-shot relocation at once on an unrecorded mirror', () => {
    const env = setup();
    const attempt = seedRunningAttempt(env.store);

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    env.monitors.stop(WS, 'att-1');

    expect(env.kill_impl).not.toHaveBeenCalled();
  });
});

describe('worker/session-monitor re-attach backfill (§3)', () => {
  /**
   * Start the monitor the way `attach.js` does after a restart: at the usage
   * replay's boundary, with the attempt's held verdicts handed over.
   *
   * @param {any} env
   * @param {any} attempt
   */
  function startAtReattach(env, attempt) {
    return env.monitors.start(WS, attempt, {
      start_offset: env.session_log.lineBoundaryOf(WS, 'att-1') ?? 0,
      guard_pending: attempt.guard_pending
    });
  }

  /**
   * Seed the record a restart finds: one held verdict whose `tool_use` line is
   * already in the log, plus whatever the prior process wrote after it.
   *
   * @param {any} env
   * @param {string} tail_line
   */
  function seedHeldAttempt(env, tail_line) {
    sessionWrites(env.session_log, bashLineWithId(ONE_SHOT_CMD, 'toolu_1'));
    const log_offset = fs.statSync(env.session_log.pathFor(WS, 'att-1')).size;
    sessionWrites(env.session_log, tail_line);
    const attempt = seedRunningAttempt(env.store, {
      guard_mirror: 'verified',
      guard_pending: [
        {
          tool_use_id: 'toolu_1',
          command: ONE_SHOT_CMD,
          at: 1,
          log_offset
        }
      ]
    });
    return attempt;
  }

  test('settles a refusal written before the handoff boundary', () => {
    const env = setup();
    const attempt = seedHeldAttempt(
      env,
      toolResultLine('toolu_1', MIRROR_REFUSAL)
    );

    startAtReattach(env, attempt);
    env.monitors.stop(WS, 'att-1');

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(record.guard_pending).toBe(null);
    expect(record.guard_kill).toBe(null);
  });

  test('warns for on an execution written before the handoff boundary', () => {
    const env = setup();
    const attempt = seedHeldAttempt(
      env,
      toolResultLine('toolu_1', { content: 'ok' })
    );

    startAtReattach(env, attempt);
    env.monitors.stop(WS, 'att-1');

    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(
      env.store.snapshot(WS).attempts['att-1'].guard_warnings?.[0]
    ).toMatchObject({
      reason: 'hook_bypass_blocked',
      command: ONE_SHOT_CMD
    });
  });

  test('ends an unpaired hold as a warning when the process is already gone', () => {
    const env = setup({ probe: { alive: false, started_at: null } });
    const attempt = seedHeldAttempt(env, assistantText('last words'));

    const started = startAtReattach(env, attempt);

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(started).toBe(false);
    expect(env.kill_impl).not.toHaveBeenCalled();
    expect(record.guard_pending).toBe(null);
    expect(record.guard_warnings).toEqual([
      { reason: 'hook_bypass_unresolved', command: ONE_SHOT_CMD, at: 5000 }
    ]);
  });

  test('settles a refusal the gone process had already logged', () => {
    const env = setup({ probe: { alive: false, started_at: null } });
    const attempt = seedHeldAttempt(
      env,
      toolResultLine('toolu_1', MIRROR_REFUSAL)
    );

    startAtReattach(env, attempt);

    const record = env.store.snapshot(WS).attempts['att-1'];
    expect(record.guard_pending).toBe(null);
    expect(record.guard_warnings ?? null).toBe(null);
    expect(record.guard_kill).toBe(null);
  });

  test('keeps the verdict held and settles it from the tail', () => {
    const env = setup();
    const attempt = seedHeldAttempt(env, assistantText('still working'));

    startAtReattach(env, attempt);
    expect(
      (env.store.snapshot(WS).attempts['att-1'].guard_pending || []).length
    ).toBe(1);
    sessionWrites(
      env.session_log,
      toolResultLine('toolu_1', { content: 'ok' })
    );
    env.monitors.stop(WS, 'att-1');

    expect(env.kill_impl).not.toHaveBeenCalled();
  });
});

describe('worker/session-monitor Codex hook-load judgment (UI-zoig §3.4-3.5)', () => {
  /**
   * @param {'item.started'|'item.completed'} type
   * @returns {string}
   */
  function codexCommandLine(type) {
    const completed = type === 'item.completed';
    return `${JSON.stringify({
      type,
      item: {
        id: 'item_1',
        type: 'command_execution',
        command: "/bin/zsh -lc 'cat x'",
        aggregated_output: completed ? 'x' : '',
        exit_code: completed ? 0 : null,
        status: completed ? 'completed' : 'in_progress'
      }
    })}\n`;
  }

  /**
   * The attempt's guard hook folder, as an installed hook leaves it.
   *
   * @param {boolean} invoked - Whether the hook ran and left its marker.
   */
  function seedGuardDir(invoked) {
    fs.mkdirSync(guardHookDir(WS, 'att-1'), { recursive: true });
    if (invoked) {
      fs.writeFileSync(guardInvokedMarkerPath(WS, 'att-1'), '{}\n');
    }
  }

  /**
   * @param {any} env
   */
  function hookWarnings(env) {
    return (
      env.store.snapshot(WS).attempts['att-1'].guard_warnings || []
    ).filter(
      (/** @type {any} */ warning) => warning.reason === 'codex_hook_not_loaded'
    );
  }

  test('judges at the first completed command the live tail reads', () => {
    const env = setup();
    seedGuardDir(false);
    const attempt = seedRunningAttempt(env.store, { runner: 'codex' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, codexCommandLine('item.completed'));
    env.monitors.stop(WS, 'att-1');

    expect(hookWarnings(env)).toEqual([
      { reason: 'codex_hook_not_loaded', command: null, at: 5000 }
    ]);
    expect(env.store.snapshot(WS).attempts['att-1'].guard_hook_judged).toBe(
      true
    );
  });

  test('does not judge a session whose command has only started', () => {
    const env = setup();
    seedGuardDir(false);
    const attempt = seedRunningAttempt(env.store, { runner: 'codex' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, codexCommandLine('item.started'));
    env.monitors.stop(WS, 'att-1');

    expect(hookWarnings(env)).toEqual([]);
    expect(env.store.snapshot(WS).attempts['att-1'].guard_hook_judged).toBe(
      false
    );
  });

  test('judges a command completed only before the handoff boundary on start', () => {
    const env = setup();
    seedGuardDir(false);
    sessionWrites(env.session_log, codexCommandLine('item.started'));
    sessionWrites(env.session_log, codexCommandLine('item.completed'));
    const attempt = seedRunningAttempt(env.store, { runner: 'codex' });

    startAtBoundary(env, attempt);
    env.monitors.stop(WS, 'att-1');

    expect(hookWarnings(env)).toHaveLength(1);
    expect(env.store.snapshot(WS).attempts['att-1'].guard_hook_judged).toBe(
      true
    );
  });

  test('records no warning before the boundary when the marker exists', () => {
    const env = setup();
    seedGuardDir(true);
    sessionWrites(env.session_log, codexCommandLine('item.completed'));
    const attempt = seedRunningAttempt(env.store, { runner: 'codex' });

    startAtBoundary(env, attempt);
    env.monitors.stop(WS, 'att-1');

    expect(hookWarnings(env)).toEqual([]);
    expect(env.store.snapshot(WS).attempts['att-1'].guard_hook_judged).toBe(
      true
    );
  });

  test('judges a dead process from its whole log', () => {
    const env = setup({ probe: { alive: false, started_at: null } });
    seedGuardDir(false);
    sessionWrites(env.session_log, assistantText('noise'));
    sessionWrites(env.session_log, codexCommandLine('item.completed'));
    const attempt = seedRunningAttempt(env.store, { runner: 'codex' });

    const started = startAtBoundary(env, attempt);

    expect(started).toBe(false);
    expect(hookWarnings(env)).toHaveLength(1);
    expect(env.store.snapshot(WS).attempts['att-1'].guard_hook_judged).toBe(
      true
    );
  });

  test('judges a dead attempt settled by another recovery path', () => {
    const env = setup();
    seedGuardDir(false);
    sessionWrites(env.session_log, codexCommandLine('item.completed'));
    const attempt = seedRunningAttempt(env.store, { runner: 'codex' });

    env.monitors.settleDead(WS, attempt);
    env.monitors.settleDead(WS, env.store.snapshot(WS).attempts['att-1']);

    expect(hookWarnings(env)).toHaveLength(1);
    expect(env.store.snapshot(WS).attempts['att-1'].guard_hook_judged).toBe(
      true
    );
  });

  test('keeps one warning across two reattaches', () => {
    const env = setup();
    seedGuardDir(false);
    sessionWrites(env.session_log, codexCommandLine('item.completed'));
    startAtBoundary(env, seedRunningAttempt(env.store, { runner: 'codex' }));
    env.monitors.stop(WS, 'att-1');

    startAtBoundary(env, env.store.snapshot(WS).attempts['att-1']);
    env.monitors.stop(WS, 'att-1');

    expect(hookWarnings(env)).toHaveLength(1);
  });

  test('never judges a Claude attempt', () => {
    const env = setup();
    seedGuardDir(false);
    const attempt = seedRunningAttempt(env.store, { runner: 'claude' });

    env.monitors.start(WS, attempt);
    sessionWrites(env.session_log, codexCommandLine('item.completed'));
    env.monitors.stop(WS, 'att-1');

    expect(hookWarnings(env)).toEqual([]);
    expect(env.store.snapshot(WS).attempts['att-1'].guard_hook_judged).toBe(
      false
    );
  });
});
