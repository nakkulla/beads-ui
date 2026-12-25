import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildLanes } from '../../app/views/worker/lane-model.js';
import { prWaitRowsOf } from '../../app/views/worker/pr-wait-row.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __resetTimingSettingsForTest,
  __setTimingOverridesForTest
} from '../timing-settings.js';
import { createActivityStore } from './activity-store.js';
import { createAutoMerge } from './auto-merge.js';
import {
  createCompletionActionDriver,
  createCompletionFailureKey,
  createCompletionIntentCoordinator
} from './completion-intent.js';
import { observedHeadSha } from './merge-candidates.js';
import { createMergeQueue } from './merge-queue.js';
import { createPrObservationStore } from './pr-observations.js';
import {
  __resetQueueEventsForTest,
  emitQueueChanged,
  onQueueChanged
} from './queue-events.js';
import { createQueueStore } from './queue-store.js';
import { getWorkerRuntime } from './runtime.js';
import { queueFilePath } from './state-paths.js';

/** @type {string} */
let tmp_state;
const WS = '/tmp/example-workspace/merge-queue';

/** The dispatch head every resolution binding in this file is taken on. */
const RESOLUTION_DISPATCH_HEAD = 'd'.repeat(40);

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-mq-'));
  process.env.XDG_STATE_HOME = tmp_state;
});

afterEach(() => {
  __resetTimingSettingsForTest();
  delete process.env.XDG_STATE_HOME;
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

/**
 * A clock whose timers fire on the microtask queue and whose `now` jumps by the
 * scheduled delay — so a deadline is reached deterministically instead of by
 * real waiting.
 */
/**
 * @param {(() => void)|null} [on_tick] - Ran on every scheduled wait, before the
 * clock advances: the seam a test uses to make the world change WHILE the
 * driver waits (a session ending, a lane moving).
 */
function fakeClock(on_tick = null) {
  let t = 0;
  return {
    now: () => t,
    /**
     * @param {() => void} fn
     * @param {number} ms
     */
    setTimer: (fn, ms) => {
      if (on_tick) {
        on_tick();
      }
      t += ms;
      void Promise.resolve().then(fn);
      return 1;
    },
    clearTimer: () => {}
  };
}

/**
 * Seed a workspace with `pr_wait` beads and a merge queue over them.
 *
 * @param {string[]} bead_ids
 * @param {string} [workspace]
 */
function seed(bead_ids, workspace = WS) {
  const store = createQueueStore();
  for (const bead_id of bead_ids) {
    const rev = store.snapshot(workspace).revision;
    store.appendAttempt(workspace, {
      expected_revision: rev,
      attempt: {
        attempt_id: `att-${bead_id}`,
        bead_id,
        repo: workspace,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude'
      }
    });
    store.moveToPrWait(workspace, {
      bead_id,
      attempt_id: `att-${bead_id}`,
      patch: { status: 'done', finished_at: 1 }
    });
  }
  store.enqueueMerge(workspace, {
    expected_revision: store.snapshot(workspace).revision,
    entries: bead_ids.map((bead_id) => ({ bead_id }))
  });
  return store;
}

/**
 * @param {any} queue_store
 * @param {any} deps
 * @param {(() => void)|null} [on_tick]
 */
function driver(queue_store, deps, on_tick = null) {
  const clock = fakeClock(on_tick);
  return createMergeQueue({
    workspace: WS,
    store: queue_store,
    merge: async () => ({ ok: true, action: 'merged', reason: null }),
    observePr: async () => ({ state: 'OPEN', error: null }),
    // Every real driver has an observation cache behind this (UI-yk55 §3.3); a
    // failure disposition with no readable head deliberately does NOT dequeue,
    // so the default here is the OBSERVED case and the halt gets its own tests.
    headSha: () => 'a'.repeat(40),
    now: clock.now,
    setTimer: clock.setTimer,
    setResolutionPollTimer: () => 1,
    clearTimer: clock.clearTimer,
    resolution_wait_ms: 100,
    unconfirmed_poll_ms: 10,
    unconfirmed_wait_ms: 100,
    ...deps
  });
}

/**
 * Move a bead out of `pr_wait` the way a completed cleanup does — which is what
 * drops it from the merge queue too.
 *
 * @param {any} queue_store
 * @param {string} bead_id
 */
function landMerge(queue_store, bead_id) {
  queue_store.moveToDone(WS, { bead_id, attempt_id: `att-${bead_id}` });
}

describe('worker/merge-queue — bead timeline (record-timeline-retention §5)', () => {
  /**
   * A timeline that records what it was asked to append, standing in for the
   * one instance `attach.js` injects.
   */
  function recorder() {
    /** @type {any[]} */
    const events = [];
    return { events, append: (/** @type {any} */ input) => events.push(input) };
  }

  test('records the merge disposition on the merged bead', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    const mq = driver(store, {
      timeline,
      merge: async (/** @type {string} */ bead_id) => {
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(timeline.events).toEqual([
      {
        bead_id: 'UI-1',
        kind: 'merge_step',
        seq: 'm1',
        summary: '머지 큐 · squash 머지 완료'
      }
    ]);
  });

  test('names a refusal with its failure sentence', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    const mq = driver(store, {
      timeline,
      merge: async () => ({
        ok: false,
        action: 'refused',
        reason: 'merge_error'
      })
    });

    await mq.kick();

    expect(timeline.events[0]).toMatchObject({
      bead_id: 'UI-1',
      kind: 'merge_step',
      seq: 'm1'
    });
    expect(timeline.events[0].summary).toContain('머지 보류');
  });

  test('keeps two attempts of one bead as two lines', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    /** @type {string[]} */
    const reasons = ['snapshot_unreadable', 'merge_error'];
    const mq = driver(store, {
      timeline,
      merge: async () => ({
        ok: false,
        action: 'refused',
        reason: reasons.shift() || 'merge_error'
      })
    });

    await mq.kick();
    await mq.kick();

    expect(timeline.events.map((/** @type {any} */ e) => e.seq)).toEqual([
      'm1',
      'm2'
    ]);
    expect(timeline.events[0].summary).not.toBe(timeline.events[1].summary);
  });

  test('continues the numbering a restart found on the timeline', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    const mq = driver(store, {
      timeline: {
        ...timeline,
        readTimeline: () => [
          { event_id: 'merge_step:UI-1:m1', kind: 'merge_step' }
        ]
      },
      merge: async () => ({
        ok: false,
        action: 'refused',
        reason: 'merge_error'
      })
    });

    await mq.kick();

    expect(timeline.events[0].seq).toBe('m2');
  });

  test('merges when no timeline is injected', async () => {
    const store = seed(['UI-1']);
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('merges when the timeline append fails', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      timeline: {
        append: () => ({ ok: false, reason: 'write_failed', detail: 'nope' })
      },
      merge: async (/** @type {string} */ bead_id) => {
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await expect(mq.kick()).resolves.toBeUndefined();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('worker/merge-queue — sequencing', () => {
  test('does not collect a quick_fix attempt naturally lacking pr_url and pr_wait', async () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-QF-1',
        bead_id: 'QF-1',
        repo: WS,
        target_base: 'main',
        runner: 'codex',
        quickfix_lane: true
      }
    });
    const merge = vi.fn(async () => ({
      ok: true,
      action: 'merged',
      reason: null
    }));
    const mq = driver(store, { merge });

    await mq.kick();

    // No PR URL means no pr_wait row, and therefore no durable merge candidate.
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(merge).not.toHaveBeenCalled();
  });

  test('merges queued items one at a time, in order', async () => {
    const store = seed(['UI-1', 'UI-2']);
    /** @type {string[]} */
    const order = [];
    let in_flight = 0;
    let overlapped = false;
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        in_flight += 1;
        overlapped = overlapped || in_flight > 1;
        order.push(bead_id);
        await Promise.resolve();
        in_flight -= 1;
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(order).toEqual(['UI-1', 'UI-2']);
    expect(overlapped).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('dequeues a merged item even when its cleanup failed', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => ({
        ok: false,
        action: 'merged',
        reason: 'boom',
        cleanup_step: 'branch_cleanup'
      })
    });

    await mq.kick();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(mq.state().failures['UI-1']).toContain('정리 실패');
  });

  test('releases an accepted deployment request from the queue head', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => ({
        ok: true,
        action: 'cleanup_pending',
        reason: 'materialize_failed'
      })
    });

    await mq.kick();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
    expect(mq.state().failures).toEqual({});
  });

  test('skips a refused item and continues with the next', async () => {
    const store = seed(['UI-1', 'UI-2']);
    /** @type {string[]} */
    const seen = [];
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        seen.push(bead_id);
        if (bead_id === 'UI-1') {
          return { ok: false, action: 'refused', reason: 'verify_cmd_failed' };
        }
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(seen).toEqual(['UI-1', 'UI-2']);
    expect(mq.state().failures['UI-1']).toBe('verify_cmd_failed');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('preserves a verification-blocked merge intent across restart', async () => {
    const store = seed(['UI-1']);
    const blocked = driver(store, {
      merge: async () => ({
        ok: false,
        action: 'verify_blocked',
        reason: 'verify_cmd_failed',
        head_sha: 'a'.repeat(40)
      })
    });

    await blocked.kick();
    blocked.stop();
    const resumed = driver(store, {
      merge: async () => {
        landMerge(store, 'UI-1');
        return { ok: true, action: 'merged', reason: null };
      }
    });
    await resumed.kick();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test.each([true, false])(
    'migrates only an automatic verify-blocked head (automatic %s)',
    async (automatic) => {
      const bead_id = 'UI-session';
      const head_sha = 'a'.repeat(40);
      const base_sha = 'b'.repeat(40);
      const pr_url = 'https://github.com/o/r/pull/741';
      const file = path.join(tmp_state, 'legacy-session.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          auto_merge: true,
          merge_queue: [
            {
              bead_id,
              ...(automatic
                ? {
                    authority: {
                      id: 'automatic-turn',
                      source: 'automatic',
                      granted_at: 1,
                      requested_head_sha: head_sha,
                      target_base: 'main'
                    }
                  }
                : {})
            },
            { bead_id: 'UI-next' }
          ],
          repo_operations: {
            legacy: {
              schema: 1,
              kind: 'verify',
              repo_id: WS,
              state: 'failed',
              attempt_id: 'verify-legacy',
              effective_base_sha: base_sha,
              target_base: 'main',
              script_mode: '100755',
              script_blob_sha: head_sha,
              subjects: [{ bead_id, merged_sha: head_sha }],
              verify_head_sha: head_sha
            }
          }
        })
      );
      const store = createQueueStore({ filePathFor: () => file });
      const completion = {
        source_attempt_id: null,
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id,
          pr_url,
          head_sha,
          base_sha,
          merged_sha: null
        }
      };
      const legacySessionSeed = vi.fn(async () => completion);
      const mq = driver(store, {
        merge: async () => ({
          ok: false,
          action: 'verify_blocked',
          reason: 'verify_cmd_failed',
          head_sha
        }),
        legacySessionSeed
      });

      await mq.kick();

      const saved = createQueueStore({ filePathFor: () => file }).snapshot(WS);
      expect(saved.merge_queue.map((entry) => entry.bead_id)).toEqual([
        bead_id,
        'UI-next'
      ]);
      expect(legacySessionSeed).toHaveBeenCalledTimes(automatic ? 1 : 0);
      if (automatic) {
        expect(saved.completion_intents[bead_id]).toMatchObject({
          session_pr: true,
          subject: { pr_url }
        });
        expect(saved.merge_queue[0].authority?.id).toBe('automatic-turn');
      } else {
        expect(saved.completion_intents[bead_id]).toBeUndefined();
      }
    }
  );

  test('a merge that throws is a skip, never an unhandled rejection', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => {
        throw new Error('boom');
      }
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('merge_error');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('worker/merge-queue verification recovery', () => {
  /**
   * @param {string|null} [initial_operation]
   */
  function setupRecovery(initial_operation = null) {
    const store = seed(['UI-1']);
    let operation = initial_operation;
    let changed = () => {};
    const merge = vi.fn(async () => ({
      ok: false,
      action: 'verify_blocked',
      reason: 'verify_config_invalid:verify_candidate_mismatch'
    }));
    const mq = driver(store, {
      merge,
      verifiedOperation: () => operation,
      subscribeQueueChanged: (
        /** @type {(workspace: string) => void} */ listener
      ) => {
        changed = () => listener(WS);
        return () => {};
      },
      notifyChanged: () => changed()
    });
    return {
      store,
      mq,
      merge,
      /** @param {string|null} value */
      observe(value) {
        operation = value;
        changed();
      }
    };
  }

  test('resumes a stopped queue when a new successful verification arrives', async () => {
    const { mq, merge, observe, store } = setupRecovery();
    mq.start();
    await vi.waitFor(() => expect(mq.state().failures['UI-1']).toBeTruthy());
    merge.mockImplementation(async () => {
      landMerge(store, 'UI-1');
      return { ok: true, action: 'merged', reason: '' };
    });

    observe('verified-new');
    await vi.waitFor(() => expect(store.snapshot(WS).merge_queue).toEqual([]));

    expect(merge).toHaveBeenCalledTimes(2);
    mq.stop();
  });

  test('ignores unchanged successful and non-successful observations', async () => {
    const { mq, merge, observe } = setupRecovery('verified-old');
    mq.start();
    await vi.waitFor(() => expect(mq.state().failures['UI-1']).toBeTruthy());

    observe('verified-old');
    observe(null);
    observe('verified-old');
    await new Promise((resolve) => setImmediate(resolve));

    expect(merge).toHaveBeenCalledTimes(1);
    mq.stop();
  });

  test('consumes a new successful verification once even if re-gating fails', async () => {
    const { mq, merge, observe } = setupRecovery();
    mq.start();
    await vi.waitFor(() => expect(mq.state().failures['UI-1']).toBeTruthy());

    observe('verified-new');
    await vi.waitFor(() => expect(merge).toHaveBeenCalledTimes(2));
    observe('verified-new');
    await new Promise((resolve) => setImmediate(resolve));

    expect(merge).toHaveBeenCalledTimes(2);
    mq.stop();
  });

  test('consumes a successful verification arriving during the blocked turn', async () => {
    const { mq, merge, observe, store } = setupRecovery();
    merge.mockImplementationOnce(async () => {
      observe('verified-new');
      return {
        ok: false,
        action: 'verify_blocked',
        reason: 'verify_candidate_mismatch'
      };
    });
    merge.mockImplementation(async () => {
      landMerge(store, 'UI-1');
      return { ok: true, action: 'merged', reason: '' };
    });

    mq.start();
    await vi.waitFor(() => expect(store.snapshot(WS).merge_queue).toEqual([]));

    expect(merge).toHaveBeenCalledTimes(2);
    mq.stop();
  });

  test('does not restore a cancelled queue item after verification succeeds', async () => {
    const { mq, merge, observe, store } = setupRecovery();
    mq.start();
    await vi.waitFor(() => expect(mq.state().failures['UI-1']).toBeTruthy());
    store.dequeueMerge(WS, 'UI-1');

    observe('verified-new');
    await new Promise((resolve) => setImmediate(resolve));

    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    mq.stop();
  });
});

describe('worker/merge-queue — 스냅샷 fail-closed', () => {
  test('fails closed when the queue snapshot is unreadable', async () => {
    const store = seed(['UI-1']);
    const originalSnapshot = store.snapshot.bind(store);
    let snapshot_calls = 0;
    const guardedSnapshot = (/** @type {string} */ workspace) => {
      snapshot_calls += 1;
      if (snapshot_calls === 3) {
        throw new Error('snapshot unavailable');
      }
      return originalSnapshot(workspace);
    };
    const guarded_store = { ...store, snapshot: guardedSnapshot };
    const merge = vi.fn(async () => ({
      ok: true,
      action: 'merged',
      reason: null
    }));
    const mq = driver(guarded_store, { merge });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(originalSnapshot(WS).merge_queue).toHaveLength(1);
  });
});

describe('worker/merge-queue — completion subject continuity', () => {
  test('exposes a completion halt until the queued phase can continue', async () => {
    const store = seed(['UI-root']);
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    /** @type {{ current: ((workspace: string) => void)|null }} */
    const changed = { current: null };
    const merge = vi.fn(async () => {
      store.dequeueMerge(WS, 'UI-root');
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      subscribeQueueChanged: (
        /** @type {(workspace: string) => void} */ fn
      ) => {
        changed.current = fn;
        return () => {};
      }
    });

    mq.start();
    await vi.waitFor(() =>
      expect(mq.state().waiting).toEqual({
        bead_id: 'UI-root',
        reason: 'completion_waiting:gating'
      })
    );
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: store.snapshot(WS).completion_intents['UI-root'].subject
    });
    changed.current?.(WS);
    await vi.waitFor(() => expect(merge).toHaveBeenCalledTimes(1));
    mq.stop();

    expect(mq.state().waiting).toBeNull();
  });

  test('holds the root queue head while the intent is not merging', async () => {
    const store = seed(['UI-root', 'UI-next']);
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    const merge = vi.fn();
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].bead_id).toBe('UI-root');
  });

  test('skips a cleaning head whose cleanup retry is scheduled and merges the next entry', async () => {
    const store = seed(['UI-root', 'UI-next']);
    const subject = {
      role: /** @type {const} */ ('root'),
      bead_id: 'UI-root',
      pr_url: 'https://github.com/o/r/pull/1',
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      merged_sha: 'a'.repeat(40)
    };
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject
    });
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      subject
    });
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-root',
      step: 'branch_cleanup',
      reason: 'remote_branch_delete_failed',
      retryable: true,
      retry_count: 0,
      next_retry_at: 60_000
    });
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge.mock.calls[0][0]).toBe('UI-next');
    expect(
      store.snapshot(WS).merge_queue.map((entry) => entry.bead_id)
    ).toEqual(['UI-root']);
  });

  test('preserves a completion kick requested during an active drain', async () => {
    const store = seed(['UI-root']);
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: store.snapshot(WS).completion_intents['UI-root'].subject
    });
    let attempts = 0;
    /** @type {any} */
    let mq;
    mq = driver(store, {
      merge: async () => {
        attempts += 1;
        if (attempts === 1) {
          return { ok: false, action: 'refused', reason: 'retry_gate' };
        }
        landMerge(store, 'UI-root');
        return { ok: true, action: 'merged', reason: null };
      },
      onCompletionResult: async () => {
        if (attempts !== 1) {
          return;
        }
        store.setCompletionSubject(WS, {
          root_bead_id: 'UI-root',
          phase: 'merging',
          subject: store.snapshot(WS).completion_intents['UI-root'].subject
        });
        await mq.kick();
      }
    });

    await mq.kick();

    expect(attempts).toBe(2);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('continues to the next item after a latched completion pass', async () => {
    const store = seed(['UI-root', 'UI-next']);
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: store.snapshot(WS).completion_intents['UI-root'].subject
    });
    /** @type {string[]} */
    const order = [];
    /** @type {any} */
    let mq;
    mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        order.push(bead_id);
        if (bead_id === 'UI-root' && order.length === 1) {
          return { ok: false, action: 'refused', reason: 'retry_gate' };
        }
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      },
      onCompletionResult: async () => {
        if (order.length !== 1) {
          return;
        }
        store.setCompletionSubject(WS, {
          root_bead_id: 'UI-root',
          phase: 'merging',
          subject: store.snapshot(WS).completion_intents['UI-root'].subject
        });
        await mq.kick();
      }
    });

    await mq.kick();

    expect(order).toEqual(['UI-root', 'UI-root', 'UI-next']);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('counts conflict rounds on the root queue entry', async () => {
    const store = seed(['UI-root']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    let calls = 0;
    /** @type {(() => void)|null} */
    let end_session = null;
    const mq = driver(
      store,
      {
        merge: async (/** @type {string} */ bead_id) => {
          calls += 1;
          if (calls === 1) {
            store.appendAttempt(WS, {
              expected_revision: store.snapshot(WS).revision,
              attempt: {
                attempt_id: 'conflict-1',
                bead_id,
                status: 'running',
                conflict_resolution: true,
                started_at: 0
              }
            });
            end_session = () =>
              store.updateAttempt(WS, {
                attempt_id: 'conflict-1',
                patch: { status: 'done', finished_at: 2 }
              });
            return {
              ok: true,
              action: 'conflict_resolution',
              reason: null,
              attempt_id: 'conflict-1',
              head_sha: RESOLUTION_DISPATCH_HEAD,
              base_ref: 'main',
              head_ref: 'feature-branch'
            };
          }
          return { ok: false, action: 'refused', reason: 'verify_cmd_failed' };
        },
        onCompletionResult: vi.fn()
      },
      () => {
        if (end_session) {
          end_session();
          end_session = null;
        }
      }
    );

    await mq.kick();

    const queue = store.snapshot(WS);
    expect(queue.attempts['conflict-1']).toMatchObject({ status: 'done' });
    expect(calls).toBe(2);
    expect(queue.merge_queue).toEqual([
      {
        bead_id: 'UI-root',
        resolution_rounds: 1,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });
});

describe('worker/merge-queue — conflict resolution rounds', () => {
  /**
   * Record a running conflict-resolution attempt for a bead, and return the
   * function that ends it.
   *
   * @param {any} queue_store
   * @param {string} bead_id
   * @param {string} attempt_id
   */
  function dispatchResolution(queue_store, bead_id, attempt_id) {
    queue_store.appendAttempt(WS, {
      expected_revision: queue_store.snapshot(WS).revision,
      attempt: {
        attempt_id,
        bead_id,
        status: 'running',
        conflict_resolution: true,
        started_at: 0
      }
    });
    return () =>
      queue_store.updateAttempt(WS, {
        attempt_id,
        patch: { status: 'done', finished_at: 2 }
      });
  }

  test('waits for the dispatched session, counts the round, then re-merges', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    let calls = 0;
    /** @type {(() => void)|null} */
    let end_session = null;
    const mq = driver(
      store,
      {
        merge: async (/** @type {string} */ bead_id) => {
          calls += 1;
          if (calls === 1) {
            end_session = dispatchResolution(store, bead_id, 'res-1');
            return {
              ok: true,
              action: 'conflict_resolution',
              reason: null,
              attempt_id: 'res-1',
              head_sha: RESOLUTION_DISPATCH_HEAD,
              base_ref: 'main',
              head_ref: 'feature-branch'
            };
          }
          landMerge(store, bead_id);
          return { ok: true, action: 'merged', reason: null };
        }
      },
      // The wait polls; ending the session on the first wake is what the
      // scheduler's own transition does in production.
      () => {
        if (end_session) {
          end_session();
          end_session = null;
        }
      }
    );

    await mq.kick();

    expect(calls).toBe(2);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('stops at the round cap before dispatching another session', async () => {
    const store = seed(['UI-1']);
    // Two rounds already consumed — the durable count is what the cap reads.
    store.bumpResolutionRound(WS, 'UI-1');
    store.bumpResolutionRound(WS, 'UI-1');
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const dispatchConflict = vi.fn();
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: true,
        kind: 'dirty',
        reason: null,
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        external: false
      }),
      dispatchConflict
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('resolution_round_cap');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(dispatchConflict).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  test('yields the item when the session outlives the wait, without stopping it', async () => {
    const store = seed(['UI-1', 'UI-2']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    /** @type {string[]} */
    const merges = [];
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        merges.push(bead_id);
        if (bead_id === 'UI-1') {
          dispatchResolution(store, bead_id, 'res-slow');
          return {
            ok: true,
            action: 'conflict_resolution',
            reason: null,
            attempt_id: 'res-slow',
            head_sha: RESOLUTION_DISPATCH_HEAD,
            base_ref: 'main',
            head_ref: 'feature-branch'
          };
        }
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBeUndefined();
    // The session is left exactly where it was — the queue gave up its turn,
    // not the resolution work.
    expect(store.snapshot(WS).attempts['res-slow'].status).toBe('running');
    // And the queue moved on rather than stalling on it.
    expect(merges).toEqual(['UI-1', 'UI-2']);
    expect(store.snapshot(WS).merge_queue).toMatchObject([
      {
        bead_id: 'UI-1',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: { attempt_id: 'res-slow', state: 'yielded' }
      }
    ]);
  });

  test('merges in an isolated repository while its namesake in another waits for a resolver', async () => {
    const blocked = path.join(tmp_state, 'repo-a');
    const ready = path.join(tmp_state, 'repo-b');
    for (const repo of [blocked, ready]) {
      execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo], {
        env: {
          PATH: process.env.PATH,
          HOME: tmp_state,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null'
        }
      });
      const store = seed(['UI-1'], repo);
      store.toggleAutoMerge(repo, {
        expected_revision: store.snapshot(repo).revision,
        on: true
      });
    }
    const store = createQueueStore();
    const cause = 'session_failed:no_result';
    store.appendAttempt(blocked, {
      expected_revision: store.snapshot(blocked).revision,
      attempt: {
        attempt_id: 'resolver',
        bead_id: 'UI-1',
        repo: blocked,
        target_base: 'main',
        status: 'running',
        conflict_resolution: true,
        started_at: 1
      }
    });
    store.bindResolutionWait(blocked, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'resolver',
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      head_ref: 'UI-1',
      base_ref: 'main',
      wait_ms: 999
    });
    store.updateAttempt(blocked, {
      attempt_id: 'resolver',
      patch: {
        status: 'retry_wait',
        cause,
        finished_at: 5,
        retry: {
          origin_attempt_id: 'resolver',
          cause,
          attempts: 1,
          max: 3,
          next_at: 500
        }
      }
    });
    store.restoreRetryLineage(blocked, { attempt_id: 'resolver', at: 5 });
    const resumed = createQueueStore();
    const blockedMerge = vi.fn();
    const readyMerge = vi.fn(async (/** @type {string} */ bead_id) => {
      resumed.moveToDone(ready, { bead_id, attempt_id: 'att-UI-1' });
      return { ok: true, action: 'merged', reason: null };
    });
    const waiting = driver(resumed, {
      workspace: blocked,
      merge: blockedMerge
    });
    const next = driver(resumed, { workspace: ready, merge: readyMerge });

    await waiting.kick();
    await next.kick();
    await waiting.kick();

    expect(blockedMerge).not.toHaveBeenCalled();
    expect(readyMerge).toHaveBeenCalledOnce();
    const after = createQueueStore();
    expect(after.snapshot(ready).merge_queue).toEqual([]);
    expect(after.snapshot(ready).done).toMatchObject([{ bead_id: 'UI-1' }]);
    expect(after.snapshot(blocked)).toMatchObject({
      lineages: [{ origin_attempt_id: 'resolver', attempts: 1, next_at: 500 }],
      merge_queue: [
        { resolution: { state: 'yielded', attempt_id: 'resolver' } }
      ]
    });
    waiting.stop();
    next.stop();
  });

  test('the round count is durable, so a restart cannot hand out fresh rounds', () => {
    const store = seed(['UI-1']);

    store.bumpResolutionRound(WS, 'UI-1');
    const reloaded = createQueueStore();

    expect(reloaded.snapshot(WS).merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 1,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });

  /** The head the resolution session is pretended to have pushed. */
  const PUSHED_HEAD = 'e'.repeat(40);

  /**
   * Drive ONE settled resolution through the charge judgment (spec §4.2) and
   * hand back the spy on what the store was asked to charge.
   *
   * @param {{ probe: any, blank_identity?: boolean, baseContained?: any, rebase_round_cap?: number, dispatchConflictFor?: (store: any) => any }} input
   */
  async function chargeCase(input) {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const finish = dispatchResolution(store, 'UI-1', 'res-charge');
    store.bindResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-charge',
      wait_ms: 100,
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch'
    });
    finish();
    store.settleResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-charge',
      settled_at: 2,
      active_bead_id: null
    });
    if (input.blank_identity) {
      // Only a legacy record can carry an unidentified binding — the store
      // refuses to write one — so this is how a pre-deploy wait looks.
      const file = queueFilePath(WS);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const entry of raw.merge_queue) {
        delete entry.resolution?.dispatch_head_sha;
        delete entry.resolution?.base_ref;
        delete entry.resolution?.head_ref;
      }
      fs.writeFileSync(file, JSON.stringify(raw));
      store.__clearCacheForTest();
    }
    const consume = vi.spyOn(store, 'consumeResolutionWait');
    const mq = driver(store, {
      probeMergeability: async () => input.probe,
      ...(input.baseContained ? { baseContained: input.baseContained } : {}),
      ...(input.rebase_round_cap === undefined
        ? {}
        : { rebase_round_cap: input.rebase_round_cap }),
      dispatchConflict: input.dispatchConflictFor
        ? input.dispatchConflictFor(store)
        : async () => ({
            ok: false,
            action: 'conflict_resolution',
            reason: 'worktree_missing'
          })
    });

    await mq.kick();

    return { store, mq, consume };
  }

  /**
   * @param {'dirty'|'clean'} kind
   * @param {string} head_sha
   */
  function probeOf(kind, head_sha) {
    return {
      ok: true,
      kind,
      reason: null,
      head_sha,
      base_ref: 'main',
      head_ref: 'feature-branch',
      external: false
    };
  }

  test('charges the session when the re-probe itself could not be read', async () => {
    const { consume } = await chargeCase({
      probe: { ok: false, kind: 'blocked', reason: 'probe_error' }
    });

    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'session'
    });
  });

  test('charges nothing when the re-probe is no longer dirty', async () => {
    const { consume } = await chargeCase({
      probe: probeOf('clean', PUSHED_HEAD)
    });

    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'none'
    });
  });

  test('charges the session when the binding names no dispatch identity', async () => {
    const { consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      blank_identity: true,
      baseContained: async () => 'not_contained'
    });

    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'session'
    });
  });

  test('charges the session when the head never moved off the dispatched one', async () => {
    const { consume } = await chargeCase({
      probe: probeOf('dirty', RESOLUTION_DISPATCH_HEAD),
      baseContained: async () => 'not_contained'
    });

    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'session'
    });
  });

  test('charges the rebase budget when the pushed head never saw the base', async () => {
    const baseContained = vi.fn(async () => 'not_contained');

    const { consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      baseContained
    });

    expect(baseContained).toHaveBeenCalledWith('UI-1', {
      base_ref: 'main',
      head_ref: 'feature-branch',
      head_sha: PUSHED_HEAD
    });
    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'rebase'
    });
  });

  test('charges the session when the pushed head already contains the base', async () => {
    const { consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      baseContained: async () => 'contained'
    });

    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'session'
    });
  });

  test('charges the session when containment cannot be decided', async () => {
    const { consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      baseContained: async () => null
    });

    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'session'
    });
  });

  test('charges the session when no containment seam is wired at all', async () => {
    const { consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD)
    });

    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'session'
    });
  });

  test('charges nothing and holds when the re-probe cannot reach GitHub (UI-aui8 §3.2)', async () => {
    const { store, consume } = await chargeCase({
      probe: {
        ok: false,
        kind: 'blocked',
        reason: 'github_unreachable',
        failure_class: 'network',
        wait_point: 'gate_read',
        head_sha: null,
        external: false
      }
    });

    expect(consume).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      bead_id: 'UI-1',
      resolution_rounds: 0,
      rebase_rounds: 0,
      resolution: { attempt_id: 'res-charge', state: 'ready' },
      hold: {
        reason: 'github_unreachable',
        wait_point: 'resolution',
        failure_class: 'network'
      }
    });
  });

  test('charges nothing and holds when the containment fetch cannot reach GitHub (UI-aui8 §3.2)', async () => {
    const { store, consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      baseContained: async () => 'unreachable'
    });

    expect(consume).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      bead_id: 'UI-1',
      resolution_rounds: 0,
      rebase_rounds: 0,
      hold: { reason: 'github_unreachable', wait_point: 'resolution' }
    });
  });

  test('charges nothing and holds when the dispatch re-probe cannot reach GitHub (UI-aui8 §3.2)', async () => {
    const { store, consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      baseContained: async () => 'contained',
      dispatchConflictFor: () => async () => ({
        ok: false,
        action: 'refused',
        reason: 'github_unreachable',
        failure_class: 'rate_limit',
        wait_point: 'gate_read',
        head_sha: null
      })
    });

    expect(consume).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      bead_id: 'UI-1',
      resolution_rounds: 0,
      resolution: { attempt_id: 'res-charge', state: 'ready' },
      hold: {
        reason: 'github_unreachable',
        wait_point: 'resolution',
        failure_class: 'rate_limit',
        head_sha: PUSHED_HEAD
      }
    });
  });

  test('consumes the ready resolution only once the dispatch re-probe decided (UI-aui8 §3.2)', async () => {
    /** @type {string[]} */
    const states_at_dispatch = [];

    const { consume } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      baseContained: async () => 'contained',
      dispatchConflictFor:
        (/** @type {any} */ queue_store) =>
        async (
          /** @type {string} */ bead_id,
          /** @type {any} */ approved,
          /** @type {any} */ resolution_wait,
          /** @type {any} */ continuation,
          /** @type {(() => boolean)|undefined} */ decided
        ) => {
          states_at_dispatch.push(
            String(queue_store.snapshot(WS).merge_queue[0].resolution?.state)
          );
          decided?.();
          return {
            ok: false,
            action: 'conflict_resolution',
            reason: 'worktree_missing'
          };
        }
    });

    expect(states_at_dispatch).toEqual(['ready']);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledWith(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-charge',
      charge: 'session'
    });
  });

  test('skips the item once the rebase budget runs out', async () => {
    const { store, mq } = await chargeCase({
      probe: probeOf('dirty', PUSHED_HEAD),
      baseContained: async () => 'not_contained',
      rebase_round_cap: 1
    });

    expect(mq.state().failures['UI-1']).toBe('resolution_rebase_cap');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips['UI-1']).toMatchObject({
      reason: 'resolution_rebase_cap'
    });
  });

  test('hands the dispatcher the observed head branch and dispatch identity', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const dispatchConflict = vi.fn(async () => ({
      ok: false,
      action: /** @type {const} */ ('conflict_resolution'),
      reason: 'worktree_missing'
    }));
    const mq = driver(store, {
      probeMergeability: async () => probeOf('dirty', PUSHED_HEAD),
      dispatchConflict
    });

    await mq.kick();

    expect(dispatchConflict).toHaveBeenCalledWith(
      'UI-1',
      { head_sha: PUSHED_HEAD, base_ref: 'main', head_ref: 'feature-branch' },
      expect.objectContaining({
        queue_bead_id: 'UI-1',
        dispatch_head_sha: PUSHED_HEAD,
        base_ref: 'main',
        head_ref: 'feature-branch'
      }),
      undefined,
      expect.any(Function)
    );
  });

  test('defers a queue-origin resolver until the worker session fence clears', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    let blocked = true;
    /** @type {{ current: ((workspace: string) => void)|null }} */
    const changed = { current: null };
    const dispatchConflict = vi.fn(
      async (
        /** @type {string} */ bead_id,
        /** @type {unknown} */ _approved,
        /** @type {{ queue_bead_id: string, wait_ms: number }} */ resolution_wait
      ) => {
        if (blocked) {
          return {
            ok: false,
            action: /** @type {const} */ ('conflict_resolution'),
            reason: 'worker_sessions_busy'
          };
        }
        store.appendResolutionAttempt(WS, {
          dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
          base_ref: 'main',
          head_ref: 'feature-branch',

          expected_revision: store.snapshot(WS).revision,
          queue_bead_id: resolution_wait.queue_bead_id,
          subject_bead_id: bead_id,
          wait_ms: resolution_wait.wait_ms,
          attempt: {
            attempt_id: 'res-serial',
            bead_id,
            status: 'done',
            conflict_resolution: true,
            started_at: 0,
            finished_at: 1
          }
        });
        return {
          ok: true,
          action: /** @type {const} */ ('conflict_resolution'),
          reason: null,
          attempt_id: 'res-serial',
          head_sha: RESOLUTION_DISPATCH_HEAD,
          base_ref: 'main',
          head_ref: 'feature-branch'
        };
      }
    );
    const mq = driver(store, {
      probeMergeability: async () => ({
        ok: true,
        kind: store.snapshot(WS).attempts['res-serial'] ? 'clean' : 'dirty',
        reason: null,
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        external: false
      }),
      dispatchConflict,
      conflictDispatchBlocked: () => blocked,
      merge: async (/** @type {string} */ bead_id) => {
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      },
      subscribeQueueChanged: (
        /** @type {(workspace: string) => void} */ fn
      ) => {
        changed.current = fn;
        return () => {};
      }
    });

    mq.start();
    await vi.waitFor(() => expect(dispatchConflict).toHaveBeenCalledTimes(1));
    expect(mq.state().waiting).toEqual({
      bead_id: 'UI-1',
      reason: 'worker_sessions_busy'
    });
    changed.current?.(WS);
    await Promise.resolve();
    expect(dispatchConflict).toHaveBeenCalledTimes(1);

    blocked = false;
    changed.current?.(WS);
    await vi.waitFor(() => expect(store.snapshot(WS).merge_queue).toEqual([]));
    mq.stop();

    expect(dispatchConflict).toHaveBeenCalledTimes(2);
    expect(mq.state().failures['UI-1']).toBeUndefined();
    expect(mq.state().waiting).toBeNull();
  });

  test('survives the scheduler moving the bead back into pr_wait mid-round', async () => {
    // The real completion path for a resolution attempt is `moveToPrWait`,
    // which re-enters the lane the bead never left. Its lane dedupe must not
    // drop the queue entry — that would silently cancel the automatic re-merge
    // (codex implementation review 2026-07-28 finding 1).
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    let calls = 0;
    /** @type {(() => void)|null} */
    let finish_session = null;
    const mq = driver(
      store,
      {
        merge: async (/** @type {string} */ bead_id) => {
          calls += 1;
          if (calls === 1) {
            store.appendAttempt(WS, {
              expected_revision: store.snapshot(WS).revision,
              attempt: {
                attempt_id: 'res-1',
                bead_id,
                status: 'running',
                conflict_resolution: true,
                started_at: 0
              }
            });
            finish_session = () =>
              store.moveToPrWait(WS, {
                bead_id,
                attempt_id: 'res-1',
                patch: { status: 'done', finished_at: 2 }
              });
            return {
              ok: true,
              action: 'conflict_resolution',
              reason: null,
              attempt_id: 'res-1',
              head_sha: RESOLUTION_DISPATCH_HEAD,
              base_ref: 'main',
              head_ref: 'feature-branch'
            };
          }
          landMerge(store, bead_id);
          return { ok: true, action: 'merged', reason: null };
        }
      },
      () => {
        if (finish_session) {
          finish_session();
          finish_session = null;
        }
      }
    );

    await mq.kick();

    expect(calls).toBe(2);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a PAUSED resolution session yields without a re-dispatch', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    let calls = 0;
    /** @type {(() => void)|null} */
    let pause_session = null;
    const mq = driver(
      store,
      {
        merge: async (/** @type {string} */ bead_id) => {
          calls += 1;
          dispatchResolution(store, bead_id, `res-${calls}`);
          pause_session = () =>
            store.updateAttempt(WS, {
              attempt_id: `res-${calls}`,
              patch: { status: 'paused' }
            });
          return {
            ok: true,
            action: 'conflict_resolution',
            reason: null,
            attempt_id: `res-${calls}`,
            head_sha: RESOLUTION_DISPATCH_HEAD,
            base_ref: 'main',
            head_ref: 'feature-branch'
          };
        }
      },
      () => {
        if (pause_session) {
          pause_session();
          pause_session = null;
        }
      }
    );

    await mq.kick();

    // merge() ran ONCE: the pause keeps its durable resolver identity and only
    // gives up the queue turn.
    expect(calls).toBe(1);
    expect(mq.state().failures['UI-1']).toBeUndefined();
    expect(store.snapshot(WS).attempts['res-1'].status).toBe('paused');
    expect(store.snapshot(WS).merge_queue[0].resolution).toMatchObject({
      attempt_id: 'res-1',
      state: 'yielded'
    });
  });

  test('a boot restore at the round cap skips instead of granting a third round', async () => {
    const store = seed(['UI-1']);
    store.bumpResolutionRound(WS, 'UI-1');
    store.bumpResolutionRound(WS, 'UI-1');
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    dispatchResolution(store, 'UI-1', 'res-boot');
    const merge = vi.fn();
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(mq.state().failures['UI-1']).toBe('resolution_round_cap');
    expect(store.snapshot(WS).attempts['res-boot'].status).toBe('running');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a refused resolution dispatch is a skip', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        if (bead_id === 'UI-1') {
          return {
            ok: false,
            action: 'conflict_resolution',
            reason: 'worktree_missing'
          };
        }
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('worktree_missing');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('persists a runner mismatch instead of dequeuing or guessing', async () => {
    const store = seed(['UI-1']);
    const dispatchConflict = vi.fn(async () => ({
      ok: false,
      action: 'conflict_resolution',
      reason: 'runner_mismatch',
      continuation_mismatch: {
        continuation_required: true,
        prior: { runner: 'codex' },
        current: { runner: 'claude' },
        decision_token: {
          source_attempt_id: 'att-UI-1',
          source_attempt_digest: 'source',
          observed_queue_revision: store.snapshot(WS).revision,
          preset_id: 'p1',
          preset_revision: 1,
          effective_exec_digest: 'exec'
        }
      }
    }));
    const mq = driver(store, {
      probeMergeability: async () => ({
        ok: true,
        kind: 'dirty',
        reason: null,
        head_sha: 'a'.repeat(40),
        base_ref: 'main',
        external: false
      }),
      dispatchConflict
    });

    await mq.kick();

    expect(dispatchConflict).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      bead_id: 'UI-1',
      continuation_action: {
        subject_bead_id: 'UI-1',
        continuation: null,
        mismatch: { continuation_required: true }
      }
    });
  });

  test('a boot resume waits for a running session instead of re-calling merge', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const end = dispatchResolution(store, 'UI-1', 'res-boot');
    let calls = 0;
    const mq = driver(
      store,
      {
        merge: async (/** @type {string} */ bead_id) => {
          calls += 1;
          landMerge(store, bead_id);
          return { ok: true, action: 'merged', reason: null };
        },
        // Adopting a session the queue did not dispatch reads its identity
        // from the current observation (UI-p49g §3.1).
        probeMergeability: async () => ({
          ok: true,
          kind: 'clean',
          reason: null,
          head_sha: RESOLUTION_DISPATCH_HEAD,
          base_ref: 'main',
          head_ref: 'feature-branch',
          external: false
        })
      },
      () => end()
    );

    await mq.kick();

    // merge() ran ONCE, after the wait — calling it during the running attempt
    // would only have been refused with `bead_running`.
    expect(calls).toBe(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    // The restored round is counted like any other.
    expect(store.snapshot(WS).attempts['res-boot'].status).toBe('done');
  });

  test('re-enters a late settlement after the active merge and re-probes it', async () => {
    const store = seed(['UI-1', 'UI-2', 'UI-3']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    /** @type {string[]} */
    const effects = [];
    /** @type {string[]} */
    const probes = [];
    /** @type {{ current: ((workspace: string) => void)|null }} */
    const changed = { current: null };
    const dispatchConflict = vi.fn(
      async (
        /** @type {string} */ bead_id,
        /** @type {unknown} */ _approved,
        /** @type {{ queue_bead_id: string, wait_ms: number }} */ resolution_wait
      ) => {
        effects.push(`dispatch:${bead_id}`);
        store.appendResolutionAttempt(WS, {
          dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
          base_ref: 'main',
          head_ref: 'feature-branch',

          expected_revision: store.snapshot(WS).revision,
          queue_bead_id: resolution_wait.queue_bead_id,
          subject_bead_id: bead_id,
          wait_ms: resolution_wait.wait_ms,
          attempt: {
            attempt_id: 'res-late',
            bead_id,
            status: 'running',
            conflict_resolution: true,
            started_at: 0
          }
        });
        return {
          ok: true,
          action: /** @type {const} */ ('conflict_resolution'),
          reason: null,
          attempt_id: 'res-late',
          head_sha: RESOLUTION_DISPATCH_HEAD,
          base_ref: 'main',
          head_ref: 'feature-branch'
        };
      }
    );
    const mq = driver(store, {
      probeMergeability: async (/** @type {string} */ bead_id) => {
        probes.push(bead_id);
        const resolution = store.snapshot(WS).attempts['res-late'];
        return {
          ok: true,
          kind:
            bead_id === 'UI-1' && resolution?.status !== 'done'
              ? /** @type {const} */ ('dirty')
              : /** @type {const} */ ('clean'),
          reason: null,
          head_sha: 'a'.repeat(40),
          base_ref: 'main',
          external: false
        };
      },
      dispatchConflict,
      merge: async (/** @type {string} */ bead_id) => {
        effects.push(`merge:${bead_id}`);
        if (bead_id === 'UI-2') {
          store.updateAttempt(WS, {
            attempt_id: 'res-late',
            patch: { status: 'done', finished_at: 101 }
          });
          changed.current?.(WS);
        }
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      },
      subscribeQueueChanged: (
        /** @type {(workspace: string) => void} */ fn
      ) => {
        changed.current = fn;
        return () => {};
      }
    });

    mq.start();
    await vi.waitFor(() => expect(store.snapshot(WS).merge_queue).toEqual([]));
    mq.stop();

    expect(effects).toEqual([
      'dispatch:UI-1',
      'merge:UI-2',
      'merge:UI-1',
      'merge:UI-3'
    ]);
    // Resolver attempts carry no authoritative result SHA, so the observed
    // head is never promoted into a voucher (UI-vkk8 §4).
    expect(probes.filter((bead_id) => bead_id === 'UI-1')).toHaveLength(2);
    expect(dispatchConflict).toHaveBeenCalledTimes(1);
  });

  test.each(['fresh', 'resume'])(
    'yields an environment retry through its %s replacement and restart',
    async (mode) => {
      const store = seed(['UI-1', 'UI-2']);
      store.toggleAutoMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        on: true
      });
      dispatchResolution(store, 'UI-1', 'res');
      store.bindResolutionWait(WS, {
        dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
        base_ref: 'main',
        head_ref: 'UI-1',
        bead_id: 'UI-1',
        subject_bead_id: 'UI-1',
        attempt_id: 'res',
        wait_ms: 999
      });
      const retry = {
        origin_attempt_id: 'res',
        cause: 'session_failed:no_result',
        attempts: 1,
        max: 3,
        next_at: 500
      };
      store.updateAttempt(WS, {
        attempt_id: 'res',
        patch: {
          status: 'retry_wait',
          cause: retry.cause,
          retry,
          finished_at: 5
        }
      });
      store.restoreRetryLineage(WS, { attempt_id: 'res', at: 500 });
      const live = createQueueStore();
      const merge = vi.fn(async (/** @type {string} */ id) => {
        landMerge(live, id);
        return { ok: true, action: 'merged', reason: null };
      });
      const timer = vi.fn();
      const mq = driver(live, { merge }, timer);

      await mq.kick();
      expect(live.snapshot(WS).merge_queue).toMatchObject([
        { bead_id: 'UI-1', resolution: { state: 'yielded' } }
      ]);
      expect(timer).not.toHaveBeenCalled();
      live.appendAttempt(WS, {
        expected_revision: live.snapshot(WS).revision,
        attempt: {
          attempt_id: 'child',
          bead_id: 'UI-1',
          conflict_resolution: true,
          status: 'running',
          resumed_from: mode === 'resume' ? 'res' : null,
          retry: { ...retry, next_at: null }
        }
      });
      await mq.kick();
      live.updateAttempt(WS, {
        attempt_id: 'res',
        patch: { status: 'superseded' }
      });
      live.updateAttempt(WS, {
        attempt_id: 'child',
        patch: { status: 'done', finished_at: 601 }
      });
      await mq.kick();

      expect(merge.mock.calls.map(([id]) => id)).toEqual(['UI-2', 'UI-1']);
      expect(live.snapshot(WS).attempts.child.retry?.attempts).toBe(1);
      expect(mq.state().failures).toEqual({});
    }
  );

  test('uses the persisted absolute deadline after restart', async () => {
    const store = seed(['UI-1']);
    dispatchResolution(store, 'UI-1', 'res-restart');
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-restart',
      wait_ms: 100
    });
    const reloaded = createQueueStore();
    let time = 90;
    let timers = 0;
    const merge = vi.fn();
    const mq = createMergeQueue({
      workspace: WS,
      store: reloaded,
      merge,
      observePr: async () => ({ state: 'OPEN', error: null }),
      headSha: () => 'a'.repeat(40),
      now: () => time,
      setTimer: (fn, ms) => {
        timers += 1;
        time += ms;
        void Promise.resolve().then(fn);
        return 1;
      },
      setResolutionPollTimer: () => 1,
      clearTimer: () => {},
      resolution_wait_ms: 999
    });

    await mq.kick();

    expect(timers).toBe(1);
    expect(reloaded.snapshot(WS).merge_queue[0].resolution).toMatchObject({
      deadline_at: 100,
      state: 'yielded'
    });
    expect(merge).not.toHaveBeenCalled();
  });

  test('coalesces duplicate terminal events without re-settling or merging', async () => {
    const store = seed(['UI-1']);
    const finish = dispatchResolution(store, 'UI-1', 'res-1');
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    store.yieldResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      yielded_at: 100
    });
    finish();
    const settle = vi.spyOn(store, 'settleResolutionWait');
    const merge = vi.fn();
    /** @type {{ current: ((workspace: string) => void)|null }} */
    const changed = { current: null };
    const mq = driver(store, {
      merge,
      subscribeQueueChanged: (
        /** @type {(workspace: string) => void} */ fn
      ) => {
        changed.current = fn;
        return () => {};
      }
    });
    mq.start();
    await vi.waitFor(() =>
      expect(store.snapshot(WS).merge_queue[0].resolution?.state).toBe('ready')
    );

    changed.current?.(WS);
    changed.current?.(WS);
    await Promise.resolve();
    mq.stop();

    expect(settle).toHaveBeenCalledTimes(1);
    expect(merge).not.toHaveBeenCalled();
  });

  test('reconciles a yielded terminal leaf when its event was missed', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const poll = {
      /** @type {(() => void)|null} */
      current: null
    };
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        if (!store.snapshot(WS).attempts['res-1']) {
          dispatchResolution(store, bead_id, 'res-1');
          return {
            ok: true,
            action: 'conflict_resolution',
            reason: null,
            attempt_id: 'res-1',
            head_sha: RESOLUTION_DISPATCH_HEAD,
            base_ref: 'main',
            head_ref: 'feature-branch'
          };
        }
        return merge(bead_id);
      },
      setResolutionPollTimer: (/** @type {() => void} */ fn) => {
        poll.current = fn;
        return 1;
      }
    });
    mq.start();
    await vi.waitFor(() =>
      expect(store.snapshot(WS).merge_queue[0].resolution?.state).toBe(
        'yielded'
      )
    );
    store.updateAttempt(WS, {
      attempt_id: 'res-1',
      patch: { status: 'done', finished_at: 101 }
    });

    poll.current?.();
    await vi.waitFor(() => expect(store.snapshot(WS).merge_queue).toEqual([]));
    mq.stop();

    expect(merge).toHaveBeenCalledTimes(1);
  });

  test('does not resurrect a canceled yielded item on a late event', async () => {
    const store = seed(['UI-1']);
    const finish = dispatchResolution(store, 'UI-1', 'res-1');
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    store.yieldResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      yielded_at: 100
    });
    const merge = vi.fn();
    /** @type {{ current: ((workspace: string) => void)|null }} */
    const changed = { current: null };
    const mq = driver(store, {
      merge,
      subscribeQueueChanged: (
        /** @type {(workspace: string) => void} */ fn
      ) => {
        changed.current = fn;
        return () => {};
      }
    });
    mq.start();
    store.dequeueMerge(WS, 'UI-1');
    finish();

    changed.current?.(WS);
    await Promise.resolve();
    mq.stop();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(merge).not.toHaveBeenCalled();
  });

  test('halts with the queue intact when attempt binding cannot persist', async () => {
    const store = seed(['UI-1']);
    const bind = vi
      .spyOn(store, 'bindResolutionWait')
      .mockImplementation(() => {
        throw new Error('disk full');
      });
    const merge = vi.fn(async () => {
      dispatchResolution(store, 'UI-1', 'res-1');
      return {
        ok: true,
        action: 'conflict_resolution',
        reason: null,
        attempt_id: 'res-1',
        head_sha: RESOLUTION_DISPATCH_HEAD,
        base_ref: 'main',
        head_ref: 'feature-branch'
      };
    });
    const mq = driver(store, { merge });

    await mq.kick();

    expect(bind).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue[0].resolution).toBe(null);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('fails an identityless successful dispatch without calling it again', async () => {
    const store = seed(['UI-1']);
    const merge = vi.fn(async () => ({
      ok: true,
      action: 'conflict_resolution',
      reason: null,
      attempt_id: null,
      head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch'
    }));
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(1);
    expect(mq.state().failures['UI-1']).toBe('resolution_attempt_missing');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('fails a malformed durable wait without calling merge', async () => {
    seed(['UI-1']);
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.merge_queue[0].resolution = {
      state: 'waiting',
      attempt_id: ''
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    const reloaded = createQueueStore();
    const merge = vi.fn();
    const mq = driver(reloaded, { merge });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(mq.state().failures['UI-1']).toBe('resolution_wait_invalid');
    expect(reloaded.snapshot(WS).merge_queue).toEqual([]);
  });

  test('rejects a non-conflict terminal leaf as unrelated evidence', async () => {
    const store = seed(['UI-1']);
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'other-1',
        bead_id: 'UI-1',
        status: 'done',
        conflict_resolution: false,
        started_at: 0,
        finished_at: 1
      }
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.merge_queue[0].resolution = {
      attempt_id: 'other-1',
      subject_bead_id: 'UI-1',
      deadline_at: 100,
      state: 'yielded',
      yielded_at: 100,
      settled_at: null
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    const reloaded = createQueueStore();
    const merge = vi.fn();
    const mq = driver(reloaded, { merge });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(mq.state().failures['UI-1']).toBe('resolution_attempt_not_conflict');
    expect(reloaded.snapshot(WS).merge_queue).toEqual([]);
  });

  test('pauses ready effects while auto merge is off and resumes when enabled', async () => {
    const store = seed(['UI-1']);
    const finish = dispatchResolution(store, 'UI-1', 'res-1');
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    store.yieldResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      yielded_at: 100
    });
    finish();
    store.settleResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      settled_at: 101,
      active_bead_id: null
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: false,
      clear_waiting: true
    });
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].resolution?.state).toBe('ready');

    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('worker/merge-queue — merge_unconfirmed', () => {
  test('keeps a confirmation wait until the delayed GitHub read resolves', async () => {
    const store = seed(['UI-1']);
    const activity = createActivityStore();
    let started = () => {};
    const reading = new Promise((resolve) => {
      started = () => resolve(null);
    });
    let confirmed = () => {};
    const github = new Promise((resolve) => {
      confirmed = () => resolve({ state: 'MERGED', error: null });
    });
    let merged = false;
    const mq = driver(store, {
      activity,
      merge: async () => {
        if (!merged) {
          merged = true;
          return {
            ok: true,
            action: 'merge_unconfirmed',
            reason: 'merge_pending'
          };
        }
        landMerge(store, 'UI-1');
        return { ok: true, action: 'already_merged', reason: null };
      },
      observePr: async () => {
        started();
        return github;
      }
    });

    const pass = mq.kick();
    await reading;
    const during = activity.get(WS, 'UI-1')?.stage;
    confirmed();
    await pass;

    expect([during, activity.get(WS, 'UI-1')]).toEqual([
      'merge_confirmation',
      null
    ]);
  });

  test('holds the head and re-merges once the PR is observed MERGED', async () => {
    const store = seed(['UI-1', 'UI-2']);
    /** @type {string[]} */
    const merges = [];
    let observations = 0;
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        merges.push(bead_id);
        if (bead_id === 'UI-1' && merges.length === 1) {
          return {
            ok: true,
            action: 'merge_unconfirmed',
            reason: 'merge_pending'
          };
        }
        landMerge(store, bead_id);
        return {
          ok: true,
          action: bead_id === 'UI-1' ? 'already_merged' : 'merged',
          reason: null
        };
      },
      observePr: async () => {
        observations += 1;
        return { state: observations >= 2 ? 'MERGED' : 'OPEN', error: null };
      }
    });

    await mq.kick();

    expect(merges).toEqual(['UI-1', 'UI-1', 'UI-2']);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a MERGED/unconfirmed flip-flop is bounded by the item clock, not a fresh one', async () => {
    const store = seed(['UI-1']);
    let merges = 0;
    const mq = driver(store, {
      // The PR reads MERGED to the watch but never to the merge's own re-gate,
      // so the item keeps bouncing back into the unconfirmed state.
      merge: async () => {
        merges += 1;
        return {
          ok: true,
          action: 'merge_unconfirmed',
          reason: 'merge_pending'
        };
      },
      observePr: async () => ({ state: 'MERGED', error: null })
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('merge_unconfirmed_timeout');
    expect(merges).toBeGreaterThan(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a CLOSED PR ends the watch as a skip', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => ({
        ok: true,
        action: 'merge_unconfirmed',
        reason: 'merge_pending'
      }),
      observePr: async () => ({ state: 'CLOSED', error: null })
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('pr_closed_unmerged');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('an unreadable observation never becomes a verdict — it waits out', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => ({
        ok: true,
        action: 'merge_unconfirmed',
        reason: 'merge_pending'
      }),
      observePr: async () => ({ state: null, error: 'gh_failed' })
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('merge_unconfirmed_timeout');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a bead that leaves pr_wait mid-watch is done, not failed', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => ({
        ok: true,
        action: 'merge_unconfirmed',
        reason: 'merge_pending'
      }),
      observePr: async () => {
        // The poller observed the same MERGED and ran the cleanup.
        landMerge(store, 'UI-1');
        return { state: 'OPEN', error: null };
      }
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBeUndefined();
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('worker/merge-queue — lifecycle', () => {
  test('state() reports the active item while it merges', async () => {
    const store = seed(['UI-1']);
    /** @type {string|null} */
    let active_during = null;
    /** @type {any} */
    let mq;
    mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        active_during = mq.state().active;
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(active_during).toBe('UI-1');
    expect(mq.state().active).toBe(null);
  });

  test('a dequeue that does not persist halts the drain instead of re-merging', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = vi.fn(async () => ({
      ok: false,
      action: 'refused',
      reason: 'verify_cmd_failed'
    }));
    const mq = driver(
      {
        ...store,
        // Simulates an unwritable state dir: the skip record + dequeue is ONE
        // mutation now (UI-yk55 §3.2), so a failed write leaves the item at the
        // head with no exclusion — which must halt, not re-merge.
        recordMergeSkip: () => ({ ok: false, conflict: false, queue: null })
      },
      { merge }
    );

    await mq.kick();

    // ONE attempt, not a hot loop against the same head.
    expect(merge).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
  });

  test('the resumed queue re-derives external rows before its first item', async () => {
    const store = seed(['UI-1']);
    /** @type {string[]} */
    const order = [];
    const mq = driver(store, {
      prepare: async () => {
        order.push('prepare');
      },
      merge: async (/** @type {string} */ bead_id) => {
        order.push('merge');
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(order).toEqual(['prepare', 'merge']);
  });

  test('an empty queue drains without calling merge', async () => {
    const store = createQueueStore();
    const merge = vi.fn();
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
  });

  test('stop() halts the loop and leaves the rest of the queue durable', async () => {
    const store = seed(['UI-1', 'UI-2']);
    /** @type {any} */
    let mq;
    mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        landMerge(store, bead_id);
        mq.stop();
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-2']);
  });
});

describe('worker/merge-queue — 자동 머지 제외 기록 (UI-yk55 §3)', () => {
  const HEAD = 'a'.repeat(40);

  test('records the head SHA with every failure disposition', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => ({
        ok: false,
        action: 'refused',
        reason: 'verify_cmd_failed'
      })
    });

    await mq.kick();

    expect(store.snapshot(WS).auto_merge_skips['UI-1']).toMatchObject({
      head_sha: HEAD,
      reason: 'verify_cmd_failed'
    });
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('records one for a merge that landed but whose cleanup stopped', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async () => ({
        ok: false,
        action: 'merged',
        reason: 'deploy_failed',
        cleanup_step: 'deploy'
      })
    });

    await mq.kick();

    // A cleanup-failed row stays eligible, so without the record the enroller
    // would re-queue the same broken cleanup forever.
    expect(store.snapshot(WS).auto_merge_skips['UI-1'].head_sha).toBe(HEAD);
  });

  test('records nothing for a clean merge — the row left the lane', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('holds the item instead of dequeuing when the head SHA is unreadable', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = vi.fn(async () => ({
      ok: false,
      action: 'refused',
      reason: 'verify_cmd_failed'
    }));

    const mq = driver(store, { merge, headSha: () => null });
    await mq.kick();

    // Dequeuing with no exclusion is the ONE path back into the §3.1 loop, so
    // the drain ends and the durable queue waits for an observation.
    expect(merge).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('an arriving observation resumes a drain halted on an unreadable head', async () => {
    const store = seed(['UI-1']);
    /** @type {Array<(ws: string) => void>} */
    const listeners = [];
    /** @type {string|null} */
    let head = null;
    const merge = vi.fn(async () => ({
      ok: false,
      action: 'refused',
      reason: 'verify_cmd_failed'
    }));
    const mq = driver(store, {
      merge,
      headSha: () => head,
      subscribeQueueChanged: (/** @type {any} */ fn) => {
        listeners.push(fn);
        return () => {};
      }
    });
    mq.start();
    await new Promise((r) => setTimeout(r, 0));

    expect(store.snapshot(WS).merge_queue.length).toBe(1);

    // The observation arrives. `queue-changed` only WAKES a sleeping wait, so
    // without an explicit resume the item would stay halted with a readable
    // head forever.
    head = 'a'.repeat(40);
    for (const fn of listeners) {
      fn(WS);
    }
    await new Promise((r) => setTimeout(r, 0));

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips['UI-1'].head_sha).toBe(
      'a'.repeat(40)
    );
    mq.stop();
  });

  test('a boot resume drops an excluded head without merging it', async () => {
    const store = seed(['UI-1', 'UI-2']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: HEAD,
      reason: 'resolution_round_cap'
    });
    // The crash window §3.2 names: the record landed on disk with the item
    // still in the queue. Written straight to `queue.json` because no API can
    // produce that pair — which is the point of making the two halves atomic.
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.merge_queue.unshift({ bead_id: 'UI-1', resolution_rounds: 0 });
    fs.writeFileSync(file, JSON.stringify(raw));
    store.__clearCacheForTest();
    /** @type {string[]} */
    const merged = [];
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        merged.push(bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    // `drain()` takes the durable head straight into processItem, so the filter
    // has to live there too — the enroller alone would be bypassed by a restart.
    expect(merged).not.toContain('UI-1');
    expect(mq.state().failures['UI-1']).toBe('resolution_round_cap');
  });

  test('a moved head lets an excluded item merge on its turn', async () => {
    const store = seed(['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'b'.repeat(40),
      reason: 'refused'
    });
    store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', head_sha: HEAD }],
      present_ids: ['UI-1']
    });
    /** @type {string[]} */
    const merged = [];
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        merged.push(bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
    });

    await mq.kick();

    expect(merged).toEqual(['UI-1']);
  });

  test('the round cap plus the exclusion bounds the resolution loop', async () => {
    const store = seed(['UI-1']);
    store.bumpResolutionRound(WS, 'UI-1');
    store.bumpResolutionRound(WS, 'UI-1');
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const dispatchConflict = vi.fn();
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: true,
        kind: 'dirty',
        reason: null,
        head_sha: HEAD,
        base_ref: 'main',
        external: false
      }),
      dispatchConflict
    });

    await mq.kick();
    // The enroller judges the same conflicting row eligible again straight
    // away; the exclusion is what makes the second pass a no-op.
    const again = store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', head_sha: HEAD }],
      present_ids: ['UI-1']
    });
    await mq.kick();

    expect(again.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips['UI-1'].reason).toBe(
      'resolution_round_cap'
    );
    expect(dispatchConflict).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });
});

describe('worker/merge-queue — manual continuation authority (UI-58w8)', () => {
  const MANUAL_HEAD = 'a'.repeat(40);
  const MOVED_HEAD = 'b'.repeat(40);

  /**
   * @param {string[]} bead_ids
   */
  function seedManual(bead_ids) {
    const store = createQueueStore();
    for (const bead_id of bead_ids) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: `att-${bead_id}`,
          bead_id,
          repo: WS,
          target_base: 'main',
          base_oid: 'b'.repeat(40),
          runner: 'claude'
        }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done', finished_at: 1 }
      });
    }
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: bead_ids.map((bead_id) => ({
        bead_id,
        head_sha: MANUAL_HEAD,
        target_base: 'main'
      }))
    });
    return store;
  }

  /**
   * @param {any} queue_store
   * @param {string} bead_id
   * @param {string} attempt_id
   */
  function dispatchResolution(queue_store, bead_id, attempt_id) {
    queue_store.appendAttempt(WS, {
      expected_revision: queue_store.snapshot(WS).revision,
      attempt: {
        attempt_id,
        bead_id,
        status: 'running',
        conflict_resolution: true,
        started_at: 0
      }
    });
    return () =>
      queue_store.updateAttempt(WS, {
        attempt_id,
        patch: { status: 'done', finished_at: 2 }
      });
  }

  test('resumes a terminal completion through its gate to conflict dispatch', async () => {
    const store = seed(['UI-root']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: MANUAL_HEAD,
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'review_receipt_stale',
        stage: 'merge_gate',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 10
      }
    });
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-root',
          head_sha: MANUAL_HEAD,
          target_base: 'main'
        }
      ]
    });
    const observe = vi.fn(async () => ({
      state: /** @type {const} */ ('conflict')
    }));
    const completion = createCompletionIntentCoordinator({
      workspace: WS,
      store,
      observe,
      onAction: async (root_bead_id, action, intent) => {
        expect(action).toEqual({ kind: 'merge_subject' });
        store.setCompletionSubject(WS, {
          root_bead_id,
          phase: 'merging',
          subject: intent.subject
        });
      }
    });
    const dispatchConflict = vi.fn(async () => ({
      ok: false,
      action: /** @type {const} */ ('conflict_resolution'),
      reason: 'worktree_missing'
    }));
    const mq = driver(store, {
      probeMergeability: async () => ({
        ok: true,
        kind: /** @type {const} */ ('dirty'),
        reason: null,
        head_sha: MANUAL_HEAD,
        base_ref: 'main',
        external: false
      }),
      dispatchConflict,
      onCompletionResult: vi.fn()
    });

    await completion.reconcile();
    await mq.kick();

    expect(observe).toHaveBeenCalledWith(
      'UI-root',
      expect.objectContaining({
        phase: 'gating',
        resumed_terminal: expect.objectContaining({
          reason: 'review_receipt_stale'
        })
      }),
      expect.any(Object)
    );
    expect(dispatchConflict).toHaveBeenCalledTimes(1);
  });

  test('merges a ready manual item while auto_merge is off', async () => {
    const store = seedManual(['UI-1']);
    const finish = dispatchResolution(store, 'UI-1', 'res-1');
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    finish();
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, { merge });

    await mq.kick();

    expect(store.snapshot(WS).auto_merge).toBe(false);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('passes manual authority provenance to conflict dispatch', async () => {
    const store = seedManual(['UI-1']);
    const dispatchConflict = vi.fn(
      async (
        /** @type {string} */ _bead_id,
        /** @type {unknown} */ _approved,
        /** @type {unknown} */ _resolution_wait
      ) => {
        void _bead_id;
        void _approved;
        void _resolution_wait;
        return {
          ok: false,
          action: /** @type {const} */ ('conflict_resolution'),
          reason: 'worktree_missing'
        };
      }
    );
    const mq = driver(store, {
      probeMergeability: async () => ({
        ok: true,
        kind: /** @type {const} */ ('dirty'),
        reason: null,
        head_sha: MANUAL_HEAD,
        base_ref: 'main',
        external: false
      }),
      dispatchConflict
    });

    await mq.kick();

    expect(dispatchConflict.mock.calls[0][2]).toMatchObject({
      queue_bead_id: 'UI-1',
      manual_authority: true
    });
  });

  test('treats missing authority provenance as automatic', async () => {
    const store = seed(['UI-1']);
    const dispatchConflict = vi.fn(
      async (
        /** @type {string} */ _bead_id,
        /** @type {unknown} */ _approved,
        /** @type {unknown} */ _resolution_wait
      ) => {
        void _bead_id;
        void _approved;
        void _resolution_wait;
        return {
          ok: false,
          action: /** @type {const} */ ('conflict_resolution'),
          reason: 'worktree_missing'
        };
      }
    );
    const mq = driver(store, {
      probeMergeability: async () => ({
        ok: true,
        kind: /** @type {const} */ ('dirty'),
        reason: null,
        head_sha: MANUAL_HEAD,
        base_ref: 'main',
        external: false
      }),
      dispatchConflict
    });

    await mq.kick();

    expect(dispatchConflict.mock.calls[0][2]).toMatchObject({
      queue_bead_id: 'UI-1',
      manual_authority: false
    });
  });

  test('holds a review-stale item and merges when the next kick is eligible', async () => {
    const store = seedManual(['UI-1']);
    let current = false;
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      probeMergeability: async () =>
        current
          ? {
              ok: true,
              kind: 'clean',
              reason: null,
              head_sha: MOVED_HEAD,
              base_ref: 'main',
              external: false
            }
          : {
              ok: false,
              kind: 'blocked',
              reason: 'review_receipt_stale',
              head_sha: MOVED_HEAD,
              base_ref: 'main',
              external: false
            }
    });

    await mq.kick();

    // Held, not ended (UI-d7fy §3.3): the slot, the authority, and the reason
    // all survive, and nothing merged.
    const held = store.snapshot(WS).merge_queue[0];
    expect(merge).not.toHaveBeenCalled();
    expect(held.authority?.source).toBe('manual');
    expect(held.hold).toMatchObject({
      reason: 'review_receipt_stale',
      head_sha: MOVED_HEAD
    });

    // The receipt arrives; the very next kick re-runs the gate on the held
    // item, clears the hold, and merges.
    current = true;
    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('an observation pass re-judges a held item the queue never mutated', async () => {
    const store = seedManual(['UI-1']);
    /** @type {Array<(ws: string) => void>} */
    const listeners = [];
    let current = false;
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      subscribeQueueChanged: (/** @type {any} */ fn) => {
        listeners.push(fn);
        return () => {};
      },
      probeMergeability: async () =>
        current
          ? {
              ok: true,
              kind: 'clean',
              reason: null,
              head_sha: MOVED_HEAD,
              base_ref: 'main',
              external: false
            }
          : {
              ok: false,
              kind: 'blocked',
              reason: 'review_receipt_stale',
              head_sha: MOVED_HEAD,
              base_ref: 'main',
              external: false
            }
    });
    mq.start();
    await new Promise((r) => setTimeout(r, 0));

    expect(store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_stale'
    );

    // The receipt becomes valid EXTERNALLY — a session writes it to the Bead,
    // and nothing in the queue file changes. The PR observation pass fires
    // `queue-changed`, and that has to be enough (UI-d7fy §3.3): `wake()` alone
    // only nudges a drain already in progress, so without the hold's own drain
    // the row would stay held forever.
    current = true;
    for (const fn of listeners) {
      fn(WS);
    }
    await new Promise((r) => setTimeout(r, 0));

    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    mq.stop();
  });

  test('holds an undetermined review verdict like a stale one', async () => {
    const store = seedManual(['UI-1']);
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'review_receipt_undetermined',
        head_sha: MOVED_HEAD,
        base_ref: 'main',
        external: false
      })
    });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_undetermined'
    );
  });

  test('does not hold on an absent spec_id refusal', async () => {
    const store = seedManual(['UI-1']);
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'spec_id_missing',
        head_sha: MOVED_HEAD,
        base_ref: 'main',
        external: false
      })
    });

    await mq.kick();

    // Only the review verdicts hold (UI-d7fy §3.3). `spec_id_missing` is not
    // resolved by a review, so it keeps the pre-existing terminal disposition.
    expect(merge).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('updates a BEHIND manual item once and merges the moved head', async () => {
    const store = seedManual(['UI-1']);
    let updated = false;
    const updateBase = vi.fn(async () => {
      updated = true;
      return { ok: true, reason: null, result_head_sha: MOVED_HEAD };
    });
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      updateBase,
      probeMergeability: async () =>
        updated
          ? {
              ok: true,
              kind: 'clean',
              reason: null,
              head_sha: MOVED_HEAD,
              base_ref: 'main',
              head_ref: 'UI-1',
              external: false
            }
          : {
              ok: false,
              kind: 'blocked',
              reason: 'base_behind',
              head_sha: MANUAL_HEAD,
              base_ref: 'main',
              head_ref: 'UI-1',
              external: false
            }
    });

    await mq.kick();

    // The one-shot alignment is unchanged (UI-d7fy §3.3): ancestry keeps the
    // prior receipt current across the moved head, so nothing else is asked of
    // the item before it merges.
    expect(updateBase).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledTimes(1);
  });

  test('sends a ready resolution straight back to re-observation', async () => {
    const store = seedManual(['UI-1']);
    const finish = dispatchResolution(store, 'UI-1', 'res-1');
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    finish();
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: true,
        kind: 'clean',
        reason: null,
        head_sha: MOVED_HEAD,
        base_ref: 'main',
        head_ref: 'UI-1',
        external: false
      })
    });

    await mq.kick();

    // A queue-owned resolution asks for no receipt of its own (UI-d7fy §2):
    // the original `impl_review` is an ancestor of the resolved head, so the
    // gate the re-observation runs is the whole judgment.
    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('merges the head a second resolver round produced', async () => {
    const store = seedManual(['UI-1']);
    const finishFirst = dispatchResolution(store, 'UI-1', 'res-1');
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    finishFirst();
    let probes = 0;
    const dispatchConflict = vi.fn(async () => {
      const finishSecond = dispatchResolution(store, 'UI-1', 'res-2');
      finishSecond();
      return {
        ok: true,
        action: /** @type {const} */ ('conflict_resolution'),
        reason: null,
        attempt_id: 'res-2',
        head_sha: RESOLUTION_DISPATCH_HEAD,
        base_ref: 'main',
        head_ref: 'feature-branch'
      };
    });
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      dispatchConflict,
      probeMergeability: async () => {
        probes += 1;
        return {
          ok: true,
          kind: probes === 1 ? 'dirty' : 'clean',
          reason: null,
          head_sha: probes === 1 ? MOVED_HEAD : 'c'.repeat(40),
          base_ref: 'main',
          head_ref: 'UI-1',
          external: false
        };
      }
    });

    await mq.kick();

    expect(dispatchConflict).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledTimes(1);
  });

  test('leaves a completion root to its own saga even under a manual authority', async () => {
    const store = seedManual(['UI-root']);
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: MANUAL_HEAD,
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: MANUAL_HEAD,
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    const merge = vi.fn(async () => ({
      ok: true,
      action: 'merged',
      reason: null
    }));
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: true,
        kind: 'clean',
        reason: null,
        head_sha: MANUAL_HEAD,
        base_ref: 'main',
        external: false
      }),
      onCompletionResult: async () => {}
    });

    await mq.kick();

    // The completion saga owns its own gating; the queue does not layer a
    // second judgment on top of it.
    expect(merge).toHaveBeenCalledTimes(1);
  });

  test('does not update the base of a legacy authority-less BEHIND row', async () => {
    const store = seed(['UI-1']);
    const updateBase = vi.fn(async () => ({ ok: true, reason: null }));
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      updateBase,
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'base_behind',
        head_sha: MANUAL_HEAD,
        base_ref: 'main',
        external: false
      })
    });

    await mq.kick();

    expect(updateBase).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('skips a held item and keeps draining the ones behind it', async () => {
    const store = seedManual(['UI-1', 'UI-2']);
    /** @type {string[]} */
    const merged = [];
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      merged.push(bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      probeMergeability: async (/** @type {string} */ bead_id) =>
        bead_id === 'UI-1'
          ? {
              ok: false,
              kind: 'blocked',
              reason: 'review_receipt_missing',
              head_sha: MOVED_HEAD,
              base_ref: 'main',
              external: false
            }
          : {
              ok: true,
              kind: 'clean',
              reason: null,
              head_sha: MOVED_HEAD,
              base_ref: 'main',
              external: false
            }
    });

    await mq.kick();

    // A hold is not `halted_on_head` (UI-d7fy §3.3): the held item is skipped
    // for the rest of the pass and everything behind it still merges.
    expect(merged).toEqual(['UI-2']);
    expect(store.snapshot(WS).merge_queue.map((e) => e.bead_id)).toEqual([
      'UI-1'
    ]);
    expect(store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_missing'
    );
  });

  test('holds a legacy authority-less entry on the same review verdict', async () => {
    const store = seed(['UI-1']);
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'review_receipt_stale',
        head_sha: MOVED_HEAD,
        base_ref: 'main',
        external: false
      })
    });

    await mq.kick();

    // The hold is a property of the GATE VERDICT, not of the authority
    // (UI-d7fy §3.3): a legacy row is held with the same reason and the same
    // [취소] exit rather than dropped without one.
    expect(merge).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_stale'
    );
  });
});

describe('worker/merge-queue — halt only where an observation can arrive (UI-wwby §3)', () => {
  const HEAD = 'a'.repeat(40);

  /**
   * The exact corruption the incident produced: a bead in `done` that is ALSO
   * the merge queue's head. No API can write that pair — `moveToDone` clears
   * the queue — so it goes straight to `queue.json`, the same way the boot
   * resume test stages its crash window.
   *
   * @param {any} queue_store
   * @param {string} bead_id
   */
  function contaminate(queue_store, bead_id) {
    queue_store.moveToDone(WS, { bead_id, attempt_id: `att-${bead_id}` });
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.merge_queue.unshift({ bead_id, resolution_rounds: 0 });
    fs.writeFileSync(file, JSON.stringify(raw));
    queue_store.__clearCacheForTest();
  }

  test('dequeues an unobserved not_in_pr_wait slot and drives the next item', async () => {
    const store = seed(['UI-1', 'UI-2']);
    contaminate(store, 'UI-1');
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1', 'UI-2']);

    /** @type {string[]} */
    const attempted = [];
    const prepare = vi.fn(async () => {});
    const mq = driver(store, {
      // What `prActions.merge()` really answers for a bead in no lane the
      // driver can vouch for.
      merge: async (/** @type {string} */ bead_id) => {
        attempted.push(bead_id);
        if (bead_id === 'UI-1') {
          return { ok: false, action: 'refused', reason: 'not_in_pr_wait' };
        }
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      },
      // The restart that emptied the observation cache — the trigger that made
      // this permanent rather than transient.
      headSha: () => null,
      prepare
    });

    await mq.kick();

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(attempted).toEqual(['UI-1', 'UI-1', 'UI-2']);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('refreshes the external registry once and succeeds on retry', async () => {
    const store = createQueueStore();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-ext', external: true }]
    });
    let registered = false;
    const prepare = vi.fn(async () => {
      if (prepare.mock.calls.length === 2) {
        registered = true;
      }
    });
    const merge = vi.fn(async () =>
      registered
        ? { ok: true, action: 'merged', reason: null }
        : { ok: false, action: 'refused', reason: 'not_in_pr_wait' }
    );
    const mq = driver(store, {
      merge,
      prepare,
      isExternalRow: () => registered
    });

    await mq.kick();

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(merge).toHaveBeenCalledTimes(2);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('halts after one failed registry retry and remains re-clickable', async () => {
    const store = createQueueStore();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-ext', external: true }]
    });
    let registered = false;
    const merge = vi.fn(async () =>
      registered
        ? { ok: true, action: 'merged', reason: null }
        : { ok: false, action: 'refused', reason: 'not_in_pr_wait' }
    );
    const mq = driver(store, {
      merge,
      prepare: async () => {},
      isExternalRow: () => true
    });

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(2);
    expect(store.snapshot(WS).merge_queue).toHaveLength(1);
    expect(mq.state().failures['UI-ext']).toBe('not_in_pr_wait');

    registered = true;
    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(3);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('resumes a registry-race halt from the poller event alone', async () => {
    const store = createQueueStore();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-ext', external: true }]
    });
    /** @type {Array<(ws: string) => void>} */
    const listeners = [];
    let registered = false;
    const merge = vi.fn(async () => {
      if (!registered) {
        return {
          ok: false,
          action: /** @type {const} */ ('refused'),
          reason: 'not_in_pr_wait'
        };
      }
      return {
        ok: true,
        action: /** @type {const} */ ('merged'),
        reason: null
      };
    });
    const mq = driver(store, {
      merge,
      prepare: async () => {},
      headSha: () => (registered ? HEAD : null),
      isExternalRow: () => true,
      subscribeQueueChanged: (/** @type {any} */ fn) => {
        listeners.push(fn);
        return () => {};
      }
    });
    mq.start();
    await vi.waitFor(() => expect(merge).toHaveBeenCalledTimes(2));

    registered = true;
    for (const listener of listeners) {
      listener(WS);
    }

    await vi.waitFor(() => expect(store.snapshot(WS).merge_queue).toEqual([]));
    mq.stop();
    expect(merge).toHaveBeenCalledTimes(3);
  });

  test('still halts on a pr_wait head whose SHA is unreadable', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = vi.fn(async () => ({
      ok: false,
      action: 'refused',
      reason: 'verify_cmd_failed'
    }));

    const mq = driver(store, { merge, headSha: () => null });
    await mq.kick();

    // The poller watches `pr_wait`, so the observation this halt waits on is
    // guaranteed to arrive — the halt terminates and must be kept.
    expect(merge).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
  });

  test('halts on an external registry head and resumes when its SHA arrives', async () => {
    const store = createQueueStore();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-ext', external: true }]
    });
    /** @type {Array<(ws: string) => void>} */
    const listeners = [];
    /** @type {string|null} */
    let head = null;
    const merge = vi.fn(async () => ({
      ok: false,
      action: 'refused',
      reason: 'verify_cmd_failed'
    }));
    const mq = driver(store, {
      merge,
      headSha: () => head,
      // A live registry row: the poller DOES observe it even though no durable
      // lane holds it, so the halt has an end.
      isExternalRow: () => true,
      subscribeQueueChanged: (/** @type {any} */ fn) => {
        listeners.push(fn);
        return () => {};
      }
    });
    mq.start();
    await new Promise((r) => setTimeout(r, 0));

    expect(store.snapshot(WS).merge_queue.length).toBe(1);

    head = HEAD;
    for (const fn of listeners) {
      fn(WS);
    }
    await new Promise((r) => setTimeout(r, 0));

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips['UI-ext'].head_sha).toBe(HEAD);
    mq.stop();
  });

  test('resumes when the halted head stops being observed', async () => {
    const store = createQueueStore();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-ext' }, { bead_id: 'UI-2' }].map((e) => ({
        ...e,
        external: true
      }))
    });
    /** @type {Array<(ws: string) => void>} */
    const listeners = [];
    let registered = true;
    /** @type {string[]} */
    const attempted = [];
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        attempted.push(bead_id);
        return { ok: false, action: 'refused', reason: 'verify_cmd_failed' };
      },
      headSha: () => null,
      isExternalRow: () => registered,
      subscribeQueueChanged: (/** @type {any} */ fn) => {
        listeners.push(fn);
        return () => {};
      }
    });
    mq.start();
    await new Promise((r) => setTimeout(r, 0));

    // Halted on an observed head, with UI-2 stuck behind it.
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-ext', 'UI-2']);

    // The registry row expires. The head SHA is STILL unreadable, so a resume
    // keyed only on readability would leave the queue stalled forever — the
    // halt's justification is gone, not merely unchanged.
    registered = false;
    for (const fn of listeners) {
      fn(WS);
    }
    await new Promise((r) => setTimeout(r, 0));

    expect(attempted).toEqual(['UI-ext', 'UI-ext', 'UI-2']);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    mq.stop();
  });

  test('dequeues rather than halts when the registry lookup throws', async () => {
    const store = createQueueStore();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-ext', external: true }]
    });
    const mq = driver(store, {
      merge: async () => ({
        ok: false,
        action: 'refused',
        reason: 'verify_cmd_failed'
      }),
      headSha: () => null,
      isExternalRow: () => {
        throw new Error('registry down');
      }
    });

    await mq.kick();

    // Fail toward EMPTYING the queue: a wrong dequeue is undone by the next
    // enrolment pass, a wrong halt waits forever on the observation that was
    // undecidable in the first place.
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('applies the same rule at the exclusion filter halt', async () => {
    const store = seed(['UI-1', 'UI-2']);
    // Staged in this order because both `moveToDone` and `recordMergeSkip`
    // clear what the other writes — the pair only exists on disk.
    store.moveToDone(WS, { bead_id: 'UI-1', attempt_id: 'att-UI-1' });
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: HEAD,
      reason: 'resolution_round_cap'
    });
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.merge_queue.unshift({ bead_id: 'UI-1', resolution_rounds: 0 });
    fs.writeFileSync(file, JSON.stringify(raw));
    store.__clearCacheForTest();

    /** @type {string[]} */
    const attempted = [];
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        attempted.push(bead_id);
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      },
      headSha: () => null
    });

    await mq.kick();

    // Excluded AND unobservable: it leaves without being merged, and the two
    // halt sites agree about when halting is allowed.
    expect(attempted).toEqual(['UI-2']);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('worker/merge-queue — automatic review dispatch (2026-08-28 §4)', () => {
  const MANUAL_HEAD = 'a'.repeat(40);
  const MOVED_HEAD = 'b'.repeat(40);
  const THIRD_HEAD = 'c'.repeat(40);

  /**
   * A row whose authority a `[머지]` click minted.
   *
   * @param {string} bead_id
   */
  function seedManual(bead_id) {
    const store = seed([bead_id]);
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id, head_sha: MANUAL_HEAD, target_base: 'main' }]
    });
    return store;
  }

  /**
   * A row the automatic enroller queued, which carries an `automatic`
   * authority and is therefore subject to the slot fence.
   *
   * @param {string} bead_id
   */
  function seedAutomatic(bead_id) {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: `att-${bead_id}`,
        bead_id,
        repo: WS,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude'
      }
    });
    store.moveToPrWait(WS, {
      bead_id,
      attempt_id: `att-${bead_id}`,
      patch: { status: 'done', finished_at: 1 }
    });
    store.enqueueMergeAuto(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id, head_sha: MANUAL_HEAD, target_base: 'main' }],
      present_ids: [bead_id]
    });
    return store;
  }

  /**
   * A `startAuto` that does what the real one does to the STORE — claim the
   * head on the row's existing authority — so a second `kick()` judges the
   * same durable facts the production path would leave behind.
   *
   * @param {any} queue_store
   * @param {{ launch_fails?: boolean }} [options]
   */
  function fakeStartAuto(queue_store, options = {}) {
    let seq = 0;
    return vi.fn(
      async (
        /** @type {{ bead_id: string, head_sha: string, reason: string }} */ input
      ) => {
        const entry = queue_store
          .snapshot(WS)
          .merge_queue.find(
            (/** @type {any} */ e) => e.bead_id === input.bead_id
          );
        const authority = entry?.authority;
        if (!authority) {
          return { ok: false, reason: 'authority_missing' };
        }
        const attempt_id = `review:${++seq}`;
        const claimed = queue_store.claimAutoReviewDispatch(WS, {
          bead_id: input.bead_id,
          attempt_id,
          session_source: 'fresh',
          expected: {
            authority_id: authority.id,
            authority_source: authority.source,
            hold_reason: input.reason,
            head_sha: input.head_sha
          }
        });
        if (!claimed.ok) {
          return claimed;
        }
        if (options.launch_fails === true) {
          queue_store.settleReviewSession(WS, {
            attempt_id,
            outcome: 'failed',
            from: 'launch',
            cause: 'launch_failed:bead_running',
            hold_reason: input.reason,
            final_head_sha: input.head_sha,
            head_moved_by_session: false
          });
        }
        return { ok: true, attempt_id };
      }
    );
  }

  /**
   * Real enrollment, completion coordination and queue persistence; the PR
   * gate, merge effect and review runner are supplied at their boundaries.
   *
   * @param {{ later?: boolean, enroll_review?: boolean, shared_hold?:'shared_spec_unavailable'|'shared_spec_changed', launch_fails?: boolean, slotBlocked?: () => boolean }} [input]
   */
  function completionReviewHarness(input = {}) {
    const bead_id = 'UI-root';
    const bead_ids = input.later ? [bead_id, 'UI-next'] : [bead_id];
    const store = seed(bead_ids);
    const base_sha = 'b'.repeat(40);
    const observations = getWorkerRuntime().prObservations;
    observations.prune(WS, []);
    for (const id of bead_ids) {
      store.dequeueMerge(WS, id);
    }
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    /** @type {Map<string, import('./merge-gate.js').CurrentState>} */
    const live = new Map([
      [bead_id, 'missing'],
      ['UI-next', 'current']
    ]);
    /**
     * @param {string} id
     * @param {string} head_sha
     * @param {import('./merge-gate.js').CurrentState} state
     */
    function observe(id, head_sha, state) {
      const number = id === bead_id ? 1 : 2;
      observations.record(WS, id, {
        pr: {
          number,
          url: `https://github.com/o/r/pull/${number}`,
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: id,
          head_sha,
          base_ref: 'main'
        },
        review_receipt: { state, head_sha },
        merge_decision: { pending: false, reason: null }
      });
    }
    observe(
      bead_id,
      MANUAL_HEAD,
      input.shared_hold || (input.enroll_review ? 'missing' : 'current')
    );
    if (input.later) {
      observe('UI-next', MANUAL_HEAD, 'current');
    }
    let unreadable = false;
    /** @type {Record<string, unknown>|null} */
    let root_verdict = null;
    const completionGate = vi.fn(async (/** @type {string} */ id) => {
      const pr = observations.get(WS, id)?.pr;
      if (!pr) {
        return { ok: false, head_unread: true };
      }
      const authority_unreadable = unreadable && id === bead_id;
      const state = authority_unreadable ? 'invalid' : live.get(id);
      return {
        ok: true,
        authority_unreadable,
        target_base: 'main',
        base_sha,
        head_ref: id,
        subject: {
          role: 'root',
          bead_id: id,
          pr_url: pr.url,
          head_sha: pr.head_sha,
          base_sha,
          merged_sha: null
        },
        verdict:
          root_verdict && id === bead_id
            ? root_verdict
            : {
                enabled: state === 'current',
                tier: state === 'current' ? 'eligible' : 'review',
                reason: state === 'current' ? null : `review_receipt_${state}`
              }
      };
    });
    const startAuto = fakeStartAuto(store, {
      launch_fails: input.launch_fails
    });
    /** @type {Set<(workspace: string) => void>} */
    const subscribers = new Set();
    /** @param {(workspace: string) => void} fn */
    const subscribeQueueChanged = (fn) => {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    };
    const notifyChanged = () => {
      for (const fn of subscribers) {
        fn(WS);
      }
    };
    const merge = vi.fn(async (/** @type {string} */ id) => {
      landMerge(store, id);
      return { ok: true, action: 'merged', reason: null };
    });
    const actions = createCompletionActionDriver({
      workspace: WS,
      store,
      prActions: { completionGate },
      notifyChanged,
      kickMerge: () => mq.kick()
    });
    const mq = driver(store, {
      merge,
      headSha: (/** @type {string} */ id) => observedHeadSha(WS, id),
      completionGate,
      applyMetadataGate: actions.applyMetadataGate,
      reviewDispatchBlocked: input.slotBlocked,
      reviewSession: { startAuto },
      subscribeQueueChanged,
      notifyChanged
    });
    const coordinator = createCompletionIntentCoordinator({
      workspace: WS,
      store,
      observe: actions.observe,
      onAction: actions.onAction
    });
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => ({ declaration_state: 'absent', base_sha }),
      notifyChanged
    });
    auto.enroll();
    return {
      bead_id,
      store,
      mq,
      actions,
      coordinator,
      auto,
      startAuto,
      completionGate,
      merge,
      observe,
      live,
      notifyChanged,
      setUnreadable() {
        unreadable = true;
      },
      /** @param {Record<string, unknown>} verdict */
      setRootVerdict(verdict) {
        root_verdict = verdict;
      }
    };
  }

  test('retains shared approval waits across enrollment and honors cancellation at the same head', async () => {
    const run = completionReviewHarness({
      later: true,
      shared_hold: 'shared_spec_unavailable'
    });
    run.setRootVerdict({
      enabled: false,
      tier: 'review',
      reason: 'shared_spec_unavailable'
    });

    await run.coordinator.reconcile();
    await run.mq.kick();

    expect(run.store.snapshot(WS).merge_queue).toMatchObject([
      { bead_id: run.bead_id, hold: { reason: 'shared_spec_unavailable' } }
    ]);
    expect(run.store.snapshot(WS).done).toMatchObject([{ bead_id: 'UI-next' }]);
    expect(run.startAuto).not.toHaveBeenCalled();
    run.store.cancelMerge(WS, {
      expected_revision: run.store.snapshot(WS).revision,
      bead_id: run.bead_id
    });
    run.observe(run.bead_id, MANUAL_HEAD, 'shared_spec_changed');
    run.auto.enroll();
    expect(run.store.snapshot(WS).merge_queue).toEqual([]);
    expect(run.store.snapshot(WS).auto_merge_skips[run.bead_id]?.reason).toBe(
      'review_hold_cancelled'
    );
  });

  test('preserves a spent automatic review through source changes at one PR head', async () => {
    const run = completionReviewHarness({
      launch_fails: true,
      enroll_review: true
    });
    await run.coordinator.reconcile();
    await run.mq.kick();
    expect(run.startAuto).toHaveBeenCalledOnce();

    run.setRootVerdict({
      enabled: false,
      tier: 'review',
      reason: 'shared_spec_changed'
    });
    await run.mq.kick();
    run.setRootVerdict({
      enabled: false,
      tier: 'review',
      reason: 'review_receipt_stale'
    });
    await run.mq.kick();

    expect(run.startAuto).toHaveBeenCalledOnce();
    expect(run.store.snapshot(WS).merge_queue[0].review_dispatch?.state).toBe(
      'exhausted'
    );
  });

  test('starts review for the first auto-enrolled root while the following root merges in one pass', async () => {
    const run = completionReviewHarness({ later: true, enroll_review: true });

    await run.coordinator.reconcile();
    await run.mq.kick();

    expect(run.store.snapshot(WS).merge_queue).toMatchObject([
      {
        bead_id: run.bead_id,
        hold: { reason: 'review_receipt_missing', head_sha: MANUAL_HEAD }
      }
    ]);
    expect(run.startAuto).toHaveBeenCalledExactlyOnceWith({
      bead_id: run.bead_id,
      reason: 'review_receipt_missing',
      head_sha: MANUAL_HEAD,
      head_ref: run.bead_id
    });
    expect(run.store.snapshot(WS).done).toMatchObject([{ bead_id: 'UI-next' }]);
  });

  test('wakes a driver halted on gating when the root enters review wait', async () => {
    const run = completionReviewHarness();
    run.mq.start();
    try {
      await vi.waitFor(() =>
        expect(run.mq.state().waiting?.reason).toBe('completion_waiting:gating')
      );

      await run.coordinator.reconcile();

      await vi.waitFor(() => expect(run.startAuto).toHaveBeenCalledTimes(1));
      expect(run.mq.state().waiting).toBeNull();
    } finally {
      run.mq.stop();
    }
  });

  test('keeps a metadata hold when the fresh gate cannot read the Bead', async () => {
    const run = completionReviewHarness();
    await run.coordinator.reconcile();
    run.setUnreadable();

    await run.mq.kick();

    expect(run.store.snapshot(WS).merge_queue[0]).toMatchObject({
      hold: { reason: 'review_receipt_missing', head_sha: MANUAL_HEAD }
    });
    expect(
      run.store.snapshot(WS).merge_queue[0].review_dispatch
    ).toBeUndefined();
    expect(run.startAuto).not.toHaveBeenCalled();
  });

  test('keeps a metadata hold when the fresh gate cannot read the head', async () => {
    const run = completionReviewHarness();
    await run.coordinator.reconcile();
    getWorkerRuntime().prObservations.prune(WS, []);

    await run.mq.kick();

    expect(run.store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_missing'
    );
    expect(run.startAuto).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: 'a conflict',
      verdict: {
        enabled: false,
        tier: 'mergeability',
        base_badge: '충돌',
        reason: 'merge_conflicting'
      }
    },
    {
      name: 'a failed verify',
      verdict: { enabled: false, tier: 'verify', reason: 'verify_cmd_failed' }
    },
    {
      name: 'a merged PR',
      verdict: { enabled: false, tier: 'merged', reason: null }
    }
  ])(
    'returns a review-waiting root to gating when the fresh gate reports $name',
    async ({ verdict }) => {
      const run = completionReviewHarness();
      await run.coordinator.reconcile();
      await run.mq.kick();
      run.setRootVerdict(verdict);

      await run.mq.kick();

      expect(run.store.snapshot(WS).completion_intents[run.bead_id].phase).toBe(
        'gating'
      );
      expect(run.store.snapshot(WS).merge_queue[0].hold).toBeUndefined();
    }
  );

  test('records a missing spec id over a review wait without holding for review', async () => {
    const run = completionReviewHarness();
    await run.coordinator.reconcile();
    await run.mq.kick();
    run.setRootVerdict({
      enabled: false,
      tier: 'review',
      reason: 'spec_id_missing'
    });

    await run.mq.kick();

    expect(
      run.store.snapshot(WS).completion_intents[run.bead_id].auto_resolution
    ).toMatchObject({
      origin_reason: 'review_receipt_missing',
      last_error: 'spec_id_missing'
    });
    expect(run.store.snapshot(WS).merge_queue[0].hold).toBeUndefined();
  });

  test('keeps the review hold while the fresh gate cannot tell mergeability', async () => {
    const run = completionReviewHarness();
    await run.coordinator.reconcile();
    await run.mq.kick();
    run.setRootVerdict({
      enabled: false,
      tier: 'mergeability',
      reason: 'mergeability_unknown'
    });

    await run.mq.kick();

    expect(run.store.snapshot(WS).completion_intents[run.bead_id].phase).toBe(
      'waiting_metadata'
    );
    expect(run.store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_missing'
    );
  });

  test('dispatches the latest review verdict once per observed head', async () => {
    const run = completionReviewHarness({ launch_fails: true });
    await run.coordinator.reconcile();
    run.live.set(run.bead_id, 'stale');

    await run.mq.kick();
    await run.mq.kick();
    run.observe(run.bead_id, MOVED_HEAD, 'stale');
    await run.mq.kick();

    expect(run.startAuto.mock.calls).toEqual(
      [MANUAL_HEAD, MOVED_HEAD].map((head_sha) => [
        {
          bead_id: run.bead_id,
          reason: 'review_receipt_stale',
          head_sha,
          head_ref: run.bead_id
        }
      ])
    );
  });

  test('resumes and merges after a receipt changes while retaining the old claim until merge', async () => {
    const run = completionReviewHarness({ launch_fails: true });
    await run.coordinator.reconcile();
    await run.mq.kick();
    expect(run.store.snapshot(WS).merge_queue[0].review_dispatch?.state).toBe(
      'exhausted'
    );
    run.live.set(run.bead_id, 'current');
    run.merge.mockImplementationOnce(async (id) => {
      const entry = run.store.snapshot(WS).merge_queue[0];
      expect(entry.hold).toBeUndefined();
      expect(entry.review_dispatch?.head_sha).toBe(MANUAL_HEAD);
      landMerge(run.store, id);
      return { ok: true, action: 'merged', reason: null };
    });

    await run.actions.onIssuesChanged();
    expect(run.store.snapshot(WS).completion_intents[run.bead_id].phase).toBe(
      'gating'
    );
    await run.coordinator.reconcile();

    expect(run.store.snapshot(WS).done).toMatchObject([
      { bead_id: run.bead_id }
    ]);
  });

  test('rechecks a settled current review on its queue event before the metadata event', async () => {
    const run = completionReviewHarness();
    await run.coordinator.reconcile();
    await run.mq.kick();
    expect(run.startAuto).toHaveBeenCalledTimes(1);
    run.mq.start();
    await vi.waitFor(() => expect(run.mq.isActive(run.bead_id)).toBe(false));
    try {
      run.live.set(run.bead_id, 'current');
      const claim = run.store.snapshot(WS).merge_queue[0].review_dispatch;
      const settled = run.store.settleReviewSession(WS, {
        attempt_id: claim?.attempt_id ?? '',
        outcome: 'current',
        from: 'completion',
        final_head_sha: MANUAL_HEAD
      });
      expect(settled.ok).toBe(true);
      run.notifyChanged();

      await vi.waitFor(() =>
        expect(
          run.store.snapshot(WS).completion_intents[run.bead_id].phase
        ).toBe('gating')
      );
      expect(run.startAuto).toHaveBeenCalledTimes(1);
    } finally {
      run.mq.stop();
    }
  });

  test('rereads the gate when a review settles current during the read', async () => {
    const run = completionReviewHarness({ enroll_review: true });
    await run.coordinator.reconcile();
    await run.mq.kick();
    const claim = run.store.snapshot(WS).merge_queue[0].review_dispatch;
    expect(claim).toBeDefined();
    let signalRead = () => {};
    const read_started = new Promise((resolve) => {
      signalRead = () => resolve(undefined);
    });
    let releaseVerdict = () => {};
    const return_verdict = new Promise((resolve) => {
      releaseVerdict = () => resolve(undefined);
    });
    const read = run.completionGate.getMockImplementation();
    if (!read) {
      throw new Error('completion gate fixture missing');
    }
    run.completionGate.mockImplementationOnce(async (id) => {
      const stale = await read(id);
      signalRead();
      await return_verdict;
      return stale;
    });
    const pass = run.mq.kick();
    await read_started;
    run.live.set(run.bead_id, 'current');
    const settled = run.store.settleReviewSession(WS, {
      attempt_id: claim?.attempt_id ?? '',
      outcome: 'current',
      from: 'completion',
      final_head_sha: MANUAL_HEAD
    });
    expect(settled.ok).toBe(true);
    releaseVerdict();

    await pass;

    expect(run.startAuto).toHaveBeenCalledTimes(1);
    expect(run.store.snapshot(WS).completion_intents[run.bead_id].phase).toBe(
      'gating'
    );
  });

  test.each(['dispatch', 'cancel'])(
    'restores review enrollment when auto merge is switched back on before %s',
    async (next_action) => {
      let blocked = true;
      const run = completionReviewHarness({
        enroll_review: true,
        slotBlocked: () => blocked
      });
      await run.coordinator.reconcile();
      await run.mq.kick();
      expect(run.store.snapshot(WS).merge_queue[0].hold?.auto_review_wait).toBe(
        'slot'
      );
      run.store.toggleAutoMerge(WS, {
        expected_revision: run.store.snapshot(WS).revision,
        on: false,
        clear_waiting: true
      });
      await run.coordinator.reconcile();
      expect(run.store.snapshot(WS).completion_intents[run.bead_id].phase).toBe(
        'paused'
      );
      run.store.toggleAutoMerge(WS, {
        expected_revision: run.store.snapshot(WS).revision,
        on: true
      });
      run.auto.enroll();

      if (next_action === 'cancel') {
        const cancelled = run.store.cancelMerge(WS, {
          expected_revision: run.store.snapshot(WS).revision,
          bead_id: run.bead_id
        });
        expect(cancelled.queue.auto_merge_skips[run.bead_id]).toMatchObject({
          reason: 'review_hold_cancelled',
          head_sha: MANUAL_HEAD
        });
      } else {
        blocked = false;
        await run.mq.kick();
        expect(run.startAuto).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            bead_id: run.bead_id,
            head_sha: MANUAL_HEAD
          })
        );
      }
    }
  );

  test.each([
    {
      origin: 'spec_id_missing',
      latest: 'review_receipt_missing',
      merges: 1,
      badge: '리뷰 필요'
    },
    {
      origin: 'review_receipt_missing',
      latest: 'spec_id_missing',
      merges: 0,
      badge: '이슈 기록 수정 대기'
    }
  ])(
    'preserves $latest after $origin when the next metadata read fails',
    async ({ origin, latest, merges, badge }) => {
      const run = completionReviewHarness({ later: true, enroll_review: true });
      const root = run.store.snapshot(WS).completion_intents[run.bead_id];
      await run.actions.onAction(
        run.bead_id,
        { kind: 'needs_human', reason: origin },
        root
      );
      run.setRootVerdict({ enabled: false, tier: 'review', reason: latest });
      await run.actions.onIssuesChanged();
      run.setUnreadable();
      await run.actions.onIssuesChanged();
      await prepareFollowingMerge(run);

      await run.mq.kick();

      const queue = run.store.snapshot(WS);
      expect(run.merge).toHaveBeenCalledTimes(merges);
      const projected = {
        ...queue,
        root_dir: WS,
        name: 'repo',
        completion_status: queue.completion_intents
      };
      const model = buildLanes([projected], [{ root_dir: WS, name: 'repo' }]);
      const [row] = prWaitRowsOf({
        root_dir: WS,
        queue: projected,
        group: model.groups_by_root.get(WS) ?? null,
        model,
        isPending: () => false,
        dependencyChipsOf: () => null
      });
      expect(row.badges).toContain(badge);
    }
  );

  /**
   * @param {ReturnType<typeof completionReviewHarness>} run
   */
  async function prepareFollowingMerge(run) {
    const next = run.store.snapshot(WS).completion_intents['UI-next'];
    const actions = createCompletionActionDriver({
      workspace: WS,
      store: run.store,
      prActions: { completionGate: run.completionGate }
    });
    await actions.onAction('UI-next', { kind: 'merge_subject' }, next);
    expect(run.store.snapshot(WS).completion_intents['UI-next'].phase).toBe(
      'merging'
    );
  }

  test.each(['spec_id_missing', 'receipt_unbacked:non_ancestor'])(
    'halts the same drain when the review wait changes to %s',
    async (reason) => {
      const run = completionReviewHarness({ later: true, enroll_review: true });
      const root = run.store.snapshot(WS).completion_intents[run.bead_id];
      await run.actions.onAction(
        run.bead_id,
        { kind: 'needs_human', reason: 'review_receipt_missing' },
        root
      );
      await prepareFollowingMerge(run);
      run.setRootVerdict({ enabled: false, tier: 'review', reason });

      await run.mq.kick();

      expect(run.merge).not.toHaveBeenCalled();
      expect(run.mq.state().waiting?.reason).toBe(
        'completion_waiting:waiting_metadata'
      );
    }
  );

  test.each([
    {
      tier: 'receipt',
      reason: 'receipt_unbacked:approval_forged',
      terminal: 'receipt_unresolvable:approval_forged'
    },
    {
      tier: 'closed_unmerged',
      reason: 'pr_closed_unmerged',
      terminal: 'pr_closed_unmerged'
    }
  ])(
    'settles $reason after the coordinator has spent its metadata pass',
    async ({ tier, reason, terminal }) => {
      const run = completionReviewHarness({ enroll_review: true });
      await run.coordinator.reconcile();
      await run.coordinator.reconcile();
      await run.mq.kick();
      run.setRootVerdict({ enabled: false, tier, reason });

      await run.mq.kick();

      const queue = run.store.snapshot(WS);
      expect(queue.completion_intents[run.bead_id]).toMatchObject({
        phase: 'needs_human',
        terminal_reason: { reason: expect.stringContaining(terminal) }
      });
      expect(queue.merge_queue).toEqual([]);
    }
  );

  test('re-enrolls a cancelled Worker root with fresh authority only on a moved head', async () => {
    const run = completionReviewHarness({ enroll_review: true });
    expect(run.store.snapshot(WS).merge_queue[0]?.hold).toBeUndefined();
    run.store.cancelMerge(WS, {
      expected_revision: run.store.snapshot(WS).revision,
      bead_id: run.bead_id
    });

    expect(run.auto.enroll().queued).toBe(0);
    run.observe(run.bead_id, MOVED_HEAD, 'missing');
    expect(run.auto.enroll().queued).toBe(1);
    expect(run.store.snapshot(WS).merge_queue[0].authority).toMatchObject({
      source: 'automatic',
      requested_head_sha: MOVED_HEAD,
      target_base: 'main'
    });
    await run.coordinator.reconcile();
    await run.coordinator.reconcile();
    await run.mq.kick();

    expect(run.startAuto).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ bead_id: run.bead_id, head_sha: MOVED_HEAD })
    );
  });

  test('still halts the queue when receipt backing needs metadata correction', async () => {
    const run = completionReviewHarness({ later: true });
    const root = run.store.snapshot(WS).completion_intents[run.bead_id];
    await run.actions.onAction(
      run.bead_id,
      {
        kind: 'needs_human',
        reason: 'receipt_unbacked:non_ancestor'
      },
      root
    );

    await run.mq.kick();

    expect(run.mq.state().waiting?.reason).toBe(
      'completion_waiting:waiting_metadata'
    );
    expect(run.merge).not.toHaveBeenCalled();
  });

  /**
   * @param {string} reason
   * @param {string} head_sha
   */
  function blockedProbe(reason, head_sha) {
    return async () => ({
      ok: false,
      kind: /** @type {const} */ ('blocked'),
      reason,
      head_sha,
      base_ref: 'main',
      head_ref: 'UI-1',
      external: false
    });
  }

  test('dispatches one review session when a manual row enters a review hold', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();

    expect(startAuto).toHaveBeenCalledTimes(1);
    expect(startAuto).toHaveBeenCalledWith({
      bead_id: 'UI-1',
      head_sha: MOVED_HEAD,
      head_ref: 'UI-1',
      reason: 'review_receipt_missing'
    });
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: MOVED_HEAD,
      state: 'active'
    });
  });

  test('does not dispatch a second time at the same head', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store, { launch_fails: true });
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();
    await mq.kick();

    // The claim is EXHAUSTED at this head after the launch failed, and the
    // exhausted claim is the whole reason the queue does not try again.
    expect(startAuto).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: MOVED_HEAD,
      state: 'exhausted'
    });
  });

  test('opens a new lineage when the head moves under an exhausted claim', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store, { launch_fails: true });
    let head = MOVED_HEAD;
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'review_receipt_stale',
        head_sha: head,
        base_ref: 'main',
        head_ref: 'UI-1',
        external: false
      })
    });

    await mq.kick();
    head = THIRD_HEAD;
    await mq.kick();

    expect(startAuto).toHaveBeenCalledTimes(2);
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: THIRD_HEAD,
      state: 'exhausted'
    });
  });

  test('dispatches nothing while a review session is still in flight', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    let head = MOVED_HEAD;
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'review_receipt_stale',
        head_sha: head,
        base_ref: 'main',
        head_ref: 'UI-1',
        external: false
      })
    });

    await mq.kick();
    // The session's own REVISE push moved the head. That is the SAME lineage,
    // so the per-bead in-flight guard — not the claim — is what refuses here.
    head = THIRD_HEAD;
    await mq.kick();

    expect(startAuto).toHaveBeenCalledTimes(1);
  });

  test('holds an automatic row for a slot instead of dispatching', async () => {
    const store = seedAutomatic('UI-1');
    const startAuto = fakeStartAuto(store);
    let blocked = true;
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      reviewDispatchBlocked: () => blocked,
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();

    expect(startAuto).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].hold?.auto_review_wait).toBe(
      'slot'
    );
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toBeUndefined();

    blocked = false;
    await mq.kick();

    expect(startAuto).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(WS).merge_queue[0].hold?.auto_review_wait
    ).toBeUndefined();
  });

  test('exempts a manual authority from the slot fence', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    const reviewDispatchBlocked = vi.fn(() => true);
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      reviewDispatchBlocked,
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();

    expect(reviewDispatchBlocked).not.toHaveBeenCalled();
    expect(startAuto).toHaveBeenCalledTimes(1);
  });

  test('makes no revision and no event on a repeated blocked kick', async () => {
    const store = seedAutomatic('UI-1');
    const startAuto = fakeStartAuto(store);
    /** @type {boolean[]} */
    const hold_writes = [];
    const spy_store = {
      ...store,
      setMergeHold: (/** @type {string} */ ws, /** @type {any} */ input) => {
        const result = store.setMergeHold(ws, input);
        hold_writes.push(result.ok);
        return result;
      }
    };
    const mq = driver(store, {
      store: spy_store,
      merge: vi.fn(),
      reviewSession: { startAuto },
      reviewDispatchBlocked: () => true,
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();
    const settled_revision = store.snapshot(WS).revision;
    hold_writes.length = 0;

    await mq.kick();
    await mq.kick();

    // Load-bearing: a write here would bump the revision and emit
    // `queue-changed`, which `hasHeldEntry()` turns into another drain, which
    // re-judges this row — forever.
    expect(hold_writes).toEqual([false, false, false, false]);
    expect(store.snapshot(WS).revision).toBe(settled_revision);
  });

  test('holds and dispatches on a malformed receipt', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      reviewSession: { startAuto },
      probeMergeability: blockedProbe('review_receipt_invalid', MOVED_HEAD)
    });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_invalid'
    );
    expect(startAuto).toHaveBeenCalledTimes(1);
  });

  test('holds and dispatches on an undetermined receipt probe', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: blockedProbe('review_receipt_undetermined', MOVED_HEAD)
    });

    await mq.kick();

    expect(startAuto).toHaveBeenCalledTimes(1);
  });

  test('dispatches nothing for a legacy authority-less row', async () => {
    const store = seed(['UI-1']);
    const startAuto = fakeStartAuto(store);
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();

    expect(startAuto).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_missing'
    );
  });

  test('dispatches nothing for a head-less exhausted claim, at any head', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    // The §5.2 fail-closed claim: the final head was never observed, so no
    // head may be dispatched on and the button is the only exit.
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.merge_queue[0].review_dispatch = {
      head_sha: null,
      attempt_id: 'review:gone',
      state: 'exhausted',
      at: 1
    };
    fs.writeFileSync(file, JSON.stringify(raw));
    store.__clearCacheForTest();
    let head = MOVED_HEAD;
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'review_receipt_missing',
        head_sha: head,
        base_ref: 'main',
        head_ref: 'UI-1',
        external: false
      })
    });

    await mq.kick();
    head = THIRD_HEAD;
    await mq.kick();

    expect(startAuto).not.toHaveBeenCalled();
  });

  test('exhausts an active claim whose attempt is gone, dispatching nothing', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    // A restart recovery that never landed: the claim still says a session
    // owns this head, and no attempt is left to end it.
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.merge_queue[0].review_dispatch = {
      head_sha: MOVED_HEAD,
      attempt_id: 'review:gone',
      state: 'active',
      at: 1
    };
    fs.writeFileSync(file, JSON.stringify(raw));
    store.__clearCacheForTest();
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();

    expect(startAuto).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: MOVED_HEAD,
      attempt_id: 'review:gone',
      state: 'exhausted'
    });
  });

  test('keeps the claim across a released hold at the same head', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store, { launch_fails: true });
    /** @type {string[]} */
    const reasons = [
      'review_receipt_missing',
      'mergeability_changed',
      'review_receipt_missing'
    ];
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: reasons.shift() || 'review_receipt_missing',
        head_sha: MOVED_HEAD,
        base_ref: 'main',
        head_ref: 'UI-1',
        external: false
      })
    });

    await mq.kick();
    await mq.kick();

    // The transient non-hold verdict released the HOLD and left the claim
    // (§5.1), so the same head does not buy a second automatic review.
    expect(startAuto).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: MOVED_HEAD,
      state: 'exhausted'
    });
  });

  test('leaves the automatic attempt bound when a click lands right after it', async () => {
    const store = seedManual('UI-1');
    const startAuto = fakeStartAuto(store);
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      probeMergeability: blockedProbe('review_receipt_missing', MOVED_HEAD)
    });

    await mq.kick();
    const before = store.snapshot(WS);
    const clicked = store.enqueueMergeManual(WS, {
      expected_revision: before.revision,
      entries: [{ bead_id: 'UI-1', head_sha: THIRD_HEAD, target_base: 'main' }],
      review_session: { attempt_id: 'click:1', session_source: 'fresh' }
    });
    const after = store.snapshot(WS);

    // A complete no-op: the click neither reissues the authority the running
    // attempt is bound to, nor refreshes the hold, nor spends the claim.
    expect(clicked).toMatchObject({
      ok: true,
      review_session_registered: false,
      reason: 'review_session_in_flight'
    });
    expect(after.revision).toBe(before.revision);
    expect(after.merge_queue[0].authority).toEqual(
      before.merge_queue[0].authority
    );
    expect(after.merge_queue[0].hold).toEqual(before.merge_queue[0].hold);
    expect(after.merge_queue[0].review_dispatch).toEqual(
      before.merge_queue[0].review_dispatch
    );
    expect(after.attempts['click:1']).toBeUndefined();
    expect(after.attempts['review:1'].authority_id).toBe(
      after.merge_queue[0].authority?.id
    );
  });
});

describe('worker/merge-queue — 자기 알림 재드레인 고리 (UI-nfkp §4)', () => {
  const MOVED_HEAD = 'b'.repeat(40);

  /**
   * The REAL process-wide bus on BOTH sides, which is the `attach.js` wiring
   * and the only shape this loop exists in: everywhere else in this file
   * `subscribeQueueChanged` is an array nothing ever emits into, so a driver
   * built that way cannot hear itself.
   */
  function realBus() {
    return {
      subscribeQueueChanged: onQueueChanged,
      notifyChanged: vi.fn(emitQueueChanged)
    };
  }

  /**
   * A stop switch the probes below trip after a fixed number of judgements.
   *
   * Not a behaviour under test. The loop these tests forbid is driven by
   * microtasks alone, so it starves the macrotask `settle()` and an unguarded
   * regression HANGS the file — no assertion, no test timeout — instead of
   * failing. Tripping the switch turns that back into the plain count mismatch
   * each test states.
   *
   * @param {number} [budget]
   */
  function loopGuard(budget = 5) {
    let calls = 0;
    /** @type {{ stop: () => void }|null} */
    let driven = null;
    return {
      /** @param {{ stop: () => void }} mq */
      arm(mq) {
        driven = mq;
      },
      count() {
        calls += 1;
        if (calls >= budget && driven) {
          driven.stop();
        }
      }
    };
  }

  /**
   * @param {string} reason
   * @param {string} head_sha
   */
  function blockedProbe(reason, head_sha) {
    return async () => ({
      ok: false,
      kind: /** @type {const} */ ('blocked'),
      reason,
      head_sha,
      base_ref: 'main',
      head_ref: 'UI-1',
      external: false
    });
  }

  /**
   * Let every drain and timer already scheduled run to a stop.
   *
   * @param {number} [turns]
   */
  async function settle(turns = 3) {
    for (let i = 0; i < turns; i += 1) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  afterEach(() => {
    __resetQueueEventsForTest();
  });

  test('settles a held row after a finite number of drains on a closed bus', async () => {
    const store = seed(['UI-1']);
    const bus = realBus();
    const guard = loopGuard();
    const blocked = blockedProbe('review_receipt_missing', MOVED_HEAD);
    const probeMergeability = vi.fn(async () => {
      guard.count();
      return blocked();
    });
    const merge = vi.fn();
    const mq = driver(store, { merge, probeMergeability, ...bus });
    guard.arm(mq);

    mq.start();
    await settle();
    const settled_probes = probeMergeability.mock.calls.length;
    const settled_events = bus.notifyChanged.mock.calls.length;
    await settle(5);

    // ONE gate judgement, not one per turn. The driver both emits
    // `queue-changed` and subscribes to it, so before UI-nfkp its end-of-drain
    // notify walked straight back into `hasHeldEntry()` and asked for another
    // pass — a loop that ran for as long as the hold stood.
    expect(settled_probes).toBe(1);
    // The in-pass `active` transition notifies did not set the latch either: a
    // latch set inside the pass makes the outer `while` run one more, which
    // would already have probed twice by the first settle.
    expect(probeMergeability).toHaveBeenCalledTimes(settled_probes);
    expect(bus.notifyChanged).toHaveBeenCalledTimes(settled_events);
    expect(store.snapshot(WS).merge_queue[0].hold?.reason).toBe(
      'review_receipt_missing'
    );
    mq.stop();
  });

  test('stops re-draining a GitHub-held ready resolution on a closed bus (UI-aui8 §3.3)', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-held',
        bead_id: 'UI-1',
        status: 'running',
        conflict_resolution: true,
        started_at: 0
      }
    });
    store.bindResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-held',
      wait_ms: 100,
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'UI-1'
    });
    store.updateAttempt(WS, {
      attempt_id: 'res-held',
      patch: { status: 'done', finished_at: 2 }
    });
    store.settleResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-held',
      settled_at: 2,
      active_bead_id: null
    });
    const bus = realBus();
    const guard = loopGuard();
    const probeMergeability = vi.fn(async () => {
      guard.count();
      return {
        ok: false,
        kind: /** @type {const} */ ('blocked'),
        reason: 'github_unreachable',
        failure_class: 'network',
        wait_point: 'gate_read',
        head_sha: null,
        external: false
      };
    });
    const mq = driver(store, { merge: vi.fn(), probeMergeability, ...bus });
    guard.arm(mq);

    mq.start();
    await settle();
    const settled_probes = probeMergeability.mock.calls.length;
    await settle(5);

    // The pick-time notify of the first pass, before the hold existed, may
    // latch one more pass; the held record itself schedules none, so the
    // loop guard's budget is never reached.
    expect(settled_probes).toBeLessThanOrEqual(2);
    expect(probeMergeability).toHaveBeenCalledTimes(settled_probes);
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      resolution: { attempt_id: 'res-held', state: 'ready' },
      hold: { reason: 'github_unreachable', wait_point: 'resolution' }
    });
    mq.stop();
  });

  test('re-judges a held row when an external source emits on the real bus', async () => {
    const store = seed(['UI-1']);
    const bus = realBus();
    const guard = loopGuard();
    let current = false;
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const probeMergeability = vi.fn(async () => {
      guard.count();
      return current
        ? {
            ok: true,
            kind: /** @type {const} */ ('clean'),
            reason: null,
            head_sha: MOVED_HEAD,
            base_ref: 'main',
            head_ref: 'UI-1',
            external: false
          }
        : {
            ok: false,
            kind: /** @type {const} */ ('blocked'),
            reason: 'review_receipt_missing',
            head_sha: MOVED_HEAD,
            base_ref: 'main',
            head_ref: 'UI-1',
            external: false
          };
    });
    const mq = driver(store, { merge, probeMergeability, ...bus });
    guard.arm(mq);
    mq.start();
    await settle();
    const probes_while_held = probeMergeability.mock.calls.length;

    // The receipt lands on the Bead and the PR observation pass fires — an
    // event the driver did NOT emit. Excluding the driver's own event from the
    // hold branch must leave this path untouched (UI-d7fy §3.3).
    current = true;
    emitQueueChanged(WS);
    await settle();

    expect(probeMergeability.mock.calls.length).toBeGreaterThan(
      probes_while_held
    );
    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    mq.stop();
  });

  test('recovers from a transient snapshot read failure with no external event', async () => {
    const store = seed(['UI-1']);
    const originalSnapshot = store.snapshot.bind(store);
    let snapshot_calls = 0;
    // `processItem`'s fence is the 4th read of the first pass — after
    // `promoteTerminalResolutions`, `headEntry`, and the `resolutionNeedsDrain`
    // that the pick notify runs. The halt log asserted below is what pins that
    // aim: a read order that drifts fails there instead of passing for some
    // other reason.
    const guardedSnapshot = (/** @type {string} */ workspace) => {
      snapshot_calls += 1;
      return snapshot_calls === 4 ? null : originalSnapshot(workspace);
    };
    const guarded_store = { ...store, snapshot: guardedSnapshot };
    const bus = realBus();
    /** @type {string[]} */
    const lines = [];
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(guarded_store, {
      merge,
      log: (/** @type {string} */ line) => lines.push(line),
      ...bus
    });

    mq.start();
    await settle();

    expect(
      lines.some((line) => line.includes('queue snapshot unreadable'))
    ).toBe(true);
    // Nobody outside emitted. The end-of-drain notify is the ONLY signal that
    // the read recovered, so `halted_on_snapshot` has to keep being re-checked
    // on the driver's own event — which is why UI-nfkp §3.1 narrows exactly one
    // branch of that callback and not the callback.
    expect(merge).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    mq.stop();
  });
});

describe('worker/merge-queue — 보관 방어 (UI-sd12 §3.3)', () => {
  /**
   * Write a shelf record straight into queue.json and cold-load it. The store
   * never inserts a shelved bead, so this is the only way to reach the state
   * the driver's defense exists for.
   *
   * @param {any} store
   * @param {string} bead_id
   */
  function shelveOnDisk(store, bead_id) {
    const raw = store.snapshot(WS, { copy: true });
    raw.merge_shelved = { [bead_id]: { at: 1 } };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    return createQueueStore();
  }

  /**
   * Spies on every effect the driver can reach from a queue head; `merged`
   * lists the beads `merge` was called for, in order.
   */
  function effectSpies() {
    /** @type {string[]} */
    const merged = [];
    return {
      merged,
      merge: vi.fn(async (/** @type {string} */ bead_id) => {
        merged.push(bead_id);
        return { ok: true, action: 'merged', reason: null };
      }),
      updateBase: vi.fn(async () => ({ ok: true })),
      dispatchConflict: vi.fn(async () => ({ ok: false })),
      reviewSession: { startAuto: vi.fn(async () => ({ ok: false })) }
    };
  }

  test('dequeues a shelved head without any merge effect', async () => {
    const store = shelveOnDisk(seed(['UI-1', 'UI-2']), 'UI-1');
    const spies = effectSpies();
    const mq = driver(store, spies);

    await mq.kick();

    expect(spies.merged).toEqual(['UI-2']);
    expect(spies.updateBase).not.toHaveBeenCalled();
    expect(spies.dispatchConflict).not.toHaveBeenCalled();
    expect(spies.reviewSession.startAuto).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('dequeues a shelved completion root before the completion branch acts', async () => {
    const seeded = seed(['UI-root', 'UI-next']);
    seeded.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    seeded.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: seeded.snapshot(WS).completion_intents['UI-root'].subject
    });
    const store = shelveOnDisk(seeded, 'UI-root');
    const spies = effectSpies();
    const mq = driver(store, spies);

    await mq.kick();

    expect(spies.merged).toEqual(['UI-next']);
    expect(spies.updateBase).not.toHaveBeenCalled();
    expect(spies.dispatchConflict).not.toHaveBeenCalled();
    expect(spies.reviewSession.startAuto).not.toHaveBeenCalled();
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('worker/merge-queue — timing settings read at arming time', () => {
  /**
   * A driver whose waits come from the timing settings: the test defaults are
   * dropped so only the accessor can answer, and every armed timer is kept.
   *
   * @param {any} queue_store
   * @param {any} deps
   * @returns {{ mq: any, delays: number[] }}
   */
  function settingsDriver(queue_store, deps) {
    /** @type {number[]} */
    const delays = [];
    const clock = fakeClock();
    const mq = driver(queue_store, {
      resolution_wait_ms: undefined,
      unconfirmed_poll_ms: undefined,
      unconfirmed_wait_ms: undefined,
      now: clock.now,
      setTimer: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
        delays.push(ms);
        return clock.setTimer(fn, ms);
      },
      ...deps
    });
    return { mq, delays };
  }

  /**
   * Record a running conflict-resolution attempt for a bead.
   *
   * @param {any} queue_store
   * @param {string} bead_id
   * @param {string} attempt_id
   */
  function dispatchResolution(queue_store, bead_id, attempt_id) {
    queue_store.appendAttempt(WS, {
      expected_revision: queue_store.snapshot(WS).revision,
      attempt: {
        attempt_id,
        bead_id,
        status: 'running',
        conflict_resolution: true,
        started_at: 0
      }
    });
  }

  const unconfirmed = {
    merge: async () => ({
      ok: true,
      action: 'merge_unconfirmed',
      reason: 'merge_pending'
    }),
    observePr: async () => ({ state: null, error: 'gh_failed' })
  };

  test('re-observes an unconfirmed merge at the poll setting', async () => {
    __setTimingOverridesForTest({
      merge_unconfirmed_poll_seconds: 15,
      merge_unconfirmed_wait_seconds: 300
    });
    const { mq, delays } = settingsDriver(seed(['UI-1']), unconfirmed);

    await mq.kick();

    expect(delays[0]).toBe(15_000);
  });

  test('gives up an unconfirmed merge at the wait setting', async () => {
    __setTimingOverridesForTest({
      merge_unconfirmed_poll_seconds: 15,
      merge_unconfirmed_wait_seconds: 300
    });
    const { mq, delays } = settingsDriver(seed(['UI-1']), unconfirmed);

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('merge_unconfirmed_timeout');
    expect(delays.reduce((sum, ms) => sum + ms, 0)).toBe(300_000);
  });

  test('binds a resolution wait of the setting length', async () => {
    __setTimingOverridesForTest({ merge_resolution_wait_seconds: 600 });
    const store = seed(['UI-1', 'UI-2']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const { mq } = settingsDriver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        if (bead_id === 'UI-2') {
          landMerge(store, bead_id);
          return { ok: true, action: 'merged', reason: null };
        }
        dispatchResolution(store, bead_id, 'res-slow');
        return {
          ok: true,
          action: 'conflict_resolution',
          reason: null,
          attempt_id: 'res-slow',
          head_sha: RESOLUTION_DISPATCH_HEAD,
          base_ref: 'main',
          head_ref: 'feature-branch'
        };
      }
    });

    await mq.kick();

    expect(store.snapshot(WS).merge_queue[0].resolution).toMatchObject({
      attempt_id: 'res-slow',
      deadline_at: 600_000
    });
  });
});

describe('worker/merge-queue — foreign_handoff hold (UI-k467 §3.7)', () => {
  const HEAD = 'a'.repeat(40);

  /**
   * @param {string} reason
   */
  function handoffProbe(reason) {
    return vi.fn(async () => ({
      ok: false,
      kind: /** @type {const} */ ('blocked'),
      reason,
      head_sha: HEAD,
      base_ref: 'main',
      head_ref: 'UI-1',
      external: false
    }));
  }

  test('holds a foreign handoff item instead of dequeuing it', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: vi.fn(),
      probeMergeability: handoffProbe(
        'foreign_handoff:foreign_conflict_needs_human'
      )
    });

    await mq.kick();

    const entry = store.snapshot(WS).merge_queue[0];
    expect(entry.bead_id).toBe('UI-1');
    expect(entry.hold).toMatchObject({
      reason: 'foreign_handoff:foreign_conflict_needs_human',
      head_sha: HEAD
    });
  });

  test('dispatches no resolver and merges nothing for a conflict handoff', async () => {
    const store = seed(['UI-1']);
    const merge = vi.fn();
    const dispatchConflict = vi.fn();
    const mq = driver(store, {
      merge,
      dispatchConflict,
      probeMergeability: handoffProbe(
        'foreign_handoff:foreign_conflict_needs_human'
      )
    });

    await mq.kick();

    expect(dispatchConflict).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  test('writes no auto-merge exclusion for a handoff', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: vi.fn(),
      probeMergeability: handoffProbe(
        'foreign_handoff:foreign_pr_base_mismatch'
      )
    });

    await mq.kick();

    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
  });

  test('merges the held item once the next turn no longer reports the handoff', async () => {
    const store = seed(['UI-1']);
    let handed_off = true;
    const merge = vi.fn(async () => ({
      ok: true,
      action: 'merged',
      reason: null
    }));
    const mq = driver(store, {
      merge,
      probeMergeability: async () =>
        handed_off
          ? {
              ok: false,
              kind: 'blocked',
              reason: 'foreign_handoff:foreign_pr_base_mismatch',
              head_sha: HEAD,
              base_ref: 'main',
              head_ref: 'UI-1',
              external: false
            }
          : {
              ok: true,
              kind: 'clean',
              reason: null,
              head_sha: HEAD,
              base_ref: 'main',
              head_ref: 'UI-1',
              external: false
            }
    });
    await mq.kick();
    handed_off = false;

    await mq.kick();

    expect(merge).toHaveBeenCalledWith('UI-1');
  });
});

describe('worker/merge-queue — GitHub connection wait (UI-aui8 §3.3–§3.6)', () => {
  const HEAD = 'a'.repeat(40);
  const MOVED_HEAD = 'b'.repeat(40);
  const THIRD_HEAD = 'c'.repeat(40);
  /** The scripted `merge` result that lands the bead and reports merged. */
  const LANDED = 'landed';

  /**
   * A merge-turn refusal that could not reach GitHub.
   *
   * @param {string} wait_point
   * @param {string} [failure_class]
   */
  function unreachable(wait_point, failure_class = 'network') {
    return {
      ok: false,
      action: 'refused',
      reason: 'github_unreachable',
      failure_class,
      wait_point,
      head_sha: HEAD
    };
  }

  /**
   * A pre-merge recheck that saw the candidate move to `head_sha`.
   *
   * @param {string} head_sha
   */
  function moved(head_sha) {
    return {
      ok: false,
      action: 'refused',
      reason: 'verify_candidate_moved',
      head_sha
    };
  }

  /**
   * A `merge` that answers UI-1 from a script, call by call (the last entry
   * repeats), and lands every other bead.
   *
   * @param {any} queue_store
   * @param {any[]} script
   */
  function scriptedMerge(queue_store, script) {
    return vi.fn(async (/** @type {string} */ bead_id) => {
      const next =
        bead_id !== 'UI-1'
          ? LANDED
          : script.length > 1
            ? script.shift()
            : script[0];
      if (next === LANDED) {
        landMerge(queue_store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
      return next;
    });
  }

  /**
   * Queue beads whose authority a `[머지]` click minted.
   *
   * @param {string[]} bead_ids
   */
  function seedManual(bead_ids) {
    const store = seed(bead_ids);
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: bead_ids.map((bead_id) => ({
        bead_id,
        head_sha: HEAD,
        target_base: 'main'
      }))
    });
    return store;
  }

  /** A timeline that records what it was asked to append. */
  function recorder() {
    /** @type {any[]} */
    const events = [];
    return { events, append: (/** @type {any} */ input) => events.push(input) };
  }

  /**
   * @param {any} queue_store
   */
  function entryOf(queue_store) {
    return queue_store
      .snapshot(WS)
      .merge_queue.find((/** @type {any} */ e) => e.bead_id === 'UI-1');
  }

  test('keeps the item in its slot on the connection wait when the pre-merge re-read fails with network', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const mq = driver(store, {
      merge: scriptedMerge(store, [unreachable('verify_recheck')])
    });

    await mq.kick();

    expect(store.snapshot(WS).merge_queue).toMatchObject([
      {
        bead_id: 'UI-1',
        hold: {
          reason: 'github_unreachable',
          head_sha: HEAD,
          failure_class: 'network',
          wait_point: 'verify_recheck'
        }
      }
    ]);
  });

  test('writes no exclusion and no failure for the connection wait', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: scriptedMerge(store, [unreachable('verify_recheck')])
    });

    await mq.kick();

    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
    expect(mq.state().failures['UI-1']).toBeUndefined();
  });

  test('merges the item behind in the same drain while one waits for GitHub', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = scriptedMerge(store, [unreachable('verify_recheck')]);
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-1', 'UI-2']);
  });

  test.each([
    ['merge_command', 'rate_limit'],
    ['verify_recheck', 'network'],
    ['gate_read', 'rate_limit']
  ])(
    'holds at %s on a %s merge-turn failure',
    async (wait_point, failure_class) => {
      const store = seed(['UI-1']);
      const mq = driver(store, {
        merge: scriptedMerge(store, [unreachable(wait_point, failure_class)])
      });

      await mq.kick();

      expect(entryOf(store).hold).toMatchObject({
        reason: 'github_unreachable',
        failure_class,
        wait_point
      });
    }
  );

  test('holds at gate_read when the mergeability probe cannot reach GitHub', async () => {
    const store = seed(['UI-1']);
    const merge = vi.fn();
    const mq = driver(store, {
      merge,
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'github_unreachable',
        failure_class: 'rate_limit',
        wait_point: 'gate_read',
        head_sha: null,
        external: false
      })
    });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(entryOf(store).hold).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'gate_read'
    });
  });

  test('holds at resolution with the manual authority when the base update cannot reach GitHub', async () => {
    const store = seedManual(['UI-1']);
    const updateBase = vi.fn(async () => ({
      ok: false,
      reason: 'update_branch_failed',
      result_head_sha: null,
      failure_class: 'network'
    }));
    const mq = driver(store, {
      merge: vi.fn(),
      updateBase,
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'base_behind',
        head_sha: HEAD,
        base_ref: 'main',
        head_ref: 'UI-1',
        external: false
      })
    });

    await mq.kick();

    expect(updateBase).toHaveBeenCalledTimes(1);
    expect(entryOf(store)).toMatchObject({
      authority: { source: 'manual' },
      hold: { reason: 'github_unreachable', wait_point: 'resolution' }
    });
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
  });

  describe('a base update whose answer was lost (UI-aui8 §3.2)', () => {
    /**
     * A mergeability probe that reads the PR BEHIND its base at `head_sha`.
     *
     * @param {string} head_sha
     */
    function behind(head_sha) {
      return {
        ok: false,
        kind: 'blocked',
        reason: 'base_behind',
        head_sha,
        base_ref: 'main',
        head_ref: 'UI-1',
        external: false
      };
    }

    /** A mergeability probe that could not reach GitHub. */
    const PROBE_UNREACHABLE = {
      ok: false,
      kind: 'blocked',
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read',
      head_sha: null,
      base_ref: null,
      external: false
    };

    /**
     * A probe that answers from a script, call by call (the last entry
     * repeats).
     *
     * @param {any[]} script
     */
    function scriptedProbe(script) {
      return vi.fn(async () =>
        script.length > 1 ? script.shift() : script[0]
      );
    }

    /** An update whose request went out and whose answer never came back. */
    function lostUpdate() {
      return vi.fn(async () => ({
        ok: false,
        reason: 'update_branch_failed:network',
        result_head_sha: null,
        failure_class: 'network'
      }));
    }

    test('keeps the lost request head and base on the hold', async () => {
      const store = seedManual(['UI-1']);
      const mq = driver(store, {
        merge: vi.fn(),
        updateBase: lostUpdate(),
        probeMergeability: scriptedProbe([behind(HEAD)])
      });

      await mq.kick();

      expect(entryOf(store).hold.base_update).toEqual({
        head_sha: HEAD,
        base_ref: 'main'
      });
    });

    test('updates the moved head once when the next observation still reads it behind', async () => {
      const store = seedManual(['UI-1']);
      const updateBase = lostUpdate();
      const mq = driver(store, {
        merge: vi.fn(),
        updateBase,
        probeMergeability: scriptedProbe([behind(HEAD), behind(MOVED_HEAD)])
      });
      await mq.kick();

      await mq.kick();

      expect(updateBase).toHaveBeenCalledTimes(2);
      expect(entryOf(store).hold.base_update).toEqual({
        head_sha: MOVED_HEAD,
        base_ref: 'main'
      });
    });

    test('keeps the lost update undecided across a turn that could not reach GitHub', async () => {
      const store = seedManual(['UI-1']);
      const updateBase = lostUpdate();
      const mq = driver(store, {
        merge: vi.fn(),
        updateBase,
        probeMergeability: scriptedProbe([behind(HEAD), PROBE_UNREACHABLE])
      });
      await mq.kick();

      await mq.kick();

      expect(updateBase).toHaveBeenCalledTimes(1);
      expect(entryOf(store).hold.base_update).toEqual({
        head_sha: HEAD,
        base_ref: 'main'
      });
    });

    test('updates again once the next observation shows the lost update did not apply', async () => {
      const store = seedManual(['UI-1']);
      const updateBase = lostUpdate();
      const mq = driver(store, {
        merge: vi.fn(),
        updateBase,
        probeMergeability: scriptedProbe([behind(HEAD)])
      });
      await mq.kick();

      await mq.kick();

      expect(updateBase).toHaveBeenCalledTimes(2);
    });
  });

  test('merges without a click once the next turn reaches GitHub', async () => {
    const store = seed(['UI-1']);
    const merge = scriptedMerge(store, [unreachable('gate_read'), LANDED]);
    const mq = driver(store, { merge });
    await mq.kick();

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(2);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(mq.state().failures['UI-1']).toBeUndefined();
  });

  test('asks the rejudge not to retry a failed cleanup, and only the rejudge', async () => {
    const store = seed(['UI-1']);
    const merge = scriptedMerge(store, [unreachable('merge_command'), LANDED]);
    const mq = driver(store, { merge });
    await mq.kick();

    await mq.kick();

    expect(merge.mock.calls).toEqual([
      ['UI-1'],
      ['UI-1', { retry_failed_cleanup: false }]
    ]);
  });

  test('ends the item on the failed cleanup the rejudge reports after a lost merge command', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: scriptedMerge(store, [
        unreachable('merge_command'),
        {
          ok: false,
          action: 'already_merged',
          reason: 'worktree_busy',
          cleanup_step: 'worktree',
          head_sha: HEAD
        }
      ])
    });
    await mq.kick();

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe(
      '정리 실패(worktree): worktree_busy'
    );
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('accepts the poller cleanup already in flight without failing the item', async () => {
    const store = seed(['UI-1']);
    const merge = scriptedMerge(store, [
      unreachable('merge_command'),
      { ok: false, action: 'refused', reason: 'action_in_flight' }
    ]);
    const mq = driver(store, { merge });
    await mq.kick();

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(2);
    expect(mq.state().failures['UI-1']).toBeUndefined();
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
    expect(entryOf(store).hold).toMatchObject({ reason: 'github_unreachable' });
  });

  test('keeps since and the notification marker across wait points and a re-gate', async () => {
    const store = seed(['UI-1']);
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        failure_class: 'network',
        wait_point: 'gate_read',
        notified_at: 7
      },
      at: 5
    });
    const mq = driver(store, {
      merge: scriptedMerge(store, [
        moved(MOVED_HEAD),
        unreachable('verify_recheck'),
        unreachable('merge_command', 'rate_limit')
      ])
    });
    await mq.kick();

    await mq.kick();

    expect(entryOf(store).hold).toEqual({
      reason: 'github_unreachable',
      head_sha: HEAD,
      since: 5,
      failure_class: 'rate_limit',
      wait_point: 'merge_command',
      notified_at: 7
    });
  });

  test('writes one start and one end line across rejudges at changing wait points', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    const mq = driver(store, {
      timeline,
      merge: scriptedMerge(store, [
        unreachable('gate_read'),
        unreachable('verify_recheck'),
        unreachable('merge_command', 'rate_limit'),
        LANDED
      ])
    });

    for (let turn = 0; turn < 4; turn += 1) {
      await mq.kick();
    }

    expect(
      timeline.events.map((/** @type {any} */ e) => [e.seq, e.summary])
    ).toEqual([
      ['gh-github_unreachable-0', '머지 큐 · GitHub 연결 대기 — 게이트 읽기'],
      ['m4', '머지 큐 · squash 머지 완료'],
      ['gh-github_unreachable-0-end', '머지 큐 · GitHub 연결 대기 끝']
    ]);
  });

  test('holds on the connection wait when the post-merge confirm runs out on a transient read', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: scriptedMerge(store, [
        { ok: true, action: 'merge_unconfirmed', reason: 'merge_pending' }
      ]),
      observePr: async () => ({
        state: null,
        error: 'gh_failed',
        failure_class: 'network'
      })
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBeUndefined();
    expect(entryOf(store).hold).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'merge_confirm',
      // The first confirm poll (10 ms in) is where the wait first failed.
      since: 10
    });
  });

  test('still excludes on the confirm timeout when the last read saw OPEN', async () => {
    const store = seed(['UI-1']);
    let reads = 0;
    const mq = driver(store, {
      merge: scriptedMerge(store, [
        { ok: true, action: 'merge_unconfirmed', reason: 'merge_pending' }
      ]),
      observePr: async () => {
        reads += 1;
        return reads === 1
          ? { state: null, error: 'gh_failed', failure_class: 'network' }
          : { state: 'OPEN', error: null };
      }
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('merge_unconfirmed_timeout');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  /** The merge command's answer when its own post-merge read failed. */
  const CONFIRM_READ_FAILED = {
    ok: true,
    action: 'merge_unconfirmed',
    reason: 'merge_state_unconfirmed:gh_failed',
    failure_class: 'network',
    head_sha: THIRD_HEAD
  };

  test('writes no attempt line when the confirm wait ends on the connection wait', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    const mq = driver(store, {
      timeline,
      merge: scriptedMerge(store, [CONFIRM_READ_FAILED]),
      observePr: async () => ({
        state: null,
        error: 'gh_failed',
        failure_class: 'network'
      })
    });

    await mq.kick();

    expect(
      timeline.events.filter((/** @type {any} */ e) => /^m\d+$/.test(e.seq))
    ).toEqual([]);
  });

  test('writes the attempt line once the confirm wait ends on an exclusion', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    const mq = driver(store, {
      timeline,
      merge: scriptedMerge(store, [
        { ok: true, action: 'merge_unconfirmed', reason: 'merge_pending' }
      ]),
      observePr: async () => ({ state: 'OPEN', error: null })
    });

    await mq.kick();

    expect(
      timeline.events
        .filter((/** @type {any} */ e) => /^m\d+$/.test(e.seq))
        .map((/** @type {any} */ e) => e.seq)
    ).toEqual(['m1']);
  });

  test('excludes with the last read permanent class when the confirm runs out', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: scriptedMerge(store, [CONFIRM_READ_FAILED]),
      observePr: async () => ({
        state: null,
        error: 'gh_failed',
        failure_class: 'auth'
      })
    });

    await mq.kick();

    expect(mq.state().failures['UI-1']).toBe('merge_unconfirmed_timeout:auth');
  });

  test('pins a confirm-timeout class exclusion to the head the merge ran on', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: scriptedMerge(store, [CONFIRM_READ_FAILED]),
      observePr: async () => ({
        state: null,
        error: 'gh_failed',
        failure_class: 'auth'
      })
    });

    await mq.kick();

    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toMatchObject({
      head_sha: THIRD_HEAD
    });
  });

  test('pins a permanent failure exclusion to the head the failing read saw', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: scriptedMerge(store, [
        {
          ok: false,
          action: 'refused',
          reason: 'gh_failed:auth',
          failure_class: 'auth',
          head_sha: THIRD_HEAD
        }
      ])
    });

    await mq.kick();

    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toMatchObject({
      head_sha: THIRD_HEAD,
      reason: 'gh_failed:auth'
    });
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('holds only the item and keeps draining when a permanent failure never read the head', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = scriptedMerge(store, [
      {
        ok: false,
        action: 'refused',
        reason: 'gh_failed:auth',
        failure_class: 'auth',
        wait_point: 'gate_read',
        head_unread: true
      }
    ]);
    const mq = driver(store, { merge, headSha: () => null });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-1', 'UI-2']);
    expect(store.snapshot(WS).merge_queue).toMatchObject([
      {
        bead_id: 'UI-1',
        hold: {
          reason: 'github_head_unreadable',
          failure_class: 'auth',
          wait_point: 'gate_read'
        }
      }
    ]);
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
  });

  /**
   * Queue a completion root `UI-root` in its merge turn ahead of `others`.
   *
   * @param {string[]} others
   */
  function seedCompletionRoot(others) {
    const store = seed(['UI-root', ...others]);
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: HEAD,
        base_sha: MOVED_HEAD,
        merged_sha: null
      }
    });
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: store.snapshot(WS).completion_intents['UI-root'].subject
    });
    return store;
  }

  /**
   * A `merge` whose completion root never reads its head with an auth
   * failure, and that lands every other bead.
   *
   * @param {any} queue_store
   */
  function rootHeadUnreadMerge(queue_store) {
    return vi.fn(async (/** @type {string} */ bead_id) => {
      if (bead_id === 'UI-root') {
        return {
          ok: false,
          action: 'refused',
          reason: 'gh_failed:auth',
          failure_class: 'auth',
          wait_point: 'gate_read',
          head_unread: true
        };
      }
      landMerge(queue_store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
  }

  test('worker_decision_roundtrip refuses an unbound recovered reverify at the merge boundary', async () => {
    const real = seedCompletionRoot([]);
    const snapshot = structuredClone(real.snapshot(WS));
    snapshot.auto_merge = true;
    snapshot.completion_intents['UI-root'].worker_decision = { version: 1 };
    snapshot.merge_queue[0].authority = {
      source: 'auto_reverify',
      id: 'unbound',
      granted_at: 1,
      requested_head_sha: HEAD,
      target_base: 'main',
      reverify: {
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: HEAD,
        operation_id: 'old',
        script_path: 'verify',
        script_blob_sha: HEAD,
        comparisons: []
      }
    };
    const merge = vi.fn();
    const result = vi.fn();
    const mq = driver(
      { ...real, snapshot: () => snapshot },
      { merge, onCompletionResult: result }
    );

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(result).toHaveBeenCalledExactlyOnceWith(
      'UI-root',
      'UI-root',
      expect.objectContaining({
        action: 'refused',
        reason: 'worker_progress_unconfirmed'
      })
    );
  });

  test('hands an auto reverify back to its hold when automatic merge is off', async () => {
    const real = seedCompletionRoot([]);
    const snapshot = structuredClone(real.snapshot(WS));
    snapshot.auto_merge = false;
    const row = snapshot.merge_queue.find(
      (entry) => entry.bead_id === 'UI-root'
    );
    if (row?.authority) {
      row.authority.source = 'auto_reverify';
    } else if (row) {
      row.authority = {
        source: 'auto_reverify',
        id: 'auto-1',
        granted_at: 10,
        requested_head_sha: HEAD,
        target_base: 'main'
      };
    }
    const store = { ...real, snapshot: () => snapshot };
    const merge = vi.fn();
    const onCompletionResult = vi.fn();
    const mq = driver(store, { merge, onCompletionResult });

    await mq.kick();

    expect(merge).not.toHaveBeenCalled();
    expect(onCompletionResult).toHaveBeenCalledExactlyOnceWith(
      'UI-root',
      'UI-root',
      {
        ok: false,
        action: 'refused',
        reason: '자동 재검증 취소 · auto_merge_disabled'
      }
    );
  });

  test('puts a completion root on the head-unreadable hold when its merge turn never read the head', async () => {
    const store = seedCompletionRoot([]);
    const onCompletionResult = vi.fn();
    const mq = driver(store, {
      merge: rootHeadUnreadMerge(store),
      onCompletionResult
    });

    await mq.kick();

    expect(
      store
        .snapshot(WS)
        .merge_queue.find((/** @type {any} */ e) => e.bead_id === 'UI-root')
        ?.hold
    ).toMatchObject({
      reason: 'github_head_unreadable',
      failure_class: 'auth',
      wait_point: 'gate_read'
    });
    expect(onCompletionResult).not.toHaveBeenCalled();
  });

  test('merges the item behind a completion root held on an unread head', async () => {
    const store = seedCompletionRoot(['UI-2']);
    const merge = rootHeadUnreadMerge(store);
    const mq = driver(store, { merge, onCompletionResult: vi.fn() });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual([
      'UI-root',
      'UI-2'
    ]);
  });

  test('hands a completion root the last read permanent class when its confirm runs out', async () => {
    const store = seedCompletionRoot([]);
    const onCompletionResult = vi.fn();
    const mq = driver(store, {
      merge: vi.fn(async () => ({
        ok: true,
        action: 'merge_unconfirmed',
        reason: 'merge_pending',
        head_sha: HEAD
      })),
      observePr: async () => ({
        state: null,
        error: 'gh_failed',
        failure_class: 'unknown'
      }),
      onCompletionResult
    });

    await mq.kick();

    expect(onCompletionResult).toHaveBeenCalledWith('UI-root', 'UI-root', {
      ok: false,
      action: 'refused',
      reason: 'merge_unconfirmed_timeout:unknown'
    });
  });

  /**
   * Put the completion root back in `gating` on the connection wait its
   * observation wrote.
   *
   * @param {any} store
   */
  function waitRootGatingOnGithub(store) {
    store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'gating',
      subject: store.snapshot(WS).completion_intents['UI-root'].subject
    });
    store.setMergeHold(WS, {
      bead_id: 'UI-root',
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        failure_class: 'network',
        wait_point: 'gate_read'
      },
      at: 5
    });
  }

  test('merges the item behind a gating completion root on the connection wait', async () => {
    const store = seedCompletionRoot(['UI-2']);
    waitRootGatingOnGithub(store);
    const merge = rootHeadUnreadMerge(store);
    const mq = driver(store, { merge, onCompletionResult: vi.fn() });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-2']);
  });

  /**
   * Put the merging completion root on a standing connection wait.
   *
   * @param {any} store
   */
  function holdRootOnGithub(store) {
    store.setMergeHold(WS, {
      bead_id: 'UI-root',
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        failure_class: 'network',
        wait_point: 'merge_command',
        notified_at: 7
      },
      at: 5
    });
  }

  /**
   * A `merge` that reports the completion root merged and lands every other
   * bead.
   *
   * @param {any} queue_store
   */
  function rootMergedMerge(queue_store) {
    return vi.fn(async (/** @type {string} */ bead_id) => {
      if (bead_id !== 'UI-root') {
        landMerge(queue_store, bead_id);
      }
      return { ok: true, action: 'merged', reason: null };
    });
  }

  test('hands a merged completion root over with its connection wait standing', async () => {
    const store = seedCompletionRoot([]);
    holdRootOnGithub(store);
    /** @type {any[]} */
    const holds_at_handoff = [];
    const mq = driver(store, {
      merge: rootMergedMerge(store),
      onCompletionResult: () => {
        holds_at_handoff.push(
          store
            .snapshot(WS)
            .merge_queue.find((/** @type {any} */ e) => e.bead_id === 'UI-root')
            ?.hold
        );
      }
    });

    await mq.kick();

    expect(holds_at_handoff).toMatchObject([
      { reason: 'github_unreachable', since: 5, notified_at: 7 }
    ]);
  });

  test('merges the item behind a merged completion root that still waits for GitHub', async () => {
    const store = seedCompletionRoot(['UI-2']);
    holdRootOnGithub(store);
    const merge = rootMergedMerge(store);
    const mq = driver(store, {
      merge,
      // The cleanup pin read failed again: the intent re-gates the root and
      // keeps its connection wait.
      onCompletionResult: () => {
        store.setCompletionSubject(WS, {
          root_bead_id: 'UI-root',
          phase: 'gating',
          subject: store.snapshot(WS).completion_intents['UI-root'].subject
        });
      }
    });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual([
      'UI-root',
      'UI-2'
    ]);
  });

  test('does not wait on a gating completion root on the connection wait', async () => {
    const store = seedCompletionRoot([]);
    waitRootGatingOnGithub(store);
    const mq = driver(store, {
      merge: rootHeadUnreadMerge(store),
      onCompletionResult: vi.fn()
    });

    await mq.kick();

    expect(mq.state().waiting).toBeNull();
  });

  test('names the permanent hold by its class phrase on the history', async () => {
    const store = seed(['UI-1']);
    const timeline = recorder();
    const mq = driver(store, {
      timeline,
      merge: scriptedMerge(store, [
        {
          ok: false,
          action: 'refused',
          reason: 'gh_failed:auth',
          failure_class: 'auth',
          wait_point: 'gate_read',
          head_unread: true
        }
      ])
    });

    await mq.kick();

    expect(timeline.events.map((/** @type {any} */ e) => e.summary)).toEqual([
      '머지 큐 · GitHub 확인 실패 보류 — GitHub 인증 실패'
    ]);
  });

  test('re-gates in the same turn when the candidate moved before the merge command', async () => {
    const store = seed(['UI-1']);
    const merge = scriptedMerge(store, [moved(MOVED_HEAD), LANDED]);
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(2);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
  });

  test('excludes on the third consecutive move at the head the third recheck saw', async () => {
    const store = seed(['UI-1']);
    const merge = scriptedMerge(store, [
      moved(MOVED_HEAD),
      moved(MOVED_HEAD),
      moved(THIRD_HEAD)
    ]);
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge).toHaveBeenCalledTimes(3);
    expect(mq.state().failures['UI-1']).toBe('verify_candidate_moved');
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toMatchObject({
      head_sha: THIRD_HEAD,
      reason: 'verify_candidate_moved'
    });
  });

  test('keeps the exclusion when the enrolment its queue change drives reads the older gate head', async () => {
    const store = seed(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    // The poller's cache still holds the head the last gate read, taken
    // before the third recheck saw the branch move again.
    const observations = createPrObservationStore();
    observations.record(WS, 'UI-1', {
      pr: /** @type {any} */ ({
        number: 1,
        url: 'https://github.com/o/r/pull/1',
        state: 'OPEN',
        head_sha: MOVED_HEAD,
        base_ref: 'main'
      })
    });
    /** @type {Array<(ws: string) => void>} */
    const listeners = [];
    const row = [{ bead_id: 'UI-1', external: true }];
    const auto = createAutoMerge({
      workspace: WS,
      store,
      verifyState: () => ({
        declaration_state: 'present',
        base_sha: 'b'.repeat(40)
      }),
      headSha: (bead_id) => observations.get(WS, bead_id)?.pr?.head_sha ?? null,
      observedAt: (bead_id) =>
        observations.get(WS, bead_id)?.observed_at ?? null,
      baseRef: () => 'main',
      lane: () => row,
      candidates: () => row,
      subscribeQueueChanged: (fn) => {
        listeners.push(fn);
        return () => {};
      }
    });
    auto.start();
    const mq = driver(store, {
      merge: scriptedMerge(store, [
        moved(MOVED_HEAD),
        moved(MOVED_HEAD),
        moved(THIRD_HEAD),
        LANDED
      ]),
      notifyChanged: (/** @type {string} */ ws) => {
        for (const fn of [...listeners]) {
          fn(ws);
        }
      }
    });

    await mq.kick();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toMatchObject({
      head_sha: THIRD_HEAD
    });
  });

  test('starts no review session, resolver or failure for a connection wait', async () => {
    const store = seedManual(['UI-1']);
    const startAuto = vi.fn();
    const dispatchConflict = vi.fn();
    const mq = driver(store, {
      merge: vi.fn(),
      reviewSession: { startAuto },
      dispatchConflict,
      probeMergeability: async () => ({
        ok: false,
        kind: 'blocked',
        reason: 'github_unreachable',
        failure_class: 'network',
        wait_point: 'gate_read',
        head_sha: null,
        external: false
      })
    });

    await mq.kick();

    expect(startAuto).not.toHaveBeenCalled();
    expect(dispatchConflict).not.toHaveBeenCalled();
    expect(mq.state().failures['UI-1']).toBeUndefined();
  });

  test('stops the drain without a dequeue when the hold cannot be written', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = scriptedMerge(store, [unreachable('verify_recheck')]);
    vi.spyOn(store, 'setMergeHold').mockImplementation(() => {
      throw new Error('disk full');
    });
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-1']);
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
  });

  test('keeps draining when the rejudge writes an unchanged hold', async () => {
    const store = seed(['UI-1', 'UI-2']);
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        failure_class: 'network',
        wait_point: 'verify_recheck'
      },
      at: 5
    });
    const merge = scriptedMerge(store, [unreachable('verify_recheck')]);
    const mq = driver(store, { merge });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-1', 'UI-2']);
    expect(
      store.snapshot(WS).merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1']);
  });

  test('keeps a GitHub hold when a click promotes the row to a fresh manual authority', () => {
    // An automatically enrolled row: the click mints a fresh authority.
    const store = seed(['UI-1']);
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'github_unreachable', head_sha: HEAD },
      at: 5
    });

    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1', head_sha: HEAD, target_base: 'main' }]
    });

    expect(entryOf(store)).toMatchObject({
      authority: { source: 'manual' },
      hold: { reason: 'github_unreachable', since: 5 }
    });
  });

  test.each([['current'], ['failed']])(
    'keeps a GitHub hold when a review session settles %s',
    (outcome) => {
      const store = seedManual(['UI-1']);
      store.setMergeHold(WS, {
        bead_id: 'UI-1',
        hold: { reason: 'github_unreachable', head_sha: HEAD },
        at: 5
      });
      store.enqueueMergeManual(WS, {
        expected_revision: store.snapshot(WS).revision,
        entries: [{ bead_id: 'UI-1', head_sha: HEAD, target_base: 'main' }],
        review_session: { attempt_id: 'review:click', session_source: 'resume' }
      });

      const settled = store.settleReviewSession(WS, {
        attempt_id: 'review:click',
        outcome: /** @type {'current'|'failed'} */ (outcome),
        // A fresh review verdict, which would replace a review hold's reason.
        hold_reason: 'review_receipt_missing',
        final_head_sha: HEAD,
        head_moved_by_session: false,
        at: 900
      });

      expect(settled.ok).toBe(true);
      expect(entryOf(store).hold).toEqual({
        reason: 'github_unreachable',
        head_sha: HEAD,
        since: 5
      });
    }
  );

  test('reloads a GitHub hold with its class, point and marker', () => {
    const store = seed(['UI-1']);
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        failure_class: 'rate_limit',
        wait_point: 'merge_command',
        notified_at: 42
      },
      at: 5
    });

    store.__clearCacheForTest();

    expect(entryOf(store).hold).toEqual({
      reason: 'github_unreachable',
      head_sha: HEAD,
      since: 5,
      failure_class: 'rate_limit',
      wait_point: 'merge_command',
      notified_at: 42
    });
  });

  test('loads a hold written before the GitHub fields existed', () => {
    const store = seed(['UI-1']);
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.merge_queue[0].hold = {
      reason: 'github_unreachable',
      head_sha: HEAD,
      since: 3
    };
    fs.writeFileSync(file, JSON.stringify(raw));

    store.__clearCacheForTest();

    expect(entryOf(store).hold).toEqual({
      reason: 'github_unreachable',
      head_sha: HEAD,
      since: 3
    });
  });

  test('counts a hold that returns after a release as a new one', () => {
    const store = seed(['UI-1']);
    const hold = {
      reason: 'github_unreachable',
      head_sha: HEAD,
      failure_class: 'network',
      wait_point: 'gate_read'
    };
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { ...hold, notified_at: 7 },
      at: 5
    });
    store.setMergeHold(WS, { bead_id: 'UI-1', hold: null, at: 6 });

    store.setMergeHold(WS, { bead_id: 'UI-1', hold, at: 9 });

    expect(entryOf(store).hold).toEqual({ ...hold, since: 9 });
  });

  test('drops the marker and restarts since when the hold reason changes', () => {
    const store = seed(['UI-1']);
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'github_head_unreadable',
        head_sha: '',
        failure_class: 'auth',
        wait_point: 'gate_read',
        notified_at: 7
      },
      at: 5
    });

    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        failure_class: 'network',
        wait_point: 'gate_read'
      },
      at: 9
    });

    expect(entryOf(store).hold).toEqual({
      reason: 'github_unreachable',
      head_sha: HEAD,
      since: 9,
      failure_class: 'network',
      wait_point: 'gate_read'
    });
  });
});

describe('worker/merge-queue — GitHub hold notification (UI-aui8 §3.6, §3.8)', () => {
  const HEAD = 'a'.repeat(40);
  /** The default of `merge_github_wait_notify_seconds`, in ms. */
  const NOTIFY_MS = 30 * 60 * 1000;
  /** The connection wait the scripted merge turn answers. */
  const UNREACHABLE = {
    ok: false,
    action: 'refused',
    reason: 'github_unreachable',
    failure_class: 'network',
    wait_point: 'verify_recheck',
    head_sha: HEAD
  };
  /** A permanent failure whose PR head was never read. */
  const HEAD_UNREAD = {
    ok: false,
    action: 'refused',
    reason: 'gh_failed:auth',
    failure_class: 'auth',
    wait_point: 'gate_read',
    head_unread: true
  };

  /**
   * A `merge` that answers UI-1 from a script, call by call (the last entry
   * repeats), and lands every other bead.
   *
   * @param {any} queue_store
   * @param {any[]} script
   */
  function scriptedMerge(queue_store, script) {
    return vi.fn(async (/** @type {string} */ bead_id) => {
      const next =
        bead_id !== 'UI-1'
          ? 'landed'
          : script.length > 1
            ? script.shift()
            : script[0];
      if (next === 'landed') {
        landMerge(queue_store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      }
      return next;
    });
  }

  /**
   * @param {any} queue_store
   */
  function entryOf(queue_store) {
    return queue_store
      .snapshot(WS)
      .merge_queue.find((/** @type {any} */ e) => e.bead_id === 'UI-1');
  }

  test('stays quiet while the connection wait is younger than its notify setting', async () => {
    const store = seed(['UI-1']);
    const announce = vi.fn();
    let t = 1_000;
    const mq = driver(store, {
      now: () => t,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [UNREACHABLE])
    });
    await mq.kick();
    t += NOTIFY_MS - 1;

    await mq.kick();

    expect(announce).not.toHaveBeenCalled();
  });

  test('notifies the connection wait once it has stood its notify setting', async () => {
    const store = seed(['UI-1']);
    const announce = vi.fn();
    let t = 1_000;
    const mq = driver(store, {
      now: () => t,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [UNREACHABLE])
    });
    await mq.kick();
    t += NOTIFY_MS;

    await mq.kick();

    expect(announce.mock.calls).toEqual([
      [
        {
          bead_id: 'UI-1',
          reason: 'github_unreachable',
          since: 1_000,
          head_sha: HEAD,
          failure_class: 'network',
          wait_point: 'verify_recheck'
        }
      ]
    ]);
  });

  test('notifies one connection wait only once across rejudges', async () => {
    const store = seed(['UI-1']);
    const announce = vi.fn();
    let t = 1_000;
    const mq = driver(store, {
      now: () => t,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [UNREACHABLE])
    });
    await mq.kick();
    t += NOTIFY_MS;
    await mq.kick();
    t += NOTIFY_MS;

    await mq.kick();

    expect(announce).toHaveBeenCalledTimes(1);
  });

  test('marks the hold before it sends', async () => {
    const store = seed(['UI-1']);
    /** @type {unknown[]} */
    const marker_at_send = [];
    let t = 1_000;
    const mq = driver(store, {
      now: () => t,
      announceGithubHold: () => {
        marker_at_send.push(entryOf(store).hold.notified_at);
      },
      merge: scriptedMerge(store, [UNREACHABLE])
    });
    await mq.kick();
    t += NOTIFY_MS;

    await mq.kick();

    expect(marker_at_send).toEqual([1_000 + NOTIFY_MS]);
  });

  test('sends one push across a restart', async () => {
    const store = seed(['UI-1']);
    const announce = vi.fn();
    let t = 1_000;
    const merge = scriptedMerge(store, [UNREACHABLE]);
    const first = driver(store, {
      now: () => t,
      announceGithubHold: announce,
      merge
    });
    await first.kick();
    t += NOTIFY_MS;
    await first.kick();
    first.stop();
    store.__clearCacheForTest();
    const restarted = driver(store, {
      now: () => t,
      announceGithubHold: announce,
      merge
    });
    t += NOTIFY_MS;

    await restarted.kick();

    expect(announce).toHaveBeenCalledTimes(1);
  });

  test('counts a stored hold without a marker as not yet notified', async () => {
    const store = seed(['UI-1']);
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.merge_queue[0].hold = {
      reason: 'github_unreachable',
      head_sha: HEAD,
      since: 3
    };
    fs.writeFileSync(file, JSON.stringify(raw));
    store.__clearCacheForTest();
    const announce = vi.fn();
    const mq = driver(store, {
      now: () => 3 + NOTIFY_MS,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [UNREACHABLE])
    });

    await mq.kick();

    expect(announce.mock.calls).toMatchObject([
      [{ bead_id: 'UI-1', reason: 'github_unreachable', since: 3 }]
    ]);
  });

  test('sends no recovery notification when the wait ends in a merge', async () => {
    const store = seed(['UI-1']);
    const announce = vi.fn();
    let t = 1_000;
    const mq = driver(store, {
      now: () => t,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [UNREACHABLE, UNREACHABLE, 'landed'])
    });
    await mq.kick();
    t += NOTIFY_MS;
    await mq.kick();

    await mq.kick();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  test('reads the notify wait from the timing setting', async () => {
    __setTimingOverridesForTest({ merge_github_wait_notify_seconds: 300 });
    const store = seed(['UI-1']);
    const announce = vi.fn();
    let t = 1_000;
    const mq = driver(store, {
      now: () => t,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [UNREACHABLE])
    });
    await mq.kick();
    t += 300 * 1000;

    await mq.kick();

    expect(announce).toHaveBeenCalledTimes(1);
  });

  test('notifies a hold whose head was never read once, on entry', async () => {
    const store = seed(['UI-1']);
    const announce = vi.fn();
    const mq = driver(store, {
      now: () => 1_000,
      headSha: () => null,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [HEAD_UNREAD])
    });
    await mq.kick();

    await mq.kick();

    expect(announce.mock.calls).toEqual([
      [
        {
          bead_id: 'UI-1',
          reason: 'github_head_unreadable',
          since: 1_000,
          head_sha: '',
          failure_class: 'auth',
          wait_point: 'gate_read'
        }
      ]
    ]);
  });

  test('keeps draining when the hold push throws', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = scriptedMerge(store, [HEAD_UNREAD]);
    const mq = driver(store, {
      now: () => 1_000,
      headSha: () => null,
      announceGithubHold: () => {
        throw new Error('discord down');
      },
      merge
    });

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-1', 'UI-2']);
  });

  test('does not retry a hold push that failed', async () => {
    const store = seed(['UI-1']);
    const announce = vi.fn(async () => {
      throw new Error('discord down');
    });
    const mq = driver(store, {
      now: () => 1_000,
      headSha: () => null,
      announceGithubHold: announce,
      merge: scriptedMerge(store, [HEAD_UNREAD])
    });
    await mq.kick();

    await mq.kick();

    expect(announce).toHaveBeenCalledTimes(1);
  });

  /**
   * The store with a `setMergeHold` that throws for the writes `fails` picks.
   *
   * @param {any} queue_store
   * @param {(input: any) => boolean} fails
   */
  function failingHoldWrites(queue_store, fails) {
    return {
      ...queue_store,
      setMergeHold: (/** @type {string} */ ws, /** @type {any} */ input) => {
        if (fails(input)) {
          throw new Error('queue file unwritable');
        }
        return queue_store.setMergeHold(ws, input);
      }
    };
  }

  test('ends the drain when the hold marker write fails', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = scriptedMerge(store, [HEAD_UNREAD]);
    const mq = driver(
      failingHoldWrites(
        store,
        (input) => typeof input.hold?.notified_at === 'number'
      ),
      {
        now: () => 1_000,
        headSha: () => null,
        announceGithubHold: vi.fn(),
        merge
      }
    );

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-1']);
  });

  /**
   * Queue UI-1 on a standing connection wait ahead of `others`.
   *
   * @param {string[]} others
   */
  function seedHeld(others) {
    const store = seed(['UI-1', ...others]);
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        failure_class: 'network',
        wait_point: 'gate_read'
      },
      at: 5
    });
    return store;
  }

  /** A permanent refusal at a head the turn read. */
  const AUTH_AT_HEAD = {
    ok: false,
    action: 'refused',
    reason: 'gh_failed:auth',
    failure_class: 'auth',
    head_sha: HEAD
  };

  test('keeps the item queued without an exclusion when its hold release fails', async () => {
    const store = seedHeld([]);
    const mq = driver(
      failingHoldWrites(store, (input) => input.hold === null),
      { merge: scriptedMerge(store, [AUTH_AT_HEAD]) }
    );

    await mq.kick();

    expect(entryOf(store)).toBeDefined();
    expect(store.snapshot(WS).auto_merge_skips?.['UI-1']).toBeUndefined();
  });

  test('ends the drain when a hold release fails', async () => {
    const store = seedHeld(['UI-2']);
    const merge = scriptedMerge(store, [AUTH_AT_HEAD]);
    const mq = driver(
      failingHoldWrites(store, (input) => input.hold === null),
      { merge }
    );

    await mq.kick();

    expect(merge.mock.calls.map((call) => call[0])).toEqual(['UI-1']);
  });

  test('writes no end line when a hold release fails', async () => {
    const store = seedHeld([]);
    /** @type {any[]} */
    const events = [];
    const mq = driver(
      failingHoldWrites(store, (input) => input.hold === null),
      {
        timeline: { append: (/** @type {any} */ e) => events.push(e) },
        merge: scriptedMerge(store, [AUTH_AT_HEAD])
      }
    );

    await mq.kick();

    expect(events.map((e) => e.summary)).not.toContain(
      '머지 큐 · GitHub 연결 대기 끝'
    );
  });
});

test('promotes an existing slot once and skips the ordinary probe for a pinned click', async () => {
  const store = seed(['UI-1']);
  const pin = {
    bead_id: 'UI-1',
    pr_url: 'https://github.com/o/r/pull/304',
    pr_number: 304,
    head_sha: 'a'.repeat(40),
    target_base: 'main'
  };
  const request = () => store.forceDirectMerge(WS, pin);
  const first = request();
  const probeMergeability = vi.fn();
  const merge = vi.fn(async () => ({
    ok: true,
    action: 'merged',
    reason: null
  }));

  const duplicate = request();
  const restored = createQueueStore();
  await driver(restored, { merge, probeMergeability }).kick();

  expect(duplicate.queue.merge_queue).toEqual(first.queue.merge_queue);
  expect(merge).toHaveBeenCalledTimes(1);
  expect(probeMergeability).not.toHaveBeenCalled();
});

test('revokes a direct click when cancelled before its turn', () => {
  const store = seed(['UI-1']);
  const pin = {
    bead_id: 'UI-1',
    pr_url: 'https://github.com/o/r/pull/304',
    pr_number: 304,
    head_sha: 'a'.repeat(40),
    target_base: 'main'
  };
  const queued = store.forceDirectMerge(WS, pin);
  const authority = queued.queue.merge_queue[0].authority;
  if (!authority) {
    throw new Error('missing authority');
  }

  store.cancelMerge(WS, {
    bead_id: 'UI-1',
    expected_revision: queued.queue.revision
  });
  const spent = store.recordDirectMerge(WS, authority, 'calling');

  expect(spent.ok).toBe(false);
});

describe('worker/merge-queue — a queued PR that turned draft (UI-yvny §1)', () => {
  const HEAD = 'a'.repeat(40);
  const DRAFT = {
    ok: false,
    kind: /** @type {const} */ ('blocked'),
    reason: 'pr_draft',
    head_sha: HEAD,
    base_ref: 'main',
    head_ref: 'UI-1',
    external: false
  };
  const CLEAN = { ...DRAFT, ok: true, kind: 'clean', reason: null };

  /** @param {ReturnType<typeof seed>} store */
  function landing(store) {
    return vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
  }

  test('leaves without a merge command, an exclusion or a failure while the next item merges', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const merge = landing(store);
    const mq = driver(store, {
      merge,
      probeMergeability: async (/** @type {string} */ bead_id) =>
        bead_id === 'UI-1' ? DRAFT : CLEAN
    });

    await mq.kick();

    expect(merge.mock.calls).toEqual([['UI-2']]);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
    expect(mq.state().failures).toEqual({});
  });

  test.each(['pr_draft', 'merge_decision_pending'])(
    'leaves without an exclusion when only the pre-send check saw %s',
    async (reason) => {
      const store = seed(['UI-1']);
      const mq = driver(store, {
        probeMergeability: async () => CLEAN,
        merge: async () => ({
          ok: false,
          action: 'refused',
          reason,
          head_sha: HEAD
        })
      });

      await mq.kick();

      expect(store.snapshot(WS).merge_queue).toEqual([]);
      expect(store.snapshot(WS).auto_merge_skips).toEqual({});
    }
  );

  test('opens no resolution session after a conflicting PR turned draft before the dispatch', async () => {
    const store = seed(['UI-1']);
    const mq = driver(store, {
      merge: vi.fn(),
      probeMergeability: async () => ({ ...CLEAN, kind: 'dirty' }),
      dispatchConflict: async () => ({
        ok: false,
        action: 'refused',
        reason: 'pr_draft'
      })
    });

    await mq.kick();

    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('puts a completion root back to gating and lets the next item merge', async () => {
    const store = seed(['UI-root', 'UI-2']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const subject = {
      role: /** @type {const} */ ('root'),
      bead_id: 'UI-root',
      pr_url: 'https://github.com/o/r/pull/1',
      head_sha: HEAD,
      base_sha: 'b'.repeat(40),
      merged_sha: null
    };
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject
    });
    store.prepareCompletionOp(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      op: {
        op_id: 'merge-op',
        kind: 'merge_subject',
        failure_key: createCompletionFailureKey({
          stage: 'merge_subject',
          reason: 'merge_ready',
          subject_sha: HEAD,
          base_sha: subject.base_sha,
          evidence: {}
        }),
        attempt_id: null,
        status: 'prepared'
      }
    });
    const merge = landing(store);
    const completion = createCompletionActionDriver({
      workspace: WS,
      store,
      prActions: { completionGate: async () => ({ ok: false, reason: 'x' }) }
    });
    const mq = driver(store, {
      merge,
      probeMergeability: async (/** @type {string} */ bead_id) =>
        bead_id === 'UI-root' ? DRAFT : CLEAN,
      onCompletionResult: completion.onMergeResult
    });

    await mq.kick();

    expect(merge.mock.calls).toEqual([['UI-2']]);
    expect(store.snapshot(WS)).toMatchObject({
      merge_queue: [],
      auto_merge_skips: {},
      completion_intents: {
        'UI-root': { phase: 'gating', terminal_reason: null }
      }
    });
  });
});

describe('worker/merge-queue — sent merges and refused rounds (UI-yvny §4)', () => {
  const HEAD = 'a'.repeat(40);
  const PR_URL = 'https://github.com/o/r/pull/1';
  const CLEAN = {
    ok: true,
    kind: /** @type {const} */ ('clean'),
    reason: null,
    head_sha: HEAD,
    base_ref: 'main',
    head_ref: 'UI-1',
    external: false
  };

  /** @param {string} bead_id */
  const send = (bead_id) => ({
    request_id: 'request-1',
    bead_id,
    pr_url: PR_URL,
    head_sha: HEAD,
    target_base: 'main',
    turn_id: null,
    sent_at: 0,
    deadline_at: 30,
    process: null,
    exit: null
  });

  /**
   * A completion root whose merge turn is prepared, ahead of `UI-2`. Its gate
   * always passes.
   */
  function rootAhead() {
    const store = seed(['UI-root', 'UI-2']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const subject = {
      role: /** @type {const} */ ('root'),
      bead_id: 'UI-root',
      pr_url: PR_URL,
      head_sha: HEAD,
      base_sha: 'b'.repeat(40),
      merged_sha: null
    };
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-UI-root',
      target_base: 'main',
      subject
    });
    store.prepareCompletionOp(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      op: {
        op_id: 'merge-op',
        kind: 'merge_subject',
        failure_key: createCompletionFailureKey({
          stage: 'merge_subject',
          reason: 'merge_ready',
          subject_sha: HEAD,
          base_sha: subject.base_sha,
          evidence: {}
        }),
        attempt_id: null,
        status: 'prepared'
      }
    });
    const completion = createCompletionActionDriver({
      workspace: WS,
      store,
      prActions: {
        completionGate: async () => ({
          ok: true,
          target_base: 'main',
          base_sha: subject.base_sha,
          subject,
          verdict: { enabled: true, tier: 'eligible' },
          evidence: {}
        })
      }
    });
    return { store, completion };
  }

  test('waits for an unconfirmed merge until the deadline its send stored', async () => {
    const store = seed(['UI-1']);
    const clock = fakeClock();
    const mq = driver(store, {
      now: clock.now,
      setTimer: clock.setTimer,
      merge: async () => ({
        ok: false,
        action: 'merge_unconfirmed',
        reason: 'merge_pending',
        confirm_deadline_at: 30
      })
    });

    await mq.kick();

    expect(clock.now()).toBe(30);
    expect(mq.state().failures['UI-1']).toBe('merge_unconfirmed_timeout');
  });

  test('asks an open send for its outcome without probing the PR first', async () => {
    const store = seed(['UI-1']);
    store.recordMergeSend(WS, send('UI-1'));
    const probeMergeability = vi.fn(async () => CLEAN);
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      landMerge(store, bead_id);
      return { ok: true, action: 'already_merged', reason: null };
    });

    await driver(store, { merge, probeMergeability }).kick();

    expect(merge).toHaveBeenCalledTimes(1);
    expect(probeMergeability).not.toHaveBeenCalled();
  });

  test('merges the item behind a root refused before its send', async () => {
    const { store, completion } = rootAhead();
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      if (bead_id === 'UI-root') {
        return { ok: false, action: 'refused', reason: 'gate_blocked' };
      }
      landMerge(store, bead_id);
      return { ok: true, action: 'merged', reason: null };
    });
    const mq = driver(store, {
      merge,
      probeMergeability: async () => CLEAN,
      onCompletionResult: completion.onMergeResult
    });

    await mq.kick();

    expect(merge.mock.calls).toEqual([['UI-root'], ['UI-2']]);
    expect(
      store.snapshot(WS).merge_queue.map((entry) => entry.bead_id)
    ).toEqual(['UI-root']);
  });

  test('waits for the outcome of a send refused without a known reason before the next item', async () => {
    const { store, completion } = rootAhead();
    store.recordMergeSend(WS, send('UI-root'));
    /** @type {string[]} */
    const events = [];
    const mq = driver(store, {
      merge: async (/** @type {string} */ bead_id) => {
        events.push(bead_id);
        if (bead_id === 'UI-root') {
          return {
            ok: false,
            action: 'refused',
            reason: 'merge_failed:unknown',
            confirm_deadline_at: 30
          };
        }
        landMerge(store, bead_id);
        return { ok: true, action: 'merged', reason: null };
      },
      probeMergeability: async () => CLEAN,
      observePr: async () => {
        events.push('observed');
        return { state: 'OPEN', error: null };
      },
      onCompletionResult: completion.onMergeResult
    });

    await mq.kick();

    expect(events).toEqual([
      'UI-root',
      'observed',
      'observed',
      'observed',
      'UI-2'
    ]);
    expect(store.snapshot(WS).completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      terminal_reason: null
    });
  });

  /**
   * Merge a PR whose conflict comes and goes between two reads of one commit,
   * ahead of `UI-2`. The probe and the read that follows it never agree.
   *
   * @param {ReturnType<typeof seed>} store
   * @param {string} bead_id
   * @param {any} [deps]
   */
  function flickering(store, bead_id, deps = {}) {
    /** @type {string[]} */
    const turns = [];
    let dirty = false;
    const mq = driver(store, {
      merge: async (/** @type {string} */ merged) => {
        turns.push(`merge ${merged}`);
        if (merged !== bead_id) {
          landMerge(store, merged);
          return { ok: true, action: 'merged', reason: null };
        }
        if (turns.length > 20) {
          mq.stop();
        }
        return {
          ok: false,
          action: 'refused',
          reason: 'conflict_resolution_required',
          head_sha: HEAD
        };
      },
      probeMergeability: async (/** @type {string} */ probed) => {
        dirty = probed === bead_id && !dirty;
        return { ...CLEAN, kind: dirty ? 'dirty' : 'clean' };
      },
      dispatchConflict: async (/** @type {string} */ dispatched) => {
        turns.push(`resolve ${dispatched}`);
        return { ok: false, action: 'refused', reason: 'mergeability_changed' };
      },
      ...deps
    });
    return { mq, turns };
  }

  test('hands a root whose conflict keeps changing back after three reads and merges the next item', async () => {
    const { store, completion } = rootAhead();
    const { mq, turns } = flickering(store, 'UI-root', {
      onCompletionResult: completion.onMergeResult
    });

    await mq.kick();

    expect(turns).toEqual([
      'resolve UI-root',
      'merge UI-root',
      'resolve UI-root',
      'merge UI-2'
    ]);
    expect(store.snapshot(WS).completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      merge_retry: { head_sha: HEAD, reason: 'mergeability_changed' }
    });
  });

  test('excludes the commit of an item whose conflict keeps changing', async () => {
    const store = seed(['UI-1', 'UI-2']);
    const { mq, turns } = flickering(store, 'UI-1');

    await mq.kick();

    expect(turns).toHaveLength(4);
    expect(turns.at(-1)).toBe('merge UI-2');
    expect(store.snapshot(WS).auto_merge_skips['UI-1']).toMatchObject({
      head_sha: HEAD,
      reason: 'mergeability_changed'
    });
  });

  describe('when a new [머지] replaces a send whose answer is overdue', () => {
    /**
     * The merge of `bead_id` never answers. While its last observation runs, a
     * person asks for the same commit again.
     *
     * @param {ReturnType<typeof seed>} store
     * @param {string} bead_id
     * @param {any} [deps]
     */
    async function replaced(store, bead_id, deps = {}) {
      store.recordMergeSend(WS, send(bead_id));
      const clock = fakeClock();
      /** @type {Array<string|undefined>} */
      const authorities = [];
      /** @type {string|undefined} */
      let authority_id;
      const mq = driver(store, {
        now: clock.now,
        setTimer: clock.setTimer,
        merge: async () => {
          const { authority } = store.snapshot(WS).merge_queue[0];
          authorities.push(authority?.id);
          return authority?.direct
            ? { ok: true, action: 'cleanup_pending', reason: null }
            : {
                ok: false,
                action: 'merge_unconfirmed',
                reason: 'merge_pending',
                confirm_deadline_at: 30
              };
        },
        observePr: async () => {
          if (clock.now() >= 30) {
            ({ authority_id } = store.forceDirectMerge(WS, {
              bead_id,
              pr_url: PR_URL,
              pr_number: 1,
              head_sha: HEAD,
              target_base: 'main'
            }));
          }
          return { state: 'OPEN', error: null };
        },
        ...deps
      });
      await mq.kick();
      return { authorities, authority_id };
    }

    test('leaves the new row of an item to its own turn', async () => {
      const store = seed(['UI-1']);

      const { authorities, authority_id } = await replaced(store, 'UI-1');

      expect(authorities.at(-1)).toBe(authority_id);
      expect(store.snapshot(WS).auto_merge_skips).toEqual({});
    });

    test('refuses nothing in the new request of a completion root', async () => {
      const { store, completion } = rootAhead();
      store.dequeueMerge(WS, 'UI-2');

      const { authorities, authority_id } = await replaced(store, 'UI-root', {
        onCompletionResult: completion.onMergeResult
      });

      expect(authorities.at(-1)).toBe(authority_id);
      expect(store.snapshot(WS).direct_merges?.['UI-root']).toBeUndefined();
    });
  });
});
