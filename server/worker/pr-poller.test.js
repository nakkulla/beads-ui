import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi
} from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __resetTimingSettingsForTest,
  __setTimingOverridesForTest
} from '../timing-settings.js';
import { createActivityStore } from './activity-store.js';
import { beadDeferLockKey } from './bead-defer.js';
import { createLockManager } from './locks.js';
import { evaluateMergeGate, observedReviewReceiptState } from './merge-gate.js';
import { createPrObservationStore } from './pr-observations.js';
import { createPrPoller, resolvePrRef } from './pr-poller.js';
import { __resetQueueEventsForTest, emitQueueChanged } from './queue-events.js';
import { createQueueStore } from './queue-store.js';
import {
  __resetRepoOpsDisplayForTest,
  recordRepoOpsDisplay,
  refreshRepoOpsDisplay,
  repoOpsDisplayFor,
  repoOpsVerifyPolicy,
  repoOpsVerifyReceiptState
} from './repo-ops-display.js';

const SHA = 'a'.repeat(40);
const NEW_SHA = 'c'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const PR_URL = 'https://github.com/o/r/pull/304';

test.each([
  { state: 'OPEN', patch: {}, accepted: true },
  { state: 'MERGED', patch: { merge_sha: NEW_SHA }, accepted: true },
  { state: 'MERGED', patch: {}, accepted: false },
  { state: 'CLOSED', patch: {}, accepted: false },
  { state: 'OPEN', patch: { number: 999 }, accepted: false },
  { state: 'OPEN', patch: { head_sha: NEW_SHA }, accepted: false },
  { state: 'OPEN', patch: { head_ref: 'other' }, accepted: false },
  { state: 'OPEN', patch: { base_ref: 'other' }, accepted: false },
  {
    state: 'OPEN',
    patch: { url: 'https://github.com/x/y/pull/304' },
    accepted: false
  }
])(
  'late delivery observes only the recorded $state PR with $patch without demand',
  async ({ state, patch, accepted }) => {
    const onMerged = vi.fn(async () => ({ ok: true }));
    const external = externalOf([
      { bead_id: 'UI-1', pr_url: PR_URL },
      { bead_id: 'UI-2', pr_url: 'https://github.com/o/r/pull/200' }
    ]);
    const { poller, prDetail } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      originSlug: 'o/r',
      subscribers: 0,
      onMerged,
      external,
      detail: {
        state: 'ok',
        data: detailOf(/** @type {any} */ ({ state, ...patch }))
      }
    });
    const adopt = vi.fn(async () => true);

    await poller.observeRetryPr({
      bead_id: 'UI-1',
      pr_url: PR_URL,
      head_sha: SHA,
      target_base: 'main',
      adopt
    });

    expect(prDetail.mock.calls).toEqual([['/repo', 304]]);
    expect(external.refresh).not.toHaveBeenCalled();
    expect(adopt).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(onMerged).toHaveBeenCalledTimes(
      accepted && state === 'MERGED' ? 1 : 0
    );
  }
);

afterEach(() => {
  vi.useRealTimers();
  __resetTimingSettingsForTest();
  __resetQueueEventsForTest();
  __resetRepoOpsDisplayForTest();
});

/**
 * @param {Partial<import('./gh.js').PrDetail>} [pr]
 * @returns {import('./gh.js').PrDetail}
 */
function detailOf(pr = {}) {
  return {
    number: 304,
    url: PR_URL,
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    merge_state_status: 'CLEAN',
    head_ref: 'UI-1',
    base_ref: 'main',
    head_sha: SHA,
    ...pr
  };
}

/**
 * A queue snapshot with one bead in `pr_wait` whose attempt records the PR.
 *
 * @param {{ pr_wait?: string[], pr_number?: number|null, pr_url?: string, discard_operations?: Record<string, any> }} [input]
 */
function queueOf(input = {}) {
  const ids = input.pr_wait ?? ['UI-1'];
  /** @type {Record<string, any>} */
  const attempts = {};
  for (const id of ids) {
    attempts[`att-${id}`] = {
      attempt_id: `att-${id}`,
      bead_id: id,
      status: 'done',
      finished_at: 100,
      verify_result: {
        ok: true,
        reason: 'ok',
        pr_url: input.pr_url ?? PR_URL,
        pr_number: input.pr_number === undefined ? 304 : input.pr_number
      }
    };
  }
  return {
    revision: 1,
    auto_advance: false,
    exec_defaults: {},
    slots: 2,
    queue: [],
    pr_wait: ids.map((bead_id) => ({ bead_id, added_at: 1 })),
    done: [],
    attempts,
    admission: {},
    discard_operations: input.discard_operations ?? {},
    cleanup_failed: {}
  };
}

/**
 * @param {{ verify_script_path?: string|null, receipt?: any }} [input]
 */
function repoOperations(input = {}) {
  const receipt = {
    state: 'succeeded',
    head_sha: SHA,
    ok: true,
    reason: 'ok',
    effective_base_sha: BASE_SHA,
    candidate_tree_sha: 'd'.repeat(40),
    script_object_type: 'blob',
    script_mode: '100755',
    script_blob_sha: 'e'.repeat(40)
  };
  return {
    hasConfig: vi.fn(async () => ({
      ok: true,
      present: true,
      verify_script_path:
        input.verify_script_path === undefined
          ? 'repo-ops/script/verify'
          : input.verify_script_path
    })),
    ensureVerify: vi.fn(async (/** @type {any} */ input) => {
      void input;
      return {
        ok: true,
        operation_id: 'verify-op',
        timeout_ms: 1000
      };
    }),
    waitForTerminal: vi.fn(async () => input.receipt ?? receipt),
    verifyReceipt: vi.fn(() => input.receipt ?? receipt)
  };
}

/**
 * @param {{
 *   queue?: any,
 *   detail?: any,
 *   subscribers?: number,
 *   observations?: any,
 *   activity?: any,
 *   readIssue?: any,
 *   gitRun?: (args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   originSlug?: string,
 *   resolveBase?: any,
 *   repoOperations?: any,
 *   landingTurns?: import('./verification-turns.js').LandingTurns,
 *   onMerged?: any,
 *   onDeployment?: any,
 *   onDiscardObservation?: any,
 *   external?: any,
 *   actionInFlight?: (bead_id: string) => boolean,
 *   timing_interval?: boolean
 * }} [input]
 */
function makePoller(input = {}) {
  const queue = input.queue ?? queueOf();
  const prDetail = vi.fn(async () =>
    typeof input.detail === 'function'
      ? input.detail()
      : (input.detail ?? { state: 'ok', data: detailOf() })
  );
  const observations = input.observations ?? createPrObservationStore();
  const activity = input.activity ?? createActivityStore();
  const notifyChanged = vi.fn();
  const store = {
    snapshot: () => queue,
    reconcileExternalPrWait: vi.fn(() => ({ ok: true })),
    dropClosedVerifyRepair: vi.fn(() => ({ ok: true })),
    promoteMergedExternal: vi.fn((_workspace, values) => {
      if (
        queue.pr_wait.some(
          (/** @type {any} */ entry) => entry.bead_id === values.bead_id
        )
      ) {
        return { ok: false };
      }
      queue.pr_wait.push({
        bead_id: values.bead_id,
        added_at: 1,
        merge_sha: values.merge_sha,
        head_ref: values.head_ref,
        pr_url: values.pr_url
      });
      return { ok: true };
    }),
    recordCleanupFailure: vi.fn((_workspace, values) => {
      queue.cleanup_failed[values.bead_id] = values;
      return { ok: true };
    })
  };
  const gitRun = input.gitRun ?? null;
  const poller = createPrPoller({
    workspace: '/ws',
    repo: '/repo',
    store,
    gh: {
      prDetail,
      ...(input.originSlug
        ? { repoSlug: async () => input.originSlug || null }
        : {})
    },
    observations,
    readIssue:
      input.readIssue ?? (async () => ({ metadata: { route: 'quick_fix' } })),
    ...(gitRun ? { gitRun } : {}),
    activity,
    getSubscriberCount: () => input.subscribers ?? 1,
    resolveBase:
      input.resolveBase ??
      (async () => ({ ok: true, base: 'main', base_oid: BASE_SHA })),
    repoOperations: input.repoOperations,
    landingTurns: input.landingTurns,
    onMerged: input.onMerged,
    onDiscardObservation: input.onDiscardObservation,
    external: input.external,
    actionInFlight: input.actionInFlight ?? (() => false),
    notifyChanged,
    ...(input.timing_interval ? {} : { intervalSeconds: 0 }),
    sleep: async () => {},
    now: () => 5000
  });
  return { poller, prDetail, observations, activity, notifyChanged, store };
}

/**
 * An external registry stub: the rows a bd scan would have produced.
 *
 * @param {Array<{ bead_id: string, pr_url?: string, pr_number?: number|null }>} rows
 */
function externalOf(rows) {
  const refresh = vi.fn(async () => {});
  return {
    refresh,
    list: () =>
      rows.map((r, i) => ({
        bead_id: r.bead_id,
        pr_url: r.pr_url ?? PR_URL,
        pr_number: r.pr_number === undefined ? 304 : r.pr_number,
        added_at: i + 1
      }))
  };
}

/**
 * Yield until `read` reports something, bounded so a real regression still
 * fails instead of hanging. Counting individual microtasks would re-break
 * every time an awaited step is added to the observation path.
 *
 * @param {() => unknown} read
 */
async function settle(read) {
  for (let i = 0; i < 50 && !read(); i += 1) {
    await Promise.resolve();
  }
  return read();
}

describe('worker/pr-poller — gating (worker-phase2 §4)', () => {
  test('makes no gh call without subscribers', async () => {
    const { poller, prDetail } = makePoller({ subscribers: 0 });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
  });

  test('recovers one fresh head after a 20 second GitHub stall without a subscriber', async () => {
    vi.useFakeTimers();
    const { poller, prDetail, observations } = makePoller({
      subscribers: 0,
      queue: { ...queueOf(), auto_merge: true },
      detail: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20000));
        return { state: 'ok', data: detailOf({ head_sha: NEW_SHA }) };
      }
    });

    const first = poller.tick();
    await vi.advanceTimersByTimeAsync(10000);
    const overlap = poller.tick();
    await vi.advanceTimersByTimeAsync(10000);
    await Promise.all([first, overlap]);

    expect(prDetail).toHaveBeenCalledTimes(1);
    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      pr: { head_sha: NEW_SHA }
    });
  });

  test('observes with no subscriber at all while auto_merge is ON', async () => {
    const { poller, prDetail } = makePoller({
      subscribers: 0,
      queue: { ...queueOf(), auto_merge: true }
    });

    await poller.tick();

    // 자동 머지는 브라우저 탭에 묶여서는 안 된다 (UI-yk55 §4.4): 탭이 닫히면
    // 관측이 멎고, 편입할 것이 영원히 생기지 않는다.
    expect(prDetail).toHaveBeenCalled();
  });

  /**
   * A spec-backed issue whose `impl_review` sits on some other sha, so the
   * poller must consult the ancestry probe to classify it (UI-vzyh §2).
   */
  const movedReceiptIssue = async () => ({
    spec_id: 'docs/spec.md',
    metadata: {
      route: 'spec_backed',
      spec_review: `codex@${SHA}`,
      impl_review: `self@${NEW_SHA}`
    }
  });

  test('records a non-ancestor implementation review as stale', async () => {
    const { poller, observations } = makePoller({
      readIssue: movedReceiptIssue,
      gitRun: async (/** @type {string[]} */ args) => ({
        code: args[0] === 'merge-base' ? 1 : 0,
        stdout: '',
        stderr: ''
      })
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.review_receipt).toEqual({
      state: 'stale',
      head_sha: SHA
    });
  });

  test('records a receipt the observed head descends from as current', async () => {
    const { poller, observations } = makePoller({
      readIssue: movedReceiptIssue,
      gitRun: async () => ({ code: 0, stdout: '', stderr: '' })
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.review_receipt).toEqual({
      state: 'current',
      head_sha: SHA
    });
  });

  test('records a receipt as undetermined when no git runner is wired', async () => {
    const { poller, observations } = makePoller({
      readIssue: movedReceiptIssue
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.review_receipt).toEqual({
      state: 'undetermined',
      head_sha: SHA
    });
  });

  test('records an unprovable ancestry as undetermined, not stale', async () => {
    const { poller, observations } = makePoller({
      readIssue: movedReceiptIssue,
      gitRun: async (/** @type {string[]} */ args) => ({
        code: args[0] === 'rev-parse' ? 128 : 0,
        stdout: '',
        stderr: ''
      })
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.review_receipt).toEqual({
      state: 'undetermined',
      head_sha: SHA
    });
  });

  test('records an unreadable review source as undetermined', async () => {
    const { poller, observations } = makePoller({
      readIssue: async () => {
        throw new Error('bd unavailable');
      }
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.review_receipt?.state).toBe(
      'undetermined'
    );
  });

  test('keeps the old silence when the toggle is OFF and nobody is watching', async () => {
    const { poller, prDetail } = makePoller({
      subscribers: 0,
      queue: { ...queueOf(), auto_merge: false }
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
  });

  test('observes for a WAITING merge queue with the toggle off (UI-wwby §3)', async () => {
    const { poller, prDetail } = makePoller({
      subscribers: 0,
      queue: {
        ...queueOf({ pr_wait: ['UI-9'] }),
        auto_merge: false,
        merge_queue: [{ bead_id: 'UI-9', resolution_rounds: 0 }]
      }
    });

    await poller.tick();

    // A manual [머지] click fills the queue with the toggle OFF, and the driver
    // halts on an unreadable head until an observation arrives. Gating on the
    // toggle alone leaves that halt waiting on a poller that never runs — the
    // permanent stall this Bead exists to remove.
    expect(prDetail).toHaveBeenCalled();
  });

  test('observes a human-merged revert without a browser subscriber', async () => {
    const onDiscardObservation = vi.fn(async () => {});
    const queue = queueOf({
      pr_wait: [],
      discard_operations: {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-1',
          phase: 'revert_pr_wait',
          requested_at: 1,
          revert_pr: { number: 404, url: 'https://github.com/o/r/pull/404' }
        }
      }
    });
    const { poller, prDetail } = makePoller({
      subscribers: 0,
      queue,
      detail: { state: 'ok', data: detailOf({ number: 404, state: 'MERGED' }) },
      onDiscardObservation
    });

    await poller.tick();

    expect(prDetail).toHaveBeenCalledWith('/repo', 404);
    expect(onDiscardObservation).toHaveBeenCalledWith('UI-1');
  });

  test('keeps a merge-queue member observed after its row leaves the lane', async () => {
    const observations = createPrObservationStore();
    observations.record('/ws', 'UI-9', { error: null, pr: detailOf() });
    const { poller } = makePoller({
      observations,
      queue: {
        ...queueOf(),
        merge_queue: [{ bead_id: 'UI-9', resolution_rounds: 0 }]
      }
    });

    await poller.tick();

    // The driver disposes of a queued item by reading its head SHA from here
    // (UI-yk55 §3.2). Pruning it would leave the driver unable to record an
    // exclusion, so it would hold the item and halt the whole queue.
    expect(observations.get('/ws', 'UI-9')).not.toBe(null);
  });

  test('still prunes a bead that is in neither the lane nor the merge queue', async () => {
    const observations = createPrObservationStore();
    observations.record('/ws', 'GONE-1', { error: null, pr: detailOf() });
    const { poller } = makePoller({ observations });

    await poller.tick();

    expect(observations.get('/ws', 'GONE-1')).toBe(null);
  });

  test('makes no gh call when pr_wait is empty', async () => {
    const { poller, prDetail } = makePoller({
      queue: queueOf({ pr_wait: [] })
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
  });

  test('does not observe a quick_fix attempt naturally lacking pr_url and pr_wait', async () => {
    const queue = queueOf({ pr_wait: [] });
    queue.attempts['att-QF-1'] = {
      attempt_id: 'att-QF-1',
      bead_id: 'QF-1',
      status: 'running',
      quickfix_lane: true
    };
    const { poller, prDetail, observations } = makePoller({ queue });

    await poller.tick();

    // Poll subjects come only from pr_wait/external PR rows; the bare attempt
    // has no PR URL and never becomes an observation target.
    expect(prDetail).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'QF-1')).toBeNull();
  });

  test('observes the pr_wait PR when a subscriber is watching', async () => {
    const { poller, prDetail, observations } = makePoller();

    await poller.tick();

    expect(prDetail).toHaveBeenCalledWith('/repo', 304);
    expect(observations.get('/ws', 'UI-1')?.pr?.head_sha).toBe(SHA);
  });

  test('pushes the change through the queue-changed fanout', async () => {
    const { poller, notifyChanged } = makePoller();

    await poller.tick();

    expect(notifyChanged).toHaveBeenCalledWith('/ws');
  });

  test('drops observations for beads that left pr_wait', async () => {
    const observations = createPrObservationStore();
    observations.record('/ws', 'GONE-1', { error: null });
    const { poller } = makePoller({ observations });

    await poller.tick();

    expect(observations.get('/ws', 'GONE-1')).toBe(null);
  });
});

describe('worker/pr-poller — interval timing setting (UI-ny0h)', () => {
  test('re-arms the running interval when the setting changes', async () => {
    vi.useFakeTimers();
    const { poller, prDetail } = makePoller({ timing_interval: true });
    poller.start();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(prDetail).not.toHaveBeenCalled();

    __setTimingOverridesForTest({ pr_poll_interval_seconds: 15 });
    await vi.advanceTimersByTimeAsync(15_000);

    expect(prDetail).toHaveBeenCalled();
    poller.stop();
  });

  test('arms the interval a setting changed while stopped', async () => {
    vi.useFakeTimers();
    const { poller, prDetail } = makePoller({ timing_interval: true });
    __setTimingOverridesForTest({ pr_poll_interval_seconds: 15 });
    poller.start();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(prDetail).toHaveBeenCalled();
    poller.stop();
  });

  test('arms the default interval from the setting at start', async () => {
    vi.useFakeTimers();
    __setTimingOverridesForTest({ pr_poll_interval_seconds: 20 });
    const { poller, prDetail } = makePoller({ timing_interval: true });
    poller.start();

    await vi.advanceTimersByTimeAsync(20_000);

    expect(prDetail).toHaveBeenCalled();
    poller.stop();
  });
});

describe('worker/pr-poller — mergeable UNKNOWN re-query (§4)', () => {
  test('re-queries an UNKNOWN mergeable and reports the resolved value', async () => {
    const results = [
      { state: 'ok', data: detailOf({ mergeable: 'UNKNOWN' }) },
      { state: 'ok', data: detailOf({ mergeable: 'MERGEABLE' }) }
    ];
    let i = 0;
    const { poller, prDetail, observations } = makePoller({
      detail: () => results[i++]
    });

    await poller.tick();

    expect(prDetail).toHaveBeenCalledTimes(2);
    expect(observations.get('/ws', 'UI-1')?.pr?.mergeable).toBe('MERGEABLE');
  });

  test('does not re-query a mergeability that came back decided', async () => {
    const { poller, prDetail } = makePoller();

    await poller.tick();

    expect(prDetail).toHaveBeenCalledTimes(1);
  });

  test('reports a still-UNKNOWN mergeable after the re-query', async () => {
    const { poller, observations } = makePoller({
      detail: { state: 'ok', data: detailOf({ mergeable: 'UNKNOWN' }) }
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.pr?.mergeable).toBe('UNKNOWN');
  });
});

describe('worker/pr-poller — external PR state classification (§4)', () => {
  test('records a MERGED PR without any cleanup', async () => {
    const store_snapshot = queueOf();
    const { poller, observations } = makePoller({
      queue: store_snapshot,
      detail: { state: 'ok', data: detailOf({ state: 'MERGED' }) }
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.pr?.state).toBe('MERGED');
    expect(store_snapshot.pr_wait).toEqual([{ bead_id: 'UI-1', added_at: 1 }]);
    expect(store_snapshot.done).toEqual([]);
  });

  test('keeps a CLOSED-unmerged bead in pr_wait with its state recorded', async () => {
    const store_snapshot = queueOf();
    const { poller, observations } = makePoller({
      queue: store_snapshot,
      detail: { state: 'ok', data: detailOf({ state: 'CLOSED' }) }
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.pr?.state).toBe('CLOSED');
    expect(store_snapshot.pr_wait).toEqual([{ bead_id: 'UI-1', added_at: 1 }]);
    expect(store_snapshot.queue).toEqual([]);
  });

  test('hands a discard-fenced CLOSED observation to the discard coordinator', async () => {
    const onMerged = vi.fn(async () => {});
    const onDiscardObservation = vi.fn(async () => {});
    const queue = queueOf({
      discard_operations: {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-1',
          phase: 'runner_terminated'
        }
      }
    });
    const { poller } = makePoller({
      queue,
      detail: { state: 'ok', data: detailOf({ state: 'CLOSED' }) },
      onMerged,
      onDiscardObservation
    });

    await poller.tick();

    expect(onDiscardObservation).toHaveBeenCalledWith('UI-1');
    expect(onMerged).not.toHaveBeenCalled();
  });

  test('routes a discard-fenced MERGED observation away from ordinary cleanup', async () => {
    const onMerged = vi.fn(async () => {});
    const onDiscardObservation = vi.fn(async () => {});
    const queue = queueOf({
      discard_operations: {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-1',
          phase: 'runner_terminated'
        }
      }
    });
    const { poller } = makePoller({
      queue,
      detail: { state: 'ok', data: detailOf({ state: 'MERGED' }) },
      onMerged,
      onDiscardObservation
    });

    await poller.tick();

    expect(onDiscardObservation).toHaveBeenCalledWith('UI-1');
    expect(onMerged).not.toHaveBeenCalled();
  });

  test('routes an abandoned discard through ordinary PR observation', async () => {
    const onDiscardObservation = vi.fn(async () => {});
    const queue = queueOf({
      discard_operations: {
        'discard-1': {
          operation_id: 'discard-1',
          bead_id: 'UI-1',
          phase: 'abandoned',
          last_error: 'archive_failed'
        }
      }
    });
    const { poller, observations } = makePoller({
      queue,
      detail: { state: 'ok', data: detailOf({ state: 'MERGED' }) },
      onDiscardObservation
    });

    await poller.tick();

    expect(onDiscardObservation).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')?.pr?.state).toBe('MERGED');
  });
});

describe('worker/pr-poller — observation errors fail closed', () => {
  test('records a failed detail query as an error, not as an empty state', async () => {
    const { poller, observations } = makePoller({
      detail: { state: 'error', reason: 'gh_failed' }
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      error: 'gh_failed',
      pr: null
    });
  });

  test('records an unresolvable PR reference as an error', async () => {
    const { poller, observations, prDetail } = makePoller({
      queue: queueOf({ pr_number: null, pr_url: '' })
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')?.error).toBe('pr_ref_unknown');
  });
});

describe('worker/pr-poller — optional verification binding (§5)', () => {
  test.each([
    [
      'throws',
      async () => {
        throw new Error('fetch failed');
      },
      'base_unresolved:git_error'
    ],
    [
      'fails',
      async () => ({ ok: false, step: 'declaration_missing' }),
      'base_unresolved:declaration_missing'
    ],
    [
      'omits its SHA',
      async () => ({ ok: true, base: 'main' }),
      'base_unresolved:base_sha_unobserved'
    ]
  ])(
    'invalidates cached advisory authority when base resolution %s',
    async (_case, resolveBase, expected_error) => {
      const observations = createPrObservationStore();
      observations.record('/ws', 'UI-1', {
        pr: detailOf(),
        review_receipt: { state: 'current', head_sha: SHA }
      });
      observations.recordVerify('/ws', 'UI-1', {
        head_sha: SHA,
        effective_base_sha: BASE_SHA,
        ok: true,
        reason: 'ok',
        at: 1
      });
      recordRepoOpsDisplay('/ws', {
        status: 'absent',
        source_path: 'repo-ops/config.toml',
        base_ref: 'main',
        base_sha: BASE_SHA,
        verify: null,
        deploy: null,
        error_code: null
      });
      const operations = /** @type {any} */ (repoOperations());
      operations.refreshDisplay = vi.fn((input) =>
        refreshRepoOpsDisplay({
          workspace: '/ws',
          repo: '/repo',
          base: input.base,
          sha: input.sha,
          gitRun: vi.fn()
        })
      );
      const { poller } = makePoller({
        observations,
        repoOperations: operations,
        resolveBase
      });

      await poller.tick();

      const entry = observations.get('/ws', 'UI-1');
      const policy = repoOpsVerifyPolicy(repoOpsDisplayFor('/ws'));
      expect(policy.declaration_state).toBe('invalid');
      expect(entry?.error).toBe(expected_error);
      expect(
        evaluateMergeGate(entry, {
          review_receipt_state: observedReviewReceiptState(entry),
          verify_receipt_state: repoOpsVerifyReceiptState(policy, entry?.verify)
        })
      ).toMatchObject({ enabled: false, tier: 'undecidable' });
      expect(operations.ensureVerify).not.toHaveBeenCalled();
      expect(operations.waitForTerminal).not.toHaveBeenCalled();
    }
  );

  test('leaves the merge gate undecided after verification observation is lost', async () => {
    const operations = repoOperations();
    operations.waitForTerminal.mockResolvedValueOnce(null);
    const { poller, observations } = makePoller({ repoOperations: operations });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.verify).toBeNull();
  });

  test('starts the durable verification pinned to base and head', async () => {
    const operations = repoOperations();
    const { poller, observations } = makePoller({
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        base_sha: BASE_SHA,
        head_sha: SHA,
        pr_number: 304,
        script_path: 'repo-ops/script/verify'
      })
    );
    expect(operations.waitForTerminal).toHaveBeenCalledWith('verify-op', {
      head_sha: SHA,
      bead_id: 'UI-1',
      timeout_ms: 1000
    });
    expect(observations.get('/ws', 'UI-1')?.verify).toMatchObject({
      head_sha: SHA,
      ok: true
    });
  });

  test('starts no verification for a draft PR (UI-yvny §1)', async () => {
    const operations = repoOperations();
    const { poller, observations } = makePoller({
      detail: { state: 'ok', data: detailOf({ is_draft: true }) },
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      error: null,
      pr: { is_draft: true }
    });
  });

  test('starts no verification while the issue cannot be read (UI-yvny §1)', async () => {
    const operations = repoOperations();
    const { poller, observations } = makePoller({
      readIssue: async () => {
        throw new Error('bd down');
      },
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      error: null,
      review_receipt: { state: 'undetermined' }
    });
  });

  test('publishes a late deferred verification to subscribers and retains it only on the same open PR', async () => {
    let allow = () => {};
    const probe = new Promise((resolve) => {
      allow = () => resolve(true);
    });
    const operations = repoOperations();
    const { poller, observations, notifyChanged } = makePoller({
      repoOperations: operations,
      landingTurns: /** @type {any} */ ({ enabled: () => probe })
    });
    /** @type {boolean[]} */
    const observed = [];
    notifyChanged.mockImplementation(() =>
      observed.push(
        observations.get('/ws', 'UI-1')?.verification_deferred === true
      )
    );
    const pending = poller.tick();
    await vi.waitFor(() => expect(observed).toContain(false));
    allow();
    await pending;

    expect(observed.at(-1)).toBe(true);
    const refreshed = observations.record('/ws', 'UI-1', { pr: detailOf() });
    expect(refreshed.verification_deferred).toBe(true);
    expect(
      observations.record('/ws', 'UI-1', {
        pr: detailOf({ head_sha: NEW_SHA })
      }).verification_deferred
    ).not.toBe(true);
    expect(operations.ensureVerify).not.toHaveBeenCalled();
  });

  test('resolves pinned repo policy for every open PR', async () => {
    const operations = repoOperations();
    const { poller } = makePoller({ repoOperations: operations });

    await poller.tick();

    expect(operations.hasConfig).toHaveBeenCalledWith(BASE_SHA, {
      current_target_base: true
    });
  });

  test('does not create an operation without a verify declaration', async () => {
    const operations = repoOperations({ verify_script_path: null });
    const { poller, observations } = makePoller({
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')?.verify).toBeNull();
    expect(observations.get('/ws', 'UI-1')?.error).toBeNull();
  });

  test('adopts the same deterministic operation on a repeated observation', async () => {
    const operations = repoOperations();
    const { poller } = makePoller({ repoOperations: operations });

    await poller.tick();
    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledTimes(2);
    expect(operations.ensureVerify.mock.calls[0][0]).toEqual(
      operations.ensureVerify.mock.calls[1][0]
    );
  });

  test('uses a new candidate when the head advances', async () => {
    const operations = repoOperations({
      receipt: {
        state: 'succeeded',
        head_sha: NEW_SHA,
        ok: true,
        reason: 'ok'
      }
    });
    const { poller } = makePoller({
      detail: { state: 'ok', data: detailOf({ head_sha: NEW_SHA }) },
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({ head_sha: NEW_SHA })
    );
  });
});

describe('worker/pr-poller — pure helpers', () => {
  test('resolvePrRef reads the PR number the verifier recorded', () => {
    expect(resolvePrRef(/** @type {any} */ (queueOf()), 'UI-1')).toEqual({
      number: 304,
      url: PR_URL
    });
  });

  test('resolvePrRef falls back to parsing the PR url', () => {
    const q = queueOf({ pr_number: null });

    expect(resolvePrRef(/** @type {any} */ (q), 'UI-1')?.number).toBe(304);
  });

  test('resolvePrRef reads the durable pr_wait url without an attempt', () => {
    const q = /** @type {any} */ (queueOf());
    q.attempts = {};
    q.pr_wait[0].pr_url = 'https://github.com/o/r/pull/777';

    expect(resolvePrRef(q, 'UI-1')).toEqual({
      number: 777,
      url: 'https://github.com/o/r/pull/777'
    });
  });

  test('resolvePrRef prefers the attempt over the durable pr_wait url', () => {
    const q = /** @type {any} */ (queueOf());
    q.pr_wait[0].pr_url = 'https://github.com/o/r/pull/777';

    expect(resolvePrRef(q, 'UI-1')?.number).toBe(304);
  });

  test('resolvePrRef returns null for a bead with no PR record', () => {
    expect(resolvePrRef(/** @type {any} */ (queueOf()), 'UI-9')).toBe(null);
  });

  test('resolvePrRef skips an attempt whose PR a done row already retired', () => {
    const q = /** @type {any} */ (queueOf());
    q.done.push({
      bead_id: 'UI-1',
      added_at: 2,
      merge_sha: SHA,
      pr_url: PR_URL,
      external: true
    });

    const ref = resolvePrRef(q, 'UI-1', {
      pr_url: 'https://github.com/o/r/pull/777',
      pr_number: 777
    });

    expect(ref).toEqual({
      number: 777,
      url: 'https://github.com/o/r/pull/777'
    });
  });

  test('resolvePrRef returns null when the only attempt PR is retired', () => {
    const q = /** @type {any} */ (queueOf());
    q.done.push({ bead_id: 'UI-1', added_at: 2, pr_url: PR_URL });

    expect(resolvePrRef(q, 'UI-1')).toBe(null);
  });

  test('resolvePrRef ignores done rows of other beads', () => {
    const q = /** @type {any} */ (queueOf());
    q.done.push({ bead_id: 'UI-2', added_at: 2, pr_url: PR_URL });

    expect(resolvePrRef(q, 'UI-1')?.number).toBe(304);
  });
});

describe('worker/pr-poller — activity reporting (UI-raqh §3)', () => {
  test.each([
    ['b'.repeat(40), null],
    [SHA, SHA]
  ])(
    'passes only the server-confirmed update of the observed head %s to verification',
    async (marked_head, expected) => {
      const activity = createActivityStore();
      activity.recordBaseUpdate('/ws', 'UI-1', PR_URL, marked_head);
      const operations = repoOperations();
      const { poller } = makePoller({ activity, repoOperations: operations });

      await poller.tick();

      expect(operations.ensureVerify).toHaveBeenCalledWith(
        expect.objectContaining({
          head_sha: SHA,
          base_update_head_sha: expected
        })
      );
    }
  );

  test('reports checking while the gh round-trip is in flight', async () => {
    /** @type {(v: any) => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const activity = createActivityStore();
    const { poller } = makePoller({
      activity,
      detail: () => gate.then(() => ({ state: 'ok', data: detailOf() }))
    });

    const pass = poller.tick();
    await Promise.resolve();

    expect(activity.get('/ws', 'UI-1')?.activity).toBe('checking');
    release({});
    await pass;
  });

  test('clears checking once the pass ends', async () => {
    const activity = createActivityStore();
    const { poller } = makePoller({ activity });

    await poller.tick();

    expect(activity.get('/ws', 'UI-1')).toBe(null);
  });

  test('clears checking even when the observation throws', async () => {
    const activity = createActivityStore();
    const { poller } = makePoller({
      activity,
      detail: () => {
        throw new Error('boom');
      }
    });

    await poller.tick();

    expect(activity.get('/ws', 'UI-1')).toBe(null);
  });

  test('reports verifying while the local suite runs', async () => {
    /** @type {(v: any) => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const activity = createActivityStore();
    const operations = {
      ...repoOperations(),
      waitForTerminal: () => gate
    };
    const { poller } = makePoller({
      activity,
      repoOperations: operations
    });

    const pass = poller.tick();
    await settle(() => activity.get('/ws', 'UI-1')?.activity === 'verifying');

    expect(activity.get('/ws', 'UI-1')?.activity).toBe('verifying');
    release({});
    await pass;
    expect(activity.get('/ws', 'UI-1')).toBe(null);
  });

  test('keeps a long verification visible across a later observation pass', async () => {
    /** @type {(v: any) => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const activity = createActivityStore();
    const operations = {
      ...repoOperations(),
      waitForTerminal: () => gate
    };
    const { poller } = makePoller({
      activity,
      repoOperations: operations
    });
    const first = poller.tick();
    await settle(() => activity.get('/ws', 'UI-1')?.activity === 'verifying');

    await poller.tick();

    expect(activity.get('/ws', 'UI-1')?.activity).toBe('verifying');
    release({});
    await first;
  });

  test('prunes the activity of a bead that left the lane', async () => {
    const activity = createActivityStore();
    activity.beginChecking('/ws', 'UI-GONE');
    const { poller } = makePoller({ activity });

    await poller.tick();

    expect(activity.get('/ws', 'UI-GONE')).toBe(null);
  });
});

describe('worker/pr-poller — external PR rows (UI-7agi §1)', () => {
  test('pins a same-repository session PR to the observed base ref tip', async () => {
    const gitRun = vi.fn(async (/** @type {string[]} */ args) => ({
      code: 0,
      stdout:
        args[0] === 'ls-remote' ? `${BASE_SHA}\trefs/heads/release\n` : '',
      stderr: ''
    }));
    const { poller, observations } = makePoller({
      queue: { ...queueOf({ pr_wait: [] }), auto_merge: true },
      external: externalOf([{ bead_id: 'UI-1' }]),
      originSlug: 'o/r',
      gitRun,
      detail: { state: 'ok', data: detailOf({ base_ref: 'release' }) }
    });

    await poller.tick();

    expect(gitRun).toHaveBeenCalledWith(
      ['ls-remote', '--refs', 'origin', 'refs/heads/release'],
      expect.objectContaining({ cwd: '/repo' })
    );
    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      pr: { base_ref: 'release' },
      session_base_sha: BASE_SHA
    });
  });

  test.each([
    { name: 'no run of its own', attempts: {}, base: BASE_SHA },
    {
      name: 'only a review session',
      attempts: {
        review: { bead_id: 'UI-1', kind: 'review_session', status: 'done' }
      },
      base: BASE_SHA
    },
    {
      name: 'only a conflict session a person started',
      attempts: {
        conflict: { bead_id: 'UI-1', external_conflict: true, status: 'done' }
      },
      base: BASE_SHA
    },
    {
      name: 'a run of its own',
      attempts: { run: { bead_id: 'UI-1', status: 'failed' } },
      base: undefined
    }
  ])(
    'looks up the session base of a placed PR wait row by whether it has $name',
    async ({ attempts, base }) => {
      const gitRun = vi.fn(async (/** @type {string[]} */ args) => ({
        code: 0,
        stdout: args[0] === 'ls-remote' ? `${BASE_SHA}\trefs/heads/main\n` : '',
        stderr: ''
      }));
      const { poller, observations } = makePoller({
        queue: {
          ...queueOf({ pr_wait: [] }),
          auto_merge: true,
          pr_wait: [
            { bead_id: 'UI-1', added_at: 1, pr_url: PR_URL, head_ref: 'UI-1' }
          ],
          attempts
        },
        external: externalOf([{ bead_id: 'UI-1' }]),
        originSlug: 'o/r',
        gitRun
      });

      await poller.tick();

      expect(observations.get('/ws', 'UI-1')?.session_base_sha).toBe(base);
    }
  );

  test('reads the base of a placed row again once its session pushes a commit', async () => {
    const moved_base = 'd'.repeat(40);
    let head_sha = SHA;
    let base_sha = BASE_SHA;
    const gitRun = vi.fn(async (/** @type {string[]} */ args) => ({
      code: 0,
      stdout: args[0] === 'ls-remote' ? `${base_sha}\trefs/heads/main\n` : '',
      stderr: ''
    }));
    const { poller, observations } = makePoller({
      queue: {
        ...queueOf({ pr_wait: [] }),
        auto_merge: true,
        pr_wait: [
          { bead_id: 'UI-1', added_at: 1, pr_url: PR_URL, head_ref: 'UI-1' }
        ]
      },
      originSlug: 'o/r',
      gitRun,
      detail: () => ({ state: 'ok', data: detailOf({ head_sha }) })
    });
    await poller.tick();
    head_sha = NEW_SHA;
    base_sha = moved_base;

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      pr: { head_sha: NEW_SHA },
      session_base_sha: moved_base
    });
  });

  test('leaves the cleanup of a merged placed row to its completion root', async () => {
    const onMerged = vi.fn(async () => ({ ok: true }));
    const { poller } = makePoller({
      queue: {
        ...queueOf({ pr_wait: [] }),
        auto_merge: true,
        pr_wait: [
          { bead_id: 'UI-1', added_at: 1, pr_url: PR_URL, head_ref: 'UI-1' }
        ],
        completion_intents: {
          'UI-1': {
            session_pr: true,
            phase: 'merging',
            subject: { pr_url: PR_URL, head_sha: SHA },
            target_base: 'main'
          }
        }
      },
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    await poller.tick();

    expect(onMerged).not.toHaveBeenCalled();
  });

  test.each([
    { name: 'automatic merging is off', auto_merge: false, phase: 'paused' },
    {
      name: 'its root waits for a person',
      auto_merge: true,
      phase: 'needs_human'
    }
  ])(
    'cleans up a placed row a person merged while $name',
    async ({ auto_merge, phase }) => {
      const onMerged = vi.fn(async () => ({ ok: true }));
      const { poller } = makePoller({
        queue: {
          ...queueOf({ pr_wait: [] }),
          auto_merge,
          pr_wait: [
            { bead_id: 'UI-1', added_at: 1, pr_url: PR_URL, head_ref: 'UI-1' }
          ],
          completion_intents: {
            'UI-1': {
              session_pr: true,
              phase,
              subject: { pr_url: PR_URL, head_sha: SHA },
              target_base: 'main'
            }
          }
        },
        detail: {
          state: 'ok',
          data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
        },
        onMerged
      });

      await poller.tick();

      expect(onMerged).toHaveBeenCalledOnce();
    }
  );

  test.each([
    {
      name: 'the commit it was held for was replaced',
      head_sha: NEW_SHA,
      intent: {
        phase: 'holding',
        hold: { cause: 'verify_failure', head_sha: SHA }
      }
    },
    {
      name: 'a restart lost the base of its returning root',
      head_sha: SHA,
      intent: { phase: 'gating' }
    }
  ])(
    'reads the base of an enrolled placed row again after $name',
    async ({ head_sha, intent }) => {
      const gitRun = vi.fn(async (/** @type {string[]} */ args) => ({
        code: 0,
        stdout: args[0] === 'ls-remote' ? `${BASE_SHA}\trefs/heads/main\n` : '',
        stderr: ''
      }));
      const { poller, observations } = makePoller({
        queue: {
          ...queueOf({ pr_wait: [] }),
          auto_merge: true,
          pr_wait: [
            { bead_id: 'UI-1', added_at: 1, pr_url: PR_URL, head_ref: 'UI-1' }
          ],
          completion_intents: {
            'UI-1': {
              session_pr: true,
              subject: { pr_url: PR_URL, head_sha: SHA },
              target_base: 'main',
              ...intent
            }
          }
        },
        originSlug: 'o/r',
        gitRun,
        detail: { state: 'ok', data: detailOf({ head_sha }) }
      });

      await poller.tick();

      expect(observations.get('/ws', 'UI-1')?.session_base_sha).toBe(BASE_SHA);
    }
  );

  test('reuses the base tip after polling the same session PR head again', async () => {
    const gitRun = vi.fn(async (/** @type {string[]} */ args) => ({
      code: 0,
      stdout:
        args[0] === 'ls-remote' ? `${BASE_SHA}\trefs/heads/release\n` : '',
      stderr: ''
    }));
    const { poller, observations } = makePoller({
      queue: { ...queueOf({ pr_wait: [] }), auto_merge: true },
      external: externalOf([{ bead_id: 'UI-1' }]),
      originSlug: 'o/r',
      gitRun,
      detail: { state: 'ok', data: detailOf({ base_ref: 'release' }) }
    });
    await poller.tick();

    await poller.tick();

    expect(
      gitRun.mock.calls.filter(([args]) => args[0] === 'ls-remote')
    ).toHaveLength(1);
    expect(observations.get('/ws', 'UI-1')?.session_base_sha).toBe(BASE_SHA);
  });

  test.each([
    { name: 'existing intent', intent: { phase: 'gating' } },
    { name: 'held head', pr: { head_sha: SHA } },
    {
      name: 'other PR',
      intent: {
        subject: { pr_url: 'https://github.com/o/r/pull/1', head_sha: SHA }
      }
    },
    { name: 'other base', intent: { target_base: 'release' } },
    {
      name: 'missing held head',
      intent: { hold: { cause: 'verify_failure', head_sha: null } }
    },
    { name: 'other origin', origin: 'other/r' },
    { name: 'closed', pr: { state: 'CLOSED' } },
    { name: 'shelved', queue: { merge_shelved: { 'UI-1': { at: 1 } } } },
    { name: 'paused', intent: { phase: 'paused' } },
    { name: 'needs human', intent: { phase: 'needs_human' } },
    {
      name: 'repair reserved',
      queue: {
        verify_repairs: {
          [PR_URL]: { bead_id: 'UI-1', reservation: { attempt_id: 'repair' } }
        }
      }
    },
    { name: 'auto merge off', queue: { auto_merge: false } },
    { name: 'non-session intent', intent: { session_pr: false } }
  ])(
    'skips the session base lookup for $name',
    async ({ intent, pr, queue, origin }) => {
      const gitRun = vi.fn(async (/** @type {string[]} */ args) => ({
        code: 1,
        stdout: '',
        stderr: args.join(' ')
      }));
      const { poller } = makePoller({
        queue: {
          ...queueOf({ pr_wait: [] }),
          auto_merge: true,
          ...queue,
          completion_intents: {
            'UI-1': {
              session_pr: true,
              phase: 'holding',
              subject: { pr_url: PR_URL, head_sha: SHA },
              target_base: 'main',
              hold: { cause: 'verify_failure', head_sha: SHA },
              ...intent
            }
          }
        },
        external: externalOf([{ bead_id: 'UI-1' }]),
        originSlug: origin ?? 'o/r',
        detail: { state: 'ok', data: detailOf({ head_sha: NEW_SHA, ...pr }) },
        gitRun
      });

      await poller.tick();

      expect(gitRun.mock.calls.some(([args]) => args[0] === 'ls-remote')).toBe(
        false
      );
    }
  );

  test.each([
    { same_pr: true, reserved: false, dropped: true },
    { same_pr: false, reserved: false, dropped: false },
    { same_pr: true, reserved: true, dropped: false }
  ])(
    'drops only the idle budget for the observed closed PR ($same_pr, $reserved)',
    async ({ same_pr, reserved, dropped }) => {
      const observed_url = same_pr ? PR_URL : 'https://github.com/o/r/pull/305';
      const { poller, store } = makePoller({
        queue: {
          ...queueOf({ pr_wait: [] }),
          verify_repairs: {
            [observed_url]: {
              bead_id: 'UI-1',
              count: 2,
              reservation: reserved ? { attempt_id: 'repair' } : null
            }
          }
        },
        external: externalOf([{ bead_id: 'UI-1' }]),
        detail: {
          state: 'ok',
          data: detailOf({ url: observed_url, state: 'CLOSED' })
        }
      });

      await poller.tick();

      expect(store.dropClosedVerifyRepair.mock.calls).toEqual(
        dropped ? [['/ws', { bead_id: 'UI-1', pr_url: PR_URL }]] : []
      );
    }
  );

  test('reconciles an external row immediately after an OPEN observation', async () => {
    const { poller, store } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: {
        state: 'ok',
        data: detailOf({
          url: 'https://github.com/o/r/pull/75',
          head_ref: 'UI-ext'
        })
      }
    });

    await poller.tick();

    expect(store.reconcileExternalPrWait).toHaveBeenCalledWith('/ws', {
      bead_id: 'UI-ext',
      pr_url: 'https://github.com/o/r/pull/75',
      head_ref: 'UI-ext'
    });
  });

  test('does not reconcile an external CLOSED observation', async () => {
    const { poller, store } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: { state: 'ok', data: detailOf({ state: 'CLOSED' }) }
    });

    await poller.tick();

    expect(store.reconcileExternalPrWait).not.toHaveBeenCalled();
  });

  test('does not reconcile an external MERGED observation', async () => {
    const { poller, store } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      }
    });

    await poller.tick();

    expect(store.reconcileExternalPrWait).not.toHaveBeenCalled();
  });

  test('does not reconcile an external observation error', async () => {
    const { poller, store } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: { state: 'error', reason: 'gh_failed' }
    });

    await poller.tick();

    expect(store.reconcileExternalPrWait).not.toHaveBeenCalled();
  });

  test('resolvePrRef falls back to the registry row when no attempt exists', () => {
    const queue = /** @type {any} */ (queueOf({ pr_wait: [] }));

    const ref = resolvePrRef(queue, 'UI-ext', {
      pr_url: 'https://github.com/o/r/pull/777',
      pr_number: 777
    });

    expect(ref).toEqual({
      number: 777,
      url: 'https://github.com/o/r/pull/777'
    });
  });

  test('resolvePrRef parses the number out of the url when the row carries none', () => {
    const ref = resolvePrRef(
      /** @type {any} */ (queueOf({ pr_wait: [] })),
      'UI-ext',
      {
        pr_url: 'https://github.com/o/r/pull/777',
        pr_number: null
      }
    );

    expect(ref?.number).toBe(777);
  });

  test('resolvePrRef prefers the attempt over the registry row', () => {
    const ref = resolvePrRef(/** @type {any} */ (queueOf()), 'UI-1', {
      pr_url: 'https://github.com/o/r/pull/777',
      pr_number: 777
    });

    expect(ref?.number).toBe(304);
  });

  test('observes an external row the durable pr_wait never held', async () => {
    const { poller, prDetail, observations } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext', pr_number: 777 }])
    });

    await poller.tick();

    expect(prDetail).toHaveBeenCalledWith('/repo', 777);
    expect(observations.get('/ws', 'UI-ext')?.error).toBe(null);
  });

  test('reads no PR for an external row whose url names another repository', async () => {
    const onMerged = vi.fn(async () => ({ ok: true }));
    const external = externalOf([{ bead_id: 'UI-ext', pr_number: 1 }]);
    const rows = external.list();
    external.list = () => rows.map((row) => ({ ...row, foreign: true }));
    const { poller, prDetail, observations } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      detail: { state: 'ok', data: detailOf({ state: 'MERGED' }) },
      external,
      onMerged
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
    expect(onMerged).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-ext')?.error).toBe('pr_repo_foreign');
  });

  test('re-scans the registry before every pass', async () => {
    const external = externalOf([{ bead_id: 'UI-ext' }]);
    const { poller } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external
    });

    await poller.tick();

    expect(external.refresh).toHaveBeenCalledTimes(1);
  });

  test('makes no gh call when neither the lane nor the registry has a row', async () => {
    const { poller, prDetail } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([])
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
  });

  test('lets the worker row win when both sources name the same bead', async () => {
    const { poller, prDetail } = makePoller({
      external: externalOf([{ bead_id: 'UI-1', pr_number: 777 }])
    });

    await poller.tick();

    expect(prDetail).toHaveBeenCalledTimes(1);
    expect(prDetail).toHaveBeenCalledWith('/repo', 304);
  });

  test('hands an external MERGED observation to the shared cleanup', async () => {
    const onMerged = vi.fn(async () => {});
    const { poller, observations } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-ext')?.pr?.state).toBe('MERGED');
    expect(onMerged).toHaveBeenCalledWith(
      'UI-ext',
      NEW_SHA,
      expect.objectContaining({ head_ref: 'UI-1', pr_url: PR_URL })
    );
  });

  test('durably promotes an external row before shared cleanup starts', async () => {
    const onMerged = vi.fn(async () => ({ ok: true }));
    const { poller, store } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    await poller.tick();

    expect(store.promoteMergedExternal).toHaveBeenCalledOnce();
    expect(
      store.promoteMergedExternal.mock.invocationCallOrder[0]
    ).toBeLessThan(onMerged.mock.invocationCallOrder[0]);
  });

  test('records promotion failure without entering shared cleanup', async () => {
    const onMerged = vi.fn();
    const { poller, store } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });
    store.promoteMergedExternal.mockImplementation(() => ({ ok: false }));

    await poller.tick();

    expect(onMerged).not.toHaveBeenCalled();
    expect(store.recordCleanupFailure).toHaveBeenCalledWith('/ws', {
      bead_id: 'UI-ext',
      step: 'repo_operations',
      reason: 'external_deployment_promote_failed',
      // The observer holds no command output and the token maps to no
      // sentence, so it stays fail-quiet (UI-8wpb §6).
      summary: null
    });
  });

  test('does not auto-run a merged cleanup after a durable failure', async () => {
    const queue = queueOf({ pr_wait: [] });
    const onMerged = vi.fn(async () => {
      /** @type {Record<string, any>} */ (queue.cleanup_failed)['UI-ext'] = {
        step: 'base_containment',
        reason: 'fetch_failed'
      };
    });
    const { poller } = makePoller({
      queue,
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    await poller.tick();
    await poller.tick();

    expect(onMerged).toHaveBeenCalledTimes(1);
  });

  test('deduplicates a merged cleanup while the first handoff is in flight', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const onMerged = vi.fn(() => gate);
    const { poller } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([{ bead_id: 'UI-ext' }]),
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    const first = poller.tick();
    await vi.waitFor(() => expect(onMerged).toHaveBeenCalledOnce());
    await poller.tick();
    release();
    await first;

    expect(onMerged).toHaveBeenCalledOnce();
  });

  test('still hands a WORKER row MERGED to the cleanup', async () => {
    const onMerged = vi.fn(async () => {});
    const { poller } = makePoller({
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    await poller.tick();

    expect(onMerged).toHaveBeenCalledWith(
      'UI-1',
      NEW_SHA,
      expect.objectContaining({ head_ref: 'UI-1', pr_url: PR_URL })
    );
  });

  test('coalesces action_in_flight without recording cleanup failure', async () => {
    const onMerged = vi.fn(async () => ({
      ok: false,
      reason: 'action_in_flight'
    }));
    const { poller, store } = makePoller({
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    await poller.tick();

    expect(onMerged).toHaveBeenCalledOnce();
    expect(store.recordCleanupFailure).not.toHaveBeenCalled();
  });

  test.each(['bead_deferred', 'bead_status_unreadable'])(
    'records no cleanup failure for a %s skip (UI-0d9i §3.4)',
    async (reason) => {
      const onMerged = vi.fn(async () => ({ ok: false, reason }));
      const { poller, store } = makePoller({
        detail: {
          state: 'ok',
          data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
        },
        onMerged
      });

      await poller.tick();

      expect(onMerged).toHaveBeenCalledOnce();
      expect(store.recordCleanupFailure).not.toHaveBeenCalled();
    }
  );

  test('hands the MERGED row to the cleanup again on the next pass after a deferred skip', async () => {
    let status = 'deferred';
    const onMerged = vi.fn(async () =>
      status === 'deferred'
        ? { ok: false, reason: 'bead_deferred' }
        : { ok: true }
    );
    const { poller } = makePoller({
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });
    await poller.tick();
    status = 'resolved';

    await poller.tick();

    expect(onMerged).toHaveBeenCalledTimes(2);
  });

  test('records other false cleanup outcomes as durable failures', async () => {
    const onMerged = vi.fn(async () => ({
      ok: false,
      reason: 'discard_in_progress'
    }));
    const { poller, store } = makePoller({
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged
    });

    await poller.tick();

    expect(store.recordCleanupFailure).toHaveBeenCalledWith('/ws', {
      bead_id: 'UI-1',
      step: 'repo_operations',
      reason: 'discard_in_progress',
      summary: null
    });
  });

  test('keeps the previous rows when the scan throws', async () => {
    const external = externalOf([{ bead_id: 'UI-ext' }]);
    external.refresh = vi.fn(async () => {
      throw new Error('bd down');
    });
    const { poller, prDetail } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external
    });

    await poller.tick();

    expect(prDetail).toHaveBeenCalledTimes(1);
  });

  test('fans out once when the last external row disappears', async () => {
    /** @type {any[]} */
    let rows = [{ bead_id: 'UI-ext' }];
    const observations = createPrObservationStore();
    const { poller, notifyChanged } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      observations,
      external: {
        refresh: vi.fn(async () => {}),
        list: () =>
          rows.map((r) => ({
            bead_id: r.bead_id,
            pr_url: PR_URL,
            pr_number: 304,
            added_at: 1
          }))
      }
    });
    await poller.tick();
    notifyChanged.mockClear();

    rows = [];
    await poller.tick();

    expect(notifyChanged).toHaveBeenCalledTimes(1);
    expect(observations.get('/ws', 'UI-ext')).toBe(null);

    notifyChanged.mockClear();
    await poller.tick();

    expect(notifyChanged).not.toHaveBeenCalled();
  });

  test.each([
    ['needs_human', {}],
    ['waiting_metadata', {}],
    ['retrying', {}],
    ['waiting_followup', { followup_wait: { head_sha: SHA } }]
  ])('skips verify for a root intent parked in %s', async (phase, record) => {
    const operations = repoOperations();
    const { poller } = makePoller({
      queue: {
        ...queueOf(),
        completion_intents: { 'UI-1': { phase, ...record } }
      },
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).not.toHaveBeenCalled();
  });

  test('observes new commits while shelved and verifies only after unshelving', async () => {
    const operations = repoOperations();
    const queue = {
      ...queueOf(),
      merge_shelved: { 'UI-1': { at: 1 } }
    };
    let base_oid = BASE_SHA;
    let head_sha = SHA;
    const { poller, observations } = makePoller({
      queue,
      detail: () => ({ state: 'ok', data: detailOf({ head_sha }) }),
      resolveBase: async () => ({ ok: true, base: 'main', base_oid }),
      repoOperations: operations
    });

    await poller.tick();
    base_oid = 'd'.repeat(40);
    await poller.tick();
    head_sha = NEW_SHA;
    await poller.tick();

    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      pr: { head_sha },
      verification_base_sha: base_oid
    });
    expect(operations.ensureVerify).not.toHaveBeenCalled();

    Object.assign(queue, { merge_shelved: {} });
    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ head_sha, base_sha: base_oid })
    );
  });

  test('starts verify for a head pushed while a red-base wait stands', async () => {
    const operations = repoOperations();
    const { poller } = makePoller({
      queue: {
        ...queueOf(),
        completion_intents: {
          'UI-1': {
            phase: 'waiting_followup',
            followup_wait: { head_sha: SHA }
          }
        }
      },
      detail: { state: 'ok', data: detailOf({ head_sha: NEW_SHA }) },
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ head_sha: NEW_SHA })
    );
  });

  test('starts verify again once the intent returns to gating', async () => {
    const operations = repoOperations();
    const { poller } = makePoller({
      queue: {
        ...queueOf(),
        completion_intents: { 'UI-1': { phase: 'gating' } }
      },
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledTimes(1);
  });

  test('starts verify for a reviewing intent', async () => {
    const operations = repoOperations();
    const { poller } = makePoller({
      queue: {
        ...queueOf(),
        completion_intents: { 'UI-1': { phase: 'reviewing' } }
      },
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledTimes(1);
  });

  test('records pr_ref_unknown for an external row whose url is unparseable', async () => {
    const { poller, observations, prDetail } = makePoller({
      queue: queueOf({ pr_wait: [] }),
      external: externalOf([
        { bead_id: 'UI-ext', pr_url: 'nope', pr_number: null }
      ])
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-ext')?.error).toBe('pr_ref_unknown');
  });
});

describe('pr-poller — pinned foreign PR target (UI-k467 §3.3)', () => {
  const TARGET_PATH = '/targets/research-repo-template';
  const FOREIGN_URL = 'https://github.com/acme/research-repo-template/pull/4';
  const TIP = 'f'.repeat(40);
  const TREE = '9'.repeat(40);

  /**
   * @param {Partial<import('./foreign-target.js').ForeignPrTarget>} [over]
   */
  function targetOf(over = {}) {
    return {
      repo_url: 'git@github.com:acme/research-repo-template.git',
      path: TARGET_PATH,
      base: 'main',
      slug: 'acme/research-repo-template',
      repo_name: 'research-repo-template',
      pr_number: 4,
      pr_url: FOREIGN_URL,
      ...over
    };
  }

  /**
   * A git fake for the pinned checkout: one remote bound to the pinned
   * repository, a fetched base tip, and a candidate tree.
   *
   * @param {{ post_merge_jobs?: boolean }} [opts]
   */
  function targetGit(opts = {}) {
    return vi.fn(async (/** @type {string[]} */ args) => {
      const ok = (/** @type {string} */ stdout = '') => ({
        code: 0,
        stdout,
        stderr: ''
      });
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return ok(`${TARGET_PATH}\n`);
      }
      if (args[0] === 'remote' && args.length === 1) {
        return ok('upstream\n');
      }
      if (args[0] === 'remote' && args[1] === 'get-url') {
        return ok('git@github.com:acme/research-repo-template.git\n');
      }
      if (args[0] === 'rev-parse') {
        return ok(`${TIP}\n`);
      }
      if (args[0] === 'merge-tree') {
        return ok(`${TREE}\n`);
      }
      if (args[0] === 'ls-tree') {
        return ok(
          opts.post_merge_jobs ? 'repo-ops/post-merge.d/10-sync\n' : ''
        );
      }
      return ok();
    });
  }

  /**
   * @param {{ judgment?: () => any, detail?: Partial<import('./gh.js').PrDetail>, deploy?: boolean, verify?: boolean, post_merge_jobs?: boolean, repoOperations?: any, external?: any, queue?: any, metadata?: Record<string, unknown>, readIssue?: () => Promise<any> }} [input]
   */
  function makeForeignPoller(input = {}) {
    const shelve = vi.fn(() => ({ ok: true, cancelled_attempt_ids: [] }));
    const queue = input.queue ?? queueOf({ pr_url: FOREIGN_URL, pr_number: 4 });
    const prDetail = vi.fn(async () => ({ state: 'ok', data: detailOf() }));
    const foreignDetail = vi.fn(async () => ({
      state: 'ok',
      data: detailOf({ number: 4, url: FOREIGN_URL, ...input.detail })
    }));
    const forSlug = vi.fn(() => ({ prDetail: foreignDetail }));
    const observations = createPrObservationStore();
    const announce = vi.fn();
    const gitRun = targetGit({ post_merge_jobs: input.post_merge_jobs });
    const resolveRepoOps = vi.fn(async () => ({
      base: 'main',
      verify: input.verify ? { script: 'repo-ops/script/verify' } : null,
      deploy: input.deploy ? { script: 'repo-ops/script/deploy' } : null,
      config_blob_sha: input.deploy || input.verify ? 'c'.repeat(40) : null
    }));
    const poller = createPrPoller({
      workspace: '/ws',
      repo: '/repo',
      store: {
        snapshot: () => queue,
        reconcileExternalPrWait: vi.fn(() => ({ ok: true })),
        shelveForMergeDecision: shelve
      },
      gh: /** @type {any} */ ({ prDetail, forSlug }),
      observations,
      readIssue:
        input.readIssue ??
        (async () => ({
          metadata: { route: 'quick_fix', ...input.metadata }
        })),
      gitRun,
      getSubscriberCount: () => 1,
      resolveBase: /** @type {any} */ (
        async () => ({ ok: true, base: 'main', base_oid: BASE_SHA })
      ),
      repoOperations: input.repoOperations,
      external: input.external,
      foreignTargetOf:
        input.judgment ?? (() => ({ state: 'ok', target: targetOf() })),
      announceForeignHandoff: announce,
      resolveRepoOps,
      intervalSeconds: 0,
      sleep: async () => {},
      now: () => 5000
    });
    return {
      poller,
      prDetail,
      forSlug,
      foreignDetail,
      observations,
      announce,
      gitRun,
      shelve
    };
  }

  test('reads a Worker-delivered pinned row through the pinned slug', async () => {
    const { poller, forSlug, foreignDetail, prDetail } = makeForeignPoller();

    await poller.tick();

    expect(forSlug).toHaveBeenCalledWith('acme/research-repo-template');
    expect(foreignDetail).toHaveBeenCalledWith('/repo', 4);
    expect(prDetail).not.toHaveBeenCalled();
  });

  test('refuses before any gh call when the pins moved to another PR than the attempt records', async () => {
    const { poller, foreignDetail, prDetail, observations } = makeForeignPoller(
      {
        judgment: () => ({
          state: 'ok',
          target: targetOf({
            repo_url: 'git@github.com:acme/other.git',
            slug: 'acme/other',
            repo_name: 'other',
            pr_number: 8,
            pr_url: 'https://github.com/acme/other/pull/8'
          })
        })
      }
    );

    await poller.tick();

    expect(foreignDetail).not.toHaveBeenCalled();
    expect(prDetail).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')?.error).toBe(
      'foreign_pr_ref_mismatch'
    );
  });

  test('records the target on a clean observation', async () => {
    const { poller, observations } = makeForeignPoller();

    await poller.tick();

    const entry = observations.get('/ws', 'UI-1');
    expect(entry?.error).toBe(null);
    expect(entry?.foreign).toMatchObject({
      slug: 'acme/research-repo-template',
      repo_name: 'research-repo-template',
      handoff: null,
      base_sha: TIP
    });
  });

  test('observes a conflicting draft without handing it to a person (UI-yvny §1)', async () => {
    const { poller, observations, announce } = makeForeignPoller({
      detail: {
        mergeable: 'CONFLICTING',
        merge_state_status: 'DIRTY',
        is_draft: true
      }
    });

    await poller.tick();

    expect(announce).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      error: null,
      pr: { is_draft: true },
      foreign: { handoff: null }
    });
  });

  test('shelves a conflicting PR the user decides about without handing it to a person (UI-yvny §3)', async () => {
    const { poller, observations, announce, shelve } = makeForeignPoller({
      detail: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' },
      metadata: { merge_decision: 'user' }
    });

    await poller.tick();

    expect(shelve).toHaveBeenCalledWith('/ws', {
      bead_id: 'UI-1',
      pr_url: FOREIGN_URL,
      overlay: false
    });
    expect(announce).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')).toMatchObject({
      error: null,
      merge_decision: { pending: true }
    });
  });

  test.each([
    { state: 'conflicting', detail: { mergeable: 'CONFLICTING' } },
    { state: 'clean', detail: {} }
  ])(
    'neither verifies nor hands over a $state PR whose issue cannot be read (UI-yvny §1)',
    async ({ detail }) => {
      const operations = repoOperations();
      const { poller, observations, announce } = makeForeignPoller({
        detail,
        verify: true,
        repoOperations: operations,
        readIssue: async () => {
          throw new Error('bd down');
        }
      });

      await poller.tick();

      expect(operations.ensureVerify).not.toHaveBeenCalled();
      expect(announce).not.toHaveBeenCalled();
      expect(observations.get('/ws', 'UI-1')).toMatchObject({
        error: null,
        review_receipt: { state: 'undetermined' }
      });
    }
  );

  test('keeps pr_repo_foreign for a pin-less external row of another repository', async () => {
    const external = externalOf([{ bead_id: 'UI-ext', pr_number: 1 }]);
    const rows = external.list();
    external.list = () => rows.map((row) => ({ ...row, foreign: true }));
    const { poller, foreignDetail, prDetail, observations } = makeForeignPoller(
      {
        queue: queueOf({ pr_wait: [] }),
        external,
        judgment: () => ({ state: 'none' })
      }
    );

    await poller.tick();

    expect(foreignDetail).not.toHaveBeenCalled();
    expect(prDetail).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-ext')?.error).toBe('pr_repo_foreign');
  });

  test('hands a PR whose base is not foreign_base to a person', async () => {
    const { poller, observations, announce } = makeForeignPoller({
      detail: { base_ref: 'develop' }
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.error).toBe(
      'foreign_handoff:foreign_pr_base_mismatch'
    );
    expect(announce).toHaveBeenCalledWith(
      expect.objectContaining({
        bead_id: 'UI-1',
        cause: 'foreign_pr_base_mismatch',
        foreign_path: TARGET_PATH
      })
    );
  });

  test('releases a base mismatch on the next turn once the scan pin matches the PR base', async () => {
    let pinned_base = 'main';
    const { poller, observations } = makeForeignPoller({
      detail: { base_ref: 'develop' },
      judgment: () => ({
        state: 'ok',
        target: targetOf({ base: pinned_base })
      })
    });
    await poller.tick();
    pinned_base = 'develop';

    await poller.tick();

    const entry = observations.get('/ws', 'UI-1');
    expect(entry?.error).toBe(null);
    expect(entry?.foreign?.handoff).toBe(null);
  });

  test('hands a conflicting PR to a person instead of reporting a conflict', async () => {
    const { poller, observations } = makeForeignPoller({
      detail: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.foreign?.handoff).toBe(
      'foreign_conflict_needs_human'
    );
  });

  test('hands a PR off when the fetched base tip declares [deploy]', async () => {
    const { poller, observations } = makeForeignPoller({ deploy: true });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.error).toBe(
      'foreign_handoff:foreign_deploy_unsupported'
    );
  });

  test('hands a PR off when its candidate tree carries post-merge.d files', async () => {
    const { poller, observations } = makeForeignPoller({
      post_merge_jobs: true
    });

    await poller.tick();

    expect(observations.get('/ws', 'UI-1')?.foreign?.handoff).toBe(
      'foreign_deploy_unsupported'
    );
  });

  test('runs the target [verify] in the pinned checkout bound to head and base tip', async () => {
    const operations = repoOperations();
    const { poller } = makeForeignPoller({
      verify: true,
      repoOperations: operations
    });

    await poller.tick();

    expect(operations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: TARGET_PATH,
        origin: 'upstream',
        target_base: 'main',
        base_sha: TIP,
        head_sha: SHA,
        foreign: expect.objectContaining({
          slug: 'acme/research-repo-template'
        })
      })
    );
  });

  test('records the pin token as the refusal when the detection fails', async () => {
    const { poller, observations, foreignDetail } = makeForeignPoller({
      judgment: () => ({ state: 'invalid', reason: 'foreign_pr_repo_mismatch' })
    });

    await poller.tick();

    expect(foreignDetail).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')?.error).toBe(
      'foreign_pr_repo_mismatch'
    );
  });
});

describe('pr-poller — unscanned foreign PR guard (UI-k467 §4-3)', () => {
  test('never reads an unscanned row whose PR names another repository', async () => {
    const prDetail = vi.fn(async () => ({ state: 'ok', data: detailOf() }));
    const observations = createPrObservationStore();
    const poller = createPrPoller({
      workspace: '/ws',
      repo: '/repo',
      store: /** @type {any} */ ({
        snapshot: () =>
          queueOf({
            pr_url: 'https://github.com/acme/target/pull/4',
            pr_number: 4
          })
      }),
      gh: /** @type {any} */ ({ prDetail, repoSlug: async () => 'o/r' }),
      observations,
      getSubscriberCount: () => 1,
      foreignTargetOf: () => null,
      intervalSeconds: 0,
      sleep: async () => {},
      now: () => 5000
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
    expect(observations.get('/ws', 'UI-1')?.error).toBe(
      'foreign_target_unscanned'
    );
  });
});

describe('worker/pr-poller — closed bead seats (UI-26du)', () => {
  /**
   * @param {string} status
   */
  function statusExternal(status) {
    return {
      refresh: vi.fn(async () => {}),
      list: () => [],
      statusOf: () => status
    };
  }

  /**
   * @param {Parameters<typeof makePoller>[0]} input
   */
  function closedPoller(input) {
    const made = makePoller(input);
    const retire = vi.fn(() => ({ ok: true }));
    /** @type {any} */ (made.store).retireClosedPrWait = retire;
    return { ...made, retire };
  }

  test('retires the row of a bead closed before its OPEN PR was read', async () => {
    const { poller, retire, notifyChanged } = closedPoller({
      external: statusExternal('closed')
    });

    await poller.tick();

    expect(retire).toHaveBeenCalledWith('/ws', 'UI-1');
    expect(notifyChanged).toHaveBeenCalled();
  });

  test('retires the row of a closed bead whose pr_wait records no PR', async () => {
    const { poller, retire, prDetail } = closedPoller({
      queue: queueOf({ pr_number: null, pr_url: '' }),
      external: statusExternal('closed')
    });

    await poller.tick();

    expect(prDetail).not.toHaveBeenCalled();
    expect(retire).toHaveBeenCalledWith('/ws', 'UI-1');
  });

  test('hands a closed bead with a MERGED PR to post-merge cleanup instead', async () => {
    const onMerged = vi.fn(async () => {});
    const { poller, retire } = closedPoller({
      detail: {
        state: 'ok',
        data: detailOf({ state: 'MERGED', merge_sha: NEW_SHA })
      },
      onMerged,
      external: statusExternal('closed')
    });

    await poller.tick();

    expect(onMerged).toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
  });

  test('keeps the row while a merge click on the bead is in flight', async () => {
    const { poller, retire } = closedPoller({
      external: statusExternal('closed'),
      actionInFlight: () => true
    });

    await poller.tick();

    expect(retire).not.toHaveBeenCalled();
  });

  test('keeps the row of a deferred bead with an open PR', async () => {
    const { poller, retire } = closedPoller({
      external: statusExternal('deferred')
    });

    await poller.tick();

    expect(retire).not.toHaveBeenCalled();
  });
});

describe('worker/pr-poller — merges sent without a known outcome (UI-yvny §4)', () => {
  const MINUTE = 60_000;
  const SENT_AT = 1000;
  /** @type {string} */
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-poller-'));
  });

  afterEach(() => {
    removeTempDir(dir);
  });

  /**
   * A poller over a real queue file with one PR in `pr_wait`, whose forced
   * merge was called and never answered.
   *
   * @param {{ exit?: { at: number, reason: string|null }|null, recorded?: boolean, subscribers?: number, turn_id?: string|null }} [options]
   * - `turn_id` is the shared landing turn the merge was written on.
   */
  function forced({
    exit = { at: SENT_AT, reason: 'merge_failed:unknown' },
    recorded = true,
    subscribers = 1,
    turn_id = null
  } = {}) {
    let now = SENT_AT;
    const store = createQueueStore({
      filePathFor: () => path.join(dir, 'queue.json'),
      now: () => now
    });
    let runs = 0;
    /**
     * One run that delivers a PR of the same bead.
     *
     * @param {string} pr_url
     * @param {number} pr_number
     */
    const deliver = (pr_url, pr_number) => {
      runs += 1;
      const attempt_id = `att-${runs}`;
      store.appendAttempt('/ws', {
        expected_revision: store.snapshot('/ws').revision,
        attempt: { attempt_id, bead_id: 'UI-1', target_base: 'main' }
      });
      store.moveToPrWait('/ws', {
        bead_id: 'UI-1',
        attempt_id,
        patch: {
          status: 'done',
          finished_at: runs,
          verify_result: /** @type {any} */ ({
            ok: true,
            reason: 'ok',
            pr_url,
            pr_number
          })
        }
      });
    };
    deliver(PR_URL, 304);
    const turn = { state: 'writing' };
    const { authority_id } = store.forceDirectMerge('/ws', {
      bead_id: 'UI-1',
      pr_url: PR_URL,
      pr_number: 304,
      head_sha: SHA,
      target_base: 'main'
    });
    const authority = /** @type {any} */ (
      store.snapshot('/ws').merge_queue[0].authority
    );
    if (recorded) {
      store.recordMergeSend(
        '/ws',
        {
          request_id: String(authority_id),
          bead_id: 'UI-1',
          pr_url: PR_URL,
          head_sha: SHA,
          target_base: 'main',
          turn_id,
          sent_at: SENT_AT,
          deadline_at: SENT_AT + 30 * MINUTE,
          process: null,
          exit
        },
        authority
      );
    } else {
      store.recordDirectMerge('/ws', authority, 'calling');
    }
    /** @type {import('./gh.js').PrDetail} */
    let pr = detailOf({ is_draft: false });
    const prDetail = vi.fn(async () => ({
      state: /** @type {const} */ ('ok'),
      data: pr
    }));
    const poller = createPrPoller({
      workspace: '/ws',
      repo: '/repo',
      store,
      gh: { prDetail },
      observations: createPrObservationStore(),
      readIssue: async () => ({ metadata: { route: 'quick_fix' } }),
      getSubscriberCount: () => subscribers,
      landingTurns: /** @type {any} */ ({
        included: async () => {},
        unsettled: () => null,
        writeOf: async () =>
          turn_id === null ? null : { request_id: turn_id, state: turn.state }
      }),
      intervalSeconds: 0,
      sleep: async () => {},
      now: () => now
    });
    return {
      store,
      poller,
      prDetail,
      turn,
      deliver,
      queue: () => store.snapshot('/ws'),
      /** @param {number} minutes */
      at(minutes) {
        now = SENT_AT + minutes * MINUTE;
      },
      /** @param {Partial<import('./gh.js').PrDetail>} patch */
      see(patch) {
        pr = detailOf(patch);
      }
    };
  }

  test('ends a forced merge whose PR reads draft after its command ended', async () => {
    const h = forced();
    h.see({ is_draft: true });

    await h.poller.tick();

    expect(h.queue()).toMatchObject({
      merge_queue: [],
      merge_sends: {},
      direct_merges: { 'UI-1': { state: 'refused', reason: 'pr_draft' } }
    });
  });

  test('says why a call of an earlier version stays and leaves it to a person', async () => {
    const h = forced({ recorded: false });
    h.see({ is_draft: true });
    await h.poller.tick();
    h.at(60);

    await h.poller.tick();

    expect(h.queue().direct_merges?.['UI-1'].state).toBe('calling');
    expect(h.queue().merge_sends?.[PR_URL]).toMatchObject({
      wait: 'evidence_missing',
      deadline_at: SENT_AT + 30 * MINUTE
    });
  });

  test('closes the send of a PR it observes merged', async () => {
    const h = forced();
    h.see({ state: 'MERGED', merge_sha: NEW_SHA, merged_sha: NEW_SHA });

    await h.poller.tick();

    expect(h.queue()).toMatchObject({ merge_sends: {} });
  });

  test('frees the next PR of the bead once a session ended the turn of the closed one', async () => {
    const next_url = 'https://github.com/o/r/pull/305';
    const h = forced({ turn_id: 'turn-1' });
    const click = () =>
      h.store.forceDirectMerge('/ws', {
        bead_id: 'UI-1',
        pr_url: next_url,
        pr_number: 305,
        head_sha: NEW_SHA,
        target_base: 'main'
      });
    h.see({ state: 'CLOSED' });
    await h.poller.tick();
    h.store.dequeueMerge('/ws', 'UI-1');
    h.deliver(next_url, 305);
    h.see({ number: 305, url: next_url, head_sha: NEW_SHA });
    await h.poller.tick();
    const while_open = click();
    h.turn.state = 'not_landed';

    await h.poller.tick();

    const ended = h.queue();
    expect(while_open.reason).toBe('merge_call_unconfirmed');
    expect(ended).toMatchObject({
      merge_sends: {},
      auto_merge_skips: {},
      direct_merges: { 'UI-1': { state: 'refused', pr_url: PR_URL } }
    });
    expect(click().authority_id).toBeDefined();
  });

  test('observes with no subscriber while a send can still be settled', async () => {
    const h = forced({ subscribers: 0 });
    h.store.dequeueMerge('/ws', 'UI-1');

    await h.poller.tick();

    expect(h.prDetail).toHaveBeenCalled();
  });
});

describe('worker/pr-poller — the merge decision of the user (UI-yvny §3)', () => {
  const NEXT_PR_URL = 'https://github.com/o/r/pull/305';
  const PIN = {
    bead_id: 'UI-1',
    pr_url: PR_URL,
    pr_number: 304,
    head_sha: SHA,
    target_base: 'main'
  };
  /** @type {string} */
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-poller-'));
  });

  afterEach(() => {
    removeTempDir(dir);
  });

  /**
   * A poller over a real queue file with the one open PR of a marked issue.
   *
   * @param {{ owner?: 'Worker'|'session', metadata?: Record<string, unknown>, repoOperations?: any, subscribers?: number, waiting?: boolean }} [options]
   * - `waiting: false` leaves the PR out of PR wait until `enter`.
   */
  function marked({
    owner = 'Worker',
    metadata = { merge_decision: 'user' },
    repoOperations,
    subscribers = 1,
    waiting = true
  } = {}) {
    const file = path.join(dir, 'queue.json');
    const openStore = () =>
      createQueueStore({ filePathFor: () => file, now: () => 500 });
    const store = openStore();
    let registered = false;
    /** Put the PR in PR wait: the Worker's own, or the row of a session. */
    const enter = () => {
      if (owner === 'session') {
        registered = true;
        return;
      }
      store.appendAttempt('/ws', {
        expected_revision: store.snapshot('/ws').revision,
        attempt: { attempt_id: 'att-1', bead_id: 'UI-1', target_base: 'main' }
      });
      store.moveToPrWait('/ws', {
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        patch: {
          status: 'done',
          finished_at: 1,
          verify_result: /** @type {any} */ ({
            ok: true,
            reason: 'ok',
            pr_url: PR_URL,
            pr_number: 304
          })
        }
      });
    };
    if (waiting) {
      enter();
    }
    const seen = {
      pr: detailOf({ is_draft: false }),
      /** @type {Record<string, any>} */
      issue: {
        status: 'resolved',
        metadata: { route: 'quick_fix', ...metadata }
      },
      /** @type {string|null} */
      active: null,
      unreadable: false
    };
    const locks = createLockManager();
    const announce = vi.fn();
    const prDetail = vi.fn(async () => ({
      state: /** @type {const} */ ('ok'),
      data: seen.pr
    }));
    const readIssue = vi.fn(async () => {
      if (seen.unreadable) {
        throw new Error('bd down');
      }
      return structuredClone(seen.issue);
    });
    /** @type {string[]} */
    const stopped = [];
    /** @param {ReturnType<typeof createQueueStore>} on */
    const start = (on) => {
      const observations = createPrObservationStore();
      const poller = createPrPoller({
        workspace: '/ws',
        repo: '/repo',
        store: on,
        gh: { prDetail },
        observations,
        readIssue,
        getSubscriberCount: () => subscribers,
        resolveBase: /** @type {any} */ (
          async () => ({ ok: true, base: 'main', base_oid: BASE_SHA })
        ),
        repoOperations,
        external: {
          refresh: async () => {},
          list: () =>
            registered
              ? /** @type {any} */ ([
                  {
                    bead_id: 'UI-1',
                    pr_url: seen.pr.url,
                    pr_number: seen.pr.number,
                    added_at: 1
                  }
                ])
              : []
        },
        locks,
        mergeActive: (bead_id) => seen.active === bead_id,
        stopReviewSessions: (attempt_ids) => stopped.push(...attempt_ids),
        announceMergeDecision: announce,
        intervalSeconds: 0,
        sleep: async () => {},
        now: () => 500
      });
      return {
        store: on,
        poller,
        observations,
        queue: () => on.snapshot('/ws'),
        source: () => on.snapshot('/ws').merge_shelved['UI-1']?.source,
        observed: () => observations.get('/ws', 'UI-1')
      };
    };
    return {
      ...start(store),
      restart: () => start(openStore()),
      enter,
      seen,
      locks,
      announce,
      prDetail,
      readIssue,
      stopped
    };
  }

  /**
   * Click [보관 해제] as a decision about one PR.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} released_pr_url
   */
  const release = (store, released_pr_url) =>
    store.setMergeShelved('/ws', {
      expected_revision: store.snapshot('/ws').revision,
      bead_id: 'UI-1',
      on: false,
      released_pr_url
    });

  test.each(/** @type {const} */ (['Worker', 'session']))(
    'shelves a %s PR before it records its first observation',
    async (owner) => {
      const h = marked({ owner });
      const record = h.observations.record;
      /** @type {unknown[]} */
      const sources = [];
      vi.spyOn(h.observations, 'record').mockImplementation((...args) => {
        sources.push(h.source());
        return record(...args);
      });

      await h.poller.tick();

      expect(sources).toEqual(['merge_decision']);
    }
  );

  test.each(/** @type {const} */ (['Worker', 'session']))(
    'shelves a %s PR that enters PR wait while nobody needs an observation, without asking GitHub',
    async (owner) => {
      const h = marked({ owner, subscribers: 0, waiting: false });
      h.poller.start();
      onTestFinished(() => h.poller.stop());
      h.enter();

      emitQueueChanged('/ws');

      await vi.waitFor(() => expect(h.source()).toBe('merge_decision'));
      expect(h.prDetail).not.toHaveBeenCalled();
    }
  );

  test('shelves a PR its last server left waiting when it starts with nobody watching', async () => {
    const h = marked({ subscribers: 0 });
    onTestFinished(() => h.poller.stop());

    h.poller.start();

    await vi.waitFor(() => expect(h.source()).toBe('merge_decision'));
    expect(h.prDetail).not.toHaveBeenCalled();
  });

  test('reads the issue of an entered PR until it answered once', async () => {
    const h = marked({ subscribers: 0 });
    h.seen.unreadable = true;
    await h.poller.settleEntries();
    const unread = h.source();
    h.seen.unreadable = false;

    await h.poller.settleEntries();
    await h.poller.settleEntries();

    expect([unread, h.source()]).toEqual([undefined, 'merge_decision']);
    expect(h.readIssue).toHaveBeenCalledTimes(2);
  });

  test('leaves the merged row of a marked issue to its cleanup', async () => {
    const h = marked({ subscribers: 0 });
    h.store.recordCleanupFailure('/ws', {
      bead_id: 'UI-1',
      step: 'repo_operations',
      reason: 'deploy_failed'
    });

    await h.poller.settleEntries();

    expect(h.source()).toBeUndefined();
  });

  test('reads an unknown value as a decision still to be made', async () => {
    const h = marked({ metadata: { merge_decision: 'later' } });

    await h.poller.tick();

    expect(h.source()).toBe('merge_decision');
  });

  test('starts no verification of the PR', async () => {
    const operations = repoOperations();
    const h = marked({ repoOperations: operations });

    await h.poller.tick();

    expect(operations.ensureVerify).not.toHaveBeenCalled();
  });

  test('takes a queued PR out when the mark comes late', async () => {
    const h = marked({ metadata: {} });
    h.store.enqueueMergeAuto('/ws', {
      entries: [{ bead_id: 'UI-1', head_sha: SHA, target_base: 'main' }]
    });
    h.seen.issue.metadata.merge_decision = 'user';

    await h.poller.tick();

    expect(h.queue().merge_queue).toEqual([]);
    expect(h.source()).toBe('merge_decision');
  });

  test('leaves the PR the Worker is merging in the queue', async () => {
    const h = marked();
    h.store.enqueueMergeAuto('/ws', {
      entries: [{ bead_id: 'UI-1', head_sha: SHA, target_base: 'main' }]
    });
    h.seen.active = 'UI-1';

    await h.poller.tick();

    expect(h.queue().merge_queue).toHaveLength(1);
    expect(h.source()).toBeUndefined();
    expect(h.observed()?.merge_decision?.pending).toBe(true);
  });

  test('stops the review session of the PR it takes out', async () => {
    const h = marked();
    h.store.enqueueMergeManual('/ws', {
      expected_revision: h.queue().revision,
      entries: [{ bead_id: 'UI-1', head_sha: SHA, target_base: 'main' }],
      review_session: { attempt_id: 'review:1' }
    });

    await h.poller.tick();

    expect(h.stopped).toEqual(['review:1']);
  });

  test('holds the gate when the shelf cannot be written', async () => {
    const h = marked();
    vi.spyOn(h.store, 'shelveForMergeDecision').mockImplementation(() => {
      throw new Error('disk full');
    });

    await h.poller.tick();

    const gate = evaluateMergeGate(h.observed(), {
      review_receipt_state: 'current',
      verify_receipt_state: { declaration_state: 'absent', receipt: null }
    });
    expect(gate.reason).toBe('merge_decision_pending');
  });

  test('leaves the PR unshelved until the merge of a person ends without one', async () => {
    const h = marked();
    await h.poller.tick();
    h.store.forceDirectMerge('/ws', PIN);
    await h.poller.tick();
    const queued = h.source();
    h.store.recordDirectMerge(
      '/ws',
      /** @type {any} */ (h.queue().merge_queue[0].authority),
      'refused',
      null,
      'merge_failed:protected_branch'
    );

    await h.poller.tick();

    expect([queued, h.source()]).toEqual([undefined, 'merge_decision']);
  });

  test('shelves the PR again once its sent merge is confirmed not landed', async () => {
    const h = marked();
    const { authority_id } = h.store.forceDirectMerge('/ws', PIN);
    h.store.recordMergeSend(
      '/ws',
      {
        request_id: String(authority_id),
        bead_id: 'UI-1',
        pr_url: PR_URL,
        head_sha: SHA,
        target_base: 'main',
        turn_id: null,
        sent_at: 400,
        deadline_at: 60_000,
        process: null,
        exit: { at: 450, reason: 'merge_failed:unknown' }
      },
      /** @type {any} */ (h.queue().merge_queue[0].authority)
    );
    await h.poller.tick();
    const unknown = h.source();
    h.seen.pr = detailOf({ is_draft: true });

    await h.poller.tick();

    expect([unknown, h.source()]).toEqual([undefined, 'merge_decision']);
  });

  test('leaves a released PR to automatic merge across a restart and a new commit', async () => {
    const h = marked();
    await h.poller.tick();
    release(h.store, PR_URL);
    const restarted = h.restart();
    h.seen.pr = detailOf({ is_draft: false, head_sha: NEW_SHA });

    await restarted.poller.tick();

    expect(restarted.source()).toBeUndefined();
    expect(restarted.observed()?.merge_decision).toEqual({
      pending: false,
      reason: null
    });
  });

  test('waits for a new decision when the released issue names another PR', async () => {
    const h = marked({ owner: 'session' });
    await h.poller.tick();
    release(h.store, PR_URL);
    h.seen.pr = detailOf({ is_draft: false, number: 305, url: NEXT_PR_URL });

    await h.poller.tick();

    expect(h.source()).toBe('merge_decision');
  });

  test('lifts its shelf on the observation after the key is gone', async () => {
    const h = marked();
    await h.poller.tick();
    const shelved = h.queue().merge_shelved['UI-1']?.source;
    delete h.seen.issue.metadata.merge_decision;

    await h.poller.tick();

    expect([shelved, h.queue().merge_shelved]).toEqual(['merge_decision', {}]);
  });

  test('keeps the shelf of a person while the key comes and goes', async () => {
    const h = marked();
    h.store.setMergeShelved('/ws', {
      expected_revision: h.queue().revision,
      bead_id: 'UI-1',
      on: true
    });
    await h.poller.tick();
    const asked = h.observed()?.merge_decision;
    delete h.seen.issue.metadata.merge_decision;

    await h.poller.tick();

    expect([asked, h.observed()?.merge_decision]).toEqual([
      { pending: true, reason: null },
      { pending: false, reason: null }
    ]);
    expect(h.queue().merge_shelved).toEqual({ 'UI-1': { at: 500 } });
  });

  test.each([
    {
      name: 'the issue is deferred',
      block: (/** @type {ReturnType<typeof marked>} */ h) => {
        h.seen.issue.status = 'deferred';
      },
      clear: (/** @type {ReturnType<typeof marked>} */ h) => {
        h.seen.issue.status = 'resolved';
      }
    },
    {
      name: 'its status is missing',
      block: (/** @type {ReturnType<typeof marked>} */ h) => {
        delete h.seen.issue.status;
      },
      clear: (/** @type {ReturnType<typeof marked>} */ h) => {
        h.seen.issue.status = 'resolved';
      }
    },
    {
      name: 'the issue cannot be read',
      block: (/** @type {ReturnType<typeof marked>} */ h) => {
        h.seen.unreadable = true;
      },
      clear: (/** @type {ReturnType<typeof marked>} */ h) => {
        h.seen.unreadable = false;
      }
    }
  ])(
    'keeps its shelf while $name and lifts it afterwards',
    async ({ block, clear }) => {
      const h = marked();
      await h.poller.tick();
      delete h.seen.issue.metadata.merge_decision;
      block(h);
      await h.poller.tick();
      const meanwhile = h.source();
      clear(h);

      await h.poller.tick();

      expect([meanwhile, h.source()]).toEqual(['merge_decision', undefined]);
    }
  );

  test('keeps its shelf while a defer of the issue is under way', async () => {
    const h = marked();
    await h.poller.tick();
    delete h.seen.issue.metadata.merge_decision;
    const done = await h.locks.acquire(beadDeferLockKey('/ws', 'UI-1'));

    await h.poller.tick();
    done();

    expect(h.source()).toBe('merge_decision');
  });

  test('announces the wait of one PR once', async () => {
    const h = marked({
      metadata: { merge_decision: 'user', merge_decision_reason: '배포 확인' }
    });

    await h.poller.tick();
    await h.poller.tick();

    expect(h.announce.mock.calls).toEqual([
      [{ bead_id: 'UI-1', pr_url: PR_URL, reason: '배포 확인' }]
    ]);
  });

  test('holds a draft without announcing it', async () => {
    const h = marked({ metadata: {} });
    h.seen.pr = detailOf({ is_draft: true });

    await h.poller.tick();

    const gate = evaluateMergeGate(h.observed(), {
      review_receipt_state: 'current',
      verify_receipt_state: { declaration_state: 'absent', receipt: null }
    });
    expect(gate.reason).toBe('pr_draft');
    expect(h.announce).not.toHaveBeenCalled();
  });
});
