import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { activeAttemptStates } from '../../app/utils/active-attempts.js';
import { computePlacement } from '../../app/utils/placement/compute.js';
import { activeByBead } from '../../app/views/worker/lane-model.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __resetLimitPolicySettingsForTest,
  __setLimitPolicySettingsForTest
} from '../limit-policy-settings.js';
import { pendingSessionRows } from '../ws/worker-handlers.session-handoff.js';
import { createUnhandledFailurePredicate } from './attempt-failure.js';
import { createBeadTimeline } from './bead-timeline.js';
import { ensureDelegationMonitorDir } from './delegation-monitor.js';
import { createProviderHoldStore } from './provider-holds.js';
import { actionKeys } from './queue-actions.js';
import { dueRetries } from './queue-hold.js';
import {
  COMPLETION_VERIFY_SUPPRESSED_PHASES,
  GUARD_WARNINGS_CAP,
  GUARD_WARNING_COMMAND_MAX,
  LANE_RELEASING_ATTEMPT_STATUSES,
  TERMINAL_ATTEMPT_STATUSES,
  completionHoldReturnState,
  createQueueStore,
  heldSerialLaneOf,
  makeAttempt,
  orderLaneByBlocks,
  providerNoProgressResumeCount,
  activeLaneLineages as storeActiveLaneLineages,
  transferableAttempts
} from './queue-store.js';
import { activeLaneLineages } from './scheduler.js';
import {
  attemptRecordPath,
  beadTimelinePath,
  delegationMonitorDir,
  deployLogDir,
  directPrerequisitesPath,
  providerHoldsFilePath,
  queueFilePath,
  usageReceiptInboxDir,
  verifyLogDir,
  workspaceSlug,
  workspaceStateDir
} from './state-paths.js';
import { ensureUsageReceiptInbox } from './usage-receipts.js';
import { humanResumeOf, judgeWaitReasons } from './wait-judgment.js';

/** @type {string} */
let tmp_state;
const WS = '/tmp/example-workspace/project-a';

function directSeat() {
  const store = createQueueStore();
  const bead_id = 'UI-wait';
  const session = 'fab44444-aaaa-bbbb-cccc-123456789abc';
  store.registerDirectPrerequisite(
    WS,
    store.snapshot(WS).revision,
    {
      bead_id,
      agent: 'claude',
      original_session_id: session,
      round: 1,
      request_id: 'wait',
      evidence: { path: '/private/item', sha256: '1'.repeat(64) },
      prerequisites: [{ root_dir: WS, bead_id: 'UI-before', effect: 'closed' }]
    },
    { lane: 'parallel', index: 0 }
  );
  return { store, bead_id };
}

test('W1 restores a moved direct seat once without persisting a legacy launch', () => {
  const { store, bead_id } = directSeat();
  store.place(WS, {
    bead_id,
    lane: 's1',
    expected_revision: store.snapshot(WS).revision
  });

  const disk = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
  const queue = createQueueStore().snapshot(WS);

  expect(disk.queue).toEqual([]);
  expect(disk.serial_lanes[0].entries).toEqual([]);
  expect(queue.serial_lanes[0].entries.map((row) => row.bead_id)).toEqual([
    bead_id
  ]);
  expect(JSON.stringify(queue)).not.toContain('/private/item');
});

test('C1 keeps private waits out of the legacy queue file', () => {
  const { store, bead_id } = directSeat();
  const row = store.snapshot(WS).direct_prerequisites[bead_id];
  store.updateDirectPrerequisite(WS, row, {
    state: 'delivered',
    reservation_id: 'private-slot',
    session_id: 'private-replacement',
    slot: true
  });

  const raw = fs.readFileSync(queueFilePath(WS), 'utf8');
  const file = directPrerequisitesPath(WS);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));

  expect(JSON.parse(raw)).not.toHaveProperty('direct_prerequisites');
  for (const value of [
    row.original_session_id,
    row.evidence.path,
    row.evidence.sha256,
    'private-slot',
    'private-replacement',
    '"request_id": "wait"'
  ]) {
    expect(raw).not.toContain(value);
  }
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(saved).toMatchObject({
    version: 1,
    records: {
      [bead_id]: {
        request_id: 'wait',
        reservation_id: 'private-slot',
        state: 'delivered'
      }
    }
  });
});

test('W1 skips private writes for unrelated queue changes', () => {
  const { store } = directSeat();
  const file = directPrerequisitesPath(WS);
  const first = fs.statSync(file);

  store.setAutoAdvance(WS, true);

  expect(fs.statSync(file).ino).toBe(first.ino);
  expect(
    createQueueStore().snapshot(WS).direct_prerequisites['UI-wait'].state
  ).toBe('waiting');
});

/** @param {()=>boolean} fail */
function interruptedStore(fail) {
  return createQueueStore({
    fs: {
      ...fs,
      renameSync(from, to) {
        if (to === queueFilePath(WS) && fail()) {
          throw new Error('queue write interrupted');
        }
        fs.renameSync(from, to);
      }
    }
  });
}

test('W1 preserves cancellation across an interrupted queue write', () => {
  const { bead_id } = directSeat();
  const store = interruptedStore(() => true);
  const before = store.snapshot(WS);

  expect(() =>
    store.remove(WS, { bead_id, expected_revision: before.revision })
  ).toThrow('queue write interrupted');
  const current = store.snapshot(WS);
  const restarted = createQueueStore().snapshot(WS);

  for (const q of [current, restarted]) {
    expect(q.direct_prerequisites[bead_id]).toMatchObject({
      state: 'cancelled',
      hub_cancel_pending: true
    });
    expect(q.queue).toEqual([]);
  }
});

test('W4 resumes only the saved handoff after interrupted placement', () => {
  const { bead_id } = directSeat();
  let fail = false;
  const store = interruptedStore(() => fail);
  const row = store.snapshot(WS).direct_prerequisites[bead_id];
  const frozen = store.updateDirectPrerequisite(WS, row, {
    frozen: true,
    freezes: ['click'],
    handoff_freeze: 'click'
  });
  const saved = store.saveSessionHandoff(
    WS,
    bead_id,
    {
      provider: row.agent,
      session_id: row.original_session_id,
      route: 'quick_fix',
      created_at: 10,
      steps: ['receipt', 'worktree', 'open'],
      worktree_plan: { action: 'fresh', base_oid: 'a' }
    },
    frozen.queue.revision
  );
  fail = true;

  expect(() =>
    store.place(WS, {
      bead_id,
      handoff: bead_id,
      expected_revision: saved.queue.revision
    })
  ).toThrow('queue write interrupted');
  const restart = createQueueStore();
  const prior = restart.snapshot(WS);
  const result = restart.place(WS, {
    bead_id,
    handoff: bead_id,
    expected_revision: prior.revision
  });

  expect(prior.direct_prerequisites[bead_id].state).toBe('cancelled');
  expect(prior.queue).toEqual([]);
  expect(prior.session_handoffs[bead_id].steps).toEqual([
    'receipt',
    'worktree',
    'open'
  ]);
  expect(result.ok).toBe(true);
  expect(result.queue.queue).toMatchObject([{ bead_id, handoff: bead_id }]);
});

test.each([
  '{',
  '{"version":1,"records":{"UI-wait":{}}}',
  '{"version":2,"records":{}}'
])('W1 isolates corrupt direct storage %s', (contents) => {
  const { store } = directSeat();
  store.place(WS, {
    bead_id: 'UI-regular',
    expected_revision: store.snapshot(WS).revision
  });
  const file = directPrerequisitesPath(WS);
  fs.writeFileSync(file, contents);
  const restart = createQueueStore();

  const before = restart.snapshot(WS, { strict: true });
  const result = restart.place(WS, {
    bead_id: 'UI-another',
    expected_revision: before.revision
  });

  expect(before.queue.map((e) => e.bead_id)).toEqual(['UI-regular']);
  expect(result.ok).toBe(true);
  expect(
    createQueueStore()
      .snapshot(WS)
      .queue.map((e) => e.bead_id)
  ).toEqual(['UI-regular', 'UI-another']);
  expect(fs.readFileSync(file, 'utf8')).toBe(contents);
});

test('W6 blocks an ordinary attempt without consuming the direct reservation', () => {
  const { store, bead_id } = directSeat();

  const result = store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: { bead_id, attempt_id: 'other', status: 'running' }
  });

  expect(result.ok).toBe(false);
  expect(result.queue.direct_prerequisites[bead_id].state).toBe('waiting');
});

test('W1 remembers withdrawal across restart until the hub confirms cancellation', () => {
  const { store, bead_id } = directSeat();

  store.remove(WS, { bead_id, expected_revision: store.snapshot(WS).revision });
  const queue = createQueueStore().snapshot(WS);

  expect(queue.queue).toEqual([]);
  expect(queue.direct_prerequisites[bead_id]).toMatchObject({
    state: 'cancelled',
    hub_cancel_pending: true
  });
});

test('W3 refuses a stale publication when the original attempt changed before the lane move', () => {
  const store = createQueueStore();
  const attempt_id = 'thread-source';
  const bead_id = 'UI-1';
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: {
      attempt_id,
      bead_id,
      status: 'failed',
      transport: 'hub',
      hub_phase: 'closed',
      session_id: 'first'
    }
  });
  const delivered_attempt = store.snapshot(WS).attempts[attempt_id];
  store.updateAttempt(WS, { attempt_id, patch: { session_id: 'other' } });

  const result = store.moveToPrWait(WS, {
    attempt_id,
    bead_id,
    delivered_attempt,
    patch: { status: 'done' }
  });

  expect(result.ok).toBe(false);
  expect(store.snapshot(WS).pr_wait).toEqual([]);
  expect(store.snapshot(WS).attempts[attempt_id].session_id).toBe('other');
});

test('W6 preserves the direct slot while an unrelated restored window settles', () => {
  const { store, bead_id } = directSeat();
  store.updateDirectPrerequisite(
    WS,
    store.snapshot(WS).direct_prerequisites[bead_id],
    { state: 'reserved', reservation_id: 'direct', slot: true }
  );
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: {
      attempt_id: 'other',
      bead_id: 'UI-else',
      status: 'failed',
      transport: 'hub',
      hub_phase: 'live'
    }
  });

  store.updateAttempt(WS, {
    attempt_id: 'other',
    patch: { hub_phase: 'closed' }
  });
  const queue = createQueueStore().snapshot(WS);

  expect(queue.attempts.other.hub_phase).toBe('closed');
  expect(queue.direct_prerequisites[bead_id]).toMatchObject({
    state: 'reserved',
    reservation_id: 'direct',
    slot: true
  });
});

test('keeps the revision for an unchanged slot limit', () => {
  const store = createQueueStore();
  const initial = store.snapshot(WS);

  const result = store.setSlots(WS, {
    slots: initial.slots,
    expected_revision: initial.revision
  });

  expect(result.ok).toBe(true);
  expect(result.queue.revision).toBe(initial.revision);
});

test('expires a click once its window stopped on something else', () => {
  const store = createQueueStore();
  const stop = (/** @type {string|undefined} */ stop_id) =>
    store.updateAttempt(WS, {
      attempt_id: 'a',
      patch: {
        continuity: {
          phase: stop_id ? 'waiting' : 'work',
          slot: !stop_id,
          ...(stop_id ? { stop_id } : {})
        }
      }
    });
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: /** @type {any} */ ({
      attempt_id: 'a',
      bead_id: 'A',
      status: 'running',
      transport: 'hub',
      hub_phase: 'live',
      continuity: { phase: 'waiting', slot: false, stop_id: 'first' }
    })
  });
  const clicked = store.snapshot(WS).revision;
  const keys = actionKeys(store.snapshot(WS), 'worker-attempt-resume', {
    attempt_id: 'a'
  });
  store.setAutoAdvance(WS, true);
  const before = store.actionRevisionMatches(WS, clicked, keys);
  stop(undefined);
  stop('second');

  const after = store.actionRevisionMatches(WS, clicked, keys);

  expect([before, after]).toEqual([true, false]);
});

test.each([
  [
    { id: 'r1', stop_id: 'stop', at: 1, spent_at: 2 },
    { id: 'r1', stop_id: 'stop', at: 1, spent_at: 2 }
  ],
  [
    { id: 'r1', stop_id: 'stop', at: 1, grant: 'text' },
    { id: 'r1', stop_id: 'stop', at: 1 }
  ],
  [{ id: 'r1', stop_id: '', at: 1 }, undefined],
  [{ id: 'r1', stop_id: 'stop', at: 'soon' }, undefined],
  [{ id: '../control', stop_id: 'stop', at: 1 }, undefined],
  [{ stop_id: 'stop', at: 1 }, undefined],
  [{ id: 'r1', at: 1 }, undefined],
  ['stop', undefined]
])('reloads the reserved resume %o as %o', (stored, expected) => {
  const store = createQueueStore();
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: /** @type {any} */ ({
      attempt_id: 'a',
      bead_id: 'A',
      status: 'waiting',
      resume_reserved: stored
    })
  });

  const reloaded = createQueueStore().load(WS);

  expect(reloaded.attempts.a.resume_reserved).toEqual(expected);
});

/**
 * A stop settled on a bare `실패`/`환경` line, reloaded from disk.
 *
 * @param {string} classification
 * @param {Record<string, any>} [patch]
 */
function reloadedStop(classification, patch = {}) {
  const store = createQueueStore();
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: /** @type {any} */ ({
      attempt_id: 'a',
      bead_id: 'A',
      status: 'waiting',
      transport: 'hub',
      hub_phase: 'closed',
      cause: 'session_recovery_wait',
      cause_detail: {
        recovery: {
          classification,
          disposition: 'wait',
          reason: 'unclassified',
          no_progress: { count: 2, key: 'k' }
        }
      },
      ...patch
    })
  });
  return createQueueStore().load(WS).attempts.a;
}

test.each([
  ['past_failure_line', 'failure'],
  ['environment_line', 'environment']
])(
  'keeps a window settled on %s waiting for a person across a restart',
  (classification, wait) => {
    const retry = {
      cause: 'provider_outage',
      attempts: 2,
      max: 3,
      next_at: null,
      origin_attempt_id: 'first'
    };
    const patch = {
      retry,
      resume_reserved: { id: 'r1', stop_id: 'stop', at: 1 },
      continuity: {
        phase: 'waiting',
        slot: false,
        reason: wait,
        wait,
        stop_id: 'stop'
      }
    };

    const reloaded = reloadedStop(classification, patch);

    expect(reloaded).toMatchObject({
      ...patch,
      status: 'waiting',
      cause_detail: {
        recovery: {
          classification,
          reason: 'unclassified',
          no_progress: { count: 2 }
        }
      }
    });
    expect(humanResumeOf(reloaded)).toMatchObject({
      stop_id: 'stop',
      pending: 'slot_wait'
    });
  }
);

test('still converts a wait an earlier version recorded for a kept window', () => {
  const reloaded = reloadedStop('past_failure_line', {
    continuity: { phase: 'waiting', slot: false, reason: 'failure' }
  });

  expect(reloaded).toMatchObject({
    status: 'failed',
    retry: { migrated: 'unclassified_wait', attempts: 0 }
  });
});

test('keeps the original-conversation requirement across a cold reload', () => {
  const store = createQueueStore();
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: /** @type {any} */ ({
      attempt_id: 'a',
      bead_id: 'A',
      status: 'running',
      original_conversation: true
    })
  });

  const reloaded = createQueueStore().load(WS);

  expect(reloaded.attempts.a.original_conversation).toBe(true);
});

test('refuses a replan that would move the waiting row of a running review', () => {
  const store = createQueueStore();
  store.place(WS, {
    bead_id: 'A',
    lane: 'parallel',
    expected_revision: store.snapshot(WS).revision
  });
  store.upsertReviewSessionAttempt(WS, {
    attempt_id: 'review-A',
    patch: {
      bead_id: 'A',
      kind: 'review_session',
      status: 'running',
      authority_id: 'authority-A',
      head_sha: 'a'.repeat(40)
    }
  });
  const before = store.snapshot(WS);
  const layout = Object.fromEntries([
    ['parallel', ['B', 'A']],
    ...before.serial_lanes.map((lane) => [lane.id, []])
  ]);

  const result = store.replan(WS, {
    expected_revision: before.revision,
    layout,
    pins: {},
    added: ['B']
  });

  expect(result.ok).toBe(false);
  expect(store.snapshot(WS)).toEqual(before);
});

test('rejects a pinned position change without adding any of the new rows', () => {
  const store = createQueueStore();
  const before = store.place(WS, {
    bead_id: 'A',
    lane: 'parallel',
    expected_revision: store.snapshot(WS).revision
  }).queue;
  const layout = Object.fromEntries([
    ['parallel', ['B', 'A']],
    ...before.serial_lanes.map((lane) => [lane.id, []])
  ]);

  const result = store.replan(WS, {
    expected_revision: before.revision,
    layout,
    pins: { A: { lane: 'parallel', index: 0 } },
    added: ['B']
  });

  expect(result.ok).toBe(false);
  expect(result.queue.queue).toEqual(before.queue);
  expect(result.queue.revision).toBe(before.revision);
});

test('replaces waiting entries at one exact revision and preserves their records', () => {
  const store = createQueueStore();
  const before = store.place(WS, {
    bead_id: 'A',
    lane: 'parallel',
    expected_revision: store.snapshot(WS).revision
  }).queue;
  const { layout } = computePlacement({
    mode: 'replan',
    queue: before,
    relations: {},
    display_order: ['B', 'A'],
    chosen: ['B']
  });
  const input = {
    expected_revision: before.revision,
    layout,
    pins: {},
    added: ['B']
  };

  const applied = store.replan(WS, input);
  const stale = store.replan(WS, input);

  expect(applied.queue.queue.map((row) => row.bead_id)).toEqual(['B', 'A']);
  expect(applied.queue.queue[1]).toEqual(before.queue[0]);
  expect(stale.conflict).toBe(true);
  expect(stale.queue.revision).toBe(applied.queue.revision);
});

describe('closed session handoffs (UI-qihr)', () => {
  function queued() {
    const store = createQueueStore();
    const record = {
      provider: 'claude',
      session_id: 'abc12345',
      route: 'quick_fix',
      created_at: 123,
      steps: ['receipt', 'worktree', 'open'],
      worktree_plan: { action: 'fresh', base_oid: 'a' }
    };
    const saved = store.saveSessionHandoff(
      WS,
      'B1',
      record,
      store.snapshot(WS).revision
    );
    const placed = store.place(WS, {
      bead_id: 'B1',
      handoff: 'B1',
      expected_revision: saved.queue.revision
    });
    return { store, placed };
  }

  test.each(['closed', 'in_progress'])(
    'drops the record after a competing projection %s',
    (status) => {
      const { store, placed } = queued();
      const issues = new Map([
        ['B1', { status, metadata: { session_ref: 'claude:another@host' } }]
      ]);

      const rows = pendingSessionRows(placed.queue, issues, (id) =>
        store.saveSessionHandoff(WS, id, null, placed.queue.revision)
      );

      expect(rows).toEqual([]);
      expect(createQueueStore().load(WS).session_handoffs.B1).toBeUndefined();
    }
  );

  test('moves the same link and consumes it with the first attempt', () => {
    const { store, placed } = queued();
    const moved = store.place(WS, {
      bead_id: 'B1',
      lane: 's1',
      expected_revision: placed.queue.revision
    });
    const latest = createQueueStore().load(WS);

    const { queue } = store.appendAttempt(WS, {
      expected_revision: moved.queue.revision,
      attempt: { attempt_id: 'initial', bead_id: 'B1', status: 'running' }
    });

    expect(latest.serial_lanes[0].entries[0].handoff).toBe('B1');
    expect(queue.attempts.initial.session_handoff).toEqual(
      latest.session_handoffs.B1
    );
    expect(queue.session_handoffs.B1).toBeUndefined();
    expect(queue.serial_lanes[0].entries[0].handoff).toBeUndefined();
  });

  test.each(['remove', 'clear'])('forgets a linked handoff on %s', (action) => {
    const { store, placed } = queued();
    const expected_revision = placed.queue.revision;

    const result =
      action === 'remove'
        ? store.remove(WS, { bead_id: 'B1', expected_revision })
        : store.removeWaiting(WS, { bead_ids: ['B1'], expected_revision });

    expect(result.ok).toBe(true);
    expect(createQueueStore().load(WS).session_handoffs.B1).toBeUndefined();
  });
});

describe('interactive session persistence', () => {
  test('preserves external feedback through cold reload without private payloads', () => {
    const store = createQueueStore();
    store.recordExternalWaitFeedback(WS, 'w-0123456789ab', {
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'owner_alive',
      at: 123,
      session_ref: 'claude:s1@host',
      owner_tmux: 'dev:@1.%2'
    });

    const feedback = createQueueStore().load(WS).external_wait_feedback;

    expect(feedback['w-0123456789ab']).toEqual({
      bead_id: 'B1',
      kind: 'session_resume',
      reason: 'owner_alive',
      at: 123,
      session_ref: 'claude:s1@host',
      owner_tmux: 'dev:@1.%2',
      version: 1
    });
  });

  test('rejects a stale external feedback replacement', () => {
    const store = createQueueStore();
    const input = {
      bead_id: 'B1',
      kind: /** @type {const} */ ('worker_resume'),
      reason: 'unknown_reason',
      at: 123,
      session_ref: null,
      owner_tmux: null
    };
    store.recordExternalWaitFeedback(WS, 'w-0123456789ab', input);
    const first = store.snapshot(WS).external_wait_feedback['w-0123456789ab'];
    store.recordExternalWaitFeedback(WS, 'w-0123456789ab', {
      ...input,
      reason: 'new_refusal'
    });

    const result = store.recordExternalWaitFeedback(
      WS,
      'w-0123456789ab',
      input,
      first.version
    );

    expect(result.ok).toBe(false);
    expect(
      store.snapshot(WS).external_wait_feedback['w-0123456789ab'].reason
    ).toBe('new_refusal');
  });

  test('reads absent external feedback as an empty map', () => {
    const store = createQueueStore();

    const queue = store.load(WS);

    expect(queue.external_wait_feedback).toEqual({});
  });
  test('preserves the provider wait resume kind through save and cold reload', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'provider-wait',
        bead_id: 'B1',
        auto_resume_kind: 'provider_wait'
      }
    });

    const attempt = createQueueStore().load(WS).attempts['provider-wait'];

    expect(attempt.auto_resume_kind).toBe('provider_wait');
  });

  test('ends the provider hold cap at a provider wait continuation', () => {
    const ancestor = makeAttempt({
      attempt_id: 'outage',
      bead_id: 'B1',
      auto_resume_kind: 'provider_outage'
    });
    const attempt = makeAttempt({
      attempt_id: 'wait',
      bead_id: 'B1',
      auto_resume_kind: 'provider_wait',
      resumed_from: 'outage'
    });

    const count = providerNoProgressResumeCount(
      { outage: ancestor, wait: attempt },
      attempt
    );

    expect(count).toBe(0);
  });
  test('retains a fix-wait identity and spent state after cold load', () => {
    const store = createQueueStore();
    const wait = {
      bead_id: 'dotfiles-fix',
      rig: '/tmp/foreign-rig',
      entered_at: 1000,
      failure_identity: '012345abcdef',
      state: /** @type {const} */ ('rerunning'),
      chain_head: null,
      attempt_id: null,
      exhausted_reason: null,
      rerun_operation_id: 'manual-rerun',
      rerun_manual_run_id: 2,
      exhausted_at: 2000,
      used_identities: ['012345abcdef']
    };
    store.recordFixWait(WS, 'B1', wait);

    const queue = createQueueStore().load(WS);

    expect(queue.fix_waits.B1).toEqual(wait);
  });
  test('retains an observed fix-wait source after cold load', () => {
    const store = createQueueStore();
    store.recordFixWait(WS, 'B1', {
      bead_id: 'UI-fix',
      rig: WS,
      entered_at: 1000,
      failure_identity: '012345abcdef',
      state: /** @type {const} */ ('waiting'),
      chain_head: null,
      attempt_id: null,
      exhausted_reason: null,
      used_identities: ['012345abcdef'],
      source: /** @type {const} */ ('observed')
    });

    const queue = createQueueStore().load(WS);

    expect(queue.fix_waits.B1.source).toBe('observed');
  });

  describe('claimCoverageResume (UI-8ufc)', () => {
    /**
     * A failed deploy `dep-fail` superseded by `dep-cover`, which settled
     * `exit_code`; `retry` marks the successor as its own retry.
     *
     * @param {number} exit_code
     * @param {boolean} retry
     */
    function seedCoveredDeploy(exit_code, retry) {
      const store = createQueueStore();
      for (const [operation_id, code] of /** @type {const} */ ([
        ['dep-fail', 1],
        ['dep-cover', exit_code]
      ])) {
        store.ensureRepoOperation(WS, {
          operation_id,
          repo_id: WS,
          kind: 'deploy',
          subjects: [
            { bead_id: 'UI-1', merged_sha: 'a'.repeat(40) },
            { bead_id: 'UI-2', merged_sha: 'd'.repeat(40) }
          ],
          effective_base_sha: 'b'.repeat(40),
          target_base: 'main',
          target_sha: 'b'.repeat(40),
          script_mode: '100755',
          script_blob_sha: 'c'.repeat(40),
          ...(retry && operation_id === 'dep-cover'
            ? { retry_of: 'dep-fail' }
            : {})
        });
        store.settleRepoOperation(WS, {
          operation_id,
          attempt_id:
            store.snapshot(WS).repo_operations[operation_id].attempt_id,
          exit_code: code,
          signal: null,
          ...(code === 0
            ? {}
            : {
                failure: {
                  code: 'script_failed',
                  fingerprint: 'f'.repeat(64),
                  detail: '',
                  interrupted: false
                }
              })
        });
      }
      store.supersedeRepoOperation(WS, {
        operation_id: 'dep-fail',
        successor_id: 'dep-cover'
      });
      return store;
    }

    test('persists the linked success and original subject wait together across restart', () => {
      const store = seedCoveredDeploy(0, false);
      store.claimCoverageResume(WS, 'dep-fail', 'UI-1');
      const before =
        store.snapshot(WS).repo_operations['dep-fail'].coverage_resumed;
      const reservation = {
        attempt_id: 'landing',
        bead_id: 'UI-1',
        repo: WS,
        target_base: 'main',
        failure_id: 'dep-fail',
        tip_id: 'dep-fail',
        success_id: 'dep-cover',
        merged_sha: 'a'.repeat(40),
        state: /** @type {const} */ ('reserved'),
        rejections: 1,
        ordinal: 2,
        manual: null
      };
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: reservation.attempt_id,
          bead_id: reservation.bead_id,
          repo: WS,
          target_base: 'main',
          status: 'failed',
          quickfix_lane: true,
          quickfix_coverage: reservation,
          quickfix_landing: {
            head_sha: reservation.merged_sha,
            cursor: 'repo_operations',
            reason: 'script_failed',
            deploy_operation_id: 'dep-fail'
          }
        }
      });
      const restarted = createQueueStore();
      const reserved = restarted.load(WS);

      const adopted = restarted.adoptQuickfixCoverage(WS, reservation);
      const duplicate = restarted.adoptQuickfixCoverage(WS, reservation);
      const after = createQueueStore().load(WS);

      expect([adopted.ok, duplicate.ok]).toEqual([true, false]);
      expect(after.revision).toBe(reserved.revision + 1);
      expect(after.attempts.landing).toMatchObject({
        status: 'waiting',
        cause: 'landing_deploy_wait',
        quickfix_coverage: { ...reservation, state: 'adopted' },
        quickfix_landing: {
          cursor: 'post_merge_jobs',
          reason: null,
          head_sha: reservation.merged_sha,
          deploy_wait: {
            operation_id: 'dep-cover',
            state: 'succeeded',
            merged_sha: reservation.merged_sha
          }
        }
      });
      expect(after.repo_operations['dep-fail'].coverage_resumed).toEqual(
        before
      );
    });

    test('keeps malformed coverage budgets distinct from unused failures on reload', () => {
      const store = seedCoveredDeploy(0, false);
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: 'invalid',
          bead_id: 'UI-1',
          status: 'failed',
          quickfix_coverage: /** @type {any} */ ({
            state: 'reserved',
            rejections: -1
          })
        }
      });

      const reloaded = createQueueStore().load(WS);

      expect(reloaded.attempts.invalid.quickfix_coverage).toBeNull();
    });

    test('spends a subject resume of a covered failed deploy only once', () => {
      const store = seedCoveredDeploy(0, false);

      const first = store.claimCoverageResume(WS, 'dep-fail', 'UI-1');
      const second = store.claimCoverageResume(WS, 'dep-fail', 'UI-1');

      expect([first.ok, second.ok]).toEqual([true, false]);
    });

    test('keeps each subject resume of one deploy separate', () => {
      const store = seedCoveredDeploy(0, false);
      store.claimCoverageResume(WS, 'dep-fail', 'UI-1');

      const other = store.claimCoverageResume(WS, 'dep-fail', 'UI-2');

      expect(other.ok).toBe(true);
    });

    test('keeps spent subject resumes through a cold reload', () => {
      const store = seedCoveredDeploy(0, false);
      store.claimCoverageResume(WS, 'dep-fail', 'UI-2');

      const loaded = createQueueStore().load(WS).repo_operations['dep-fail'];

      expect(Object.keys(loaded.coverage_resumed || {})).toEqual(['UI-2']);
    });

    test('refuses a failed deploy covered by its own retry', () => {
      const store = seedCoveredDeploy(0, true);

      const result = store.claimCoverageResume(WS, 'dep-fail', 'UI-1');

      expect(result.ok).toBe(false);
    });

    test('refuses a failed deploy whose successor also failed', () => {
      const store = seedCoveredDeploy(1, false);

      const result = store.claimCoverageResume(WS, 'dep-fail', 'UI-1');

      expect(result.ok).toBe(false);
    });
  });

  test('keeps the deploy run a cleanup stop waited on through a cold reload', () => {
    const store = createQueueStore();
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'repo_operations',
      reason: 'deploy_failed',
      deploy_operation_id: 'dep-fail'
    });

    const loaded = createQueueStore().load(WS).cleanup_failed['UI-1'];

    expect(loaded.deploy_operation_id).toBe('dep-fail');
  });

  test('keeps the time a discard stopped through a cold reload', () => {
    let clock = 100;
    const store = createQueueStore({ now: () => clock });
    const revision = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    }).queue.revision;
    store.createDiscardOperation(WS, {
      expected_revision: revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: 'UI-1',
        attempt_id: null,
        process_identity: null,
        source_snapshot: { repo: '/repo' }
      }
    });
    clock = 250;
    store.failDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      reason: 'archive_corrupt'
    });

    const loaded = createQueueStore().load(WS).discard_operations['discard-1'];

    expect(loaded.failed_at).toBe(250);
  });
  /** @param {Record<string, unknown>} [patch] */
  function record(patch = {}) {
    return {
      bead_id: 'B1',
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%1',
      tmux_session: 'interactive',
      tmux_window: 'resolve-B1',
      launched_at: 10,
      state: 'live',
      ...patch
    };
  }

  test.each([
    [{ kind: 'resolve' }, true],
    [
      { kind: 'inquiry', conversation: { stop: '멈춤 recovery:no_progress' } },
      true
    ],
    [
      { kind: 'inquiry', conversation: { stop: '멈춤 recovery:authority' } },
      false
    ],
    [{ source: 'recovered', opening_id: undefined }, false],
    [{ source: 'recovered' }, true]
  ])('persists only eligible resolve openings for %j', (patch, eligible) => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({
        session_id: 'resolve-session',
        opening_id: 'opening-one',
        ...patch
      })
    );

    const loaded = createQueueStore().load(WS);

    expect(loaded.resolve_openings).toEqual(
      eligible
        ? {
            'resolve-session': {
              version: 'resolve-v1',
              session: 'resolve-session',
              root: WS,
              row: 'B1',
              opening_id: 'opening-one'
            }
          }
        : {}
    );
  });

  test('records an opening when the session id arrives late', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record({ opening_id: 'opening-one' }));

    const updated = store.updateInteractiveSession(WS, 'B1:resolve', {
      session_id: 'resolve-session'
    });

    expect(updated.queue.resolve_openings).toHaveProperty(
      'resolve-session.opening_id',
      'opening-one'
    );
  });

  test('keeps the original opening when a session id is reused', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({ session_id: 'resolve-session', opening_id: 'opening-one' })
    );

    store.recordInteractiveSession(
      WS,
      record({ session_id: 'resolve-session', opening_id: 'opening-two' })
    );

    expect(store.snapshot(WS).resolve_openings).toHaveProperty(
      'resolve-session.opening_id',
      'opening-one'
    );
  });

  test('defaults legacy queues to an empty session map', () => {
    const store = createQueueStore();

    const queue = store.load(WS);

    expect(queue.interactive_sessions).toEqual({});
  });

  test('normalizes optional fields and canonical keys on cold load', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ interactive_sessions: { wrong: record() } })
    );

    const sessions = createQueueStore().load(WS).interactive_sessions;

    expect(sessions).toEqual({
      'B1:resolve': {
        ...record(),
        mux: 'tmux',
        session_id: null,
        session_id_source: null,
        mode: null,
        source: null,
        forked_from: null,
        fallback_reason: null,
        attempt_id: null,
        failure_class: null,
        cwd: null,
        last_seen_alive_at: null,
        settled_at: null,
        settled_by: null,
        exit_requested_at: null,
        defer_since: null,
        turn_state: null,
        turn_state_since: null,
        last_message: null,
        last_message_read_at: null,
        conversation: null
      }
    });
  });

  test('keeps the hub multiplexer name through a cold load', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        interactive_sessions: {
          x: record({ pane_id: 'wR:p2', mux: 'herdr' })
        }
      })
    );

    const sessions = createQueueStore().load(WS).interactive_sessions;

    expect(sessions['B1:resolve']).toMatchObject({
      pane_id: 'wR:p2',
      mux: 'herdr'
    });
  });

  test('reads a record without the multiplexer name as tmux', () => {
    const store = createQueueStore();

    store.recordInteractiveSession(WS, record());

    expect(store.snapshot(WS).interactive_sessions['B1:resolve'].mux).toBe(
      'tmux'
    );
  });

  test('keeps an agy session-lane record whose id the hub list supplied', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        interactive_sessions: {
          x: record({
            kind: 'session_lane',
            provider: 'agy',
            session_id: 'conv-1',
            session_id_source: 'hub_list'
          })
        }
      })
    );

    const sessions = createQueueStore().load(WS).interactive_sessions;

    expect(sessions['B1:session_lane']).toMatchObject({
      provider: 'agy',
      session_id: 'conv-1',
      session_id_source: 'hub_list'
    });
  });

  test('persists a conversation state through a patch and cold reload', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({
        kind: 'inquiry',
        mode: 'resume',
        conversation: { stop: 'recovery:authority' }
      })
    );
    /** @type {import('./queue-store.js').ConversationState} */
    const conversation = {
      stop: 'recovery:authority',
      wait_id: null,
      processed_message_at: 40,
      result_record_version: 1,
      result_record_row: 'B1',
      prerequisite_handoff: true,
      prerequisite_check: true,
      message_excerpt: '범위 밖입니다',
      result: { kind: 'handoff', line: '인계 · 범위 확장 승인', at: 41 },
      handoff: {
        line: '인계 · 범위 확장 승인',
        source: 'result_line',
        message_at: 40,
        reserved_at: 41,
        prerequisite_check: true,
        prerequisite: {
          items: [
            { id: 'UI-two', condition: '완료', check: { kind: 'closed' } }
          ],
          source: 'session',
          progress: '조사',
          remaining: '검증',
          decision_ref: null
        },
        registrations: { 'UI-two': { state: 'pending', reason: 'readback' } },
        target: null,
        started_at: null
      },
      takeover_notified_at: null
    };

    store.updateInteractiveSession(WS, 'B1:inquiry', {
      conversation,
      last_message: {
        text: '인계 · 범위 확장 승인',
        at: 40,
        excerpt: '인계 · 범위 확장 승인 나머지',
        first_line: '인계 · 범위 확장 승인',
        event_at: 39
      }
    });

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:inquiry']
    ).toMatchObject({
      conversation,
      last_message: {
        excerpt: '인계 · 범위 확장 승인 나머지',
        first_line: '인계 · 범위 확장 승인',
        event_at: 39
      }
    });
  });

  test('initializes a launched conversation with empty processing fields', () => {
    const store = createQueueStore();

    store.recordInteractiveSession(
      WS,
      record({ kind: 'inquiry', conversation: { stop: 'awaiting_user=x' } })
    );

    expect(
      store.snapshot(WS).interactive_sessions['B1:inquiry'].conversation
    ).toEqual({
      stop: 'awaiting_user=x',
      wait_id: null,
      processed_message_at: null,
      message_excerpt: null,
      result: null,
      handoff: null,
      takeover_notified_at: null
    });
  });

  test('drops a startup wait whose kind is outside the list', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({ kind: 'session_lane', provider: 'codex' })
    );

    store.updateInteractiveSession(WS, 'B1:session_lane', {
      startup_wait: /** @type {any} */ ({
        kind: 'boot',
        fingerprint: 'fp',
        since: 20,
        notified_at: null
      })
    });

    expect(
      store.snapshot(WS).interactive_sessions['B1:session_lane'].startup_wait
    ).toBeUndefined();
  });

  test('keeps a listed startup wait and its pass fact through a cold reload', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({ kind: 'session_lane', provider: 'codex' })
    );

    store.updateInteractiveSession(WS, 'B1:session_lane', {
      startup_wait: {
        kind: 'hooks',
        fingerprint: 'fp',
        since: 20,
        notified_at: 30
      },
      startup_passed_at: 40
    });

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:session_lane']
    ).toMatchObject({
      startup_wait: {
        kind: 'hooks',
        fingerprint: 'fp',
        since: 20,
        notified_at: 30
      },
      startup_passed_at: 40
    });
  });

  test('keeps a chrome startup wait on a claude resolve window (UI-e5cq)', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record());

    store.updateInteractiveSession(WS, 'B1:resolve', {
      startup_wait: {
        kind: 'chrome',
        fingerprint: 'fp',
        since: 20,
        notified_at: null
      }
    });

    expect(
      store.snapshot(WS).interactive_sessions['B1:resolve'].startup_wait
    ).toEqual({
      kind: 'chrome',
      fingerprint: 'fp',
      since: 20,
      notified_at: null
    });
  });

  test('keeps the advance count, fingerprints and untrusted fact through a cold reload', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({ provider: 'codex', codex_project_untrusted: true })
    );

    store.updateInteractiveSession(WS, 'B1:resolve', {
      startup_advance_count: 2,
      startup_advance_fingerprints: ['fp1', 'fp2']
    });

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
    ).toMatchObject({
      startup_advance_count: 2,
      startup_advance_fingerprints: ['fp1', 'fp2'],
      codex_project_untrusted: true
    });
  });

  test('keeps a false untrusted fact through a cold reload', () => {
    const store = createQueueStore();

    store.recordInteractiveSession(
      WS,
      record({ provider: 'codex', codex_project_untrusted: false })
    );

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
        .codex_project_untrusted
    ).toBe(false);
  });

  test('keeps the two-minute notice stamp through a cold reload', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record({}));

    store.updateInteractiveSession(WS, 'B1:resolve', {
      startup_unseen_notified_at: 300_000
    });

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
        .startup_unseen_notified_at
    ).toBe(300_000);
  });

  test.each([
    ['a string', '300000'],
    ['NaN', Number.NaN],
    ['null', null]
  ])('drops a two-minute notice stamp that is %s', (_name, value) => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record({}));

    store.updateInteractiveSession(WS, 'B1:resolve', {
      startup_unseen_notified_at: /** @type {any} */ (value)
    });

    expect(
      store.snapshot(WS).interactive_sessions['B1:resolve']
    ).not.toHaveProperty('startup_unseen_notified_at');
  });

  test('drops a malformed advance count, blank fingerprints and a non-boolean untrusted flag', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({ codex_project_untrusted: /** @type {any} */ ('yes') })
    );

    store.updateInteractiveSession(WS, 'B1:resolve', {
      startup_advance_count: /** @type {any} */ (-1),
      startup_advance_fingerprints: /** @type {any} */ (['', 3])
    });

    const stored = store.snapshot(WS).interactive_sessions['B1:resolve'];
    expect(stored.startup_advance_count).toBeUndefined();
    expect(stored.startup_advance_fingerprints).toBeUndefined();
    expect(stored.codex_project_untrusted).toBeUndefined();
  });

  test('drops an attempt window startup wait whose kind is outside the list', () => {
    const attempt = makeAttempt({
      attempt_id: 'cx',
      bead_id: 'B1',
      interactive: {
        pane_id: '%8',
        tmux_session: 's',
        tmux_window: 'B1',
        startup_wait: /** @type {any} */ ({
          kind: 'boot',
          fingerprint: 'fp',
          since: 20,
          notified_at: null
        })
      }
    });

    expect(attempt.interactive?.startup_wait).toBeUndefined();
  });

  test('persists a failure handoff target and its start through a cold reload', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({ conversation: { stop: '실패 정리 중단 · x' } })
    );

    store.updateInteractiveSession(WS, 'B1:resolve', {
      conversation: {
        stop: '실패 정리 중단 · x',
        wait_id: null,
        processed_message_at: 40,
        message_excerpt: null,
        result: { kind: 'handoff', line: '인계 · 다시 돌린다', at: 41 },
        handoff: {
          line: '인계 · 다시 돌린다',
          source: 'result_line',
          message_at: 40,
          reserved_at: 41,
          target: { kind: 'cleanup', identity: 'cleanup:post_merge_jobs:7' },
          started_at: 50
        },
        takeover_notified_at: null
      }
    });

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
        .conversation?.handoff
    ).toMatchObject({
      target: { kind: 'cleanup', identity: 'cleanup:post_merge_jobs:7' },
      started_at: 50
    });
  });

  test('keeps the stale_residue handoff kind across a queue reload', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      record({ conversation: { stop: '실패 잔재 처분 실패 · x' } })
    );

    store.updateInteractiveSession(WS, 'B1:resolve', {
      conversation: {
        stop: '실패 잔재 처분 실패 · x',
        wait_id: null,
        processed_message_at: 40,
        message_excerpt: null,
        result: { kind: 'handoff', line: '인계 · 다시 돌린다', at: 41 },
        handoff: {
          line: '인계 · 다시 돌린다',
          source: 'result_line',
          message_at: 40,
          reserved_at: 41,
          target: { kind: 'stale_residue', identity: 'stale_residue:a1' },
          started_at: null
        },
        takeover_notified_at: null
      }
    });

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
        .conversation?.handoff?.target
    ).toEqual({ kind: 'stale_residue', identity: 'stale_residue:a1' });
  });

  test('keeps bead_session_ref across a queue reload', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'a1',
        bead_id: 'B1',
        bead_session_ref: 'claude:s1@host; codex:s2@host'
      }
    });

    const attempt = createQueueStore().load(WS).attempts.a1;

    expect(attempt.bead_session_ref).toBe('claude:s1@host; codex:s2@host');
  });

  test('keeps an empty dispatch-time session_ref apart from an unrecorded one', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a1', bead_id: 'B1', bead_session_ref: '' }
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a2', bead_id: 'B1' }
    });

    const attempts = createQueueStore().load(WS).attempts;

    expect([
      attempts.a1.bead_session_ref,
      'bead_session_ref' in attempts.a2
    ]).toEqual(['', false]);
  });

  test('keeps the wait id of an external conversation', () => {
    const store = createQueueStore();

    store.recordInteractiveSession(
      WS,
      record({
        kind: 'external_resume',
        conversation: { stop: '외부 작업 완료 w-1', wait_id: 'w-1' }
      })
    );

    expect(
      store.snapshot(WS).interactive_sessions['B1:external_resume'].conversation
        ?.wait_id
    ).toBe('w-1');
  });

  test('refuses to replace a conversation of any kind holding a handoff', () => {
    const store = createQueueStore();
    const held = record({
      conversation: {
        stop: '실패 정리 중단 · x',
        handoff: {
          line: '인계 · 다시',
          source: 'result_line',
          message_at: 1,
          reserved_at: 2
        }
      }
    });
    store.recordInteractiveSession(WS, held);

    const result = store.recordInteractiveSession(
      WS,
      record({ pane_id: '%2', conversation: { stop: '실패 정리 중단 · y' } })
    );

    expect(result.ok).toBe(false);
    expect(
      store.snapshot(WS).interactive_sessions['B1:resolve'].conversation
        ?.handoff?.line
    ).toBe('인계 · 다시');
  });

  test('records a refusal and clears it when a new conversation launches', () => {
    const store = createQueueStore();
    store.recordConversationRefusal(WS, 'B1', {
      reason: '결과 미상',
      kind: 'resolve'
    });

    store.recordInteractiveSession(
      WS,
      record({ conversation: { stop: '실패 정리 중단 · x' } })
    );

    expect(store.snapshot(WS).conversation_refusals).toEqual({});
  });

  test('persists a refusal through a cold reload', () => {
    const store = createQueueStore();

    store.recordConversationRefusal(WS, 'B1', {
      reason: 'action_in_flight',
      kind: 'external_resume'
    });

    expect(createQueueStore().load(WS).conversation_refusals.B1).toMatchObject({
      reason: 'action_in_flight',
      kind: 'external_resume'
    });
  });

  test('drops a malformed conversation result without dropping the record', () => {
    const store = createQueueStore();

    store.recordInteractiveSession(
      WS,
      record({
        kind: 'inquiry',
        conversation: { stop: 's', result: { kind: 'maybe', line: 'x', at: 1 } }
      })
    );

    expect(
      store.snapshot(WS).interactive_sessions['B1:inquiry'].conversation
    ).toMatchObject({ stop: 's', result: null });
  });

  test.each([
    { turn_state: 'dreaming' },
    { turn_state_since: '10' },
    { last_message: { text: '' } },
    { last_message: 'line' },
    { last_message_read_at: Number.NaN }
  ])('keeps the record and nulls a malformed turn field %j', (patch) => {
    const store = createQueueStore();

    store.recordInteractiveSession(WS, record(patch));

    const session = store.snapshot(WS).interactive_sessions['B1:resolve'];
    expect(session).toMatchObject({
      turn_state: null,
      turn_state_since: null,
      last_message: null,
      last_message_read_at: null
    });
  });

  test('preserves turn fields through a session patch', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record());

    store.updateInteractiveSession(WS, 'B1:resolve', {
      turn_state: 'question',
      turn_state_since: 30,
      last_message: { text: '답을 기다립니다', at: null },
      last_message_read_at: 25
    });

    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
    ).toMatchObject({
      turn_state: 'question',
      turn_state_since: 30,
      last_message: { text: '답을 기다립니다', at: null },
      last_message_read_at: 25
    });
  });

  test('loads an external resume session in resume mode', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        interactive_sessions: {
          any: record({
            kind: 'external_resume',
            mode: 'resume',
            source: 'session_ref',
            session_id: 'user-session',
            session_id_source: 'launch'
          })
        }
      })
    );

    const sessions = createQueueStore().load(WS).interactive_sessions;

    expect(sessions['B1:external_resume']).toMatchObject({
      kind: 'external_resume',
      mode: 'resume',
      source: 'session_ref',
      session_id: 'user-session'
    });
  });

  test('loads a session-lane window record (UI-lbm5 §4.4)', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        interactive_sessions: {
          any: record({
            kind: 'session_lane',
            mode: 'fresh',
            source: 'attempt',
            attempt_id: 'att-lane',
            session_id: 'lane-session',
            session_id_source: 'launch'
          })
        }
      })
    );

    const sessions = createQueueStore().load(WS).interactive_sessions;

    expect(sessions['B1:session_lane']).toMatchObject({
      kind: 'session_lane',
      attempt_id: 'att-lane',
      session_id: 'lane-session'
    });
  });

  test.each([
    { bead_id: '' },
    { kind: 'unknown' },
    { provider: 'unknown' },
    { pane_id: null },
    { tmux_session: '' },
    { tmux_window: null },
    { launched_at: '10' },
    { state: 'ended' }
  ])('drops malformed required fields %j', (patch) => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ interactive_sessions: { invalid: record(patch) } })
    );

    const sessions = createQueueStore().load(WS).interactive_sessions;

    expect(sessions).toEqual({});
  });

  test('replaces the same session key durably', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record());

    const result = store.recordInteractiveSession(
      WS,
      record({ pane_id: '%2', launched_at: 20 })
    );

    expect(result.ok).toBe(true);
    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
    ).toMatchObject({ pane_id: '%2', launched_at: 20 });
  });

  /** @param {Record<string, unknown>} [patch] */
  function reservedConversation(patch = {}) {
    return record({
      kind: 'inquiry',
      mode: 'resume',
      conversation: {
        stop: 'recovery:authority',
        handoff: {
          line: '인계 · 범위 확장 승인',
          source: 'result_line',
          message_at: 40,
          reserved_at: 41
        }
      },
      ...patch
    });
  }

  test('refuses a new launch over an unsettled handoff reservation', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, reservedConversation());

    const result = store.recordInteractiveSession(
      WS,
      record({
        kind: 'inquiry',
        pane_id: '%2',
        launched_at: 20,
        conversation: { stop: 'recovery:authority' }
      })
    );

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).interactive_sessions['B1:inquiry']).toMatchObject(
      { pane_id: '%1', conversation: { handoff: { source: 'result_line' } } }
    );
  });

  test('replaces a handoff reservation once it is settled', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(
      WS,
      reservedConversation({ settled_at: 30, settled_by: 'bd_closed' })
    );

    const result = store.recordInteractiveSession(
      WS,
      record({ kind: 'inquiry', pane_id: '%2', launched_at: 20 })
    );

    expect(result.ok).toBe(true);
  });

  test('persists a conversation-return child marker through cold reload', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'child',
        bead_id: 'B1',
        resumed_from: 'parent',
        conversation_return: { line: '인계 · 승인', source: 'button' }
      }
    });

    const attempt = createQueueStore().load(WS).attempts.child;

    expect(attempt.conversation_return).toEqual({
      line: '인계 · 승인',
      source: 'button'
    });
  });

  test('persists a session patch across restart', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record());

    const result = store.updateInteractiveSession(WS, 'B1:resolve', {
      session_id: 'sid',
      session_id_source: 'pane_option'
    });

    expect(result.ok).toBe(true);
    expect(
      createQueueStore().load(WS).interactive_sessions['B1:resolve']
    ).toMatchObject({ session_id: 'sid', session_id_source: 'pane_option' });
  });

  test('removes ended sessions durably', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, record());

    const result = store.removeInteractiveSession(WS, 'B1:resolve');

    expect(result.ok).toBe(true);
    expect(createQueueStore().load(WS).interactive_sessions).toEqual({});
  });

  test('settles every session of one bead while preserving prior settlement', () => {
    const store = createQueueStore({ now: () => 100 });
    store.recordInteractiveSession(WS, record());
    store.recordInteractiveSession(
      WS,
      record({ kind: 'inquiry', settled_at: 50, settled_by: 'discard' })
    );
    store.recordInteractiveSession(WS, record({ bead_id: 'B2' }));

    const result = store.markInteractiveSessionsSettled(WS, 'B1', 'done');

    expect(result.ok).toBe(true);
    expect(createQueueStore().load(WS).interactive_sessions).toMatchObject({
      'B1:resolve': { settled_at: 100, settled_by: 'done' },
      'B1:inquiry': { settled_at: 50, settled_by: 'discard' },
      'B2:resolve': { settled_at: null, settled_by: null }
    });
  });

  test('settles both unaccounted session kinds together', () => {
    const store = createQueueStore({ now: () => 100 });
    store.recordInteractiveSession(WS, record());
    store.recordInteractiveSession(WS, record({ kind: 'inquiry' }));

    store.markInteractiveSessionsSettled(WS, 'B1', 'bd_closed');

    expect(
      Object.values(store.snapshot(WS).interactive_sessions).map(
        (item) => item.settled_at
      )
    ).toEqual([100, 100]);
  });

  test('refuses mutations without a matching session', () => {
    const store = createQueueStore();

    const results = [
      store.updateInteractiveSession(WS, 'missing', { session_id: 'sid' }),
      store.removeInteractiveSession(WS, 'missing'),
      store.markInteractiveSessionsSettled(WS, 'missing', 'done')
    ];

    expect(results.map((result) => result.ok)).toEqual([false, false, false]);
    expect(store.snapshot(WS).revision).toBe(0);
  });
});

describe('live account preemption persistence', () => {
  test('persists pause intent and recovery receipt in one revision across restart', () => {
    const store = createQueueStore({ now: () => 100 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'live',
        bead_id: 'B1',
        runner: 'claude',
        status: 'running'
      }
    });
    const revision = store.snapshot(WS).revision;
    const intent = {
      reason: 'account_preempt',
      from: 'old',
      to: 'new',
      window: '5h',
      pct: 90
    };

    const result = store.requestAttemptControl(
      WS,
      /** @type {any} */ ({ attempt_id: 'live', kind: 'pause', intent })
    );

    expect(result.queue.revision).toBe(revision + 1);
    const restored = createQueueStore().load(WS);
    expect(restored.attempts.live.control).toMatchObject({ intent });
    expect(restored.auto_resume_pending).toEqual([
      {
        attempt_id: 'live',
        generation: 0,
        account: 'new',
        kind: 'account_switch',
        origin: 'live_preempt',
        switched_from: 'old'
      }
    ]);
  });

  test('keeps live preemption receipts independent of hold generations', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          live: {
            attempt_id: 'live',
            bead_id: 'B1',
            runner: 'claude',
            status: 'running'
          }
        },
        provider_hold: {
          claude: {
            since: 1,
            generation: 5,
            targets: [
              {
                kind: 'outage',
                model: 'opus',
                account: 'old',
                attempt_ids: ['live']
              }
            ]
          }
        },
        auto_resume_pending: [
          {
            attempt_id: 'live',
            generation: 0,
            account: 'new',
            kind: 'account_switch',
            origin: 'live_preempt',
            switched_from: 'old'
          },
          {
            attempt_id: 'invalid',
            generation: 0,
            account: 'new',
            kind: 'account_switch'
          }
        ]
      })
    );
    const store = createQueueStore();

    store.discardStaleAutoResumePending(WS);

    expect(store.snapshot(WS).auto_resume_pending).toEqual([
      {
        attempt_id: 'live',
        generation: 0,
        account: 'new',
        kind: 'account_switch',
        origin: 'live_preempt',
        switched_from: 'old'
      }
    ]);
  });

  test('normalizes live switch provenance and drops withdrawn target caps', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          live: {
            attempt_id: 'live',
            bead_id: 'B1',
            account_sources: { claude: 'live_switch', codex: null }
          }
        },
        provider_hold: {
          claude: {
            since: 1,
            generation: 5,
            targets: [
              {
                kind: 'usage_limit',
                model: 'opus',
                account: 'old',
                attempt_ids: ['live'],
                auto_switch: 'cap',
                disarm_notified_at: 1
              }
            ]
          }
        }
      })
    );

    const restored = createQueueStore().load(WS);

    expect(restored.attempts.live.account_sources).toEqual({
      claude: 'live_switch',
      codex: null
    });
    expect(restored.provider_hold.claude.targets[0].auto_switch).toBeNull();
    expect(restored.provider_hold.claude.targets[0]).not.toHaveProperty(
      'disarm_notified_at'
    );
  });
});

/** The dispatch head every resolution binding in this file is taken on. */
const RESOLUTION_DISPATCH_HEAD = 'd'.repeat(40);

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-queue-'));
  process.env.XDG_STATE_HOME = tmp_state;
});

test.each([true, false])(
  'late delivery binds the result and retires only the observed rung across restart (current %s)',
  (current) => {
    const store = createQueueStore();
    const request = { attempt_id: 'attempt', bead_id: 'B1' };
    const retry = {
      cause: 'network',
      origin_attempt_id: 'attempt',
      attempts: 1,
      max: 3,
      next_at: 100
    };
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { ...request, status: 'retry_wait', retry }
    });
    store.restoreRetryLineage(WS, { attempt_id: 'attempt', at: 100 });
    const expected_revision = store.snapshot(WS).revision;
    if (!current) {
      store.applyRetryEvent(WS, {
        event: { kind: 'retry_deferred', bead_id: 'B1', at: 200 }
      });
    }
    const delivery = {
      kind: /** @type {const} */ ('push'),
      state: /** @type {const} */ ('check'),
      target: 'a'.repeat(40),
      origin_attempt_id: 'attempt',
      attempts: 1,
      at: 120,
      reason: 'remote_unknown',
      notified: true
    };

    const result = store.takeLateDelivery(WS, {
      ...request,
      expected_revision,
      delivery
    });
    const restarted = createQueueStore();
    const after = restarted.snapshot(WS);

    expect(result.ok).toBe(current);
    expect(after.lineages).toHaveLength(current ? 0 : 1);
    expect(after.attempts.attempt.retry).toMatchObject({
      ...retry,
      next_at: current ? null : 100
    });
    expect(after.attempts.attempt.late_delivery).toEqual(
      current ? delivery : undefined
    );
    expect(
      restarted.restoreRetryLineage(WS, { attempt_id: 'attempt', at: 300 }).ok
    ).toBe(false);
  }
);

test('late delivery rejects a removed and identically restored schedule', () => {
  const store = createQueueStore();
  const attempt_id = 'old';
  const bead_id = 'B1';
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: {
      attempt_id,
      bead_id,
      status: 'retry_wait',
      retry: {
        cause: 'network',
        origin_attempt_id: attempt_id,
        attempts: 1,
        max: 3,
        next_at: 100
      }
    }
  });
  store.restoreRetryLineage(WS, { attempt_id, at: 100 });
  const before = store.snapshot(WS);
  store.applyRetryEvent(WS, { event: { kind: 'retry_succeeded', bead_id } });
  store.restoreRetryLineage(WS, { attempt_id, at: 100 });

  const result = store.takeLateDelivery(WS, {
    bead_id,
    attempt_id,
    expected_revision: before.revision,
    delivery: {
      origin_attempt_id: attempt_id,
      attempts: 1,
      kind: 'push',
      target: 'b'.repeat(40),
      state: 'adopted',
      reason: null,
      at: 100,
      notified: false
    }
  });

  expect(result.ok).toBe(false);
  expect(store.snapshot(WS).lineages).toEqual(before.lineages);
  expect(store.snapshot(WS).attempts.old.late_delivery).toBeUndefined();
});

test('keeps late role evidence with its original agy account after transfer and restart', () => {
  const store = createQueueStore({
    timeline: createBeadTimeline({ workspace_root: WS })
  });
  const attempt = {
    attempt_id: 'late',
    bead_id: 'B1',
    runner: 'agy',
    session_id: 'isolated-test',
    started_at: 1000,
    agy_slot_key: 'original'
  };
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt
  });
  store.updateAttempt(WS, {
    attempt_id: 'late',
    patch: { finished_at: 4000, status: 'done' }
  });
  const settled = { ...attempt, finished_at: 4000 };
  const evidence = {
    executors: [
      { model: 'gemini-3', effort: null, proof: 'edit', delegated: false }
    ]
  };

  store.retainRoleEvidence(
    WS,
    { ...settled, agy_slot_key: 'wrong' },
    { executors: [{ ...evidence.executors[0], model: 'gemini-9' }] }
  );
  store.retainRoleEvidence(WS, settled, evidence);
  store.retainRoleEvidence(WS, settled, { executors: [] });
  const restored = createQueueStore().readAttempt(WS, 'B1', 'late');

  expect(fs.existsSync(attemptRecordPath(WS, 'B1', 'late'))).toBe(true);
  expect(restored?.role_evidence?.implementation.executors).toMatchObject([
    { model: 'gemini-3' }
  ]);
});
describe('attempt execution profiles and terminal observations', () => {
  test('reads legacy attempts with a null execution profile', () => {
    const attempt = makeAttempt({ attempt_id: 'old', bead_id: 'B1' });

    expect(attempt.exec_profile).toBeNull();
  });

  test('normalizes profile keys to strings or null', () => {
    const attempt = makeAttempt({
      attempt_id: 'profile',
      bead_id: 'B1',
      exec_profile: {
        impl_model: 'sol',
        impl_effort: 'high',
        unexpected: 'ignored'
      }
    });

    expect(attempt.exec_profile).toEqual({
      impl_dispatch: null,
      impl_runtime: null,
      impl_model: 'sol',
      impl_effort: 'high',
      impl_review_model: null,
      impl_review_effort: null
    });
  });

  test.each(['done', 'failed', 'stopped', 'parked'])(
    'persists interactive transcript observation on %s',
    (status) => {
      const home = path.join(tmp_state, 'home');
      const directory = path.join(home, '.claude', 'projects', 'repo');
      fs.mkdirSync(directory, { recursive: true });
      fs.copyFileSync(
        new URL('./__fixtures__/claude-subagent.jsonl', import.meta.url),
        path.join(directory, 'terminal-session.jsonl')
      );
      const home_spy = vi.spyOn(os, 'homedir').mockReturnValue(home);
      const store = createQueueStore();
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: 'terminal',
          bead_id: 'B1',
          runner: 'claude',
          exec: 'session',
          interactive: {
            pane_id: '%1',
            tmux_session: 'session',
            tmux_window: '1'
          },
          session_id: 'terminal-session',
          status: 'running',
          started_at: 0
        }
      });
      try {
        store.updateAttempt(WS, {
          attempt_id: 'terminal',
          patch: { status, finished_at: Number.MAX_SAFE_INTEGER }
        });

        const durable = createQueueStore().load(WS).attempts.terminal;
        expect(durable.usage_segments.length).toBeGreaterThan(0);
        expect(durable.usage_legs.some((leg) => leg.role === 'subagent')).toBe(
          true
        );
        expect(durable.observation_checked).toBe(true);
      } finally {
        home_spy.mockRestore();
      }
    }
  );

  test('records one missing-observation event across repeated terminal settlements', () => {
    const timeline = createBeadTimeline({ workspace_root: WS });
    const store = createQueueStore({ timeline });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'missing-observation',
        bead_id: 'B1',
        runner: 'claude',
        session_id: 'missing-observation-file',
        exec: 'session',
        interactive: {
          pane_id: '%1',
          tmux_session: 'session',
          tmux_window: '1'
        },
        status: 'running'
      }
    });

    store.updateAttempt(WS, {
      attempt_id: 'missing-observation',
      patch: { status: 'failed', finished_at: 100 }
    });
    store.updateAttempt(WS, { attempt_id: 'missing-observation', patch: {} });

    const raw_lines = fs
      .readFileSync(beadTimelinePath(WS, 'B1'), 'utf8')
      .split('\n')
      .filter((line) => line.includes('"observation_missing"'));
    expect(raw_lines).toHaveLength(1);
    expect(
      timeline
        .readTimeline('B1')
        .filter((event) => event.kind === 'observation_missing')
    ).toMatchObject([{ reason: 'file_missing' }]);
  });

  test('records a transcript read failure as the missing-observation cause', () => {
    const home = path.join(tmp_state, 'unreadable-home');
    fs.mkdirSync(
      path.join(
        home,
        '.claude',
        'projects',
        'repo',
        'unreadable-session.jsonl'
      ),
      { recursive: true }
    );
    const home_spy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    const timeline = createBeadTimeline({ workspace_root: WS });
    const store = createQueueStore({ timeline });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'unreadable',
        bead_id: 'B1',
        runner: 'claude',
        session_id: 'unreadable-session',
        exec: 'session',
        interactive: {
          pane_id: '%1',
          tmux_session: 'session',
          tmux_window: '1'
        },
        status: 'running'
      }
    });
    try {
      store.updateAttempt(WS, {
        attempt_id: 'unreadable',
        patch: { status: 'failed', finished_at: 100 }
      });

      expect(
        timeline
          .readTimeline('B1')
          .filter((event) => event.kind === 'observation_missing')
      ).toMatchObject([{ reason: 'read_failure' }]);
    } finally {
      home_spy.mockRestore();
    }
  });

  test('backfills a transferred record once and drops it from the pending list', () => {
    const home = path.join(tmp_state, 'transferred-home');
    const directory = path.join(home, '.claude', 'projects', 'repo');
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(
      new URL('./__fixtures__/claude-subagent.jsonl', import.meta.url),
      path.join(directory, 'transferred-session.jsonl')
    );
    const record_file = attemptRecordPath(WS, 'B1', 'transferred');
    fs.mkdirSync(path.dirname(record_file), { recursive: true });
    fs.writeFileSync(
      record_file,
      JSON.stringify({
        attempt_id: 'transferred',
        bead_id: 'B1',
        runner: 'claude',
        session_id: 'transferred-session',
        status: 'done',
        started_at: 0,
        finished_at: Number.MAX_SAFE_INTEGER
      })
    );
    const home_spy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    const store = createQueueStore();
    try {
      const pending = store.transferredObservationBackfill(WS);
      const written = store.backfillTransferredObservation(WS, pending[0]);

      const saved = /** @type {any} */ (
        store.readAttempt(WS, 'B1', 'transferred')
      );
      expect(pending).toEqual([{ bead_id: 'B1', attempt_id: 'transferred' }]);
      expect(written).toBe(true);
      expect(
        saved.usage_legs.some(
          (/** @type {any} */ leg) => leg.role === 'subagent'
        )
      ).toBe(true);
      expect(saved.observation_checked).toBe(true);
      expect(store.transferredObservationBackfill(WS)).toEqual([]);
    } finally {
      home_spy.mockRestore();
    }
  });

  test('keeps the cause of a transcript read the caller already ran', () => {
    const timeline = createBeadTimeline({ workspace_root: WS });
    const store = createQueueStore({ timeline });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'backfilled',
        bead_id: 'B1',
        runner: 'claude',
        session_id: 'backfilled-session',
        status: 'failed',
        finished_at: 100
      }
    });

    store.updateAttempt(WS, {
      attempt_id: 'backfilled',
      patch: { observation_checked: true },
      observation_cause: 'read_failure'
    });

    expect(
      timeline
        .readTimeline('B1')
        .filter((event) => event.kind === 'observation_missing')
    ).toMatchObject([{ reason: 'read_failure' }]);
  });
});

describe('worker/queue-store remove', () => {
  test('retires a live attempt linked only by the legacy issue list', () => {
    const raw = JSON.parse(
      fs.readFileSync(
        new URL(
          './__fixtures__/legacy-repair-lane-queue.json',
          import.meta.url
        ),
        'utf8'
      )
    );
    const intent = raw.completion_intents['UI-root'];
    const list_key = Object.keys(intent).find((key) =>
      key.endsWith('_bead_ids')
    );
    expect(list_key).toBeDefined();
    intent[String(list_key)] = ['UI-linked'];
    intent.active_op = null;
    raw.attempts = {
      linked: {
        attempt_id: 'linked',
        bead_id: 'UI-linked',
        status: 'running',
        pid: 4242,
        started_at: 1000
      },
      other: {
        attempt_id: 'other',
        bead_id: 'UI-other',
        status: 'running',
        started_at: 1000
      }
    };
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    const store = createQueueStore();

    const pending = store.pendingRepairLaneRetirements(WS);
    const result = store.retireRepairLane(WS, {
      root_bead_id: 'UI-root',
      at: 5000
    });

    expect(pending[0].attempt_ids).toEqual(['linked']);
    expect(result.queue.attempts.linked).toMatchObject({
      status: 'failed',
      cause: 'repair_lane_retired',
      finished_at: 5000
    });
    expect(result.queue.attempts.other.status).toBe('running');
  });
  test.each([false, true])(
    'reports not_found without a revision bump with admission=%s',
    (admission) => {
      const store = createQueueStore();
      if (admission) {
        store.recordAdmission(WS, {
          bead_id: 'missing',
          reason: 'not_ready:deferred'
        });
      }
      const before = store.snapshot(WS);

      const result = store.remove(WS, {
        bead_id: 'missing',
        expected_revision: before.revision
      });

      expect(result).toMatchObject({
        ok: false,
        conflict: false,
        reason: 'not_found'
      });
      expect(store.snapshot(WS)).toEqual(before);
    }
  );

  test('removes a pr_wait row', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'a1', bead_id: 'B1' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'B1',
      attempt_id: 'a1',
      patch: { status: 'done' }
    });

    const result = store.remove(WS, {
      bead_id: 'B1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(result.ok).toBe(true);
    expect(result.queue.pr_wait).toEqual([]);
  });

  test('refuses removal under an active discard', () => {
    const store = createQueueStore();
    store.place(WS, { bead_id: 'B1', expected_revision: 0 });
    store.createDiscardOperation(WS, {
      expected_revision: store.snapshot(WS).revision,
      operation: {
        operation_id: 'd1',
        bead_id: 'B1',
        source_snapshot: { repo: '/repo', branch: 'B1' }
      }
    });
    const before = store.snapshot(WS);

    const result = store.remove(WS, {
      bead_id: 'B1',
      expected_revision: before.revision
    });

    expect(result).toMatchObject({ ok: false, conflict: false });
    expect(result.reason).not.toBe('not_found');
    expect(store.snapshot(WS)).toEqual(before);
  });
});

describe('worker/queue-store attempt diagnostics', () => {
  test('persists a refusal without changing the terminal attempt record', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'diagnostic-prior',
        bead_id: 'UI-diagnostic',
        status: 'failed',
        cause: 'no_pr',
        session_id: 'prior-session'
      }
    });
    const before = store.snapshot(WS).attempts['diagnostic-prior'];

    const result = store.recordAttemptDiagnostic(WS, {
      attempt_id: 'diagnostic-prior',
      patch: { resume_refused: 'route_changed:pr→quick_fix' }
    });

    expect(result.ok).toBe(true);
    expect(
      createQueueStore().snapshot(WS).attempts['diagnostic-prior']
    ).toEqual({
      ...before,
      resume_refused: 'route_changed:pr→quick_fix'
    });
  });

  test('leaves the queue unchanged when the diagnostic target is absent', () => {
    const store = createQueueStore();
    const before = store.snapshot(WS);

    const result = store.recordAttemptDiagnostic(WS, {
      attempt_id: 'missing',
      patch: { resume_refused: 'route_changed:pr→quick_fix' }
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS)).toEqual(before);
  });
});

describe('worker/queue-store provider hold', () => {
  /**
   * Add one provider-scoped attempt record.
   *
   * @param {any} queue_store
   * @param {string} attempt_id
   * @param {Partial<import('./queue-store.js').Attempt>} [patch]
   */
  function seedProviderAttempt(queue_store, attempt_id, patch = {}) {
    queue_store.appendAttempt(WS, {
      expected_revision: queue_store.snapshot(WS).revision,
      attempt: { attempt_id, bead_id: attempt_id }
    });
    queue_store.updateAttempt(WS, {
      attempt_id,
      patch: {
        runner: 'claude',
        model: 'opus',
        status: 'running',
        ...patch
      }
    });
  }

  /**
   * Allow one account set to receive a claude switch (spec §3.1 policy).
   *
   * @param {any} queue_store
   * @param {string[]} accounts
   */
  function allowSwitchAccounts(queue_store, accounts) {
    queue_store.setProviderLimitPolicy(WS, {
      expected_revision: queue_store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'switch', accounts }
    });
  }

  /**
   * Hold one seeded attempt on a stable target.
   *
   * @param {ReturnType<typeof createQueueStore>} queue_store
   * @param {string} attempt_id
   */
  function holdProviderAttempt(queue_store, attempt_id) {
    const result = queue_store.holdProviderAttempt(WS, {
      attempt_id,
      patch: {
        status: 'paused',
        cause: 'provider_outage:overloaded_529',
        cause_detail: {
          kind: 'provider_outage',
          message: 'API Error: 529 Overloaded',
          summary: 'API Error: 529 Overloaded',
          resets_at: null
        },
        finished_at: 1000
      },
      runner: 'claude',
      target: {
        kind: 'outage',
        model: 'opus',
        account: 'held@example.com',
        detail: 'overloaded_529',
        last_error: 'API Error: 529 Overloaded',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    });
    if (!result.ok || typeof result.generation !== 'number') {
      throw new Error('provider hold setup failed');
    }
    return { ...result, generation: result.generation };
  }

  /**
   * Release one global target and settle this workspace — the store half of
   * a probe recovery (UI-3v1h §5.4).
   *
   * @param {ReturnType<typeof createQueueStore>} queue_store
   * @param {{ runner: string, kind: 'outage'|'usage_limit', model: string, account: string|null }} key
   * @param {Record<string, string[]|null>} [listed]
   */
  function releaseTarget(queue_store, key, listed = {}) {
    const found = queue_store.providerHolds.findBy(key);
    if (found) {
      queue_store.providerHolds.remove(found.target.target_id);
    }
    return queue_store.settleProviderMembers(WS, {
      listed,
      runners: [key.runner]
    });
  }

  test('persists the paused attempt and provider target in one revision', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    const before = store.snapshot(WS).revision;

    const result = holdProviderAttempt(store, 'att-1');

    expect(result.queue.revision).toBe(before + 1);
    expect(result.queue.attempts['att-1']).toMatchObject({
      status: 'paused',
      cause: 'provider_outage:overloaded_529',
      cause_detail: {
        kind: 'provider_outage',
        message: 'API Error: 529 Overloaded',
        summary: 'API Error: 529 Overloaded',
        resets_at: null
      }
    });
    expect(result.queue.provider_hold.claude.targets[0].attempt_ids).toEqual([
      'att-1'
    ]);
  });

  test('restores provider holds and cause details after a cold load', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    holdProviderAttempt(store, 'att-1');

    store.__clearCacheForTest();
    const restored = store.snapshot(WS);

    expect(restored.provider_hold.claude.targets[0]).toMatchObject({
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com'
    });
    expect(restored.attempts['att-1'].cause_detail).toMatchObject({
      message: 'API Error: 529 Overloaded',
      summary: 'API Error: 529 Overloaded',
      resets_at: null
    });
  });

  test('ignores retired disarm timestamps on update and cold load', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    const held = holdProviderAttempt(store, 'att-1');

    const updated = store.updateProviderTarget(WS, {
      runner: 'claude',
      generation: held.generation,
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com',
      patch: /** @type {any} */ ({ disarm_notified_at: 1234 })
    });
    const restored = createQueueStore().snapshot(WS);

    expect(updated.queue.provider_hold.claude.targets[0]).not.toHaveProperty(
      'disarm_notified_at'
    );
    expect(restored.provider_hold.claude.targets[0]).not.toHaveProperty(
      'disarm_notified_at'
    );
  });

  // RED 1 (spec §5)
  test('migrates a disabled legacy auto-switch flag to both wait modes', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ revision: 1, provider_auto_switch: false })
    );

    const loaded = createQueueStore().snapshot(WS);

    expect(loaded.provider_limit_policy.claude.mode).toBe('wait');
    expect(loaded.provider_limit_policy.codex.mode).toBe('wait');
  });

  // RED 2 (spec §5)
  test('loads a legacy queue without the flag as the switch default', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify({ revision: 2 }));

    const loaded = createQueueStore().snapshot(WS);

    expect(loaded.provider_limit_policy).toEqual({
      claude: {
        mode: 'switch',
        accounts: [],
        preempt_5h_pct: null,
        preempt_weekly_pct: null,
        candidate_order: 'listed'
      },
      codex: {
        mode: 'switch',
        accounts: [],
        preempt_5h_pct: null,
        preempt_weekly_pct: null,
        candidate_order: 'listed'
      }
    });
    expect(
      /** @type {Record<string, unknown>} */ (loaded).provider_auto_switch
    ).toBeUndefined();
  });

  test('persists an agy allow list as lowercase email addresses', () => {
    const store = createQueueStore();
    const revision = store.snapshot(WS).revision;

    store.setProviderLimitPolicy(WS, {
      expected_revision: revision,
      runner: 'agy',
      patch: { accounts: ['Spare@example.test', 'spare@example.test'] }
    });

    expect(
      createQueueStore().snapshot(WS).provider_limit_policy.agy?.accounts
    ).toEqual(['spare@example.test']);
  });

  test('rejects a stale revision when changing agy policy mode', () => {
    const store = createQueueStore();
    const revision = store.snapshot(WS).revision;
    store.setProviderLimitPolicy(WS, {
      expected_revision: revision,
      runner: 'agy',
      patch: { mode: 'wait' }
    });

    const stale = store.setProviderLimitPolicy(WS, {
      expected_revision: revision,
      runner: 'agy',
      patch: { mode: 'switch' }
    });

    expect(stale).toMatchObject({
      ok: false,
      conflict: true,
      queue: { provider_limit_policy: { agy: { mode: 'wait' } } }
    });
  });

  // RED 3 (spec §5)
  test('merges one runner policy patch under revision CAS', () => {
    const store = createQueueStore();
    const revision = store.snapshot(WS).revision;

    const applied = store.setProviderLimitPolicy(WS, {
      expected_revision: revision,
      runner: 'codex',
      patch: { mode: 'wait', accounts: ['codex-a'] }
    });
    const stale = store.setProviderLimitPolicy(WS, {
      expected_revision: revision,
      runner: 'codex',
      patch: { mode: 'switch' }
    });

    expect(applied.queue.provider_limit_policy.codex).toEqual({
      mode: 'wait',
      accounts: ['codex-a'],
      preempt_5h_pct: null,
      preempt_weekly_pct: null,
      candidate_order: 'listed'
    });
    expect(applied.queue.provider_limit_policy.claude).toEqual({
      mode: 'switch',
      accounts: [],
      preempt_5h_pct: null,
      preempt_weekly_pct: null,
      candidate_order: 'listed'
    });
    expect(stale.conflict).toBe(true);
    expect(stale.queue.provider_limit_policy.codex.mode).toBe('wait');
  });

  test('saves a weekly patch against the legacy policy revision', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 2,
        provider_limit_policy: {
          codex: { mode: 'switch', accounts: [], preempt_pct: 57 }
        }
      })
    );
    const store = createQueueStore();
    const revision = store.snapshot(WS).revision;

    store.setProviderLimitPolicy(WS, {
      expected_revision: revision,
      runner: 'codex',
      patch: { preempt_weekly_pct: 80, candidate_order: 'weekly' }
    });
    const stale = store.setProviderLimitPolicy(WS, {
      expected_revision: revision,
      runner: 'codex',
      patch: { preempt_5h_pct: 99 }
    });

    expect({
      conflict: stale.conflict,
      policy: createQueueStore().snapshot(WS).provider_limit_policy.codex
    }).toEqual({
      conflict: true,
      policy: {
        mode: 'switch',
        accounts: [],
        preempt_5h_pct: 57,
        preempt_weekly_pct: 80,
        candidate_order: 'weekly'
      }
    });
  });

  // RED 4 (spec §5)
  test('normalizes duplicate accounts and an out-of-range threshold', () => {
    const store = createQueueStore();

    const applied = store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: {
        accounts: ['a@example.com', 'a@example.com', 'bad key', ''],
        preempt_pct: 140
      }
    });

    expect(applied.queue.provider_limit_policy.claude).toEqual({
      mode: 'switch',
      accounts: ['a@example.com'],
      preempt_5h_pct: null,
      preempt_weekly_pct: null,
      candidate_order: 'listed'
    });
  });

  test('records an account-switch receipt in the hold mutation', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-switch');
    allowSwitchAccounts(store, ['new@example.com']);
    const before = store.snapshot(WS).revision;

    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'att-switch',
      patch: {
        status: 'paused',
        cause: 'provider_outage:usage_limit'
      },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: 5000,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: 'new@example.com' }
    });

    expect(result.queue.revision).toBe(before + 1);
    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBeNull();
    expect(result.queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'att-switch',
        generation: result.generation,
        account: 'new@example.com',
        kind: 'account_switch',
        switched_from: 'old@example.com'
      }
    ]);
  });

  test('binds no membership to an attempt the entry switches away (UI-3v1h §5.4)', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-switch');
    allowSwitchAccounts(store, ['new@example.com']);

    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'att-switch',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: 5000,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: 'new@example.com' }
    });

    expect(result.queue.provider_hold_members).toEqual({});
    expect(result.queue.provider_hold.claude.targets[0]).toMatchObject({
      account: 'old@example.com',
      attempt_ids: []
    });
  });

  // RED 5 (spec §5)
  test('records disabled when the runner is in wait mode', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-disabled');
    store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'wait', accounts: ['new@example.com'] }
    });

    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'att-disabled',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: 'new@example.com' }
    });

    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBe(
      'disabled'
    );
    expect(result.queue.auto_resume_pending).toEqual([]);
  });

  // RED 6 (spec §5)
  test('records unconfigured when no account is allowed to receive a switch', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-unconfigured');

    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'att-unconfigured',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: 'new@example.com' }
    });

    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBe(
      'unconfigured'
    );
    expect(result.queue.auto_resume_pending).toEqual([]);
  });

  /**
   * Hold one seeded attempt on a usage-limit target under the current policy.
   *
   * @param {ReturnType<typeof createQueueStore>} queue_store
   * @param {string} attempt_id
   * @param {string|null} account
   */
  function holdUsageLimit(queue_store, attempt_id, account) {
    seedProviderAttempt(queue_store, attempt_id);
    return queue_store.holdProviderAttempt(WS, {
      attempt_id,
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: null }
    });
  }

  test('rebinds held members to none when the runner leaves wait mode', () => {
    const store = createQueueStore();
    store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'wait', accounts: ['new@example.com'] }
    });
    holdUsageLimit(store, 'att-wait', 'old@example.com');

    const result = store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'switch' }
    });

    expect(result.queue.provider_hold_members['att-wait'].auto_switch).toBe(
      'none'
    );
    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBe(
      'none'
    );
  });

  test('rebinds held members to disabled when the runner enters wait mode', () => {
    const store = createQueueStore();
    allowSwitchAccounts(store, ['new@example.com']);
    holdUsageLimit(store, 'att-switch', 'old@example.com');

    const result = store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'wait' }
    });

    expect(result.queue.provider_hold_members['att-switch'].auto_switch).toBe(
      'disabled'
    );
  });

  test('rebinds unconfigured members when only the allowed accounts change', () => {
    const store = createQueueStore();
    holdUsageLimit(store, 'att-empty', 'old@example.com');

    const result = store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { accounts: ['new@example.com'] }
    });

    expect(result.queue.provider_hold_members['att-empty'].auto_switch).toBe(
      'none'
    );
  });

  test('rebinds an account-unresolved usage target with the new policy', () => {
    const store = createQueueStore();
    holdUsageLimit(store, 'att-unresolved', null);

    const result = store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'wait' }
    });

    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBe(
      'disabled'
    );
  });

  test('leaves outage members without a switch verdict on a policy change', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-outage');
    holdProviderAttempt(store, 'att-outage');

    const result = store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'wait' }
    });

    expect(result.queue.provider_hold_members['att-outage'].auto_switch).toBe(
      null
    );
  });

  test('rejects a candidate dropped from the allowed set after selection', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-toggle-race');
    allowSwitchAccounts(store, ['other@example.com']);

    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'att-toggle-race',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: 'new@example.com' }
    });

    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBe(
      'none'
    );
    expect(result.queue.auto_resume_pending).toEqual([]);
  });

  // 보존 검증 28 (spec §5)
  test('records none when no account-switch candidate exists', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-none');
    allowSwitchAccounts(store, ['new@example.com']);

    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'att-none',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: null }
    });

    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBe(
      'none'
    );
    expect(result.queue.auto_resume_pending).toEqual([]);
  });

  describe('repo policy only (UI-32oq §4.1)', () => {
    afterEach(() => {
      __resetLimitPolicySettingsForTest();
    });

    /**
     * Save the stored repo policy for claude.
     *
     * @param {any} store
     * @param {'wait'|'switch'} mode
     * @param {string[]} accounts
     */
    function setRepoPolicy(store, mode, accounts) {
      store.setProviderLimitPolicy(WS, {
        expected_revision: store.snapshot(WS).revision,
        runner: 'claude',
        patch: { mode, accounts }
      });
    }

    /**
     * Rewrite the stored claude mode on disk and cold-load a new store: the
     * held verdicts stay as they were bound before, as the retired global
     * override left them.
     *
     * @param {'wait'|'switch'} mode
     * @returns {ReturnType<typeof createQueueStore>}
     */
    function restartWithStoredMode(mode) {
      const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
      raw.provider_limit_policy.claude.mode = mode;
      fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
      return createQueueStore();
    }

    test('records disabled for a waiting repo while the global auto switch is on', () => {
      const store = createQueueStore();
      setRepoPolicy(store, 'wait', ['new@example.com']);
      __setLimitPolicySettingsForTest({
        claude: { auto_switch: true, accounts: ['new@example.com'] }
      });

      const result = holdUsageLimit(store, 'att-repo-wait', 'old@example.com');

      expect(
        result.queue.provider_hold_members['att-repo-wait'].auto_switch
      ).toBe('disabled');
    });

    test('records none for a switching repo while the global auto switch is off', () => {
      const store = createQueueStore();
      setRepoPolicy(store, 'switch', ['new@example.com']);
      __setLimitPolicySettingsForTest({
        claude: { auto_switch: false, accounts: [] }
      });

      const result = holdUsageLimit(
        store,
        'att-repo-switch',
        'old@example.com'
      );

      expect(
        result.queue.provider_hold_members['att-repo-switch'].auto_switch
      ).toBe('none');
    });

    test('rebinds a none verdict left under a policy that now waits to disabled', () => {
      const store = createQueueStore();
      setRepoPolicy(store, 'switch', ['new@example.com']);
      holdUsageLimit(store, 'att-rebind', 'old@example.com');
      const restarted = restartWithStoredMode('wait');

      const result = restarted.rebindProviderSwitchVerdicts(WS, 'claude');

      expect(result.ok).toBe(true);
      expect(result.queue.provider_hold_members['att-rebind'].auto_switch).toBe(
        'disabled'
      );
    });

    test('clears the planned switch of a verdict it rebinds to disabled', () => {
      const store = createQueueStore();
      setRepoPolicy(store, 'switch', ['new@example.com']);
      const held = holdUsageLimit(store, 'att-back', 'old@example.com');
      store.updateProviderTarget(WS, {
        runner: 'claude',
        generation: /** @type {number} */ (held.generation),
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        patch: {
          switch_ready_at: 10_000,
          switch_ready_account: 'new@example.com'
        }
      });
      const restarted = restartWithStoredMode('wait');

      const result = restarted.rebindProviderSwitchVerdicts(WS, 'claude');

      expect(result.queue.provider_hold_members['att-back']).toMatchObject({
        auto_switch: 'disabled',
        switch_ready_at: null,
        switch_ready_account: null
      });
    });

    test('keeps the stored repo policy through a rebind', () => {
      const store = createQueueStore();
      setRepoPolicy(store, 'switch', ['repo@example.com']);
      holdUsageLimit(store, 'att-keep', 'old@example.com');
      const restarted = restartWithStoredMode('wait');

      const result = restarted.rebindProviderSwitchVerdicts(WS, 'claude');

      expect(result.queue.provider_limit_policy.claude).toEqual({
        mode: 'wait',
        accounts: ['repo@example.com'],
        preempt_5h_pct: null,
        preempt_weekly_pct: null,
        candidate_order: 'listed'
      });
    });

    test('writes nothing when a rebind changes no verdict', () => {
      const store = createQueueStore();
      setRepoPolicy(store, 'wait', []);
      holdUsageLimit(store, 'att-same', 'old@example.com');
      const before = store.snapshot(WS).revision;

      const result = store.rebindProviderSwitchVerdicts(WS, 'claude');

      expect(result.ok).toBe(false);
      expect(store.snapshot(WS).revision).toBe(before);
    });
  });

  /**
   * Store a none-held source whose next receiving account is known.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {Partial<import('./queue-store.js').Attempt>} [patch]
   */
  function noneSwitchHold(store, patch = {}) {
    seedProviderAttempt(store, 'none-source', patch);
    allowSwitchAccounts(store, ['new@example.com']);
    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'none-source',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: 90_000,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: null }
    });
    return {
      runner: 'claude',
      generation: /** @type {number} */ (result.generation),
      model: 'opus',
      account: 'old@example.com',
      candidate_account: 'new@example.com'
    };
  }

  test('persists the switch deadline and receiving account through cold load', () => {
    const store = createQueueStore();
    const identity = noneSwitchHold(store);
    store.updateProviderTarget(WS, {
      ...identity,
      kind: 'usage_limit',
      patch: {
        switch_ready_at: 10_000,
        switch_ready_account: 'new@example.com'
      }
    });

    store.__clearCacheForTest();

    expect(store.snapshot(WS).provider_hold.claude.targets[0]).toMatchObject({
      switch_ready_at: 10_000,
      switch_ready_account: 'new@example.com'
    });
  });

  test('queues one switch receipt while retaining the exhausted source target', () => {
    const store = createQueueStore();
    const identity = noneSwitchHold(store, {
      auto_resume_kind: 'provider_outage'
    });

    store.switchHeldProviderAttempts(WS, identity);
    store.switchHeldProviderAttempts(WS, identity);

    const queue = store.snapshot(WS);
    expect(queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'none-source',
        generation: identity.generation,
        account: 'new@example.com',
        kind: 'account_switch',
        switched_from: 'old@example.com'
      }
    ]);
    expect(queue.provider_hold.claude.targets[0]).toMatchObject({
      account: 'old@example.com',
      auto_switch: null,
      switch_ready_at: null,
      switch_ready_account: null
    });
  });

  test.each([
    'wait',
    'unallowed',
    'held',
    'generation',
    'resumed',
    'withdrawn',
    'dismissed'
  ])(
    'rejects a switch when %s changes after candidate selection',
    (condition) => {
      const store = createQueueStore();
      const identity = noneSwitchHold(store);
      if (condition === 'wait' || condition === 'unallowed') {
        store.setProviderLimitPolicy(WS, {
          expected_revision: store.snapshot(WS).revision,
          runner: 'claude',
          patch: condition === 'wait' ? { mode: 'wait' } : { accounts: [] }
        });
      } else if (condition === 'held') {
        seedProviderAttempt(store, 'candidate');
        store.holdProviderAttempt(WS, {
          attempt_id: 'candidate',
          patch: { status: 'paused' },
          runner: 'claude',
          target: {
            ...store.snapshot(WS).provider_hold.claude.targets[0],
            account: 'new@example.com',
            attempt_ids: []
          }
        });
      } else if (condition === 'generation') {
        identity.generation += 1;
      } else if (condition === 'resumed') {
        seedProviderAttempt(store, 'child', { resumed_from: 'none-source' });
      } else {
        store.updateAttempt(WS, {
          attempt_id: 'none-source',
          patch:
            condition === 'withdrawn'
              ? {
                  withdrawn: {
                    at: 1000,
                    from_status: 'paused',
                    from_cause: 'provider_outage:usage_limit'
                  }
                }
              : { dismissed_at: 1000 }
        });
      }

      const result = store.switchHeldProviderAttempts(WS, identity);

      expect(result.ok).toBe(false);
      expect(store.snapshot(WS).auto_resume_pending).toEqual([]);
    }
  );

  // RED 7 (spec §5)
  test('still switches a lineage that already consumed its reset resume', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-cap', {
      auto_resume_kind: 'provider_outage'
    });
    allowSwitchAccounts(store, ['new@example.com']);

    const result = store.holdProviderAttempt(WS, {
      attempt_id: 'att-cap',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: 'new@example.com' }
    });

    expect(result.queue.provider_hold.claude.targets[0].auto_switch).toBeNull();
    expect(result.queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'att-cap',
        generation: result.generation,
        account: 'new@example.com',
        kind: 'account_switch',
        switched_from: 'old@example.com'
      }
    ]);
  });

  // RED 8 (spec §5)
  test('preserves an account-switch resume marker through normalization', () => {
    const attempt = makeAttempt({
      attempt_id: 'att-kind',
      bead_id: 'UI-kind',
      auto_resume_kind: 'account_switch'
    });

    expect(attempt.auto_resume_kind).toBe('account_switch');
  });

  // RED 9 (spec §5)
  test('leaves the reset-resume cap unspent for an account-switch lineage', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-switch-child', {
      auto_resume_kind: 'account_switch'
    });
    const held = holdProviderAttempt(store, 'att-switch-child');

    const recovered = releaseTarget(store, {
      runner: 'claude',
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com'
    });

    expect(
      store.snapshot(WS).attempts['att-switch-child'].auto_resume_kind
    ).toBe('account_switch');
    expect(recovered.disarmed_attempt_ids).toEqual([]);
    expect(recovered.queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'att-switch-child',
        generation: held.generation,
        account: 'held@example.com',
        kind: 'provider_outage'
      }
    ]);
  });

  test('clears only runner-wide usage-limit targets for manual resume', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-global');
    seedProviderAttempt(store, 'att-account');
    seedProviderAttempt(store, 'att-unrelated');
    /**
     * @param {string} attempt_id
     * @param {string|null} account
     */
    const targetInput = (attempt_id, account) => ({
      attempt_id,
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: /** @type {const} */ ('usage_limit'),
        model: 'opus',
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    });
    store.holdProviderAttempt(WS, targetInput('att-global', null));
    store.holdProviderAttempt(
      WS,
      targetInput('att-account', 'held@example.com')
    );
    store.holdProviderAttempt(WS, {
      ...targetInput('att-unrelated', null),
      target: {
        ...targetInput('att-unrelated', null).target,
        model: 'sonnet'
      }
    });

    const result = store.clearManualProviderResumeTarget(WS, {
      runner: 'claude',
      attempt_id: 'att-global'
    });

    expect(result.queue.provider_hold.claude.targets).toHaveLength(2);
    expect(result.queue.provider_hold.claude.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: 'held@example.com' }),
        expect.objectContaining({ account: null, model: 'sonnet' })
      ])
    );
  });

  test('round-trips account-switch and resume-fallback attempt fields', () => {
    const attempt = makeAttempt({
      attempt_id: 'att-fields',
      bead_id: 'UI-fields',
      account_sources: { claude: 'outage_switch', codex: null },
      account_switched_from: 'old@example.com',
      resume_fallback: {
        reason: 'transcript_missing',
        session_id: 'session-1'
      }
    });

    expect(attempt.account_sources).toEqual({
      claude: 'outage_switch',
      codex: null
    });
    expect(attempt.account_switched_from).toBe('old@example.com');
    expect(attempt.resume_fallback).toEqual({
      reason: 'transcript_missing',
      session_id: 'session-1'
    });
  });

  test('records recovery receipts before a target leaves the hold', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    const held = holdProviderAttempt(store, 'att-1');

    const recovered = releaseTarget(store, {
      runner: 'claude',
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com'
    });

    expect(recovered.queue.provider_hold).toEqual({});
    expect(recovered.queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'att-1',
        generation: held.generation,
        account: 'held@example.com',
        kind: 'provider_outage'
      }
    ]);
  });

  test('persists an unpinned resume when a deleted account target is released', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    const held = holdProviderAttempt(store, 'att-1');
    const revision = store.snapshot(WS).revision;

    const released = releaseTarget(
      store,
      {
        runner: 'claude',
        kind: 'outage',
        model: 'opus',
        account: 'held@example.com'
      },
      { claude: ['other@example.com'] }
    );

    expect(released.queue.revision).toBe(revision + 1);
    expect(released.queue.provider_hold).toEqual({});
    expect(createQueueStore().snapshot(WS).auto_resume_pending).toEqual([
      {
        attempt_id: 'att-1',
        generation: held.generation,
        account: null,
        kind: 'provider_outage',
        account_removed: true
      }
    ]);
  });

  test('preserves other targets when releasing an absent account', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    seedProviderAttempt(store, 'att-2');
    const held = holdProviderAttempt(store, 'att-1');
    holdProviderAttempt(store, 'att-2');
    store.updateProviderTarget(WS, {
      runner: 'claude',
      generation: held.generation,
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com',
      patch: { kind: 'usage_limit' }
    });
    seedProviderAttempt(store, 'att-3');
    holdProviderAttempt(store, 'att-3');

    const released = releaseTarget(
      store,
      {
        runner: 'claude',
        kind: 'usage_limit',
        model: 'opus',
        account: 'held@example.com'
      },
      { claude: [] }
    );

    expect(released.queue.provider_hold.claude.targets).toEqual([
      expect.objectContaining({ kind: 'outage', attempt_ids: ['att-3'] })
    ]);
    expect(
      released.queue.auto_resume_pending.map((entry) => entry.attempt_id)
    ).toEqual(['att-1', 'att-2']);
  });

  test('keeps the membership account when the catalog cannot be read', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    holdProviderAttempt(store, 'att-1');

    const released = releaseTarget(
      store,
      {
        runner: 'claude',
        kind: 'outage',
        model: 'opus',
        account: 'held@example.com'
      },
      { claude: null }
    );

    expect(released.queue.auto_resume_pending).toEqual([
      expect.objectContaining({
        attempt_id: 'att-1',
        account: 'held@example.com'
      })
    ]);
  });

  test('settles nothing while the bound target still stands', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    holdProviderAttempt(store, 'att-1');
    const before = store.snapshot(WS);

    const settled = store.settleProviderMembers(WS);

    expect(settled.ok).toBe(false);
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('clears only matching provider-gate admissions with the last target', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    holdProviderAttempt(store, 'att-1');
    store.recordAdmission(WS, {
      bead_id: 'UI-claude',
      reason: 'provider_gate',
      gate: {
        runner: 'claude',
        kind: 'outage',
        account: 'held@example.com',
        unresolved: false
      }
    });
    store.recordAdmission(WS, {
      bead_id: 'UI-codex',
      reason: 'provider_gate',
      gate: {
        runner: 'codex',
        kind: 'usage_limit',
        account: 'codex-key',
        unresolved: false
      }
    });
    store.recordAdmission(WS, {
      bead_id: 'UI-other',
      reason: 'receipt_unreachable'
    });
    const revision = store.snapshot(WS).revision;

    const recovered = releaseTarget(store, {
      runner: 'claude',
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com'
    });

    expect(recovered.queue.revision).toBe(revision + 1);
    expect(recovered.queue.admission['UI-claude']).toBeUndefined();
    expect(recovered.queue.admission['UI-codex']).toBeDefined();
    expect(recovered.queue.admission['UI-other']).toBeDefined();
  });

  /**
   * Seed the earlier record of a resume chain (UI-87gn §3.2): a settled
   * attempt the held one can name in `resumed_from`.
   *
   * @param {any} queue_store
   * @param {string} attempt_id
   * @param {Partial<import('./queue-store.js').Attempt>} patch
   * @param {string} [bead_id] - The held attempt's bead (its own id).
   */
  function seedPriorAttempt(queue_store, attempt_id, patch, bead_id = 'att-1') {
    queue_store.appendAttempt(WS, {
      expected_revision: queue_store.snapshot(WS).revision,
      attempt: { attempt_id, bead_id }
    });
    queue_store.updateAttempt(WS, {
      attempt_id,
      patch: { runner: 'claude', status: 'superseded', ...patch }
    });
  }

  const RELEASED_KEY = {
    runner: 'claude',
    kind: /** @type {const} */ ('outage'),
    model: 'opus',
    account: 'held@example.com'
  };

  test('disarms the second automatic resume in a row without progress', () => {
    const store = createQueueStore();
    seedPriorAttempt(store, 'att-0', { auto_resume_kind: 'provider_outage' });
    seedProviderAttempt(store, 'att-1', {
      auto_resume_kind: 'provider_outage',
      resumed_from: 'att-0'
    });
    holdProviderAttempt(store, 'att-1');

    const recovered = releaseTarget(store, RELEASED_KEY);

    expect(recovered.disarmed_attempt_ids).toEqual(['att-1']);
    expect(recovered.queue.auto_resume_pending).toEqual([]);
    expect(recovered.queue.attempts['att-1'].status).toBe('paused');
  });

  test('leaves a disarmed attempt out of the recovered list', () => {
    const store = createQueueStore();
    seedPriorAttempt(store, 'att-0', { auto_resume_kind: 'provider_outage' });
    seedProviderAttempt(store, 'att-1', {
      auto_resume_kind: 'provider_outage',
      resumed_from: 'att-0'
    });
    holdProviderAttempt(store, 'att-1');

    const recovered = releaseTarget(store, RELEASED_KEY);

    expect(recovered.recovered_attempt_ids).toEqual([]);
  });

  test('writes the permanent no-progress refusal in the settlement write', () => {
    const store = createQueueStore({ now: () => 4242 });
    seedPriorAttempt(store, 'att-0', { auto_resume_kind: 'provider_outage' });
    seedProviderAttempt(store, 'att-1', {
      auto_resume_kind: 'provider_outage',
      resumed_from: 'att-0'
    });
    holdProviderAttempt(store, 'att-1');
    const revision = store.snapshot(WS).revision;

    const recovered = releaseTarget(store, RELEASED_KEY);

    expect(recovered.queue.revision).toBe(revision + 1);
    expect(recovered.queue.attempts['att-1']).toMatchObject({
      auto_resume_refused: 'no_progress',
      auto_resume_refusal: {
        at: 4242,
        count: 1,
        kind: 'permanent',
        next_at: null
      }
    });
  });

  test('gives one automatic resume without progress its receipt', () => {
    const store = createQueueStore();
    seedPriorAttempt(store, 'att-0', {});
    seedProviderAttempt(store, 'att-1', {
      auto_resume_kind: 'provider_outage',
      resumed_from: 'att-0'
    });
    const held = holdProviderAttempt(store, 'att-1');

    const recovered = releaseTarget(store, RELEASED_KEY);

    expect([
      recovered.recovered_attempt_ids,
      recovered.disarmed_attempt_ids,
      recovered.queue.auto_resume_pending
    ]).toEqual([
      ['att-1'],
      [],
      [
        {
          attempt_id: 'att-1',
          generation: held.generation,
          account: 'held@example.com',
          kind: 'provider_outage'
        }
      ]
    ]);
  });

  // RL-ao9 재현 (UI-87gn §1 성공 기준): 자동 재개된 B가 커밋을 쌓고 다시 보류되면
  // B의 해제 때 B의 영수증이 생긴다.
  test('gives a re-held automatic resume that committed its receipt', () => {
    const store = createQueueStore();
    seedPriorAttempt(
      store,
      'att-a',
      {
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        head_oid: '1'.repeat(40)
      },
      'att-b'
    );
    seedProviderAttempt(store, 'att-b', {
      auto_resume_kind: 'provider_outage',
      resumed_from: 'att-a',
      head_oid: '5'.repeat(40)
    });
    store.holdProviderAttempt(WS, {
      attempt_id: 'att-b',
      patch: {
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        stop_head_oid: 'd'.repeat(40)
      },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'held@example.com',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    });

    const recovered = releaseTarget(store, {
      ...RELEASED_KEY,
      kind: 'usage_limit'
    });

    expect(
      recovered.queue.auto_resume_pending.map((entry) => entry.attempt_id)
    ).toEqual(['att-b']);
  });

  // 뒤집힌 단언 (UI-3v1h §5.4): 새 generation은 폐기 근거가 아니다.
  test('keeps a released target receipt when a newer hold moves the generation', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    const first = holdProviderAttempt(store, 'att-1');
    releaseTarget(store, {
      runner: 'claude',
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com'
    });
    seedProviderAttempt(store, 'att-2');
    const second = holdProviderAttempt(store, 'att-2');

    const discarded = store.discardStaleAutoResumePending(WS);

    expect(second.generation).toBeGreaterThan(first.generation);
    expect(discarded.discarded_attempt_ids).toEqual([]);
    expect(
      store.snapshot(WS).auto_resume_pending.map((entry) => entry.attempt_id)
    ).toEqual(['att-1']);
  });

  test('discards a receipt whose attempt was held again', () => {
    const store = createQueueStore();
    seedProviderAttempt(store, 'att-1');
    holdProviderAttempt(store, 'att-1');
    releaseTarget(store, {
      runner: 'claude',
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com'
    });
    holdProviderAttempt(store, 'att-1');

    const discarded = store.discardStaleAutoResumePending(WS);

    expect(discarded.discarded_attempt_ids).toEqual(['att-1']);
    expect(discarded.queue.auto_resume_pending).toEqual([]);
  });
});

// 상한 판정 표 (UI-87gn §3.2·§5): 해제되는 attempt에서 `resumed_from`을 거슬러
// 올라가며 커밋 없는 `provider_outage` 자동 재개만 센다. 2 이상이면 상한이다.
describe('no-progress auto-resume count (UI-87gn)', () => {
  const OID_A = 'a'.repeat(40);
  const OID_B = 'b'.repeat(40);

  /**
   * Build a resume chain oldest first; each record resumes the one before it.
   *
   * @param {Array<Record<string, unknown>>} records
   */
  function chain(records) {
    /** @type {Record<string, import('./queue-store.js').Attempt>} */
    const attempts = {};
    let released = makeAttempt({ attempt_id: 'none', bead_id: 'B1' });
    for (const [index, record] of records.entries()) {
      released = makeAttempt({
        ...record,
        attempt_id: `att-${index}`,
        bead_id: 'B1',
        resumed_from: index > 0 ? `att-${index - 1}` : null
      });
      attempts[released.attempt_id] = released;
    }
    return { attempts, released };
  }

  test.each([
    [
      'stops at an automatic resume that committed',
      [
        {},
        {
          auto_resume_kind: 'provider_outage',
          head_oid: OID_A,
          stop_head_oid: OID_B
        }
      ],
      0
    ],
    [
      'counts one automatic resume without progress',
      [{}, { auto_resume_kind: 'provider_outage', head_oid: OID_A }],
      1
    ],
    [
      'counts two automatic resumes in a row without progress',
      [
        {},
        { auto_resume_kind: 'provider_outage', head_oid: OID_A },
        {
          auto_resume_kind: 'provider_outage',
          head_oid: OID_A,
          stop_head_oid: OID_A
        }
      ],
      2
    ],
    [
      'starts over after a person resumed in between',
      [
        {},
        { auto_resume_kind: 'provider_outage' },
        {},
        { auto_resume_kind: 'provider_outage' }
      ],
      1
    ],
    [
      'passes a no-progress account switch without counting it',
      [
        {},
        { auto_resume_kind: 'provider_outage' },
        { auto_resume_kind: 'account_switch' },
        { auto_resume_kind: 'provider_outage' }
      ],
      2
    ],
    [
      'treats a null start head or a missing stop tip as no progress',
      [
        {},
        { auto_resume_kind: 'provider_outage', stop_head_oid: OID_B },
        { auto_resume_kind: 'provider_outage', head_oid: OID_A }
      ],
      2
    ],
    [
      'stops at a committed resume preempted before an account switch',
      [
        {},
        {
          auto_resume_kind: 'provider_outage',
          head_oid: OID_A,
          stop_head_oid: OID_B
        },
        {
          auto_resume_kind: 'account_switch',
          head_oid: OID_B,
          stop_head_oid: OID_B
        },
        { auto_resume_kind: 'provider_outage', head_oid: OID_B }
      ],
      1
    ]
  ])('%s', (_name, records, expected) => {
    const { attempts, released } = chain(records);

    const count = providerNoProgressResumeCount(attempts, released);

    expect(count).toBe(expected);
  });

  test('ends the walk at a resume cycle', () => {
    const attempts = {
      x: makeAttempt({
        attempt_id: 'x',
        bead_id: 'B1',
        auto_resume_kind: 'provider_outage',
        resumed_from: 'y'
      }),
      y: makeAttempt({
        attempt_id: 'y',
        bead_id: 'B1',
        auto_resume_kind: 'provider_outage',
        resumed_from: 'x'
      })
    };

    const count = providerNoProgressResumeCount(attempts, attempts.x);

    expect(count).toBe(2);
  });

  test('keeps the stop tip through normalization and a cold load', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'att-1', bead_id: 'B1' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { stop_head_oid: OID_B }
    });

    const loaded = createQueueStore().load(WS).attempts['att-1'];

    expect(loaded.stop_head_oid).toBe(OID_B);
  });

  test('leaves the stop tip off an attempt that never recorded one', () => {
    const attempt = makeAttempt({ attempt_id: 'a1', bead_id: 'B1' });

    expect(attempt).not.toHaveProperty('stop_head_oid');
  });
});

describe('worker/queue-store server-global provider holds (UI-3v1h)', () => {
  const OTHER = '/tmp/example-workspace/project-b';

  /**
   * Add one running claude attempt to a workspace.
   *
   * @param {any} queue_store
   * @param {string} workspace
   * @param {string} attempt_id
   * @param {Partial<import('./queue-store.js').Attempt>} [patch]
   */
  function seedAttempt(queue_store, workspace, attempt_id, patch = {}) {
    queue_store.appendAttempt(workspace, {
      expected_revision: queue_store.snapshot(workspace).revision,
      attempt: { attempt_id, bead_id: `B-${attempt_id}` }
    });
    queue_store.updateAttempt(workspace, {
      attempt_id,
      patch: { runner: 'claude', model: 'opus', status: 'running', ...patch }
    });
  }

  /**
   * Hold one attempt of a workspace on the shared usage-limit target.
   *
   * @param {ReturnType<typeof createQueueStore>} queue_store
   * @param {string} workspace
   * @param {string} attempt_id
   * @param {string|null} [account]
   */
  function holdUsage(
    queue_store,
    workspace,
    attempt_id,
    account = 'held@example.com'
  ) {
    return queue_store.holdProviderAttempt(workspace, {
      attempt_id,
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    });
  }

  /**
   * Write one per-repository queue file the way the pre-global server did.
   *
   * @param {string} workspace
   * @param {Record<string, unknown>} raw
   */
  function writeLegacyQueue(workspace, raw) {
    fs.mkdirSync(path.dirname(queueFilePath(workspace)), { recursive: true });
    fs.writeFileSync(queueFilePath(workspace), JSON.stringify(raw));
  }

  /**
   * A legacy queue whose claude hold has one account target and one
   * account-unresolved target.
   *
   * @param {string} attempt_id
   * @param {number} generation
   */
  function legacyHeldQueue(attempt_id, generation) {
    return {
      attempts: {
        [attempt_id]: {
          attempt_id,
          bead_id: `B-${attempt_id}`,
          runner: 'claude',
          status: 'paused',
          cause: 'provider_outage:usage_limit'
        },
        [`${attempt_id}-null`]: {
          attempt_id: `${attempt_id}-null`,
          bead_id: `B-${attempt_id}-null`,
          runner: 'claude',
          status: 'paused',
          cause: 'provider_outage:usage_limit'
        }
      },
      provider_hold: {
        claude: {
          since: 50,
          generation,
          targets: [
            {
              kind: 'usage_limit',
              model: 'opus',
              account: 'held@example.com',
              detail: 'usage_limit',
              attempt_ids: [attempt_id],
              auto_switch: 'none'
            },
            {
              kind: 'usage_limit',
              model: 'opus',
              account: null,
              detail: 'usage_limit',
              attempt_ids: [`${attempt_id}-null`]
            }
          ]
        }
      }
    };
  }

  test('reports entered once when two workspaces hold on the same target', () => {
    const store = createQueueStore();
    seedAttempt(store, WS, 'a1');
    seedAttempt(store, OTHER, 'b1');

    const first = holdUsage(store, WS, 'a1');
    const second = holdUsage(store, OTHER, 'b1');

    expect([first.entered, second.entered]).toEqual([true, false]);
    expect(second.target_id).toBe(first.target_id);
  });

  test('projects another workspace target into a queue with no hold history', () => {
    const store = createQueueStore();
    seedAttempt(store, OTHER, 'b1');
    holdUsage(store, OTHER, 'b1');

    const queue = store.snapshot(WS);

    expect(queue.provider_hold.claude.targets).toEqual([
      expect.objectContaining({
        account: 'held@example.com',
        origin: OTHER,
        attempt_ids: []
      })
    ]);
  });

  test('keeps an account-unresolved target in its own workspace', () => {
    const store = createQueueStore();
    seedAttempt(store, OTHER, 'b1');
    holdUsage(store, OTHER, 'b1', null);

    const own = store.snapshot(OTHER).provider_hold.claude.targets;
    const elsewhere = store.snapshot(WS).provider_hold;

    expect(own).toEqual([
      expect.objectContaining({ account: null, attempt_ids: ['b1'] })
    ]);
    expect(elsewhere).toEqual({});
  });

  test('skips the queue write when the global write fails', () => {
    const holds = createProviderHoldStore({
      fs: /** @type {any} */ ({
        ...fs,
        writeFileSync: (
          /** @type {string} */ file,
          /** @type {string} */ data
        ) => {
          if (file.includes('provider-holds')) {
            throw new Error('disk full');
          }
          fs.writeFileSync(file, data);
        }
      })
    });
    const store = createQueueStore({ providerHolds: holds });
    seedAttempt(store, WS, 'a1');
    const before = store.snapshot(WS);

    expect(() => holdUsage(store, WS, 'a1')).toThrow('disk full');
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('settles with the membership account after the global file is lost', () => {
    const store = createQueueStore();
    seedAttempt(store, WS, 'a1');
    holdUsage(store, WS, 'a1');
    fs.writeFileSync(providerHoldsFilePath(), 'corrupt');
    const restarted = createQueueStore({
      providerHolds: createProviderHoldStore({ warn: () => {} })
    });

    const settled = restarted.settleProviderMembers(WS);

    expect(restarted.snapshot(WS).attempts.a1.claude_account).toBeNull();
    expect(settled.pending).toEqual([
      expect.objectContaining({
        attempt_id: 'a1',
        account: 'held@example.com',
        kind: 'provider_outage'
      })
    ]);
  });

  test('keeps a released receipt while another workspace holds the runner anew', () => {
    const store = createQueueStore();
    seedAttempt(store, WS, 'a1');
    holdUsage(store, WS, 'a1');
    const found = store.providerHolds.findBy({
      runner: 'claude',
      kind: 'usage_limit',
      model: 'opus',
      account: 'held@example.com'
    });
    store.providerHolds.remove(String(found?.target.target_id));
    store.settleProviderMembers(WS);
    seedAttempt(store, OTHER, 'b1');
    holdUsage(store, OTHER, 'b1', 'other@example.com');

    const discarded = store.discardStaleAutoResumePending(WS);

    expect(discarded.discarded_attempt_ids).toEqual([]);
    expect(
      store.snapshot(WS).auto_resume_pending.map((entry) => entry.attempt_id)
    ).toEqual(['a1']);
  });

  test('merges the same target of two queues into one with memberships', () => {
    writeLegacyQueue(WS, legacyHeldQueue('a1', 3));
    writeLegacyQueue(OTHER, legacyHeldQueue('b1', 5));
    const store = createQueueStore();

    store.migrateProviderHolds(WS);
    store.migrateProviderHolds(OTHER);

    const targets = store.providerHolds.holds().claude.targets;
    expect(targets).toHaveLength(1);
    expect(store.snapshot(WS).provider_hold_members.a1).toEqual({
      runner: 'claude',
      target_id: targets[0].target_id,
      account: 'held@example.com',
      auto_switch: 'none',
      switch_ready_at: null,
      switch_ready_account: null
    });
    expect(store.snapshot(OTHER).provider_hold_members.b1).toMatchObject({
      target_id: targets[0].target_id,
      account: 'held@example.com'
    });
  });

  test('leaves the same result when the migration runs again', () => {
    writeLegacyQueue(WS, legacyHeldQueue('a1', 3));
    const store = createQueueStore();
    store.migrateProviderHolds(WS);
    const holds = store.providerHolds.snapshot();
    const queue = store.snapshot(WS);

    const again = store.migrateProviderHolds(WS);

    expect(again).toEqual({ ok: true, migrated: 0 });
    expect(store.providerHolds.snapshot()).toEqual(holds);
    expect(store.snapshot(WS)).toEqual(queue);
  });

  test('keeps an account-unresolved target in the migrated queue', () => {
    writeLegacyQueue(WS, legacyHeldQueue('a1', 3));
    const store = createQueueStore();

    store.migrateProviderHolds(WS);

    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(raw.provider_hold.claude.targets).toEqual([
      expect.objectContaining({ account: null, attempt_ids: ['a1-null'] })
    ]);
  });

  test('reads the migrated queues generations as the counter floor', () => {
    writeLegacyQueue(WS, {
      ...legacyHeldQueue('a1', 3),
      auto_resume_pending: [
        {
          attempt_id: 'gone',
          generation: 9,
          account: null,
          kind: 'provider_outage'
        }
      ]
    });
    const store = createQueueStore();

    const floor = store.providerGenerationFloor(WS);

    expect(floor).toBe(9);
  });

  test('binds no membership to an attempt whose switch receipt is pending', () => {
    writeLegacyQueue(WS, {
      ...legacyHeldQueue('a1', 3),
      auto_resume_pending: [
        {
          attempt_id: 'a1',
          generation: 3,
          account: 'new@example.com',
          kind: 'account_switch'
        }
      ]
    });
    const store = createQueueStore();
    store.migrateProviderHolds(WS);

    const discarded = store.discardStaleAutoResumePending(WS);

    expect(store.snapshot(WS).provider_hold_members).toEqual({});
    expect(discarded.discarded_attempt_ids).toEqual([]);
  });

  test('backfills the source account on a switch receipt the migration keeps', () => {
    writeLegacyQueue(WS, {
      ...legacyHeldQueue('a1', 3),
      auto_resume_pending: [
        {
          attempt_id: 'a1',
          generation: 3,
          account: 'new@example.com',
          kind: 'account_switch'
        }
      ]
    });
    const store = createQueueStore();

    store.migrateProviderHolds(WS);

    expect(store.snapshot(WS).auto_resume_pending).toEqual([
      {
        attempt_id: 'a1',
        generation: 3,
        account: 'new@example.com',
        kind: 'account_switch',
        switched_from: 'held@example.com'
      }
    ]);
  });
});

describe('worker/queue-store wait-mode account follow (UI-np4t)', () => {
  afterEach(() => {
    __resetLimitPolicySettingsForTest();
  });

  /**
   * Add one running claude attempt.
   *
   * @param {any} store
   * @param {string} attempt_id
   * @param {Partial<import('./queue-store.js').Attempt>} [patch]
   */
  function seedAttempt(store, attempt_id, patch = {}) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id, bead_id: `B-${attempt_id}` }
    });
    store.updateAttempt(WS, {
      attempt_id,
      patch: { runner: 'claude', model: 'opus', status: 'running', ...patch }
    });
  }

  /**
   * Hold one attempt on an account's usage limit, recording the policy
   * verdict the scheduler's usage-limit entry records.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} attempt_id
   * @param {string} account
   */
  function holdOn(store, attempt_id, account) {
    store.holdProviderAttempt(WS, {
      attempt_id,
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'claude',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      },
      auto_switch: { candidate_account: null }
    });
    const found = store.providerHolds.findBy({
      runner: 'claude',
      kind: 'usage_limit',
      model: 'opus',
      account
    });
    if (!found) {
      throw new Error('usage hold setup failed');
    }
    return { target_id: found.target.target_id, generation: found.generation };
  }

  /**
   * @param {any} store
   * @param {'wait'|'switch'} mode
   */
  function setMode(store, mode) {
    store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode }
    });
  }

  /**
   * Release one account's target and settle this workspace.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} target_id
   */
  function release(store, target_id) {
    store.providerHolds.remove(target_id);
    return store.settleProviderMembers(WS, { runners: ['claude'] });
  }

  /**
   * Make an attempt the second no-progress provider resume in a row, the
   * no-progress auto-resume cap (UI-87gn §3.2).
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} attempt_id
   */
  function seedCapped(store, attempt_id) {
    seedAttempt(store, `${attempt_id}-prior`, {
      status: 'superseded',
      auto_resume_kind: 'provider_outage'
    });
    seedAttempt(store, attempt_id, {
      auto_resume_kind: 'provider_outage',
      resumed_from: `${attempt_id}-prior`
    });
  }

  test('lists only wait-mode usage-limit members to follow', () => {
    const store = createQueueStore();
    seedAttempt(store, 'a1');
    holdOn(store, 'a1', 'hanmail@example.com');

    const switching = store.waitFollowMembers(WS);
    setMode(store, 'wait');
    const waiting = store.waitFollowMembers(WS);

    expect(switching).toEqual([]);
    expect(waiting).toEqual([
      expect.objectContaining({
        attempt_id: 'a1',
        bead_id: 'B-a1',
        runner: 'claude',
        account: 'hanmail@example.com'
      })
    ]);
  });

  test('lists no member to follow for a switching repo while the global auto switch is off', () => {
    const store = createQueueStore();
    seedAttempt(store, 'a1');
    holdOn(store, 'a1', 'hanmail@example.com');
    __setLimitPolicySettingsForTest({
      claude: { auto_switch: false, accounts: [] }
    });

    const following = store.waitFollowMembers(WS);

    expect(following).toEqual([]);
  });

  test('lists a member to follow for a waiting repo while the global auto switch is on', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    holdOn(store, 'a1', 'hanmail@example.com');
    __setLimitPolicySettingsForTest({
      claude: { auto_switch: true, accounts: ['other@example.com'] }
    });

    const waiting = store.waitFollowMembers(WS);

    expect(waiting.map((member) => member.attempt_id)).toEqual(['a1']);
  });

  test('follow moves a wait-mode member to the resolved account target', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    seedAttempt(store, 'b1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    const unist = holdOn(store, 'b1', 'unist@example.com');

    const result = store.followHeldProviderAttempts(WS, {
      runner: 'claude',
      members: [
        {
          attempt_id: 'a1',
          target_id: hanmail.target_id,
          account: 'hanmail@example.com',
          to_target_id: unist.target_id
        }
      ]
    });

    expect(result.moved).toEqual(['a1']);
    expect(result.queue.provider_hold_members.a1).toEqual({
      runner: 'claude',
      target_id: unist.target_id,
      account: 'unist@example.com',
      auto_switch: 'disabled',
      switch_ready_at: null,
      switch_ready_account: null
    });
    expect(result.queue.auto_resume_pending).toEqual([]);
    expect(store.providerHolds.has(hanmail.target_id)).toBe(true);
  });

  test('follow releases a wait-mode member with an account_switch receipt in one mutation', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    const revision = store.snapshot(WS).revision;

    const result = store.followHeldProviderAttempts(WS, {
      runner: 'claude',
      members: [
        {
          attempt_id: 'a1',
          target_id: hanmail.target_id,
          account: 'hanmail@example.com',
          to_target_id: null
        }
      ]
    });

    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.provider_hold_members).toEqual({});
    expect(result.queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'a1',
        generation: hanmail.generation,
        account: null,
        kind: 'account_switch',
        switched_from: 'hanmail@example.com',
        origin: 'wait_follow',
        held_account: 'hanmail@example.com'
      }
    ]);
    expect(store.providerHolds.has(hanmail.target_id)).toBe(true);
  });

  test('follow refuses when the policy turned to switch', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    setMode(store, 'switch');
    const before = store.snapshot(WS);

    const result = store.followHeldProviderAttempts(WS, {
      runner: 'claude',
      members: [
        {
          attempt_id: 'a1',
          target_id: hanmail.target_id,
          account: 'hanmail@example.com',
          to_target_id: null
        }
      ]
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('follow refuses a move onto a target that left the global store', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    seedAttempt(store, 'b1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    const unist = holdOn(store, 'b1', 'unist@example.com');
    store.providerHolds.remove(unist.target_id);

    const result = store.followHeldProviderAttempts(WS, {
      runner: 'claude',
      members: [
        {
          attempt_id: 'a1',
          target_id: hanmail.target_id,
          account: 'hanmail@example.com',
          to_target_id: unist.target_id
        }
      ]
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).provider_hold_members.a1.target_id).toBe(
      hanmail.target_id
    );
  });

  test('wait-mode release writes a marked null-account receipt without judging the cap', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedCapped(store, 'a1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');

    const settled = release(store, hanmail.target_id);

    expect(settled.disarmed_attempt_ids).toEqual([]);
    expect(settled.recovered_attempt_ids).toEqual(['a1']);
    expect(settled.queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'a1',
        generation: expect.any(Number),
        account: null,
        kind: 'provider_outage',
        origin: 'wait_release',
        held_account: 'hanmail@example.com'
      }
    ]);
    expect(settled.queue.attempts.a1.auto_resume_refused).toBeNull();
  });

  test('switch-mode release receipt keeps the member account and its cap check', () => {
    const store = createQueueStore();
    seedCapped(store, 'a1');
    seedAttempt(store, 'a2');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    holdOn(store, 'a2', 'hanmail@example.com');

    const settled = release(store, hanmail.target_id);

    expect(settled.disarmed_attempt_ids).toEqual(['a1']);
    expect(settled.queue.auto_resume_pending).toEqual([
      {
        attempt_id: 'a2',
        generation: expect.any(Number),
        account: 'hanmail@example.com',
        kind: 'provider_outage'
      }
    ]);
  });

  test('marked receipt keeps origin and held_account across reload', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    store.followHeldProviderAttempts(WS, {
      runner: 'claude',
      members: [
        {
          attempt_id: 'a1',
          target_id: hanmail.target_id,
          account: 'hanmail@example.com',
          to_target_id: null
        }
      ]
    });
    const written = store.snapshot(WS).auto_resume_pending;

    const reloaded = createQueueStore().snapshot(WS).auto_resume_pending;

    expect(reloaded).toEqual(written);
    expect(reloaded[0]).toMatchObject({
      origin: 'wait_follow',
      held_account: 'hanmail@example.com'
    });
  });

  test('drops a wait marker that names no held account on reload', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        auto_resume_pending: [
          {
            attempt_id: 'a1',
            generation: 2,
            account: null,
            kind: 'provider_outage',
            origin: 'wait_release'
          }
        ]
      })
    );

    const loaded = createQueueStore().snapshot(WS).auto_resume_pending;

    expect(loaded).toEqual([
      {
        attempt_id: 'a1',
        generation: 2,
        account: null,
        kind: 'provider_outage'
      }
    ]);
  });

  test('consume-time rebind deletes the receipt and creates the membership in one mutation', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    seedAttempt(store, 'b1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    const unist = holdOn(store, 'b1', 'unist@example.com');
    const settled = release(store, hanmail.target_id);
    const receipt = settled.queue.auto_resume_pending[0];
    const revision = store.snapshot(WS).revision;

    const result = store.rebindWaitReceipt(WS, {
      attempt_id: 'a1',
      generation: receipt.generation,
      target_id: unist.target_id
    });

    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.auto_resume_pending).toEqual([]);
    expect(result.queue.provider_hold_members.a1).toMatchObject({
      target_id: unist.target_id,
      account: 'unist@example.com',
      auto_switch: 'disabled'
    });
  });

  test('consume-time rebind writes nothing when the receipt generation moved', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedAttempt(store, 'a1');
    seedAttempt(store, 'b1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    const unist = holdOn(store, 'b1', 'unist@example.com');
    const settled = release(store, hanmail.target_id);
    const receipt = settled.queue.auto_resume_pending[0];
    const before = store.snapshot(WS);

    const result = store.rebindWaitReceipt(WS, {
      attempt_id: 'a1',
      generation: receipt.generation + 1,
      target_id: unist.target_id
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('consume-time cap disarms a capped wait receipt in one write', () => {
    const store = createQueueStore();
    setMode(store, 'wait');
    seedCapped(store, 'a1');
    const hanmail = holdOn(store, 'a1', 'hanmail@example.com');
    const settled = release(store, hanmail.target_id);
    const receipt = settled.queue.auto_resume_pending[0];

    const result = store.disarmCappedWaitReceipt(WS, {
      attempt_id: 'a1',
      generation: receipt.generation
    });

    expect(result.queue.auto_resume_pending).toEqual([]);
    expect(result.queue.attempts.a1).toMatchObject({
      auto_resume_refused: 'no_progress',
      auto_resume_refusal: { kind: 'permanent', next_at: null }
    });
  });
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

describe('worker/state-paths', () => {
  test('honors XDG_STATE_HOME and derives a stable, unique dir slug', () => {
    const dir = workspaceStateDir(WS);
    expect(dir.startsWith(path.join(tmp_state, 'bdui'))).toBe(true);
    expect(queueFilePath(WS)).toBe(path.join(dir, 'queue.json'));

    // Stable: same input → same slug.
    expect(workspaceSlug(WS)).toBe(workspaceSlug(WS));
    // Unique: same basename, different parent → different slug.
    expect(workspaceSlug('/a/project-a')).not.toBe(
      workspaceSlug('/b/project-a')
    );
    // Filesystem-safe slug.
    expect(workspaceSlug(WS)).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  test('gives deploy logs their own directory beside the verify logs (UI-l53x §1)', () => {
    const dir = workspaceStateDir(WS);

    expect(deployLogDir(WS)).toBe(path.join(dir, 'deploy-logs'));
    expect(deployLogDir(WS)).not.toBe(verifyLogDir(WS));
  });
});

describe('worker/queue-store', () => {
  test('normalizes legacy moot-repair fields through load save and reload', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 0,
        attempts: {
          legacy: { attempt_id: 'legacy', bead_id: 'UI-legacy' }
        }
      })
    );
    const first_store = createQueueStore();

    const legacy = first_store.snapshot(WS).attempts.legacy;
    first_store.setSlots(WS, {
      expected_revision: first_store.snapshot(WS).revision,
      slots: 3
    });
    const reloaded = createQueueStore().snapshot(WS).attempts.legacy;

    expect(legacy).toMatchObject({
      halted_auto_advance: false
    });
    expect(reloaded).toMatchObject({
      halted_auto_advance: false
    });
  });

  test('normalizes malformed and explicit moot-repair fields', () => {
    const malformed = makeAttempt({
      attempt_id: 'malformed',
      bead_id: 'UI-malformed',
      halted_auto_advance: /** @type {any} */ ('true')
    });
    const repair = makeAttempt({
      attempt_id: 'repair',
      bead_id: 'UI-repair',
      halted_auto_advance: true
    });

    expect(malformed).toMatchObject({
      halted_auto_advance: false
    });
    expect(repair).toMatchObject({
      halted_auto_advance: true
    });
  });

  test('settles moot failures and restores auto advance in one durable write', () => {
    const store = createQueueStore({ now: () => 100 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'repair',
        bead_id: 'UI-repair',
        status: 'failed'
      }
    });
    store.setAutoAdvance(WS, true);
    store.haltAutoAdvanceForAttempt(WS, { attempt_id: 'repair' });

    const result = store.settleMootRepairFailures(WS, {
      attempt_ids: ['repair']
    });
    const durable_before_reload = JSON.parse(
      fs.readFileSync(queueFilePath(WS), 'utf8')
    );
    const cold = createQueueStore().snapshot(WS);
    const durable_after_reload = JSON.parse(
      fs.readFileSync(queueFilePath(WS), 'utf8')
    );

    expect(result.ok).toBe(true);
    expect(result.queue.attempts.repair.dismissed_at).toBe(100);
    expect(result.queue.auto_advance).toBe(true);
    expect(durable_before_reload.attempts.repair.dismissed_at).toBe(100);
    expect(durable_before_reload.auto_advance).toBe(true);
    expect(cold.attempts.repair.dismissed_at).toBe(100);
    expect(cold.auto_advance).toBe(false);
    expect(durable_after_reload.auto_advance).toBe(true);
  });

  test('halts auto advance and marks only the responsible attempt in one write', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    store.setAutoAdvance(WS, true);

    const transitioned = store.haltAutoAdvanceForAttempt(WS, {
      attempt_id: 'att-1'
    });
    const unchanged = store.haltAutoAdvanceForAttempt(WS, {
      attempt_id: 'att-1'
    });

    expect(transitioned.queue.auto_advance).toBe(false);
    expect(transitioned.queue.attempts['att-1'].halted_auto_advance).toBe(true);
    expect(unchanged.queue.revision).toBe(transitioned.queue.revision);
  });

  test('does not mark an attempt when auto advance was already halted', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });

    const result = store.haltAutoAdvanceForAttempt(WS, {
      attempt_id: 'att-1'
    });

    expect(result.queue.auto_advance).toBe(false);
    expect(result.queue.attempts['att-1'].halted_auto_advance).toBe(false);
  });

  test('halts auto advance when the responsible attempt is missing', () => {
    const store = createQueueStore();
    store.setAutoAdvance(WS, true);

    const result = store.haltAutoAdvanceForAttempt(WS, {
      attempt_id: 'missing'
    });

    expect(result.queue.auto_advance).toBe(false);
    expect(result.queue.attempts).toEqual({});
  });

  test('normalizes the durable worker serial snapshot', () => {
    const serial = makeAttempt({
      attempt_id: 'serial-attempt',
      bead_id: 'UI-serial',
      worker_serial: true
    });
    const legacy = makeAttempt({
      attempt_id: 'legacy-attempt',
      bead_id: 'UI-legacy'
    });
    const malformed = makeAttempt({
      attempt_id: 'malformed-attempt',
      bead_id: 'UI-malformed',
      worker_serial: /** @type {any} */ ('true')
    });

    expect(serial.worker_serial).toBe(true);
    expect(legacy.worker_serial).toBe(false);
    expect(malformed.worker_serial).toBe(false);
  });

  /**
   * @param {string} [root_bead_id]
   */
  function storeWithCompletionIntent(root_bead_id = 'UI-root') {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: `att-${root_bead_id}`,
        bead_id: root_bead_id,
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id: root_bead_id,
      attempt_id: `att-${root_bead_id}`,
      patch: { status: 'done', finished_at: 1 }
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id,
      source_attempt_id: `att-${root_bead_id}`,
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: root_bead_id,
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    return store;
  }

  test('place persists and round-trips through a fresh store instance', () => {
    const a = createQueueStore();
    const r = a.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    });
    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(1);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['UI-1']);

    // On-disk file exists and is valid JSON (never partial).
    const file = queueFilePath(WS);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    JSON.parse(fs.readFileSync(file, 'utf8'));

    // A brand-new store instance cold-loads the same placement from disk.
    const b = createQueueStore();
    const snap = b.snapshot(WS);
    expect(snap.revision).toBe(1);
    expect(snap.queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('revision mismatch is rejected as a conflict with no write', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const before = fs.readFileSync(queueFilePath(WS), 'utf8');

    // Stale client uses expected_revision 0, but current is 1.
    const r = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-2'
    });
    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(true);
    // Returned snapshot is the current (unchanged) state so the client re-syncs.
    expect(r.queue.revision).toBe(1);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['UI-1']);
    // No write occurred.
    expect(fs.readFileSync(queueFilePath(WS), 'utf8')).toBe(before);
  });

  test('auto_advance is forced false on reload even when the file says true', () => {
    const store = createQueueStore();
    store.toggleAutoAdvance(WS, { expected_revision: 0, on: true });
    // Within the same session it stays on.
    expect(store.snapshot(WS).auto_advance).toBe(true);
    // Disk really recorded true.
    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(persisted.auto_advance).toBe(true);

    // A restart (fresh store instance / cold load) must reset it.
    const restarted = createQueueStore();
    expect(restarted.load(WS).auto_advance).toBe(false);
    expect(restarted.snapshot(WS).auto_advance).toBe(false);
  });

  test('preserves restart intent when another setting is saved between restarts', () => {
    const store = createQueueStore();
    store.toggleAutoAdvance(WS, { expected_revision: 0, on: true });
    const restarted = createQueueStore();
    restarted.toggleAutoMerge(WS, { expected_revision: 1, on: true });

    const restarted_again = createQueueStore();
    const queue = restarted_again.snapshot(WS);

    expect(queue.auto_advance).toBe(false);
    expect(queue.auto_merge).toBe(true);
    expect(queue.auto_advance_restart_pending).toBe(true);
    expect(
      restarted_again.restoreAutoAdvanceAfterRestart(WS).queue.auto_advance
    ).toBe(true);
  });

  test('retains the old ON intent across three boots without intervening writes', () => {
    const store = createQueueStore();
    store.toggleAutoAdvance(WS, { expected_revision: 0, on: true });
    createQueueStore().load(WS);
    createQueueStore().load(WS);

    const restarted = createQueueStore();
    const queue = restarted.snapshot(WS);

    expect(queue.auto_advance).toBe(false);
    expect(queue.auto_advance_pause_reason).toBe('restart');
    expect(queue.auto_advance_restart_pending).toBe(true);
    expect(Object.keys(queue)).not.toContain('auto_advance_restart_pending');
    expect(
      restarted.restoreAutoAdvanceAfterRestart(WS).queue.auto_advance
    ).toBe(true);
  });

  test.each([
    ['old OFF', '{"auto_advance":false}'],
    [
      'malformed intent',
      '{"auto_advance":false,"auto_advance_restart_pending":"true"}'
    ],
    ['broken JSON', '{']
  ])('keeps %s OFF without a restart reason', (_label, contents) => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), contents);
    const store = createQueueStore();

    const result = store.restoreAutoAdvanceAfterRestart(WS);

    expect(result.ok).toBe(false);
    expect(result.queue.auto_advance).toBe(false);
    expect(result.queue).not.toHaveProperty('auto_advance_pause_reason');
    expect(result.queue).not.toHaveProperty('auto_advance_restart_pending');
  });

  test('keeps an unreadable queue OFF without guessing restart intent', () => {
    const unreadable = path.join(tmp_state, 'unreadable');
    fs.mkdirSync(unreadable);
    const store = createQueueStore({ filePathFor: () => unreadable });

    const result = store.restoreAutoAdvanceAfterRestart(WS);

    expect(result.ok).toBe(false);
    expect(result.queue.auto_advance).toBe(false);
    expect(result.queue).not.toHaveProperty('auto_advance_pause_reason');
  });

  test('clears the restart reason when a manual ON succeeds after a stale toggle', () => {
    const store = createQueueStore();
    store.toggleAutoAdvance(WS, { expected_revision: 0, on: true });
    const restarted = createQueueStore();
    restarted.load(WS);

    restarted.toggleAutoAdvance(WS, {
      expected_revision: 99,
      on: true
    });
    const before_success = restarted.snapshot(WS);
    const result = restarted.toggleAutoAdvance(WS, {
      expected_revision: restarted.snapshot(WS).revision,
      on: true
    });

    expect(before_success.auto_advance_pause_reason).toBe('restart');
    expect(result.queue.auto_advance).toBe(true);
    expect(result.queue).not.toHaveProperty('auto_advance_restart_pending');
    expect(result.queue).not.toHaveProperty('auto_advance_pause_reason');
  });

  test('cancels restart intent durably when manual OFF arrives before restore', () => {
    const store = createQueueStore();
    store.toggleAutoAdvance(WS, { expected_revision: 0, on: true });
    const other = WS + '-other';
    store.setAutoAdvance(other, true);
    const restarted = createQueueStore();

    const cancelled = restarted.toggleAutoAdvance(WS, {
      expected_revision: 1,
      on: false
    });
    const late = restarted.restoreAutoAdvanceAfterRestart(WS);

    expect(cancelled.queue.revision).toBe(2);
    expect(cancelled.queue).not.toHaveProperty('auto_advance_pause_reason');
    expect(late.ok).toBe(false);
    expect(createQueueStore().restoreAutoAdvanceAfterRestart(WS).ok).toBe(
      false
    );
    expect(restarted.snapshot(other).auto_advance_pause_reason).toBe('restart');
  });

  test('keeps the previous queue generation after a failed cancellation and allows retry', () => {
    createQueueStore().setAutoAdvance(WS, true);
    createQueueStore().toggleAutoMerge(WS, { expected_revision: 1, on: true });
    const file = queueFilePath(WS);
    const initial = fs.readFileSync(file, 'utf8');
    const restarted = createQueueStore();
    const revision = restarted.snapshot(WS).revision;
    fs.mkdirSync(`${file}.tmp`);

    expect(() =>
      restarted.toggleAutoAdvance(WS, {
        expected_revision: revision,
        on: false
      })
    ).toThrow();

    expect(fs.readFileSync(file, 'utf8')).toBe(initial);
    expect(restarted.snapshot(WS).revision).toBe(revision);
    expect(restarted.snapshot(WS).auto_advance_pause_reason).toBe('restart');
    fs.rmdirSync(`${file}.tmp`);

    const retried = restarted.toggleAutoAdvance(WS, {
      expected_revision: revision,
      on: false
    });

    expect(retried.ok).toBe(true);
    expect(createQueueStore().snapshot(WS)).not.toHaveProperty(
      'auto_advance_restart_pending'
    );
  });

  test('withholds restart restoration while a failure remains unhandled', () => {
    createQueueStore().setAutoAdvance(WS, true);
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 1,
      attempt: {
        attempt_id: 'blocked',
        bead_id: 'UI-blocked',
        status: 'failed',
        halted_auto_advance: true
      }
    });

    const result = store.restoreAutoAdvanceAfterRestart(WS);

    expect(result.ok).toBe(false);
    expect(result.queue.auto_advance_restart_pending).toBe(true);
    expect(result.queue).not.toHaveProperty('auto_advance_pause_reason');
  });

  test('clears restart intent when moot failure settlement resumes the queue', () => {
    createQueueStore().setAutoAdvance(WS, true);
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 1,
      attempt: {
        attempt_id: 'blocked',
        bead_id: 'UI-blocked',
        status: 'failed',
        halted_auto_advance: true
      }
    });

    const result = store.settleMootRepairFailures(WS, {
      attempt_ids: ['blocked']
    });

    expect(result.queue.auto_advance).toBe(true);
    expect(result.queue).not.toHaveProperty('auto_advance_restart_pending');
    expect(
      JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'))
    ).not.toHaveProperty('auto_advance_restart_pending');
  });

  test('turns auto advance on in one revision without touching auto merge', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        auto_advance: false,
        auto_merge: true,
        merge_queue: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
      })
    );
    const store = createQueueStore();

    const result = store.toggleAutoAdvance(WS, {
      expected_revision: 3,
      on: true
    });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(4);
    expect(result.queue.auto_advance).toBe(true);
    expect(result.queue.auto_merge).toBe(true);
    expect(result.queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      'UI-1',
      'UI-2'
    ]);
  });

  test('leaves auto merge off when turning auto advance on', () => {
    const store = createQueueStore();

    const result = store.toggleAutoAdvance(WS, {
      expected_revision: 0,
      on: true
    });

    expect(result.queue.auto_advance).toBe(true);
    expect(result.queue.auto_merge).toBe(false);
  });

  test('keeps auto merge and every merge entry when turning auto advance off', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 7,
        auto_advance: true,
        auto_merge: true,
        merge_queue: [
          { bead_id: 'UI-active' },
          { bead_id: 'UI-waiting' },
          {
            bead_id: 'UI-resolution',
            resolution: {
              attempt_id: 'res-1',
              subject_bead_id: 'UI-subject',
              deadline_at: 100,
              state: 'waiting',
              yielded_at: null,
              settled_at: null
            }
          }
        ]
      })
    );
    const store = createQueueStore();
    const before = store.snapshot(WS).merge_queue;

    const result = store.toggleAutoAdvance(WS, {
      expected_revision: 7,
      on: false
    });

    expect(result.queue.revision).toBe(8);
    expect(result.queue.auto_advance).toBe(false);
    expect(result.queue.auto_merge).toBe(true);
    expect(result.queue.merge_queue).toEqual(before);
  });

  test('rejects a stale auto advance revision without changing state', () => {
    const store = createQueueStore();
    store.toggleAutoAdvance(WS, { expected_revision: 0, on: true });
    const before = store.snapshot(WS);

    const result = store.toggleAutoAdvance(WS, {
      expected_revision: 0,
      on: false
    });

    expect(result.conflict).toBe(true);
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('preserves unknown legacy queue and row fields through a mutation', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        legacy_extension: { keep: true },
        queue: [
          {
            bead_id: 'UI-legacy',
            added_at: 1,
            legacy_row_extension: 'keep'
          }
        ]
      })
    );
    const store = createQueueStore();

    store.place(WS, { expected_revision: 0, bead_id: 'UI-new' });

    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(persisted.legacy_extension).toEqual({ keep: true });
    expect(persisted.queue[0].legacy_row_extension).toBe('keep');
  });

  test('drops retired lane authority while preserving an enrolled merge', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        disarmed_on_load: ['cl_legacy'],
        queue: [
          { bead_id: 'UI-wait', added_at: 1, armed_by_lane: 'cl_legacy' }
        ],
        serial_lane_count: 1,
        serial_lanes: [
          {
            id: 's1',
            entries: [
              { bead_id: 'UI-serial', added_at: 2, armed_by_lane: 'cl_legacy' }
            ]
          }
        ],
        pr_wait: [
          { bead_id: 'UI-pr', added_at: 3, armed_by_lane: 'cl_legacy' }
        ],
        attempts: {
          old: {
            attempt_id: 'old',
            bead_id: 'UI-old',
            status: 'done',
            armed_by_lane: 'cl_legacy'
          }
        },
        merge_queue: [
          {
            bead_id: 'UI-merge',
            authority: {
              id: 'legacy-authority',
              source: 'manual',
              granted_at: 1,
              requested_head_sha: 'a'.repeat(40),
              target_base: 'main',
              via: 'lane'
            }
          }
        ]
      })
    );
    const store = createQueueStore();

    store.place(WS, { expected_revision: 0, bead_id: 'UI-new' });

    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(persisted).not.toHaveProperty('disarmed_on_load');
    expect(persisted.queue[0]).not.toHaveProperty('armed_by_lane');
    expect(persisted.serial_lanes[0].entries[0]).not.toHaveProperty(
      'armed_by_lane'
    );
    expect(persisted.pr_wait[0]).not.toHaveProperty('armed_by_lane');
    expect(persisted.attempts.old).not.toHaveProperty('armed_by_lane');
    expect(persisted.merge_queue[0].authority).toEqual({
      id: 'legacy-authority',
      source: 'manual',
      granted_at: 1,
      requested_head_sha: 'a'.repeat(40),
      target_base: 'main',
      via: 'lane'
    });
  });

  test('loads a legacy queue with no completion intents', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify({ revision: 4 }));

    const q = createQueueStore().snapshot(WS);

    expect(q.completion_intents).toEqual({});
  });

  test('round-trips a valid completion intent', () => {
    const head_sha = 'a'.repeat(40);
    const base_sha = 'b'.repeat(40);
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'gating',
            subject: {
              role: 'root',
              bead_id: 'UI-root',
              pr_url: 'https://github.com/o/r/pull/1',
              head_sha,
              base_sha,
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null
          }
        }
      })
    );

    const q = createQueueStore().snapshot(WS);

    expect(q.completion_intents['UI-root']).toEqual({
      reverify_uses: [],
      reverify_results: [],
      target_base: 'main',
      phase: 'gating',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha,
        base_sha,
        merged_sha: null
      },
      active_op: null,
      auto_resolution: null,
      paused_resolution: null,
      hold: null,
      terminal_reason: null
    });
  });

  test('recovers one legacy root attempt as a completion anchor on cold load', () => {
    const base_sha = 'b'.repeat(40);
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          'legacy-root': {
            bead_id: 'UI-root',
            target_base: 'main',
            base_oid: base_sha,
            status: 'done'
          }
        },
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'gating',
            subject: {
              role: 'root',
              bead_id: 'UI-root',
              pr_url: 'https://github.com/o/r/pull/1',
              head_sha: 'a'.repeat(40),
              base_sha,
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null
          }
        }
      })
    );

    const loaded = createQueueStore().snapshot(WS);

    expect(loaded.attempts['legacy-root']).toMatchObject({
      completion_root_id: 'UI-root',
      completion_op_id: null,
      worker_serial: false
    });
  });

  test('keeps ambiguous legacy root attempts unanchored on cold load', () => {
    const base_sha = 'b'.repeat(40);
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          'legacy-root-a': {
            bead_id: 'UI-root',
            target_base: 'main',
            base_oid: base_sha,
            status: 'done'
          },
          'legacy-root-b': {
            bead_id: 'UI-root',
            target_base: 'main',
            base_oid: base_sha,
            status: 'done'
          }
        },
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'gating',
            subject: {
              role: 'root',
              bead_id: 'UI-root',
              pr_url: 'https://github.com/o/r/pull/1',
              head_sha: 'a'.repeat(40),
              base_sha,
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null
          }
        }
      })
    );

    const loaded = createQueueStore().snapshot(WS);

    expect(loaded.attempts['legacy-root-a'].completion_root_id).toBe(null);
    expect(loaded.attempts['legacy-root-b'].completion_root_id).toBe(null);
  });

  test('loads a malformed completion intent as needs_human', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'unknown',
            subject: { role: 'root', bead_id: 'UI-root' },
            active_op: { kind: 'merge_subject' },
            terminal_reason: null
          }
        }
      })
    );

    const intent =
      createQueueStore().snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('needs_human');
    expect(intent.active_op).toBe(null);
    expect(intent.terminal_reason).toMatchObject({
      reason: 'intent_state_invalid',
      stage: 'state'
    });
  });

  test('loads a non-root completion subject as needs_human', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'gating',
            subject: {
              role: 'repair',
              bead_id: 'UI-repair',
              pr_url: 'https://github.com/o/r/pull/2',
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null
          }
        }
      })
    );

    const intent =
      createQueueStore().snapshot(WS).completion_intents['UI-root'];

    expect(intent).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'intent_state_invalid' }
    });
  });

  test('creates a root intent and merge queue entry in one revision', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-root',
        bead_id: 'UI-root',
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-root',
      attempt_id: 'att-root',
      patch: { status: 'done', finished_at: 1 }
    });
    const revision = store.snapshot(WS).revision;

    const result = store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-root',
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

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.merge_queue).toEqual([
      {
        bead_id: 'UI-root',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      active_op: null
    });
  });

  test('anchors a completion intent to the exact source attempt atomically', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'completion-source',
        bead_id: 'UI-root',
        repo: '/repo',
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        status: 'done'
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-root',
      attempt_id: 'completion-source',
      patch: { status: 'done', finished_at: 1 }
    });
    const revision = store.snapshot(WS).revision;

    const result = store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'completion-source',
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

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.attempts['completion-source']).toMatchObject({
      completion_root_id: 'UI-root',
      completion_op_id: null
    });
    expect(result.queue.completion_intents['UI-root']).not.toHaveProperty(
      'source_attempt_id'
    );
  });

  test('rejects a completion intent whose source attempt belongs to another root', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'root-source',
        bead_id: 'UI-root',
        repo: '/repo',
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        status: 'done'
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-root',
      attempt_id: 'root-source',
      patch: { status: 'done', finished_at: 1 }
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'foreign-source',
        bead_id: 'UI-other',
        repo: '/repo',
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        status: 'done'
      }
    });
    const revision = store.snapshot(WS).revision;

    const result = store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'foreign-source',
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

    expect(result.ok).toBe(false);
    expect(result.queue.revision).toBe(revision);
    expect(result.queue.completion_intents).toEqual({});
    expect(result.queue.attempts['root-source'].completion_root_id).toBe(null);
  });

  test('pauses an idle completion intent and releases its queue position', () => {
    const store = storeWithCompletionIntent();
    const revision = store.snapshot(WS).revision;

    const result = store.pauseCompletionIntent(WS, {
      root_bead_id: 'UI-root'
    });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.completion_intents['UI-root'].phase).toBe('paused');
    expect(result.queue.merge_queue).toEqual([]);
  });

  /** @type {import('./queue-store.js').CompletionHold} */
  const verify_hold = {
    class: 'pre_merge_hold',
    cause: 'verify_failure',
    reason: 'script_failed',
    summary: 'build failed',
    operation_id: 'verify-one',
    log_path: '/logs/verify-one.log',
    head_sha: 'a'.repeat(40),
    base_sha: 'b'.repeat(40),
    at: 10,
    comment_at: 10
  };

  test('removes a held intent from the runnable queue', () => {
    const store = storeWithCompletionIntent();

    const result = store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'holding',
      hold: verify_hold,
      auto_resolution: null
    });
    expect(result.queue.merge_queue).toEqual([]);
  });

  test.each(['merging', 'cleaning', 'paused', 'needs_human', 'completed'])(
    'refuses a hold from phase %s',
    (phase) => {
      const store = storeWithCompletionIntent();
      const raw = store.snapshot(WS, { copy: true });
      raw.completion_intents['UI-root'].phase = /** @type {any} */ (phase);
      if (phase === 'needs_human') {
        raw.completion_intents['UI-root'].terminal_reason = {
          reason: 'verify_red',
          stage: 'verify',
          evidence: null,
          failure_key: null,
          log_path: null,
          op_id: null,
          comment_at: null,
          at: 1
        };
      }
      fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
      const restarted = createQueueStore();

      const result = restarted.holdCompletionIntent(WS, {
        root_bead_id: 'UI-root',
        hold: verify_hold
      });

      expect(result.ok).toBe(false);
      expect(result.queue.completion_intents['UI-root'].phase).toBe(phase);
    }
  );

  test('refuses to hold an intent with an active operation', () => {
    const store = storeWithCompletionIntent();
    store.prepareCompletionOp(WS, {
      root_bead_id: 'UI-root',
      phase: 'gating',
      op: {
        op_id: 'merge-one',
        kind: 'merge_subject',
        failure_key: {
          stage: 'merge',
          reason: 'ready',
          subject_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          result_digest: 'c'.repeat(64)
        },
        attempt_id: null,
        status: 'prepared'
      }
    });

    const result = store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });

    expect(result.ok).toBe(false);
    expect(result.queue.completion_intents['UI-root'].active_op).not.toBeNull();
  });

  test('preserves the comment claim while updating a same-head hold', () => {
    const store = storeWithCompletionIntent();
    store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });

    const result = store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: {
        ...verify_hold,
        reason: 'timeout',
        operation_id: 'verify-two',
        at: 20,
        comment_at: 20
      }
    });

    expect(result.queue.completion_intents['UI-root'].hold).toMatchObject({
      reason: 'timeout',
      operation_id: 'verify-two',
      at: 20,
      comment_at: 10
    });
  });

  test('replaces the comment claim for a new held head', () => {
    const store = storeWithCompletionIntent();
    store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });

    const result = store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: { ...verify_hold, head_sha: 'c'.repeat(40), at: 20, comment_at: 20 }
    });

    expect(result.queue.completion_intents['UI-root'].hold).toMatchObject({
      head_sha: 'c'.repeat(40),
      comment_at: 20
    });
  });

  test('preserves the hold through snapshot normalization', () => {
    const store = storeWithCompletionIntent();
    store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });

    const restored = createQueueStore().snapshot(WS);

    expect(restored.completion_intents['UI-root']).toMatchObject({
      phase: 'holding',
      hold: verify_hold
    });
  });

  test('preserves the hold when repinning only the base', () => {
    const store = storeWithCompletionIntent();
    store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });
    const subject = store.snapshot(WS).completion_intents['UI-root'].subject;

    const result = store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'gating',
      subject: { ...subject, base_sha: 'c'.repeat(40) }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      subject: { head_sha: verify_hold.head_sha, base_sha: 'c'.repeat(40) },
      hold: verify_hold
    });
  });

  test('clears the hold when repinning a new head', () => {
    const store = storeWithCompletionIntent();
    store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });
    const subject = store.snapshot(WS).completion_intents['UI-root'].subject;

    const result = store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'gating',
      subject: { ...subject, head_sha: 'c'.repeat(40) }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      subject: { head_sha: 'c'.repeat(40) },
      hold: null
    });
  });

  test.each([undefined, null, 'invalid', []])(
    'normalizes a non-object hold %j to null',
    (hold) => {
      const store = storeWithCompletionIntent();
      const raw = store.snapshot(WS, { copy: true });
      raw.completion_intents['UI-root'].hold = /** @type {any} */ (hold);
      fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

      const restored = createQueueStore().snapshot(WS);

      expect(restored.completion_intents['UI-root']).toMatchObject({
        phase: 'gating',
        hold: null
      });
    }
  );

  test.each([
    ['a', 0],
    ['c', 1]
  ])('enrolls held head %s with %i runnable entries', (head, count) => {
    const store = storeWithCompletionIntent();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold: verify_hold
    });
    const before = store.snapshot(WS);

    const result = store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-root',
          external: false,
          head_sha: String(head).repeat(40),
          completion: {
            source_attempt_id: 'att-UI-root',
            target_base: 'main',
            subject: {
              ...before.completion_intents['UI-root'].subject,
              head_sha: String(head).repeat(40)
            }
          }
        }
      ]
    });

    expect(result.queue.merge_queue).toHaveLength(Number(count));
    expect(result.queue.auto_merge_skips).toEqual(before.auto_merge_skips);
    expect(result.queue.completion_intents['UI-root'].phase).toBe('holding');
  });

  test.each([
    [null, 'gating'],
    ['c'.repeat(40), 'cleaning']
  ])('resumes a paused intent into %s-aware phase', (merged_sha, phase) => {
    const store = storeWithCompletionIntent();
    if (merged_sha) {
      store.setCompletionSubject(WS, {
        root_bead_id: 'UI-root',
        phase: 'cleaning',
        subject: {
          ...store.snapshot(WS).completion_intents['UI-root'].subject,
          merged_sha
        }
      });
    }
    store.pauseCompletionIntent(WS, { root_bead_id: 'UI-root' });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const revision = store.snapshot(WS).revision;

    const result = store.resumeCompletionIntent(WS, {
      root_bead_id: 'UI-root'
    });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.completion_intents['UI-root'].phase).toBe(phase);
    expect(result.queue.merge_queue).toEqual([
      {
        bead_id: 'UI-root',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });

  test('re-enables a paused intent at a fresh queue position', () => {
    const store = storeWithCompletionIntent();
    store.pauseCompletionIntent(WS, { root_bead_id: 'UI-root' });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'att-later', bead_id: 'UI-later' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-later',
      attempt_id: 'att-later',
      patch: { status: 'done', finished_at: 2 }
    });
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-later' }]
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });

    const result = store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-root',
          head_sha: 'c'.repeat(40),
          completion: {
            source_attempt_id: 'att-UI-root',
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: 'UI-root',
              pr_url: 'https://github.com/o/r/pull/1',
              head_sha: 'c'.repeat(40),
              base_sha: 'd'.repeat(40),
              merged_sha: null
            }
          }
        }
      ]
    });

    expect(result.ok).toBe(true);
    expect(result.queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      'UI-later',
      'UI-root'
    ]);
    expect(result.queue.merge_queue[1]).toMatchObject({
      resolution_rounds: 0,
      rebase_rounds: 0
    });
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      subject: {
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40)
      }
    });
  });

  test('terminalizes an intent with bounded evidence in one revision', () => {
    const store = storeWithCompletionIntent();
    const revision = store.snapshot(WS).revision;

    const result = store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'ownership_undecidable',
        stage: 'base_probe',
        failure_key: null,
        evidence: 'base probe timed out',
        log_path: '/tmp/probe.log',
        at: 12
      }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'ownership_undecidable',
        stage: 'base_probe',
        evidence: 'base probe timed out',
        log_path: '/tmp/probe.log',
        at: 12
      }
    });
    expect(result.queue.merge_queue).toEqual([]);
  });

  test('adopts a historical timeout with its merge owner and wait atomically', () => {
    const store = storeWithCompletionIntent();
    const failure_key = {
      stage: 'merge_subject',
      reason: 'merge_ready',
      subject_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      result_digest: 'c'.repeat(64)
    };
    const op = {
      op_id: 'merge-op',
      kind: /** @type {const} */ ('merge_subject'),
      failure_key,
      attempt_id: null,
      status: /** @type {const} */ ('prepared')
    };
    store.prepareCompletionOp(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      op
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'legacy-resolution',
        bead_id: 'UI-root',
        status: 'running',
        conflict_resolution: true,
        started_at: 50
      }
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'resolution_timeout',
        stage: 'conflict_resolution',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 100
      }
    });
    const revision = store.snapshot(WS).revision;

    const result = store.adoptLegacyResolutionTimeout(WS, {
      root_bead_id: 'UI-root',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'd'.repeat(40),
        base_sha: 'e'.repeat(40),
        merged_sha: null
      },
      op: {
        ...op,
        op_id: 'latest-merge-op',
        failure_key: {
          ...failure_key,
          subject_sha: 'd'.repeat(40),
          base_sha: 'e'.repeat(40)
        }
      },
      resolution_attempt_id: 'legacy-resolution',
      resolution_rounds: 1,
      wait_ms: 100
    });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'merging',
      active_op: { op_id: 'merge-op', kind: 'merge_subject' },
      terminal_reason: null,
      subject: { head_sha: 'd'.repeat(40), base_sha: 'e'.repeat(40) }
    });
    expect(result.queue.merge_queue).toEqual([
      {
        bead_id: 'UI-root',
        resolution_rounds: 1,
        rebase_rounds: 0,
        resolution: {
          attempt_id: 'legacy-resolution',
          subject_bead_id: 'UI-root',
          deadline_at: 150,
          state: 'waiting',
          yielded_at: null,
          settled_at: null,
          dispatch_head_sha: '',
          base_ref: '',
          head_ref: ''
        }
      }
    ]);

    const repeated = store.adoptLegacyResolutionTimeout(WS, {
      root_bead_id: 'UI-root',
      subject: result.queue.completion_intents['UI-root'].subject,
      op,
      resolution_attempt_id: null,
      resolution_rounds: 0,
      wait_ms: 100
    });
    expect(repeated.ok).toBe(false);
    expect(repeated.queue.revision).toBe(revision + 1);
  });

  test('marks the root intent completed in the same move to done', () => {
    const store = storeWithCompletionIntent();
    const revision = store.snapshot(WS).revision;

    const result = store.moveToDone(WS, { bead_id: 'UI-root' });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.done.map((entry) => entry.bead_id)).toContain(
      'UI-root'
    );
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'completed',
      active_op: null,
      terminal_reason: null
    });
  });

  test('prunes a completed intent with its expired done row', () => {
    const store = storeWithCompletionIntent();
    store.moveToDone(WS, { bead_id: 'UI-root' });

    const result = store.pruneDoneBefore(WS, {
      before: Number.MAX_SAFE_INTEGER
    });

    expect(result.ok).toBe(true);
    expect(result.queue.done).toEqual([]);
    expect(result.queue.completion_intents['UI-root']).toBeUndefined();
  });

  test('re-placing a queued bead moves it without duplicating it', () => {
    const store = createQueueStore();
    let rev = 0;
    for (const id of ['A', 'B']) {
      rev = store.place(WS, {
        expected_revision: rev,
        bead_id: id
      }).queue.revision;
    }

    const r = store.place(WS, {
      expected_revision: rev,
      bead_id: 'A',
      index: 2
    });

    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['B', 'A']);
  });

  test('place drops a bead out of pr_wait and done (single-lane dedupe)', () => {
    const store = createQueueStore();
    store.moveToDone(WS, { bead_id: 'UI-1' });
    const rev = store.snapshot(WS).revision;

    const r = store.place(WS, { expected_revision: rev, bead_id: 'UI-1' });

    expect(r.queue.done).toEqual([]);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('reorder moves a bead within the queue', () => {
    const store = createQueueStore();
    let rev = 0;
    for (const id of ['A', 'B', 'C']) {
      rev = store.place(WS, {
        expected_revision: rev,
        bead_id: id
      }).queue.revision;
    }
    const r = store.reorder(WS, {
      expected_revision: rev,
      bead_id: 'C',
      to_index: 0
    });
    expect(r.ok).toBe(true);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['C', 'A', 'B']);
  });

  test('remove drops a bead and appendAttempt persists the container', () => {
    const store = createQueueStore();
    let rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    }).queue.revision;

    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    expect(appended.ok).toBe(true);
    expect(appended.queue.attempts['att-1']).toMatchObject({
      attempt_id: 'att-1',
      bead_id: 'UI-1',
      base_oid: null,
      exit: null,
      verify_result: null
    });
    rev = appended.queue.revision;

    // Attempt survives a cold reload.
    expect(createQueueStore().load(WS).attempts['att-1'].bead_id).toBe('UI-1');

    const removed = store.remove(WS, {
      expected_revision: rev,
      bead_id: 'UI-1'
    });
    expect(removed.queue.queue).toEqual([]);
  });

  test('a failed write leaves memory and disk at the prior revision (atomic)', () => {
    // First a good write via the real fs.
    const good = createQueueStore();
    good.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const before = fs.readFileSync(queueFilePath(WS), 'utf8');

    // A store whose writeFileSync always throws simulates a mid-write failure.
    const failing = createQueueStore({
      fs: /** @type {any} */ ({
        readFileSync: fs.readFileSync,
        mkdirSync: fs.mkdirSync,
        renameSync: fs.renameSync,
        writeFileSync: () => {
          throw new Error('disk full');
        }
      })
    });
    expect(() =>
      failing.place(WS, {
        expected_revision: 1,
        bead_id: 'UI-2'
      })
    ).toThrow(/disk full/);

    // Disk untouched (still revision 1, only UI-1).
    expect(fs.readFileSync(queueFilePath(WS), 'utf8')).toBe(before);
    // In-memory cache uncommitted: still revision 1.
    expect(failing.snapshot(WS).revision).toBe(1);
    expect(failing.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });
});

describe('worker/queue-store retired policy axis (worker-phase2 §2/§9)', () => {
  test('a fresh queue carries no policy fields', () => {
    const store = createQueueStore();

    const q = store.snapshot(WS);

    expect('merge_policy' in q).toBe(false);
    expect('drift_policy' in q).toBe(false);
  });

  test('exposes no setPolicy mutator', () => {
    const store = createQueueStore();

    expect(/** @type {any} */ (store).setPolicy).toBeUndefined();
  });

  test('a legacy queue.json with policy keys loads clean with the keys dropped', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.merge_policy = 'auto_merge';
    raw.drift_policy = 'halt';
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const restarted = createQueueStore();
    const q = restarted.load(WS);

    expect('merge_policy' in q).toBe(false);
    expect('drift_policy' in q).toBe(false);
    // The rest of the legacy queue survives intact.
    expect(q.queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('a legacy attempt keeps its retired merge-axis fields (history is immutable)', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-old', bead_id: 'UI-1' }
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    Object.assign(raw.attempts['att-old'], {
      merge_policy: 'auto_merge',
      drift_policy: 'halt',
      demoted_reason: 'verify_cmd_unset',
      merge_sha: 'a'.repeat(40),
      done_kind: 'auto_merge',
      release_rejected: 'base_not_advanced',
      verify_cmd_result: { ok: false, reason: 'x', exit: 1 }
    });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const restarted = createQueueStore();
    const att = restarted.load(WS).attempts['att-old'];

    expect(att.merge_policy).toBe('auto_merge');
    expect(att.drift_policy).toBe('halt');
    expect(att.demoted_reason).toBe('verify_cmd_unset');
    expect(att.merge_sha).toBe('a'.repeat(40));
    expect(att.done_kind).toBe('auto_merge');
    expect(att.release_rejected).toBe('base_not_advanced');
    expect(att.verify_cmd_result).toEqual({ ok: false, reason: 'x', exit: 1 });
  });

  test('preserves a base_drift artifact_pushed array through load save and reload', () => {
    const drift = {
      pinned: 'a'.repeat(40),
      observed: 'b'.repeat(40),
      landed: false,
      pushed: [],
      artifact_pushed: ['c'.repeat(40)]
    };
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-artifact', bead_id: 'UI-7ufi' }
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.attempts['att-artifact'].base_drift = drift;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    const first_store = createQueueStore();

    first_store.setSlots(WS, {
      expected_revision: first_store.snapshot(WS).revision,
      slots: 3
    });
    const reloaded = createQueueStore().snapshot(WS).attempts['att-artifact'];

    expect(reloaded.base_drift).toEqual(drift);
  });
});

describe('worker/queue-store orchestration defaults (spec §C.5)', () => {
  const applied_exec_preset = {
    id: 'p1',
    name: 'Profile',
    revision: 3,
    applied_at: 100
  };

  test('persists preset identity with orchestration values in one revision', () => {
    const store = createQueueStore();

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset
    });

    expect(result.queue.revision).toBe(1);
    expect(createQueueStore().snapshot(WS)).toMatchObject({
      applied_exec_preset,
      orchestration_model: 'sonnet'
    });
  });

  test('preserves preset identity when the optional mutation field is omitted', () => {
    const store = createQueueStore();
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset
    });

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: 1,
      values: { orchestration_effort: 'high' }
    });

    expect(result.queue.applied_exec_preset).toEqual(applied_exec_preset);
  });

  test('stores the quick_fix record beside the general one', () => {
    const store = createQueueStore();
    const applied_quick_fix_preset = { ...applied_exec_preset, id: 'q1' };

    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset,
      applied_quick_fix_preset
    });

    expect(createQueueStore().snapshot(WS)).toMatchObject({
      applied_exec_preset,
      applied_quick_fix_preset
    });
  });

  test('preserves the quick_fix record when only the general one is written', () => {
    const store = createQueueStore();
    const applied_quick_fix_preset = { ...applied_exec_preset, id: 'q1' };
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_quick_fix_preset
    });

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: 1,
      values: { orchestration_effort: 'high' },
      applied_exec_preset
    });

    expect(result.queue.applied_quick_fix_preset).toEqual(
      applied_quick_fix_preset
    );
  });

  test('clears only the named profile record', () => {
    const store = createQueueStore();
    const applied_quick_fix_preset = { ...applied_exec_preset, id: 'q1' };
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset,
      applied_quick_fix_preset
    });

    const result = store.clearAppliedExecPreset(WS, {
      expected_revision: 1,
      applies_to: 'quick_fix'
    });

    expect(result.queue).toMatchObject({
      applied_exec_preset,
      applied_quick_fix_preset: null
    });
  });

  test('clears both profile records under one revision', () => {
    const store = createQueueStore();
    const applied_quick_fix_preset = { ...applied_exec_preset, id: 'q1' };
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset,
      applied_quick_fix_preset
    });

    const result = store.clearAppliedExecPreset(WS, {
      expected_revision: 1,
      applies_to: ['general', 'quick_fix']
    });

    expect(result.queue).toMatchObject({
      revision: 2,
      applied_exec_preset: null,
      applied_quick_fix_preset: null
    });
  });

  test('reads a malformed quick_fix record as null', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ applied_quick_fix_preset: { id: 'q1' } })
    );

    const queue = createQueueStore().snapshot(WS);

    expect(queue.applied_quick_fix_preset).toBeNull();
  });

  test('clears preset identity durably', () => {
    const store = createQueueStore();
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset
    });

    const result = store.clearAppliedExecPreset(WS, { expected_revision: 1 });

    expect(result).toMatchObject({
      ok: true,
      queue: { revision: 2, applied_exec_preset: null }
    });
    expect(createQueueStore().snapshot(WS).applied_exec_preset).toBeNull();
  });

  test('consumes a durable revision when preset identity is already null', () => {
    const store = createQueueStore();

    const result = store.clearAppliedExecPreset(WS, { expected_revision: 0 });

    expect(result).toMatchObject({
      ok: true,
      queue: { revision: 1, applied_exec_preset: null }
    });
    expect(createQueueStore().snapshot(WS)).toMatchObject({
      revision: 1,
      applied_exec_preset: null
    });
  });

  test('checks CAS even when preset identity is already null', () => {
    const store = createQueueStore();

    const result = store.clearAppliedExecPreset(WS, { expected_revision: 2 });

    expect(result).toMatchObject({
      ok: false,
      conflict: true,
      queue: { revision: 0 }
    });
  });

  test.each([
    undefined,
    null,
    {},
    { ...applied_exec_preset, revision: '3' },
    { ...applied_exec_preset, applied_at: '100' }
  ])('reads absent or malformed queue identity as null: %j', (value) => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ applied_exec_preset: value })
    );

    const queue = createQueueStore().snapshot(WS);

    expect(queue.applied_exec_preset).toBeNull();
  });

  test.each([
    undefined,
    null,
    {},
    { id: 'p1', name: 'Profile', revision: 3, deviated_keys: [2] }
  ])(
    'reads absent or malformed attempt identity as null: %j',
    (exec_preset) => {
      fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
      fs.writeFileSync(
        queueFilePath(WS),
        JSON.stringify({
          attempts: {
            old: {
              attempt_id: 'old',
              bead_id: 'UI-old',
              status: 'failed',
              exec_preset
            }
          }
        })
      );

      const attempt = createQueueStore().snapshot(WS).attempts.old;

      expect(attempt.exec_preset).toBeNull();
    }
  );
  test('keeps a stored Codex pinned model the catalog no longer lists', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        orchestration_model: 'sol-6',
        quick_fix_orchestration_model: 'luna-6'
      })
    );

    const q = createQueueStore().snapshot(WS);

    expect(q.orchestration_model).toBe('sol-6');
    expect(q.quick_fix_orchestration_model).toBe('luna-6');
  });

  test('accepts a write restating the stored unlisted Codex pinned model', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ orchestration_model: 'sol-6' })
    );
    const store = createQueueStore();

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sol-6', orchestration_effort: 'high' }
    });

    expect(result.ok).toBe(true);
    expect(createQueueStore().snapshot(WS)).toMatchObject({
      orchestration_model: 'sol-6',
      orchestration_effort: 'high'
    });
  });

  test('rejects a write naming a new unlisted Codex pinned model', () => {
    const store = createQueueStore();

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sol-6' }
    });

    expect(result.ok).toBe(false);
  });

  test('drops a stored unknown model outside the Codex pinned grammar', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        orchestration_model: 'gone-model',
        quick_fix_orchestration_model: 'opus-4.5'
      })
    );

    const q = createQueueStore().snapshot(WS);

    expect(q.orchestration_model).toBe(null);
    expect(q.quick_fix_orchestration_model).toBe(null);
  });

  test('starts a fresh queue with no orchestration default and no legacy preset fields', () => {
    const store = createQueueStore();

    const q = store.snapshot(WS);

    expect(q.orchestration_model).toBe(null);
    expect(q.orchestration_effort).toBe(null);
    expect(q.orchestration_speed).toBe(null);
    expect(q.quick_fix_orchestration_model).toBe(null);
    expect(q.quick_fix_orchestration_effort).toBe(null);
    expect(q.quick_fix_orchestration_speed).toBe(null);
    expect(Object.hasOwn(q, 'default_exec_preset_id')).toBe(false);
    expect(Object.hasOwn(q, 'exec_defaults')).toBe(false);
  });

  test('exposes no legacy preset-reference or per-key exec-default mutation', () => {
    const store = /** @type {any} */ (createQueueStore());

    expect(store.setDefaultExecPresetId).toBeUndefined();
    expect(store.setExecDefault).toBeUndefined();
    expect(store.clearLegacyExecDefaults).toBeUndefined();
  });

  test('setOrchestrationDefaults stores all six values directly under the CAS', () => {
    const store = createQueueStore();

    const r = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: {
        orchestration_model: 'sol',
        orchestration_effort: 'high',
        orchestration_speed: 'fast',
        quick_fix_orchestration_model: 'sol',
        quick_fix_orchestration_effort: 'xhigh',
        quick_fix_orchestration_speed: 'default'
      }
    });

    expect(r.ok).toBe(true);
    expect(r.queue.orchestration_model).toBe('sol');
    expect(r.queue.orchestration_effort).toBe('high');
    expect(r.queue.orchestration_speed).toBe('fast');
    expect(r.queue.quick_fix_orchestration_model).toBe('sol');
    expect(r.queue.quick_fix_orchestration_effort).toBe('xhigh');
    expect(r.queue.quick_fix_orchestration_speed).toBe('default');
  });

  test.each(['orchestration', 'quick_fix_orchestration'])(
    'rejects fast against a stored %s Claude model without changing the revision',
    (prefix) => {
      const store = createQueueStore();
      const before = store.setOrchestrationDefaults(WS, {
        expected_revision: 0,
        values: { [`${prefix}_model`]: 'opus' }
      }).queue;

      const result = store.setOrchestrationDefaults(WS, {
        expected_revision: before.revision,
        values: { [`${prefix}_speed`]: 'fast' }
      });

      expect(result.ok).toBe(false);
      expect(store.snapshot(WS)).toEqual(before);
    }
  );

  test('rejects a quick fix fast speed inherited by a Claude orchestration model', () => {
    const store = createQueueStore();

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: {
        orchestration_model: 'opus',
        quick_fix_orchestration_speed: 'fast'
      }
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(0);
  });

  test.each(['orchestration', 'quick_fix_orchestration'])(
    'rejects %s fast when the model resolves to the final fallback',
    (prefix) => {
      const store = createQueueStore();
      const before = store.snapshot(WS);

      const result = store.setOrchestrationDefaults(WS, {
        expected_revision: before.revision,
        values: { [`${prefix}_speed`]: 'fast' }
      });

      expect(result.ok).toBe(false);
      expect(store.snapshot(WS)).toEqual(before);
    }
  );

  test.each([
    ['orchestration', null],
    ['orchestration', ''],
    ['quick_fix_orchestration', null],
    ['quick_fix_orchestration', '']
  ])(
    'rejects clearing %s model with %s while fast remains enabled',
    (prefix, cleared_value) => {
      const store = createQueueStore();
      const before = store.setOrchestrationDefaults(WS, {
        expected_revision: 0,
        values: { [`${prefix}_model`]: 'sol', [`${prefix}_speed`]: 'fast' }
      }).queue;

      const result = store.setOrchestrationDefaults(WS, {
        expected_revision: before.revision,
        values: { [`${prefix}_model`]: cleared_value }
      });

      expect(result.ok).toBe(false);
      expect(store.snapshot(WS)).toEqual(before);
    }
  );

  test('accepts a quick fix Claude model under an inherited general fast speed', () => {
    const store = createQueueStore();
    const before = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sol', orchestration_speed: 'fast' }
    }).queue;

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: before.revision,
      values: { quick_fix_orchestration_model: 'opus' }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.quick_fix_orchestration_model).toBe('opus');
  });

  test('allows clearing the quick fix model when fast inherits a compatible general model', () => {
    const store = createQueueStore();
    const before = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: {
        orchestration_model: 'sol',
        quick_fix_orchestration_model: 'sol',
        quick_fix_orchestration_speed: 'fast'
      }
    }).queue;

    const result = store.setOrchestrationDefaults(WS, {
      expected_revision: before.revision,
      values: { quick_fix_orchestration_model: null }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.quick_fix_orchestration_model).toBeNull();
    expect(result.queue.quick_fix_orchestration_speed).toBe('fast');
  });

  test('setOrchestrationDefaults clears a key given null', () => {
    const store = createQueueStore();
    const rev = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' }
    }).queue.revision;

    const r = store.setOrchestrationDefaults(WS, {
      expected_revision: rev,
      values: { orchestration_model: null }
    });

    expect(r.queue.orchestration_model).toBe(null);
  });

  test('setOrchestrationDefaults clears all six keys together', () => {
    const store = createQueueStore();
    const values = {
      orchestration_model: 'sol',
      orchestration_effort: 'high',
      orchestration_speed: 'fast',
      quick_fix_orchestration_model: 'sol',
      quick_fix_orchestration_effort: 'xhigh',
      quick_fix_orchestration_speed: 'default'
    };
    const rev = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values
    }).queue.revision;

    const r = store.setOrchestrationDefaults(WS, {
      expected_revision: rev,
      values: Object.fromEntries(Object.keys(values).map((key) => [key, null]))
    });

    expect(r.ok).toBe(true);
    for (const key of Object.keys(values)) {
      expect(/** @type {any} */ (r.queue)[key]).toBe(null);
    }
  });

  test('setOrchestrationDefaults rejects a stale revision without writing', () => {
    const store = createQueueStore();
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' }
    });

    const stale = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'opus' }
    });

    expect(stale.ok).toBe(false);
    expect(stale.conflict).toBe(true);
    expect(store.snapshot(WS).orchestration_model).toBe('sonnet');
  });

  test('setOrchestrationDefaults rejects a non-orchestration key', () => {
    const store = createQueueStore();

    const r = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: /** @type {any} */ ({ spec_review_model: 'codex' })
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).orchestration_model).toBe(null);
  });

  test('setOrchestrationDefaults rejects a value outside the catalog enum', () => {
    const store = createQueueStore();

    const r = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'no-such-model' }
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).orchestration_model).toBe(null);
  });

  test('setOrchestrationDefaults rejects an invalid quick_fix value without a partial write', () => {
    const store = createQueueStore();

    const r = store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: {
        orchestration_model: 'sonnet',
        quick_fix_orchestration_model: 'no-such-model'
      }
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).orchestration_model).toBe(null);
    expect(store.snapshot(WS).quick_fix_orchestration_model).toBe(null);
  });

  test('orchestration defaults survive a reload', () => {
    const store = createQueueStore();
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet', orchestration_effort: 'high' }
    });

    const restarted = createQueueStore();

    expect(restarted.load(WS).orchestration_model).toBe('sonnet');
    expect(restarted.load(WS).orchestration_effort).toBe('high');
  });

  test('drops a persisted orchestration value the current catalog rejects', () => {
    const store = createQueueStore();
    store.setOrchestrationDefaults(WS, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' }
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.orchestration_model = 'gpt-5.6';
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    expect(createQueueStore().load(WS).orchestration_model).toBe(null);
  });

  test('loads absent quick_fix orchestration keys from an old file as null', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ revision: 3, orchestration_model: 'sonnet' })
    );

    const queue = createQueueStore().load(WS);

    expect(queue.quick_fix_orchestration_model).toBe(null);
    expect(queue.quick_fix_orchestration_effort).toBe(null);
    expect(queue.quick_fix_orchestration_speed).toBe(null);
  });
});

describe('worker/queue-store session-defaults migration state (spec §F)', () => {
  test('preserves legacy preset fields so a partial migration can re-converge', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.default_exec_preset_id = 'preset-1';
    raw.exec_defaults = { orchestration_model: 'sonnet' };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const reloaded = createQueueStore();
    const q = reloaded.snapshot(WS);

    expect(/** @type {any} */ (q).default_exec_preset_id).toBe('preset-1');
    expect(/** @type {any} */ (q).exec_defaults).toEqual({
      orchestration_model: 'sonnet'
    });
  });

  test('starts with no migration marker and records one under the CAS', () => {
    const store = createQueueStore();
    expect(store.snapshot(WS).session_defaults_migration).toBe(null);

    const r = store.markSessionDefaultsMigrated(WS, { expected_revision: 0 });

    expect(r.ok).toBe(true);
    expect(r.queue.session_defaults_migration).toMatchObject({ version: 1 });
  });

  test('clearLegacyExecFields removes both legacy fields after the marker', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.default_exec_preset_id = 'preset-1';
    raw.exec_defaults = { orchestration_model: 'sonnet' };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    const reloaded = createQueueStore();
    const rev = reloaded.snapshot(WS).revision;

    const r = reloaded.clearLegacyExecFields(WS, { expected_revision: rev });

    expect(r.ok).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(Object.hasOwn(persisted, 'default_exec_preset_id')).toBe(false);
    expect(Object.hasOwn(persisted, 'exec_defaults')).toBe(false);
  });
});

describe('worker/queue-store attempt discard (§2.2)', () => {
  test('discardAttempt writes the state AND clears the lane in ONE revision (§2.2)', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    store.recordAdmission(WS, { bead_id: 'UI-1', reason: 'git_error' });
    const before = store.snapshot(WS).revision;

    const r = store.discardAttempt(WS, {
      attempt_id: 'att-1',
      bead_id: 'UI-1',
      patch: { status: 'stopped', cause: null, finished_at: 5 }
    });

    expect(r.ok).toBe(true);
    // Exactly ONE revision bump: a split write would leave a window where the
    // attempt is stopped but the bead is still queued (re-dispatchable).
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.attempts['att-1'].status).toBe('stopped');
    expect(r.queue.queue).toEqual([]);
    expect(r.queue.admission['UI-1']).toBeUndefined();

    // The single write is what landed on disk, too.
    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(persisted.revision).toBe(before + 1);
    expect(persisted.attempts['att-1'].status).toBe('stopped');
    expect(persisted.queue).toEqual([]);
  });

  test('discardAttempt rejects an unknown attempt without touching the lane', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const before = store.snapshot(WS).revision;

    const r = store.discardAttempt(WS, {
      attempt_id: 'nope',
      bead_id: 'UI-1',
      patch: { status: 'stopped' }
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('moveToPrWait writes the attempt patch AND the lane move in ONE revision', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    const before = store.snapshot(WS).revision;

    const r = store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      patch: { status: 'done', finished_at: 7, done_kind: 'pr_stop' }
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.attempts['att-1'].status).toBe('done');
    expect(r.queue.queue).toEqual([]);
    expect(r.queue.pr_wait.map((e) => e.bead_id)).toEqual(['UI-1']);

    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(persisted.revision).toBe(before + 1);
    expect(persisted.attempts['att-1'].status).toBe('done');
    expect(persisted.pr_wait.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-1'
    ]);
  });

  test('moveToPrWait rejects an unknown attempt without moving the bead', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const before = store.snapshot(WS).revision;

    const r = store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'nope',
      patch: { status: 'done' }
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).pr_wait).toEqual([]);
    expect(store.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('a legacy queue.json without pr_wait loads with an empty lane', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    delete raw.pr_wait;
    raw.done = [{ bead_id: 'UI-OLD', added_at: 1 }];
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.pr_wait).toEqual([]);
    // A past pr_stop completion is NOT retroactively re-filed as PR-waiting.
    expect(loaded.done.map((e) => e.bead_id)).toEqual(['UI-OLD']);
    expect(loaded.queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('a legacy stopped attempt migrates to `stopped` and keeps its lane (§3)', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.attempts = {
      'att-old': {
        attempt_id: 'att-old',
        bead_id: 'UI-1',
        status: 'failed',
        cause: 'stopped'
      },
      'att-real': {
        attempt_id: 'att-real',
        bead_id: 'UI-1',
        status: 'failed',
        cause: 'verify_failed:bd_not_resolved'
      }
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);
    // A user ■ is no longer a failure...
    expect(loaded.attempts['att-old'].status).toBe('stopped');
    expect(loaded.attempts['att-old'].cause).toBe(null);
    // ...but a genuine failure is untouched.
    expect(loaded.attempts['att-real'].status).toBe('failed');
    expect(loaded.attempts['att-real'].cause).toBe(
      'verify_failed:bd_not_resolved'
    );
    // Lane placement is never rewritten retroactively.
    expect(loaded.queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('normalizes durable process identity and pause control across reload', () => {
    const store = createQueueStore({ now: () => 100 });
    const appended = store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    expect(appended.queue.attempts['att-1']).toMatchObject({
      process_identity: null,
      control: null
    });

    store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: {
        status: 'running',
        process_identity: { pid: 4242, pgid: 4242, started_at: 1_000 }
      }
    });
    const requested = store.requestAttemptControl(WS, {
      attempt_id: 'att-1',
      kind: 'pause'
    });

    expect(requested.ok).toBe(true);
    expect(requested.queue.attempts['att-1'].control).toEqual({
      kind: 'pause',
      phase: 'requested',
      requested_at: 100,
      last_error: null
    });
    expect(createQueueStore().load(WS).attempts['att-1']).toMatchObject({
      process_identity: { pid: 4242, pgid: 4242, started_at: 1_000 },
      control: {
        kind: 'pause',
        phase: 'requested',
        requested_at: 100,
        last_error: null
      }
    });
  });

  test('advances pause control monotonically and rejects stale phases', () => {
    const store = createQueueStore({ now: () => 100 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1', status: 'running' }
    });
    store.requestAttemptControl(WS, {
      attempt_id: 'att-1',
      kind: 'pause'
    });

    const signaled = store.advanceAttemptControl(WS, {
      attempt_id: 'att-1',
      expected_phase: 'requested',
      next_phase: 'signaled'
    });
    const stale = store.advanceAttemptControl(WS, {
      attempt_id: 'att-1',
      expected_phase: 'requested',
      next_phase: 'terminated'
    });
    const terminated = store.advanceAttemptControl(WS, {
      attempt_id: 'att-1',
      expected_phase: 'signaled',
      next_phase: 'terminated'
    });

    expect(signaled.ok).toBe(true);
    expect(stale).toMatchObject({ ok: false, reason: 'phase_mismatch' });
    expect(terminated.ok).toBe(true);
    expect(terminated.queue.attempts['att-1'].control?.phase).toBe(
      'terminated'
    );
  });

  test('keeps a settled failure when the pause completes (UI-qce9 §4)', () => {
    const store = createQueueStore({ now: () => 100 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1', status: 'running' }
    });
    store.requestAttemptControl(WS, { attempt_id: 'att-1', kind: 'pause' });
    store.advanceAttemptControl(WS, {
      attempt_id: 'att-1',
      expected_phase: 'requested',
      next_phase: 'signaled'
    });
    store.advanceAttemptControl(WS, {
      attempt_id: 'att-1',
      expected_phase: 'signaled',
      next_phase: 'terminated'
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { status: 'failed', cause: 'base_landing_detected' }
    });

    const completed = store.completeAttemptControl(WS, {
      attempt_id: 'att-1',
      finished_at: 200,
      patch: {}
    });

    expect(completed.ok).toBe(true);
    expect(completed.queue.attempts['att-1']).toMatchObject({
      status: 'failed',
      cause: 'base_landing_detected',
      control: { phase: 'done' }
    });
  });

  test('records a terminal control failure without changing attempt status', () => {
    const store = createQueueStore({ now: () => 100 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1', status: 'running' }
    });
    store.requestAttemptControl(WS, {
      attempt_id: 'att-1',
      kind: 'pause'
    });

    const failed = store.advanceAttemptControl(WS, {
      attempt_id: 'att-1',
      expected_phase: 'requested',
      next_phase: 'failed',
      last_error: 'identity_unknown'
    });

    expect(failed.ok).toBe(true);
    expect(failed.queue.attempts['att-1']).toMatchObject({
      status: 'running',
      control: {
        kind: 'pause',
        phase: 'failed',
        requested_at: 100,
        last_error: 'identity_unknown'
      }
    });
  });

  test('normalizes legacy queues with an empty discard operation map', () => {
    const store = createQueueStore();

    expect(store.snapshot(WS).discard_operations).toEqual({});
  });

  test('creates one active discard operation and fences its merge queue entry', () => {
    const store = createQueueStore({ now: () => 100 });
    const revision = store.enqueueMerge(WS, {
      expected_revision: 0,
      entries: [{ bead_id: 'UI-1', external: true }]
    }).queue.revision;
    /** @type {any} */
    const operation = {
      operation_id: 'discard-1',
      bead_id: 'UI-1',
      attempt_id: null,
      mode: 'undecided',
      phase: 'requested',
      process_identity: null,
      source_snapshot: { repo: '/repo', branch: 'UI-1' }
    };

    const created = store.createDiscardOperation(WS, {
      expected_revision: revision,
      operation
    });
    const reused = store.createDiscardOperation(WS, {
      expected_revision: created.queue.revision,
      operation: { ...operation, operation_id: 'discard-2' }
    });

    expect(created.ok).toBe(true);
    expect(created.queue.merge_queue).toEqual([]);
    expect(created.queue.discard_operations['discard-1']).toMatchObject({
      requested_at: 100,
      backup: null,
      last_error: null
    });
    expect(reused).toMatchObject({ ok: true, reused: true });
    expect(Object.keys(reused.queue.discard_operations)).toEqual(['discard-1']);
  });

  test('advances discard phases with CAS while source snapshot stays immutable', () => {
    const store = createQueueStore({ now: () => 100 });
    const created = store.createDiscardOperation(WS, {
      expected_revision: 0,
      operation: {
        operation_id: 'discard-1',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        process_identity: null,
        source_snapshot: { repo: '/repo', branch: 'UI-1' }
      }
    });

    const advanced = store.advanceDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      next_phase: 'backup_verified',
      patch: {
        mode: 'unmerged',
        source_snapshot: { repo: '/other' },
        backup: {
          path: '/state/archive',
          manifest_sha256: 'a'.repeat(64),
          verified_at: 200
        }
      }
    });
    const stale = store.advanceDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      next_phase: 'runner_terminated'
    });

    expect(created.ok).toBe(true);
    expect(advanced.ok).toBe(true);
    expect(advanced.queue.discard_operations['discard-1']).toMatchObject({
      phase: 'backup_verified',
      mode: 'unmerged',
      source_snapshot: { repo: '/repo', branch: 'UI-1' },
      backup: { path: '/state/archive' }
    });
    expect(stale).toMatchObject({ ok: false, reason: 'phase_mismatch' });
  });

  test('keeps a failed discard active and finalizes all lane cleanup atomically', () => {
    const store = createQueueStore({ now: () => 100 });
    let revision = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    }).queue.revision;
    const created = store.createDiscardOperation(WS, {
      expected_revision: revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: 'UI-1',
        attempt_id: null,
        process_identity: null,
        source_snapshot: { repo: '/repo' }
      }
    });
    const advanced = store.advanceDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      next_phase: 'backup_verified',
      patch: { mode: 'unmerged' }
    });
    const failed = store.failDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'backup_verified',
      reason: 'archive_corrupt'
    });
    const active_before = store.activeDiscardBeadIds(WS);

    const completed = store.completeDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'backup_verified'
    });

    expect(created.ok).toBe(true);
    expect(advanced.ok).toBe(true);
    expect(failed.queue.discard_operations['discard-1']).toMatchObject({
      phase: 'backup_verified',
      last_error: 'archive_corrupt'
    });
    expect(active_before).toEqual(new Set(['UI-1']));
    expect(store.activeDiscardBeadIds(WS)).toEqual(new Set());
    expect(completed.queue.queue).toEqual([]);
    expect(completed.queue.discard_operations['discard-1']).toMatchObject({
      phase: 'done',
      last_error: null
    });
    expect(
      createQueueStore().load(WS).discard_operations['discard-1'].phase
    ).toBe('done');
  });

  test('stamps the source attempt while completing discard in one persist', () => {
    let writes = 0;
    const store = createQueueStore({
      now: () => 1234,
      fs: /** @type {any} */ ({
        readFileSync: fs.readFileSync,
        mkdirSync: fs.mkdirSync,
        renameSync: fs.renameSync,
        /**
         * @param {string} file
         * @param {string} data
         */
        writeFileSync(file, data) {
          writes += 1;
          fs.writeFileSync(file, data);
        }
      })
    });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        status: 'discarded'
      }
    });
    store.createDiscardOperation(WS, {
      expected_revision: store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });
    writes = 0;

    const completed = store.completeDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested'
    });

    expect(completed.queue.attempts['att-1']).toMatchObject({
      status: 'discarded',
      dismissed_at: 1234
    });
    expect(completed.queue.discard_operations['discard-1'].phase).toBe('done');
    expect(writes).toBe(1);
  });

  test('preserves an existing discard-handled stamp', () => {
    const store = createQueueStore({ now: () => 1234 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        status: 'discarded',
        dismissed_at: 777
      }
    });
    store.createDiscardOperation(WS, {
      expected_revision: store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });

    const completed = store.completeDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested'
    });

    expect(completed.queue.attempts['att-1'].dismissed_at).toBe(777);
  });

  test('exec provenance survives appendAttempt/updateAttempt and a reload', () => {
    const store = createQueueStore();
    let rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    }).queue.revision;

    // Default (unset) is null.
    const bare = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-0', bead_id: 'UI-1' }
    });
    expect(bare.ok).toBe(true);
    expect(bare.queue.attempts['att-0'].exec_stamped_keys).toBe(null);
    expect(bare.queue.attempts['att-0'].exec_default_preset_id).toBe(null);
    expect(bare.queue.attempts['att-0'].exec_default_preset_revision).toBe(
      null
    );
    expect(bare.queue.attempts['att-0'].exec_values).toBe(null);
    rev = bare.queue.revision;

    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        exec_default_preset_id: 'preset-1',
        exec_default_preset_revision: 7,
        exec_stamped_keys: ['worker_runner', 'review_model'],
        exec_values: {
          orchestration_model: 'opus',
          orchestration_speed: 'fast',
          spec_review_model: 'codex'
        },
        exec_restore_values: { orchestration_model: 'sonnet' },
        continuation_mode: 'fresh',
        continuation_action: {
          mismatch: {
            continuation_required: true,
            decision_token: { source_attempt_id: 'att-0' }
          },
          continuation: null
        },
        speed: 'fast'
      }
    });
    expect(appended.ok).toBe(true);
    expect(appended.queue.attempts['att-1'].exec_stamped_keys).toEqual([
      'worker_runner',
      'review_model'
    ]);
    expect(appended.queue.attempts['att-1']).toMatchObject({
      exec_default_preset_id: 'preset-1',
      exec_default_preset_revision: 7,
      speed: 'fast',
      continuation_mode: 'fresh',
      exec_restore_values: { orchestration_model: 'sonnet' },
      continuation_action: {
        mismatch: { continuation_required: true }
      },
      exec_values: {
        orchestration_model: 'opus',
        orchestration_speed: 'fast',
        spec_review_model: 'codex'
      }
    });

    // updateAttempt patch (makeAttempt shape) must carry the field, not drop it.
    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { exec_stamped_keys: ['impl_model'] }
    });
    expect(updated.ok).toBe(true);
    expect(updated.queue.attempts['att-1'].exec_stamped_keys).toEqual([
      'impl_model'
    ]);

    // Survives a cold reload (durable across restart for orphan revert).
    const restarted = createQueueStore();
    expect(restarted.load(WS).attempts['att-1'].exec_stamped_keys).toEqual([
      'impl_model'
    ]);
    expect(restarted.load(WS).attempts['att-1']).toMatchObject({
      exec_default_preset_id: 'preset-1',
      exec_default_preset_revision: 7,
      speed: 'fast',
      continuation_mode: 'fresh',
      exec_restore_values: { orchestration_model: 'sonnet' },
      continuation_action: {
        mismatch: { continuation_required: true }
      },
      exec_values: {
        orchestration_model: 'opus',
        orchestration_speed: 'fast',
        spec_review_model: 'codex'
      }
    });
    expect(restarted.load(WS).attempts['att-0'].exec_stamped_keys).toBe(null);
  });

  test('worker_claim and worktree_setup survive append update and reload', () => {
    const store = createQueueStore();
    const rev = store.load(WS).revision;

    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'claim-1',
        bead_id: 'UI-1',
        worker_claim: 'pending',
        worktree_setup: 'ok'
      }
    });
    const updated = store.updateAttempt(WS, {
      attempt_id: 'claim-1',
      patch: { worker_claim: 'written' }
    });
    const reloaded = createQueueStore().load(WS).attempts['claim-1'];

    expect(appended.queue.attempts['claim-1']).toMatchObject({
      worker_claim: 'pending',
      worktree_setup: 'ok'
    });
    expect(updated.queue.attempts['claim-1'].worker_claim).toBe('written');
    expect(reloaded).toMatchObject({
      worker_claim: 'written',
      worktree_setup: 'ok'
    });
  });

  test('keeps a failed install tail on worktree_setup', () => {
    const store = createQueueStore();
    const rev = store.load(WS).revision;

    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'setup-1',
        bead_id: 'UI-1',
        worktree_setup: 'failed:npm ERR! code EUSAGE'
      }
    });

    expect(appended.queue.attempts['setup-1'].worktree_setup).toBe(
      'failed:npm ERR! code EUSAGE'
    );
  });

  test('rejects an unknown worker_claim or worktree_setup value', () => {
    const store = createQueueStore();
    const rev = store.load(WS).revision;

    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'claim-2',
        bead_id: 'UI-1',
        worker_claim: /** @type {any} */ ('claimed'),
        worktree_setup: /** @type {any} */ ('installing')
      }
    });

    expect(appended.queue.attempts['claim-2']).toMatchObject({
      worker_claim: null,
      worktree_setup: null
    });
  });

  test('continuation_choice survives a cold reload and rejects unknown values', () => {
    const store = createQueueStore();
    let rev = store.load(WS).revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'choice-1',
        bead_id: 'UI-1',
        continuation_choice: 'prior_attempt'
      }
    });
    rev = store.snapshot(WS).revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'choice-2',
        bead_id: 'UI-1',
        continuation_choice: /** @type {any} */ ('something_else')
      }
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'choice-legacy', bead_id: 'UI-1' }
    });

    const restarted = createQueueStore().load(WS);

    expect(restarted.attempts['choice-1'].continuation_choice).toBe(
      'prior_attempt'
    );
    expect(restarted.attempts['choice-2'].continuation_choice).toBe(null);
    expect(restarted.attempts['choice-legacy'].continuation_choice).toBe(null);
  });

  test('session_id survives updateAttempt and a cold reload (spec §2)', () => {
    const store = createQueueStore();
    let rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    }).queue.revision;

    // Default (runtime field, unfilled) is null.
    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    expect(appended.ok).toBe(true);
    expect(appended.queue.attempts['att-1'].session_id).toBe(null);
    rev = appended.queue.revision;

    // The scheduler patches it via updateAttempt (makeAttempt shape) — the field
    // must pass the whitelist, not be dropped.
    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { session_id: 'a39855e0-c3ac' }
    });
    expect(updated.ok).toBe(true);
    expect(updated.queue.attempts['att-1'].session_id).toBe('a39855e0-c3ac');

    // Survives a cold reload (durable for --resume/transcript after restart).
    const restarted = createQueueStore();
    expect(restarted.load(WS).attempts['att-1'].session_id).toBe(
      'a39855e0-c3ac'
    );
  });

  test('usage survives updateAttempt and a cold reload (UI-raqh §1)', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    expect(appended.queue.attempts['att-1'].usage).toBe(null);

    store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: {
        usage: {
          input_tokens: 18,
          output_tokens: 1113,
          cache_read_input_tokens: 45784,
          cache_creation_input_tokens: 12577,
          reasoning_output_tokens: 37,
          total_cost_usd: 0.0353
        }
      }
    });

    expect(createQueueStore().load(WS).attempts['att-1'].usage).toMatchObject({
      input_tokens: 18,
      output_tokens: 1113,
      reasoning_output_tokens: 37,
      total_cost_usd: 0.0353
    });
  });

  test('usage legs survive updateAttempt and normalize legacy attempts', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-legs' })
      .queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-legs', bead_id: 'UI-legs' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-legs',
      patch: {
        usage_legs: [
          {
            receipt_id: 'launch-1',
            provider: 'codex',
            role: 'implementation',
            session_id: 'thread-1',
            turn_id: 'turn-1',
            model: 'gpt-5.6-terra',
            effort: 'high',
            usage: {
              input_tokens: 10,
              output_tokens: 2,
              cache_read_input_tokens: 1,
              cache_creation_input_tokens: 0,
              reasoning_output_tokens: 3
            },
            completed_at: '2026-08-11T12:34:56Z'
          }
        ]
      }
    });

    const reloaded = createQueueStore().load(WS);

    expect(reloaded.attempts['att-legs'].usage_legs).toHaveLength(1);
    expect(reloaded.attempts['att-legs'].usage_legs[0].receipt_id).toBe(
      'launch-1'
    );
    expect(reloaded.attempts['att-legs'].usage_legs[0].effort).toBe('high');
    expect(
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: 'legacy', bead_id: 'UI-legacy' }
      }).queue.attempts.legacy.usage_legs
    ).toEqual([]);
  });

  test('native direct usage segments survive queue reload', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-native', bead_id: 'UI-native' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-native',
      patch: {
        codex_children: [
          {
            thread_id: 'child-1',
            parent_thread_id: 'parent-1',
            launch_id: null,
            agent_path: null,
            model: 'gpt-5.6-terra',
            effort: null,
            status: 'done',
            started_at: 10,
            completed_at: 11,
            last_event_at: 11,
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
            usage_segments: [
              {
                scope_id: 'thread:child-1:turn:t1:10',
                turn_id: 't1',
                model: 'gpt-5.6-terra',
                usage: { input_tokens: 10, output_tokens: 1 },
                observed_from: 10,
                observed_through: 11
              }
            ]
          }
        ]
      }
    });

    const reloaded = createQueueStore().load(WS);

    expect(reloaded.attempts['att-native'].codex_children[0]).toMatchObject({
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
      usage_segments: [
        {
          scope_id: 'thread:child-1:turn:t1:10',
          model: 'gpt-5.6-terra',
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      ]
    });
  });

  test('observed effort survives updateAttempt and normalizes legacy attempts', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-effort', bead_id: 'UI-effort' }
    });

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-effort',
      patch: { observed_effort: 'high' }
    });
    const reloaded = createQueueStore().load(WS);

    expect(updated.queue.attempts['att-effort'].observed_effort).toBe('high');
    expect(reloaded.attempts['att-effort'].observed_effort).toBe('high');
    expect(
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: 'legacy-effort', bead_id: 'UI-legacy' }
      }).queue.attempts['legacy-effort'].observed_effort
    ).toBe(null);
  });

  test('account pins survive updateAttempt and a cold reload', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-accounts', bead_id: 'UI-accounts' }
    });

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-accounts',
      patch: {
        claude_account: 'claude@example.com',
        codex_account: 'codex-key'
      }
    });
    const reloaded = createQueueStore().load(WS);

    expect(updated.queue.attempts['att-accounts']).toMatchObject({
      claude_account: 'claude@example.com',
      codex_account: 'codex-key'
    });
    expect(reloaded.attempts['att-accounts']).toMatchObject({
      claude_account: 'claude@example.com',
      codex_account: 'codex-key'
    });
  });

  test('normalizes absent and malformed account pins to null', () => {
    const legacy = makeAttempt({
      attempt_id: 'legacy-accounts',
      bead_id: 'UI-legacy'
    });
    const malformed = makeAttempt(
      /** @type {any} */ ({
        attempt_id: 'malformed-accounts',
        bead_id: 'UI-malformed',
        claude_account: 3,
        codex_account: false
      })
    );

    expect(legacy).toMatchObject({
      claude_account: null,
      codex_account: null
    });
    expect(malformed).toMatchObject({
      claude_account: null,
      codex_account: null
    });
  });

  test('normalizes absent delegation sessions to an empty list', () => {
    const store = createQueueStore();

    const result = store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'legacy-monitor', bead_id: 'UI-legacy' }
    });

    expect(result.queue.attempts['legacy-monitor'].delegation_sessions).toEqual(
      []
    );
  });

  test('normalizes garbage delegation sessions to an empty list on cold reload', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 0,
        attempts: {
          garbage: {
            attempt_id: 'garbage',
            bead_id: 'UI-garbage',
            delegation_sessions: { launch_id: 'not-an-array' }
          }
        }
      })
    );

    const result = createQueueStore().load(WS);

    expect(result.attempts.garbage.delegation_sessions).toEqual([]);
  });

  test('deduplicates and persists delegation sessions across a cold reload', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'monitor-attempt', bead_id: 'UI-monitor' }
    });
    /** @type {import('./queue-store.js').DelegationSession} */
    const first = {
      launch_id: 'launch-1',
      provider: 'codex',
      role: 'implementation',
      model: 'gpt-5.6-sol',
      effort: null,
      session_id: 'thread-1',
      turn_id: 'turn-1',
      status: 'done',
      started_at: 1,
      completed_at: '2026-08-18T04:27:02.000Z',
      last_event_at: 2
    };

    store.updateAttempt(WS, {
      attempt_id: 'monitor-attempt',
      patch: {
        delegation_sessions: [
          first,
          { ...first, role: 'review-consult', model: 'conflict' }
        ]
      }
    });
    const result = createQueueStore().load(WS);

    expect(result.attempts['monitor-attempt'].delegation_sessions).toEqual([
      first
    ]);
  });

  test.each([...TERMINAL_ATTEMPT_STATUSES, 'paused', 'running'])(
    'settles receipt evidence according to the %s transition',
    (status) => {
      const store = createQueueStore();
      store.appendAttempt(WS, {
        expected_revision: 0,
        attempt: { attempt_id: 'receipt-attempt', bead_id: 'UI-receipt' }
      });
      const inbox = usageReceiptInboxDir(WS, 'receipt-attempt');
      ensureUsageReceiptInbox(WS, 'receipt-attempt');
      const receipt_file = path.join(inbox, 'launch-1.json');
      fs.writeFileSync(
        receipt_file,
        JSON.stringify({
          schema: 'codex-usage-receipt-v1',
          receipt_id: 'launch-1',
          attempt_id: 'receipt-attempt',
          provider: 'codex',
          role: 'implementation',
          thread_id: 'thread-1',
          turn_id: 'turn-1',
          model: 'gpt-5.6-terra',
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            reasoning_output_tokens: 0
          },
          completed_at: '2026-08-11T12:34:56Z'
        }),
        { mode: 0o600 }
      );

      const result = store.updateAttempt(WS, {
        attempt_id: 'receipt-attempt',
        patch: {
          status: /** @type {import('./queue-store.js').Attempt['status']} */ (
            status
          )
        }
      });

      expect(result.ok).toBe(true);
      const terminal = status !== 'running';
      expect(
        createQueueStore().load(WS).attempts['receipt-attempt'].usage_legs
      ).toHaveLength(terminal ? 1 : 0);
      expect(fs.existsSync(receipt_file)).toBe(!terminal);
    }
  );

  test('persists finalized delegation sessions without consuming monitor files', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'monitor-terminal', bead_id: 'UI-monitor' }
    });
    ensureDelegationMonitorDir(WS, 'monitor-terminal');
    const monitor_file = path.join(
      delegationMonitorDir(WS, 'monitor-terminal'),
      'launch-1.jsonl'
    );
    fs.writeFileSync(
      monitor_file,
      `${JSON.stringify({
        schema: 'codex-delegation-monitor-v1',
        attempt_id: 'monitor-terminal',
        launch_id: 'launch-1',
        provider: 'codex',
        role: 'implementation',
        model: 'gpt-5.6-sol',
        thread_id: 'thread-1',
        turn_id: null,
        recorded_at: '2026-08-18T04:27:00.000Z',
        event: { type: 'session.started' }
      })}\n`,
      { mode: 0o600 }
    );

    const result = store.updateAttempt(WS, {
      attempt_id: 'monitor-terminal',
      patch: { status: 'done' }
    });

    expect(
      result.queue.attempts['monitor-terminal'].delegation_sessions
    ).toMatchObject([
      {
        launch_id: 'launch-1',
        status: 'interrupted',
        last_event_at: Date.parse('2026-08-18T04:27:00.000Z')
      }
    ]);
    expect(fs.existsSync(monitor_file)).toBe(true);
  });

  test('backfills a legacy durable session with re-observed effort', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'monitor-backfill',
        bead_id: 'UI-monitor',
        status: 'done',
        // A record persisted before `effort` existed: the key is absent, not null.
        delegation_sessions: /** @type {any} */ ([
          {
            launch_id: 'launch-1',
            provider: 'codex',
            role: 'implementation',
            model: 'gpt-5.6-sol',
            session_id: 'thread-1',
            turn_id: null,
            status: 'interrupted',
            started_at: Date.parse('2026-08-18T04:27:00.000Z'),
            completed_at: null,
            last_event_at: Date.parse('2026-08-18T04:27:00.000Z')
          }
        ])
      }
    });
    ensureDelegationMonitorDir(WS, 'monitor-backfill');
    fs.writeFileSync(
      path.join(delegationMonitorDir(WS, 'monitor-backfill'), 'launch-1.jsonl'),
      `${JSON.stringify({
        schema: 'codex-delegation-monitor-v1',
        attempt_id: 'monitor-backfill',
        launch_id: 'launch-1',
        provider: 'codex',
        role: 'implementation',
        model: 'gpt-5.6-sol',
        effort: 'high',
        thread_id: 'thread-1',
        turn_id: null,
        recorded_at: '2026-08-18T04:27:00.000Z',
        event: { type: 'session.started' }
      })}\n`,
      { mode: 0o600 }
    );

    const result = store.updateAttempt(WS, {
      attempt_id: 'monitor-backfill',
      patch: {}
    });

    expect(
      result.queue.attempts['monitor-backfill'].delegation_sessions
    ).toMatchObject([{ launch_id: 'launch-1', effort: 'high' }]);
  });

  test('keeps receipt files when terminal queue persistence fails', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'receipt-failure', bead_id: 'UI-receipt' }
    });
    const inbox = usageReceiptInboxDir(WS, 'receipt-failure');
    ensureUsageReceiptInbox(WS, 'receipt-failure');
    const receipt_file = path.join(inbox, 'launch-1.json');
    fs.writeFileSync(
      receipt_file,
      JSON.stringify({
        schema: 'codex-usage-receipt-v1',
        receipt_id: 'launch-1',
        attempt_id: 'receipt-failure',
        provider: 'codex',
        role: 'implementation',
        thread_id: 'thread-1',
        turn_id: 'turn-1',
        model: 'gpt-5.6-terra',
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          reasoning_output_tokens: 0
        },
        completed_at: '2026-08-11T12:34:56Z'
      }),
      { mode: 0o600 }
    );
    const failing_fs = {
      ...fs,
      renameSync() {
        throw new Error('queue persistence failed');
      }
    };
    const failing = createQueueStore({ fs: failing_fs });

    expect(() =>
      failing.updateAttempt(WS, {
        attempt_id: 'receipt-failure',
        patch: { status: 'done' }
      })
    ).toThrow('queue persistence failed');
    expect(fs.existsSync(receipt_file)).toBe(true);
  });

  test('cause_detail survives updateAttempt and a cold reload (UI-2o4z §2)', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: {
        status: 'failed',
        cause: 'loud_fail_blocker',
        cause_detail: {
          reason: 'merge_to_base_blocked',
          command: 'gh pr merge 311'
        }
      }
    });

    expect(updated.queue.attempts['att-1'].cause_detail).toEqual({
      reason: 'merge_to_base_blocked',
      command: 'gh pr merge 311'
    });
    expect(createQueueStore().load(WS).attempts['att-1'].cause_detail).toEqual({
      reason: 'merge_to_base_blocked',
      command: 'gh pr merge 311'
    });
  });

  test('base_drift survives updateAttempt and a cold reload (UI-8mvc §3)', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    expect(appended.queue.attempts['att-1'].base_drift).toBeNull();

    const record = {
      pinned: 'a'.repeat(40),
      observed: 'b'.repeat(40),
      landed: true,
      via: 'direct_push',
      shas: ['c'.repeat(40)]
    };
    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { base_drift: record }
    });

    expect(updated.queue.attempts['att-1'].base_drift).toEqual(record);
    expect(createQueueStore().load(WS).attempts['att-1'].base_drift).toEqual(
      record
    );
  });

  test('normalizes a non-object base_drift to null', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: /** @type {any} */ ({ base_drift: 'landed' })
    });

    expect(updated.queue.attempts['att-1'].base_drift).toBeNull();
  });

  test('guard_warnings survive updateAttempt and a cold reload (UI-1xcd §1)', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    expect(appended.queue.attempts['att-1'].guard_warnings).toBeNull();

    const warnings = [
      {
        reason: 'base_merge_blocked',
        command: 'git merge origin/main --no-edit',
        at: 1_700_000_000_000
      }
    ];
    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { guard_warnings: warnings }
    });

    expect(updated.queue.attempts['att-1'].guard_warnings).toEqual(warnings);
    expect(
      createQueueStore().load(WS).attempts['att-1'].guard_warnings
    ).toEqual(warnings);
  });

  // `queue.json` is durable and rewritten per update, so an unbounded append is
  // a file that grows for as long as a session keeps warning (implementation
  // review 2026-08-04).
  test('bounds guard_warnings at the cap, keeping the earliest', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    const many = Array.from({ length: GUARD_WARNINGS_CAP + 20 }, (_, i) => ({
      reason: 'base_merge_blocked',
      command: `git merge ${i}`,
      at: i
    }));

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { guard_warnings: many }
    });

    const kept = updated.queue.attempts['att-1'].guard_warnings || [];
    expect(kept).toHaveLength(GUARD_WARNINGS_CAP);
    expect(kept[0].command).toBe('git merge 0');
  });

  test('truncates an over-long guard warning command', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: {
        guard_warnings: [
          {
            reason: 'base_merge_blocked',
            command: 'x'.repeat(GUARD_WARNING_COMMAND_MAX + 100),
            at: 1
          }
        ]
      }
    });

    expect(updated.queue.attempts['att-1'].guard_warnings?.[0].command).toBe(
      'x'.repeat(GUARD_WARNING_COMMAND_MAX)
    );
  });

  test('normalizes a non-array guard_warnings to null', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: /** @type {any} */ ({ guard_warnings: 'base_merge_blocked' })
    });

    expect(updated.queue.attempts['att-1'].guard_warnings).toBeNull();
  });

  test('normalizes a non-object cause_detail to null', () => {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: /** @type {any} */ ({ cause_detail: 'merge_to_base_blocked' })
    });

    expect(updated.queue.attempts['att-1'].cause_detail).toBeNull();
  });
});

describe('worker/queue-store single lane + slots (worker-phase2 §3/§9)', () => {
  test('a fresh queue carries one placeable lane and no serial/parallel lane', () => {
    const store = createQueueStore();

    const q = store.snapshot(WS);

    expect(q.queue).toEqual([]);
    expect('serial' in q).toBe(false);
    expect('parallel' in q).toBe(false);
  });

  test('defaults slots to 2 when the queue.json carries none', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    delete raw.slots;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.slots).toBe(2);
  });

  test('merges a legacy serial+parallel queue.json into one lane, serial first', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    delete raw.queue;
    raw.serial = [
      { bead_id: 'S1', added_at: 1 },
      { bead_id: 'S2', added_at: 2 }
    ];
    raw.parallel = [
      { bead_id: 'P1', added_at: 3 },
      { bead_id: 'P2', added_at: 4 }
    ];
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.queue.map((e) => e.bead_id)).toEqual([
      'S1',
      'S2',
      'P1',
      'P2'
    ]);
  });

  test('dedupes a bead recorded in BOTH legacy lanes, keeping its serial position', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    delete raw.queue;
    raw.serial = [
      { bead_id: 'DUP', added_at: 1 },
      { bead_id: 'S2', added_at: 2 }
    ];
    raw.parallel = [
      { bead_id: 'P1', added_at: 3 },
      { bead_id: 'DUP', added_at: 4 }
    ];
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.queue.map((e) => e.bead_id)).toEqual(['DUP', 'S2', 'P1']);
  });

  test('leaves done and pr_wait untouched while merging the legacy lanes', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    delete raw.queue;
    raw.serial = [{ bead_id: 'S1', added_at: 1 }];
    raw.parallel = [{ bead_id: 'P1', added_at: 2 }];
    raw.pr_wait = [{ bead_id: 'W1', added_at: 3 }];
    raw.done = [{ bead_id: 'D1', added_at: 4 }];
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.pr_wait.map((e) => e.bead_id)).toEqual(['W1']);
    expect(loaded.done.map((e) => e.bead_id)).toEqual(['D1']);
    expect(loaded.queue.map((e) => e.bead_id)).toEqual(['S1', 'P1']);
  });

  test('setSlots persists a new cap under the revision CAS', () => {
    const store = createQueueStore();

    const r = store.setSlots(WS, { expected_revision: 0, slots: 5 });

    expect(r.ok).toBe(true);
    expect(r.queue.slots).toBe(5);
    expect(createQueueStore().load(WS).slots).toBe(5);
  });

  test('setSlots accepts the lower bound of 1 (the retired serial semantics)', () => {
    const store = createQueueStore();

    const r = store.setSlots(WS, { expected_revision: 0, slots: 1 });

    expect(r.ok).toBe(true);
    expect(r.queue.slots).toBe(1);
  });

  test('setSlots rejects a stale expected_revision without writing', () => {
    const store = createQueueStore();
    store.setSlots(WS, { expected_revision: 0, slots: 4 });
    const before = fs.readFileSync(queueFilePath(WS), 'utf8');

    const r = store.setSlots(WS, { expected_revision: 0, slots: 7 });

    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(true);
    expect(r.queue.slots).toBe(4);
    expect(fs.readFileSync(queueFilePath(WS), 'utf8')).toBe(before);
  });

  test('setSlots rejects a value below the lower bound without writing', () => {
    const store = createQueueStore();
    store.setSlots(WS, { expected_revision: 0, slots: 3 });

    const r = store.setSlots(WS, { expected_revision: 1, slots: 0 });

    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(false);
    expect(store.snapshot(WS).slots).toBe(3);
  });

  test('setSlots rejects a non-integer and a non-number without writing', () => {
    const store = createQueueStore();
    store.setSlots(WS, { expected_revision: 0, slots: 3 });

    const fractional = store.setSlots(WS, {
      expected_revision: 1,
      slots: 2.5
    });
    const textual = store.setSlots(WS, { expected_revision: 1, slots: '4' });

    expect(fractional.ok).toBe(false);
    expect(textual.ok).toBe(false);
    expect(store.snapshot(WS).slots).toBe(3);
  });

  test('falls back to the default when a stored slots value is unusable', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.slots = 0;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.slots).toBe(2);
  });
});

describe('worker/queue-store — 외부 머지 durable 승격 (UI-exua §3.2)', () => {
  test('keeps external origin on the promoted pr_wait entry', () => {
    const store = createQueueStore();

    const r = store.promoteMergedExternal(WS, {
      bead_id: 'X1',
      merge_sha: 'a'.repeat(40),
      head_ref: 'X1',
      pr_url: 'https://github.com/o/r/pull/9'
    });

    expect(r.ok).toBe(true);
    const row = store
      .snapshot(WS)
      .pr_wait.find((/** @type {any} */ e) => e.bead_id === 'X1');
    expect(row).toMatchObject({
      external: true,
      merge_sha: 'a'.repeat(40)
    });
  });

  test('releases the open resolve conversation when a session PR merge links', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, {
      bead_id: 'X1',
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%1',
      tmux_session: 'interactive',
      tmux_window: 'resolve-X1',
      launched_at: 10,
      state: 'live'
    });

    store.promoteMergedExternal(WS, {
      bead_id: 'X1',
      merge_sha: 'a'.repeat(40),
      pr_url: 'https://github.com/o/r/pull/9'
    });

    expect(store.snapshot(WS).interactive_sessions['X1:resolve']).toMatchObject(
      { settled_by: 'merged' }
    );
  });

  test('completes the merge of a placed issue a session delivered in its lane', () => {
    const store = createQueueStore();
    const pr_url = 'https://github.com/o/r/pull/9';
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'X1',
      lane: 's1'
    });
    store.reconcileExternalPrWait(WS, {
      bead_id: 'X1',
      pr_url,
      head_ref: 'X1'
    });
    store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'X1',
          external: true,
          head_sha: 'a'.repeat(40),
          completion: {
            source_attempt_id: null,
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: 'X1',
              pr_url,
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              merged_sha: null
            }
          }
        }
      ]
    });

    const result = store.promoteMergedExternal(WS, {
      bead_id: 'X1',
      merge_sha: 'c'.repeat(40),
      head_ref: 'X1',
      pr_url,
      link_completion: true
    });

    expect(result.ok).toBe(true);
    expect(result.queue.pr_wait).toEqual([
      expect.objectContaining({
        bead_id: 'X1',
        external: true,
        merge_sha: 'c'.repeat(40),
        serial_lane_id: 's1'
      })
    ]);
    expect(result.queue.completion_intents.X1.subject.merged_sha).toBe(
      'c'.repeat(40)
    );
  });

  test('keeps external origin across normalization on cold load', () => {
    const store = createQueueStore();
    store.promoteMergedExternal(WS, {
      bead_id: 'X1',
      merge_sha: 'a'.repeat(40)
    });

    const restarted = createQueueStore();

    const row = restarted
      .load(WS)
      .pr_wait.find((/** @type {any} */ e) => e.bead_id === 'X1');
    expect(row?.external).toBe(true);
  });
});

describe('cleanup retry load normalization', () => {
  test.each([123456, undefined, null, '123456', false, {}, Infinity, NaN])(
    'loads only finite numeric retry time %j',
    (next_retry_at) => {
      const store = createQueueStore();
      store.recordCleanupFailure(WS, {
        bead_id: 'UI-1',
        step: 'branch_cleanup',
        reason: 'remote_branch_delete_failed',
        next_retry_at: 123456
      });
      const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
      raw.cleanup_failed['UI-1'].next_retry_at = next_retry_at;
      fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

      const loaded = createQueueStore().load(WS).cleanup_failed['UI-1'];

      expect(loaded.next_retry_at).toBe(
        typeof next_retry_at === 'number' && Number.isFinite(next_retry_at)
          ? next_retry_at
          : undefined
      );
    }
  );

  /** @param {Record<string, any>} [patch] */
  function loadLegacyHold(patch = {}) {
    const store = createQueueStore();
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-cleanup',
      step: 'branch_cleanup',
      reason: 'worktree_remove_failed'
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    Object.assign(raw, {
      hold: {
        kind: 'systemic',
        cause: 'cleanup_failed:worktree_remove_failed',
        since: 17,
        bead_ids: ['UI-cleanup'],
        halted_by_attempt_id: 'old-attempt'
      },
      ...patch
    });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    return createQueueStore().load(WS);
  }

  test('removes a cleanup-only systemic hold without writing history', () => {
    const queue = loadLegacyHold();

    expect(queue).not.toHaveProperty('hold');
    expect(queue).not.toHaveProperty('hold_history');
  });

  test('retains only a merged verification hold and its original resume identity', () => {
    const queue = loadLegacyHold({
      hold: {
        kind: 'systemic',
        cause: 'cleanup_failed:worktree_remove_failed',
        since: 17,
        bead_ids: ['UI-cleanup', 'UI-verify'],
        halted_by_attempt_id: 'old-attempt'
      },
      completion_intents: {
        'UI-verify': {
          root_bead_id: 'UI-verify',
          target_base: 'main',
          phase: 'needs_human',
          subject: {
            role: 'root',
            bead_id: 'UI-verify',
            pr_url: 'https://github.com/o/r/pull/1',
            head_sha: 'a'.repeat(40),
            base_sha: 'b'.repeat(40),
            merged_sha: 'a'.repeat(40)
          },
          active_op: null,
          terminal_reason: {
            reason: 'verify_red:regression',
            stage: 'verify',
            failure_key: null,
            at: 1
          }
        }
      }
    });

    expect(queue).not.toHaveProperty('hold');
    expect(queue).not.toHaveProperty('hold_history');
  });

  test('uses the latest inserted attempt even when timestamps move backwards', () => {
    const queue = loadLegacyHold({
      hold: {
        kind: 'systemic',
        cause: 'cleanup_failed:x',
        since: 17,
        bead_ids: ['UI-cleanup', 'UI-base'],
        halted_by_attempt_id: 'old-attempt'
      },
      attempts: {
        old: {
          attempt_id: 'old',
          bead_id: 'UI-cleanup',
          cause: 'verify_red',
          started_at: 100
        },
        newer: {
          attempt_id: 'newer',
          bead_id: 'UI-cleanup',
          cause: 'cleanup_failed:x',
          started_at: 1
        },
        base: {
          attempt_id: 'base',
          bead_id: 'UI-base',
          cause: 'base_landing_detected',
          started_at: 2
        }
      }
    });

    expect(queue).not.toHaveProperty('hold');
  });

  test.each([
    {
      kind: 'env',
      cause: 'cleanup_failed:x',
      since: 17,
      bead_ids: [],
      halted_by_attempt_id: null
    },
    {
      kind: 'systemic',
      cause: 'verify_red',
      since: 17,
      bead_ids: ['UI-verify'],
      halted_by_attempt_id: 'old-attempt'
    }
  ])('preserves unrelated hold %j', (hold) => {
    const queue = loadLegacyHold({ hold });

    expect(queue).not.toHaveProperty('hold');
  });
});

describe('worker/queue-store — post-merge cleanup state (worker-phase2 §6)', () => {
  /**
   * @param {any} store
   */
  function seedPrWait(store) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a1', bead_id: 'UI-1' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'a1',
      patch: { status: 'done' }
    });
  }

  test('records a cleanup failure durably', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed'
    });

    expect(createQueueStore().load(WS).cleanup_failed['UI-1']).toMatchObject({
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed'
    });
  });

  test('reads a stored child_sweep failure as a branch_cleanup failure', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed'
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.cleanup_failed['UI-1'].step = 'child_sweep';
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.cleanup_failed['UI-1'].step).toBe('branch_cleanup');
  });

  test('reads a stored child_sweep cursor as a branch_cleanup cursor', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.setCleanupCursor(WS, {
      bead_id: 'UI-1',
      cursor: 'base_containment',
      merge_sha: 'a'.repeat(40)
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.pr_wait[0].cleanup_cursor = 'child_sweep';
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.pr_wait[0].cleanup_cursor).toBe('branch_cleanup');
  });

  test('refuses a cleanup failure for a bead already in done', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.moveToDone(WS, { bead_id: 'UI-1' });
    const before = store.snapshot(WS).revision;

    const result = store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'repo_operations',
      reason: 'not_in_pr_wait'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).cleanup_failed['UI-1']).toBeUndefined();
  });

  test('refuses a cleanup failure for a bead still waiting in the queue', () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-waiting',
      lane: 'parallel'
    });

    const result = store.recordCleanupFailure(WS, {
      bead_id: 'UI-waiting',
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).cleanup_failed['UI-waiting']).toBeUndefined();
  });

  test('records a cleanup failure for a lane-less external row', () => {
    const store = createQueueStore();

    const result = store.recordCleanupFailure(WS, {
      bead_id: 'UI-ext',
      step: 'repo_operations',
      reason: 'external_deployment_promote_failed'
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).cleanup_failed['UI-ext']).toMatchObject({
      reason: 'external_deployment_promote_failed'
    });
  });

  test('drops an orphan cleanup failure of a done member on load', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        done: [{ bead_id: 'X-1', added_at: 1 }],
        pr_wait: [{ bead_id: 'X-2', added_at: 1 }],
        cleanup_failed: {
          'X-1': {
            step: 'repo_operations',
            reason: 'not_in_pr_wait',
            bd_restore: null,
            at: 2,
            detail: null
          },
          'X-2': {
            step: 'branch_cleanup',
            reason: 'worktree_remove_failed',
            bd_restore: null,
            at: 3,
            detail: null
          }
        }
      })
    );

    const loaded = createQueueStore().snapshot(WS);

    expect(Object.keys(loaded.cleanup_failed)).toEqual(['X-2']);
  });

  test('keeps a cleanup failure summary across a reload', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      summary: 'FAIL server/a.test.js'
    });

    expect(createQueueStore().load(WS).cleanup_failed['UI-1'].summary).toBe(
      'FAIL server/a.test.js'
    );
  });

  test('omits a cleanup failure summary the caller did not have', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      summary: null
    });

    expect(
      createQueueStore().load(WS).cleanup_failed['UI-1']
    ).not.toHaveProperty('summary');
  });

  test('round-trips raw historical diagnosis fields across a later cleanup failure write', () => {
    const store = createQueueStore();
    seedPrWait(store);
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.attempts.a1.cleanup_diagnosis = true;
    raw.attempts.a1.cleanup_diagnosis_result_path = '/legacy-result.json';
    raw.cleanup_failed = {
      'UI-1': {
        step: 'post_merge_verify',
        reason: 'verify_cmd_failed',
        bd_restore: null,
        at: 1,
        detail: null,
        diagnosis: {
          verdict: 'regression',
          attempt_id: 'diag-1',
          consumed: true,
          evidence: 'reproduced by verify',
          fix_bead_id: 'UI-fix'
        }
      }
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore();
    loaded.load(WS);
    loaded.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'deploy',
      reason: 'adapter_failed'
    });

    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(persisted.attempts.a1).toMatchObject({
      cleanup_diagnosis: true,
      cleanup_diagnosis_result_path: '/legacy-result.json'
    });
    expect(persisted.cleanup_failed['UI-1']).toMatchObject({
      step: 'deploy',
      reason: 'adapter_failed'
    });
    expect(persisted.cleanup_failed['UI-1'].diagnosis).toEqual({
      verdict: 'regression',
      attempt_id: 'diag-1',
      consumed: true,
      evidence: 'reproduced by verify',
      fix_bead_id: 'UI-fix'
    });
  });

  test('does not expose cleanup diagnosis writer APIs', () => {
    const store = createQueueStore();

    expect(/** @type {any} */ (store).recordCleanupDiagnosis).toBeUndefined();
    expect(/** @type {any} */ (store).markDiagnosisConsumed).toBeUndefined();
  });

  test('round-trips a cleanup failure detail across a reload', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_worktree_failed',
      detail: "fatal: '.worktrees/verify-UI-1-abc1234' already exists"
    });

    expect(createQueueStore().load(WS).cleanup_failed['UI-1'].detail).toBe(
      "fatal: '.worktrees/verify-UI-1-abc1234' already exists"
    );
  });

  test('round-trips managed failure ownership and actual retry count', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'deploy',
      reason: 'deploy_failed',
      detail: 'install_failed',
      failure_code: 'adapter_regression',
      retryable: false,
      retry_count: 0,
      fetch_failure: 'nonzero',
      elapsed_ms: 37
    });

    expect(createQueueStore().load(WS).cleanup_failed['UI-1']).toMatchObject({
      step: 'deploy',
      reason: 'deploy_failed',
      detail: 'install_failed',
      failure_code: 'adapter_regression',
      retryable: false,
      retry_count: 0,
      fetch_failure: 'nonzero',
      elapsed_ms: 37
    });
  });

  test('preserves fetch diagnostics through RepoOperation retry copies and reload', () => {
    const store = createQueueStore();
    store.ensureRepoOperation(WS, {
      operation_id: 'deploy-fetch',
      repo_id: WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40)
    });
    const attempt_id =
      store.snapshot(WS).repo_operations['deploy-fetch'].attempt_id;
    store.startRepoOperation(WS, {
      operation_id: 'deploy-fetch',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/deploy-fetch.log',
      target_sha: 'd'.repeat(40)
    });
    store.deferRepoOperationRetry(WS, {
      operation_id: 'deploy-fetch',
      attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'repo_ops_fetch_failed',
        fingerprint: 'f'.repeat(64),
        detail: 'original script failure',
        interrupted: false,
        fetch_failure: 'timeout',
        elapsed_ms: 60_005
      }
    });

    const reloaded = createQueueStore();
    const retry = reloaded.snapshot(WS).repo_operations['deploy-fetch'].retry;

    expect(retry?.first_failure).toMatchObject({
      fetch_failure: 'timeout',
      elapsed_ms: 60_005
    });

    reloaded.consumeRepoOperationRetry(WS, {
      operation_id: 'deploy-fetch',
      attempt_id,
      consumed_key: ['script', 'blob', 'failure']
    });
    reloaded.settleConsumedRepoOperationRetry(WS, {
      operation_id: 'deploy-fetch'
    });

    expect(
      createQueueStore().snapshot(WS).repo_operations['deploy-fetch'].failure
    ).toMatchObject({
      code: 'repo_ops_fetch_failed',
      detail: 'original script failure',
      fetch_failure: 'timeout',
      elapsed_ms: 60_005
    });
  });

  test('drops the confirmation flag from a consumed retry settled without a marker', () => {
    const store = createQueueStore();
    store.ensureRepoOperation(WS, {
      operation_id: 'deploy-vanished',
      repo_id: WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40)
    });
    const attempt_id =
      store.snapshot(WS).repo_operations['deploy-vanished'].attempt_id;
    store.startRepoOperation(WS, {
      operation_id: 'deploy-vanished',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/deploy-vanished.log',
      target_sha: 'd'.repeat(40)
    });
    store.deferRepoOperationRetry(WS, {
      operation_id: 'deploy-vanished',
      attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false,
        evidence_confirmed: true
      }
    });
    store.consumeRepoOperationRetry(WS, {
      operation_id: 'deploy-vanished',
      attempt_id,
      consumed_key: ['script', 'blob', 'failure']
    });

    store.settleConsumedRepoOperationRetry(WS, {
      operation_id: 'deploy-vanished'
    });

    const operation = store.snapshot(WS).repo_operations['deploy-vanished'];
    expect(operation.retry?.first_failure?.evidence_confirmed).toBe(true);
    expect(operation.failure?.evidence_confirmed).toBeUndefined();
  });

  test('normalizes a persisted repairing operation to failed on load', () => {
    const store = createQueueStore();
    store.ensureRepoOperation(WS, {
      operation_id: 'deploy-repairing',
      repo_id: WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40)
    });
    const attempt_id =
      store.snapshot(WS).repo_operations['deploy-repairing'].attempt_id;
    store.settleRepoOperation(WS, {
      operation_id: 'deploy-repairing',
      attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: 'deploy failed',
        interrupted: false
      }
    });
    const queue_path = queueFilePath(WS);
    const legacy = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    legacy.auto_repair = false;
    legacy.repo_operations['deploy-repairing'].state = 'repairing';
    legacy.repo_operations['deploy-repairing'].repair = {
      chain_id: 'deploy-repairing',
      owner_bead: 'UI-1',
      auto_budget: 1,
      auto_used: 1,
      session_id: 'sess-1',
      attempt_id: 'att-1',
      ladder_stage: 'auto_repair_session'
    };
    fs.writeFileSync(queue_path, JSON.stringify(legacy));

    const reloaded = createQueueStore().snapshot(WS);
    const operation = reloaded.repo_operations['deploy-repairing'];

    expect(operation.state).toBe('failed');
    expect(operation.failure).toMatchObject({ code: 'script_failed' });
    expect(Object.hasOwn(operation, 'repair')).toBe(false);
    expect(Object.hasOwn(reloaded, 'auto_repair')).toBe(false);
  });

  test('drops a persisted cleanup repair record on load', () => {
    const store = createQueueStore();
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-cleanup',
      step: 'base_containment',
      reason: 'base_fetch_failed'
    });
    const queue_path = queueFilePath(WS);
    const legacy = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    legacy.cleanup_failed['UI-cleanup'].repair = {
      chain_id: 'cleanup:UI-cleanup',
      auto_used: 1,
      attempt_id: 'att-1',
      session_id: 'sess-1',
      mode: 'auto',
      ladder_stage: 'auto_repair_session'
    };
    fs.writeFileSync(queue_path, JSON.stringify(legacy));

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.cleanup_failed['UI-cleanup']).toMatchObject({
      step: 'base_containment',
      reason: 'base_fetch_failed'
    });
    expect(Object.hasOwn(reloaded.cleanup_failed['UI-cleanup'], 'repair')).toBe(
      false
    );
  });

  test('normalizes a legacy verify head into the binding set', () => {
    const initial_head_sha = 'a'.repeat(40);
    const store = createQueueStore();
    store.ensureRepoOperation(WS, {
      operation_id: 'verify-same-tree',
      repo_id: WS,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-1', merged_sha: initial_head_sha }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      target_tree: 'c'.repeat(40),
      verify_head_sha: initial_head_sha,
      script_mode: '100755',
      script_blob_sha: 'e'.repeat(40)
    });
    const operation = store.snapshot(WS).repo_operations['verify-same-tree'];
    store.startRepoOperation(WS, {
      operation_id: 'verify-same-tree',
      attempt_id: operation.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/verify-same-tree.log'
    });
    store.settleRepoOperation(WS, {
      operation_id: 'verify-same-tree',
      attempt_id: operation.attempt_id,
      exit_code: 0,
      signal: null
    });
    const queue_path = queueFilePath(WS);
    const legacy = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    delete legacy.repo_operations['verify-same-tree'].verify_head_shas;
    fs.writeFileSync(queue_path, JSON.stringify(legacy));

    expect(
      createQueueStore().snapshot(WS).repo_operations['verify-same-tree']
    ).toMatchObject({
      verify_head_sha: initial_head_sha,
      verify_head_shas: [initial_head_sha],
      state: 'succeeded'
    });
  });

  test('extends verify head bindings on a terminal operation', () => {
    const initial_head_sha = 'a'.repeat(40);
    const advanced_head_sha = 'd'.repeat(40);
    const store = createQueueStore();
    store.ensureRepoOperation(WS, {
      operation_id: 'verify-same-tree',
      repo_id: WS,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-1', merged_sha: initial_head_sha }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      target_tree: 'c'.repeat(40),
      verify_head_sha: initial_head_sha,
      script_mode: '100755',
      script_blob_sha: 'e'.repeat(40)
    });
    const operation = store.snapshot(WS).repo_operations['verify-same-tree'];
    store.startRepoOperation(WS, {
      operation_id: 'verify-same-tree',
      attempt_id: operation.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/verify-same-tree.log'
    });
    store.settleRepoOperation(WS, {
      operation_id: 'verify-same-tree',
      attempt_id: operation.attempt_id,
      exit_code: 0,
      signal: null
    });

    store.ensureRepoOperation(WS, {
      operation_id: 'verify-same-tree',
      repo_id: WS,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-2', merged_sha: advanced_head_sha }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      target_tree: 'c'.repeat(40),
      verify_head_sha: advanced_head_sha,
      script_mode: '100755',
      script_blob_sha: 'e'.repeat(40)
    });

    expect(
      store.snapshot(WS).repo_operations['verify-same-tree']
    ).toMatchObject({
      verify_head_sha: initial_head_sha,
      verify_head_shas: [initial_head_sha, advanced_head_sha],
      state: 'succeeded'
    });
  });

  test('stores the verify output tail on a cleanup failure (UI-qult §1)', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      output_tail: 'FAIL test/x.test.js\nrg: command not found'
    });

    expect(store.snapshot(WS).cleanup_failed['UI-1'].output_tail).toBe(
      'FAIL test/x.test.js\nrg: command not found'
    );
  });

  test('ignores an empty output tail rather than storing it', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      output_tail: ''
    });

    expect(
      store.snapshot(WS).cleanup_failed['UI-1'].output_tail
    ).toBeUndefined();
  });

  test('round-trips the cleanup output tail across a reload', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_timeout',
      output_tail: 'step 3/9 building…'
    });

    expect(createQueueStore().load(WS).cleanup_failed['UI-1'].output_tail).toBe(
      'step 3/9 building…'
    );
  });

  test('drops a non-string output tail on load', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      output_tail: 'tail'
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.cleanup_failed['UI-1'].output_tail = 42;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.cleanup_failed['UI-1'].output_tail).toBeUndefined();
  });

  test('stores the full verify log path on a cleanup failure (UI-0x54)', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      log_path: '/state/bdui/ws-abc/verify-logs/verify-UI-1-abc1234-17.log'
    });

    expect(store.snapshot(WS).cleanup_failed['UI-1'].log_path).toBe(
      '/state/bdui/ws-abc/verify-logs/verify-UI-1-abc1234-17.log'
    );
  });

  test('overwrites the log path when the cleanup is retried', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      log_path: '/logs/first.log'
    });

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      log_path: '/logs/second.log'
    });

    expect(store.snapshot(WS).cleanup_failed['UI-1'].log_path).toBe(
      '/logs/second.log'
    );
  });

  test('round-trips the cleanup log path across a reload', () => {
    const store = createQueueStore();
    seedPrWait(store);

    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      log_path: '/logs/verify-UI-1-abc1234-17.log'
    });

    expect(createQueueStore().load(WS).cleanup_failed['UI-1'].log_path).toBe(
      '/logs/verify-UI-1-abc1234-17.log'
    );
  });

  test('drops a non-string log path on load', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      log_path: '/logs/verify.log'
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.cleanup_failed['UI-1'].log_path = 42;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.cleanup_failed['UI-1'].log_path).toBeUndefined();
  });

  test('normalizes a legacy cleanup record with no detail to null', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed'
    });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    delete raw.cleanup_failed['UI-1'].detail;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.cleanup_failed['UI-1'].detail).toBeNull();
  });

  test('drops the cleanup failure when the bead reaches done', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'base_sync',
      reason: 'base_fetch_failed'
    });

    store.moveToDone(WS, { bead_id: 'UI-1' });

    const q = store.snapshot(WS);
    expect(q.cleanup_failed['UI-1']).toBeUndefined();
    expect(q.done.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('terminates the attempt and moves the bead in one revision (UI-b8n8)', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a1', bead_id: 'UI-1' }
    });
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-1'
    });
    const before = store.snapshot(WS).revision;

    const r = store.moveToDone(WS, {
      bead_id: 'UI-1',
      attempt_id: 'a1',
      patch: { status: 'done', finished_at: 7 }
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.attempts.a1.status).toBe('done');
    expect(r.queue.attempts.a1.finished_at).toBe(7);
    expect(r.queue.queue).toEqual([]);
    expect(r.queue.done.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('refuses the whole move when the named attempt is unknown (UI-b8n8)', () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-1'
    });
    const before = store.snapshot(WS).revision;

    const r = store.moveToDone(WS, {
      bead_id: 'UI-1',
      attempt_id: 'nope',
      patch: { status: 'done' }
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('removes a pr_wait bead from every lane in one revision', () => {
    const store = createQueueStore();
    seedPrWait(store);
    const before = store.snapshot(WS).revision;

    const r = store.removeFromPrWait(WS, { bead_id: 'UI-1' });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.pr_wait).toEqual([]);
    // NOT requeued: the bead is `open` again and reappears as a candidate.
    expect(r.queue.queue).toEqual([]);
    expect(r.queue.done).toEqual([]);
  });

  test('drops the stale cleanup failure record of the removed bead', () => {
    const store = createQueueStore();
    seedPrWait(store);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-1',
      step: 'base_sync',
      reason: 'base_fetch_failed'
    });

    const r = store.removeFromPrWait(WS, { bead_id: 'UI-1' });

    expect(r.queue.cleanup_failed['UI-1']).toBeUndefined();
  });

  test('refuses to remove a bead that is not in pr_wait', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });

    const r = store.removeFromPrWait(WS, { bead_id: 'UI-1' });

    expect(r.ok).toBe(false);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('a legacy queue.json without the key loads with an empty map', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    delete raw.cleanup_failed;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    expect(createQueueStore().load(WS).cleanup_failed).toEqual({});
  });

  test('ignores legacy ship_failure and drops it on the next flush', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.ship_failure = {
      bead_id: 'UI-old',
      reason: 'ship_failed:legacy'
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const restarted = createQueueStore();
    const loaded = restarted.load(WS);
    expect(Object.hasOwn(loaded, 'ship_failure')).toBe(false);

    restarted.place(WS, {
      expected_revision: loaded.revision,
      bead_id: 'UI-2'
    });

    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(Object.hasOwn(persisted, 'ship_failure')).toBe(false);
  });

  test('a new attempt is not a conflict-resolution attempt by default', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'a1', bead_id: 'UI-1' }
    });

    expect(store.snapshot(WS).attempts.a1.conflict_resolution).toBe(false);
  });

  test('external_conflict defaults false and survives a cold reload (UI-w0hi §1)', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'a1', bead_id: 'UI-1' }
    });
    expect(store.snapshot(WS).attempts.a1.external_conflict).toBe(false);

    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: { external_conflict: true, status: 'running' }
    });

    // The restart-recovery branch reads this off the reloaded record, so the
    // whitelist has to carry it through the persist.
    expect(createQueueStore().load(WS).attempts.a1.external_conflict).toBe(
      true
    );
  });
});

describe('worker/queue-store skip-reason recording', () => {
  test('drops legacy stale-work admission on load', () => {
    const store = createQueueStore();
    const stale_work = {
      schema: 1,
      residue: 'branch',
      state: 'unique',
      cause: 'ahead_not_contained',
      summary: {
        staged_count: 1,
        unstaged_count: 0,
        untracked_count: 0,
        branch_ahead: 0,
        head_ahead: 0
      },
      identity_digest: 'a'.repeat(64),
      action_id: 'action-1',
      can_resume: false,
      can_continue: true,
      can_backup_fresh: true,
      can_recheck: true,
      identity: {
        worktree_realpath: null,
        branch: 'UI-1',
        head_sha: null,
        branch_head_sha: 'e'.repeat(40),
        base_oid: 'c'.repeat(40),
        status_digest: 'd'.repeat(64)
      }
    };

    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'worktree_stale_work',
      stale_work
    });
    const reloaded = createQueueStore().load(WS);

    expect(reloaded.admission['UI-1']).toBeUndefined();
  });

  test('defaults a legacy stale-work residue to worktree', () => {
    const store = createQueueStore();
    const stale_work = {
      schema: 1,
      state: 'unique',
      cause: 'dirty_unique',
      summary: {
        staged_count: 1,
        unstaged_count: 0,
        untracked_count: 0,
        branch_ahead: 0,
        head_ahead: 0
      },
      identity_digest: 'a'.repeat(64),
      action_id: 'action-1',
      can_resume: false,
      can_continue: true,
      can_backup_fresh: true,
      can_recheck: false
    };

    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'worktree_stale_work',
      stale_work
    });

    expect(store.snapshot(WS).admission['UI-1'].stale_work).toMatchObject({
      residue: 'worktree'
    });
  });

  test('no-ops an unchanged stale-work snapshot without bumping revision', () => {
    const store = createQueueStore();
    const stale_work = {
      schema: 1,
      residue: 'branch',
      state: 'unknown',
      cause: 'observe_failed',
      summary: {
        staged_count: 0,
        unstaged_count: 0,
        untracked_count: 0,
        branch_ahead: 0,
        head_ahead: 0
      },
      identity_digest: 'a'.repeat(64),
      action_id: 'action-1',
      can_resume: false,
      can_continue: false,
      can_backup_fresh: false,
      can_recheck: true,
      identity: {
        worktree_realpath: null,
        branch: 'UI-1',
        head_sha: null,
        branch_head_sha: 'b'.repeat(40),
        base_oid: 'c'.repeat(40),
        status_digest: 'd'.repeat(64)
      }
    };
    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'worktree_stale_work',
      stale_work
    });
    const before = store.snapshot(WS).revision;

    const result = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'worktree_stale_work',
      stale_work: structuredClone(stale_work)
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('replaces stale-work admission when a capability changes', () => {
    const store = createQueueStore();
    const stale_work = {
      schema: 1,
      state: 'unknown',
      cause: 'observe_failed',
      summary: {
        staged_count: 0,
        unstaged_count: 0,
        untracked_count: 0,
        branch_ahead: 0,
        head_ahead: 0
      },
      identity_digest: 'a'.repeat(64),
      action_id: 'action-1',
      can_resume: false,
      can_continue: false,
      can_backup_fresh: false,
      can_recheck: false
    };
    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'worktree_stale_work',
      stale_work
    });
    const before = store.snapshot(WS).revision;

    const result = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'worktree_stale_work',
      stale_work: { ...stale_work, can_recheck: true }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(before + 1);
    expect(
      /** @type {import('./queue-store.js').StaleWorkAdmission} */ (
        result.queue.admission['UI-1'].stale_work
      ).can_recheck
    ).toBe(true);
  });

  test('stores a well-formed prerequisite blocker list', () => {
    const store = createQueueStore();
    const blockers = [
      { id: 'UI-9', rig: null, status: 'open' },
      { id: 'dotfiles-1', rig: 'dotfiles', status: 'in_progress' }
    ];

    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'prerequisite_unmet',
      blockers
    });

    expect(store.snapshot(WS).admission['UI-1'].blockers).toEqual(blockers);
  });

  test('stores and reloads a provider-gate verdict', () => {
    const store = createQueueStore();
    const gate = {
      runner: 'codex',
      kind: /** @type {const} */ ('usage_limit'),
      account: 'codex-key',
      unresolved: false
    };

    store.recordAdmission(WS, {
      bead_id: 'UI-gate',
      reason: 'provider_gate',
      gate
    });
    const reloaded = createQueueStore().load(WS);

    expect(reloaded.admission['UI-gate'].gate).toEqual(gate);
  });

  test('no-ops an unchanged provider-gate verdict', () => {
    const store = createQueueStore();
    const input = {
      bead_id: 'UI-gate',
      reason: 'provider_gate',
      gate: {
        runner: 'codex',
        kind: 'usage_limit',
        account: 'codex-key',
        unresolved: false
      }
    };
    store.recordAdmission(WS, input);
    const revision = store.snapshot(WS).revision;

    const result = store.recordAdmission(WS, structuredClone(input));

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('updates a changed provider-gate verdict', () => {
    const store = createQueueStore();
    store.recordAdmission(WS, {
      bead_id: 'UI-gate',
      reason: 'provider_gate',
      gate: {
        runner: 'codex',
        kind: 'usage_limit',
        account: 'codex-key',
        unresolved: false
      }
    });

    const result = store.recordAdmission(WS, {
      bead_id: 'UI-gate',
      reason: 'provider_gate',
      gate: {
        runner: 'codex',
        kind: 'usage_limit',
        account: null,
        unresolved: true
      }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.admission['UI-gate'].gate).toEqual({
      runner: 'codex',
      kind: 'usage_limit',
      account: null,
      unresolved: true
    });
  });

  test('drops the blocker field when one element is malformed', () => {
    const store = createQueueStore();

    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'prerequisite_unmet',
      blockers: [
        { id: 'UI-9', rig: null, status: 'open' },
        { id: '', rig: null, status: 'open' }
      ]
    });

    const record = store.snapshot(WS).admission['UI-1'];
    expect([record.reason, record.blockers]).toEqual([
      'prerequisite_unmet',
      undefined
    ]);
  });

  test('no-ops an unchanged blocker list without bumping the revision', () => {
    const store = createQueueStore();
    const blockers = [{ id: 'UI-9', rig: null, status: 'open' }];
    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'prerequisite_unmet',
      blockers
    });
    const before = store.snapshot(WS).revision;

    const r = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'prerequisite_unmet',
      blockers: structuredClone(blockers)
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('applies a changed blocker status for the same reason', () => {
    const store = createQueueStore();
    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'prerequisite_unmet',
      blockers: [{ id: 'UI-9', rig: null, status: 'open' }]
    });

    const r = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'prerequisite_unmet',
      blockers: [{ id: 'UI-9', rig: null, status: 'in_progress' }]
    });

    expect(r.ok).toBe(true);
  });

  test('reloads a persisted blocker list', () => {
    const store = createQueueStore();
    const blockers = [{ id: 'dotfiles-1', rig: 'dotfiles', status: 'open' }];
    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'prerequisite_unmet',
      blockers
    });

    const reloaded = createQueueStore().load(WS);

    expect(reloaded.admission['UI-1'].blockers).toEqual(blockers);
  });

  test('normalizes window evidence and applies a changed cause', () => {
    const store = createQueueStore();
    const input = { bead_id: 'UI-1', reason: 'prior_window_active' };
    const window = {
      cause: 'identity_missing',
      pane_id: 'wX:pC1',
      window_name: 11,
      missing: ['released.json', 42]
    };
    store.recordAdmission(WS, { ...input, window });

    const same = store.recordAdmission(WS, { ...input, window });
    const reloaded = createQueueStore().load(WS);
    const updated = store.recordAdmission(WS, {
      ...input,
      window: { cause: 'shell_busy', pane_id: 'wX:pC1' }
    });

    expect(same.ok).toBe(false);
    expect(reloaded.admission['UI-1'].window).toEqual({
      cause: 'identity_missing',
      pane_id: 'wX:pC1',
      missing: ['released.json']
    });
    expect(updated.queue.admission['UI-1'].window?.cause).toBe('shell_busy');
  });

  test('reloads only valid automatic window recovery fields', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: /** @type {any} */ ({
        attempt_id: 'prior',
        bead_id: 'UI-1',
        status: 'waiting',
        transport: 'hub',
        hub_phase: 'closing',
        hub_close_hold: {
          reason: 'identity_missing',
          pane_id: 3,
          window_name: 'UI-1',
          missing: ['exit.json', false],
          at: 100
        },
        hub_close_sent_at: '120',
        hub_release_first_seen_at: 50,
        prior_window_refused_at: 0,
        prior_window_delayed_at: 300000,
        prior_window_notified_at: 300001
      })
    });

    const prior = createQueueStore().load(WS).attempts.prior;

    expect(prior).toMatchObject({
      hub_close_hold: {
        reason: 'identity_missing',
        window_name: 'UI-1',
        missing: ['exit.json'],
        at: 100
      },
      hub_release_first_seen_at: 50,
      prior_window_refused_at: 0,
      prior_window_delayed_at: 300000,
      prior_window_notified_at: 300001
    });
    expect(prior.hub_close_hold?.pane_id).toBeUndefined();
    expect(prior.hub_close_sent_at).toBeUndefined();
  });

  test('records a first reason and reports it as applied', () => {
    const store = createQueueStore();
    const before = store.snapshot(WS).revision;

    const r = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'not_ready:in_progress'
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.admission['UI-1'].reason).toBe('not_ready:in_progress');
  });

  test('no-ops an unchanged reason without bumping the revision', () => {
    const store = createQueueStore();
    store.recordAdmission(WS, { bead_id: 'UI-1', reason: 'not_ready:open' });
    const before = store.snapshot(WS).revision;

    const r = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'not_ready:open'
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('overwrites a different reason for the same bead', () => {
    const store = createQueueStore();
    store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'not_ready:in_progress'
    });

    const r = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'bd_snapshot_failed'
    });

    expect(r.ok).toBe(true);
    expect(r.queue.admission['UI-1'].reason).toBe('bd_snapshot_failed');
  });

  test('drops a queued bead and its badge in one persist', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    store.recordAdmission(WS, { bead_id: 'UI-1', reason: 'not_ready:closed' });
    const before = store.snapshot(WS).revision;

    const r = store.dropFromQueue(WS, { bead_id: 'UI-1' });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual([]);
    expect(r.queue.admission['UI-1']).toBeUndefined();
  });

  test('drops a leftover badge for a bead that is in no lane', () => {
    const store = createQueueStore();
    store.recordAdmission(WS, { bead_id: 'UI-1', reason: 'not_ready:closed' });

    const r = store.dropFromQueue(WS, { bead_id: 'UI-1' });

    expect(r.ok).toBe(true);
    expect(r.queue.admission['UI-1']).toBeUndefined();
  });

  test('no-ops without bumping the revision when there is nothing to drop', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-1' });
    const before = store.snapshot(WS).revision;

    const r = store.dropFromQueue(WS, { bead_id: 'UI-2' });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('records the same reason again after it was cleared', () => {
    const store = createQueueStore();
    store.recordAdmission(WS, { bead_id: 'UI-1', reason: 'spec_missing' });
    store.clearAdmission(WS, 'UI-1');

    const r = store.recordAdmission(WS, {
      bead_id: 'UI-1',
      reason: 'spec_missing'
    });

    expect(r.ok).toBe(true);
    expect(r.queue.admission['UI-1'].reason).toBe('spec_missing');
  });
});

describe('worker/queue-store attempt dismissal (UI-dcw7)', () => {
  /**
   * Seed one attempt with the given status, returning the store it lives in.
   *
   * @param {string} status
   * @param {Partial<import('./queue-store.js').Attempt>} [extra]
   */
  function storeWithAttempt(status, extra = {}) {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1', status, ...extra }
    });
    return store;
  }

  test('stamps dismissed_at and bumps the revision in one persist', () => {
    let writes = 0;
    const store = createQueueStore({
      now: () => 1234,
      fs: /** @type {any} */ ({
        readFileSync: fs.readFileSync,
        mkdirSync: fs.mkdirSync,
        renameSync: fs.renameSync,
        /**
         * @param {string} file
         * @param {string} data
         */
        writeFileSync(file, data) {
          writes += 1;
          fs.writeFileSync(file, data);
        }
      })
    });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1', status: 'failed' }
    });
    writes = 0;

    const r = store.dismissAttempt(WS, {
      attempt_id: 'att-1',
      expected_revision: 1
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(2);
    expect(r.queue.attempts['att-1'].dismissed_at).toBe(1234);
    expect(writes).toBe(1);
  });

  test('dismisses an orphaned attempt too', () => {
    const store = storeWithAttempt('orphaned');

    const r = store.dismissAttempt(WS, {
      attempt_id: 'att-1',
      expected_revision: 1
    });

    expect(r.ok).toBe(true);
    expect(typeof r.queue.attempts['att-1'].dismissed_at).toBe('number');
  });

  test('rejects a non-failed attempt with reason not_dismissable', () => {
    const store = storeWithAttempt('running');

    const r = store.dismissAttempt(WS, {
      attempt_id: 'att-1',
      expected_revision: 1
    });

    expect(r).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'not_dismissable'
    });
    expect(r.queue.revision).toBe(1);
  });

  test('rejects an already-dismissed attempt without bumping the revision', () => {
    const store = storeWithAttempt('failed');
    store.dismissAttempt(WS, { attempt_id: 'att-1', expected_revision: 1 });

    const r = store.dismissAttempt(WS, {
      attempt_id: 'att-1',
      expected_revision: 2
    });

    expect(r).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'already_dismissed'
    });
    expect(r.queue.revision).toBe(2);
  });

  test('rejects an unknown attempt with reason attempt_not_found', () => {
    const store = storeWithAttempt('failed');

    const r = store.dismissAttempt(WS, {
      attempt_id: 'nope',
      expected_revision: 1
    });

    expect(r).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'attempt_not_found'
    });
  });

  test('rejects an inherited-property attempt_id with reason attempt_not_found', () => {
    const store = storeWithAttempt('failed');

    const r = store.dismissAttempt(WS, {
      attempt_id: 'toString',
      expected_revision: 1
    });

    expect(r).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'attempt_not_found'
    });
  });

  test('rejects a stale expected_revision as a conflict carrying no reason', () => {
    const store = storeWithAttempt('failed');

    const r = store.dismissAttempt(WS, {
      attempt_id: 'att-1',
      expected_revision: 0
    });

    expect(r).toMatchObject({ ok: false, conflict: true });
    expect(r.reason).toBeUndefined();
    expect(r.queue.attempts['att-1'].dismissed_at).toBe(null);
  });

  test('round-trips dismissed_at through a cold reload', () => {
    const store = storeWithAttempt('failed');
    store.dismissAttempt(WS, { attempt_id: 'att-1', expected_revision: 1 });

    const reloaded = createQueueStore().snapshot(WS);

    expect(typeof reloaded.attempts['att-1'].dismissed_at).toBe('number');
  });

  test('defaults dismissed_at to null on a record that carries none', () => {
    const store = storeWithAttempt('failed');

    const snap = store.snapshot(WS);

    expect(snap.attempts['att-1'].dismissed_at).toBe(null);
  });
});

describe('worker/queue-store — merge queue (UI-5v7d §1)', () => {
  /**
   * @param {string[]} bead_ids
   */
  function storeWithPrWait(bead_ids) {
    const store = createQueueStore();
    for (const bead_id of bead_ids) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: `att-${bead_id}`, bead_id }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done', finished_at: 1 }
      });
    }
    return store;
  }

  test('enqueues a pr_wait bead at zero consumed rounds', () => {
    const store = storeWithPrWait(['UI-1']);

    const r = store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    expect(r.ok).toBe(true);
    expect(r.queue.merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });

  test('round-trips a required continuation and CAS-binds its decision', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    const token = {
      source_attempt_id: 'att-UI-1',
      source_attempt_digest: 'source',
      observed_queue_revision: store.snapshot(WS).revision,
      preset_id: 'p1',
      preset_revision: 2,
      effective_exec_digest: 'exec'
    };

    store.requireMergeContinuation(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      mismatch: {
        continuation_required: true,
        prior: { runner: 'codex' },
        current: { runner: 'claude' },
        decision_token: token
      }
    });
    const reloaded = createQueueStore();
    const action = reloaded.snapshot(WS).merge_queue[0].continuation_action;
    const decided = reloaded.decideMergeContinuation(WS, {
      expected_revision: reloaded.snapshot(WS).revision,
      bead_id: 'UI-1',
      continuation: 'fresh_current',
      decision_token: /** @type {Record<string, unknown>} */ (
        action?.mismatch.decision_token
      )
    });

    expect(decided.ok).toBe(true);
    expect(
      createQueueStore().snapshot(WS).merge_queue[0].continuation_action
    ).toMatchObject({
      subject_bead_id: 'UI-1',
      continuation: 'fresh_current',
      decision_token: { observed_queue_revision: decided.queue.revision }
    });
  });

  test('rejects a bead that is not in pr_wait', () => {
    const store = createQueueStore();

    const r = store.enqueueMerge(WS, {
      expected_revision: 0,
      entries: [{ bead_id: 'UI-9' }]
    });

    expect(r).toMatchObject({ ok: false, conflict: false });
    expect(r.queue.merge_queue).toEqual([]);
  });

  test('accepts an EXTERNAL row the caller vouches for', () => {
    const store = createQueueStore();

    const r = store.enqueueMerge(WS, {
      expected_revision: 0,
      entries: [{ bead_id: 'UI-9', external: true }]
    });

    expect(r.ok).toBe(true);
    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-9']);
  });

  test('duplicate queuing is a no-op, not a second place in line', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    const r = store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    expect(r.ok).toBe(false);
    expect(r.queue.merge_queue.length).toBe(1);
  });

  test('add-all queues the new rows in one write and skips the queued ones', () => {
    const store = storeWithPrWait(['UI-1', 'UI-2']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    const r = store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });

    expect(r.ok).toBe(true);
    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-1', 'UI-2']);
  });

  test('rejects a stale expected_revision as a conflict without queuing', () => {
    const store = storeWithPrWait(['UI-1']);

    const r = store.enqueueMerge(WS, {
      expected_revision: 0,
      entries: [{ bead_id: 'UI-1' }]
    });

    expect(r).toMatchObject({ ok: false, conflict: true });
    expect(r.queue.merge_queue).toEqual([]);
  });

  test('cancelMerge is CAS-guarded; dequeueMerge (driver-owned) is not', () => {
    const store = storeWithPrWait(['UI-1', 'UI-2']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });

    const stale = store.cancelMerge(WS, {
      expected_revision: 0,
      bead_id: 'UI-1'
    });
    const dequeued = store.dequeueMerge(WS, 'UI-1');

    expect(stale).toMatchObject({ ok: false, conflict: true });
    expect(dequeued.ok).toBe(true);
    expect(dequeued.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-2']);
  });

  test('bumpResolutionRound counts one round and round-trips a cold reload', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    store.bumpResolutionRound(WS, 'UI-1');

    expect(createQueueStore().snapshot(WS).merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 1,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });

  test('leaving pr_wait drops the bead from the merge queue', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    store.removeFromPrWait(WS, { bead_id: 'UI-1' });

    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a queue.json written before the merge queue existed loads as empty', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ revision: 3, pr_wait: [{ bead_id: 'UI-1' }] })
    );

    expect(createQueueStore().snapshot(WS).merge_queue).toEqual([]);
  });

  test('drops an unusable persisted entry and floors a bad round count', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        merge_queue: [
          { bead_id: 'UI-1', resolution_rounds: -2 },
          { resolution_rounds: 1 },
          { bead_id: 'UI-1', resolution_rounds: 5 }
        ]
      })
    );

    expect(createQueueStore().snapshot(WS).merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });

  test('loads a legacy merge entry with explicit null resolution', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        merge_queue: [{ bead_id: 'UI-1', resolution_rounds: 1 }]
      })
    );

    const [entry] = createQueueStore().snapshot(WS).merge_queue;

    expect(entry.resolution).toBe(null);
  });

  test('round-trips a valid resolution wait through a cold load', () => {
    const resolution = {
      attempt_id: 'res-1',
      subject_bead_id: 'UI-subject',
      deadline_at: 1_800_001,
      state: 'yielded',
      yielded_at: 1_800_002,
      settled_at: null,
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch'
    };
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        merge_queue: [{ bead_id: 'UI-1', resolution_rounds: 1, resolution }]
      })
    );

    const [entry] = createQueueStore().snapshot(WS).merge_queue;

    expect(entry.resolution).toEqual(resolution);
  });

  test('preserves malformed resolution as fail-closed evidence', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        merge_queue: [
          {
            bead_id: 'UI-1',
            resolution_rounds: 1,
            rebase_rounds: 0,
            resolution: { state: 'waiting', attempt_id: '' }
          }
        ]
      })
    );

    const [entry] = createQueueStore().snapshot(WS).merge_queue;

    expect(entry.resolution).toEqual({
      state: 'invalid',
      reason: 'resolution_wait_invalid'
    });
  });

  test('binds exact resolution identity to the attempt absolute deadline', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.bumpResolutionRound(WS, 'UI-1');
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-subject',
        status: 'running',
        conflict_resolution: true,
        started_at: 100
      }
    });

    const result = store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-subject',
      attempt_id: 'res-1',
      wait_ms: 1_800_000
    });

    expect(result.ok).toBe(true);
    expect(result.queue.merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 1,
        rebase_rounds: 0,
        resolution: {
          attempt_id: 'res-1',
          subject_bead_id: 'UI-subject',
          deadline_at: 1_800_100,
          state: 'waiting',
          yielded_at: null,
          settled_at: null,
          dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
          base_ref: 'main',
          head_ref: 'feature-branch'
        }
      }
    ]);
  });

  test('prerecords the resolver and wait binding in one revision', () => {
    const store = storeWithPrWait(['UI-root']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-root' }]
    });
    const revision = store.snapshot(WS).revision;

    const result = store.appendResolutionAttempt(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      expected_revision: revision,
      queue_bead_id: 'UI-root',
      subject_bead_id: 'UI-subject',
      wait_ms: 100,
      attempt: {
        attempt_id: 'res-atomic',
        bead_id: 'UI-subject',
        status: 'running',
        conflict_resolution: true,
        started_at: 50
      }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.attempts['res-atomic']).toMatchObject({
      bead_id: 'UI-subject',
      status: 'running'
    });
    expect(result.queue.merge_queue[0].resolution).toEqual({
      attempt_id: 'res-atomic',
      subject_bead_id: 'UI-subject',
      deadline_at: 150,
      state: 'waiting',
      yielded_at: null,
      settled_at: null,
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch'
    });
  });

  test('leaves the prior journal intact when resolution binding cannot persist', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'running',
        conflict_resolution: true,
        started_at: 100
      }
    });
    const before = fs.readFileSync(queueFilePath(WS), 'utf8');
    const failing = createQueueStore({
      fs: /** @type {any} */ ({
        readFileSync: fs.readFileSync,
        mkdirSync: fs.mkdirSync,
        renameSync: fs.renameSync,
        writeFileSync: () => {
          throw new Error('disk full');
        }
      })
    });

    expect(() =>
      failing.bindResolutionWait(WS, {
        dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
        base_ref: 'main',
        head_ref: 'feature-branch',

        bead_id: 'UI-1',
        subject_bead_id: 'UI-1',
        attempt_id: 'res-1',
        wait_ms: 1_800_000
      })
    ).toThrow(/disk full/);

    expect(fs.readFileSync(queueFilePath(WS), 'utf8')).toBe(before);
    expect(failing.snapshot(WS).merge_queue[0].resolution).toBe(null);
  });

  test('yields behind runnable items and enrolls new work before the suffix', () => {
    const store = storeWithPrWait(['UI-1', 'UI-2', 'UI-3', 'UI-4']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }, { bead_id: 'UI-3' }]
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'running',
        conflict_resolution: true,
        started_at: 100
      }
    });
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });

    const yielded = store.yieldResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      yielded_at: 200
    });
    const enrolled = store.enqueueMerge(WS, {
      expected_revision: yielded.queue.revision,
      entries: [{ bead_id: 'UI-4' }]
    });

    expect(enrolled.queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      'UI-2',
      'UI-3',
      'UI-4',
      'UI-1'
    ]);
    expect(enrolled.queue.merge_queue[3].resolution).toMatchObject({
      state: 'yielded',
      yielded_at: 200
    });
  });

  test('promotes ready waits by settlement time after the active item', () => {
    const store = storeWithPrWait(['UI-active', 'UI-1', 'UI-2']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-active' },
        { bead_id: 'UI-1' },
        { bead_id: 'UI-2' }
      ]
    });
    for (const bead_id of ['UI-1', 'UI-2']) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: `res-${bead_id}`,
          bead_id,
          status: 'running',
          conflict_resolution: true,
          started_at: 100
        }
      });
      store.bindResolutionWait(WS, {
        dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
        base_ref: 'main',
        head_ref: 'feature-branch',

        bead_id,
        subject_bead_id: bead_id,
        attempt_id: `res-${bead_id}`,
        wait_ms: 100
      });
      store.yieldResolutionWait(WS, {
        bead_id,
        subject_bead_id: bead_id,
        attempt_id: `res-${bead_id}`,
        yielded_at: 200
      });
    }

    store.settleResolutionWait(WS, {
      bead_id: 'UI-2',
      subject_bead_id: 'UI-2',
      attempt_id: 'res-UI-2',
      settled_at: 300,
      active_bead_id: 'UI-active'
    });
    const promoted = store.settleResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-UI-1',
      settled_at: 250,
      active_bead_id: 'UI-active'
    });
    const duplicate = store.settleResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-UI-1',
      settled_at: 250,
      active_bead_id: 'UI-active'
    });

    expect(promoted.queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      'UI-active',
      'UI-1',
      'UI-2'
    ]);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.queue.revision).toBe(promoted.queue.revision);
  });

  test('consumes a ready round exactly once', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'done',
        conflict_resolution: true,
        started_at: 100
      }
    });
    store.bindResolutionWait(WS, {
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch',

      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    store.settleResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      settled_at: 150,
      active_bead_id: null
    });

    const consumed = store.consumeResolutionWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      charge: 'session'
    });
    const duplicate = store.consumeResolutionWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      charge: 'session'
    });

    expect(consumed.queue.merge_queue[0]).toEqual({
      bead_id: 'UI-1',
      resolution_rounds: 1,
      rebase_rounds: 0,
      resolution: null
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.queue.revision).toBe(consumed.queue.revision);
  });

  /**
   * A queue item whose ready resolution is waiting to be consumed.
   *
   * @param {{ rebase_rounds?: unknown }} [overrides] - Written straight into
   * `queue.json`, so a field can be made absent or nonsense the way a legacy
   * file or a missed creation point would leave it.
   */
  function storeWithReadyResolution(overrides = {}) {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'done',
        conflict_resolution: true,
        started_at: 100
      }
    });
    store.bindResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100,
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: 'feature-branch'
    });
    store.settleResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      settled_at: 150,
      active_bead_id: null
    });
    if (Object.hasOwn(overrides, 'rebase_rounds')) {
      const file = queueFilePath(WS);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.merge_queue[0].rebase_rounds = overrides.rebase_rounds;
      fs.writeFileSync(file, JSON.stringify(raw));
      store.__clearCacheForTest();
    }
    return store;
  }

  test('charges the rebase budget without spending a resolution round', () => {
    const store = storeWithReadyResolution();

    const consumed = store.consumeResolutionWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      charge: 'rebase'
    });

    expect(consumed.queue.merge_queue[0]).toEqual({
      bead_id: 'UI-1',
      resolution_rounds: 0,
      rebase_rounds: 1,
      resolution: null
    });
  });

  test('clears a ready resolution without charging either budget', () => {
    const store = storeWithReadyResolution();

    const consumed = store.consumeResolutionWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      charge: 'none'
    });

    expect(consumed.queue.merge_queue[0]).toEqual({
      bead_id: 'UI-1',
      resolution_rounds: 0,
      rebase_rounds: 0,
      resolution: null
    });
  });

  test('refuses a charge it does not recognize, leaving the binding intact', () => {
    const store = storeWithReadyResolution();

    const consumed = store.consumeResolutionWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      charge: /** @type {any} */ ('rounds')
    });

    expect(consumed.ok).toBe(false);
    expect(consumed.queue.merge_queue[0].resolution).toMatchObject({
      attempt_id: 'res-1',
      state: 'ready'
    });
  });

  test('starts a rebase charge from zero when the stored count is unusable', () => {
    const store = storeWithReadyResolution({ rebase_rounds: 'many' });

    const consumed = store.consumeResolutionWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      charge: 'rebase'
    });

    expect(consumed.queue.merge_queue[0].rebase_rounds).toBe(1);
  });

  test('reads a legacy entry as zero rebase rounds and an unidentified wait', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        merge_queue: [
          {
            bead_id: 'UI-1',
            resolution_rounds: 1,
            resolution: {
              attempt_id: 'res-1',
              subject_bead_id: 'UI-1',
              deadline_at: 100,
              state: 'waiting',
              yielded_at: null,
              settled_at: null
            }
          }
        ]
      })
    );

    const [entry] = createQueueStore().snapshot(WS).merge_queue;

    expect(entry.rebase_rounds).toBe(0);
    expect(entry.resolution).toMatchObject({
      dispatch_head_sha: '',
      base_ref: '',
      head_ref: ''
    });
  });

  test('refuses a bind whose dispatch identity is incomplete', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'running',
        conflict_resolution: true,
        started_at: 100
      }
    });

    const result = store.bindResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100,
      dispatch_head_sha: RESOLUTION_DISPATCH_HEAD,
      base_ref: 'main',
      head_ref: ''
    });

    expect(result.ok).toBe(false);
    expect(result.queue.merge_queue[0].resolution).toBe(null);
  });

  test('refuses a prerecord whose dispatch head is not a commit id', () => {
    const store = storeWithPrWait(['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    const result = store.appendResolutionAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      queue_bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      wait_ms: 100,
      dispatch_head_sha: 'HEAD',
      base_ref: 'main',
      head_ref: 'feature-branch',
      attempt: {
        attempt_id: 'res-atomic',
        bead_id: 'UI-1',
        status: 'running',
        conflict_resolution: true,
        started_at: 50
      }
    });

    expect(result.ok).toBe(false);
    expect(result.queue.attempts['res-atomic']).toBeUndefined();
    expect(result.queue.merge_queue[0].resolution).toBe(null);
  });

  test('gives a newly enqueued entry a zero rebase budget', () => {
    const store = storeWithPrWait(['UI-1']);

    const result = store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    expect(result.queue.merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });

  test('pairs every queue-entry creation point with a zero rebase budget', () => {
    // Direct enrollment adds the tenth site. Either budget may end the object.
    // Normalization and consumption both floor a missed one, so this is about
    // the third guarantee: no creation point drifts apart from the others.
    const source = fs.readFileSync(
      new URL('./queue-store.js', import.meta.url),
      'utf8'
    );

    const created = source.match(
      /resolution_rounds: 0,\n\s*rebase_rounds: 0(?=,|\s*\})/g
    );

    expect(source.match(/resolution_rounds: 0,/g)).toHaveLength(10);
    expect(created).toHaveLength(10);
  });
});

describe('worker/queue-store — manual merge continuation authority', () => {
  function manualStore() {
    const ids = ['authority-1', 'authority-2', 'authority-3'];
    const store = createQueueStore({
      now: () => 123,
      randomUUID: () => /** @type {string} */ (ids.shift())
    });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-UI-1', bead_id: 'UI-1' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-UI-1',
      patch: { status: 'done', finished_at: 1 }
    });
    return store;
  }

  /**
   * @param {string|null} [merged_sha]
   */
  function terminalManualStore(merged_sha = null) {
    const store = createQueueStore({ now: () => 123 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-UI-1',
        bead_id: 'UI-1',
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-UI-1',
      patch: { status: 'done', finished_at: 1 }
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      source_attempt_id: 'att-UI-1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-1',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha
      }
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      terminal: {
        reason: 'review_receipt_stale',
        stage: 'merge_gate',
        failure_key: null,
        evidence: 'receipt is stale',
        log_path: null,
        at: 99
      }
    });
    return store;
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {number} [expected_revision]
   */
  function enqueueManual(
    store,
    expected_revision = store.snapshot(WS).revision
  ) {
    return store.enqueueMergeManual(WS, {
      expected_revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main'
        }
      ]
    });
  }

  test('resumes a needs_human intent at gating with terminal evidence', () => {
    const store = terminalManualStore();

    const result = enqueueManual(store);

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-1']).toMatchObject({
      phase: 'gating',
      terminal_reason: null,
      resumed_terminal: {
        reason: 'review_receipt_stale',
        stage: 'merge_gate',
        evidence: 'receipt is stale',
        at: 99,
        resumed_at: 123
      }
    });
  });

  test('carries the operation id and comment claim through both terminals', () => {
    const store = terminalManualStore();
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      terminal: {
        reason: 'verify_red',
        stage: 'coordinator',
        failure_key: null,
        evidence: null,
        log_path: '/state/repo-operation-logs/op-9.log',
        op_id: 'op-9',
        comment_at: 4242,
        at: 99
      }
    });

    const resumed = enqueueManual(store).queue.completion_intents['UI-1'];
    store.__clearCacheForTest();
    const reloaded = store.snapshot(WS).completion_intents['UI-1'];

    expect(resumed.resumed_terminal).toMatchObject({
      op_id: 'op-9',
      comment_at: 4242,
      resumed_at: 123
    });
    expect(reloaded.resumed_terminal).toMatchObject({
      op_id: 'op-9',
      comment_at: 4242
    });
  });

  test('defaults an operation-less terminal to a null op id and comment claim', () => {
    const store = terminalManualStore();

    const intent = store.snapshot(WS).completion_intents['UI-1'];

    expect(intent.terminal_reason).toMatchObject({
      op_id: null,
      comment_at: null
    });
  });

  test('resumes a merged needs_human intent at cleaning', () => {
    const store = terminalManualStore('c'.repeat(40));

    const result = enqueueManual(store);

    expect(result.queue.completion_intents['UI-1'].phase).toBe('cleaning');
  });

  test('stores a zero rebase budget on a manual merge entry', () => {
    const store = terminalManualStore();

    const result = enqueueManual(store);

    expect(
      result.queue.merge_queue.find((entry) => entry.bead_id === 'UI-1')
    ).toMatchObject({ resolution_rounds: 0, rebase_rounds: 0 });
  });

  test('preserves the completion operation during resume', () => {
    const store = terminalManualStore();
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    const intent = raw.completion_intents['UI-1'];
    intent.active_op = {
      op_id: 'merge-op',
      kind: 'merge_subject',
      failure_key: {
        stage: 'merge_gate',
        reason: 'verify_cmd_failed',
        subject_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        result_digest: 'c'.repeat(64)
      },
      attempt_id: null,
      status: 'prepared'
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    store.__clearCacheForTest();
    const before = store.snapshot(WS).completion_intents['UI-1'];

    const result = enqueueManual(store);
    const resumed = result.queue.completion_intents['UI-1'];

    expect(resumed.active_op).toEqual(before.active_op);
    expect(resumed.subject).toEqual(before.subject);
  });

  test('leaves a non-needs_human intent unchanged on duplicate click', () => {
    const store = terminalManualStore();
    enqueueManual(store);
    const before = store.snapshot(WS).completion_intents['UI-1'];

    const result = enqueueManual(store);

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).completion_intents['UI-1']).toEqual(before);
  });

  test('rejects completion resume with the rest of a stale CAS mutation', () => {
    const store = terminalManualStore();
    const current_revision = store.snapshot(WS).revision;

    const result = enqueueManual(store, current_revision - 1);
    const intent = store.snapshot(WS).completion_intents['UI-1'];

    expect(result).toMatchObject({ ok: false, conflict: true });
    expect(intent.phase).toBe('needs_human');
    expect(intent).not.toHaveProperty('resumed_terminal');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('drops only a malformed resumed terminal during cold load', () => {
    const store = terminalManualStore();
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.completion_intents['UI-1'].resumed_terminal = {
      ...raw.completion_intents['UI-1'].terminal_reason,
      resumed_at: 'not-a-number'
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    store.__clearCacheForTest();

    const intent = store.snapshot(WS).completion_intents['UI-1'];

    expect(intent.phase).toBe('needs_human');
    expect(intent.terminal_reason).toMatchObject({
      reason: 'review_receipt_stale',
      stage: 'merge_gate'
    });
    expect(intent).not.toHaveProperty('resumed_terminal');
  });

  test('records manual authority only with authoritative head and target base', () => {
    const store = manualStore();

    const unreadable = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1', head_sha: null, target_base: null }]
    });
    const queued = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main'
        }
      ]
    });

    expect(unreadable.ok).toBe(false);
    expect(queued.queue.merge_queue[0]).toMatchObject({
      authority: {
        id: 'authority-1',
        source: 'manual',
        granted_at: 123,
        requested_head_sha: 'a'.repeat(40),
        target_base: 'main'
      }
    });
  });

  test('records lane provenance on a manual authority', () => {
    const store = manualStore();

    const queued = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main',
          via: 'lane'
        }
      ]
    });

    expect(queued.queue.merge_queue[0].authority).toEqual({
      id: 'authority-1',
      source: 'manual',
      granted_at: 123,
      requested_head_sha: 'a'.repeat(40),
      target_base: 'main',
      via: 'lane'
    });
  });

  test('records the click arrival time on a manual authority', () => {
    const store = manualStore();

    const queued = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main',
          clicked_at: 100
        }
      ]
    });

    expect(queued.queue.merge_queue[0].authority?.clicked_at).toBe(100);
  });

  test('leaves the click arrival time on a duplicate click that changes nothing', () => {
    const store = manualStore();
    const entry = {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      target_base: 'main'
    };
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ ...entry, clicked_at: 100 }]
    });

    const again = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ ...entry, clicked_at: 200 }]
    });

    expect(again.queue.merge_queue[0].authority?.clicked_at).toBe(100);
  });

  test.each([
    ['moves', 'is held', false, 200],
    ['leaves', 'was submitted again', true, 100]
  ])(
    '%s the click arrival time on a click after a check that never got a seat %s',
    (_verb, _state, superseded, expected) => {
      const store = manualStore();
      const head_sha = 'a'.repeat(40);
      const entry = { bead_id: 'UI-1', head_sha, target_base: 'main' };
      store.enqueueMergeManual(WS, {
        expected_revision: store.snapshot(WS).revision,
        entries: [{ ...entry, clicked_at: 100 }]
      });
      store.ensureRepoOperation(WS, {
        operation_id: 'held',
        attempt_id: 'held',
        repo_id: WS,
        kind: 'verify',
        subjects: [{ bead_id: 'UI-1', merged_sha: head_sha }],
        effective_base_sha: 'b'.repeat(40),
        target_base: 'main',
        target_sha: head_sha,
        verify_head_sha: head_sha,
        verify_stage: 'pre_merge',
        script_mode: '100755',
        script_blob_sha: 'c'.repeat(40)
      });
      store.startRepoOperation(WS, {
        operation_id: 'held',
        attempt_id: 'held',
        process_identity: { pid: 2, pgid: 2, started_at: 2 },
        log_path: '/tmp/held.log'
      });
      store.holdRepoOperationForSeat(WS, {
        operation_id: 'held',
        attempt_id: 'held',
        log_digest: null,
        finished_at: 150
      });
      if (superseded) {
        store.supersedeRepoOperation(WS, {
          operation_id: 'held',
          successor_id: 'again'
        });
      }

      store.enqueueMergeManual(WS, {
        expected_revision: store.snapshot(WS).revision,
        entries: [{ ...entry, clicked_at: 200 }]
      });

      expect(store.snapshot(WS).merge_queue[0].authority).toMatchObject({
        id: 'authority-1',
        clicked_at: expected
      });
    }
  );

  test('keeps the click arrival time across a reload', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main',
          clicked_at: 100
        }
      ]
    });

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.merge_queue[0].authority?.clicked_at).toBe(100);
  });

  test('keeps lane provenance across a reload', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main',
          via: 'lane'
        }
      ]
    });

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.merge_queue[0].authority?.via).toBe('lane');
  });

  test('omits via entirely for an authority granted by a click', () => {
    const store = manualStore();
    enqueueManual(store);

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.merge_queue[0].authority).not.toHaveProperty('via');
  });

  test('drops an unrecognized via value on load', () => {
    const store = manualStore();
    enqueueManual(store);
    const persisted = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    persisted.merge_queue[0].authority.via = 'not-a-lane';
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(persisted));

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.merge_queue[0].authority).not.toHaveProperty('via');
  });

  test('keeps manual authority when auto merge turns off', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main'
        }
      ]
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: false,
      clear_waiting: true
    });

    expect(store.snapshot(WS).merge_queue[0].authority?.source).toBe('manual');
  });

  test('settles a running review session in the cancel write itself', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main'
        }
      ]
    });
    store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review:1',
      patch: {
        bead_id: 'UI-1',
        kind: 'review_session',
        status: 'running',
        authority_id: 'authority-1',
        head_sha: 'a'.repeat(40)
      }
    });

    const cancelled = store.cancelMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-1'
    });

    // One write commits the authority reclaim AND the attempt terminal
    // (UI-d7fy §5.6); the process stop is the caller's, afterwards.
    expect(cancelled.ok).toBe(true);
    expect(cancelled.cancelled_attempt_ids).toEqual(['review:1']);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).attempts['review:1']).toMatchObject({
      status: 'failed',
      cause: 'cancelled'
    });
  });

  test('records automatic source when the auto enroller queues a row', () => {
    const store = manualStore();

    const r = store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: 'a'.repeat(40),
          target_base: 'main'
        }
      ],
      present_ids: ['UI-1']
    });

    expect(r.queue.merge_queue[0].authority).toMatchObject({
      source: 'automatic',
      requested_head_sha: 'a'.repeat(40),
      target_base: 'main'
    });
  });

  test('reuses the nonterminal authority on a duplicate manual click', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });

    const dup = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'b'.repeat(40), target_base: 'main' }
      ]
    });

    expect(dup.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue[0].authority?.id).toBe('authority-1');
  });

  test('drops the gate hold when a click issues a fresh authority', () => {
    const store = manualStore();
    store.enqueueMergeAuto(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      present_ids: ['UI-1']
    });
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'review_receipt_missing', head_sha: 'a'.repeat(40) },
      at: 5
    });

    const reclick = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'c'.repeat(40), target_base: 'main' }
      ]
    });

    expect(reclick.ok).toBe(true);
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      authority: { source: 'manual', requested_head_sha: 'c'.repeat(40) }
    });
    expect(store.snapshot(WS).merge_queue[0].hold).toBeUndefined();
  });

  test('attaches a fresh manual authority to a legacy authority-less entry', () => {
    const store = manualStore();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    expect(store.snapshot(WS).merge_queue[0].authority).toBeUndefined();

    const reclick = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });

    expect(reclick.ok).toBe(true);
    expect(store.snapshot(WS).merge_queue[0].authority?.source).toBe('manual');
  });

  test('commits the review-session attempt in the authority write itself', () => {
    const store = manualStore();
    const before = store.snapshot(WS).revision;

    const clicked = store.enqueueMergeManual(WS, {
      expected_revision: before,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      review_session: { attempt_id: 'review:1', session_source: 'resume' }
    });

    // ONE write (UI-d7fy §5.2): the authority and the attempt are one decision.
    expect(clicked.ok).toBe(true);
    expect(clicked.review_session_registered).toBe(true);
    expect(store.snapshot(WS).revision).toBe(before + 1);
    expect(store.snapshot(WS).attempts['review:1']).toMatchObject({
      bead_id: 'UI-1',
      kind: 'review_session',
      origin: 'click',
      status: 'pending',
      authority_id: 'authority-1',
      head_sha: 'a'.repeat(40),
      continuation_mode: 'session'
    });
  });

  test('registers no attempt when a review session is already in flight', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      review_session: { attempt_id: 'review:1', session_source: 'resume' }
    });

    const again = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      review_session: { attempt_id: 'review:2', session_source: 'fresh' }
    });

    expect(again.review_session_registered).toBe(false);
    expect(store.snapshot(WS).attempts['review:2']).toBeUndefined();
    expect(store.snapshot(WS).merge_queue[0].authority?.id).toBe('authority-1');
  });

  test("mints a fresh authority when this bead's last review session failed", () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      review_session: { attempt_id: 'review:1', session_source: 'resume' }
    });
    store.settleReviewSession(WS, {
      attempt_id: 'review:1',
      outcome: 'failed',
      cause: 'receipt_not_current',
      hold_reason: 'review_receipt_stale',
      at: 300
    });

    const reclick = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'c'.repeat(40), target_base: 'main' }
      ]
    });

    expect(reclick.ok).toBe(true);
    expect(store.snapshot(WS).merge_queue[0].authority).toMatchObject({
      id: 'authority-2',
      source: 'manual',
      requested_head_sha: 'c'.repeat(40)
    });
  });

  test('reuses the authority after a review session that succeeded', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      review_session: { attempt_id: 'review:1', session_source: 'resume' }
    });
    store.settleReviewSession(WS, {
      attempt_id: 'review:1',
      outcome: 'current',
      final_head_sha: 'a'.repeat(40),
      at: 300
    });

    const reclick = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });

    expect(reclick.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue[0].authority?.id).toBe('authority-1');
  });

  test('rebinds the authority to the final head when the receipt is current', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      review_session: { attempt_id: 'review:1', session_source: 'resume' }
    });
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'review_receipt_missing', head_sha: 'a'.repeat(40) },
      at: 5
    });

    const settled = store.settleReviewSession(WS, {
      attempt_id: 'review:1',
      outcome: 'current',
      final_head_sha: 'b'.repeat(40),
      at: 900
    });

    expect(settled.ok).toBe(true);
    expect(store.snapshot(WS).attempts['review:1']).toMatchObject({
      status: 'done',
      finished_at: 900
    });
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      authority: { id: 'authority-1', requested_head_sha: 'b'.repeat(40) }
    });
    expect(store.snapshot(WS).merge_queue[0].hold).toBeUndefined();
  });

  test('writes nothing when the settle arrives after the authority is gone', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ],
      review_session: { attempt_id: 'review:1', session_source: 'resume' }
    });
    store.cancelMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-1'
    });
    const revision = store.snapshot(WS).revision;

    const settled = store.settleReviewSession(WS, {
      attempt_id: 'review:1',
      outcome: 'current',
      final_head_sha: 'b'.repeat(40)
    });

    expect(settled).toMatchObject({ ok: false, reason: 'binding_gone' });
    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('persists authority and its gate hold across a cold reload', () => {
    const store = manualStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'review_receipt_stale', head_sha: 'b'.repeat(40) },
      at: 7
    });

    store.__clearCacheForTest();

    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      authority: { id: 'authority-1', source: 'manual' },
      hold: {
        reason: 'review_receipt_stale',
        head_sha: 'b'.repeat(40),
        since: 7
      }
    });
  });
});

describe('worker/queue-store — merge queue lane coupling (UI-5v7d)', () => {
  test('re-entering pr_wait keeps the queue entry and its consumed rounds', () => {
    // The scheduler's `moveToPrWait` is how a finished conflict-resolution
    // attempt lands, and the driver is waiting on exactly that item — its lane
    // dedupe must not cancel the pending re-merge.
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      patch: { status: 'done' }
    });
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.bumpResolutionRound(WS, 'UI-1');
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        conflict_resolution: true
      }
    });

    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      patch: { status: 'done' }
    });

    expect(store.snapshot(WS).merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 1,
        rebase_rounds: 0,
        resolution: null
      }
    ]);
  });

  test('a re-entering item keeps its position instead of jumping the queue', () => {
    const store = createQueueStore();
    for (const bead_id of ['UI-1', 'UI-2']) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: `att-${bead_id}`, bead_id }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done' }
      });
    }
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });

    store.moveToPrWait(WS, {
      bead_id: 'UI-2',
      attempt_id: 'att-UI-2',
      patch: { status: 'done' }
    });

    expect(store.snapshot(WS).merge_queue.map((e) => e.bead_id)).toEqual([
      'UI-1',
      'UI-2'
    ]);
  });

  test('bulk cancel drops every waiting item but the kept one, in one write', () => {
    const store = createQueueStore();
    for (const bead_id of ['UI-1', 'UI-2', 'UI-3']) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: `att-${bead_id}`, bead_id }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done' }
      });
    }
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }, { bead_id: 'UI-3' }]
    });
    const rev = store.snapshot(WS).revision;

    const r = store.cancelMerge(WS, {
      expected_revision: rev,
      all: true,
      keep: 'UI-1'
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(rev + 1);
    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });
});

describe('worker/queue-store — 자동 머지 durable 상태 (UI-yk55 §2/§3)', () => {
  /**
   * @param {any} store
   * @param {string[]} bead_ids
   */
  function park(store, bead_ids) {
    for (const bead_id of bead_ids) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: `att-${bead_id}`, bead_id }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done' }
      });
    }
  }

  test('defaults auto_merge off with no exclusions', () => {
    const store = createQueueStore();

    const q = store.snapshot(WS);

    expect(q.auto_merge).toBe(false);
    expect(q.auto_merge_skips).toEqual({});
  });

  test('loads a legacy queue.json that has neither key', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ revision: 4, pr_wait: [{ bead_id: 'UI-1' }] })
    );

    const q = createQueueStore().snapshot(WS);

    expect(q.auto_merge).toBe(false);
    expect(q.auto_merge_skips).toEqual({});
    expect(q.pr_wait.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-1'
    ]);
  });

  test('honors a persisted auto_merge across a cold load, unlike auto_advance', () => {
    const a = createQueueStore();
    a.toggleAutoMerge(WS, { expected_revision: 0, on: true });
    a.setAutoAdvance(WS, true);

    const q = createQueueStore().snapshot(WS);

    // The merge toggle survives the restart a merge itself causes; the session
    // toggle deliberately does not.
    expect(q.auto_merge).toBe(true);
    expect(q.auto_advance).toBe(false);
  });

  test('drops an exclusion record that names no head SHA', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 1,
        auto_merge_skips: {
          'UI-1': { reason: 'refused' },
          'UI-2': { head_sha: 'abc', reason: 'refused', at: 5 }
        }
      })
    );

    const q = createQueueStore().snapshot(WS);

    expect(Object.keys(q.auto_merge_skips)).toEqual(['UI-2']);
  });

  test('refuses the toggle on a stale revision', () => {
    const store = createQueueStore();

    const r = store.toggleAutoMerge(WS, { expected_revision: 99, on: true });

    expect(r.conflict).toBe(true);
    expect(store.snapshot(WS).auto_merge).toBe(false);
  });

  test('records the exclusion and dequeues in ONE revision', () => {
    const store = createQueueStore();
    park(store, ['UI-1', 'UI-2']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });
    const rev = store.snapshot(WS).revision;

    const r = store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      reason: 'resolution_round_cap'
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(rev + 1);
    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-2']);
    expect(r.queue.auto_merge_skips['UI-1']).toMatchObject({
      head_sha: 'a'.repeat(40),
      reason: 'resolution_round_cap'
    });
  });

  test('leaving pr_wait drops the exclusion with the row', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      reason: 'refused'
    });

    store.removeFromPrWait(WS, { bead_id: 'UI-1' });

    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
  });

  test('a manual [머지] clears the exclusion even when the row is already queued', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      reason: 'refused'
    });
    // Back in line by hand, then excluded again while queued.
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      reason: 'refused'
    });
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    const r = store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });

    expect(store.snapshot(WS).auto_merge_skips).toEqual({});
    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('turning the toggle OFF empties the waiting queue in the same write', () => {
    const store = createQueueStore();
    park(store, ['UI-1', 'UI-2']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const rev = store.snapshot(WS).revision;

    const r = store.toggleAutoMerge(WS, {
      expected_revision: rev,
      on: false,
      clear_waiting: true,
      keep: 'UI-1'
    });

    // Two writes would leave a restart in between with the flag off and the
    // queue full — the boot driver would merge what a stop click just cancelled.
    expect(r.queue.revision).toBe(rev + 1);
    expect(r.queue.auto_merge).toBe(false);
    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-1']);
  });

  test('auto enrolment passes over a row excluded at the SAME head', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      reason: 'refused'
    });

    const r = store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', head_sha: 'a'.repeat(40) }],
      present_ids: ['UI-1']
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('a moved head clears the exclusion and enrolls the row', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      reason: 'refused'
    });

    const r = store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', head_sha: 'b'.repeat(40) }],
      present_ids: ['UI-1']
    });

    expect(r.ok).toBe(true);
    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-1']);
    expect(r.queue.auto_merge_skips).toEqual({});
  });

  test('prunes exclusions whose row is no longer in the lane at all', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: 'a'.repeat(40),
      reason: 'refused'
    });

    // An EXTERNAL row that vanished leaves no lane mutation behind, so this
    // scan is the only reclaim path (§3.2.1).
    const r = store.enqueueMergeAuto(WS, { entries: [], present_ids: [] });

    expect(r.ok).toBe(true);
    expect(r.queue.auto_merge_skips).toEqual({});
  });

  test('an auto pass with nothing to enroll or prune writes nothing', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    const rev = store.snapshot(WS).revision;

    const r = store.enqueueMergeAuto(WS, {
      entries: [],
      present_ids: ['UI-1']
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(rev);
  });

  test('auto enrolment honours the CAS when the caller passes a revision', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);

    const r = store.enqueueMergeAuto(WS, {
      expected_revision: 99,
      entries: [{ bead_id: 'UI-1', head_sha: 'a'.repeat(40) }],
      present_ids: ['UI-1']
    });

    expect(r.conflict).toBe(true);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('enrols an EXTERNAL row the durable lane cannot vouch for', () => {
    const store = createQueueStore();

    const r = store.enqueueMergeAuto(WS, {
      entries: [
        { bead_id: 'UI-9', external: true, head_sha: 'a'.repeat(40) },
        { bead_id: 'UI-8', head_sha: 'a'.repeat(40) }
      ],
      present_ids: ['UI-9']
    });

    expect(r.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-9']);
  });

  // UI-wwby §2 — the store is the LAST gate on lane exclusivity. The incident
  // is exactly this shape: `moveToDone` empties the merge queue, a stale
  // external registry row vouches for the same bead a moment later, and the
  // done bead retakes the head it can never leave.
  test('refuses an EXTERNAL entry for a bead already in done', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    store.moveToDone(WS, { bead_id: 'UI-1' });

    const r = store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', external: true, head_sha: 'a'.repeat(40) }],
      present_ids: ['UI-1']
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('refuses an EXTERNAL entry for a bead already in the waiting queue', () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-1'
    });

    const r = store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', external: true, head_sha: 'a'.repeat(40) }],
      present_ids: ['UI-1']
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('the manual [머지] path obeys the same lane exclusivity', () => {
    const store = createQueueStore();
    park(store, ['UI-1']);
    store.moveToDone(WS, { bead_id: 'UI-1' });
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-2'
    });

    const r = store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: 'UI-1', external: true },
        { bead_id: 'UI-2', external: true }
      ]
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('advances cleanup through the canonical cursor sequence', () => {
    const store = createQueueStore();
    park(store, ['UI-cursor']);

    for (const cursor of [
      'base_containment',
      'repo_operations',
      'post_merge_jobs',
      'branch_cleanup',
      'parent_close'
    ]) {
      const result = store.setCleanupCursor(WS, {
        bead_id: 'UI-cursor',
        cursor,
        merge_sha: 'a'.repeat(40)
      });
      expect(result.ok).toBe(true);
    }

    expect(store.snapshot(WS).pr_wait[0]).toMatchObject({
      cleanup_cursor: 'parent_close',
      merge_sha: 'a'.repeat(40)
    });
  });

  test('rejects skipped and retired cleanup cursor steps', () => {
    const store = createQueueStore();
    park(store, ['UI-cursor']);

    const skipped = store.setCleanupCursor(WS, {
      bead_id: 'UI-cursor',
      cursor: 'branch_cleanup'
    });
    const retired = store.setCleanupCursor(WS, {
      bead_id: 'UI-cursor',
      cursor: 'post_merge_verify'
    });

    expect(skipped.ok).toBe(false);
    expect(retired.ok).toBe(false);
    expect(store.snapshot(WS).pr_wait[0].cleanup_cursor).toBeNull();
  });

  test('rejects the retired child_sweep cursor step', () => {
    const store = createQueueStore();
    park(store, ['UI-cursor']);
    store.setCleanupCursor(WS, {
      bead_id: 'UI-cursor',
      cursor: 'base_containment'
    });

    const result = store.setCleanupCursor(WS, {
      bead_id: 'UI-cursor',
      cursor: 'child_sweep'
    });

    expect(result.ok).toBe(false);
  });
});

describe('worker/queue-store — legacy migration stamp (master spec §11)', () => {
  const SUBJECT = 'a'.repeat(40);

  /**
   * @param {any} store
   * @param {string[]} bead_ids
   */
  function park(store, bead_ids) {
    for (const bead_id of bead_ids) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: `att-${bead_id}`, bead_id }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done' }
      });
    }
  }

  /**
   * @param {Partial<Record<string, unknown>>} [overrides]
   */
  function migrationInput(overrides = {}) {
    return {
      version: 1,
      at: 1000,
      results: {
        'UI-mig': {
          bead_id: 'UI-mig',
          from_step: 'deploy',
          from_reason: 'deploy_failed',
          subject_sha: SUBJECT,
          subject_source: 'merge_sha',
          target_base: 'main',
          disposition: 'new_deploy_operation',
          reason: null,
          evidence: null,
          at: 1000
        }
      },
      ...overrides
    };
  }

  test('defaults to an unmigrated workspace', () => {
    const store = createQueueStore();

    expect(store.snapshot(WS).repo_operation_migration).toBeNull();
  });

  test('stores the result and its schema version', () => {
    const store = createQueueStore();

    const result = store.recordRepoOperationMigration(WS, migrationInput());

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).repo_operation_migration).toMatchObject({
      version: 1,
      results: { 'UI-mig': { disposition: 'new_deploy_operation' } }
    });
  });

  test('retires the legacy failure records it converted in the same write', () => {
    const store = createQueueStore();
    park(store, ['UI-mig']);
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-mig',
      step: 'deploy',
      reason: 'deploy_failed'
    });
    const before = store.snapshot(WS).revision;

    store.recordRepoOperationMigration(
      WS,
      migrationInput({ retire: ['UI-mig'] })
    );

    expect(store.snapshot(WS).cleanup_failed['UI-mig']).toBeUndefined();
    expect(store.snapshot(WS).revision).toBe(before + 1);
  });

  test('pins the canonical subject SHA on the converted row', () => {
    const store = createQueueStore();
    park(store, ['UI-mig']);

    store.recordRepoOperationMigration(
      WS,
      migrationInput({
        rows: [
          {
            bead_id: 'UI-mig',
            merge_sha: SUBJECT,
            cursor: 'base_containment'
          }
        ]
      })
    );

    expect(store.snapshot(WS).pr_wait[0]).toMatchObject({
      merge_sha: SUBJECT,
      cleanup_cursor: 'base_containment'
    });
  });

  test('keeps a row that already entered the lane on its own cursor', () => {
    const store = createQueueStore();
    park(store, ['UI-mig']);
    store.setCleanupCursor(WS, {
      bead_id: 'UI-mig',
      cursor: 'base_containment'
    });
    store.setCleanupCursor(WS, {
      bead_id: 'UI-mig',
      cursor: 'repo_operations'
    });

    store.recordRepoOperationMigration(
      WS,
      migrationInput({
        rows: [
          { bead_id: 'UI-mig', merge_sha: SUBJECT, cursor: 'base_containment' }
        ]
      })
    );

    expect(store.snapshot(WS).pr_wait[0].cleanup_cursor).toBe(
      'repo_operations'
    );
  });

  test('rejects a second stamp at the same schema version', () => {
    const store = createQueueStore();
    store.recordRepoOperationMigration(WS, migrationInput());

    const again = store.recordRepoOperationMigration(
      WS,
      migrationInput({ at: 2000, results: {} })
    );

    expect(again.ok).toBe(false);
    expect(store.snapshot(WS).repo_operation_migration).toMatchObject({
      at: 1000
    });
  });

  test('rejects a stamp without a readable result entry', () => {
    const store = createQueueStore();

    const result = store.recordRepoOperationMigration(
      WS,
      migrationInput({ results: { 'UI-mig': { from_step: 'deploy' } } })
    );

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).repo_operation_migration).toBeNull();
  });

  test('reads a damaged stored stamp as never migrated', () => {
    const file = queueFilePath(WS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ revision: 3, repo_operation_migration: { version: 0 } })
    );

    const store = createQueueStore();

    expect(store.snapshot(WS).repo_operation_migration).toBeNull();
  });

  test('survives a reload of the persisted stamp', () => {
    const first = createQueueStore();
    first.recordRepoOperationMigration(WS, migrationInput());

    const reloaded = createQueueStore();

    expect(reloaded.snapshot(WS).repo_operation_migration).toMatchObject({
      version: 1,
      results: { 'UI-mig': { subject_sha: SUBJECT } }
    });
  });
});

describe('worker/queue-store — 직렬 레인 스키마 (UI-04vo seam A)', () => {
  test('defaults to one empty fixed serial lane', () => {
    const store = createQueueStore();

    const q = store.snapshot(WS);

    expect(q.serial_lane_count).toBe(1);
    expect(q.serial_lanes).toEqual([{ id: 's1', entries: [] }]);
  });

  test('normalizes stored serial lanes onto the stored count with fixed ids', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.serial_lane_count = 3;
    raw.serial_lanes = [{ id: 's2', entries: [{ bead_id: 'B', added_at: 1 }] }];
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.serial_lane_count).toBe(3);
    expect(loaded.serial_lanes.map((l) => l.id)).toEqual(['s1', 's2', 's3']);
    expect(loaded.serial_lanes[1].entries.map((e) => e.bead_id)).toEqual(['B']);
    expect(loaded.serial_lanes[0].entries).toEqual([]);
    expect(loaded.serial_lanes[2].entries).toEqual([]);
  });

  test('falls back to the default count when the stored value is unusable', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.serial_lane_count = 9;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.serial_lane_count).toBe(1);
    expect(loaded.serial_lanes).toHaveLength(1);
  });

  test('drops pr_wait_holds_slot on load instead of round-tripping it', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.pr_wait_holds_slot = true;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect('pr_wait_holds_slot' in loaded).toBe(false);
  });

  test('enforces single membership across parallel and serial lanes on load', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.queue = [
      { bead_id: 'A', added_at: 1 },
      { bead_id: 'B', added_at: 2 }
    ];
    raw.serial_lane_count = 2;
    raw.serial_lanes = [
      {
        id: 's1',
        entries: [
          { bead_id: 'B', added_at: 3 },
          { bead_id: 'C', added_at: 4 }
        ]
      },
      {
        id: 's2',
        entries: [
          { bead_id: 'C', added_at: 5 },
          { bead_id: 'D', added_at: 6 }
        ]
      }
    ];
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.queue.map((e) => e.bead_id)).toEqual(['A', 'B']);
    expect(loaded.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual(['C']);
    expect(loaded.serial_lanes[1].entries.map((e) => e.bead_id)).toEqual(['D']);
  });

  test('returns entries of lanes beyond the stored count to the parallel tail', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.serial_lane_count = 1;
    raw.serial_lanes = [
      { id: 's1', entries: [{ bead_id: 'B', added_at: 1 }] },
      { id: 's3', entries: [{ bead_id: 'X', added_at: 2 }] }
    ];
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.serial_lanes).toHaveLength(1);
    expect(loaded.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual(['B']);
    expect(loaded.queue.map((e) => e.bead_id)).toEqual(['A', 'X']);
  });

  test('place moves a bead into a serial lane and out of its origin lane', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });

    const r = store.place(WS, {
      expected_revision: 1,
      bead_id: 'A',
      lane: 's1'
    });

    expect(r.ok).toBe(true);
    expect(r.queue.queue).toEqual([]);
    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'A'
    ]);
  });

  test('place without a lane lands in the parallel lane', () => {
    const store = createQueueStore();

    const r = store.place(WS, { expected_revision: 0, bead_id: 'A' });

    expect(r.ok).toBe(true);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['A']);
    expect(r.queue.serial_lanes.every((l) => l.entries.length === 0)).toBe(
      true
    );
  });

  test('place inserts at an index inside a serial lane', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A', lane: 's1' });
    store.place(WS, { expected_revision: 1, bead_id: 'B', lane: 's1' });

    const r = store.place(WS, {
      expected_revision: 2,
      bead_id: 'C',
      lane: 's1',
      index: 1
    });

    expect(r.ok).toBe(true);
    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'A',
      'C',
      'B'
    ]);
  });

  test('place rejects an unknown lane and a lane beyond the configured count', () => {
    const store = createQueueStore();

    const unknown = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 'nope'
    });
    const beyond = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's3'
    });

    expect(unknown.ok).toBe(false);
    expect(unknown.conflict).toBe(false);
    expect(beyond.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(0);
  });

  test('reorder reorders within a serial lane', () => {
    const store = createQueueStore();
    store.setSerialLaneCount(WS, { expected_revision: 0, count: 2 });
    store.place(WS, { expected_revision: 1, bead_id: 'A', lane: 's2' });
    store.place(WS, { expected_revision: 2, bead_id: 'B', lane: 's2' });
    store.place(WS, { expected_revision: 3, bead_id: 'C', lane: 's2' });

    const r = store.reorder(WS, {
      expected_revision: 4,
      bead_id: 'C',
      lane: 's2',
      to_index: 0
    });

    expect(r.ok).toBe(true);
    expect(r.queue.serial_lanes[1].entries.map((e) => e.bead_id)).toEqual([
      'C',
      'A',
      'B'
    ]);
  });

  test('reorder rejects a bead absent from the target lane', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });

    const r = store.reorder(WS, {
      expected_revision: 1,
      bead_id: 'A',
      lane: 's1',
      to_index: 0
    });

    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(false);
    expect(store.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(['A']);
  });

  test('setSerialLaneCount grows the lane set with empty lanes', () => {
    const store = createQueueStore();

    const r = store.setSerialLaneCount(WS, { expected_revision: 0, count: 4 });

    expect(r.ok).toBe(true);
    expect(r.queue.serial_lane_count).toBe(4);
    expect(r.queue.serial_lanes.map((l) => l.id)).toEqual([
      's1',
      's2',
      's3',
      's4'
    ]);
    expect(createQueueStore().load(WS).serial_lane_count).toBe(4);
  });

  test('setSerialLaneCount returns truncated waiting entries to the parallel tail', () => {
    const store = createQueueStore();
    store.setSerialLaneCount(WS, { expected_revision: 0, count: 2 });
    store.place(WS, { expected_revision: 1, bead_id: 'A' });
    store.place(WS, { expected_revision: 2, bead_id: 'X', lane: 's2' });
    store.place(WS, { expected_revision: 3, bead_id: 'Y', lane: 's2' });

    const r = store.setSerialLaneCount(WS, { expected_revision: 4, count: 1 });

    expect(r.ok).toBe(true);
    expect(r.queue.serial_lanes).toHaveLength(1);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['A', 'X', 'Y']);
  });

  test('setSerialLaneCount rejects values outside 1..5 and non-integers', () => {
    const store = createQueueStore();

    const zero = store.setSerialLaneCount(WS, {
      expected_revision: 0,
      count: 0
    });
    const six = store.setSerialLaneCount(WS, {
      expected_revision: 0,
      count: 6
    });
    const frac = store.setSerialLaneCount(WS, {
      expected_revision: 0,
      count: 2.5
    });

    expect(zero.ok).toBe(false);
    expect(six.ok).toBe(false);
    expect(frac.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(0);
  });

  test('retires the setPrWaitHoldsSlot mutator', () => {
    const store = createQueueStore();

    expect('setPrWaitHoldsSlot' in store).toBe(false);
  });

  test('makeAttempt normalizes serial_lane_id and keeps legacy worker_serial round-trip', () => {
    const laned = makeAttempt({
      attempt_id: 'a1',
      bead_id: 'UI-a',
      serial_lane_id: 's2'
    });
    const legacy = makeAttempt({
      attempt_id: 'a2',
      bead_id: 'UI-b',
      worker_serial: true
    });
    const malformed = makeAttempt({
      attempt_id: 'a3',
      bead_id: 'UI-c',
      serial_lane_id: /** @type {any} */ (7)
    });

    expect(laned.serial_lane_id).toBe('s2');
    expect(legacy.serial_lane_id).toBeNull();
    expect(legacy.worker_serial).toBe(true);
    expect(malformed.serial_lane_id).toBeNull();
  });

  test('settles a legacy in-progress worker_serial attempt as a lane-less attempt on load', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'SEED' });
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.attempts = {
      legacy: {
        attempt_id: 'legacy',
        bead_id: 'UI-legacy',
        status: 'running',
        worker_serial: true
      }
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.attempts.legacy.serial_lane_id).toBeNull();
    expect(loaded.attempts.legacy.worker_serial).toBe(true);
  });
});

describe('worker/queue-store — blocks topological 보정 (UI-04vo seam C)', () => {
  test('keeps an order that already satisfies its blocks edges', () => {
    const result = orderLaneByBlocks(
      ['A', 'B', 'C'],
      [{ blocker: 'A', blockee: 'B' }]
    );

    expect(result.order).toEqual(['A', 'B', 'C']);
    expect(result.corrections).toEqual([]);
    expect(result.cycle).toBe(false);
  });

  test('moves a blockee after its blocker and records the correction', () => {
    const result = orderLaneByBlocks(
      ['B', 'A', 'C'],
      [{ blocker: 'A', blockee: 'B' }]
    );

    expect(result.order).toEqual(['A', 'B', 'C']);
    expect(result.corrections).toEqual([{ bead_id: 'B', after: 'A' }]);
    expect(result.cycle).toBe(false);
  });

  test('breaks ties by user order across independent chains', () => {
    const result = orderLaneByBlocks(
      ['D', 'B', 'A', 'C'],
      [
        { blocker: 'A', blockee: 'B' },
        { blocker: 'C', blockee: 'D' }
      ]
    );

    expect(result.order).toEqual(['A', 'B', 'C', 'D']);
    expect(result.corrections).toEqual([
      { bead_id: 'B', after: 'A' },
      { bead_id: 'D', after: 'C' }
    ]);
  });

  test('ignores edges that reference ids outside the lane', () => {
    const result = orderLaneByBlocks(
      ['B', 'A'],
      [
        { blocker: 'X', blockee: 'B' },
        { blocker: 'A', blockee: 'Y' }
      ]
    );

    expect(result.order).toEqual(['B', 'A']);
    expect(result.corrections).toEqual([]);
    expect(result.cycle).toBe(false);
  });

  test('returns the input order untouched and flags a cycle', () => {
    const result = orderLaneByBlocks(
      ['A', 'B', 'C'],
      [
        { blocker: 'A', blockee: 'B' },
        { blocker: 'B', blockee: 'A' }
      ]
    );

    expect(result.order).toEqual(['A', 'B', 'C']);
    expect(result.corrections).toEqual([]);
    expect(result.cycle).toBe(true);
  });

  test('is recomputable purely from order and edges without mutating inputs', () => {
    const order = ['B', 'A'];
    const edges = [{ blocker: 'A', blockee: 'B' }];

    const first = orderLaneByBlocks(order, edges);
    const second = orderLaneByBlocks(order, edges);

    expect(first).toEqual(second);
    expect(order).toEqual(['B', 'A']);
    expect(edges).toEqual([{ blocker: 'A', blockee: 'B' }]);
  });

  test('recalibrates an existing lane after a dependency edge is added', () => {
    const store = createQueueStore();
    let revision = store.place(WS, {
      expected_revision: 0,
      bead_id: 'B',
      lane: 's1'
    }).queue.revision;
    revision = store.place(WS, {
      expected_revision: revision,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;

    const result = store.recalibrateSerialLane(WS, {
      lane: 's1',
      blocks_edges: [{ blocker: 'A', blockee: 'B' }]
    });

    expect(result.changed).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'A',
      'B'
    ]);
  });

  test('keeps the revision when recalibration changes no order', () => {
    const store = createQueueStore();
    let revision = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    revision = store.place(WS, {
      expected_revision: revision,
      bead_id: 'B',
      lane: 's1'
    }).queue.revision;

    const result = store.recalibrateSerialLane(WS, {
      lane: 's1',
      blocks_edges: [{ blocker: 'A', blockee: 'B' }]
    });

    expect(result.changed).toBe(false);
    expect(result.queue.revision).toBe(revision);
  });

  test('keeps the order and reports a recalibration cycle', () => {
    const store = createQueueStore();
    let revision = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    revision = store.place(WS, {
      expected_revision: revision,
      bead_id: 'B',
      lane: 's1'
    }).queue.revision;

    const result = store.recalibrateSerialLane(WS, {
      lane: 's1',
      blocks_edges: [
        { blocker: 'A', blockee: 'B' },
        { blocker: 'B', blockee: 'A' }
      ]
    });

    expect(result.cycle).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.queue.revision).toBe(revision);
    expect(result.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'A',
      'B'
    ]);
  });
});

describe('worker/queue-store — 분석 제출 단일 CAS (UI-04vo seam J)', () => {
  test('moves every submitted bead into the target lane in one revision', () => {
    const store = createQueueStore();
    store.setSerialLaneCount(WS, { expected_revision: 0, count: 2 });
    store.place(WS, { expected_revision: 1, bead_id: 'A' });
    store.place(WS, { expected_revision: 2, bead_id: 'B' });
    store.place(WS, { expected_revision: 3, bead_id: 'C', lane: 's2' });
    const before = store.snapshot(WS).revision;

    const r = store.applySerialGroup(WS, {
      expected_revision: before,
      lane: 's1',
      ordered_bead_ids: ['B', 'A', 'C']
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'B',
      'A',
      'C'
    ]);
    expect(r.queue.queue).toEqual([]);
    expect(r.queue.serial_lanes[1].entries).toEqual([]);
  });

  test('appends after existing lane entries', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'HEAD', lane: 's1' });
    store.place(WS, { expected_revision: 1, bead_id: 'A' });
    store.place(WS, { expected_revision: 2, bead_id: 'B' });

    const r = store.applySerialGroup(WS, {
      expected_revision: 3,
      lane: 's1',
      ordered_bead_ids: ['A', 'B']
    });

    expect(r.ok).toBe(true);
    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'HEAD',
      'A',
      'B'
    ]);
  });

  test('applies the blocks correction as the final order', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });
    store.place(WS, { expected_revision: 1, bead_id: 'B' });

    const r = store.applySerialGroup(WS, {
      expected_revision: 2,
      lane: 's1',
      ordered_bead_ids: ['B', 'A'],
      blocks_edges: [{ blocker: 'A', blockee: 'B' }]
    });

    expect(r.ok).toBe(true);
    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'A',
      'B'
    ]);
  });

  test('rejects the whole submission when one bead is not queued', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });
    const before = store.snapshot(WS);

    const r = store.applySerialGroup(WS, {
      expected_revision: before.revision,
      lane: 's1',
      ordered_bead_ids: ['A', 'GHOST']
    });

    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(false);
    expect(r.reason).toBe('member_absent');
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('rejects the whole submission when one bead has an active lineage', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });
    store.place(WS, { expected_revision: 1, bead_id: 'B' });
    store.appendAttempt(WS, {
      expected_revision: 2,
      attempt: { attempt_id: 'att-B', bead_id: 'B', status: 'running' }
    });
    const before = store.snapshot(WS);

    const r = store.applySerialGroup(WS, {
      expected_revision: before.revision,
      lane: 's1',
      ordered_bead_ids: ['A', 'B']
    });

    expect(r.ok).toBe(false);
    expect(r.reason).toBe('member_active');
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('rejects a lane outside the configured count and a short group', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });
    store.place(WS, { expected_revision: 1, bead_id: 'B' });

    const bad_lane = store.applySerialGroup(WS, {
      expected_revision: 2,
      lane: 's4',
      ordered_bead_ids: ['A', 'B']
    });
    const short = store.applySerialGroup(WS, {
      expected_revision: 2,
      lane: 's1',
      ordered_bead_ids: ['A']
    });

    expect(bad_lane.ok).toBe(false);
    expect(bad_lane.reason).toBe('lane_invalid');
    expect(short.ok).toBe(false);
    expect(short.reason).toBe('group_size');
    expect(store.snapshot(WS).revision).toBe(2);
  });

  test('rejects a stale revision as a conflict without writing', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });
    store.place(WS, { expected_revision: 1, bead_id: 'B' });

    const r = store.applySerialGroup(WS, {
      expected_revision: 0,
      lane: 's1',
      ordered_bead_ids: ['A', 'B']
    });

    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(true);
    expect(store.snapshot(WS).serial_lanes[0].entries).toEqual([]);
  });

  test('rejects duplicated member ids', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });

    const r = store.applySerialGroup(WS, {
      expected_revision: 1,
      lane: 's1',
      ordered_bead_ids: ['A', 'A']
    });

    expect(r.ok).toBe(false);
    expect(r.reason).toBe('duplicate_member');
  });
});

describe('worker/queue-store — plan 묶음 일괄 배치 단일 CAS (UI-ruwu §3)', () => {
  test('adds every unqueued bead to the lane in submit order in one revision', () => {
    const store = createQueueStore();
    const before = store.snapshot(WS).revision;

    const r = store.placeSerialGroup(WS, {
      expected_revision: before,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2', 'P3']
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'P1',
      'P2',
      'P3'
    ]);
  });

  test('appends after the entries the lane already holds', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'HEAD', lane: 's1' });

    const r = store.placeSerialGroup(WS, {
      expected_revision: 1,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2']
    });

    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'HEAD',
      'P1',
      'P2'
    ]);
  });

  test('applies the blocks correction as the final order', () => {
    const store = createQueueStore();

    const r = store.placeSerialGroup(WS, {
      expected_revision: 0,
      lane: 's1',
      ordered_bead_ids: ['P2', 'P1'],
      blocks_edges: [{ blocker: 'P1', blockee: 'P2' }]
    });

    expect(r.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'P1',
      'P2'
    ]);
  });

  test('stamps a shared added_at and leaves no other lane touched', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'PARALLEL' });

    const r = store.placeSerialGroup(WS, {
      expected_revision: 1,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2']
    });

    const [first, second] = r.queue.serial_lanes[0].entries;
    expect(first.added_at).toBe(second.added_at);
    expect(r.queue.queue.map((e) => e.bead_id)).toEqual(['PARALLEL']);
  });

  test('refuses the whole group when one member is already queued', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'P2' });
    const before = store.snapshot(WS);

    const r = store.placeSerialGroup(WS, {
      expected_revision: before.revision,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2']
    });

    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(false);
    expect(r.reason).toBe('member_present');
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses the whole group when one member is already in a serial lane', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'P2', lane: 's1' });
    const before = store.snapshot(WS);

    const r = store.placeSerialGroup(WS, {
      expected_revision: before.revision,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2']
    });

    expect(r.reason).toBe('member_present');
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses the whole group when one member has an active lineage', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-P2', bead_id: 'P2', status: 'running' }
    });
    const before = store.snapshot(WS);

    const r = store.placeSerialGroup(WS, {
      expected_revision: before.revision,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2']
    });

    expect(r.ok).toBe(false);
    expect(r.reason).toBe('member_present');
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses a lane outside the configured count, a short group and duplicates', () => {
    const store = createQueueStore();

    const bad_lane = store.placeSerialGroup(WS, {
      expected_revision: 0,
      lane: 's4',
      ordered_bead_ids: ['P1', 'P2']
    });
    const parallel = store.placeSerialGroup(WS, {
      expected_revision: 0,
      lane: 'parallel',
      ordered_bead_ids: ['P1', 'P2']
    });
    const short = store.placeSerialGroup(WS, {
      expected_revision: 0,
      lane: 's1',
      ordered_bead_ids: ['P1']
    });
    const duplicated = store.placeSerialGroup(WS, {
      expected_revision: 0,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P1']
    });

    expect([
      bad_lane.reason,
      parallel.reason,
      short.reason,
      duplicated.reason
    ]).toEqual([
      'lane_invalid',
      'lane_invalid',
      'group_size',
      'duplicate_member'
    ]);
    expect(store.snapshot(WS).revision).toBe(0);
  });

  test('refuses a stale revision as a conflict without writing', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'OTHER' });

    const r = store.placeSerialGroup(WS, {
      expected_revision: 0,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2']
    });

    expect(r.ok).toBe(false);
    expect(r.conflict).toBe(true);
    expect(store.snapshot(WS).serial_lanes[0].entries).toEqual([]);
  });

  test('re-queues a member that sits in the done lane like a single place', () => {
    const store = createQueueStore();
    store.moveToDone(WS, { bead_id: 'P1' });

    const r = store.placeSerialGroup(WS, {
      expected_revision: store.snapshot(WS).revision,
      lane: 's1',
      ordered_bead_ids: ['P1', 'P2']
    });

    expect(r.ok).toBe(true);
    expect(r.queue.done.some((e) => e.bead_id === 'P1')).toBe(false);
  });
});

describe('worker/queue-store — 배치안 묶음 단일 CAS (UI-blx2 §3.4)', () => {
  /**
   * Record one attempt of a bead at the current revision.
   *
   * @param {any} store
   * @param {string} bead_id
   * @param {Record<string, unknown>} [fields]
   */
  function seedAttempt(store, bead_id, fields = {}) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: `att-${bead_id}`,
        bead_id,
        status: 'running',
        serial_lane_id: null,
        ...fields
      }
    });
  }

  /**
   * Place a bead in a waiting lane at the current revision.
   *
   * @param {any} store
   * @param {string} bead_id
   * @param {string} [lane]
   */
  function seedWaiting(store, bead_id, lane) {
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id,
      lane
    });
  }

  /**
   * Submit a bundle at the current revision into `s1` unless `input` says
   * otherwise.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {Record<string, unknown>} input
   */
  function submitBundle(store, input) {
    return store.placeBundle(WS, {
      expected_revision: store.snapshot(WS).revision,
      lane: 's1',
      binds: [],
      steps: [],
      ...input
    });
  }

  /**
   * @param {any} queue
   * @param {number} [index]
   */
  function laneIds(queue, index = 0) {
    return queue.serial_lanes[index].entries.map(
      (/** @type {any} */ e) => e.bead_id
    );
  }

  /** @param {string} [parent_status] */
  function storeWithWithdrawnRetry(parent_status = 'retry_wait') {
    const store = createQueueStore();
    seedWaiting(store, 'X', 's1');
    seedAttempt(store, 'X', {
      status: parent_status,
      serial_lane_id: 's1'
    });
    seedAttempt(store, 'X', {
      attempt_id: 'retry-X',
      resumed_from: 'att-X',
      status: 'retry_wait',
      serial_lane_id: 's1'
    });
    const result = store.withdrawAttempt(WS, {
      attempt_id: 'retry-X',
      from_status: 'retry_wait',
      at: 90
    });
    expect(result.ok).toBe(true);
    return store;
  }

  test.each(['retry_wait', 'paused'])(
    'places a withdrawn child of a %s parent in a bundle',
    (parent_status) => {
      const store = storeWithWithdrawnRetry(parent_status);

      const result = submitBundle(store, {
        steps: [{ bead_id: 'X', index: 0 }]
      });

      expect(result).toMatchObject({ ok: true });
      expect(laneIds(result.queue)).toEqual(['X']);
    }
  );

  test.each(['retry_wait', 'paused'])(
    'adds a withdrawn child of a %s parent during a full replan',
    (parent_status) => {
      const store = storeWithWithdrawnRetry(parent_status);
      const before = store.snapshot(WS);
      const layout = Object.fromEntries([
        ['parallel', ['X']],
        ...before.serial_lanes.map((lane) => [lane.id, []])
      ]);

      const result = store.replan(WS, {
        expected_revision: before.revision,
        layout,
        pins: {},
        added: ['X']
      });

      expect(result).toMatchObject({ ok: true });
      expect(result.queue.queue.map((row) => row.bead_id)).toEqual(['X']);
    }
  );

  test('places a withdrawn retry individually', () => {
    const store = storeWithWithdrawnRetry();

    const result = store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'X',
      lane: 's1'
    });

    expect(result).toMatchObject({ ok: true });
    expect(laneIds(result.queue)).toEqual(['X']);
  });

  test('writes a bind, a move and an add in one revision', () => {
    const store = createQueueStore();
    seedWaiting(store, 'R');
    seedAttempt(store, 'R');
    seedWaiting(store, 'X');
    const before = store.snapshot(WS).revision;

    const r = submitBundle(store, {
      binds: ['R'],
      steps: [
        { bead_id: 'X', index: 0 },
        { bead_id: 'C', index: 1 }
      ]
    });

    expect(r.ok).toBe(true);
    expect(r.queue.revision).toBe(before + 1);
    expect(laneIds(r.queue)).toEqual(['R', 'X', 'C']);
    expect(r.queue.queue).toEqual([]);
  });

  test('stamps the lane on the bound lineage running attempt', () => {
    const store = createQueueStore();
    seedAttempt(store, 'R');

    const r = submitBundle(store, {
      binds: ['R'],
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(r.queue.attempts['att-R'].serial_lane_id).toBe('s1');
  });

  test('stamps the lane on the bound lineage pr_wait entry', () => {
    const store = createQueueStore();
    seedAttempt(store, 'P');
    store.moveToPrWait(WS, {
      bead_id: 'P',
      attempt_id: 'att-P',
      patch: { status: 'done', finished_at: 1 }
    });

    const r = submitBundle(store, {
      binds: ['P'],
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(r.ok).toBe(true);
    expect(r.queue.pr_wait).toEqual([
      expect.objectContaining({ bead_id: 'P', serial_lane_id: 's1' })
    ]);
  });

  test('moves the bound bead waiting row to the lane front ahead of every step', () => {
    const store = createQueueStore();
    seedWaiting(store, 'W', 's1');
    seedWaiting(store, 'R');
    seedAttempt(store, 'R');

    const r = submitBundle(store, {
      binds: ['R'],
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(laneIds(r.queue)).toEqual(['R', 'C', 'W']);
  });

  test('leaves the lane held by the bound lineage alone', () => {
    const store = createQueueStore();
    seedAttempt(store, 'R');
    seedWaiting(store, 'X');

    const r = submitBundle(store, {
      binds: ['R'],
      steps: [
        { bead_id: 'X', index: 0 },
        { bead_id: 'C', index: 1 }
      ]
    });

    expect(activeLaneLineages(r.queue)).toEqual(
      new Map([['s1', new Set(['R'])]])
    );
  });

  test('moves steps into a lane another lineage holds when nothing is bound', () => {
    const store = createQueueStore();
    seedAttempt(store, 'O', { serial_lane_id: 's1' });
    seedWaiting(store, 'X');

    const r = submitBundle(store, {
      steps: [
        { bead_id: 'X', index: 0 },
        { bead_id: 'C', index: 1 }
      ]
    });

    expect(r.ok).toBe(true);
    expect(laneIds(r.queue)).toEqual(['X', 'C']);
  });

  test('applies the blocks correction as the final step order', () => {
    const store = createQueueStore();

    const r = submitBundle(store, {
      steps: [
        { bead_id: 'A', index: 0 },
        { bead_id: 'B', index: 1 }
      ],
      blocks_edges: [{ blocker: 'B', blockee: 'A' }]
    });

    expect(laneIds(r.queue)).toEqual(['B', 'A']);
  });

  test('refuses a bind into a lane another lineage holds and writes nothing', () => {
    const store = createQueueStore();
    seedAttempt(store, 'O', { serial_lane_id: 's1' });
    seedAttempt(store, 'R');
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      binds: ['R'],
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(r).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'lane_occupied'
    });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses two binds and writes nothing', () => {
    const store = createQueueStore();
    seedAttempt(store, 'R1');
    seedAttempt(store, 'R2');
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      binds: ['R1', 'R2'],
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(r).toMatchObject({ ok: false, reason: 'binds_size' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses a bind whose lineage already holds a serial lane and writes nothing', () => {
    const store = createQueueStore();
    store.setSerialLaneCount(WS, { expected_revision: 0, count: 2 });
    seedAttempt(store, 'R', { serial_lane_id: 's2' });
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      binds: ['R'],
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(r).toMatchObject({ ok: false, reason: 'bind_holds_lane' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses a bind with no record that could hold a lane', () => {
    const store = createQueueStore();
    seedAttempt(store, 'R', { status: 'done' });
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      binds: ['R'],
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(r).toMatchObject({ ok: false, reason: 'bind_not_holdable' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses moving a running bead and writes nothing', () => {
    const store = createQueueStore();
    seedWaiting(store, 'X');
    seedAttempt(store, 'X');
    const before = store.snapshot(WS);

    const r = submitBundle(store, { steps: [{ bead_id: 'X', index: 0 }] });

    expect(r).toMatchObject({ ok: false, reason: 'member_active' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses moving a bead whose latest failure would hold the lane', () => {
    const store = createQueueStore();
    seedWaiting(store, 'X');
    seedAttempt(store, 'X', { status: 'failed' });
    const before = store.snapshot(WS);

    const r = submitBundle(store, { steps: [{ bead_id: 'X', index: 0 }] });

    expect(r).toMatchObject({ ok: false, reason: 'member_occupant' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses a lane beyond the configured count and writes nothing', () => {
    const store = createQueueStore();
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      lane: 's3',
      steps: [{ bead_id: 'C', index: 0 }]
    });

    expect(r).toMatchObject({ ok: false, reason: 'lane_invalid' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('opens missing lanes for an automatic bundle and keeps the standing rows', () => {
    const store = createQueueStore();
    seedWaiting(store, 'P');
    seedWaiting(store, 'S', 's1');
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      auto_position: true,
      lane: 's3',
      steps: [
        { bead_id: 'B', index: 0 },
        { bead_id: 'A', index: 1 }
      ]
    });

    expect(r).toMatchObject({
      ok: true,
      queue: { revision: before.revision + 1, serial_lane_count: 3 }
    });
    expect(r.queue.queue).toEqual(before.queue);
    expect(r.queue.serial_lanes[0]).toEqual(before.serial_lanes[0]);
    expect([1, 2].map((index) => laneIds(r.queue, index))).toEqual([
      [],
      ['B', 'A']
    ]);
  });

  test('keeps the lane count when an automatic bundle fails after opening its lane', () => {
    const store = createQueueStore();
    seedAttempt(store, 'X');
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      auto_position: true,
      lane: 's3',
      steps: [
        { bead_id: 'C', index: 0 },
        { bead_id: 'X', index: 1 }
      ]
    });

    expect(r).toMatchObject({ ok: false, reason: 'member_active' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('keeps the lane count when the write of an automatic placement fails', () => {
    const store = createQueueStore();
    const before = store.snapshot(WS);

    const r = store.place(WS, {
      expected_revision: before.revision,
      bead_id: 'C',
      lane: 's2',
      auto_position: true,
      finishBatch: () => false
    });

    expect(r.ok).toBe(false);
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses a stale revision as a conflict and writes nothing', () => {
    const store = createQueueStore();
    seedWaiting(store, 'X');
    const before = store.snapshot(WS);

    const r = submitBundle(store, {
      expected_revision: before.revision - 1,
      steps: [{ bead_id: 'X', index: 0 }]
    });

    expect(r).toMatchObject({ ok: false, conflict: true });
    expect(store.snapshot(WS)).toEqual(before);
  });
});

describe('worker/queue-store — 붙잡은 직렬 레인 (UI-blx2 §3.5)', () => {
  test('reads the lane a bead PR 대기 entry holds', () => {
    const queue = {
      attempts: {
        d1: { attempt_id: 'd1', bead_id: 'B', status: 'done' }
      },
      pr_wait: [{ bead_id: 'B', serial_lane_id: 's2' }]
    };

    const lane = heldSerialLaneOf(queue, 'B');

    expect(lane).toBe('s2');
  });

  test('counts a completion root hold only for that root lineage', () => {
    const queue = {
      attempts: {
        r1: {
          attempt_id: 'r1',
          bead_id: 'B',
          status: 'running',
          serial_lane_id: 's1',
          completion_root_id: 'R'
        }
      }
    };

    const lanes = [
      heldSerialLaneOf(queue, 'B'),
      heldSerialLaneOf(queue, 'B', 'R'),
      heldSerialLaneOf(queue, 'B', 'B')
    ];

    expect(lanes).toEqual(['s1', 's1', null]);
  });
});

describe('worker/queue-store — 레인 이동 시 lineage 재바인딩 (UI-04vo 구현 리뷰 1)', () => {
  test.each([
    ['s2', 's2'],
    ['parallel', null]
  ])(
    'rebinds a waiting implementation attempt when moved to %s',
    (lane, stamp) => {
      const store = createQueueStore();
      const lanes = store.setSerialLaneCount(WS, {
        expected_revision: 0,
        count: 2
      });
      const placed = store.place(WS, {
        expected_revision: lanes.queue.revision,
        bead_id: 'A',
        lane: 's1'
      });
      store.appendAttempt(WS, {
        expected_revision: placed.queue.revision,
        attempt: {
          attempt_id: 'a1',
          bead_id: 'A',
          status: 'waiting',
          cause: 'prerequisite_unmet',
          serial_lane_id: 's1'
        }
      });

      const moved = store.place(WS, {
        expected_revision: store.snapshot(WS).revision,
        bead_id: 'A',
        lane
      });

      expect(moved.queue.attempts.a1.serial_lane_id).toBe(stamp);
    }
  );

  test('moving a failed bead to another lane moves its lane occupancy with it', () => {
    const store = createQueueStore();
    let rev = store.setSerialLaneCount(WS, {
      expected_revision: 0,
      count: 2
    }).queue.revision;
    rev = store.place(WS, {
      expected_revision: rev,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    rev = store.place(WS, {
      expected_revision: rev,
      bead_id: 'B',
      lane: 's1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'a1',
        bead_id: 'A',
        status: 'failed',
        serial_lane_id: 's1'
      }
    });

    const moved = store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'A',
      lane: 's2'
    });

    expect(moved.ok).toBe(true);
    expect(moved.queue.attempts.a1.serial_lane_id).toBe('s2');
  });

  test('removing a bead from the waiting area clears its lane occupancy', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'a1',
        bead_id: 'A',
        status: 'failed',
        serial_lane_id: 's1'
      }
    });

    const removed = store.remove(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'A'
    });

    expect(removed.ok).toBe(true);
    expect(removed.queue.attempts.a1.serial_lane_id).toBeNull();
  });

  test('keeps a released attempt lane snapshot as history', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'a1',
        bead_id: 'A',
        status: 'done',
        serial_lane_id: 's1'
      }
    });

    const moved = store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'A',
      lane: 's2'
    });

    expect(moved.queue.attempts.a1.serial_lane_id).toBe('s1');
  });

  test('releases the lane when a failed lineage lands in done', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'a1',
        bead_id: 'A',
        status: 'failed',
        serial_lane_id: 's1'
      }
    });

    const moved = store.moveToDone(WS, { bead_id: 'A' });

    expect(moved.ok).toBe(true);
    expect(moved.queue.attempts.a1.serial_lane_id).toBeNull();
    expect(moved.queue.attempts.a1.status).toBe('failed');
  });

  test('keeps a running attempt bound to its lane when its bead lands in done', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'a1',
        bead_id: 'A',
        status: 'running',
        serial_lane_id: 's1'
      }
    });

    const moved = store.moveToDone(WS, { bead_id: 'A' });

    expect(moved.queue.attempts.a1.serial_lane_id).toBe('s1');
  });

  test('heals a lane binding a landed lineage left behind on load', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: {
        attempt_id: 'a1',
        bead_id: 'A',
        status: 'failed',
        serial_lane_id: 's1'
      }
    });
    store.moveToDone(WS, { bead_id: 'A' });
    // The residue every queue.json written before the release carries.
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.attempts.a1.serial_lane_id = 's1';
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const loaded = createQueueStore().load(WS);

    expect(loaded.attempts.a1.serial_lane_id).toBeNull();
    expect(loaded.done.map((e) => e.bead_id)).toEqual(['A']);
  });

  test('place applies the blocks correction to the durable lane order', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'B',
      lane: 's1'
    }).queue.revision;

    const placed = store.place(WS, {
      expected_revision: rev,
      bead_id: 'A',
      lane: 's1',
      blocks_edges: [{ blocker: 'A', blockee: 'B' }]
    });

    expect(placed.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'A',
      'B'
    ]);
  });

  test('reorder cannot leave a blocker behind its blockee', () => {
    const store = createQueueStore();
    let rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'A',
      lane: 's1'
    }).queue.revision;
    rev = store.place(WS, {
      expected_revision: rev,
      bead_id: 'B',
      lane: 's1'
    }).queue.revision;

    const reordered = store.reorder(WS, {
      expected_revision: rev,
      bead_id: 'B',
      lane: 's1',
      to_index: 0,
      blocks_edges: [{ blocker: 'A', blockee: 'B' }]
    });

    expect(
      reordered.queue.serial_lanes[0].entries.map((e) => e.bead_id)
    ).toEqual(['A', 'B']);
  });

  test('a blocks cycle leaves the user order untouched', () => {
    const store = createQueueStore();
    const rev = store.place(WS, {
      expected_revision: 0,
      bead_id: 'B',
      lane: 's1'
    }).queue.revision;

    const placed = store.place(WS, {
      expected_revision: rev,
      bead_id: 'A',
      lane: 's1',
      blocks_edges: [
        { blocker: 'A', blockee: 'B' },
        { blocker: 'B', blockee: 'A' }
      ]
    });

    expect(placed.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'B',
      'A'
    ]);
  });

  test('persists an attempt-less stale-work operation across restart', () => {
    const store = createQueueStore();
    store.setSerialLaneCount(WS, { expected_revision: 0, count: 2 });
    const placed = store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-stale',
      lane: 's2'
    });

    const created = store.createDiscardOperation(WS, {
      expected_revision: placed.queue.revision,
      operation: {
        operation_id: 'stale-work-1',
        bead_id: 'UI-stale',
        attempt_id: null,
        kind: 'stale_work_backup_fresh',
        source_snapshot: {
          repo: '/repo',
          worktree: '/repo/.worktrees/UI-stale',
          branch: 'UI-stale',
          source_head: 'a'.repeat(40),
          base_oid: 'b'.repeat(40),
          identity_digest: 'identity-1'
        }
      }
    });
    const restarted = createQueueStore().load(WS);

    expect(created.ok).toBe(true);
    expect(restarted.discard_operations['stale-work-1']).toMatchObject({
      attempt_id: null,
      kind: 'stale_work_backup_fresh',
      phase: 'requested'
    });
    expect(
      restarted.serial_lanes[1].entries.map((entry) => entry.bead_id)
    ).toEqual(['UI-stale']);
  });

  test('fences lane mutations until stale-work recovery completes', () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: 0,
      bead_id: 'UI-stale',
      lane: 's1'
    });
    store.recordAdmission(WS, {
      bead_id: 'UI-stale',
      reason: 'worktree_stale_work'
    });
    const created = store.createDiscardOperation(WS, {
      expected_revision: store.snapshot(WS).revision,
      operation: {
        operation_id: 'stale-work-1',
        bead_id: 'UI-stale',
        attempt_id: null,
        kind: 'stale_work_backup_fresh',
        source_snapshot: { repo: '/repo' }
      }
    });
    const active_revision = created.queue.revision;

    const moved = store.place(WS, {
      expected_revision: active_revision,
      bead_id: 'UI-stale',
      lane: 's2'
    });
    const reordered = store.reorder(WS, {
      expected_revision: active_revision,
      bead_id: 'UI-stale',
      lane: 's1',
      to_index: 0
    });
    const removed = store.remove(WS, {
      expected_revision: active_revision,
      bead_id: 'UI-stale'
    });

    expect(moved.ok).toBe(false);
    expect(reordered.ok).toBe(false);
    expect(removed.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(active_revision);
    expect(store.snapshot(WS).serial_lanes[0].entries[0].bead_id).toBe(
      'UI-stale'
    );

    const completed = store.completeDiscardOperation(WS, {
      operation_id: 'stale-work-1',
      expected_phase: 'requested'
    });

    expect(completed.ok).toBe(true);
    expect(completed.queue.admission['UI-stale']).toBeUndefined();
    expect(completed.queue.serial_lanes[0].entries[0].bead_id).toBe('UI-stale');
  });
});

describe('worker/queue-store — external OPEN PR 레인 reconcile (UI-75xw)', () => {
  /**
   * @param {any} store
   * @param {string} [lane]
   */
  function placeExternal(store, lane = 's1') {
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-ext',
      lane
    });
  }

  /**
   * @param {any} store
   * @param {string} status
   */
  function appendExternalAttempt(store, status) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: `attempt-${status}`,
        bead_id: 'UI-ext',
        status
      }
    });
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function reconcile(store) {
    return store.reconcileExternalPrWait(WS, {
      bead_id: 'UI-ext',
      pr_url: 'https://github.com/o/r/pull/75',
      head_ref: 'UI-ext'
    });
  }

  test('moves a terminal serial member and records observed PR identity and lane', () => {
    const store = createQueueStore({ now: () => 75 });
    placeExternal(store);
    appendExternalAttempt(store, 'done');

    const result = reconcile(store);

    expect(result.ok).toBe(true);
    expect(result.queue.serial_lanes[0].entries).toEqual([]);
    expect(result.queue.pr_wait).toEqual([
      expect.objectContaining({
        bead_id: 'UI-ext',
        added_at: 75,
        pr_url: 'https://github.com/o/r/pull/75',
        head_ref: 'UI-ext',
        serial_lane_id: 's1'
      })
    ]);
  });

  test('moves a parallel member with no attempts', () => {
    const store = createQueueStore();
    placeExternal(store, 'parallel');

    const result = reconcile(store);

    expect(result.ok).toBe(true);
    expect(result.queue.queue).toEqual([]);
    expect(result.queue.pr_wait[0].bead_id).toBe('UI-ext');
    expect(result.queue.pr_wait[0].serial_lane_id).toBeUndefined();
  });

  test.each(['parallel', 's1'])(
    'preserves other members of %s when reconciling its middle row',
    (lane) => {
      const store = createQueueStore();
      for (const bead_id of ['A', 'UI-ext', 'B']) {
        store.place(WS, {
          expected_revision: store.snapshot(WS).revision,
          bead_id,
          lane
        });
      }

      const result = reconcile(store);

      expect(result.ok).toBe(true);
      const entries =
        lane === 'parallel'
          ? result.queue.queue
          : result.queue.serial_lanes[0].entries;
      expect(entries.map((entry) => entry.bead_id)).toEqual(['A', 'B']);
      expect(result.queue.pr_wait[0]).toMatchObject({
        bead_id: 'UI-ext',
        pr_url: 'https://github.com/o/r/pull/75',
        head_ref: 'UI-ext'
      });
    }
  );

  test.each(['s1', 'parallel', 'restart'])(
    'retires only the delivered implementation retry from %s',
    (lane) => {
      const store = createQueueStore();
      placeExternal(store, lane === 'restart' ? 's1' : lane);
      if (lane === 'restart') {
        reconcile(store);
      }
      const cause = 'session_failed:session_exited';
      const retry = {
        origin_attempt_id: 'first',
        cause,
        attempts: 2,
        max: 3,
        next_at: 120001
      };
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: 'second',
          bead_id: 'UI-ext',
          status: 'retry_wait',
          cause,
          retry
        }
      });
      for (const bead_id of ['UI-ext', 'other']) {
        store.applyRetryEvent(WS, {
          event: {
            kind: 'retry_scheduled',
            bead_id,
            attempt_id: 'first',
            cause
          },
          now: 1
        });
      }

      const queue =
        lane === 'restart'
          ? createQueueStore().load(WS)
          : reconcile(store).queue;

      expect(queue.pr_wait[0].bead_id).toBe('UI-ext');
      expect(dueRetries(queue, 999999).map((item) => item.bead_id)).toEqual([
        'other'
      ]);
      expect(queue.attempts.second).toMatchObject({
        status: 'superseded',
        retry: { ...retry, next_at: null }
      });
    }
  );

  test('repairs a saved PR overlap without cancelling follow-up retries', () => {
    const store = createQueueStore();
    placeExternal(store);
    reconcile(store);
    const cause = 'session_failed:session_exited';
    for (const attempt_id of ['delivery', 'conflict', 'review']) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id,
          bead_id: 'UI-ext',
          status: 'retry_wait',
          cause,
          conflict_resolution: attempt_id === 'conflict',
          kind: attempt_id === 'review' ? 'review_session' : 'implementation'
        }
      });
    }
    store.applyRetryEvent(WS, {
      event: {
        kind: 'retry_scheduled',
        bead_id: 'UI-ext',
        attempt_id: 'conflict',
        cause
      },
      now: 1
    });

    const restored = createQueueStore().load(WS);

    expect(restored.attempts.delivery.status).toBe('superseded');
    expect(restored.attempts.conflict.status).toBe('retry_wait');
    expect(restored.attempts.review.status).toBe('retry_wait');
    expect(dueRetries(restored, 999999)).toMatchObject([
      { origin_attempt_id: 'conflict' }
    ]);
  });

  test.each([...TERMINAL_ATTEMPT_STATUSES])(
    'reconciles a waiting member after a %s attempt',
    (status) => {
      const store = createQueueStore();
      placeExternal(store);
      appendExternalAttempt(store, status);

      const result = reconcile(store);

      expect(result.ok).toBe(true);
      expect(result.queue.pr_wait[0]).toMatchObject({
        bead_id: 'UI-ext',
        serial_lane_id: 's1'
      });
      expect(result.queue.attempts[`attempt-${status}`].status).toBe(
        status === 'retry_wait' ? 'superseded' : status
      );
    }
  );

  test('does not move a nonmember', () => {
    const store = createQueueStore();

    const result = reconcile(store);

    expect(result.ok).toBe(false);
    expect(result.queue.pr_wait).toEqual([]);
  });

  test('does not move a member with a running attempt', () => {
    const store = createQueueStore();
    placeExternal(store);
    appendExternalAttempt(store, 'running');

    const result = reconcile(store);

    expect(result.ok).toBe(false);
    expect(result.queue.serial_lanes[0].entries[0].bead_id).toBe('UI-ext');
  });

  test('does not move a member with a paused attempt', () => {
    const store = createQueueStore();
    placeExternal(store);
    appendExternalAttempt(store, 'paused');

    const result = reconcile(store);

    expect(result.ok).toBe(false);
    expect(result.queue.serial_lanes[0].entries[0].bead_id).toBe('UI-ext');
  });

  test('does not move a discard-fenced member', () => {
    const store = createQueueStore();
    placeExternal(store);
    store.createDiscardOperation(WS, {
      expected_revision: store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-ext',
        bead_id: 'UI-ext',
        source_snapshot: { repo: '/repo', branch: 'UI-ext' }
      }
    });

    const result = reconcile(store);

    expect(result.ok).toBe(false);
    expect(result.queue.serial_lanes[0].entries[0].bead_id).toBe('UI-ext');
  });

  test('keeps repeated reconciliation idempotent', () => {
    const store = createQueueStore();
    placeExternal(store);

    const first = reconcile(store);
    const second = reconcile(store);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(second.queue.pr_wait.map((entry) => entry.bead_id)).toEqual([
      'UI-ext'
    ]);
  });

  test('records the launch lane on the normal completion path', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'lane-attempt',
        bead_id: 'UI-lane',
        status: 'running',
        serial_lane_id: 's1'
      }
    });

    const result = store.moveToPrWait(WS, {
      bead_id: 'UI-lane',
      attempt_id: 'lane-attempt',
      patch: { status: 'done' }
    });

    expect(result.queue.pr_wait[0].serial_lane_id).toBe('s1');
  });

  test('reports lane_occupied for a rejected manual merge placement', () => {
    const store = createQueueStore();
    placeExternal(store);

    const result = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-ext',
          head_sha: 'a'.repeat(40),
          target_base: 'main',
          external: true
        }
      ]
    });

    expect(result).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'lane_occupied'
    });
  });
});

describe('worker/queue-store spec_authoring_auto_open (UI-ntsg §2)', () => {
  /**
   * Rewrite the queue file as another writer left it, and load it afresh.
   *
   * @param {Record<string, unknown>} patch
   */
  function reloaded(patch) {
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    fs.writeFileSync(queueFilePath(WS), JSON.stringify({ ...raw, ...patch }));
    return createQueueStore().snapshot(WS);
  }

  /** A store whose switch refused the automatic opening of `B1`. */
  function refusedStore() {
    const store = createQueueStore({ now: () => 7 });
    store.claimSpecAuthoring(WS, 'B1');
    store.finishSpecAuthoring(WS, 'B1', {
      session: 'not_launched',
      reason: 'disabled'
    });
    return store;
  }

  test.each([true, false])('keeps %s across a restart', (enabled) => {
    const store = createQueueStore();

    store.setSpecAuthoringAutoOpen(WS, {
      expected_revision: store.snapshot(WS).revision,
      enabled
    });

    const restored = createQueueStore();
    expect(restored.snapshot(WS).spec_authoring_auto_open).toBe(enabled);
  });

  test('keeps the choice of one workspace out of another', () => {
    const store = createQueueStore();

    store.setSpecAuthoringAutoOpen(WS, {
      expected_revision: store.snapshot(WS).revision,
      enabled: false
    });

    expect(store.snapshot(WS + '-other')).not.toHaveProperty(
      'spec_authoring_auto_open'
    );
  });

  test.each(['false', 0, null, {}])(
    'reads a stored %j as no choice',
    (value) => {
      refusedStore();

      const queue = reloaded({ spec_authoring_auto_open: value });

      expect(queue).not.toHaveProperty('spec_authoring_auto_open');
    }
  );

  test('refuses a value that is no boolean without a write', () => {
    const store = createQueueStore();
    const { revision } = store.snapshot(WS);

    const result = store.setSpecAuthoringAutoOpen(WS, {
      expected_revision: revision,
      enabled: /** @type {any} */ ('true')
    });

    expect(result).toMatchObject({ ok: false, conflict: false });
    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('takes a refused opening back only once', () => {
    const store = refusedStore();

    const first = store.reopenSpecAuthoring(WS, 'B1');
    const second = store.reopenSpecAuthoring(WS, 'B1');

    expect([first.ok, second.ok]).toEqual([true, false]);
    expect(store.snapshot(WS).spec_authoring_launches.B1).toEqual({
      at: 7,
      session: 'pending',
      reason: null
    });
  });

  test('remembers a click on the opening across a restart', () => {
    const store = refusedStore();

    store.markSpecAuthoringClick(WS, 'B1');

    const restored = createQueueStore();
    expect(restored.snapshot(WS).spec_authoring_launches.B1.clicked_at).toBe(7);
    expect(restored.reopenSpecAuthoring(WS, 'B1').ok).toBe(false);
  });

  test('makes no record for a click without an automatic opening', () => {
    const store = createQueueStore();

    const result = store.markSpecAuthoringClick(WS, 'B1');

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).spec_authoring_launches).toEqual({});
  });
});

describe('worker/queue-store direct_placement_notices (UI-ntsg §4)', () => {
  test('reserves one notice per prerequisite across a restart', () => {
    const store = createQueueStore({ now: () => 7 });

    const first = store.claimDirectPlacementNotice(WS, 'B1');
    const restored = createQueueStore();
    const second = restored.claimDirectPlacementNotice(WS, 'B1');

    expect([first.ok, second.ok]).toEqual([true, false]);
    expect(restored.snapshot(WS).direct_placement_notices).toEqual({
      B1: { at: 7 }
    });
  });

  test('forgets the notice when the Bead is cleared', () => {
    const store = createQueueStore();
    store.claimDirectPlacementNotice(WS, 'B1');

    store.forceClearBead(WS, 'B1');

    expect(store.snapshot(WS).direct_placement_notices).toEqual({});
  });
});

describe('worker/queue-store prerequisite_wait (UI-ntsg §4)', () => {
  const wait = {
    stop_id: 'stop-1',
    blockers: [{ id: 'B2', rig: null, status: 'open' }]
  };

  /** @param {any} prerequisite_wait */
  function windowAttempt(prerequisite_wait) {
    return makeAttempt({
      attempt_id: 'a1',
      bead_id: 'B1',
      status: 'running',
      transport: 'hub',
      prerequisite_wait
    });
  }

  test('survives a later write of the same attempt and a restart', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: windowAttempt(wait)
    });

    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: { continuity: { phase: 'waiting', slot: false } }
    });

    const restored = createQueueStore();
    expect(restored.snapshot(WS).attempts.a1.prerequisite_wait).toEqual(wait);
  });

  test.each([
    ['without a stop', { blockers: wait.blockers }],
    ['without a list', { stop_id: 'stop-1' }],
    ['of another type', 'stop-1']
  ])('drops a record %s', (_name, value) => {
    const attempt = windowAttempt(value);

    expect(attempt).not.toHaveProperty('prerequisite_wait');
  });

  test('drops the entries of the list that name no issue', () => {
    const attempt = windowAttempt({
      ...wait,
      blockers: [null, { id: '' }, ...wait.blockers]
    });

    expect(attempt.prerequisite_wait).toEqual(wait);
  });
});

describe('worker/queue-store repo_ops_opt_out (UI-lsti §1)', () => {
  test('persists automatic resolution only for the opted-in workspace', () => {
    const store = createQueueStore();
    const initial = store.snapshot(WS);

    store.setRepoOpsAutoResolve(WS, {
      expected_revision: initial.revision,
      enabled: true
    });
    const restored = createQueueStore();

    expect(initial.repo_ops_auto_resolve).toBe(false);
    expect(restored.snapshot(WS).repo_ops_auto_resolve).toBe(true);
    expect(restored.snapshot(WS + '-other').repo_ops_auto_resolve).toBe(false);
  });

  test('defaults both kinds to running the declared operation', () => {
    const store = createQueueStore();

    const queue = store.snapshot(WS);

    expect(queue.repo_ops_opt_out).toEqual({ verify: false, deploy: false });
  });

  test('opts one kind out under the expected revision', () => {
    const store = createQueueStore();

    const result = store.setRepoOpsOptOut(WS, {
      expected_revision: store.snapshot(WS).revision,
      kind: 'verify',
      opted_out: true
    });

    expect(result.queue.repo_ops_opt_out).toEqual({
      verify: true,
      deploy: false
    });
  });

  test('leaves the other kind untouched', () => {
    const store = createQueueStore();
    store.setRepoOpsOptOut(WS, {
      expected_revision: store.snapshot(WS).revision,
      kind: 'deploy',
      opted_out: true
    });

    const result = store.setRepoOpsOptOut(WS, {
      expected_revision: store.snapshot(WS).revision,
      kind: 'verify',
      opted_out: true
    });

    expect(result.queue.repo_ops_opt_out).toEqual({
      verify: true,
      deploy: true
    });
  });

  test('opts a kind back in', () => {
    const store = createQueueStore();
    store.setRepoOpsOptOut(WS, {
      expected_revision: store.snapshot(WS).revision,
      kind: 'deploy',
      opted_out: true
    });

    const result = store.setRepoOpsOptOut(WS, {
      expected_revision: store.snapshot(WS).revision,
      kind: 'deploy',
      opted_out: false
    });

    expect(result.queue.repo_ops_opt_out.deploy).toBe(false);
  });

  test('reports a conflict on a stale revision without mutating', () => {
    const store = createQueueStore();
    const stale = store.snapshot(WS).revision;
    store.setRepoOpsOptOut(WS, {
      expected_revision: stale,
      kind: 'verify',
      opted_out: true
    });

    const result = store.setRepoOpsOptOut(WS, {
      expected_revision: stale,
      kind: 'deploy',
      opted_out: true
    });

    expect(result).toMatchObject({ ok: false, conflict: true });
    expect(result.queue.repo_ops_opt_out).toEqual({
      verify: true,
      deploy: false
    });
  });

  test('refuses an unknown kind', () => {
    const store = createQueueStore();
    const before = store.snapshot(WS).revision;

    const result = store.setRepoOpsOptOut(WS, {
      expected_revision: before,
      kind: /** @type {any} */ ('publish'),
      opted_out: true
    });

    expect(result).toMatchObject({ ok: false, conflict: false });
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('refuses a non-boolean opted_out', () => {
    const store = createQueueStore();
    const before = store.snapshot(WS).revision;

    const result = store.setRepoOpsOptOut(WS, {
      expected_revision: before,
      kind: 'verify',
      opted_out: /** @type {any} */ ('yes')
    });

    expect(result).toMatchObject({ ok: false, conflict: false });
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('round-trips the setting through a fresh store instance', () => {
    const first = createQueueStore();
    first.setRepoOpsOptOut(WS, {
      expected_revision: first.snapshot(WS).revision,
      kind: 'deploy',
      opted_out: true
    });

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.repo_ops_opt_out).toEqual({
      verify: false,
      deploy: true
    });
  });

  test('reads a legacy queue file with no key as both kinds running', () => {
    const store = createQueueStore();
    store.setSlots(WS, {
      expected_revision: store.snapshot(WS).revision,
      slots: 3
    });
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete raw.repo_ops_opt_out;
    fs.writeFileSync(file, JSON.stringify(raw));

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.repo_ops_opt_out).toEqual({
      verify: false,
      deploy: false
    });
  });

  test('takes only booleans from a malformed persisted value', () => {
    const store = createQueueStore();
    store.setSlots(WS, {
      expected_revision: store.snapshot(WS).revision,
      slots: 3
    });
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.repo_ops_opt_out = { verify: 'true', deploy: true };
    fs.writeFileSync(file, JSON.stringify(raw));

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.repo_ops_opt_out).toEqual({
      verify: false,
      deploy: true
    });
  });

  test('normalizes a non-object persisted value to both kinds running', () => {
    const store = createQueueStore();
    store.setSlots(WS, {
      expected_revision: store.snapshot(WS).revision,
      slots: 3
    });
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.repo_ops_opt_out = 'verify';
    fs.writeFileSync(file, JSON.stringify(raw));

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.repo_ops_opt_out).toEqual({
      verify: false,
      deploy: false
    });
  });
});

describe('worker/queue-store completion auto-resolution (UI-hk74)', () => {
  const HEAD_SHA = 'a'.repeat(40);
  const BASE_SHA = 'b'.repeat(40);
  const MERGED_SHA = 'c'.repeat(40);

  /**
   * @param {Record<string, unknown>} [patch]
   */
  function subjectOf(patch = {}) {
    return {
      role: 'root',
      bead_id: 'UI-root',
      pr_url: 'https://github.com/o/r/pull/1',
      head_sha: HEAD_SHA,
      base_sha: BASE_SHA,
      merged_sha: null,
      ...patch
    };
  }

  /**
   * @param {Record<string, unknown>} [patch]
   * @returns {any}
   */
  function resolutionOf(patch = {}) {
    return {
      class: 'retry',
      origin_reason: 'cleanup_dispatch_failed',
      origin_stage: 'post_merge_cleanup',
      return_phase: 'cleaning',
      attempts: 1,
      next_at: 5_000,
      last_error: 'boom',
      op: {
        completion_op_id: 'completion-abc',
        failure_key: null,
        continuation: {
          continuation: 'prior_session',
          decision_token: 'token-1'
        },
        continuation_mismatch: null,
        operation_id: null,
        head_sha: HEAD_SHA,
        base_sha: BASE_SHA,
        merged_sha: null,
        cleanup_cursor: null
      },
      ...patch
    };
  }

  /**
   * @param {Record<string, unknown>} [patch]
   */
  function writeIntent(patch = {}) {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        auto_merge: true,
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'gating',
            subject: subjectOf(),
            active_op: null,
            auto_resolution: null,
            paused_resolution: null,
            terminal_reason: null,
            ...patch
          }
        }
      })
    );
    return createQueueStore();
  }

  const FAILURE_KEY = {
    stage: 'post_merge_cleanup',
    reason: 'cleanup_failed',
    subject_sha: HEAD_SHA,
    base_sha: BASE_SHA,
    result_digest: 'd'.repeat(64)
  };

  test('holds the retrying phase while a re-run opens its operation', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf()
    });

    const prepared = store.prepareCompletionOp(WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      op: {
        op_id: 'completion-abc',
        kind: 'retry_cleanup',
        failure_key: FAILURE_KEY,
        attempt_id: null,
        status: 'prepared'
      }
    });

    expect(prepared.ok).toBe(true);
    expect(prepared.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'retrying',
      active_op: { kind: 'retry_cleanup' }
    });
  });

  test('preserves the retry budget across a re-run and a cold reload', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf({ attempts: 2 })
    });
    store.prepareCompletionOp(WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      op: {
        op_id: 'completion-abc',
        kind: 'retry_cleanup',
        failure_key: FAILURE_KEY,
        attempt_id: null,
        status: 'prepared'
      }
    });

    const reloaded =
      createQueueStore().snapshot(WS).completion_intents['UI-root'];

    expect(reloaded).toMatchObject({
      phase: 'retrying',
      auto_resolution: { attempts: 2 }
    });
  });

  test('releases the phase and the record together on a consumed operation', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf(),
      active_op: {
        op_id: 'completion-abc',
        kind: 'retry_cleanup',
        failure_key: FAILURE_KEY,
        attempt_id: null,
        status: 'prepared'
      }
    });

    const advanced = store.advanceCompletionOp(WS, {
      root_bead_id: 'UI-root',
      op_id: 'completion-abc',
      status: 'consumed',
      next_phase: 'cleaning',
      clear: true
    });

    expect(advanced.ok).toBe(true);
    expect(advanced.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'cleaning',
      auto_resolution: null
    });
  });

  test('retires the named failed operation with the budget it spends', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf(),
      active_op: {
        op_id: 'completion-abc',
        kind: 'retry_cleanup',
        failure_key: FAILURE_KEY,
        attempt_id: null,
        status: 'prepared'
      }
    });

    const bumped = store.updateCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      patch: { attempts: 2, next_at: null, last_error: null },
      supersede_op_id: 'completion-abc'
    });

    expect(bumped.ok).toBe(true);
    expect(bumped.queue.completion_intents['UI-root']).toMatchObject({
      active_op: null,
      auto_resolution: { attempts: 2 }
    });
  });

  test('refuses to retire an operation the record does not name', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf(),
      active_op: {
        op_id: 'completion-live',
        kind: 'merge_subject',
        failure_key: FAILURE_KEY,
        attempt_id: null,
        status: 'dispatched'
      }
    });

    const bumped = store.updateCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      patch: { attempts: 2 },
      supersede_op_id: 'completion-abc'
    });

    expect(bumped.ok).toBe(false);
    expect(store.snapshot(WS).completion_intents['UI-root']).toMatchObject({
      active_op: { op_id: 'completion-live' }
    });
  });

  test('round-trips an auto_resolution in its own phase', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf()
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('retrying');
    expect(intent.auto_resolution).toEqual(resolutionOf());
  });

  test('drops an auto_resolution recorded in an unrelated phase', () => {
    const store = writeIntent({
      phase: 'gating',
      auto_resolution: resolutionOf()
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('gating');
    expect(intent.auto_resolution).toBe(null);
  });

  test('fails an auto-resolution phase closed when its record is missing', () => {
    const store = writeIntent({ phase: 'retrying', auto_resolution: null });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('needs_human');
    expect(intent.terminal_reason?.reason).toBe('intent_state_invalid');
  });

  test('fails a class that contradicts its phase closed', () => {
    const store = writeIntent({
      phase: 'reviewing',
      auto_resolution: resolutionOf()
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('needs_human');
  });

  test('rejects a next_at on a class that has no schedule', () => {
    const store = writeIntent({
      phase: 'waiting_metadata',
      auto_resolution: resolutionOf({
        class: 'metadata_watch',
        origin_reason: 'receipt_unbacked:unit_plan_mismatch',
        origin_stage: 'coordinator',
        return_phase: 'gating',
        attempts: 0,
        next_at: 5_000
      })
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('needs_human');
  });

  test('rejects an attempts count past the retry cap', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf({ attempts: 4 })
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('needs_human');
  });

  test('rejects a return_phase that is itself a wait', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf({ return_phase: 'retrying' })
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.phase).toBe('needs_human');
  });

  test('moves the click arrival time when a re-click ends a resolution wait on the same authority', () => {
    const store = writeIntent();
    const entry = {
      bead_id: 'UI-root',
      head_sha: HEAD_SHA,
      target_base: 'main',
      external: true
    };
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ ...entry, clicked_at: 100 }]
    });
    const first_id = store.snapshot(WS).merge_queue[0].authority?.id;
    store.startCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      resolution: resolutionOf({ attempts: 0, next_at: 1_000 })
    });

    const again = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ ...entry, clicked_at: 200 }]
    });

    expect(again.queue.merge_queue[0].authority).toMatchObject({
      id: first_id,
      clicked_at: 200
    });
  });

  test('enters a resolution phase from the class alone', () => {
    const store = writeIntent();

    const result = store.startCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      resolution: resolutionOf({ attempts: 0, next_at: 1_000 })
    });

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root'].phase).toBe('retrying');
  });

  test('refuses to enter a resolution from needs_human', () => {
    const store = writeIntent({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'ownership_undecidable',
        stage: 'coordinator',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 1
      }
    });

    const result = store.startCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      resolution: resolutionOf()
    });

    expect(result.ok).toBe(false);
  });

  test('updates only the bounded per-attempt fields', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf({ attempts: 0, next_at: 1_000 })
    });

    const result = store.updateCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      patch: { attempts: 2, next_at: 9_000, last_error: 'again' }
    });

    expect(result.queue.completion_intents['UI-root'].auto_resolution).toEqual(
      resolutionOf({ attempts: 2, next_at: 9_000, last_error: 'again' })
    );
  });

  test('clears a resolution back to its return phase', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf()
    });

    const result = store.clearCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning'
    });

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'cleaning',
      auto_resolution: null
    });
  });

  test('refuses to clear a resolution into another wait', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf()
    });

    const result = store.clearCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      phase: 'reviewing'
    });

    expect(result.ok).toBe(false);
  });

  test('terminalization drops the resolution record', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf()
    });

    const result = store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'retry_exhausted:repair_dispatch_failed',
        stage: 'repair_dispatch',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 2
      }
    });

    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'needs_human',
      auto_resolution: null,
      paused_resolution: null
    });
  });

  test('parks a resolution across a pause and restores it on resume', () => {
    const store = writeIntent({
      phase: 'retrying',
      auto_resolution: resolutionOf({ attempts: 2 })
    });

    store.pauseCompletionIntent(WS, { root_bead_id: 'UI-root' });
    const paused = store.snapshot(WS).completion_intents['UI-root'];
    const resumed = store.resumeCompletionIntent(WS, {
      root_bead_id: 'UI-root'
    });

    expect(paused).toMatchObject({
      phase: 'paused',
      auto_resolution: null,
      paused_resolution: resolutionOf({ attempts: 2 })
    });
    expect(resumed.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'retrying',
      auto_resolution: resolutionOf({ attempts: 2 }),
      paused_resolution: null
    });
  });

  test('round-trips a parked resolution through a cold load', () => {
    const store = writeIntent({
      phase: 'paused',
      paused_resolution: resolutionOf({ attempts: 3, next_at: null })
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.paused_resolution).toEqual(
      resolutionOf({ attempts: 3, next_at: null })
    );
  });

  test('drops a parked resolution outside paused', () => {
    const store = writeIntent({
      phase: 'gating',
      paused_resolution: resolutionOf()
    });

    const intent = store.snapshot(WS).completion_intents['UI-root'];

    expect(intent.paused_resolution).toBe(null);
  });

  test('a consumed operation ends the resolution it re-ran', () => {
    const failure_key = {
      stage: 'post_merge_cleanup',
      reason: 'cleanup_incomplete',
      subject_sha: MERGED_SHA,
      base_sha: BASE_SHA,
      result_digest: 'f'.repeat(64)
    };
    const store = writeIntent({
      phase: 'retrying',
      subject: subjectOf({ merged_sha: MERGED_SHA }),
      auto_resolution: resolutionOf({
        origin_reason: 'cleanup_prerecord_failed',
        return_phase: 'cleaning'
      }),
      active_op: {
        op_id: 'completion-cleanup',
        kind: 'retry_cleanup',
        failure_key,
        attempt_id: null,
        status: 'dispatched'
      }
    });

    const result = store.advanceCompletionOp(WS, {
      root_bead_id: 'UI-root',
      op_id: 'completion-cleanup',
      status: 'consumed',
      next_phase: 'cleaning',
      clear: true
    });

    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'cleaning',
      active_op: null,
      auto_resolution: null
    });
  });
});

describe('worker/queue-store review session attempts (UI-d7fy §5.5)', () => {
  const HEAD_SHA = 'a'.repeat(40);

  test('defaults a legacy attempt record to the implementation kind', () => {
    const attempt = makeAttempt({ attempt_id: 'att-1', bead_id: 'UI-1' });

    expect(attempt.kind).toBe('implementation');
    expect(attempt.origin).toBe(null);
  });

  test('round-trips the review session attempt fields', () => {
    const store = createQueueStore();

    store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review-1',
      patch: {
        bead_id: 'UI-1',
        kind: 'review_session',
        origin: 'click',
        authority_id: 'authority-1',
        head_sha: HEAD_SHA,
        log_path: 'review-sessions/review-1.log.jsonl',
        status: 'running'
      }
    });

    expect(createQueueStore().snapshot(WS).attempts['review-1']).toMatchObject({
      kind: 'review_session',
      origin: 'click',
      authority_id: 'authority-1',
      head_sha: HEAD_SHA,
      log_path: 'review-sessions/review-1.log.jsonl'
    });
  });

  test('adopts a prerecorded attempt without losing earlier fields', () => {
    const store = createQueueStore();
    store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review-1',
      patch: { bead_id: 'UI-1', kind: 'review_session', origin: 'click' }
    });

    const result = store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review-1',
      patch: { status: 'running', session_id: 'sess-1' }
    });

    expect(result.queue.attempts['review-1']).toMatchObject({
      kind: 'review_session',
      origin: 'click',
      status: 'running',
      session_id: 'sess-1'
    });
  });

  test('refuses to overwrite a terminal record of the same attempt', () => {
    const store = createQueueStore();
    store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review-1',
      patch: { bead_id: 'UI-1', kind: 'review_session', status: 'done' }
    });

    const result = store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review-1',
      patch: { status: 'running' }
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('review_session_attempt_terminal');
    expect(store.snapshot(WS).attempts['review-1'].status).toBe('done');
  });

  test('refuses a patch that names no review session kind', () => {
    const store = createQueueStore();

    const result = store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review-1',
      patch: { bead_id: 'UI-1' }
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('review_session_attempt_invalid');
  });
});

describe('worker/queue-store — retired head-review migration (UI-d7fy §3.8)', () => {
  const HEAD = 'a'.repeat(40);

  /**
   * A `queue.json` written by the head-review build: one running `head_review`
   * attempt and one queue entry whose journal is mid-flight.
   *
   * @param {Record<string, unknown>} extra
   */
  function seedLegacyFile(extra = {}) {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        attempts: {
          'review:authority-1:aaa': {
            attempt_id: 'review:authority-1:aaa',
            bead_id: 'UI-1',
            kind: 'head_review',
            status: 'running',
            pid: 4242,
            started_at: 1000
          }
        },
        merge_queue: [
          {
            bead_id: 'UI-1',
            resolution_rounds: 0,
            rebase_rounds: 0,
            resolution: null,
            authority: {
              id: 'authority-1',
              source: 'manual',
              granted_at: 1,
              requested_head_sha: HEAD,
              target_base: 'main'
            },
            head_review: {
              authority_id: 'authority-1',
              head_sha: HEAD,
              state: 'reviewing',
              reviewer: 'codex',
              effort: 'xhigh',
              reviewer_source: 'bead',
              review_attempt_id: 'review:authority-1:aaa',
              findings_digest: null,
              repair_attempt_id: null,
              repair_rounds: 0,
              approval_source: null,
              receipt: null,
              failure_reason: null,
              updated_at: 2
            }
          }
        ],
        ...extra
      })
    );
  }

  test('terminalizes a running retired-kind attempt as retired_kind', () => {
    seedLegacyFile();
    const store = createQueueStore();

    const attempt = store.snapshot(WS).attempts['review:authority-1:aaa'];

    expect(attempt).toMatchObject({
      status: 'failed',
      cause: 'retired_kind',
      kind: 'retired_kind'
    });
    // The pid stays readable: the caller still owes this process a stop.
    expect(attempt.pid).toBe(4242);
  });

  test('keeps a migrated retired-kind attempt out of implementation occupancy', () => {
    seedLegacyFile();
    const store = createQueueStore();

    const { winners } = activeAttemptStates(
      store.snapshot(WS).attempts,
      new Map()
    );

    expect(winners.has('UI-1')).toBe(false);
  });

  test('names the running retired-kind attempts the caller must stop', () => {
    seedLegacyFile();
    const store = createQueueStore();

    expect(store.pendingRetiredKindAttempts(WS)).toEqual([
      {
        attempt_id: 'review:authority-1:aaa',
        bead_id: 'UI-1',
        kind: 'head_review'
      }
    ]);
  });

  test('moves a mid-flight journal entry to a gate hold and keeps authority', () => {
    seedLegacyFile();
    const store = createQueueStore();

    const entry = store.snapshot(WS).merge_queue[0];

    expect(entry.authority).toMatchObject({ id: 'authority-1' });
    expect(entry.hold).toMatchObject({
      reason: 'review_receipt_missing',
      head_sha: HEAD
    });
    expect('head_review' in entry).toBe(false);
  });

  test('drops the head_review field from the saved file', () => {
    seedLegacyFile();
    const store = createQueueStore();

    store.commitRetiredKindAttempts(WS);

    const saved = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(saved.merge_queue[0].head_review).toBeUndefined();
    expect(saved.merge_queue[0].authority.id).toBe('authority-1');
    expect(saved.attempts['review:authority-1:aaa'].cause).toBe('retired_kind');
    expect(store.pendingRetiredKindAttempts(WS)).toEqual([]);
  });

  test('loads a settled head_review journal by dropping the field alone', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 1,
        merge_queue: [
          {
            bead_id: 'UI-1',
            resolution_rounds: 0,
            rebase_rounds: 0,
            resolution: null,
            authority: {
              id: 'authority-1',
              source: 'manual',
              granted_at: 1,
              requested_head_sha: HEAD,
              target_base: 'main'
            },
            head_review: {
              authority_id: 'authority-1',
              head_sha: HEAD,
              state: 'approved',
              reviewer: 'codex',
              effort: 'xhigh',
              reviewer_source: null,
              review_attempt_id: null,
              findings_digest: null,
              repair_attempt_id: null,
              repair_rounds: 0,
              approval_source: 'existing_current',
              receipt: `codex@${HEAD}`,
              failure_reason: null,
              updated_at: 2
            }
          }
        ]
      })
    );

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    // `approved`/`failed` had nowhere left to go: the gate re-judges them.
    expect(entry.authority).toMatchObject({ id: 'authority-1' });
    expect(entry.hold).toBeUndefined();
    expect('head_review' in entry).toBe(false);
  });
});

describe('unclassified wait migration', () => {
  test.each([
    'finished_without_result_line',
    'past_failure_line',
    'environment_line',
    'unknown_error'
  ])('migrates %s without starting a retry', (classification) => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        hold: {
          kind: 'systemic',
          cause: 'verify_red',
          since: 1,
          bead_ids: ['UI-1']
        },
        hold_history: [{ bead_id: 'UI-1', cause: 'unknown', at: 1 }],
        lineages: [
          {
            bead_id: 'UI-1',
            origin_attempt_id: 'old',
            cause: 'session_failed:is_error',
            attempts: 1,
            next_at: 120001
          }
        ],
        attempts: {
          old: {
            bead_id: 'UI-1',
            status: 'waiting',
            cause: 'session_failed:is_error',
            cause_detail: {
              recovery: { classification, reason: 'unclassified' }
            }
          },
          declared: {
            bead_id: 'UI-2',
            status: 'waiting',
            cause: 'session_recovery_wait',
            cause_detail: {
              recovery: {
                classification: 'session_recovery_wait',
                reason: 'unclassified'
              }
            }
          }
        }
      })
    );

    const loaded = createQueueStore().load(WS);

    expect(loaded).not.toHaveProperty('hold');
    expect(loaded).not.toHaveProperty('hold_history');
    expect(loaded.lineages).toEqual([]);
    expect(loaded.attempts.old).toMatchObject({
      status: 'failed',
      retry: { migrated: 'unclassified_wait', attempts: 0 }
    });
    expect(loaded.attempts.declared).toMatchObject({
      status: 'waiting',
      retry: null
    });
    expect(createQueueStore().load(WS).attempts.old.retry).toEqual(
      loaded.attempts.old.retry
    );
  });
});

describe('queue store retired experiment fields', () => {
  function writeLegacyQueue() {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          old: {
            bead_id: 'UI-1',
            status: 'running',
            bench_run: 'run-1',
            bench_verify: {
              ok: true,
              exit: 0,
              duration_ms: 5,
              head_sha: 'a'.repeat(40)
            },
            quickfix_landing: {
              cursor: 'bench_close',
              head_sha: null,
              reason: null
            }
          }
        }
      })
    );
  }

  test('drops the retired bench keys when an old queue loads', () => {
    writeLegacyQueue();

    const loaded = createQueueStore().load(WS);

    expect(loaded.attempts.old.status).toBe('running');
    expect(loaded.attempts.old).not.toHaveProperty('bench_run');
    expect(loaded.attempts.old).not.toHaveProperty('bench_verify');
  });

  test('drops a retired bench_close landing cursor when an old queue loads', () => {
    writeLegacyQueue();

    const loaded = createQueueStore().load(WS);

    expect(loaded.attempts.old.quickfix_landing).toEqual({
      cursor: null,
      head_sha: null,
      reason: null
    });
  });

  test('keeps a current landing cursor when a queue loads', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          cur: {
            bead_id: 'UI-2',
            status: 'running',
            quickfix_landing: {
              cursor: 'parent_close',
              head_sha: 'b'.repeat(40),
              reason: null
            }
          }
        }
      })
    );

    const loaded = createQueueStore().load(WS);

    expect(loaded.attempts.cur.quickfix_landing?.cursor).toBe('parent_close');
  });

  test('keeps a post_merge_jobs landing cursor through a save and reload (UI-1eag)', () => {
    const store = createQueueStore();
    store.load(WS);
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'jobs',
        bead_id: 'UI-3',
        quickfix_lane: true,
        quickfix_landing: {
          cursor: 'post_merge_jobs',
          head_sha: 'c'.repeat(40),
          reason: 'post_merge_job_failed'
        }
      }
    });

    const loaded = createQueueStore().load(WS);

    expect(loaded.attempts.jobs.quickfix_landing).toEqual({
      cursor: 'post_merge_jobs',
      head_sha: 'c'.repeat(40),
      reason: 'post_merge_job_failed'
    });
  });

  test('saves the queue without the retired bench keys', () => {
    writeLegacyQueue();
    const store = createQueueStore();
    store.load(WS);

    store.updateAttempt(WS, { attempt_id: 'old', patch: { pid: 4242 } });

    const saved = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(saved.attempts.old.pid).toBe(4242);
    expect(saved.attempts.old).not.toHaveProperty('bench_run');
    expect(saved.attempts.old).not.toHaveProperty('bench_verify');
    expect(saved.attempts.old.quickfix_landing.cursor).toBeNull();
  });
});

describe('queue store failure-tier fields (UI-5ym8)', () => {
  test('starts a fresh queue with no hold and no lineages', () => {
    const store = createQueueStore();

    const snap = store.snapshot(WS);

    expect(snap).not.toHaveProperty('hold');
    expect(snap.lineages).toEqual([]);
    expect(snap).not.toHaveProperty('hold_history');
  });

  test('round-trips the durable hold triple through a reload', () => {
    const store = createQueueStore();
    store.applyRetryEvent(WS, {
      event: {
        kind: 'retry_scheduled',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        cause: 'verify_cmd_spawn_error',
        at: 1000
      },
      now: 1000
    });

    const loaded = createQueueStore().load(WS);

    expect(loaded).not.toHaveProperty('hold');
    expect(loaded.lineages).toEqual([
      {
        bead_id: 'UI-1',
        origin_attempt_id: 'att-1',
        cause: 'verify_cmd_spawn_error',
        next_at: 1000 + 120000,
        attempts: 1
      }
    ]);
    expect(loaded).not.toHaveProperty('hold_history');
  });

  test('drops a malformed hold rather than refusing the load', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        hold: { kind: 'weird', cause: '', since: 'soon' },
        lineages: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2', cause: 'x' }],
        hold_history: [{ bead_id: 'UI-1' }]
      })
    );

    const loaded = createQueueStore().load(WS);

    expect(loaded).not.toHaveProperty('hold');
    expect(loaded.lineages).toEqual([
      {
        bead_id: 'UI-2',
        origin_attempt_id: null,
        cause: 'x',
        next_at: null,
        attempts: 1
      }
    ]);
    expect(loaded).not.toHaveProperty('hold_history');
  });

  test('returns the reducer effects alongside the persisted state', () => {
    const store = createQueueStore();

    const result = store.applyRetryEvent(WS, {
      event: {
        kind: 'retry_scheduled',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        cause: 'spawn_failed',
        at: 500
      },
      now: 500
    });

    expect(result.ok).toBe(true);
    expect(result.effects).toEqual([
      {
        kind: 'retry_scheduled',
        bead_id: 'UI-1',
        origin_attempt_id: 'att-1',
        next_at: 500 + 120000,
        attempts: 1
      }
    ]);
    expect(result).not.toHaveProperty('hold');
  });

  test('defaults the new attempt fields on a legacy record', () => {
    const attempt = makeAttempt({ attempt_id: 'a1', bead_id: 'UI-1' });

    expect(attempt.retry).toBe(null);
    expect(attempt.awaiting_user_present).toBe(false);
    expect(attempt.parked_resumed_at).toBe(null);
  });

  test('keeps a retry stamp and a free-form cause_detail through makeAttempt', () => {
    const attempt = makeAttempt({
      attempt_id: 'a1',
      bead_id: 'UI-1',
      status: 'retry_wait',
      retry: {
        cause: 'session_failed:is_error:api',
        attempts: 2,
        max: 3,
        next_at: 900,
        origin_attempt_id: 'a0'
      },
      cause_detail: {
        summary: 'API Error: 529 Overloaded',
        awaiting_user: null,
        bead_status: 'in_progress'
      }
    });

    expect(attempt.retry).toEqual({
      cause: 'session_failed:is_error:api',
      attempts: 2,
      max: 3,
      next_at: 900,
      origin_attempt_id: 'a0'
    });
    expect(attempt.cause_detail).toEqual({
      summary: 'API Error: 529 Overloaded',
      awaiting_user: null,
      bead_status: 'in_progress'
    });
  });

  test('drops a retry stamp that cannot name its cause', () => {
    const attempt = makeAttempt({
      attempt_id: 'a1',
      bead_id: 'UI-1',
      retry: /** @type {any} */ ({ attempts: 2 })
    });

    expect(attempt.retry).toBe(null);
  });

  test('stamps a parked attempt resumed exactly once', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a1', bead_id: 'UI-1' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: { status: 'parked', awaiting_user_present: true }
    });

    const first = store.markParkedResumed(WS, { attempt_id: 'a1', at: 700 });
    const second = store.markParkedResumed(WS, { attempt_id: 'a1', at: 800 });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(store.snapshot(WS).attempts.a1.parked_resumed_at).toBe(700);
  });

  test('supersedes a bead other retry_wait attempts', () => {
    const store = createQueueStore();
    for (const attempt_id of ['a1', 'a2', 'a3']) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id, bead_id: 'UI-1' }
      });
      store.updateAttempt(WS, {
        attempt_id,
        patch: { status: 'retry_wait' }
      });
    }
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'other', bead_id: 'UI-2' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'other',
      patch: { status: 'retry_wait' }
    });

    store.supersedeRetryAttempts(WS, {
      bead_id: 'UI-1',
      except_attempt_id: 'a3'
    });

    const snap = store.snapshot(WS);
    expect(snap.attempts.a1.status).toBe('superseded');
    expect(snap.attempts.a2.status).toBe('superseded');
    expect(snap.attempts.a3.status).toBe('retry_wait');
    expect(snap.attempts.other.status).toBe('retry_wait');
  });
});

describe('worker/queue-store record transfer', () => {
  /**
   * @param {{ timeline?: any }} [overrides]
   */
  function storeWithTimeline(overrides = {}) {
    const timeline =
      overrides.timeline || createBeadTimeline({ workspace_root: WS });
    return { store: createQueueStore({ timeline }), timeline };
  }

  /**
   * @param {any} store
   * @param {Partial<import('./queue-store.js').Attempt> & { attempt_id: string, bead_id: string }} attempt
   */
  function append(store, attempt) {
    return store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt
    });
  }

  /**
   * One attempt of `UI-rh8q` with the claim record a cut-off start leaves.
   *
   * @param {Partial<import('./queue-store.js').Attempt>} patch
   */
  function claimedAttempt(patch) {
    return {
      attempt_id: 'UI-rh8q-1798129000000-1',
      bead_id: 'UI-rh8q',
      claim_actor: 'bdui-UI-rh8q-1798129000000-1',
      finished_at: 1000,
      ...patch
    };
  }

  test.each(
    /** @type {const} */ ([
      ['superseded', 'pending'],
      ['superseded', 'written'],
      ['failed', 'pending'],
      ['failed', 'written']
    ])
  )(
    'keeps a processed %s attempt whose %s claim is still owed',
    (status, worker_claim) => {
      const { store } = storeWithTimeline();

      append(
        store,
        claimedAttempt({ status, worker_claim, dismissed_at: 1001 })
      );

      expect(
        store.snapshot(WS).attempts['UI-rh8q-1798129000000-1']
      ).toMatchObject({ status, worker_claim });
    }
  );

  test('moves a held attempt out once its claim is settled', () => {
    const { store } = storeWithTimeline();
    const attempt = claimedAttempt({
      status: 'superseded',
      worker_claim: 'pending'
    });
    append(store, attempt);

    store.updateAttempt(WS, {
      attempt_id: attempt.attempt_id,
      patch: { worker_claim: 'released' }
    });

    expect(store.snapshot(WS).attempts[attempt.attempt_id]).toBeUndefined();
    expect(
      createQueueStore().readAttempt(WS, 'UI-rh8q', attempt.attempt_id)
        ?.worker_claim
    ).toBe('released');
  });

  test.each([
    ['a done attempt', { status: 'done', worker_claim: 'written' }],
    [
      "a person's unconfirmed claim",
      {
        status: 'superseded',
        worker_claim: 'pending',
        claim_actor: 'bdui-operator'
      }
    ],
    [
      'an unconfirmed claim without a name',
      {
        status: 'superseded',
        worker_claim: 'pending',
        claim_actor: undefined
      }
    ]
  ])('moves %s out without waiting for its claim', (_name, patch) => {
    const { store } = storeWithTimeline();
    const attempt = claimedAttempt(/** @type {any} */ (patch));

    append(store, attempt);

    expect(store.snapshot(WS).attempts[attempt.attempt_id]).toBeUndefined();
  });

  test('refuses to roll back an unstarted attempt that still owes its claim', () => {
    const { store } = storeWithTimeline();
    const attempt = claimedAttempt({
      status: 'running',
      worker_claim: 'pending',
      finished_at: null
    });
    append(store, attempt);

    const result = store.rollbackUnstartedAttempt(WS, attempt.attempt_id);

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).attempts[attempt.attempt_id]).toBeDefined();
  });

  test("rolls back an unstarted attempt under a person's name", () => {
    const { store } = storeWithTimeline();
    const attempt = claimedAttempt({
      status: 'running',
      worker_claim: 'pending',
      claim_actor: 'operator',
      finished_at: null
    });
    append(store, attempt);

    const result = store.rollbackUnstartedAttempt(WS, attempt.attempt_id);

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).attempts[attempt.attempt_id]).toBeUndefined();
  });

  test('preserves the selected model, request ID and response through record transfer', () => {
    const { store } = storeWithTimeline();
    /** @type {Partial<import('./queue-store.js').Attempt>} */
    const fields = {
      runner: 'claude',
      model: 'opus',
      requested_model_id: 'claude-opus-5-4',
      model_observations: [
        {
          provider: 'claude',
          source: 'response',
          turn_id: 'reply',
          model: 'claude-opus-5-5'
        }
      ]
    };

    append(store, {
      attempt_id: 'model-history',
      bead_id: 'UI-model',
      status: 'discarded',
      ...fields
    });

    expect(store.snapshot(WS).attempts['model-history']).toBeUndefined();
    expect(
      createQueueStore().readAttemptsForBead(WS, 'UI-model')[0]
    ).toMatchObject(fields);
  });

  test('preserves preset identity when an attempt moves to permanent history', () => {
    const { store } = storeWithTimeline();
    const exec_preset = {
      id: 'p1',
      name: 'Profile',
      revision: 3,
      deviated_keys: ['impl_runtime']
    };

    append(store, {
      attempt_id: 'recorded',
      bead_id: 'UI-recorded',
      status: 'discarded',
      exec_preset
    });

    expect(store.snapshot(WS).attempts.recorded).toBeUndefined();
    expect(
      createQueueStore().readAttemptsForBead(WS, 'UI-recorded')[0].exec_preset
    ).toEqual(exec_preset);
  });

  test('keeps an undismissed failed attempt in the queue', () => {
    const { store } = storeWithTimeline();

    append(store, {
      attempt_id: 'a-fail',
      bead_id: 'UI-fail',
      status: 'failed',
      cause: 'session_failed'
    });

    expect(store.snapshot(WS).attempts['a-fail']).toBeDefined();
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-fail', 'a-fail'))).toBe(
      false
    );
  });

  test('keeps a parked attempt in the queue', () => {
    const { store } = storeWithTimeline();

    append(store, {
      attempt_id: 'a-park',
      bead_id: 'UI-park',
      status: 'parked'
    });

    expect(store.snapshot(WS).attempts['a-park']).toBeDefined();
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-park', 'a-park'))).toBe(
      false
    );
  });

  test('keeps a retry_wait attempt in the queue', () => {
    const { store } = storeWithTimeline();

    append(store, {
      attempt_id: 'a-retry',
      bead_id: 'UI-retry',
      status: 'retry_wait'
    });

    expect(store.snapshot(WS).attempts['a-retry']).toBeDefined();
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-retry', 'a-retry'))).toBe(
      false
    );
  });

  // 뒤집힌 단언 (UI-3v1h §5.4): 정리는 멤버십만 지우고 전역 target은 남긴다.
  test('removes only the membership of a transferred attempt and keeps the global target', () => {
    const { store } = storeWithTimeline();
    append(store, {
      attempt_id: 'held',
      bead_id: 'B1',
      status: 'running',
      runner: 'claude'
    });
    store.holdProviderAttempt(WS, {
      attempt_id: 'held',
      runner: 'claude',
      patch: { status: 'paused' },
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'old',
        detail: 'usage_limit',
        last_error: '',
        resets_at: null,
        rearm_count: 12,
        attempt_ids: ['held']
      }
    });

    store.updateAttempt(WS, {
      attempt_id: 'held',
      patch: { status: 'discarded', finished_at: 500 }
    });

    const queue = store.snapshot(WS);
    expect(queue.attempts.held).toBeUndefined();
    expect(queue.provider_hold_members).toEqual({});
    expect(queue.provider_hold.claude.targets).toEqual([
      expect.objectContaining({ account: 'old', attempt_ids: [] })
    ]);
  });

  test('drops an emptied account-unresolved target with its transferred attempt', () => {
    const { store } = storeWithTimeline();
    append(store, {
      attempt_id: 'held',
      bead_id: 'B1',
      status: 'running',
      runner: 'claude'
    });
    store.holdProviderAttempt(WS, {
      attempt_id: 'held',
      runner: 'claude',
      patch: { status: 'paused' },
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: null,
        detail: 'usage_limit',
        last_error: '',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: ['held']
      }
    });

    store.updateAttempt(WS, {
      attempt_id: 'held',
      patch: { status: 'discarded', finished_at: 500 }
    });

    expect(store.snapshot(WS).provider_hold).toEqual({});
  });

  test('transfers a failed attempt once it is dismissed', () => {
    const { store, timeline } = storeWithTimeline();
    append(store, {
      attempt_id: 'a-fail',
      bead_id: 'UI-fail',
      status: 'failed',
      finished_at: 500,
      cause_detail: { reason: 'session_failed', summary: 'API Error: 529' }
    });

    const dismissed = store.dismissAttempt(WS, {
      attempt_id: 'a-fail',
      expected_revision: store.snapshot(WS).revision
    });

    expect(dismissed.ok).toBe(true);
    expect(store.snapshot(WS).attempts['a-fail']).toBeUndefined();
    expect(
      JSON.parse(
        fs.readFileSync(attemptRecordPath(WS, 'UI-fail', 'a-fail'), 'utf8')
      )
    ).toMatchObject({ attempt_id: 'a-fail', status: 'failed' });
    expect(timeline.readTimeline('UI-fail')).toMatchObject([
      {
        event_id: 'attempt_failed:a-fail:terminal',
        at: 500,
        kind: 'attempt_failed',
        summary: '세션 실패 — API Error: 529'
      }
    ]);
  });

  test('says a dismissed code-only failure in words and keeps its code and landing incident', () => {
    const { store, timeline } = storeWithTimeline();
    append(store, {
      attempt_id: 'a-land',
      bead_id: 'UI-land',
      status: 'failed',
      finished_at: 600,
      cause: 'quickfix_landing_failed:base_contains_tip',
      cause_detail: { summary: 'quickfix_landing_failed:base_contains_tip' },
      quickfix_landing: {
        cursor: 'base_containment',
        head_sha: 'a'.repeat(40),
        reason: 'base_contains_tip',
        incident: 'a-land:landing:550'
      }
    });

    store.dismissAttempt(WS, {
      attempt_id: 'a-land',
      expected_revision: store.snapshot(WS).revision
    });

    const [line] = timeline.readTimeline('UI-land');
    expect(line).toMatchObject({
      kind: 'attempt_failed',
      code: 'quickfix_landing_failed:base_contains_tip',
      incident: 'a-land:landing:550'
    });
    expect(line.summary).toMatch(/^세션 실패 — /);
    expect(line.summary).not.toContain('quickfix_landing_failed');
  });

  test('keeps a done attempt whose completion saga still references its bead', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        attempts: {
          'a-done': { attempt_id: 'a-done', bead_id: 'UI-saga', status: 'done' }
        },
        completion_intents: {
          'UI-saga': {
            target_base: 'main',
            phase: 'gating',
            subject: {
              role: 'root',
              bead_id: 'UI-saga',
              pr_url: 'https://example.test/pr/1',
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null
          }
        }
      })
    );
    const { store } = storeWithTimeline();

    store.setSlots(WS, {
      expected_revision: store.snapshot(WS).revision,
      slots: 3
    });

    expect(store.snapshot(WS).attempts['a-done']).toBeDefined();
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-saga', 'a-done'))).toBe(
      false
    );
  });

  test('transfers a done attempt once its completion saga has finished', () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        attempts: {
          'a-done': {
            attempt_id: 'a-done',
            bead_id: 'UI-saga',
            status: 'done',
            finished_at: 700
          }
        },
        completion_intents: {
          'UI-saga': {
            target_base: 'main',
            phase: 'completed',
            subject: {
              role: 'root',
              bead_id: 'UI-saga',
              pr_url: 'https://example.test/pr/1',
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              merged_sha: 'c'.repeat(40)
            },
            active_op: null,
            terminal_reason: null
          }
        }
      })
    );
    const { store } = storeWithTimeline();

    store.setSlots(WS, {
      expected_revision: store.snapshot(WS).revision,
      slots: 3
    });

    expect(store.snapshot(WS).attempts['a-done']).toBeUndefined();
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-saga', 'a-done'))).toBe(
      true
    );
  });

  test('returns the union of live and transferred attempts for a bead', () => {
    const { store } = storeWithTimeline();
    append(store, {
      attempt_id: 'a-old',
      bead_id: 'UI-union',
      status: 'done',
      started_at: 100
    });

    append(store, {
      attempt_id: 'a-new',
      bead_id: 'UI-union',
      status: 'running',
      started_at: 200
    });

    expect(store.snapshot(WS).attempts['a-old']).toBeUndefined();
    expect(
      store.readAttemptsForBead(WS, 'UI-union').map((a) => a.attempt_id)
    ).toEqual(['a-old', 'a-new']);
  });

  test('prefers the live record over a transferred one with the same id', () => {
    const { store } = storeWithTimeline();
    append(store, {
      attempt_id: 'a-dup',
      bead_id: 'UI-dup',
      status: 'done',
      started_at: 100
    });

    append(store, {
      attempt_id: 'a-dup',
      bead_id: 'UI-dup',
      status: 'running',
      started_at: 300
    });

    const union = store.readAttemptsForBead(WS, 'UI-dup');

    expect(union).toHaveLength(1);
    expect(union[0]).toMatchObject({ attempt_id: 'a-dup', status: 'running' });
    expect(store.readAttempt(WS, 'UI-dup', 'a-dup')).toMatchObject({
      status: 'running'
    });
  });

  test('reads a transferred attempt that the queue no longer holds', () => {
    const { store } = storeWithTimeline();

    append(store, {
      attempt_id: 'a-gone',
      bead_id: 'UI-gone',
      status: 'discarded',
      log_path: '/tmp/session.jsonl'
    });

    expect(store.snapshot(WS).attempts['a-gone']).toBeUndefined();
    expect(store.readAttempt(WS, 'UI-gone', 'a-gone')).toMatchObject({
      attempt_id: 'a-gone',
      status: 'discarded',
      log_path: '/tmp/session.jsonl'
    });
    expect(store.readAttempt(WS, 'UI-gone', 'missing')).toBe(null);
  });

  test('keeps an unprocessed implementation failure when a review session of the same bead settles', () => {
    const { store } = storeWithTimeline();
    append(store, {
      attempt_id: 'a-impl',
      bead_id: 'UI-mixed',
      status: 'failed',
      cause: 'session_failed'
    });

    append(store, {
      attempt_id: 'review:authority-1',
      bead_id: 'UI-mixed',
      kind: 'review_session',
      status: 'done'
    });

    const attempts = store.snapshot(WS).attempts;
    expect(attempts['a-impl']).toBeDefined();
    expect(attempts['review:authority-1']).toBeDefined();
  });

  test('leaves a restarted process its running attempts after a transfer', () => {
    const { store } = storeWithTimeline();
    append(store, {
      attempt_id: 'a-settled',
      bead_id: 'UI-settled',
      status: 'done',
      started_at: 100
    });
    append(store, {
      attempt_id: 'a-live',
      bead_id: 'UI-live',
      status: 'running',
      started_at: 200,
      pid: 4242,
      process_identity: { pid: 4242, pgid: 4242, started_at: 200 }
    });

    const cold = createQueueStore();

    expect(cold.snapshot(WS).attempts['a-live']).toMatchObject({
      status: 'running',
      pid: 4242
    });
    expect(cold.snapshot(WS).attempts['a-settled']).toBeUndefined();
    expect(cold.readAttempt(WS, 'UI-settled', 'a-settled')).toMatchObject({
      status: 'done'
    });
  });

  test('withholds the transfer when the terminal timeline append fails', () => {
    const { store } = storeWithTimeline({
      timeline: {
        append: () => ({
          ok: false,
          reason: 'write_failed',
          detail: 'disk full'
        }),
        readTimeline: () => []
      }
    });

    const appended = append(store, {
      attempt_id: 'a-held',
      bead_id: 'UI-held',
      status: 'done'
    });

    expect(appended.ok).toBe(true);
    expect(store.snapshot(WS).attempts['a-held']).toBeDefined();
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-held', 'a-held'))).toBe(
      false
    );
  });

  test('transfers a withheld attempt on the next pass once the timeline recovers', () => {
    let fail_append = true;
    const real = createBeadTimeline({ workspace_root: WS });
    const { store } = storeWithTimeline({
      timeline: {
        /** @param {any} input */
        append: (input) =>
          fail_append
            ? { ok: false, reason: 'write_failed', detail: 'disk full' }
            : real.append(input),
        /** @param {string} bead_id */
        readTimeline: (bead_id) => real.readTimeline(bead_id)
      }
    });
    append(store, { attempt_id: 'a-late', bead_id: 'UI-late', status: 'done' });

    fail_append = false;
    store.setSlots(WS, {
      expected_revision: store.snapshot(WS).revision,
      slots: 3
    });

    expect(store.snapshot(WS).attempts['a-late']).toBeUndefined();
    expect(real.readTimeline('UI-late')).toHaveLength(1);
  });

  test('never transfers when no timeline is registered for the workspace', () => {
    const store = createQueueStore();

    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'a-legacy', bead_id: 'UI-legacy', status: 'done' }
    });

    expect(store.snapshot(WS).attempts['a-legacy']).toBeDefined();
  });
});

describe('worker/queue-store record transfer — 접미 불변식 (UI-e20c §3)', () => {
  /**
   * A raw queue file, so the INSERTION order of `attempts` is the fixture
   * rather than a by-product of how many transfer passes an append triggered.
   *
   * @param {Record<string, any>} attempts
   * @param {Record<string, any>} [extra]
   */
  function writeRawQueue(attempts, extra = {}) {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ revision: 3, attempts, ...extra })
    );
  }

  /**
   * @param {{ timeline?: any }} [overrides]
   */
  function storeWithTimeline(overrides = {}) {
    const timeline =
      overrides.timeline || createBeadTimeline({ workspace_root: WS });
    return { store: createQueueStore({ timeline }), timeline };
  }

  /**
   * Any persist runs one transfer pass; slots is the smallest one available.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function runTransferPass(store) {
    return store.setSlots(WS, {
      expected_revision: store.snapshot(WS).revision,
      slots: 3
    });
  }

  /**
   * @param {string} attempt_id
   * @param {string} bead_id
   * @param {Record<string, any>} [fields]
   */
  function rawAttempt(attempt_id, bead_id, fields = {}) {
    return { attempt_id, bead_id, status: 'done', ...fields };
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function liveAttemptIds(store) {
    return Object.keys(store.snapshot(WS).attempts);
  }

  test('transfers the processed prefix and leaves the running suffix', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-sfx', { finished_at: 100 }),
      'a-2': rawAttempt('a-2', 'UI-sfx', { finished_at: 200 }),
      'a-3': rawAttempt('a-3', 'UI-sfx', { status: 'running', started_at: 300 })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-3']);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-sfx', 'a-1'))).toBe(true);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-sfx', 'a-2'))).toBe(true);
  });

  test('transfers nothing behind an undismissed failure', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-hold', {
        status: 'failed',
        cause: 'session_failed',
        finished_at: 100
      }),
      'a-2': rawAttempt('a-2', 'UI-hold', { finished_at: 200 }),
      'a-3': rawAttempt('a-3', 'UI-hold', {
        status: 'running',
        started_at: 300
      })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-1', 'a-2', 'a-3']);
  });

  test('transfers an entire processed history that holds no lane', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-all', { finished_at: 100 }),
      'a-2': rawAttempt('a-2', 'UI-all', {
        status: 'failed',
        cause: 'session_failed',
        finished_at: 200,
        dismissed_at: 250
      }),
      'a-3': rawAttempt('a-3', 'UI-all', { finished_at: 300 })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual([]);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-all', 'a-2'))).toBe(true);
  });

  test('transfers a done attempt of a bead still waiting in the parallel lane', () => {
    const { store } = storeWithTimeline();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-lane'
    });

    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a-done', bead_id: 'UI-lane', status: 'done' }
    });

    expect(store.snapshot(WS).attempts['a-done']).toBeUndefined();
    expect(store.snapshot(WS).queue.map((entry) => entry.bead_id)).toEqual([
      'UI-lane'
    ]);
  });

  test('keeps a done attempt while its bead waits in pr_wait', () => {
    writeRawQueue(
      { 'a-done': rawAttempt('a-done', 'UI-pr', { finished_at: 100 }) },
      { pr_wait: [{ bead_id: 'UI-pr', added_at: 10 }] }
    );
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-done']);
  });

  test('leaves a halted failure judged handled across the transfer', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-halt', {
        status: 'failed',
        cause: 'session_failed',
        finished_at: 100,
        halted_auto_advance: true
      }),
      'a-2': rawAttempt('a-2', 'UI-halt', { finished_at: 200 }),
      'a-3': rawAttempt('a-3', 'UI-halt', {
        status: 'running',
        started_at: 300
      })
    });
    const { store } = storeWithTimeline();
    const before = createUnhandledFailurePredicate(store.snapshot(WS));

    runTransferPass(store);

    const after = createUnhandledFailurePredicate(store.snapshot(WS));
    const failure = store.snapshot(WS).attempts['a-1'];
    expect(before(failure)).toBe(false);
    expect(after(failure)).toBe(false);
  });

  test('orders the suffix by insertion even when the timestamps invert', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-clock', {
        status: 'failed',
        cause: 'session_failed',
        started_at: 900,
        finished_at: 950
      }),
      'a-2': rawAttempt('a-2', 'UI-clock', {
        started_at: 100,
        finished_at: 200
      })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-1', 'a-2']);
  });

  test('keeps the rest of a bead when a candidate cannot be recorded', () => {
    const real = createBeadTimeline({ workspace_root: WS });
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-torn', { finished_at: 100 }),
      'a-2': rawAttempt('a-2', 'UI-torn', { finished_at: 200 }),
      'a-3': rawAttempt('a-3', 'UI-torn', { finished_at: 300 })
    });
    const { store } = storeWithTimeline({
      timeline: {
        /** @param {any} input */
        append: (input) =>
          input.attempt_id === 'a-2'
            ? { ok: false, reason: 'write_failed', detail: 'disk full' }
            : real.append(input),
        /** @param {string} bead_id */
        readTimeline: (bead_id) => real.readTimeline(bead_id)
      }
    });

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-2', 'a-3']);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-torn', 'a-3'))).toBe(false);
  });

  test('keeps the rest of a bead when a record file cannot be written', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-eisdir', { finished_at: 100 }),
      'a-2': rawAttempt('a-2', 'UI-eisdir', { finished_at: 200 }),
      'a-3': rawAttempt('a-3', 'UI-eisdir', { finished_at: 300 })
    });
    // A directory where the atomic write wants its temp file is the smallest
    // real EISDIR this module can hit.
    fs.mkdirSync(`${attemptRecordPath(WS, 'UI-eisdir', 'a-2')}.tmp`, {
      recursive: true
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-2', 'a-3']);
  });

  test('keeps the rest of a bead behind a withheld repair-lane attempt', () => {
    writeRawQueue(
      {
        'r-1': rawAttempt('r-1', 'UI-repair', { finished_at: 100 }),
        'r-2': rawAttempt('r-2', 'UI-repair', { finished_at: 200 })
      },
      {
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'repairing',
            subject: {
              role: 'root',
              bead_id: 'UI-root',
              pr_url: 'https://example.test/pr/1',
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              merged_sha: null
            },
            active_op: { kind: 'repair', attempt_id: 'r-1' },
            terminal_reason: null
          }
        }
      }
    );
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['r-1', 'r-2']);
  });

  test('transfers a repair-lane bead on the pass after its retirement', () => {
    writeRawQueue(
      {
        'r-1': rawAttempt('r-1', 'UI-repair', { finished_at: 100 }),
        'r-2': rawAttempt('r-2', 'UI-repair', { finished_at: 200 })
      },
      {
        completion_intents: {
          'UI-root': {
            target_base: 'main',
            phase: 'repairing',
            subject: {
              role: 'root',
              bead_id: 'UI-root',
              pr_url: 'https://example.test/pr/1',
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              merged_sha: null
            },
            active_op: { kind: 'repair', attempt_id: 'r-1' },
            terminal_reason: null
          }
        }
      }
    );
    const { store } = storeWithTimeline();
    runTransferPass(store);
    store.retireRepairLane(WS, { root_bead_id: 'UI-root', at: 900 });

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual([]);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-repair', 'r-1'))).toBe(true);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-repair', 'r-2'))).toBe(true);
  });

  test('keeps a dismissed failure that still holds a serial lane', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-mutex', {
        status: 'failed',
        cause: 'session_failed',
        serial_lane_id: 's1',
        finished_at: 100,
        dismissed_at: 150
      })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-1']);
    expect([...activeLaneLineages(store.snapshot(WS)).keys()]).toEqual(['s1']);
  });

  test('keeps a superseded leaf that still holds a serial lane', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-sup', {
        status: 'superseded',
        serial_lane_id: 's1',
        finished_at: 100
      })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-1']);
  });

  test('transfers a lane-bound record once a newer attempt resumes from it', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-leaf', {
        status: 'failed',
        cause: 'session_failed',
        serial_lane_id: 's1',
        finished_at: 100,
        dismissed_at: 150
      }),
      'a-2': rawAttempt('a-2', 'UI-leaf', {
        status: 'running',
        serial_lane_id: 's1',
        resumed_from: 'a-1',
        started_at: 200
      })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-2']);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-leaf', 'a-1'))).toBe(true);
  });

  test('transfers a dismissed lane-bound failure once a newer attempt exists', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-newer', {
        status: 'failed',
        cause: 'session_failed',
        serial_lane_id: 's1',
        finished_at: 100,
        dismissed_at: 150
      }),
      'a-2': rawAttempt('a-2', 'UI-newer', {
        status: 'waiting',
        cause: 'prerequisite_unmet',
        serial_lane_id: 's1',
        started_at: 200,
        finished_at: 250
      })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);

    expect(liveAttemptIds(store)).toEqual(['a-2']);
    expect(fs.existsSync(attemptRecordPath(WS, 'UI-newer', 'a-1'))).toBe(true);
  });

  test('keeps a released failed leaf released across a partial transfer and a reload', () => {
    writeRawQueue({
      'a-1': rawAttempt('a-1', 'UI-partial', {
        status: 'failed',
        cause: 'session_failed',
        serial_lane_id: 's1',
        started_at: 900,
        dismissed_at: 950
      }),
      // Undismissed, so the suffix stops here and the pass stays partial. The
      // inverted clock makes this record the timestamp-latest once a-1 leaves.
      'a-2': rawAttempt('a-2', 'UI-partial', {
        status: 'failed',
        cause: 'session_failed',
        serial_lane_id: 's1',
        started_at: 800
      }),
      'a-3': rawAttempt('a-3', 'UI-partial', {
        status: 'waiting',
        cause: 'prerequisite_unmet',
        serial_lane_id: 's1',
        started_at: 100
      })
    });
    const { store } = storeWithTimeline();

    runTransferPass(store);
    const reloaded = createQueueStore().snapshot(WS);

    expect(Object.keys(reloaded.attempts)).toEqual(['a-2', 'a-3']);
    expect(activeLaneLineages(reloaded).size).toBe(0);
  });
});

describe('worker/queue-store — 레인 해제 집합 단일화 (UI-e20c §9)', () => {
  test('exports the lane-releasing statuses UI-8jau landed', () => {
    const members = [...LANE_RELEASING_ATTEMPT_STATUSES].sort();

    expect(members).toEqual(['discarded', 'done', 'stopped', 'waiting']);
  });

  test('leaves the scheduler no second copy of the releasing set', () => {
    const source = fs.readFileSync(
      new URL('./scheduler.js', import.meta.url),
      'utf8'
    );

    expect(source).not.toMatch(/const LANE_RELEASING_\w* = new Set/);
    // The scheduler's occupancy IS the store's one walk (UI-blx2 §3.4), which
    // reads `attemptHoldsSerialLane`.
    expect(activeLaneLineages).toBe(storeActiveLaneLineages);
  });
});

describe('worker/queue-store — 자동 리뷰 dispatch claim (2026-08-28 auto-review-dispatch §3/§5)', () => {
  const CLAIM_HEAD = 'a'.repeat(40);
  const MOVED_HEAD = 'b'.repeat(40);

  /** A held row with a manual authority, the state §4 judges. */
  function heldStore() {
    const ids = ['authority-1', 'authority-2'];
    const store = createQueueStore({
      now: () => 500,
      randomUUID: () => /** @type {string} */ (ids.shift())
    });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-UI-1', bead_id: 'UI-1' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-UI-1',
      patch: { status: 'done', finished_at: 1 }
    });
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1', head_sha: CLAIM_HEAD, target_base: 'main' }]
    });
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'review_receipt_missing', head_sha: CLAIM_HEAD },
      at: 7
    });
    return store;
  }

  /**
   * @param {Partial<{ authority_id: string, authority_source: 'manual'|'automatic', hold_reason: string, head_sha: string }>} [overrides]
   */
  function expectedFacts(overrides = {}) {
    return {
      authority_id: 'authority-1',
      /** @type {'manual'} */
      authority_source: 'manual',
      hold_reason: 'review_receipt_missing',
      head_sha: CLAIM_HEAD,
      ...overrides
    };
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} attempt_id
   */
  function clickReviewSession(store, attempt_id) {
    return store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1', head_sha: CLAIM_HEAD, target_base: 'main' }],
      review_session: { attempt_id, session_source: 'resume' }
    });
  }

  test('registers the auto attempt on the row existing authority', () => {
    const store = heldStore();
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      session_source: 'resume',
      expected: expectedFacts()
    });

    expect(claimed.ok).toBe(true);
    expect(store.snapshot(WS).revision).toBe(before + 1);
    expect(store.snapshot(WS).attempts['review:auto']).toMatchObject({
      bead_id: 'UI-1',
      kind: 'review_session',
      origin: 'auto',
      status: 'pending',
      authority_id: 'authority-1',
      head_sha: CLAIM_HEAD,
      continuation_mode: 'session'
    });
  });

  test('writes the active claim in that same write', () => {
    const store = heldStore();

    store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts()
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toEqual({
      head_sha: CLAIM_HEAD,
      attempt_id: 'review:auto',
      state: 'active',
      at: 500
    });
  });

  test('leaves the authority untouched when it claims', () => {
    const store = heldStore();

    store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts()
    });

    expect(store.snapshot(WS).merge_queue[0].authority).toMatchObject({
      id: 'authority-1',
      source: 'manual',
      requested_head_sha: CLAIM_HEAD
    });
  });

  test('rejects a claim on a row that has no authority', () => {
    const store = createQueueStore({ now: () => 500 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-UI-1', bead_id: 'UI-1' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-UI-1',
      patch: { status: 'done', finished_at: 1 }
    });
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'review_receipt_missing', head_sha: CLAIM_HEAD },
      at: 7
    });
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts()
    });

    expect(claimed).toMatchObject({ ok: false, reason: 'authority_missing' });
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).attempts['review:auto']).toBeUndefined();
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toBeUndefined();
  });

  test('rejects a claim while a review session is in flight', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts()
    });

    expect(claimed).toMatchObject({
      ok: false,
      reason: 'review_session_in_flight'
    });
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).attempts['review:auto']).toBeUndefined();
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      attempt_id: 'review:click'
    });
  });

  test('rejects a second claim on the head already claimed', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');
    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'failed',
      cause: 'session_failed:exit',
      hold_reason: 'review_receipt_missing',
      final_head_sha: CLAIM_HEAD,
      head_moved_by_session: false,
      at: 800
    });
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts()
    });

    expect(claimed).toMatchObject({
      ok: false,
      reason: 'review_dispatch_claimed'
    });
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).attempts['review:auto']).toBeUndefined();
  });

  test('rejects a claim at any head while the claim head is undetermined', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');
    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'failed',
      cause: 'session_failed:exit',
      hold_reason: 'review_receipt_missing',
      at: 800
    });
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'review_receipt_missing', head_sha: MOVED_HEAD },
      at: 900
    });
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts({ head_sha: MOVED_HEAD })
    });

    expect(claimed).toMatchObject({
      ok: false,
      reason: 'review_dispatch_claimed'
    });
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('rejects a claim whose expected authority id is stale', () => {
    const store = heldStore();
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts({ authority_id: 'authority-9' })
    });

    expect(claimed).toMatchObject({ ok: false, reason: 'claim_input_stale' });
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).attempts['review:auto']).toBeUndefined();
  });

  test('rejects a claim whose expected authority source is stale', () => {
    const store = heldStore();
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts({ authority_source: 'automatic' })
    });

    expect(claimed).toMatchObject({ ok: false, reason: 'claim_input_stale' });
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('rejects a claim whose expected hold reason is stale', () => {
    const store = heldStore();
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts({ hold_reason: 'review_receipt_stale' })
    });

    expect(claimed).toMatchObject({ ok: false, reason: 'claim_input_stale' });
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('rejects a claim whose expected head is stale', () => {
    const store = heldStore();
    const before = store.snapshot(WS).revision;

    const claimed = store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts({ head_sha: MOVED_HEAD })
    });

    expect(claimed).toMatchObject({ ok: false, reason: 'claim_input_stale' });
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('claims the head in the click write that registers the session', () => {
    const store = heldStore();
    const before = store.snapshot(WS).revision;

    const clicked = clickReviewSession(store, 'review:click');

    expect(clicked.review_session_registered).toBe(true);
    expect(store.snapshot(WS).revision).toBe(before + 1);
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toEqual({
      head_sha: CLAIM_HEAD,
      attempt_id: 'review:click',
      state: 'active',
      at: 500
    });
  });

  test('returns a complete no-op click while a review session is in flight', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');
    const before = store.snapshot(WS).revision;

    const again = store.enqueueMergeManual(WS, {
      expected_revision: before,
      entries: [{ bead_id: 'UI-1', head_sha: MOVED_HEAD, target_base: 'main' }]
    });

    expect(again).toMatchObject({
      ok: true,
      review_session_registered: false,
      reason: 'review_session_in_flight'
    });
    expect(store.snapshot(WS).revision).toBe(before);
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      authority: { id: 'authority-1', requested_head_sha: CLAIM_HEAD },
      hold: { reason: 'review_receipt_missing' },
      review_dispatch: { attempt_id: 'review:click', state: 'active' }
    });
  });

  test('enrols the unguarded beads of a mixed lane call', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'att-UI-2', bead_id: 'UI-2' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-2',
      attempt_id: 'att-UI-2',
      patch: { status: 'done', finished_at: 1 }
    });
    const before = store.snapshot(WS).revision;

    const enrolled = store.enqueueMergeManual(WS, {
      expected_revision: before,
      entries: [
        { bead_id: 'UI-1', head_sha: MOVED_HEAD, target_base: 'main' },
        { bead_id: 'UI-2', head_sha: MOVED_HEAD, target_base: 'main' }
      ]
    });

    expect(enrolled.ok).toBe(true);
    expect(
      store.snapshot(WS).merge_queue.map((entry) => entry.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
    expect(store.snapshot(WS).merge_queue[0]).toMatchObject({
      authority: { id: 'authority-1', requested_head_sha: CLAIM_HEAD },
      hold: { reason: 'review_receipt_missing' },
      review_dispatch: { attempt_id: 'review:click', state: 'active' }
    });
  });

  test('exhausts an active claim at the same head and writes nothing otherwise', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');
    const before = store.snapshot(WS).revision;

    store.expireReviewDispatchClaim(WS, {
      bead_id: 'UI-1',
      head_sha: MOVED_HEAD
    });
    const untouched = store.snapshot(WS).merge_queue[0].review_dispatch;
    store.expireReviewDispatchClaim(WS, {
      bead_id: 'UI-1',
      head_sha: CLAIM_HEAD
    });

    expect(untouched).toMatchObject({ state: 'active' });
    expect(store.snapshot(WS).revision).toBe(before + 1);
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: CLAIM_HEAD,
      attempt_id: 'review:click',
      state: 'exhausted'
    });
  });

  test('deletes the claim when the receipt settles current', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');

    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'current',
      final_head_sha: MOVED_HEAD,
      at: 800
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toBeUndefined();
  });

  test('exhausts the claim on its own head when the head did not move', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');

    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'failed',
      cause: 'receipt_not_current',
      final_head_sha: CLAIM_HEAD,
      head_moved_by_session: true,
      at: 800
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toEqual({
      head_sha: CLAIM_HEAD,
      attempt_id: 'review:click',
      state: 'exhausted',
      at: 800
    });
  });

  test('carries the claim to the final head the session itself pushed', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');

    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'failed',
      cause: 'session_failed:exit',
      final_head_sha: MOVED_HEAD,
      head_moved_by_session: true,
      at: 800
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: MOVED_HEAD,
      state: 'exhausted'
    });
  });

  test('keeps the claim head when something else moved the head', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');

    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'failed',
      cause: 'session_failed:exit',
      final_head_sha: MOVED_HEAD,
      head_moved_by_session: false,
      at: 800
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: CLAIM_HEAD,
      state: 'exhausted'
    });
  });

  test('exhausts the claim with no head when the move is unjudged', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');

    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'failed',
      cause: 'session_failed:exit',
      final_head_sha: MOVED_HEAD,
      head_moved_by_session: null,
      at: 800
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: null,
      state: 'exhausted'
    });
  });

  test('exhausts the claim with no head when no final head was observed', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');

    store.settleReviewSession(WS, {
      attempt_id: 'review:click',
      outcome: 'failed',
      cause: 'session_failed:exit',
      at: 800
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      head_sha: null,
      state: 'exhausted'
    });
  });

  test('leaves the claim untouched when another attempt settles', () => {
    const store = heldStore();
    store.claimAutoReviewDispatch(WS, {
      bead_id: 'UI-1',
      attempt_id: 'review:auto',
      expected: expectedFacts()
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'review:stray',
        bead_id: 'UI-1',
        kind: 'review_session',
        status: 'pending',
        authority_id: 'authority-1',
        head_sha: CLAIM_HEAD
      }
    });

    store.settleReviewSession(WS, {
      attempt_id: 'review:stray',
      outcome: 'failed',
      cause: 'session_failed:exit',
      final_head_sha: MOVED_HEAD,
      head_moved_by_session: true,
      at: 800
    });

    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toEqual({
      head_sha: CLAIM_HEAD,
      attempt_id: 'review:auto',
      state: 'active',
      at: 500
    });
  });

  test('keeps the claim when only the hold is released', () => {
    const store = heldStore();
    clickReviewSession(store, 'review:click');

    store.setMergeHold(WS, { bead_id: 'UI-1', hold: null, at: 900 });

    expect(store.snapshot(WS).merge_queue[0].hold).toBeUndefined();
    expect(store.snapshot(WS).merge_queue[0].review_dispatch).toMatchObject({
      attempt_id: 'review:click',
      state: 'active'
    });
  });

  test('preserves the slot wait when the field is omitted', () => {
    const store = heldStore();
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'review_receipt_missing',
        head_sha: CLAIM_HEAD,
        auto_review_wait: 'slot'
      },
      at: 900
    });

    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: { reason: 'review_receipt_stale', head_sha: CLAIM_HEAD },
      at: 950
    });

    expect(store.snapshot(WS).merge_queue[0].hold).toMatchObject({
      reason: 'review_receipt_stale',
      auto_review_wait: 'slot'
    });
  });

  test('writes nothing when the same slot wait repeats', () => {
    const store = heldStore();
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'review_receipt_missing',
        head_sha: CLAIM_HEAD,
        auto_review_wait: 'slot'
      },
      at: 900
    });
    const before = store.snapshot(WS).revision;

    const again = store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'review_receipt_missing',
        head_sha: CLAIM_HEAD,
        auto_review_wait: 'slot'
      },
      at: 950
    });

    expect(again.ok).toBe(false);
    expect(store.snapshot(WS).revision).toBe(before);
  });

  test('clears the slot wait when null is passed explicitly', () => {
    const store = heldStore();
    store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'review_receipt_missing',
        head_sha: CLAIM_HEAD,
        auto_review_wait: 'slot'
      },
      at: 900
    });

    const cleared = store.setMergeHold(WS, {
      bead_id: 'UI-1',
      hold: {
        reason: 'review_receipt_missing',
        head_sha: CLAIM_HEAD,
        auto_review_wait: null
      },
      at: 950
    });

    expect(cleared.ok).toBe(true);
    expect(store.snapshot(WS).merge_queue[0].hold?.auto_review_wait).toBe(
      undefined
    );
  });
});

describe('worker/queue-store — review_dispatch 정규화 (2026-08-28 auto-review-dispatch §3.1)', () => {
  const HEAD = 'a'.repeat(40);

  /**
   * @param {Record<string, unknown>} row
   */
  function seedRow(row) {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        merge_queue: [
          {
            bead_id: 'UI-1',
            resolution_rounds: 0,
            rebase_rounds: 0,
            resolution: null,
            ...row
          }
        ]
      })
    );
  }

  test('loads an old queue.json that has no claim at all', () => {
    seedRow({});

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry).toMatchObject({ bead_id: 'UI-1' });
    expect(entry.review_dispatch).toBeUndefined();
  });

  test('round-trips a well-formed claim', () => {
    seedRow({
      review_dispatch: {
        head_sha: HEAD.toUpperCase(),
        attempt_id: 'review:1',
        state: 'active',
        at: 12
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.review_dispatch).toEqual({
      head_sha: HEAD,
      attempt_id: 'review:1',
      state: 'active',
      at: 12
    });
  });

  test('keeps an exhausted claim whose head is undetermined', () => {
    seedRow({
      review_dispatch: {
        head_sha: null,
        attempt_id: 'review:1',
        state: 'exhausted',
        at: 12
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.review_dispatch).toMatchObject({
      head_sha: null,
      state: 'exhausted'
    });
  });

  test('drops a claim whose head is neither a sha nor null', () => {
    seedRow({
      review_dispatch: {
        head_sha: 'not-a-sha',
        attempt_id: 'review:1',
        state: 'active',
        at: 12
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.review_dispatch).toBeUndefined();
  });

  test('drops an active claim that names no head', () => {
    seedRow({
      review_dispatch: {
        head_sha: null,
        attempt_id: 'review:1',
        state: 'active',
        at: 12
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.review_dispatch).toBeUndefined();
  });

  test('drops a claim whose state is outside the enum', () => {
    seedRow({
      review_dispatch: {
        head_sha: HEAD,
        attempt_id: 'review:1',
        state: 'running',
        at: 12
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.review_dispatch).toBeUndefined();
  });

  test('drops a claim that names no attempt', () => {
    seedRow({
      review_dispatch: { head_sha: HEAD, state: 'exhausted', at: 12 }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.review_dispatch).toBeUndefined();
  });

  test('keeps a persisted slot wait on the hold', () => {
    seedRow({
      hold: {
        reason: 'review_receipt_missing',
        head_sha: HEAD,
        since: 4,
        auto_review_wait: 'slot'
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.hold).toMatchObject({ auto_review_wait: 'slot' });
  });

  test('drops an unknown wait value from the hold', () => {
    seedRow({
      hold: {
        reason: 'review_receipt_missing',
        head_sha: HEAD,
        since: 4,
        auto_review_wait: 'runner'
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.hold).toMatchObject({ reason: 'review_receipt_missing' });
    expect(entry.hold?.auto_review_wait).toBeUndefined();
  });

  test('round-trips the lost base update of a GitHub hold (UI-aui8 §3.2)', () => {
    seedRow({
      hold: {
        reason: 'github_unreachable',
        head_sha: HEAD,
        since: 4,
        wait_point: 'resolution',
        base_update: { head_sha: HEAD.toUpperCase(), base_ref: 'main' }
      }
    });

    const entry = createQueueStore().snapshot(WS).merge_queue[0];

    expect(entry.hold?.base_update).toEqual({
      head_sha: HEAD,
      base_ref: 'main'
    });
  });
});

describe('waiting attempt records (선행 대기 계층 §4.5)', () => {
  test('keeps a waiting attempt in queue.json', () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'att-wait', bead_id: 'A' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-wait',
      patch: { status: 'waiting', finished_at: 1000 }
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'att-gone', bead_id: 'B' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-gone',
      patch: { status: 'discarded', finished_at: 1000 }
    });

    const moved = transferableAttempts(store.snapshot(WS)).map(
      (attempt) => attempt.attempt_id
    );

    expect(moved).toEqual(['att-gone']);
  });

  test('counts a waiting attempt as no longer owning its bead', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'A' });
    store.place(WS, { expected_revision: 1, bead_id: 'B' });
    store.appendAttempt(WS, {
      expected_revision: 2,
      attempt: { attempt_id: 'att-B', bead_id: 'B' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-B',
      patch: { status: 'waiting', finished_at: 1000 }
    });

    const r = store.applySerialGroup(WS, {
      expected_revision: store.snapshot(WS).revision,
      lane: 's1',
      ordered_bead_ids: ['A', 'B']
    });

    expect(r.ok).toBe(true);
  });
});

describe('worker/queue-store deploy effect evidence', () => {
  const effect = {
    effect_confirmed: true,
    effect_commit: 'a'.repeat(40),
    source: 'runtime_health',
    exit_code: 124,
    signal: null,
    warnings: [
      { step: 'deploy-run', state: 'unconfirmed', detail: 'timeout' },
      { step: 'health_watch', state: 'missing' }
    ]
  };

  /**
   * Settle one deployment and read it back from the saved file.
   *
   * @param {Record<string, any>} settlement
   */
  function reload(settlement) {
    const store = createQueueStore();
    store.ensureRepoOperation(WS, {
      operation_id: 'op-a',
      repo_id: WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-source', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'a'.repeat(40),
      target_base: 'main',
      target_sha: 'a'.repeat(40),
      script_mode: '100755',
      script_blob_sha: 'b'.repeat(40)
    });
    store.settleRepoOperation(WS, {
      operation_id: 'op-a',
      attempt_id: store.snapshot(WS).repo_operations['op-a'].attempt_id,
      exit_code: 0,
      signal: null,
      ...settlement
    });
    return createQueueStore().snapshot(WS).repo_operations['op-a'];
  }

  test('keeps the evidence of a completed deployment across a reload', () => {
    const operation = reload({ effect_evidence: effect });

    expect(operation.effect_evidence).toEqual(effect);
  });

  test('drops the evidence from a failed deployment', () => {
    const operation = reload({ exit_code: 1, effect_evidence: effect });

    expect(operation).not.toHaveProperty('effect_evidence');
  });

  test('drops only the warnings it cannot read', () => {
    const operation = reload({
      effect_evidence: {
        ...effect,
        warnings: [{ step: 'x', state: 'done' }, null, ...effect.warnings]
      }
    });

    expect(operation.effect_evidence?.warnings).toEqual(effect.warnings);
  });

  test('drops evidence that names no commit', () => {
    const operation = reload({
      effect_evidence: { ...effect, effect_commit: 'main' }
    });

    expect(operation).not.toHaveProperty('effect_evidence');
  });
});

describe('worker/queue-store operation recovery handoff', () => {
  const key = 'a'.repeat(64);
  const recovery = {
    classification: 'local_code_defect',
    disposition: 'repair',
    reason: null,
    code_defect: true,
    prover: 'deterministic_owned_script_failure',
    handoff: null
  };

  /**
   * @param {any} store
   * @param {string} [operation_id]
   * @param {boolean} [failed]
   */
  function seed(store, operation_id = 'op-a', failed = true) {
    store.ensureRepoOperation(WS, {
      operation_id,
      repo_id: WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-source', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'a'.repeat(40),
      target_base: 'main',
      target_sha: 'a'.repeat(40),
      script_mode: '100755',
      script_blob_sha: 'b'.repeat(40)
    });
    if (failed) {
      store.settleRepoOperation(WS, {
        operation_id,
        attempt_id: store.snapshot(WS).repo_operations[operation_id].attempt_id,
        exit_code: 2,
        signal: null,
        failure: {
          code: 'script_failed',
          fingerprint: key,
          interrupted: false,
          detail: 'original'
        }
      });
      store.recordRepoOperationRecovery(WS, { operation_id, recovery });
    }
  }

  test('reserves one key and rejects a competing key', () => {
    const store = createQueueStore({ now: () => 100 });
    seed(store);

    const first = store.reserveRepairHandoff(WS, { operation_id: 'op-a', key });
    const repeat = store.reserveRepairHandoff(WS, {
      operation_id: 'op-a',
      key
    });
    const other = store.reserveRepairHandoff(WS, {
      operation_id: 'op-a',
      key: 'b'.repeat(64)
    });

    expect([first, repeat, other]).toEqual([
      { ok: true, existing: false },
      { ok: true, existing: true },
      { ok: false, existing: true }
    ]);
    expect(
      store.snapshot(WS).repo_operations['op-a'].recovery?.handoff?.reserved_at
    ).toBe(100);
  });

  test('refuses handoff writes on a nonterminal operation', () => {
    const store = createQueueStore();
    seed(store, 'queued', false);

    expect(
      store.recordRepoOperationRecovery(WS, {
        operation_id: 'queued',
        recovery
      }).ok
    ).toBe(false);
    expect(
      store.reserveRepairHandoff(WS, { operation_id: 'queued', key }).ok
    ).toBe(false);
    expect(
      store.recordRepairHandoffBead(WS, {
        operation_id: 'queued',
        key,
        handoff_bead_id: 'UI-repair',
        state: 'bead_recorded'
      }).ok
    ).toBe(false);
    expect(
      store.recordRepairHandoffError(WS, {
        operation_id: 'queued',
        key,
        error: 'failed'
      }).ok
    ).toBe(false);
  });

  test('preserves a reservation and error across restart normalization', () => {
    const store = createQueueStore();
    seed(store);
    store.reserveRepairHandoff(WS, { operation_id: 'op-a', key });
    store.recordRepairHandoffError(WS, {
      operation_id: 'op-a',
      key,
      error: 'bd unavailable'
    });
    const before = store.snapshot(WS).repo_operations['op-a'];

    const after = createQueueStore().snapshot(WS).repo_operations['op-a'];

    expect(after).toEqual(before);
  });

  test('adopts the same repair Bead across two operations', () => {
    const store = createQueueStore();
    seed(store);
    seed(store, 'op-b');
    store.reserveRepairHandoff(WS, { operation_id: 'op-a', key });
    store.recordRepairHandoffBead(WS, {
      operation_id: 'op-a',
      key,
      handoff_bead_id: 'UI-repair',
      state: 'bead_recorded'
    });

    expect(
      store.reserveRepairHandoff(WS, { operation_id: 'op-b', key })
    ).toEqual({ ok: false, existing: true });
    expect(
      store.recordRepairHandoffBead(WS, {
        operation_id: 'op-b',
        key,
        handoff_bead_id: 'UI-repair',
        state: 'reused'
      }).ok
    ).toBe(true);
    expect(
      createQueueStore().snapshot(WS).repo_operations['op-b'].recovery?.handoff
    ).toMatchObject({ state: 'reused', handoff_bead_id: 'UI-repair' });
  });

  test('blocks a competing operation while the same key is only reserved', () => {
    const store = createQueueStore();
    seed(store);
    seed(store, 'op-b');
    store.reserveRepairHandoff(WS, { operation_id: 'op-a', key });

    expect(
      store.reserveRepairHandoff(WS, { operation_id: 'op-b', key }).ok
    ).toBe(false);
  });

  test('allows a new reservation only after the recorded issue is confirmed closed', () => {
    const store = createQueueStore();
    seed(store);
    seed(store, 'op-b');
    store.reserveRepairHandoff(WS, { operation_id: 'op-a', key });
    store.recordRepairHandoffBead(WS, {
      operation_id: 'op-a',
      key,
      handoff_bead_id: 'UI-closed',
      state: 'bead_recorded'
    });

    expect(
      store.reserveRepairHandoff(WS, {
        operation_id: 'op-b',
        key,
        closed_handoff_bead_ids: ['UI-closed']
      }).ok
    ).toBe(true);
  });

  test('preserves raw failure and the handoff when classification is replayed', () => {
    const store = createQueueStore();
    seed(store);
    store.reserveRepairHandoff(WS, { operation_id: 'op-a', key });
    const before = store.snapshot(WS).repo_operations['op-a'];

    store.recordRepoOperationRecovery(WS, { operation_id: 'op-a', recovery });

    expect(store.snapshot(WS).repo_operations['op-a']).toEqual(before);
  });

  test('refuses replacing a recorded Bead or recording it under another key', () => {
    const store = createQueueStore();
    seed(store);
    store.reserveRepairHandoff(WS, { operation_id: 'op-a', key });
    store.recordRepairHandoffBead(WS, {
      operation_id: 'op-a',
      key,
      handoff_bead_id: 'UI-one',
      state: 'bead_recorded'
    });

    expect(
      store.recordRepairHandoffBead(WS, {
        operation_id: 'op-a',
        key,
        handoff_bead_id: 'UI-two',
        state: 'bead_recorded'
      }).ok
    ).toBe(false);
    expect(
      store.recordRepairHandoffBead(WS, {
        operation_id: 'op-a',
        key: 'b'.repeat(64),
        handoff_bead_id: 'UI-one',
        state: 'bead_recorded'
      }).ok
    ).toBe(false);
  });

  test.each([
    {},
    { ...recovery, handoff: {} },
    { ...recovery, code_defect: 'yes' },
    {
      ...recovery,
      handoff: {
        key,
        state: 'bead_recorded',
        handoff_bead_id: null,
        recorded_at: null,
        reserved_at: 1,
        error: null
      }
    }
  ])('drops malformed optional recovery %j', (malformed) => {
    const store = createQueueStore();
    seed(store);
    const file = queueFilePath(WS);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    persisted.repo_operations['op-a'].recovery = malformed;
    fs.writeFileSync(file, JSON.stringify(persisted));

    const operation = createQueueStore().snapshot(WS).repo_operations['op-a'];

    expect(operation).not.toHaveProperty('recovery');
    expect(operation.failure?.detail).toBe('original');
  });
});

describe('worker/queue-store — check that never got a seat (UI-eliy)', () => {
  /** @param {any} store */
  function holdVerify(store) {
    store.ensureRepoOperation(WS, {
      operation_id: 'op-verify',
      repo_id: WS,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-1', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      target_sha: 'a'.repeat(40),
      verify_head_sha: 'a'.repeat(40),
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40)
    });
    const { attempt_id } = store.snapshot(WS).repo_operations['op-verify'];
    store.startRepoOperation(WS, {
      operation_id: 'op-verify',
      attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 2 },
      log_path: '/tmp/op-verify.log'
    });
    return store.holdRepoOperationForSeat(WS, {
      operation_id: 'op-verify',
      attempt_id,
      log_digest: 'd'.repeat(64),
      finished_at: 9
    });
  }

  test('reloads a verify held without a seat from disk', () => {
    const held = holdVerify(createQueueStore());

    const reloaded = createQueueStore().snapshot(WS);

    expect(held.ok).toBe(true);
    expect(reloaded.repo_operations['op-verify']).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'seat_wait_expired',
      exit_code: 124,
      finished_at: 9,
      process_identity: null,
      failure: null,
      retry: null
    });
  });

  test('grants the one notice of a held verify once across a restart', () => {
    const store = createQueueStore();
    holdVerify(store);

    const claims = [store, createQueueStore()].map((owner) =>
      owner.claimRepoOperationWaitNotice(WS, { operation_id: 'op-verify' })
    );

    expect(claims.map((claim) => claim.ok)).toEqual([true, false]);
  });

  test('reloads the resubmission a person gave a verify', () => {
    createQueueStore().ensureRepoOperation(WS, {
      operation_id: 'op-again',
      repo_id: WS,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-1', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40),
      retry_of: 'op-verify',
      resubmit_id: 'answer-1'
    });

    const { repo_operations } = createQueueStore().snapshot(WS);

    expect(repo_operations['op-again'].resubmit_id).toBe('answer-1');
  });
});

describe('worker/queue-store — post-merge job ledger (UI-i60a §3)', () => {
  const JOB_KEY = '10-reindex@1111111111111111111111111111111111111111';

  /**
   * The prerecord a job operation makes before the ledger names it.
   *
   * @param {any} store
   * @param {string} operation_id
   * @param {string} [blob]
   */
  function prerecordJob(store, operation_id, blob = '1'.repeat(40)) {
    store.ensureRepoOperation(WS, {
      operation_id,
      repo_id: WS,
      kind: 'job',
      subjects: [{ bead_id: 'UI-1', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'a'.repeat(40),
      target_base: 'main',
      target_sha: 'a'.repeat(40),
      script_path: 'repo-ops/post-merge.d/10-reindex',
      script_mode: '100755',
      script_blob_sha: blob
    });
  }

  /**
   * @param {any} store
   * @param {{ success?: boolean }} [options]
   */
  function seedRepair(store, options = {}) {
    const successor_key = `10-reindex@${'2'.repeat(40)}`;
    prerecordJob(store, 'job-old');
    const old = store.snapshot(WS).repo_operations['job-old'];
    store.settleRepoOperation(WS, {
      operation_id: 'job-old',
      attempt_id: old.attempt_id,
      exit_code: 1,
      signal: null
    });
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old',
      repo_id: WS
    });
    prerecordJob(store, 'job-new', '2'.repeat(40));
    store.recordPostMergeJobIntent(WS, {
      key: successor_key,
      operation_id: 'job-new',
      repo_id: WS,
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });
    if (options.success) {
      const fresh = store.snapshot(WS).repo_operations['job-new'];
      store.startRepoOperation(WS, {
        operation_id: 'job-new',
        attempt_id: fresh.attempt_id,
        process_identity: { pid: 2, pgid: 2, started_at: 2 },
        log_path: '/tmp/job-new.log'
      });
      store.settleRepoOperation(WS, {
        operation_id: 'job-new',
        attempt_id: fresh.attempt_id,
        exit_code: 0,
        signal: null
      });
    }
    return successor_key;
  }

  test('creates a kind job operation record', () => {
    const store = createQueueStore();

    prerecordJob(store, 'job-1');

    expect(store.snapshot(WS).repo_operations['job-1']).toMatchObject({
      kind: 'job',
      state: 'queued',
      target_sha: 'a'.repeat(40),
      script_path: 'repo-ops/post-merge.d/10-reindex'
    });
  });

  test('reloads a kind job operation record from disk', () => {
    const store = createQueueStore();
    prerecordJob(store, 'job-1');

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.repo_operations['job-1'].kind).toBe('job');
  });

  test('records an intent naming the operation about to run', () => {
    const store = createQueueStore();

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'intent',
      operation_id: 'job-1',
      repo_id: WS
    });
  });

  describe('on a key a forced result applied', () => {
    const PASSED = 'a'.repeat(40);
    const OTHER = 'b'.repeat(40);

    /**
     * Ask for a new run of the key after `job-1`, for the merge `reopen_for`
     * names.
     *
     * @param {{ bead_id: string, merged_sha: string }} [reopen_for]
     * @param {{ exit_code?: number }} [first] - How `job-1` really ended.
     */
    function askAgain(reopen_for, { exit_code = 1 } = {}) {
      const store = createQueueStore();
      prerecordJob(store, 'job-1');
      store.recordPostMergeJobIntent(WS, {
        key: JOB_KEY,
        operation_id: 'job-1',
        repo_id: WS
      });
      store.settleRepoOperation(WS, {
        operation_id: 'job-1',
        attempt_id: store.snapshot(WS).repo_operations['job-1'].attempt_id,
        exit_code,
        signal: null
      });
      if (exit_code === 0) {
        store.applyPostMergeJob(WS, { key: JOB_KEY, operation_id: 'job-1' });
      }
      store.forceRepoOperationResult(WS, {
        operation_id: 'job-1',
        forced: {
          request_id: 'pass-the-job',
          action: 'pass',
          actor: { kind: 'click' },
          reason: null,
          skipped_checks: []
        },
        merged_shas: { 'UI-1': PASSED }
      });
      const applied = store.snapshot(WS).post_merge_jobs[JOB_KEY].state;
      prerecordJob(store, 'job-2');
      const { ok } = store.recordPostMergeJobIntent(WS, {
        key: JOB_KEY,
        operation_id: 'job-2',
        repo_id: WS,
        expect_operation_id: 'job-1',
        supersede_operation_id: 'job-1',
        ...(reopen_for ? { reopen_for } : {})
      });
      return {
        applied,
        ok,
        ledger: createQueueStore().load(WS).post_merge_jobs[JOB_KEY]
      };
    }

    test('records a new intent for another merge of the Bead', () => {
      const { applied, ok, ledger } = askAgain({
        bead_id: 'UI-1',
        merged_sha: OTHER
      });

      expect(applied).toBe('applied');
      expect(ok).toBe(true);
      expect(ledger).toMatchObject({ state: 'intent', operation_id: 'job-2' });
      expect(ledger.forced).toBeUndefined();
    });

    test.each([
      { what: 'nobody named a merge', reopen_for: undefined },
      {
        what: 'the merge is the one that passed',
        reopen_for: { bead_id: 'UI-1', merged_sha: PASSED }
      },
      {
        what: 'another Bead asks',
        reopen_for: { bead_id: 'UI-2', merged_sha: OTHER }
      },
      {
        what: 'the job really succeeded',
        reopen_for: { bead_id: 'UI-1', merged_sha: OTHER },
        first: { exit_code: 0 }
      }
    ])('stays applied when $what', ({ reopen_for, first }) => {
      const { ok, ledger } = askAgain(reopen_for, first);

      expect(ok).toBe(false);
      expect(ledger).toMatchObject({ state: 'applied', operation_id: 'job-1' });
    });
  });

  test('settles an intent as applied for the operation it names', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.applyPostMergeJob(WS, {
      key: JOB_KEY,
      operation_id: 'job-1'
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].state).toBe('applied');
  });

  test('refuses to settle a key for an operation it does not name', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.applyPostMergeJob(WS, {
      key: JOB_KEY,
      operation_id: 'job-other'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].state).toBe('intent');
  });

  test('refuses to reopen an applied key as a new intent', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });
    store.applyPostMergeJob(WS, { key: JOB_KEY, operation_id: 'job-1' });

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-2',
      repo_id: WS
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1'
    });
  });

  test('swaps the named operation in one mutation on a retry re-record', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-2',
      repo_id: WS,
      expect_operation_id: 'job-1'
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'intent',
      operation_id: 'job-2'
    });
  });

  test('refuses a swap whose expected operation is not the one named', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-3',
      repo_id: WS,
      expect_operation_id: 'job-2'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].operation_id).toBe(
      'job-1'
    );
  });

  test('refuses a second first-claim on a key already held as intent', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-2',
      repo_id: WS
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].operation_id).toBe(
      'job-1'
    );
  });

  test('records the supersede lineage in the mutation that swaps the pointer', () => {
    const store = createQueueStore();
    prerecordJob(store, 'job-1');
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-2',
      repo_id: WS,
      expect_operation_id: 'job-1',
      supersede_operation_id: 'job-1'
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).repo_operations['job-1'].superseded_by).toBe(
      'job-2'
    );
  });

  test('reserves a failed predecessor and corrective intent atomically', () => {
    const store = createQueueStore();
    const successor_key = `10-reindex@${'2'.repeat(40)}`;
    prerecordJob(store, 'job-old');
    const old = store.snapshot(WS).repo_operations['job-old'];
    store.settleRepoOperation(WS, {
      operation_id: 'job-old',
      attempt_id: old.attempt_id,
      exit_code: 1,
      signal: null
    });
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old',
      repo_id: WS
    });
    prerecordJob(store, 'job-new', '2'.repeat(40));

    const result = store.recordPostMergeJobIntent(WS, {
      key: successor_key,
      operation_id: 'job-new',
      repo_id: WS,
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).post_merge_jobs).toMatchObject({
      [JOB_KEY]: {
        state: 'intent',
        repair: { key: successor_key, operation_id: 'job-new' }
      },
      [successor_key]: {
        state: 'intent',
        replaces: { key: JOB_KEY, operation_id: 'job-old' }
      }
    });
  });

  test('settles corrective success without rewriting predecessor failure', () => {
    const store = createQueueStore();
    const successor_key = `10-reindex@${'2'.repeat(40)}`;
    prerecordJob(store, 'job-old');
    const old = store.snapshot(WS).repo_operations['job-old'];
    store.settleRepoOperation(WS, {
      operation_id: 'job-old',
      attempt_id: old.attempt_id,
      exit_code: 17,
      signal: null
    });
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old',
      repo_id: WS
    });
    prerecordJob(store, 'job-new', '2'.repeat(40));
    store.recordPostMergeJobIntent(WS, {
      key: successor_key,
      operation_id: 'job-new',
      repo_id: WS,
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });
    const fresh = store.snapshot(WS).repo_operations['job-new'];
    store.startRepoOperation(WS, {
      operation_id: 'job-new',
      attempt_id: fresh.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 2 },
      log_path: '/tmp/job-new.log'
    });
    store.settleRepoOperation(WS, {
      operation_id: 'job-new',
      attempt_id: fresh.attempt_id,
      exit_code: 0,
      signal: null
    });

    const result = store.applyPostMergeJob(WS, {
      key: successor_key,
      operation_id: 'job-new',
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].state).toBe(
      'superseded'
    );
    expect(store.snapshot(WS).repo_operations['job-old']).toMatchObject({
      state: 'failed',
      exit_code: 17,
      superseded_by: 'job-new'
    });
  });

  test.each([
    ['omitted predecessor', undefined],
    ['mismatched predecessor', { key: JOB_KEY, operation_id: 'job-other' }]
  ])('refuses repair settlement with %s', (_label, replaces) => {
    const store = createQueueStore();
    const successor_key = seedRepair(store, { success: true });
    const before = store.snapshot(WS).post_merge_jobs;

    const result = store.applyPostMergeJob(WS, {
      key: successor_key,
      operation_id: 'job-new',
      ...(replaces ? { replaces } : {})
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs).toEqual(before);
  });

  test('adopts the same completed succession idempotently', () => {
    const store = createQueueStore();
    const successor_key = seedRepair(store, { success: true });
    const input = {
      key: successor_key,
      operation_id: 'job-new',
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    };
    store.applyPostMergeJob(WS, input);
    const settled = store.snapshot(WS).post_merge_jobs;

    const result = store.applyPostMergeJob(WS, input);

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).post_merge_jobs).toEqual(settled);
  });

  test('round-trips a completed succession through disk', () => {
    const store = createQueueStore();
    const successor_key = seedRepair(store, { success: true });
    store.applyPostMergeJob(WS, {
      key: successor_key,
      operation_id: 'job-new',
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.post_merge_jobs).toMatchObject({
      [JOB_KEY]: {
        state: 'superseded',
        repair: { key: successor_key, operation_id: 'job-new' }
      },
      [successor_key]: {
        state: 'applied',
        replaces: { key: JOB_KEY, operation_id: 'job-old' }
      }
    });
  });

  test('lets only one competing corrective reservation win', () => {
    const store = createQueueStore();
    seedRepair(store);
    const winner = `10-reindex@${'2'.repeat(40)}`;
    const loser = `10-reindex@${'3'.repeat(40)}`;
    prerecordJob(store, 'job-other', '3'.repeat(40));

    const result = store.recordPostMergeJobIntent(WS, {
      key: loser,
      operation_id: 'job-other',
      repo_id: WS,
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].repair).toMatchObject({
      key: winner,
      operation_id: 'job-new'
    });
    expect(store.snapshot(WS).post_merge_jobs[loser]).toBeUndefined();
  });

  test('rejects nested repair before changing either ledger link', () => {
    const store = createQueueStore();
    const middle_key = seedRepair(store);
    const middle = store.snapshot(WS).repo_operations['job-new'];
    store.settleRepoOperation(WS, {
      operation_id: 'job-new',
      attempt_id: middle.attempt_id,
      exit_code: 1,
      signal: null
    });
    const newest_key = `10-reindex@${'3'.repeat(40)}`;
    prerecordJob(store, 'job-newest', '3'.repeat(40));
    const before = store.snapshot(WS).post_merge_jobs;

    const result = store.recordPostMergeJobIntent(WS, {
      key: newest_key,
      operation_id: 'job-newest',
      repo_id: WS,
      replaces: { key: middle_key, operation_id: 'job-new' }
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs).toEqual(before);
    expect(store.snapshot(WS).post_merge_jobs[newest_key]).toBeUndefined();
  });

  test('moves both corrective and predecessor pointers on corrective retry', () => {
    const store = createQueueStore();
    const successor_key = `10-reindex@${'2'.repeat(40)}`;
    prerecordJob(store, 'job-old');
    const old = store.snapshot(WS).repo_operations['job-old'];
    store.settleRepoOperation(WS, {
      operation_id: 'job-old',
      attempt_id: old.attempt_id,
      exit_code: 1,
      signal: null
    });
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old',
      repo_id: WS
    });
    prerecordJob(store, 'job-repair-1', '2'.repeat(40));
    store.recordPostMergeJobIntent(WS, {
      key: successor_key,
      operation_id: 'job-repair-1',
      repo_id: WS,
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });
    const first = store.snapshot(WS).repo_operations['job-repair-1'];
    store.settleRepoOperation(WS, {
      operation_id: 'job-repair-1',
      attempt_id: first.attempt_id,
      exit_code: 1,
      signal: null
    });
    prerecordJob(store, 'job-repair-2', '2'.repeat(40));

    const result = store.recordPostMergeJobIntent(WS, {
      key: successor_key,
      operation_id: 'job-repair-2',
      repo_id: WS,
      expect_operation_id: 'job-repair-1',
      supersede_operation_id: 'job-repair-1',
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).post_merge_jobs[successor_key].operation_id).toBe(
      'job-repair-2'
    );
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].repair).toMatchObject({
      operation_id: 'job-repair-2'
    });
    expect(
      store.snapshot(WS).repo_operations['job-repair-1'].superseded_by
    ).toBe('job-repair-2');
  });

  test('refuses an old-blob retry after a corrective reservation', () => {
    const store = createQueueStore();
    const successor_key = `10-reindex@${'2'.repeat(40)}`;
    prerecordJob(store, 'job-old');
    const old = store.snapshot(WS).repo_operations['job-old'];
    store.settleRepoOperation(WS, {
      operation_id: 'job-old',
      attempt_id: old.attempt_id,
      exit_code: 1,
      signal: null
    });
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old',
      repo_id: WS
    });
    prerecordJob(store, 'job-repair', '2'.repeat(40));
    store.recordPostMergeJobIntent(WS, {
      key: successor_key,
      operation_id: 'job-repair',
      repo_id: WS,
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });
    prerecordJob(store, 'job-old-retry');

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old-retry',
      repo_id: WS,
      expect_operation_id: 'job-old',
      supersede_operation_id: 'job-old'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY]).toMatchObject({
      operation_id: 'job-old',
      repair: { key: successor_key, operation_id: 'job-repair' }
    });
    expect(store.snapshot(WS).repo_operations['job-old'].superseded_by).toBe(
      null
    );
  });

  test('leaves the ledger pointer unchanged when the supersede is refused', () => {
    const store = createQueueStore();
    prerecordJob(store, 'job-1');
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-2',
      repo_id: WS,
      expect_operation_id: 'job-1',
      supersede_operation_id: 'job-absent'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).post_merge_jobs[JOB_KEY].operation_id).toBe(
      'job-1'
    );
  });

  test('refuses to supersede an operation that already names a successor', () => {
    const store = createQueueStore();
    prerecordJob(store, 'job-1');
    store.supersedeRepoOperation(WS, {
      operation_id: 'job-1',
      successor_id: 'job-other'
    });
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });

    const result = store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-2',
      repo_id: WS,
      expect_operation_id: 'job-1',
      supersede_operation_id: 'job-1'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).repo_operations['job-1'].superseded_by).toBe(
      'job-other'
    );
  });

  test('round-trips an applied ledger entry through disk', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });
    store.applyPostMergeJob(WS, { key: JOB_KEY, operation_id: 'job-1' });

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1',
      repo_id: WS
    });
  });

  test('drops a malformed stored ledger entry instead of keeping it', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });
    const queue_path = queueFilePath(WS);
    const stored = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    stored.post_merge_jobs['20-broken@' + '2'.repeat(40)] = {
      state: 'applied'
    };
    fs.writeFileSync(queue_path, JSON.stringify(stored));

    const reloaded = createQueueStore().snapshot(WS);

    expect(Object.keys(reloaded.post_merge_jobs)).toEqual([JOB_KEY]);
  });

  test('normalizes a missing ledger to an empty map', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-1',
      repo_id: WS
    });
    const queue_path = queueFilePath(WS);
    const stored = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    delete stored.post_merge_jobs;
    fs.writeFileSync(queue_path, JSON.stringify(stored));

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.post_merge_jobs).toEqual({});
  });

  test('fails closed and preserves disk when a repair link is malformed', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old',
      repo_id: WS
    });
    const queue_path = queueFilePath(WS);
    const stored = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    stored.post_merge_jobs[JOB_KEY].repair = {
      key: 'missing',
      operation_id: 'job-new'
    };
    const original = JSON.stringify(stored);
    fs.writeFileSync(queue_path, original);

    expect(() => createQueueStore().snapshot(WS)).toThrow(
      `post_merge_job_repair_malformed:${JOB_KEY}`
    );
    expect(fs.readFileSync(queue_path, 'utf8')).toBe(original);
  });

  test('fails closed on a damaged superseded row without a repair field', () => {
    const store = createQueueStore();
    store.recordPostMergeJobIntent(WS, {
      key: JOB_KEY,
      operation_id: 'job-old',
      repo_id: WS
    });
    const queue_path = queueFilePath(WS);
    const stored = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    stored.post_merge_jobs[JOB_KEY] = { state: 'superseded' };
    const original = JSON.stringify(stored);
    fs.writeFileSync(queue_path, original);

    expect(() => createQueueStore().snapshot(WS)).toThrow(
      `post_merge_job_repair_malformed:${JOB_KEY}`
    );
    expect(fs.readFileSync(queue_path, 'utf8')).toBe(original);
  });

  test.each([
    [
      'script path',
      (/** @type {any} */ operation) =>
        (operation.script_path = 'repo-ops/post-merge.d/other')
    ],
    [
      'success evidence',
      (/** @type {any} */ operation) => (operation.exit_code = 9)
    ],
    [
      'success signal',
      (/** @type {any} */ operation) => (operation.signal = 'SIGTERM')
    ],
    [
      'missing invocation evidence',
      (/** @type {any} */ operation) => (operation.started_at = null)
    ]
  ])('fails closed on linked %s mismatch', (_label, damage) => {
    const store = createQueueStore();
    const successor_key = seedRepair(store, { success: true });
    store.applyPostMergeJob(WS, {
      key: successor_key,
      operation_id: 'job-new',
      replaces: { key: JOB_KEY, operation_id: 'job-old' }
    });
    const queue_path = queueFilePath(WS);
    const stored = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    damage(stored.repo_operations['job-new']);
    const original = JSON.stringify(stored);
    fs.writeFileSync(queue_path, original);

    expect(() => createQueueStore().snapshot(WS)).toThrow(
      'post_merge_job_repair_malformed:'
    );
    expect(fs.readFileSync(queue_path, 'utf8')).toBe(original);
  });

  test.each([
    ['partial applied pair', (/** @type {any} */ stored) => void stored],
    [
      'failed successor evidence',
      (/** @type {any} */ stored) => {
        stored.repo_operations['job-new'].state = 'failed';
        stored.repo_operations['job-new'].exit_code = 1;
        stored.repo_operations['job-new'].failure = {
          code: 'script_failed',
          fingerprint: '',
          detail: '',
          interrupted: false
        };
      }
    ]
  ])('fails closed on %s', (_label, damage) => {
    const store = createQueueStore();
    const successor_key = seedRepair(store, { success: true });
    const queue_path = queueFilePath(WS);
    const stored = JSON.parse(fs.readFileSync(queue_path, 'utf8'));
    stored.post_merge_jobs[successor_key].state = 'applied';
    damage(stored);
    const original = JSON.stringify(stored);
    fs.writeFileSync(queue_path, original);

    expect(() => createQueueStore().snapshot(WS)).toThrow(
      'post_merge_job_repair_malformed:'
    );
    expect(fs.readFileSync(queue_path, 'utf8')).toBe(original);
  });
});

describe('worker/queue-store discard abandonment', () => {
  /**
   * Create one requested operation that failed.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function seedOperation(store) {
    const operation_id = 'discard-abandon';
    const bead_id = 'UI-abandon';
    store.createDiscardOperation(WS, {
      expected_revision: store.snapshot(WS).revision,
      operation: {
        operation_id,
        bead_id,
        attempt_id: 'attempt-abandon',
        source_snapshot: { repo: '/repo', branch: bead_id }
      }
    });
    store.failDiscardOperation(WS, {
      operation_id,
      expected_phase: 'requested',
      reason: 'archive_failed'
    });
    return { operation_id, bead_id };
  }

  test('preserves failure and lane state on success', () => {
    const store = createQueueStore({ now: () => 500 });
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-abandon',
      lane: 's1'
    });
    store.recordAdmission(WS, {
      bead_id: 'UI-abandon',
      reason: 'worktree_stale_work'
    });
    // A cleanup failure describes a `pr_wait` member, so the preserved record
    // belongs to a merged bead rather than the waiting one (UI-a9ky).
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a-merged', bead_id: 'UI-merged' }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-merged',
      attempt_id: 'a-merged',
      patch: { status: 'done' }
    });
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-merged',
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed'
    });
    const { operation_id } = seedOperation(store);
    const before = store.snapshot(WS);

    const result = store.forceAbandonDiscardOperation(WS, {
      operation_id,
      resume: 'continued',
      done: []
    });

    expect(result.queue.discard_operations[operation_id]).toMatchObject({
      phase: 'abandoned',
      last_error: 'archive_failed',
      abandoned_at: 500,
      abandon_resume: 'continued'
    });
    expect(result.queue.serial_lanes).toEqual(before.serial_lanes);
    expect(result.queue.admission).toEqual(before.admission);
    expect(result.queue.cleanup_failed).toEqual(before.cleanup_failed);
    expect(result.queue.attempts).toEqual(before.attempts);
  });

  test('normalizes abandonment fields after restart', () => {
    const store = createQueueStore({ now: () => 700 });
    const { operation_id } = seedOperation(store);
    store.forceAbandonDiscardOperation(WS, {
      operation_id,
      resume: 'gone',
      done: ['pr_closed']
    });

    const restarted = createQueueStore().snapshot(WS);

    expect(restarted.discard_operations[operation_id]).toMatchObject({
      phase: 'abandoned',
      last_error: 'archive_failed',
      abandoned_at: 700,
      abandon_resume: 'gone',
      receipts: {
        forced_abandon: { at: 700, phase: 'requested', done: ['pr_closed'] }
      }
    });
  });

  test('releases active guards and permits a new operation', () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-abandon',
      lane: 's1'
    });
    const { operation_id, bead_id } = seedOperation(store);
    store.forceAbandonDiscardOperation(WS, {
      operation_id,
      resume: null,
      done: []
    });

    const moved = store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id,
      lane: 'parallel'
    });
    const active_after_abandon = store.activeDiscardBeadIds(WS).has(bead_id);
    const next = store.createDiscardOperation(WS, {
      expected_revision: store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-next',
        bead_id,
        source_snapshot: { repo: '/repo', branch: bead_id }
      }
    });

    expect(active_after_abandon).toBe(false);
    expect(moved.ok).toBe(true);
    expect(next.ok).toBe(true);
    expect(next.reused).not.toBe(true);
    expect(next.operation?.operation_id).toBe('discard-next');
  });

  test('stops holding its bead record once abandoned', () => {
    const store = createQueueStore();
    const { bead_id } = seedOperation(store);
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'att-abandon', bead_id }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-abandon',
      patch: { status: 'discarded', finished_at: 1000 }
    });
    const held_while_failed = transferableAttempts(store.snapshot(WS)).map(
      (attempt) => attempt.attempt_id
    );

    store.forceAbandonDiscardOperation(WS, {
      operation_id: 'discard-abandon',
      resume: null,
      done: []
    });

    expect(held_while_failed).toEqual([]);
    expect(
      transferableAttempts(store.snapshot(WS)).map(
        (attempt) => attempt.attempt_id
      )
    ).toEqual(['att-abandon']);
  });

  test('stops refusing serial grouping once abandoned', () => {
    const store = createQueueStore();
    store.place(WS, { expected_revision: 0, bead_id: 'UI-abandon' });
    store.place(WS, { expected_revision: 1, bead_id: 'UI-other' });
    seedOperation(store);
    const refused = store.applySerialGroup(WS, {
      expected_revision: store.snapshot(WS).revision,
      lane: 's1',
      ordered_bead_ids: ['UI-abandon', 'UI-other']
    });

    store.forceAbandonDiscardOperation(WS, {
      operation_id: 'discard-abandon',
      resume: null,
      done: []
    });
    const grouped = store.applySerialGroup(WS, {
      expected_revision: store.snapshot(WS).revision,
      lane: 's1',
      ordered_bead_ids: ['UI-abandon', 'UI-other']
    });

    expect(refused.ok).toBe(false);
    expect(grouped.ok).toBe(true);
    expect(grouped.queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual(
      ['UI-abandon', 'UI-other']
    );
  });
});

describe('대기 레인 이동이 added_at을 다시 찍는다 (§3.3 회귀)', () => {
  /**
   * A store whose clock the test moves, so `added_at` can be read as a value
   * this file chose rather than wall time.
   *
   * @param {{ at: number }} clock
   */
  function storeOn(clock) {
    return createQueueStore({ now: () => clock.at });
  }

  test('re-stamps added_at when place moves a row to another waiting lane', () => {
    const clock = { at: 1000 };
    const store = storeOn(clock);
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'B1'
    });

    clock.at = 5000;
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'B1',
      lane: 's1'
    });

    expect(store.snapshot(WS).serial_lanes[0].entries[0].added_at).toBe(5000);
  });

  test('re-stamps added_at when applySerialGroup re-seats a group', () => {
    const clock = { at: 1000 };
    const store = storeOn(clock);
    let rev = store.snapshot(WS).revision;
    for (const bead_id of ['B1', 'B2']) {
      rev = store.place(WS, { expected_revision: rev, bead_id }).queue.revision;
    }

    clock.at = 5000;
    store.applySerialGroup(WS, {
      expected_revision: rev,
      lane: 's1',
      ordered_bead_ids: ['B1', 'B2']
    });

    expect(
      store.snapshot(WS).serial_lanes[0].entries.map((e) => e.added_at)
    ).toEqual([5000, 5000]);
  });

  test('keeps added_at when a row is reordered inside one lane', () => {
    const clock = { at: 1000 };
    const store = storeOn(clock);
    let rev = store.snapshot(WS).revision;
    for (const bead_id of ['B1', 'B2']) {
      rev = store.place(WS, { expected_revision: rev, bead_id }).queue.revision;
    }

    clock.at = 5000;
    store.reorder(WS, {
      expected_revision: rev,
      bead_id: 'B2',
      to_index: 0
    });

    expect(
      store.snapshot(WS).queue.map((entry) => [entry.bead_id, entry.added_at])
    ).toEqual([
      ['B2', 1000],
      ['B1', 1000]
    ]);
  });
});

describe('queue-store guard mirror fields (guard-hook-bypass-result-judgment §2/§3)', () => {
  /**
   * Append one attempt and hand back the store plus its record.
   */
  function seed() {
    const store = createQueueStore();
    const rev = store.place(WS, { expected_revision: 0, bead_id: 'UI-1' }).queue
      .revision;
    const appended = store.appendAttempt(WS, {
      expected_revision: rev,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    return { store, attempt: appended.queue.attempts['att-1'] };
  }

  test('defaults both fields to null', () => {
    const { attempt } = seed();

    expect(attempt.guard_mirror).toBeNull();
    expect(attempt.guard_pending).toBeNull();
  });

  test('keeps guard_mirror across updateAttempt and a cold reload', () => {
    const { store } = seed();

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { guard_mirror: 'verified' }
    });

    expect(updated.queue.attempts['att-1'].guard_mirror).toBe('verified');
    expect(createQueueStore().load(WS).attempts['att-1'].guard_mirror).toBe(
      'verified'
    );
  });

  test('drops an unknown guard_mirror value onto null', () => {
    const { store } = seed();

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: /** @type {any} */ ({ guard_mirror: 'maybe' })
    });

    expect(updated.queue.attempts['att-1'].guard_mirror).toBeNull();
  });

  test('keeps guard_pending across updateAttempt and a cold reload', () => {
    const { store } = seed();
    const pending = [
      {
        tool_use_id: 'toolu_1',
        command: 'git -c core.hooksPath=/dev/null diff',
        at: 1_700_000_000_000,
        log_offset: 4096
      }
    ];

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { guard_pending: pending }
    });

    expect(updated.queue.attempts['att-1'].guard_pending).toEqual(pending);
    expect(createQueueStore().load(WS).attempts['att-1'].guard_pending).toEqual(
      pending
    );
  });

  test('drops a guard_pending entry with no tool_use_id', () => {
    const { store } = seed();

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: /** @type {any} */ ({
        guard_pending: [{ command: 'git status', at: 1, log_offset: null }]
      })
    });

    expect(updated.queue.attempts['att-1'].guard_pending).toEqual([]);
  });

  test('preserves a guard_kill object that carries confirmed_by', () => {
    const { store } = seed();
    const guard_kill = {
      reason: 'hook_bypass_blocked',
      command: 'git -c core.hooksPath=/dev/null diff',
      at: 1_700_000_000_000,
      confirmed_by: 'tool_result'
    };

    const updated = store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: /** @type {any} */ ({ guard_kill })
    });

    expect(updated.queue.attempts['att-1'].guard_kill).toEqual(guard_kill);
    expect(createQueueStore().load(WS).attempts['att-1'].guard_kill).toEqual(
      guard_kill
    );
  });
});

describe('worker/queue-store — PR 대기 보관 (UI-sd12)', () => {
  const HEAD = 'a'.repeat(40);

  /**
   * Park beads in `pr_wait` the way a finished implementation attempt does.
   *
   * @param {string[]} bead_ids
   */
  function parkedStore(bead_ids) {
    const store = createQueueStore({ now: () => 500 });
    for (const bead_id of bead_ids) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: `att-${bead_id}`,
          bead_id,
          target_base: 'main',
          base_oid: 'b'.repeat(40)
        }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done', finished_at: 1 }
      });
    }
    return store;
  }

  function reviewEnrollment() {
    const bead_id = 'UI-1';
    const store = parkedStore([bead_id]);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    /**
     * @param {string} head_sha
     * @param {boolean} [review_hold]
     */
    const enroll = (head_sha, review_hold = true) => {
      const entry = {
        bead_id,
        head_sha,
        target_base: 'main',
        review_hold,
        completion: {
          source_attempt_id: 'att-UI-1',
          target_base: 'main',
          subject: {
            role: /** @type {const} */ ('root'),
            bead_id,
            pr_url: 'https://github.com/o/r/pull/1',
            head_sha,
            base_sha: 'b'.repeat(40),
            merged_sha: null
          }
        }
      };
      return store.enqueueMergeAuto(WS, { entries: [entry] });
    };
    /** @param {boolean} [all] */
    const cancel = (all = false) =>
      store.cancelMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        bead_id,
        all
      });
    enroll(HEAD);
    return { store, enroll, cancel, bead_id };
  }

  test.each([false, true])(
    'remembers a pre-hold cancellation with bulk %s across reload',
    (all) => {
      const { store, cancel, enroll, bead_id } = reviewEnrollment();

      store.__clearCacheForTest();
      cancel(all);
      enroll(HEAD);

      expect(store.snapshot(WS)).toMatchObject({
        merge_queue: [],
        auto_merge_skips: {
          [bead_id]: { reason: 'review_hold_cancelled', head_sha: HEAD }
        }
      });
    }
  );

  test('clears the cancelled head when a green candidate is enrolled', () => {
    const { cancel, enroll, bead_id } = reviewEnrollment();
    expect(cancel().queue.auto_merge_skips[bead_id]).toBeDefined();

    const result = enroll(HEAD, false);

    expect(result.queue).toMatchObject({
      merge_queue: [{ bead_id }],
      auto_merge_skips: {}
    });
  });

  test('prunes a cancelled head when its PR leaves the waiting lane', () => {
    const { store, cancel, bead_id } = reviewEnrollment();
    expect(cancel().queue.auto_merge_skips[bead_id]).toBeDefined();

    const result = store.enqueueMergeAuto(WS, { entries: [], present_ids: [] });

    expect(result.queue.auto_merge_skips).toEqual({});
  });

  test('clears the cancelled head on a manual click', () => {
    const { store, cancel, bead_id } = reviewEnrollment();
    expect(cancel().queue.auto_merge_skips[bead_id]).toBeDefined();

    const result = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id, head_sha: HEAD, target_base: 'main' }]
    });

    expect(result.queue).toMatchObject({
      merge_queue: [{ bead_id, authority: { source: 'manual' } }],
      auto_merge_skips: {}
    });
  });

  test('records the head of a legacy review hold on cancellation', () => {
    const { store, bead_id } = reviewEnrollment();
    store.dequeueMerge(WS, bead_id);
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id, head_sha: HEAD, target_base: 'main' }]
    });
    const held_head = 'c'.repeat(40);
    store.setMergeHold(WS, {
      bead_id,
      hold: { reason: 'review_receipt_stale', head_sha: held_head },
      at: 500
    });

    const result = store.cancelMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id
    });

    expect(result.queue.auto_merge_skips[bead_id]).toMatchObject({
      reason: 'review_hold_cancelled',
      head_sha: held_head
    });
  });

  test('clears automatic review enrollment when flipping auto merge off', () => {
    const { store } = reviewEnrollment();

    const result = store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: false,
      clear_waiting: true
    });

    expect(result.queue).toMatchObject({
      merge_queue: [],
      auto_merge_skips: {}
    });
  });

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} bead_id
   * @param {boolean} [on]
   */
  function shelve(store, bead_id, on = true) {
    return store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id,
      on
    });
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string[]} bead_ids
   */
  function enrollAuto(store, bead_ids) {
    return store.enqueueMergeAuto(WS, {
      entries: bead_ids.map((bead_id) => ({
        bead_id,
        head_sha: HEAD,
        target_base: 'main'
      }))
    });
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function enqueueManual(store) {
    return store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1', head_sha: HEAD, target_base: 'main' }]
    });
  }

  /**
   * A pr_wait root whose completion intent sits in the merge queue.
   */
  function completionStore() {
    const store = parkedStore(['UI-1']);
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      source_attempt_id: 'att-UI-1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-1',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: HEAD,
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    return store;
  }

  test('defaults a legacy queue to nothing shelved', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ revision: 2, pr_wait: [{ bead_id: 'UI-1' }] })
    );

    const q = createQueueStore().snapshot(WS);

    expect(q.merge_shelved).toEqual({});
  });

  test('shelves an automatically queued row and drops its entry in one revision', () => {
    const store = parkedStore(['UI-1', 'UI-2']);
    enrollAuto(store, ['UI-1', 'UI-2']);
    const revision = store.snapshot(WS).revision;

    const result = shelve(store, 'UI-1');

    expect(result.ok).toBe(true);
    expect(result.queue.revision).toBe(revision + 1);
    expect(result.queue.merge_shelved).toEqual({ 'UI-1': { at: 500 } });
    expect(result.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-2']);
  });

  test('refuses a stale revision and leaves the queue as it was', () => {
    const store = parkedStore(['UI-1']);
    enrollAuto(store, ['UI-1']);
    const before = store.snapshot(WS);

    const result = store.setMergeShelved(WS, {
      expected_revision: before.revision - 1,
      bead_id: 'UI-1',
      on: true
    });

    expect(result.conflict).toBe(true);
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('drops a manual authority entry when shelving', () => {
    const store = parkedStore(['UI-1']);
    enqueueManual(store);

    const result = shelve(store, 'UI-1');

    expect(result.ok).toBe(true);
    expect(result.queue.merge_queue).toEqual([]);
  });

  test('settles the review session of the dropped entry in the same write', () => {
    const store = parkedStore(['UI-1']);
    enqueueManual(store);
    store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review:1',
      patch: {
        bead_id: 'UI-1',
        kind: 'review_session',
        status: 'running',
        head_sha: HEAD
      }
    });

    const result = shelve(store, 'UI-1');

    expect(result.cancelled_attempt_ids).toEqual(['review:1']);
    expect(result.queue.attempts['review:1']).toMatchObject({
      status: 'failed',
      cause: 'cancelled'
    });
  });

  test('refuses a bead that has no pr_wait row as not_pr_wait', () => {
    const store = parkedStore([]);
    const revision = store.snapshot(WS).revision;

    const result = shelve(store, 'UI-9');

    expect(result).toMatchObject({ ok: false, reason: 'not_pr_wait' });
    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('refuses a durable external row as external', () => {
    const store = parkedStore([]);
    store.promoteMergedExternal(WS, {
      bead_id: 'EXT-1',
      merge_sha: 'c'.repeat(40)
    });

    const result = shelve(store, 'EXT-1');

    expect(result).toMatchObject({ ok: false, reason: 'external' });
    expect(store.snapshot(WS).merge_shelved).toEqual({});
  });

  test('shelves a vouched overlay bead and drops its queue entry', () => {
    const store = parkedStore([]);
    store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'EXT-1',
          head_sha: HEAD,
          target_base: 'main',
          external: true
        }
      ]
    });

    const result = store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'EXT-1',
      on: true,
      overlay: true
    });

    expect(result.ok).toBe(true);
    expect(result.queue.merge_shelved).toEqual({ 'EXT-1': { at: 500 } });
    expect(result.queue.merge_queue).toEqual([]);
    expect(result.queue.pr_wait).toEqual([]);
  });

  test('drops the shelf of a closed bead that has no durable row', () => {
    const store = parkedStore([]);
    store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'EXT-1',
      on: true,
      overlay: true
    });

    const result = store.dropClosedMergeShelves(WS, { 'EXT-1': 'closed' });

    expect(result.ok).toBe(true);
    expect(result.queue.merge_shelved).toEqual({});
  });

  test('keeps the shelf of a bead that left the overlay without closing', () => {
    const store = parkedStore([]);
    store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'EXT-1',
      on: true,
      overlay: true
    });
    const revision = store.snapshot(WS).revision;

    const result = store.dropClosedMergeShelves(WS, {
      'EXT-1': 'in_progress'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).merge_shelved).toHaveProperty('EXT-1');
    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('keeps the shelf of a closed bead still in durable pr_wait', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    const result = store.dropClosedMergeShelves(WS, { 'UI-1': 'closed' });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).merge_shelved).toHaveProperty('UI-1');
  });

  test('answers a repeated shelve with applied false and no reason', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');
    const revision = store.snapshot(WS).revision;

    const result = shelve(store, 'UI-1');

    expect(result.ok).toBe(false);
    expect(result.reason).toBeUndefined();
    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('unshelving drops only the record', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');
    const before = store.snapshot(WS);

    const result = shelve(store, 'UI-1', false);

    expect(result.ok).toBe(true);
    expect(result.queue.merge_shelved).toEqual({});
    expect(result.queue.merge_queue).toEqual(before.merge_queue);
    expect(result.queue.pr_wait).toEqual(before.pr_wait);
  });

  test('refuses a manual enqueue of a shelved row with reason shelved', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    const result = enqueueManual(store);

    expect(result).toMatchObject({ ok: false, reason: 'shelved' });
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('refuses a [리뷰 후 머지] registration on a shelved row', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    const result = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1', head_sha: HEAD, target_base: 'main' }],
      review_session: { attempt_id: 'review:2' }
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'shelved',
      review_session_registered: false
    });
    expect(store.snapshot(WS).attempts['review:2']).toBeUndefined();
  });

  test('passes a shelved row over during automatic enrolment', () => {
    const store = parkedStore(['UI-1', 'UI-2']);
    shelve(store, 'UI-1');

    const result = enrollAuto(store, ['UI-1', 'UI-2']);

    expect(result.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-2']);
  });

  test('passes a shelved row over when the enroller brings a completion seed', () => {
    const store = parkedStore(['UI-1']);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    shelve(store, 'UI-1');

    const result = store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: HEAD,
          completion: {
            source_attempt_id: 'att-UI-1',
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: 'UI-1',
              pr_url: 'https://github.com/o/r/pull/1',
              head_sha: HEAD,
              base_sha: 'b'.repeat(40),
              merged_sha: null
            }
          }
        }
      ]
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).completion_intents).toEqual({});
  });

  test('keeps the shelf when the observed head moves', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', head_sha: 'e'.repeat(40) }],
      present_ids: ['UI-1']
    });

    expect(store.snapshot(WS).merge_shelved).toHaveProperty('UI-1');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('keeps the shelf across a cold reload', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    const reloaded = createQueueStore().snapshot(WS);

    expect(reloaded.merge_shelved).toEqual({ 'UI-1': { at: 500 } });
  });

  test('drops the shelf when the merged bead moves to done', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    const result = store.moveToDone(WS, { bead_id: 'UI-1' });

    expect(result.queue.merge_shelved).toEqual({});
  });

  test('drops the shelf when the row is discarded', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    const result = store.removeFromPrWait(WS, { bead_id: 'UI-1' });

    expect(result.queue.merge_shelved).toEqual({});
  });

  test('drops the shelf when the bead is placed back in a waiting lane', () => {
    const store = parkedStore(['UI-1']);
    shelve(store, 'UI-1');

    const result = store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-1'
    });

    expect(result.queue.merge_shelved).toEqual({});
  });

  test('normalizes malformed shelf records on load', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 1,
        merge_shelved: {
          'UI-1': { at: 'yesterday' },
          'UI-2': true,
          'UI-3': { at: 7 }
        }
      })
    );

    const q = createQueueStore().snapshot(WS);

    expect(q.merge_shelved).toEqual({ 'UI-1': { at: 0 }, 'UI-3': { at: 7 } });
  });

  test('ignores a shelf map that is not an object on load', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({ revision: 1, merge_shelved: ['UI-1'] })
    );

    const q = createQueueStore().snapshot(WS);

    expect(q.merge_shelved).toEqual({});
  });

  test('keeps a paused completion intent paused while its root is shelved', () => {
    const store = completionStore();
    store.pauseCompletionIntent(WS, { root_bead_id: 'UI-1' });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    shelve(store, 'UI-1');

    const result = store.resumeCompletionIntent(WS, { root_bead_id: 'UI-1' });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe('paused');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('refuses the legacy adoption of a shelved root', () => {
    const store = completionStore();
    const failure_key = {
      stage: 'merge_subject',
      reason: 'merge_ready',
      subject_sha: HEAD,
      base_sha: 'b'.repeat(40),
      result_digest: 'c'.repeat(64)
    };
    const op = {
      op_id: 'merge-op',
      kind: /** @type {const} */ ('merge_subject'),
      failure_key,
      attempt_id: null,
      status: /** @type {const} */ ('prepared')
    };
    store.prepareCompletionOp(WS, {
      root_bead_id: 'UI-1',
      phase: 'merging',
      op
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      terminal: {
        reason: 'resolution_timeout',
        stage: 'conflict_resolution',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 100
      }
    });
    shelve(store, 'UI-1');

    const result = store.adoptLegacyResolutionTimeout(WS, {
      root_bead_id: 'UI-1',
      subject: store.snapshot(WS).completion_intents['UI-1'].subject,
      op,
      resolution_attempt_id: null,
      resolution_rounds: 0,
      wait_ms: 100
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).merge_queue).toEqual([]);
    expect(store.snapshot(WS).completion_intents['UI-1'].phase).toBe(
      'needs_human'
    );
  });

  test('keeps a yielded item out of line when its resolution re-enters pr_wait', () => {
    const store = parkedStore(['UI-1', 'UI-2']);
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'running',
        conflict_resolution: true,
        started_at: 100
      }
    });
    store.bindResolutionWait(WS, {
      dispatch_head_sha: HEAD,
      base_ref: 'main',
      head_ref: 'UI-1',
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      wait_ms: 100
    });
    store.yieldResolutionWait(WS, {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      attempt_id: 'res-1',
      yielded_at: 200
    });
    shelve(store, 'UI-1');

    const result = store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'res-1',
      patch: { status: 'done', finished_at: 300 }
    });

    expect(result.ok).toBe(true);
    expect(result.queue.merge_queue.map((e) => e.bead_id)).toEqual(['UI-2']);
    expect(result.queue.merge_shelved).toEqual({ 'UI-1': { at: 500 } });
  });
});

describe('worker/queue-store stall-reconcile records (2026-10-01)', () => {
  /**
   * @param {any} queue_store
   * @param {string} attempt_id
   * @param {string} bead_id
   * @param {Partial<import('./queue-store.js').Attempt>} patch
   */
  function seed(queue_store, attempt_id, bead_id, patch) {
    queue_store.appendAttempt(WS, {
      expected_revision: queue_store.snapshot(WS).revision,
      attempt: { attempt_id, bead_id }
    });
    queue_store.updateAttempt(WS, {
      attempt_id,
      patch: { runner: 'claude', model: 'opus', ...patch }
    });
  }

  test('round-trips the refusal and withdrawal records through a cold load', () => {
    const store = createQueueStore();
    seed(store, 'a1', 'B1', {
      status: 'paused',
      cause: 'withdrawn',
      auto_resume_refusal: { at: 5, count: 2, kind: 'transient', next_at: 905 },
      withdrawn: { at: 7, from_status: 'running', from_cause: null }
    });

    const loaded = createQueueStore().load(WS).attempts.a1;

    expect(loaded).toMatchObject({
      auto_resume_refusal: { at: 5, count: 2, kind: 'transient', next_at: 905 },
      withdrawn: { at: 7, from_status: 'running', from_cause: null }
    });
  });

  test('leaves both records off an attempt that never carried them', () => {
    const attempt = makeAttempt({ attempt_id: 'a1', bead_id: 'B1' });

    expect(attempt).not.toHaveProperty('auto_resume_refusal');
    expect(attempt).not.toHaveProperty('withdrawn');
  });

  test('re-arms a refused provider resume with a fresh receipt', () => {
    const store = createQueueStore();
    seed(store, 'held', 'B1', {
      status: 'paused',
      cause: 'provider_outage:overloaded_529',
      auto_resume_refused: 'bd_snapshot_failed'
    });

    const result = store.rearmAutoResume(WS, { attempt_id: 'held' });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).auto_resume_pending).toEqual([
      {
        attempt_id: 'held',
        generation: 1,
        account: null,
        kind: 'provider_outage'
      }
    ]);
  });

  test('refuses to re-arm while the runner is held', () => {
    const store = createQueueStore();
    seed(store, 'held', 'B1', {
      status: 'paused',
      cause: 'provider_outage:overloaded_529'
    });
    seed(store, 'other', 'B2', { status: 'running' });
    store.holdProviderAttempt(WS, {
      attempt_id: 'other',
      runner: 'claude',
      patch: { status: 'paused', cause: 'provider_outage:overloaded_529' },
      target: {
        kind: 'outage',
        model: 'opus',
        account: null,
        detail: 'overloaded_529',
        last_error: '',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    });

    const result = store.rearmAutoResume(WS, { attempt_id: 'held' });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).auto_resume_pending).toEqual([]);
  });

  test('re-arms while only another account limit stands on the runner', () => {
    const store = createQueueStore();
    seed(store, 'held', 'B1', {
      status: 'paused',
      cause: 'provider_outage:usage_limit',
      auto_resume_refused: 'bd_snapshot_failed'
    });
    seed(store, 'other', 'B2', { status: 'running' });
    store.holdProviderAttempt(WS, {
      attempt_id: 'other',
      runner: 'claude',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'other@example.com',
        detail: 'usage_limit',
        last_error: '',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    });

    const result = store.rearmAutoResume(WS, { attempt_id: 'held' });

    expect(result.ok).toBe(true);
  });

  test('keeps the remaining delay when restoring a conflict retry after restart', () => {
    const store = createQueueStore();
    seed(store, 'r1', 'B1', {
      conflict_resolution: true,
      status: 'retry_wait',
      cause: 'session_failed:no_result',
      retry: {
        cause: 'session_failed:no_result',
        attempts: 1,
        max: 3,
        next_at: 900,
        origin_attempt_id: 'r1'
      }
    });

    store.restoreRetryLineage(WS, { attempt_id: 'r1', at: 77 });

    expect(createQueueStore().snapshot(WS).lineages).toMatchObject([
      { origin_attempt_id: 'r1', attempts: 1, next_at: 900 }
    ]);
  });

  const corrected = /** @type {const} */ ({
    status: 'retry_wait',
    conflict_resolution: true,
    cause: 'session_failed:no_result',
    runner: 'codex',
    transport: 'hub',
    hub_phase: 'closed',
    hub_retry_excluded: true,
    retry: {
      cause: 'session_failed:no_result',
      origin_attempt_id: 'r1',
      attempts: 0,
      recorded_attempts: 1,
      max: 3,
      next_at: 900
    }
  });

  test.each([
    { hub_retry_excluded: false },
    { transport: /** @type {const} */ ('headless') },
    { runner: 'claude' },
    { exec: /** @type {const} */ ('session') },
    { cause: 'session_failed:turn_failed' },
    { exit: 1 },
    { verify_result: { ok: false } },
    { retry: { cause: 'base_moved' } },
    { retry: { recorded_attempts: undefined } },
    { retry: { recorded_attempts: 0 } },
    { retry: { recorded_attempts: 0.5 } },
    { retry: { recorded_attempts: 2 } },
    { retry: { recorded_attempts: 4 } },
    { retry: { base_moved_count: 1 } },
    { retry: { origin_attempt_id: 'other' } },
    { retry: { attempts: -1 } },
    { retry: { attempts: 4 } },
    { retry: { exhausted: true } }
  ])(
    'refuses to restore a corrected conflict retry contradicted by %j',
    (patch) => {
      const store = createQueueStore();
      const { retry, ...fields } = patch;
      seed(store, 'r1', 'B1', {
        ...corrected,
        ...fields,
        retry: { ...corrected.retry, ...retry }
      });

      store.restoreRetryLineage(WS, { attempt_id: 'r1', at: 77 });

      expect(store.snapshot(WS).lineages).toEqual([]);
    }
  );

  test.each([
    { status: 'superseded', counts: [1, 2], valid: true },
    { status: 'superseded', counts: [2, 2], valid: false },
    { status: 'failed', counts: [1, 2], valid: false },
    { status: 'superseded', counts: [1, 2, 3], valid: true },
    { status: 'superseded', counts: [1, 1, 2], valid: true },
    { status: 'superseded', counts: [1, 3, 3], valid: false },
    { status: 'superseded', counts: [1, 1, 3], valid: false }
  ])(
    'checks the $status origin and recorded counts $counts before restoring Hub exclusions',
    ({ status, counts, valid }) => {
      const store = createQueueStore();
      for (const [index, recorded_attempts] of counts.entries()) {
        seed(store, 'r' + (index + 1), 'B1', {
          ...corrected,
          status: index === counts.length - 1 ? 'retry_wait' : status,
          started_at: 10 * (index + 1),
          resumed_from: index ? 'r' + index : null,
          retry: { ...corrected.retry, recorded_attempts }
        });
      }

      store.restoreRetryLineage(WS, {
        attempt_id: 'r' + counts.length,
        at: 77
      });

      expect(store.snapshot(WS).lineages).toMatchObject(
        valid ? [{ origin_attempt_id: 'r1', attempts: 0, next_at: 900 }] : []
      );
    }
  );

  test('restores the lineage of the latest retry_wait attempt from its stamp', () => {
    const store = createQueueStore();
    seed(store, 'r1', 'B1', {
      status: 'retry_wait',
      retry: {
        cause: 'verify_failed:gh_observation_failed',
        attempts: 2,
        max: 3,
        next_at: 50,
        origin_attempt_id: 'r0'
      }
    });

    store.restoreRetryLineage(WS, { attempt_id: 'r1', at: 77 });

    expect(store.snapshot(WS).lineages).toEqual([
      {
        bead_id: 'B1',
        origin_attempt_id: 'r0',
        cause: 'verify_failed:gh_observation_failed',
        attempts: 2,
        next_at: 77
      }
    ]);
  });

  test('withdraws an attempt off the lanes, its lineage and its receipts in one write', () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'B1'
    });
    seed(store, 'r1', 'B1', {
      status: 'retry_wait',
      cause: 'verify_failed:gh_observation_failed',
      retry: {
        cause: 'verify_failed:gh_observation_failed',
        attempts: 1,
        max: 3,
        next_at: 50,
        origin_attempt_id: 'r1'
      }
    });
    store.restoreRetryLineage(WS, { attempt_id: 'r1', at: 50 });
    const revision = store.snapshot(WS).revision;

    const result = store.withdrawAttempt(WS, {
      attempt_id: 'r1',
      from_status: 'retry_wait',
      at: 90
    });

    const queue = store.snapshot(WS);
    expect(result.ok).toBe(true);
    expect(queue.revision).toBe(revision + 1);
    expect(queue.queue).toEqual([]);
    expect(queue.lineages).toEqual([]);
    expect(queue.attempts.r1).toMatchObject({
      status: 'paused',
      cause: 'withdrawn',
      withdrawn: {
        at: 90,
        from_status: 'retry_wait',
        from_cause: 'verify_failed:gh_observation_failed'
      }
    });
  });

  test('refuses a withdrawal whose attempt moved since it was judged', () => {
    const store = createQueueStore();
    seed(store, 'f1', 'B1', { status: 'failed', cause: 'x' });

    const result = store.withdrawAttempt(WS, {
      attempt_id: 'f1',
      from_status: 'paused',
      at: 90
    });

    expect(result).toMatchObject({ ok: false, reason: 'status_changed' });
    expect(store.snapshot(WS).attempts.f1.status).toBe('failed');
  });

  test('releases the serial lane a withdrawn attempt held', () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'B1',
      lane: 's1'
    });
    seed(store, 'f1', 'B1', {
      status: 'failed',
      cause: 'x',
      serial_lane_id: 's1'
    });

    store.withdrawAttempt(WS, {
      attempt_id: 'f1',
      from_status: 'failed',
      at: 9
    });

    expect(activeLaneLineages(store.snapshot(WS)).get('s1')).toBeUndefined();
  });

  test('drops only the transient admission badges', () => {
    const store = createQueueStore();
    store.recordAdmission(WS, { bead_id: 'B1', reason: 'bd_snapshot_failed' });
    store.recordAdmission(WS, { bead_id: 'B2', reason: 'gh_unavailable' });
    store.recordAdmission(WS, { bead_id: 'B3', reason: 'git_error' });
    store.recordAdmission(WS, { bead_id: 'B4', reason: 'prerequisite_unmet' });

    store.clearTransientAdmissions(WS);

    expect(Object.keys(store.snapshot(WS).admission)).toEqual(['B4']);
  });
});

describe('worker/queue-store condition-wait notification mark (dotfiles-rnyd9)', () => {
  /**
   * @param {any} store - A queue store from `createQueueStore()`.
   * @param {string} code - The settled failure code.
   */
  function failDeploy(store, code) {
    store.ensureRepoOperation(WS, {
      operation_id: 'deploy-1',
      attempt_id: 'deploy-1:1',
      repo_id: WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'e'.repeat(40)
    });
    store.settleRepoOperation(WS, {
      operation_id: 'deploy-1',
      attempt_id: 'deploy-1:1',
      exit_code: code === 'condition_wait' ? 75 : 1,
      signal: null,
      failure: { code, fingerprint: 'f', detail: '', interrupted: false },
      conversation_target: true
    });
  }

  test('claims the mark of a settled condition wait once', () => {
    const store = createQueueStore();
    failDeploy(store, 'condition_wait');

    const first = store.claimRepoOperationWaitNotice(WS, {
      operation_id: 'deploy-1'
    });
    const again = store.claimRepoOperationWaitNotice(WS, {
      operation_id: 'deploy-1'
    });

    expect([first.ok, again.ok]).toEqual([true, false]);
  });

  test('keeps a claimed mark across a reload', () => {
    const store = createQueueStore();
    failDeploy(store, 'condition_wait');
    store.claimRepoOperationWaitNotice(WS, { operation_id: 'deploy-1' });

    const reloaded = createQueueStore();

    expect(
      reloaded.snapshot(WS).repo_operations['deploy-1'].wait_notice_at
    ).toEqual(expect.any(Number));
    expect(
      reloaded.claimRepoOperationWaitNotice(WS, { operation_id: 'deploy-1' }).ok
    ).toBe(false);
  });

  test('refuses the mark on an ordinary script failure', () => {
    const store = createQueueStore();
    failDeploy(store, 'script_failed');

    const claimed = store.claimRepoOperationWaitNotice(WS, {
      operation_id: 'deploy-1'
    });

    expect(claimed.ok).toBe(false);
  });
});

describe('worker/queue-store held operation without a Bead (worker-force-api §2)', () => {
  test.each(['queued', 'running'])(
    'gives a %s one back to the Bead that asks for it again',
    (state) => {
      const store = createQueueStore();
      const operation = {
        operation_id: 'deploy-1',
        attempt_id: 'deploy-1:1',
        repo_id: WS,
        kind: /** @type {const} */ ('deploy'),
        effective_base_sha: 'b'.repeat(40),
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: 'e'.repeat(40)
      };
      const subject = { bead_id: 'UI-1', merged_sha: 'a'.repeat(40) };
      store.ensureRepoOperation(WS, { ...operation, subjects: [subject] });
      if (state === 'running') {
        store.startRepoOperation(WS, {
          operation_id: 'deploy-1',
          attempt_id: 'deploy-1:1',
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: '/tmp/deploy-1.log'
        });
      }
      store.holdRepoOperation(WS, {
        operation_id: 'deploy-1',
        attempt_id: 'deploy-1:1',
        hold: 'deployment_unconfirmed',
        reason: 'deployment_exit_missing'
      });
      store.detachRepoOperation(WS, {
        operation_id: 'deploy-1',
        bead_id: 'UI-1',
        unconfirmed: true
      });
      const cleared = store.snapshot(WS).repo_operations['deploy-1'];

      store.ensureRepoOperation(WS, { ...operation, subjects: [subject] });

      expect(cleared.dismissed).not.toBeNull();
      expect(store.snapshot(WS).repo_operations['deploy-1']).toMatchObject({
        state,
        subjects: [subject],
        execution_hold: 'deployment_unconfirmed',
        dismissed: null
      });
    }
  );
});

describe('worker/queue-store forced request across a restart (UI-ppym)', () => {
  const RECORDED = 'a'.repeat(40);
  const NAMED = 'c'.repeat(40);
  const ACTOR = { kind: 'session', session_ref: 'claude:person@host' };

  /** @param {Record<string, unknown>} fields */
  const operation = (fields) => ({
    schema: 1,
    repo_id: WS,
    kind: 'deploy',
    subjects: [{ bead_id: 'UI-1', merged_sha: RECORDED }],
    effective_base_sha: NAMED,
    target_base: 'main',
    target_sha: NAMED,
    script_mode: '100755',
    script_blob_sha: 'e'.repeat(40),
    state: 'failed',
    attempt_id: 'run-1',
    requested_at: 1,
    ...fields
  });

  /** @param {Record<string, unknown>} queue */
  function stored(queue) {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(queue));
    return createQueueStore();
  }

  test('corrects the merge commit of the row, the named deployment and the completion record in one write', () => {
    const shared = [
      { bead_id: 'UI-1', merged_sha: RECORDED },
      { bead_id: 'UI-2', merged_sha: RECORDED }
    ];
    const store = stored({
      pr_wait: [{ bead_id: 'UI-1', added_at: 1, merge_sha: RECORDED }],
      repo_operations: {
        holds: operation({ subjects: shared }),
        unproven: operation({}),
        verified: operation({ kind: 'verify' })
      },
      completion_intents: {
        'UI-1': {
          target_base: 'main',
          phase: 'cleaning',
          subject: {
            role: 'root',
            bead_id: 'UI-1',
            pr_url: 'https://github.com/o/r/pull/1',
            head_sha: 'd'.repeat(40),
            base_sha: 'b'.repeat(40),
            merged_sha: RECORDED
          },
          active_op: null,
          terminal_reason: null
        }
      }
    });
    const { revision } = store.snapshot(WS);

    store.forceMergeCommit(WS, {
      bead_id: 'UI-1',
      merge_sha: NAMED,
      deploy_ids: ['holds', 'verified']
    });

    const { pr_wait, repo_operations, completion_intents, ...queue } =
      createQueueStore().load(WS);
    expect(queue.revision).toBe(revision + 1);
    expect(pr_wait[0].merge_sha).toBe(NAMED);
    expect(repo_operations.holds.subjects).toEqual([
      { bead_id: 'UI-1', merged_sha: NAMED },
      { bead_id: 'UI-2', merged_sha: RECORDED }
    ]);
    expect(completion_intents['UI-1'].subject.merged_sha).toBe(NAMED);
    expect(repo_operations.unproven.subjects[0].merged_sha).toBe(RECORDED);
    expect(repo_operations.verified.subjects[0].merged_sha).toBe(RECORDED);
  });

  test('keeps the mark of a Bead a request is closing', () => {
    const closing = { bead_id: 'UI-1', status: 'resolved' };
    const store = stored({
      force_requests: {
        'request-1': {
          digest: 'digest',
          target: { kind: 'pr_wait', bead_id: 'UI-1' },
          bead_id: 'UI-1',
          action: 'settle',
          actor: ACTOR,
          at: 1,
          state: 'running',
          closing
        }
      }
    });

    expect(store.load(WS).force_requests['request-1'].closing).toEqual(closing);
  });

  test('keeps the merge commit a forced result was confirmed for', () => {
    const store = stored({
      repo_operations: {
        dep: operation({
          forced_subjects: {
            'UI-1': {
              request_id: 'request-1',
              action: 'pass',
              actor: ACTOR,
              reason: null,
              skipped_checks: [],
              at: 1,
              merged_sha: NAMED
            }
          }
        })
      }
    });

    expect(
      store.load(WS).repo_operations.dep.forced_subjects?.['UI-1'].merged_sha
    ).toBe(NAMED);
  });
});

describe('worker/queue-store manual deploy conversation mark (UI-jbl1 §3.1)', () => {
  /**
   * @param {any} store - A queue store from `createQueueStore()`.
   * @param {boolean} conversation_target
   */
  function failManualDeploy(store, conversation_target) {
    store.ensureRepoOperation(WS, {
      operation_id: 'manual-1',
      attempt_id: 'manual-1:1',
      repo_id: WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'manual', merged_sha: 'a'.repeat(40) }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'e'.repeat(40),
      source: 'manual',
      manual_run_id: 1
    });
    store.settleRepoOperation(WS, {
      operation_id: 'manual-1',
      attempt_id: 'manual-1:1',
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f',
        detail: '',
        interrupted: false
      },
      conversation_target
    });
  }

  test('writes the mark in the write that makes the record failed', () => {
    const store = createQueueStore();

    failManualDeploy(store, true);

    expect(
      store.snapshot(WS).repo_operations['manual-1'].failure_notice
    ).toEqual({ target_at: expect.any(Number), consumed_at: null });
  });

  test('keeps a consumed mark across a reload', () => {
    const store = createQueueStore();
    failManualDeploy(store, true);

    const consumed = store.consumeRepoOperationFailureNotice(WS, {
      operation_id: 'manual-1'
    });

    expect(consumed.ok).toBe(true);
    expect(
      createQueueStore().snapshot(WS).repo_operations['manual-1'].failure_notice
    ).toEqual({
      target_at: expect.any(Number),
      consumed_at: expect.any(Number)
    });
  });

  test('refuses to consume a record failed without the mark', () => {
    const store = createQueueStore();
    failManualDeploy(store, false);

    const consumed = store.consumeRepoOperationFailureNotice(WS, {
      operation_id: 'manual-1'
    });

    expect(consumed.ok).toBe(false);
  });

  test('refuses to consume the same mark twice', () => {
    const store = createQueueStore();
    failManualDeploy(store, true);
    store.consumeRepoOperationFailureNotice(WS, { operation_id: 'manual-1' });

    const again = store.consumeRepoOperationFailureNotice(WS, {
      operation_id: 'manual-1'
    });

    expect(again.ok).toBe(false);
  });

  test('keeps a repo-operation handoff target across a reload', () => {
    const store = createQueueStore();
    store.recordInteractiveSession(WS, {
      bead_id: 'repo-op:manual-1',
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%1',
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-repo-op-manual-1',
      launched_at: 1,
      state: 'live',
      conversation: {
        stop: '실패 수동 배포 실패 · script_failed',
        handoff: {
          line: '인계 · 다시',
          source: 'result_line',
          reserved_at: 2,
          target: { kind: 'repo_operation', identity: 'repo_operation:m:f' }
        }
      }
    });

    const reloaded =
      createQueueStore().snapshot(WS).interactive_sessions[
        'repo-op:manual-1:resolve'
      ];

    expect(reloaded?.conversation?.handoff?.target).toEqual({
      kind: 'repo_operation',
      identity: 'repo_operation:m:f'
    });
  });
});

describe('worker/queue-store — 외부 PR 사람 처리 필요 자동 재등록 (UI-gsba)', () => {
  const HEAD = 'a'.repeat(40);

  /**
   * A merged-or-not root whose completion intent ended in a needs_human
   * terminal with the given reason, under an `auto_merge` queue.
   *
   * @param {string} reason
   * @param {{ merged_sha?: string|null, stage?: string }} [opts]
   */
  function terminalStore(reason, opts = {}) {
    const store = createQueueStore({ now: () => 123 });
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-UI-1',
        bead_id: 'UI-1',
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-UI-1',
      patch: { status: 'done', finished_at: 1 }
    });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      source_attempt_id: 'att-UI-1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-1',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: HEAD,
        base_sha: 'b'.repeat(40),
        merged_sha: opts.merged_sha ?? null
      }
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-1',
      terminal: {
        reason,
        stage: opts.stage ?? 'coordinator',
        failure_key: null,
        evidence: 'foreign pr wall',
        log_path: null,
        at: 99
      }
    });
    return store;
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {boolean} foreign_rearm
   */
  function enrollCompletion(store, foreign_rearm) {
    return store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: HEAD,
          ...(foreign_rearm ? { foreign_rearm: true } : {}),
          completion: {
            source_attempt_id: 'att-UI-1',
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: 'UI-1',
              pr_url: 'https://github.com/o/r/pull/1',
              head_sha: HEAD,
              base_sha: 'b'.repeat(40),
              merged_sha: null
            }
          }
        }
      ]
    });
  }

  test.each([
    'foreign_handoff:foreign_conflict_needs_human',
    'foreign_handoff:foreign_pr_base_mismatch',
    'internal_record_failed:foreign_handoff:foreign_conflict_needs_human',
    'internal_record_failed:foreign_handoff:foreign_pr_base_mismatch'
  ])('revives a %s intent at gating like the manual click', (reason) => {
    const store = terminalStore(reason);

    const result = enrollCompletion(store, true);

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-1']).toMatchObject({
      phase: 'gating',
      terminal_reason: null,
      resumed_terminal: {
        reason,
        stage: 'coordinator',
        evidence: 'foreign pr wall',
        at: 99,
        resumed_at: 123
      }
    });
  });

  test('puts a revived intent into the merge queue with an automatic authority', () => {
    const store = terminalStore('foreign_handoff:foreign_conflict_needs_human');

    const result = enrollCompletion(store, true);

    expect(result.queue.merge_queue).toHaveLength(1);
    expect(result.queue.merge_queue[0]).toMatchObject({
      bead_id: 'UI-1',
      authority: {
        source: 'automatic',
        requested_head_sha: HEAD,
        target_base: 'main'
      }
    });
  });

  test('deletes the auto-merge skip of a revived intent', () => {
    const store = terminalStore('foreign_handoff:foreign_pr_base_mismatch');
    store.recordMergeSkip(WS, {
      bead_id: 'UI-1',
      head_sha: HEAD,
      reason: 'refused'
    });

    const result = enrollCompletion(store, true);

    expect(result.queue.auto_merge_skips).toEqual({});
  });

  test('revives a merged foreign_handoff intent at cleaning', () => {
    const store = terminalStore(
      'foreign_handoff:foreign_conflict_needs_human',
      {
        merged_sha: 'c'.repeat(40)
      }
    );

    const result = enrollCompletion(store, true);

    expect(result.queue.completion_intents['UI-1'].phase).toBe('cleaning');
  });

  test('keeps a foreign_handoff intent terminal when the observation still carries the cause', () => {
    const store = terminalStore('foreign_handoff:foreign_conflict_needs_human');

    const result = enrollCompletion(store, false);

    expect(result.queue.completion_intents['UI-1']).toMatchObject({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'foreign_handoff:foreign_conflict_needs_human'
      }
    });
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test.each([
    'foreign_handoff:foreign_deploy_unsupported',
    'internal_record_failed:foreign_handoff:foreign_deploy_unsupported'
  ])('keeps a %s intent terminal even when the cause cleared', (reason) => {
    const store = terminalStore(reason);

    const result = enrollCompletion(store, true);

    expect(result.queue.completion_intents['UI-1'].phase).toBe('needs_human');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('keeps a verify_red intent terminal even when the cause cleared', () => {
    const store = terminalStore('verify_red');

    const result = enrollCompletion(store, true);

    expect(result.queue.completion_intents['UI-1'].phase).toBe('needs_human');
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('session-lane attempt shape (UI-lbm5 §4.3)', () => {
  const WINDOW = {
    pane_id: '%7',
    tmux_session: 'bdui-inquiry',
    tmux_window: 'B1',
    gone_at: null,
    turn_state: 'idle',
    awaiting_answer: true
  };

  test('keeps the session exec and its window on an attempt', () => {
    const attempt = makeAttempt({
      attempt_id: 'att-lane',
      bead_id: 'B1',
      exec: 'session',
      interactive: /** @type {any} */ (WINDOW)
    });

    expect(attempt).toMatchObject({
      exec: 'session',
      interactive: {
        pane_id: '%7',
        tmux_session: 'bdui-inquiry',
        tmux_window: 'B1',
        gone_at: null,
        turn_state: 'idle',
        awaiting_answer: true
      }
    });
  });

  test('drops a window from an attempt without the session exec', () => {
    const attempt = makeAttempt({
      attempt_id: 'att-headless',
      bead_id: 'B1',
      interactive: /** @type {any} */ (WINDOW)
    });

    expect(attempt).not.toHaveProperty('exec');
    expect(attempt).not.toHaveProperty('interactive');
  });

  test('keeps the session exec and its window through a cold load', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          'att-lane': {
            attempt_id: 'att-lane',
            bead_id: 'B1',
            status: 'running',
            exec: 'session',
            interactive: WINDOW
          }
        }
      })
    );

    const attempt = createQueueStore().load(WS).attempts['att-lane'];

    expect(attempt).toMatchObject({
      exec: 'session',
      interactive: { pane_id: '%7', tmux_window: 'B1', gone_at: null }
    });
  });
});

describe('worker/queue-store cross-runner hold members (UI-gggh)', () => {
  /** The Codex account target a delegated leaf's limit holds. */
  const LEAF_TARGET = {
    runner: 'codex',
    kind: /** @type {const} */ ('usage_limit'),
    model: 'astra',
    account: 'codex-two'
  };

  /**
   * Add one running attempt of a runner.
   *
   * @param {any} store
   * @param {string} attempt_id
   * @param {'claude'|'codex'} runner
   */
  function seedAttempt(store, attempt_id, runner) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id, bead_id: `B-${attempt_id}` }
    });
    store.updateAttempt(WS, {
      attempt_id,
      patch: {
        runner,
        model: runner === 'claude' ? 'opus' : 'astra',
        status: 'running'
      }
    });
  }

  /**
   * Hold one attempt on the leaf account's Codex target: a cross-runner
   * member, or an own-runner member with the scheduler's usage-limit verdict.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} attempt_id
   * @param {boolean} cross_runner
   * @param {string} [limit_kind]
   */
  function holdOnLeafTarget(store, attempt_id, cross_runner, limit_kind) {
    return store.holdProviderAttempt(WS, {
      attempt_id,
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      runner: 'codex',
      target: {
        kind: 'usage_limit',
        model: 'astra',
        account: 'codex-two',
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: [],
        limit_kind
      },
      ...(cross_runner
        ? { cross_runner: true }
        : { auto_switch: { candidate_account: null } })
    });
  }

  /**
   * @param {any} store
   * @param {{ mode?: 'wait'|'switch', accounts?: string[] }} patch
   */
  function setCodexPolicy(store, patch) {
    store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'codex',
      patch
    });
  }

  /**
   * One own-runner Codex member and one cross-runner claude member on the
   * same target, under a switch policy allowing `codex-three`.
   *
   * @returns {ReturnType<typeof createQueueStore>}
   */
  function sharedTarget() {
    const store = createQueueStore();
    setCodexPolicy(store, { mode: 'switch', accounts: ['codex-three'] });
    seedAttempt(store, 'own', 'codex');
    holdOnLeafTarget(store, 'own', false);
    seedAttempt(store, 'cross', 'claude');
    holdOnLeafTarget(store, 'cross', true);
    return store;
  }

  /**
   * @param {boolean} question
   * @param {'claude'|'codex'} [runner]
   */
  function agyRecoveryMember(question, runner = 'claude') {
    const store = createQueueStore();
    const account = 'a'.repeat(64);
    const model = 'gemini-4-neon-high';
    seedAttempt(store, 'parent', runner);
    store.holdProviderAttempt(WS, {
      attempt_id: 'parent',
      runner: 'agy',
      cross_runner: true,
      patch: {
        session_id: 'sid',
        status: question ? 'running' : 'paused',
        cause: question ? null : 'provider_outage:usage_limit',
        leaf_limit_question: question
          ? {
              session_id: 'sid',
              q: 'aaaabbbb',
              launch: 'leaf-1',
              text: '하위 한도 질문',
              at: 1000
            }
          : null,
        cause_detail: {
          agy_review: {
            stage: 'implementation_review',
            ...(runner === 'codex' ? { codex_review: true } : {}),
            state: 'held',
            reason: 'review_input_unavailable',
            session_id: 'sid',
            launch_id: 'leaf-1',
            model,
            account_key: account,
            limit_kind: 'gemini-individual',
            resets_at: null,
            input: null,
            reservation: null
          }
        }
      },
      target: {
        kind: 'usage_limit',
        model,
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: null,
        limit_kind: 'gemini-individual',
        attempt_ids: [],
        rearm_count: 0
      }
    });
    const source = store.providerHolds.findBy({
      runner: 'agy',
      kind: 'usage_limit',
      model,
      account
    });
    if (!source) {
      throw new Error('agy hold missing');
    }
    return { store, source, spare: 'b'.repeat(64) };
  }

  test('reserves the parent session when agy review input cannot be matched', () => {
    const { store, source, spare } = agyRecoveryMember(false);

    store.settleAgyReviewMember(WS, {
      attempt_id: 'parent',
      source,
      account: spare
    });

    expect(store.snapshot(WS).auto_resume_pending).toMatchObject([
      { attempt_id: 'parent', account: null }
    ]);
  });

  test('keeps a Codex Agy review with unproved input out of general continuation', () => {
    const { store, source, spare } = agyRecoveryMember(false, 'codex');

    store.settleAgyReviewMember(WS, {
      attempt_id: 'parent',
      source,
      account: spare
    });

    expect(store.snapshot(WS)).toMatchObject({
      auto_resume_pending: [],
      attempts: {
        parent: {
          status: 'waiting',
          cause_detail: {
            agy_review: { state: 'unconfirmed', reservation: null }
          }
        }
      }
    });
  });

  test('includes a live question as the only member of an agy hold', () => {
    const { store, source } = agyRecoveryMember(true);

    const members = store.agyReviewMembers(WS, source);

    expect(members).toEqual(['parent']);
  });

  test('records recovery of a live agy question across a cold load', () => {
    const { store, source, spare } = agyRecoveryMember(true);

    store.settleAgyReviewMember(WS, {
      attempt_id: 'parent',
      source,
      account: spare
    });

    expect(createQueueStore().snapshot(WS).attempts.parent).toMatchObject({
      status: 'running',
      leaf_limit_question: { q: 'aaaabbbb', ready: { account: spare } }
    });
  });

  /**
   * End a held agy review parent, then release the hold its record still names.
   *
   * @param {'superseded'|'withdrawn'|'stopped'} ending
   */
  function releaseEndedAgyParent(ending) {
    const { store, source } = agyRecoveryMember(false);
    const bead_id = 'B-parent';
    if (ending === 'superseded') {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: { attempt_id: 'child', bead_id, resumed_from: 'parent' }
      });
      store.updateAttempt(WS, {
        attempt_id: 'child',
        patch: {
          runner: 'claude',
          status: 'done',
          started_at: 2000,
          finished_at: 3000
        }
      });
    } else if (ending === 'withdrawn') {
      store.withdrawAttempt(WS, {
        attempt_id: 'parent',
        from_status: 'paused',
        at: 2000
      });
    } else {
      store.discardAttempt(WS, {
        attempt_id: 'parent',
        bead_id,
        patch: { status: 'stopped', cause: 'bead_closed', finished_at: 2000 }
      });
    }
    store.providerHolds.remove(source.target.target_id);
    store.settleProviderMembers(WS, { runners: ['agy'] });
    return store.snapshot(WS);
  }

  test.each(
    /** @type {const} */ ([
      ['superseded', 'paused'],
      ['withdrawn', 'paused'],
      ['stopped', 'stopped']
    ])
  )(
    'leaves a %s agy review parent %s when its hold is released',
    (ending, status) => {
      const queue = releaseEndedAgyParent(ending);

      expect(queue.provider_hold_members).toEqual({});
      expect(queue.attempts.parent.status).toBe(status);
      expect(queue.auto_resume_pending).toEqual([]);
    }
  );

  test.each(/** @type {const} */ (['superseded', 'withdrawn', 'stopped']))(
    'draws no wait row or tile for a %s agy review parent after its hold is released',
    (ending) => {
      const queue = releaseEndedAgyParent(ending);

      const { wait_reasons } = judgeWaitReasons({
        root_dir: WS,
        queue,
        now: 4000
      });
      const tiles = activeByBead(queue.attempts, new Map());

      expect(wait_reasons).toEqual([]);
      expect([...tiles.keys()]).toEqual([]);
    }
  );

  test('keeps the wait of an attached agy review parent when its hold is released', () => {
    const { store, source } = agyRecoveryMember(false);
    store.providerHolds.remove(source.target.target_id);

    store.settleProviderMembers(WS, { runners: ['agy'] });

    expect(store.snapshot(WS).attempts.parent).toMatchObject({
      status: 'waiting',
      cause: 'session_recovery_wait',
      cause_detail: { agy_review: { state: 'unconfirmed' } }
    });
  });

  test('records a cross-runner member without its sibling switch verdict', () => {
    const store = sharedTarget();

    const members = store.snapshot(WS).provider_hold_members;

    expect(members.own.auto_switch).toBe('none');
    expect(members.cross).toEqual({
      runner: 'codex',
      target_id: members.own.target_id,
      account: 'codex-two',
      cross_runner: true,
      limit_kind: 'account',
      auto_switch: null,
      switch_ready_at: null,
      switch_ready_account: null
    });
  });

  test('keeps the cross-runner mark through a cold load', () => {
    sharedTarget();

    const members = createQueueStore().snapshot(WS).provider_hold_members;

    expect(members.cross).toMatchObject({
      cross_runner: true,
      auto_switch: null
    });
  });

  test('switches only the own-runner member of a held target', () => {
    const store = sharedTarget();
    const found = store.providerHolds.findBy(LEAF_TARGET);

    store.switchHeldProviderAttempts(WS, {
      runner: 'codex',
      generation: found?.generation ?? 0,
      model: 'astra',
      account: 'codex-two',
      candidate_account: 'codex-three',
      target_id: found?.target.target_id
    });

    const queue = store.snapshot(WS);
    expect(queue.auto_resume_pending.map((entry) => entry.attempt_id)).toEqual([
      'own'
    ]);
    expect(queue.provider_hold_members.cross).toMatchObject({
      cross_runner: true
    });
  });

  test('keeps a policy save verdict off the cross-runner member', () => {
    const store = sharedTarget();

    setCodexPolicy(store, { accounts: [] });

    const members = store.snapshot(WS).provider_hold_members;
    expect([members.own.auto_switch, members.cross.auto_switch]).toEqual([
      'unconfigured',
      null
    ]);
  });

  test('lists no cross-runner member to follow in wait mode', () => {
    const store = sharedTarget();
    setCodexPolicy(store, { mode: 'wait' });

    const members = store.waitFollowMembers(WS);

    expect(members.map((member) => member.attempt_id)).toEqual(['own']);
  });

  test('releases a cross-runner member with no resume account', () => {
    const store = sharedTarget();
    const found = store.providerHolds.findBy(LEAF_TARGET);
    store.providerHolds.remove(found?.target.target_id ?? '');

    const settled = store.settleProviderMembers(WS, {
      listed: { codex: ['codex-two'] },
      runners: ['codex']
    });

    expect(
      settled.pending.map((entry) => [entry.attempt_id, entry.account])
    ).toEqual([
      ['own', 'codex-two'],
      ['cross', null]
    ]);
  });

  test('gives a waiting cross-runner member an unmarked receipt', () => {
    const store = sharedTarget();
    setCodexPolicy(store, { mode: 'wait' });
    const found = store.providerHolds.findBy(LEAF_TARGET);
    store.providerHolds.remove(found?.target.target_id ?? '');

    const settled = store.settleProviderMembers(WS, { runners: ['codex'] });

    expect(
      settled.pending.find((entry) => entry.attempt_id === 'cross')
    ).toEqual({
      attempt_id: 'cross',
      generation: expect.any(Number),
      account: null,
      kind: 'provider_outage'
    });
  });

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string[]} attempt_ids
   */
  function settleCrossCandidate(store, attempt_ids) {
    const source = store.providerHolds.findBy(LEAF_TARGET);
    if (!source) {
      throw new Error('missing leaf target');
    }
    return store.settleProviderMembers(WS, {
      cross_candidate: {
        source,
        passed: [
          {
            account: 'codex-three',
            group: { limit_kind: 'account', attempt_ids }
          }
        ]
      }
    });
  }

  test.each([false, true])(
    'marks a running Codex leaf question ready after recovery (alternate=%s)',
    (alternate) => {
      const store = sharedTarget();
      const found = store.providerHolds.findBy(LEAF_TARGET);
      const question = {
        session_id: 'sid',
        q: 'deadbeef',
        launch: 'leaf-1',
        text: '하위 한도 질문',
        at: 1000
      };
      store.updateAttempt(WS, {
        attempt_id: 'cross',
        patch: { status: 'running', leaf_limit_question: question }
      });

      if (alternate) {
        settleCrossCandidate(store, ['cross']);
      } else {
        store.providerHolds.remove(found?.target.target_id ?? '');
        store.settleProviderMembers(WS, { runners: ['codex'] });
      }

      expect(store.snapshot(WS).attempts.cross).toMatchObject({
        status: 'running',
        leaf_limit_question: {
          ...question,
          ready: {
            account: alternate ? 'codex-three' : 'codex-two',
            generation: expect.any(Number)
          }
        }
      });
    }
  );

  test('writes partial membership removal and an accountless receipt in one queue revision', () => {
    const store = sharedTarget();
    seedAttempt(store, 'dismissed', 'claude');
    holdOnLeafTarget(store, 'dismissed', true);
    store.updateAttempt(WS, {
      attempt_id: 'dismissed',
      patch: { dismissed_at: 123 }
    });
    const before = store.snapshot(WS).revision;

    settleCrossCandidate(store, ['cross', 'own', 'dismissed']);

    const disk = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    expect(disk.revision).toBe(before + 1);
    expect(Object.keys(disk.provider_hold_members)).toEqual([
      'own',
      'dismissed'
    ]);
    expect(disk.auto_resume_pending).toEqual([
      expect.objectContaining({
        attempt_id: 'cross',
        account: null,
        kind: 'provider_outage'
      })
    ]);
    expect(store.providerHolds.findBy(LEAF_TARGET)).not.toBeNull();
  });

  test('disarms a no-progress cross member when its candidate passes', () => {
    const store = sharedTarget();
    seedAttempt(store, 'parent', 'claude');
    store.updateAttempt(WS, {
      attempt_id: 'parent',
      patch: { auto_resume_kind: 'provider_outage' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'cross',
      patch: { auto_resume_kind: 'provider_outage', resumed_from: 'parent' }
    });

    const result = settleCrossCandidate(store, ['cross']);

    expect(result.disarmed_attempt_ids).toEqual(['cross']);
    expect(result.queue.provider_hold_members).not.toHaveProperty('cross');
    expect(result.queue.auto_resume_pending).toEqual([]);
    expect(result.queue.attempts.cross.auto_resume_refused).toBe('no_progress');
  });

  test('keeps a partial release receipt through restart and consumes it once', () => {
    settleCrossCandidate(sharedTarget(), ['cross']);
    const restarted = createQueueStore();
    restarted.settleProviderMembers(WS);
    restarted.discardStaleAutoResumePending(WS);

    const [receipt] = restarted.snapshot(WS).auto_resume_pending;
    const first = restarted.consumeAutoResumePending(WS, receipt);
    const second = restarted.consumeAutoResumePending(WS, receipt);

    expect(restarted.providerHolds.findBy(LEAF_TARGET)).not.toBeNull();
    expect(receipt).toMatchObject({ attempt_id: 'cross', account: null });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
  });

  test('loads explicit and legacy membership limit kinds independently', () => {
    const store = sharedTarget();
    seedAttempt(store, 'explicit', 'claude');
    holdOnLeafTarget(store, 'explicit', true, 'account');
    seedAttempt(store, 'last', 'claude');
    holdOnLeafTarget(store, 'last', true, 'workspace_credits');
    const file = queueFilePath(WS);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete disk.provider_hold_members.cross.limit_kind;
    fs.writeFileSync(file, JSON.stringify(disk));
    const restarted = createQueueStore();
    const source = restarted.providerHolds.findBy(LEAF_TARGET);
    if (!source) {
      throw new Error('missing leaf target');
    }

    const inputs = restarted.crossCandidateInputs(WS, source.target);

    expect(inputs?.groups).toEqual([
      { limit_kind: 'workspace_credits', attempt_ids: ['cross', 'last'] },
      { limit_kind: 'account', attempt_ids: ['explicit'] }
    ]);
  });

  test('keeps the leaf sweep marker through attempt normalization', () => {
    const attempt = makeAttempt({
      attempt_id: 'a1',
      bead_id: 'B1',
      provider_leaf_checked_at: 1234
    });

    expect(attempt.provider_leaf_checked_at).toBe(1234);
  });
});

describe('worker/queue-store verify repair budget retirement', () => {
  const BEAD = 'UI-session';
  const PR_URL = 'https://github.com/o/r/pull/811';
  const HEAD = 'a'.repeat(40);

  /** @param {boolean} reserved */
  function budgetStore(reserved) {
    const file = path.join(tmp_state, 'verify-repair-budget.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        verify_repairs: {
          [PR_URL]: {
            bead_id: BEAD,
            count: reserved ? 1 : 2,
            reservation: reserved
              ? {
                  attempt_id: 'reserved',
                  head_sha: HEAD,
                  head_ref: BEAD,
                  launched: false,
                  hold: {
                    head_sha: HEAD,
                    reason: 'script_failed',
                    class: 'pre_merge_hold',
                    cause: 'verify_failure',
                    at: 1
                  }
                }
              : null
          }
        }
      })
    );
    return createQueueStore({ filePathFor: () => file });
  }

  test('rolls back an unstarted account handoff to the same paused repair without refunding it', () => {
    const store = budgetStore(true);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.prepareVerifyRepairAttempt(WS, {
      pr_url: PR_URL,
      attempt: {
        attempt_id: 'reserved',
        bead_id: BEAD,
        repo: WS,
        target_base: 'main',
        status: 'running',
        verify_repair: true,
        conflict_resolution: true
      }
    });
    store.updateAttempt(WS, {
      attempt_id: 'reserved',
      patch: {
        pid: 123,
        status: 'paused',
        finished_at: 30,
        cause: 'account_preempt:5h'
      }
    });
    const prior = store.snapshot(WS);
    const child = {
      attempt_id: 'new',
      bead_id: BEAD,
      resumed_from: 'reserved',
      pr_url: PR_URL,
      repo: WS,
      target_base: 'main',
      conflict_resolution: true,
      verify_repair: /** @type {const} */ (true),
      status: /** @type {const} */ ('running')
    };

    const transferred = store.appendAttempt(WS, {
      expected_revision: prior.revision,
      attempt: child
    });
    const duplicate = store.appendAttempt(WS, {
      expected_revision: transferred.queue.revision,
      attempt: { ...child, attempt_id: 'duplicate' }
    });
    const rolled_back = store.rollbackUnstartedAttempt(WS, child.attempt_id);

    expect(transferred.queue.verify_repairs[PR_URL]).toMatchObject({
      count: 2,
      reservation: {
        attempt_id: 'new',
        origin_attempt_id: 'reserved',
        launched: true
      }
    });
    expect(duplicate.ok).toBe(false);
    expect(rolled_back.ok).toBe(true);
    const restored = createQueueStore({
      filePathFor: () => path.join(tmp_state, 'verify-repair-budget.json')
    }).snapshot(WS);
    expect(restored.verify_repairs[PR_URL]).toEqual(
      prior.verify_repairs[PR_URL]
    );
    expect(Object.keys(restored.attempts)).toEqual(['reserved']);
    expect(restored.attempts.reserved.status).toBe('paused');
  });

  test('transfers a queued repair to only one successor of the spent retry', () => {
    const store = budgetStore(false);
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: BEAD, head_sha: HEAD, target_base: 'main', external: true }
      ]
    });
    const retry = {
      cause: 'session_failed:no_result',
      origin_attempt_id: 'pending',
      attempts: 2,
      max: 3,
      next_at: 100
    };
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'pending',
        bead_id: BEAD,
        status: 'retry_wait',
        repo: WS,
        target_base: 'main',
        conflict_resolution: true,
        pr_url: PR_URL,
        started_at: 1,
        finished_at: 2,
        cause: retry.cause,
        retry
      }
    });
    store.bindResolutionWait(WS, {
      bead_id: BEAD,
      subject_bead_id: BEAD,
      attempt_id: 'pending',
      dispatch_head_sha: HEAD,
      base_ref: 'main',
      head_ref: BEAD,
      wait_ms: 1000
    });
    store.restoreRetryLineage(WS, { attempt_id: 'pending', at: 100 });
    const before = store.snapshot(WS);
    /** @type {Parameters<typeof store.appendAttempt>[1]} */
    const request = {
      expected_revision: before.revision,
      queued_repair: {
        attempt_id: 'original',
        origin_attempt_id: 'original',
        launched: true,
        head_sha: HEAD,
        head_ref: BEAD,
        target_base: 'main',
        repo: WS,
        hold: {
          class: 'pre_merge_hold',
          cause: 'verify_failure',
          reason: 'script_failed',
          operation_id: 'failed-verify',
          head_sha: HEAD,
          base_sha: 'b'.repeat(40),
          at: 1,
          log_path: null,
          comment_at: null,
          summary: null
        }
      },
      attempt: {
        attempt_id: 'child',
        bead_id: BEAD,
        pr_url: PR_URL,
        resumed_from: 'pending',
        repo: WS,
        target_base: 'main',
        verify_repair: true,
        conflict_resolution: true,
        status: 'running',
        retry: { ...retry, next_at: null }
      }
    };

    const accepted = store.appendAttempt(WS, request);
    const repeated = store.appendAttempt(WS, request);

    expect(accepted.ok).toBe(true);
    expect(repeated.conflict).toBe(true);
    const after = repeated.queue;
    expect(after.verify_repairs[PR_URL]).toMatchObject({
      count: 2,
      reservation: null,
      last_request: {
        attempt_id: 'child',
        origin_attempt_id: 'original',
        head_sha: HEAD
      }
    });
    expect(after.attempts.pending.status).toBe('superseded');
    expect(after.attempts.child.retry).toMatchObject({
      attempts: 2,
      max: 3,
      origin_attempt_id: 'pending'
    });
    expect(after.lineages).toEqual(before.lineages);
    expect(after.merge_queue).toEqual(before.merge_queue);
  });

  test('removes an idle session PR budget when its Bead is closed', () => {
    const store = budgetStore(false);

    const result = store.dropClosedRecords(WS, { [BEAD]: 'closed' });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).verify_repairs[PR_URL]).toBeUndefined();
  });

  test('preserves an outstanding reservation when its Bead closes', () => {
    const store = budgetStore(true);

    store.dropClosedRecords(WS, { [BEAD]: 'closed' });

    expect(store.snapshot(WS).verify_repairs[PR_URL]).toMatchObject({
      count: 1,
      reservation: { attempt_id: 'reserved', launched: false }
    });
  });

  test('keeps the budget when a scan omits the session PR', () => {
    const store = budgetStore(false);

    store.enqueueMergeAuto(WS, { entries: [], present_ids: [] });
    store.dropClosedRecords(WS, {});

    expect(store.snapshot(WS).verify_repairs[PR_URL]).toMatchObject({
      count: 2
    });
  });

  test('removes the idle budget for the exact closed PR', () => {
    const store = budgetStore(false);

    const result = store.dropClosedVerifyRepair(WS, {
      bead_id: BEAD,
      pr_url: PR_URL
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).verify_repairs[PR_URL]).toBeUndefined();
  });
});

describe('worker/queue-store red-base follow-up wait (UI-ty6k)', () => {
  const HEAD = 'a'.repeat(40);
  const BASE = 'b'.repeat(40);
  const PR_URL = 'https://github.com/o/r/pull/1';

  function storeWithIntent() {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-UI-root',
        bead_id: 'UI-root',
        target_base: 'main',
        base_oid: BASE
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-root',
      attempt_id: 'att-UI-root',
      patch: { status: 'done', finished_at: 1 }
    });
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
        pr_url: PR_URL,
        head_sha: HEAD,
        base_sha: BASE,
        merged_sha: null
      }
    });
    return store;
  }

  /** @type {import('./queue-store.js').CompletionFollowupWait} */
  const wait = {
    head_sha: HEAD,
    base_sha: BASE,
    links: ['UI-fix1'],
    base_op_id: null,
    at: 10,
    deadline_at: null,
    stage: 'base_verifying',
    outcome: null
  };

  /** @type {import('./queue-store.js').CompletionAutoResolution} */
  const resolution = {
    class: 'base_red_followup',
    origin_reason: 'script_failed',
    origin_stage: 'verify',
    return_phase: 'gating',
    attempts: 0,
    next_at: null,
    last_error: null,
    op: {
      completion_op_id: null,
      failure_key: null,
      continuation: null,
      continuation_mismatch: null,
      operation_id: 'verify-one',
      head_sha: HEAD,
      base_sha: BASE,
      merged_sha: null,
      cleanup_cursor: null
    }
  };

  /** @type {import('./queue-store.js').CompletionHold} */
  const hold = {
    class: 'pre_merge_hold',
    cause: 'verify_failure',
    reason: 'script_failed',
    summary: null,
    operation_id: 'verify-one',
    log_path: null,
    head_sha: HEAD,
    base_sha: BASE,
    at: 20,
    comment_at: 20
  };

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function beginWait(store) {
    return store.beginCompletionFollowupWait(WS, {
      root_bead_id: 'UI-root',
      wait,
      resolution
    });
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function settleBaseVerify(store) {
    return store.updateCompletionFollowupWait(WS, {
      root_bead_id: 'UI-root',
      head_sha: HEAD,
      from_stage: 'base_verifying',
      patch: { stage: 'waiting', base_op_id: 'base-op', deadline_at: 99 }
    });
  }

  test('reads empty reverify ledgers for a legacy intent', () => {
    storeWithIntent();

    const restored = createQueueStore().snapshot(WS);

    expect(restored.completion_intents['UI-root']).toMatchObject({
      reverify_uses: [],
      reverify_results: []
    });
  });

  test('technical_wait preserves the original approval across a cold start and PR handoff', () => {
    const store = storeWithIntent();
    const worker_decision = {
      version: 1,
      request_id: 'r',
      attempt_id: 'att-UI-root',
      lane: 'session',
      digest: 'd'.repeat(64)
    };
    store.updateAttempt(WS, {
      attempt_id: 'att-UI-root',
      patch: { worker_decision }
    });

    const restored = createQueueStore().snapshot(WS);

    expect(restored.attempts['att-UI-root']).toMatchObject({ worker_decision });
  });

  test('persists a reverify allowance and its cancelled outcome', () => {
    const store = storeWithIntent();
    const basis = {
      pr_url: PR_URL,
      head_sha: HEAD,
      operation_id: 'verify-one',
      script_path: 'repo-ops/script/verify',
      script_blob_sha: 'c'.repeat(40),
      comparisons: ['compare-one']
    };
    store.holdCompletionIntent(WS, { root_bead_id: 'UI-root', hold });
    store.recordInteractiveSession(WS, {
      bead_id: 'UI-root',
      kind: 'resolve',
      launched_at: 5,
      pane_id: '%1',
      provider: 'claude',
      state: 'live',
      tmux_session: 'test',
      tmux_window: 'resolve-root',
      conversation: { stop: '검증 보류', reverify: basis }
    });
    const key = 'UI-root:resolve';
    const { conversation } = store.snapshot(WS).interactive_sessions[key];
    if (!conversation) {
      throw new Error('missing recorded reverify conversation');
    }
    const line = '자동 진행';
    const reserved = store.reserveAutoReverify(
      WS,
      key,
      { pane_id: '%1', launched_at: 5 },
      {
        ...conversation,
        stop: '검증 보류',
        handoff: {
          line,
          source: 'auto_proceed',
          message_at: 6,
          reserved_at: 7,
          target: { kind: 'verify_hold', identity: 'held' },
          started_at: null
        }
      },
      7,
      line
    );
    expect(reserved.ok).toBe(true);
    expect(store.enqueueAutoReverify(WS, 'UI-root', basis, 'main').ok).toBe(
      true
    );
    expect(
      store.holdCompletionIntent(WS, {
        root_bead_id: 'UI-root',
        hold: { ...hold, at: 8 },
        reverify_cancelled: true
      }).ok
    ).toBe(true);

    const restored = createQueueStore().snapshot(WS);

    expect(restored.completion_intents['UI-root']).toMatchObject({
      reverify_uses: [{ pr_url: PR_URL, head_sha: HEAD, used_at: 7, line }],
      reverify_results: [
        { pr_url: PR_URL, head_sha: HEAD, outcome: 'cancelled', at: 8 }
      ]
    });
  });

  test('persists the wait record through a cold load', () => {
    const store = storeWithIntent();
    beginWait(store);
    settleBaseVerify(store);

    const restored = createQueueStore().snapshot(WS);

    expect(restored.completion_intents['UI-root']).toMatchObject({
      phase: 'waiting_followup',
      auto_resolution: { class: 'base_red_followup' },
      followup_wait: {
        ...wait,
        stage: 'waiting',
        base_op_id: 'base-op',
        deadline_at: 99
      },
      followup_waits: [{ pr_url: PR_URL, head_sha: HEAD }]
    });
  });

  test('removes a waiting intent from the runnable queue', () => {
    const store = storeWithIntent();

    const result = beginWait(store);

    expect(result.ok).toBe(true);
    expect(result.queue.merge_queue).toEqual([]);
  });

  test('records the (PR, head) pair once', () => {
    const store = storeWithIntent();
    beginWait(store);
    store.holdCompletionIntent(WS, { root_bead_id: 'UI-root', hold });

    const again = beginWait(store);

    expect(again.ok).toBe(false);
    expect(again.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'holding',
      followup_waits: [{ pr_url: PR_URL, head_sha: HEAD }]
    });
  });

  test('ends a wait in a hold and drops its record', () => {
    const store = storeWithIntent();
    beginWait(store);

    const result = store.holdCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      hold
    });

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'holding',
      auto_resolution: null,
      hold
    });
    expect(result.queue.completion_intents['UI-root']).not.toHaveProperty(
      'followup_wait'
    );
  });

  test.each([
    ['a', 0],
    ['c', 1]
  ])('enrolls waiting head %s with %i runnable entries', (head, count) => {
    const store = storeWithIntent();
    beginWait(store);
    const before = store.snapshot(WS);

    const result = store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-root',
          external: false,
          head_sha: String(head).repeat(40),
          completion: {
            source_attempt_id: 'att-UI-root',
            target_base: 'main',
            subject: {
              ...before.completion_intents['UI-root'].subject,
              head_sha: String(head).repeat(40)
            }
          }
        }
      ]
    });

    expect(result.queue.merge_queue).toHaveLength(Number(count));
  });

  test('suppresses the poller verify while a wait stands', () => {
    expect(COMPLETION_VERIFY_SUPPRESSED_PHASES.has('waiting_followup')).toBe(
      true
    );
  });

  test('clears the wait record when re-pinning a new head', () => {
    const store = storeWithIntent();
    beginWait(store);
    store.clearCompletionAutoResolution(WS, {
      root_bead_id: 'UI-root',
      phase: 'gating'
    });
    const subject = store.snapshot(WS).completion_intents['UI-root'].subject;

    const result = store.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'gating',
      subject: { ...subject, head_sha: 'c'.repeat(40) }
    });

    expect(result.queue.completion_intents['UI-root']).not.toHaveProperty(
      'followup_wait'
    );
    expect(result.queue.completion_intents['UI-root'].followup_waits).toEqual([
      { pr_url: PR_URL, head_sha: HEAD }
    ]);
  });

  test('keeps a resumed wait off the runnable queue', () => {
    const store = storeWithIntent();
    beginWait(store);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: false
    });
    store.pauseCompletionIntent(WS, { root_bead_id: 'UI-root' });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });

    const result = store.resumeCompletionIntent(WS, {
      root_bead_id: 'UI-root'
    });

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root'].phase).toBe(
      'waiting_followup'
    );
    expect(result.queue.merge_queue).toEqual([]);
  });

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} [root_bead_id]
   */
  function returnRequest(store, root_bead_id = 'UI-root') {
    return {
      root_bead_id,
      head_sha: HEAD,
      base_sha: 'c'.repeat(40),
      expect: store.snapshot(WS).completion_intents[root_bead_id],
      repo_id: WS,
      pr_number: 1,
      checked_at: 30,
      script_path: 'repo-ops/script/verify',
      script_blob_sha: 'd'.repeat(40)
    };
  }

  test('returns a moved-base wait to gating at the queue tail', () => {
    const store = storeWithIntent();
    beginWait(store);
    settleBaseVerify(store);

    const result = store.finishCompletionFollowupWait(WS, returnRequest(store));

    expect(result.ok).toBe(true);
    expect(result.queue.completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      auto_resolution: null,
      subject: { head_sha: HEAD, base_sha: 'c'.repeat(40) },
      followup_wait: { outcome: 'base_moved' }
    });
    expect(result.queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      'UI-root'
    ]);
  });

  test.each([
    'base verification',
    'replaced wait',
    'opt-out',
    'auto-merge off',
    'deadline'
  ])(
    'rejects a return after %s without consuming the current wait',
    (change) => {
      const store = storeWithIntent();
      beginWait(store);
      if (change !== 'base verification') {
        settleBaseVerify(store);
      }
      const request = returnRequest(store);
      if (change === 'replaced wait') {
        request.expect = structuredClone(request.expect);
        Object.assign(request.expect.followup_wait ?? {}, { at: 9 });
      } else if (change === 'opt-out') {
        store.setRepoOpsOptOut(WS, {
          expected_revision: store.snapshot(WS).revision,
          kind: 'verify',
          opted_out: true
        });
      } else if (change === 'auto-merge off') {
        store.toggleAutoMerge(WS, {
          expected_revision: store.snapshot(WS).revision,
          on: false
        });
      } else if (change === 'deadline') {
        request.checked_at = 99;
      }
      const before = store.snapshot(WS);

      const result = store.finishCompletionFollowupWait(WS, request);

      expect(result.ok).toBe(false);
      expect(result.queue).toEqual(before);
    }
  );

  test('keeps a consumed return across a lost acknowledgement and another root id', () => {
    const store = storeWithIntent();
    beginWait(store);
    settleBaseVerify(store);
    const request = returnRequest(store);
    const snapshot = store.snapshot(WS, { copy: true });
    const alias = structuredClone(snapshot.completion_intents['UI-root']);
    alias.subject.bead_id = 'UI-alias';
    snapshot.completion_intents['UI-alias'] = alias;
    snapshot.pr_wait.push({ ...snapshot.pr_wait[0], bead_id: 'UI-alias' });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(snapshot));
    const writer = createQueueStore();

    const first = writer.finishCompletionFollowupWait(WS, request);
    const duplicate = writer.finishCompletionFollowupWait(WS, request);
    const restored = createQueueStore();
    const other = restored.finishCompletionFollowupWait(
      WS,
      returnRequest(restored, 'UI-alias')
    );

    expect([first.ok, duplicate.ok, other.ok]).toEqual([true, false, false]);
    expect(other.queue.merge_queue.map((row) => row.bead_id)).toEqual([
      'UI-root'
    ]);
  });

  test.each([
    ['UI-root', 'human hold'],
    ['UI-fix1', 'human hold'],
    ['UI-root', 'launch reservation'],
    ['UI-fix1', 'launch reservation']
  ])('refuses a returned wait when %s acquired a %s', (bead_id, reason) => {
    const initial = storeWithIntent();
    beginWait(initial);
    settleBaseVerify(initial);
    initial.place(WS, {
      expected_revision: initial.snapshot(WS).revision,
      bead_id: 'UI-fix1',
      lane: 'parallel'
    });
    const store = createQueueStore({
      humanWaitBlocked: (_ws, id) => id === bead_id && reason === 'human hold'
    });
    const request = { ...returnRequest(store), duplicate: 'UI-fix1' };
    if (reason === 'launch reservation') {
      store
        .laneLaunches(WS)
        .set('launch', { bead_id, lineage_id: bead_id, serial_lane_id: null });
    }

    const result = store.finishCompletionFollowupWait(WS, request);

    expect(result.ok).toBe(false);
    expect(result.queue.merge_queue).toEqual([]);
  });

  test('resumes a parked wait off the runnable queue through the enroller', () => {
    const store = storeWithIntent();
    beginWait(store);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: false
    });
    store.pauseCompletionIntent(WS, { root_bead_id: 'UI-root' });
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const before = store.snapshot(WS);

    const result = store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-root',
          external: false,
          head_sha: HEAD,
          completion: {
            source_attempt_id: 'att-UI-root',
            target_base: 'main',
            subject: before.completion_intents['UI-root'].subject
          }
        }
      ]
    });

    expect(result.queue.completion_intents['UI-root'].phase).toBe(
      'waiting_followup'
    );
    expect(result.queue.merge_queue).toEqual([]);
  });

  test('drops the wait record on a [머지] click', () => {
    const store = storeWithIntent();
    beginWait(store);

    const result = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-root', head_sha: HEAD, target_base: 'main' }]
    });

    expect(result.queue.completion_intents['UI-root']).not.toHaveProperty(
      'followup_wait'
    );
  });

  test('fails a waiting intent without its wait record closed on cold load', () => {
    const store = storeWithIntent();
    beginWait(store);
    const raw = store.snapshot(WS, { copy: true });
    delete raw.completion_intents['UI-root'].followup_wait;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));

    const restored = createQueueStore().snapshot(WS);

    expect(restored.completion_intents['UI-root'].phase).toBe('needs_human');
  });

  /**
   * A waiting intent whose queue has two serial lanes and `UI-fix1` seated in
   * `s1` behind `UI-a` and `UI-b`.
   */
  function storeWithSerialFollowup() {
    const store = storeWithIntent();
    beginWait(store);
    store.setSerialLaneCount(WS, {
      expected_revision: store.snapshot(WS).revision,
      count: 2
    });
    for (const bead_id of ['UI-a', 'UI-b', 'UI-fix1']) {
      store.place(WS, {
        expected_revision: store.snapshot(WS).revision,
        bead_id,
        lane: 's1'
      });
    }
    return store;
  }

  test('moves a serial-lane follow-up to the parallel tail with its row', () => {
    const store = storeWithSerialFollowup();
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-p1'
    });
    const before = store
      .snapshot(WS)
      .serial_lanes[0].entries.find((entry) => entry.bead_id === 'UI-fix1');

    const result = store.moveFollowupsToParallel(WS, {
      root_bead_id: 'UI-root'
    });

    const q = store.snapshot(WS);
    expect(result.moved).toEqual([{ bead_id: 'UI-fix1', lane_id: 's1' }]);
    expect(q.queue).toEqual([
      expect.objectContaining({ bead_id: 'UI-p1' }),
      before
    ]);
  });

  test('leaves the unlinked entries of the same lane in place', () => {
    const store = storeWithSerialFollowup();

    store.moveFollowupsToParallel(WS, { root_bead_id: 'UI-root' });

    expect(
      store.snapshot(WS).serial_lanes[0].entries.map((entry) => entry.bead_id)
    ).toEqual(['UI-a', 'UI-b']);
  });

  test('bumps the revision once across two calls', () => {
    const store = storeWithSerialFollowup();
    const start = store.snapshot(WS).revision;

    store.moveFollowupsToParallel(WS, { root_bead_id: 'UI-root' });
    const second = store.moveFollowupsToParallel(WS, {
      root_bead_id: 'UI-root'
    });

    expect(second).toMatchObject({ ok: false, moved: [] });
    expect(store.snapshot(WS).revision).toBe(start + 1);
  });

  test.each([
    [
      'already parallel',
      (/** @type {ReturnType<typeof createQueueStore>} */ store) => {
        store.place(WS, {
          expected_revision: store.snapshot(WS).revision,
          bead_id: 'UI-fix1'
        });
      }
    ],
    ['not queued', () => {}],
    [
      'in pr_wait',
      (/** @type {ReturnType<typeof createQueueStore>} */ store) => {
        store.place(WS, {
          expected_revision: store.snapshot(WS).revision,
          bead_id: 'UI-fix1',
          lane: 's1'
        });
        store.appendAttempt(WS, {
          expected_revision: store.snapshot(WS).revision,
          attempt: { attempt_id: 'att-UI-fix1', bead_id: 'UI-fix1' }
        });
        store.moveToPrWait(WS, {
          bead_id: 'UI-fix1',
          attempt_id: 'att-UI-fix1',
          patch: { status: 'done', finished_at: 2 }
        });
      }
    ],
    [
      'running',
      (/** @type {ReturnType<typeof createQueueStore>} */ store) => {
        store.place(WS, {
          expected_revision: store.snapshot(WS).revision,
          bead_id: 'UI-fix1',
          lane: 's1'
        });
        store.appendAttempt(WS, {
          expected_revision: store.snapshot(WS).revision,
          attempt: {
            attempt_id: 'att-UI-fix1',
            bead_id: 'UI-fix1',
            status: 'running'
          }
        });
      }
    ]
  ])('writes nothing for a follow-up %s', (_label, arrange) => {
    const store = storeWithIntent();
    beginWait(store);
    store.setSerialLaneCount(WS, {
      expected_revision: store.snapshot(WS).revision,
      count: 2
    });
    arrange(store);
    const start = store.snapshot(WS).revision;

    const result = store.moveFollowupsToParallel(WS, {
      root_bead_id: 'UI-root'
    });

    expect(result).toMatchObject({ ok: false, moved: [] });
    expect(store.snapshot(WS).revision).toBe(start);
  });

  test('writes nothing for an intent that is not waiting on follow-ups', () => {
    const store = storeWithIntent();
    store.setSerialLaneCount(WS, {
      expected_revision: store.snapshot(WS).revision,
      count: 2
    });
    store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-fix1',
      lane: 's1'
    });

    const result = store.moveFollowupsToParallel(WS, {
      root_bead_id: 'UI-root'
    });

    expect(result).toMatchObject({ ok: false, moved: [] });
  });

  describe('hold-entered wait (UI-nqbx)', () => {
    /** @type {import('./queue-store.js').CompletionFollowupWait} */
    const hold_wait = { ...wait, from_hold: true };

    function heldStore() {
      const store = storeWithIntent();
      store.holdCompletionIntent(WS, { root_bead_id: 'UI-root', hold });
      return store;
    }

    /**
     * @param {ReturnType<typeof createQueueStore>} store
     * @param {{ pr_url?: string, hold?: import('./queue-store.js').CompletionHold }} [observed]
     */
    function beginFromHold(store, observed = {}) {
      return store.beginCompletionFollowupWait(WS, {
        root_bead_id: 'UI-root',
        wait: hold_wait,
        resolution,
        expect: { pr_url: PR_URL, hold, ...observed }
      });
    }

    /**
     * A hold-entered wait that just ended in the hold again.
     *
     * @returns {{ store: ReturnType<typeof createQueueStore>, result: any }}
     */
    function exitedStore() {
      const store = heldStore();
      beginFromHold(store);
      const result = store.holdCompletionIntent(WS, {
        root_bead_id: 'UI-root',
        hold: { ...hold, reason: 'script_failed:대기 종료: wait_limit', at: 30 }
      });
      return { store, result };
    }

    function liveWindow() {
      return {
        bead_id: 'UI-root',
        kind: 'resolve',
        provider: 'claude',
        pane_id: '%1',
        tmux_session: 'interactive',
        tmux_window: 'resolve',
        launched_at: 10,
        state: 'live'
      };
    }

    test('persists the hold-entered marker through a cold load', () => {
      const store = heldStore();
      beginFromHold(store);

      const restored = createQueueStore().snapshot(WS);

      expect(
        restored.completion_intents['UI-root'].followup_wait
      ).toMatchObject({ from_hold: true, links: ['UI-fix1'] });
    });

    test('records the links on the spent pair of a hold-entered wait', () => {
      const store = heldStore();

      const result = beginFromHold(store);

      expect(result.queue.completion_intents['UI-root'].followup_waits).toEqual(
        [{ pr_url: PR_URL, head_sha: HEAD, links: ['UI-fix1'] }]
      );
    });

    test('leaves the marker off a wait entered before a hold', () => {
      const store = storeWithIntent();

      const result = beginWait(store);

      expect(
        result.queue.completion_intents['UI-root'].followup_wait
      ).not.toHaveProperty('from_hold');
    });

    test('keeps the hold record while a hold-entered wait stands', () => {
      const store = heldStore();

      const result = beginFromHold(store);

      expect(result.queue.completion_intents['UI-root']).toMatchObject({
        phase: 'waiting_followup',
        hold
      });
    });

    test('writes no hold-entered wait while auto-merge is off', () => {
      const store = heldStore();
      store.toggleAutoMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        on: false
      });

      const result = beginFromHold(store);

      expect(result.ok).toBe(false);
      expect(
        store.snapshot(WS).completion_intents['UI-root']
      ).not.toHaveProperty('followup_wait');
    });

    test('leaves a manual merge request queued instead of writing the wait', () => {
      const store = heldStore();
      store.enqueueMergeManual(WS, {
        expected_revision: store.snapshot(WS).revision,
        entries: [{ bead_id: 'UI-root', head_sha: HEAD, target_base: 'main' }]
      });

      const result = beginFromHold(store);

      expect(result.ok).toBe(false);
      expect(
        store.snapshot(WS).merge_queue.map((entry) => entry.bead_id)
      ).toEqual(['UI-root']);
    });

    test.each([
      ['hold time', { hold: { ...hold, at: 21 } }],
      ['hold operation', { hold: { ...hold, operation_id: 'verify-two' } }],
      ['hold head', { hold: { ...hold, head_sha: 'c'.repeat(40) } }],
      ['PR', { pr_url: 'https://github.com/o/r/pull/2' }]
    ])(
      'writes no hold-entered wait when the %s changed',
      (_label, observed) => {
        const store = heldStore();

        const result = beginFromHold(store, observed);

        expect(result.ok).toBe(false);
        expect(store.snapshot(WS).completion_intents['UI-root'].phase).toBe(
          'holding'
        );
      }
    );

    test('claims the return notice when a hold-entered wait ends in the hold', () => {
      const { result } = exitedStore();

      expect(result.noticed).toBe(true);
    });

    test('gives no second return notice for the same (PR, head)', () => {
      const { store } = exitedStore();

      const again = store.holdCompletionIntent(WS, {
        root_bead_id: 'UI-root',
        hold: { ...hold, at: 40 }
      });

      expect(again.ok).toBe(true);
      expect(again.noticed).toBe(false);
    });

    test('gives no return notice to a wait entered before a hold', () => {
      const store = storeWithIntent();
      beginWait(store);

      const result = store.holdCompletionIntent(WS, {
        root_bead_id: 'UI-root',
        hold
      });

      expect(result.noticed).toBe(false);
    });

    test('persists the return notice and request through a cold load', () => {
      exitedStore();

      const restored = createQueueStore().snapshot(WS);

      expect(restored.completion_intents['UI-root']).toMatchObject({
        hold_exit_notices: [{ pr_url: PR_URL, head_sha: HEAD }],
        hold_return: { pr_url: PR_URL, head_sha: HEAD, requested_at: 30 }
      });
    });

    test('reports the return request due when no window stands in the way', () => {
      const { store } = exitedStore();

      const status = completionHoldReturnState(store.snapshot(WS), 'UI-root');

      expect(status).toMatchObject({
        state: 'due',
        request: { pr_url: PR_URL, head_sha: HEAD, requested_at: 30 }
      });
    });

    test('defers the return request while the row has a live conversation window', () => {
      const { store } = exitedStore();
      store.recordInteractiveSession(WS, liveWindow());

      const status = completionHoldReturnState(store.snapshot(WS), 'UI-root');

      expect(status.state).toBe('deferred');
    });

    test('reports the return request due once the window settles', () => {
      const { store } = exitedStore();
      store.recordInteractiveSession(WS, liveWindow());
      store.markInteractiveSessionsSettled(WS, 'UI-root', 'done');

      const status = completionHoldReturnState(store.snapshot(WS), 'UI-root');

      expect(status.state).toBe('due');
    });

    test('reports the return request used once a conversation launched after it', () => {
      const { store } = exitedStore();
      store.recordInteractiveSession(WS, { ...liveWindow(), launched_at: 30 });

      const status = completionHoldReturnState(store.snapshot(WS), 'UI-root');

      expect(status.state).toBe('used');
    });

    test('keeps the return request on the record while it is only read', () => {
      const { store } = exitedStore();
      completionHoldReturnState(store.snapshot(WS), 'UI-root');

      const restored = createQueueStore().snapshot(WS);

      expect(restored.completion_intents['UI-root'].hold_return).toMatchObject({
        head_sha: HEAD
      });
    });

    test('spends the return request it names', () => {
      const { store } = exitedStore();

      const spent = store.spendCompletionHoldReturn(WS, {
        root_bead_id: 'UI-root',
        requested_at: 30
      });

      expect(spent.ok).toBe(true);
      expect(spent.queue.completion_intents['UI-root']).not.toHaveProperty(
        'hold_return'
      );
    });

    test('leaves a return request recorded at another time unspent', () => {
      const { store } = exitedStore();

      const spent = store.spendCompletionHoldReturn(WS, {
        root_bead_id: 'UI-root',
        requested_at: 29
      });

      expect(spent.ok).toBe(false);
      expect(
        store.snapshot(WS).completion_intents['UI-root'].hold_return
      ).toMatchObject({ requested_at: 30 });
    });

    test('drops the return request when a new head is pinned', () => {
      const { store } = exitedStore();
      const subject = store.snapshot(WS).completion_intents['UI-root'].subject;

      const result = store.setCompletionSubject(WS, {
        root_bead_id: 'UI-root',
        phase: 'gating',
        subject: { ...subject, head_sha: 'c'.repeat(40) }
      });

      expect(result.ok).toBe(true);
      expect(result.queue.completion_intents['UI-root']).not.toHaveProperty(
        'hold_return'
      );
    });
  });
});

describe('attempt failure resume reservation', () => {
  /** @param {ReturnType<typeof createQueueStore>} store */
  function reserve(store) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'failed', bead_id: 'B1', status: 'running' }
    });
    return store.updateAttempt(WS, {
      attempt_id: 'failed',
      patch: { status: 'failed' },
      failure_resume: {
        child_attempt_id: 'reserved',
        fingerprint: 'fingerprint',
        tier: 'individual',
        route: 'spec_backed'
      }
    });
  }

  test('W6 clears only the failed child beside a direct reservation', () => {
    const { store, bead_id } = directSeat();
    store.updateDirectPrerequisite(
      WS,
      store.snapshot(WS).direct_prerequisites[bead_id],
      {
        state: 'reserved',
        slot: true,
        reservation_id: 'direct-resume'
      }
    );
    const before = store.snapshot(WS).direct_prerequisites[bead_id];
    reserve(store);

    const result = store.clearAttemptFailureResume(WS, {
      bead_id: 'B1',
      child_attempt_id: 'reserved'
    });
    const after = createQueueStore().snapshot(WS);

    expect(result.ok).toBe(true);
    expect(after.attempt_failure_resumes.B1).toEqual({
      fingerprints: ['fingerprint'],
      reservation: null
    });
    expect(after.attempts.reserved).toBeUndefined();
    expect(after.direct_prerequisites[bead_id]).toEqual(before);
  });

  test('reloads the terminal failure and its reservation together', () => {
    reserve(createQueueStore());

    const queue = createQueueStore().load(WS);

    expect(queue.attempt_failure_resumes.B1).toEqual({
      fingerprints: ['fingerprint'],
      reservation: {
        failed_attempt_id: 'failed',
        child_attempt_id: 'reserved',
        fingerprint: 'fingerprint',
        tier: 'individual',
        route: 'spec_backed'
      }
    });
    expect(queue.attempts.failed).toMatchObject({
      status: 'failed',
      attempt_failure_resume_pending: true
    });
  });

  test('fences prerecording after a human clears the reserved child', () => {
    const store = createQueueStore();
    reserve(store);
    store.clearAttemptFailureResume(WS, { bead_id: 'B1' });

    const result = store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'reserved', bead_id: 'B1' },
      failure_resume_source: 'failed'
    });

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS).attempt_failure_resumes.B1).toBeUndefined();
  });

  const FAILED_ID = 'B1-1798129000000-1';
  const CHILD_ID = 'B1-1798129000000-2';

  /**
   * A failure whose reserved child already recorded its claim.
   *
   * @param {{ failed?: any, child?: any }} [input]
   */
  function reserveClaimedChild(input = {}) {
    const store = createQueueStore({
      timeline: createBeadTimeline({ workspace_root: WS })
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: FAILED_ID,
        bead_id: 'B1',
        status: 'running',
        claim_actor: 'bdui-' + FAILED_ID,
        worker_claim: 'released',
        ...input.failed
      }
    });
    store.updateAttempt(WS, {
      attempt_id: FAILED_ID,
      patch: { status: 'failed', cause: 'session_failed:is_error' },
      failure_resume: {
        child_attempt_id: CHILD_ID,
        fingerprint: 'fingerprint',
        tier: 'individual',
        route: 'spec_backed'
      }
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: CHILD_ID,
        bead_id: 'B1',
        claim_actor: 'bdui-' + FAILED_ID,
        worker_claim: 'pending',
        ...input.child
      },
      failure_resume_source: FAILED_ID
    });
    return store;
  }

  test.each(/** @type {const} */ (['pending', 'written']))(
    'returns the %s claim of a cleared child to the failed attempt',
    (worker_claim) => {
      const store = reserveClaimedChild({ child: { worker_claim } });

      store.clearAttemptFailureResume(WS, {
        bead_id: 'B1',
        child_attempt_id: CHILD_ID
      });

      const queue = store.snapshot(WS);
      expect(queue.attempts[CHILD_ID]).toBeUndefined();
      expect(queue.attempts[FAILED_ID]).toMatchObject({
        status: 'failed',
        cause: 'session_failed:is_error',
        claim_actor: 'bdui-' + FAILED_ID,
        worker_claim: 'pending'
      });
      expect(queue.attempt_failure_resumes.B1).toEqual({
        fingerprints: ['fingerprint'],
        reservation: null
      });
    }
  );

  test('returns the name of a cleared child to a failed attempt without one', () => {
    const store = reserveClaimedChild({
      failed: { claim_actor: undefined, worker_claim: null },
      child: { claim_actor: 'bdui-' + CHILD_ID }
    });

    store.clearAttemptFailureResume(WS, { bead_id: 'B1' });

    expect(store.snapshot(WS).attempts[FAILED_ID]).toMatchObject({
      claim_actor: 'bdui-' + CHILD_ID,
      worker_claim: 'pending'
    });
  });

  test.each([
    ['another Worker name', 'bdui-' + FAILED_ID],
    ["a person's name", 'operator']
  ])(
    'follows the name an older child claimed under past %s',
    (_name, claim_actor) => {
      const store = reserveClaimedChild({
        failed: { claim_actor },
        child: { claim_actor: 'bdui-' + CHILD_ID, worker_claim: 'written' }
      });

      store.clearAttemptFailureResume(WS, { bead_id: 'B1' });

      expect(store.snapshot(WS).attempts[FAILED_ID]).toMatchObject({
        claim_actor: 'bdui-' + CHILD_ID,
        worker_claim: 'pending'
      });
    }
  );

  test('returns an unconfirmed claim to a failed attempt that still held it', () => {
    const store = reserveClaimedChild({ failed: { worker_claim: 'written' } });

    store.clearAttemptFailureResume(WS, { bead_id: 'B1' });

    expect(store.snapshot(WS).attempts[FAILED_ID]).toMatchObject({
      claim_actor: 'bdui-' + FAILED_ID,
      worker_claim: 'pending'
    });
  });

  test("keeps the confirmed claim a cleared child holds under a person's name", () => {
    const store = reserveClaimedChild({
      failed: { claim_actor: 'operator' },
      child: { claim_actor: 'operator', worker_claim: 'written' }
    });

    store.clearAttemptFailureResume(WS, { bead_id: 'B1' });

    expect(store.snapshot(WS).attempts[FAILED_ID]).toMatchObject({
      claim_actor: 'operator',
      worker_claim: 'written'
    });
  });

  test('leaves the failed attempt alone when the cleared child owes nothing', () => {
    const store = reserveClaimedChild({ child: { worker_claim: 'released' } });

    store.clearAttemptFailureResume(WS, { bead_id: 'B1' });

    expect(store.snapshot(WS).attempts[FAILED_ID].worker_claim).toBe(
      'released'
    );
  });

  test('keeps the owed claim when the reserved child is recorded again', () => {
    const store = reserveClaimedChild();

    const result = store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: CHILD_ID, bead_id: 'B1' },
      failure_resume_source: FAILED_ID
    });

    expect(result.queue.attempts[CHILD_ID]).toMatchObject({
      claim_actor: 'bdui-' + FAILED_ID,
      worker_claim: 'pending'
    });
  });

  test('clears the reservation and fingerprint on authoritative closure', () => {
    const store = createQueueStore();
    reserve(store);

    store.dropClosedRecords(WS, { B1: 'closed' });

    expect(
      createQueueStore().load(WS).attempt_failure_resumes.B1
    ).toBeUndefined();
  });
});

describe('strict queue snapshot (UI-xm29 §4.4 remove)', () => {
  test('answers an empty queue for a workspace without a queue file', () => {
    const store = createQueueStore();

    const queue = store.snapshot(WS, { strict: true });

    expect(queue.attempts).toEqual({});
  });

  test('throws for a workspace whose queue file did not parse', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), '{ not json');
    const store = createQueueStore();

    expect(() => store.snapshot(WS, { strict: true })).toThrow(
      'queue_unreadable'
    );
  });

  test('keeps refusing after the lenient read cached the empty queue', () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), '{ not json');
    const store = createQueueStore();
    const lenient = store.snapshot(WS);

    expect(lenient.attempts).toEqual({});
    expect(() => store.snapshot(WS, { strict: true })).toThrow(
      'queue_unreadable'
    );
  });
});

describe('worker/queue-store settle merged pr_wait (UI-sdcc)', () => {
  const MERGED = 'c'.repeat(40);

  function seedStoppedMergedRows() {
    const store = createQueueStore();
    for (const bead_id of ['UI-a', 'UI-b']) {
      store.appendAttempt(WS, {
        expected_revision: store.snapshot(WS).revision,
        attempt: {
          attempt_id: `att-${bead_id}`,
          bead_id,
          target_base: 'main',
          base_oid: 'b'.repeat(40)
        }
      });
      store.moveToPrWait(WS, {
        bead_id,
        attempt_id: `att-${bead_id}`,
        patch: { status: 'done', finished_at: 1 }
      });
      store.enqueueCompletionIntent(WS, {
        root_bead_id: bead_id,
        source_attempt_id: `att-${bead_id}`,
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id,
          pr_url: 'https://github.com/o/r/pull/1',
          head_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      });
    }
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    for (const bead_id of ['UI-a', 'UI-b']) {
      const row = raw.pr_wait.find(
        (/** @type {{bead_id: string}} */ entry) => entry.bead_id === bead_id
      );
      row.merge_sha = MERGED;
      raw.cleanup_failed[bead_id] = {
        step: 'branch_cleanup',
        reason: 'script_failed',
        bd_restore: null,
        at: 1,
        detail: null
      };
      raw.fix_waits[bead_id] = {
        bead_id,
        rig: 'UI',
        failure_identity: 'verify:boom',
        entered_at: 1,
        state: 'waiting'
      };
      raw.attempts[`retry-${bead_id}`] = {
        attempt_id: `retry-${bead_id}`,
        bead_id,
        status: 'retry_wait',
        started_at: 2,
        finished_at: 3,
        retry: {
          cause: 'provider_capacity',
          attempts: 1,
          max: 3,
          next_at: 5000,
          origin_attempt_id: `att-${bead_id}`
        }
      };
    }
    raw.merge_queue = [
      { bead_id: 'UI-a', resolution_rounds: 0, rebase_rounds: 0 },
      { bead_id: 'UI-b', resolution_rounds: 0, rebase_rounds: 0 }
    ];
    raw.lineages = ['UI-a', 'UI-b'].map((bead_id) => ({
      bead_id,
      origin_attempt_id: `att-${bead_id}`,
      cause: 'provider_capacity',
      next_at: 5000,
      attempts: 1
    }));
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    return createQueueStore();
  }

  test('moves the stopped merged row to done', () => {
    const store = seedStoppedMergedRows();

    const result = store.forceSettlePrWait(WS, {
      bead_id: 'UI-a',
      merge_sha: MERGED
    });

    expect(result.ok).toBe(true);
    expect(result.queue.pr_wait.map((entry) => entry.bead_id)).toEqual([
      'UI-b'
    ]);
    expect(result.queue.done.map((entry) => entry.bead_id)).toEqual(['UI-a']);
  });

  test('clears the settled bead records and keeps the other bead records', () => {
    const store = seedStoppedMergedRows();

    const result = store.forceSettlePrWait(WS, {
      bead_id: 'UI-a',
      merge_sha: MERGED
    });

    const q = result.queue;
    expect(Object.keys(q.cleanup_failed)).toEqual(['UI-b']);
    expect(Object.keys(q.fix_waits)).toEqual(['UI-b']);
    expect(Object.keys(q.completion_intents)).toEqual(['UI-b']);
    expect(q.merge_queue.map((entry) => entry.bead_id)).toEqual(['UI-b']);
    expect(q.lineages.map((lineage) => lineage.bead_id)).toEqual(['UI-b']);
    expect(q.attempts['retry-UI-a'].retry?.next_at).toBeNull();
    expect(q.attempts['retry-UI-b'].retry?.next_at).toBe(5000);
  });

  test('keeps the settled bead off the retry ladder after a reload', () => {
    const store = seedStoppedMergedRows();
    store.forceSettlePrWait(WS, { bead_id: 'UI-a', merge_sha: MERGED });

    const reloaded = createQueueStore().load(WS);

    expect(reloaded.lineages.map((lineage) => lineage.bead_id)).toEqual([
      'UI-b'
    ]);
    expect(reloaded.done.map((entry) => entry.bead_id)).toEqual(['UI-a']);
  });
});

describe('waits across serial lanes (UI-ua50)', () => {
  // UI-a waits for UI-d. UI-c, ahead of UI-d in s2, waits for UI-b elsewhere.
  const waits = [
    { blocker: 'UI-d', blockee: 'UI-a' },
    { blocker: 'OPS-1', blockee: 'UI-c' },
    { blocker: 'UI-b', blockee: 'OPS-1' }
  ];

  /** @param {{ s1?: string[], s2?: string[], parallel?: string[] }} lanes */
  function seated({ s1 = [], s2 = [], parallel = [] }) {
    const store = createQueueStore();
    store.setSerialLaneCount(WS, { expected_revision: 0, count: 2 });
    for (const [lane, ids] of Object.entries({ s1, s2, parallel })) {
      for (const bead_id of ids) {
        store.place(WS, {
          bead_id,
          lane,
          expected_revision: store.snapshot(WS).revision
        });
      }
    }
    return store;
  }

  /** @param {ReturnType<typeof createQueueStore>} store */
  function lanesOf(store) {
    return store
      .snapshot(WS)
      .serial_lanes.map((lane) => lane.entries.map((row) => row.bead_id));
  }

  test('moves the added group ahead without reordering the other rows', () => {
    const store = seated({ s1: ['UI-x', 'UI-a'], s2: ['UI-c', 'UI-d'] });

    store.placeSerialGroup(WS, {
      expected_revision: store.snapshot(WS).revision,
      lane: 's1',
      ordered_bead_ids: ['UI-b', 'UI-y'],
      waits
    });

    expect(lanesOf(store)[0]).toEqual(['UI-x', 'UI-b', 'UI-a', 'UI-y']);
  });

  test('refuses a replan that leaves two lanes waiting on each other', () => {
    const store = seated({ s1: ['UI-a'], s2: ['UI-c', 'UI-d'] });
    const before = store.snapshot(WS);

    const result = store.replan(WS, {
      expected_revision: before.revision,
      layout: { parallel: [], s1: ['UI-a', 'UI-b'], s2: ['UI-c', 'UI-d'] },
      pins: {},
      added: ['UI-b'],
      waits
    });

    expect(result).toMatchObject({ ok: false, reason: 'dependency_conflict' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('refuses a relocation that leaves two lanes waiting on each other', () => {
    const store = seated({
      s1: ['UI-a'],
      s2: ['UI-c', 'UI-d'],
      parallel: ['UI-b']
    });
    const before = store.snapshot(WS);

    const result = store.relocate(
      WS,
      {
        root_dir: WS,
        expected_revision: before.revision,
        lane: 's1',
        index: 1,
        members: [
          { bead_id: 'UI-b', from: 'waiting', lane: 'parallel', index: 0 }
        ]
      },
      [],
      new Set(),
      waits
    );

    expect(result).toMatchObject({ ok: false, reason: 'dependency_conflict' });
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('accepts unrelated work while two lanes already wait on each other', () => {
    const store = seated({ s1: ['UI-a', 'UI-b'], s2: ['UI-c', 'UI-d'] });

    const result = store.place(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-x',
      lane: 's1',
      waits
    });

    expect(result.ok).toBe(true);
    expect(lanesOf(store)[0]).toEqual(['UI-a', 'UI-b', 'UI-x']);
  });

  test('accepts the reorder that frees two lanes waiting on each other', () => {
    const store = seated({ s1: ['UI-a', 'UI-b'], s2: ['UI-c', 'UI-d'] });

    const result = store.reorder(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-b',
      lane: 's1',
      to_index: 0,
      waits
    });

    expect(result.ok).toBe(true);
    expect(lanesOf(store)[0]).toEqual(['UI-b', 'UI-a']);
  });
});

describe('merge commands sent without a known outcome (UI-yvny §4)', () => {
  const HEAD = 'a'.repeat(40);
  const NEXT_HEAD = 'c'.repeat(40);
  const PR_URL = 'https://github.com/o/r/pull/7';
  const MINUTE = 60_000;
  const PIN = {
    bead_id: 'UI-1',
    pr_url: PR_URL,
    pr_number: 7,
    head_sha: HEAD,
    target_base: 'main'
  };
  const SUBJECT = {
    role: /** @type {const} */ ('root'),
    bead_id: 'UI-1',
    pr_url: PR_URL,
    head_sha: HEAD,
    base_sha: 'b'.repeat(40),
    merged_sha: null
  };
  let now = 0;

  beforeEach(() => {
    now = 1000;
  });

  /** @param {Record<string, unknown>} [patch] */
  function send(patch = {}) {
    return {
      request_id: 'request-1',
      bead_id: 'UI-1',
      pr_url: PR_URL,
      head_sha: HEAD,
      target_base: 'main',
      turn_id: null,
      sent_at: 1000,
      deadline_at: 1000 + 30 * MINUTE,
      process: null,
      exit: null,
      ...patch
    };
  }

  const open = () => createQueueStore({ now: () => now });

  /** One Worker PR in `pr_wait`. */
  function waiting() {
    const store = open();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      patch: { status: 'done' }
    });
    return store;
  }

  /** @param {ReturnType<typeof createQueueStore>} store */
  const enroll = (store) =>
    store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: HEAD,
          completion: {
            source_attempt_id: 'att-1',
            target_base: 'main',
            subject: SUBJECT
          }
        }
      ]
    });

  /** The same PR as a queued completion root with auto-merge on. */
  function rooted() {
    const store = waiting();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    enroll(store);
    return store;
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {Record<string, unknown>} [patch]
   */
  const settle = (store, patch = {}) =>
    store.settleUnlandedMerge(WS, {
      pr_url: PR_URL,
      request_id: 'request-1',
      head_sha: HEAD,
      reason: 'pr_draft',
      ...patch
    });

  test.each([false, true])(
    'keeps the commit of a merge confirmed not landed out of the queue (restarted: %s)',
    (restarted) => {
      const store = rooted();
      store.recordMergeSend(WS, send());
      settle(store);
      const next = restarted ? open() : store;

      enroll(next);

      expect(next.snapshot(WS)).toMatchObject({
        merge_queue: [],
        completion_intents: {
          'UI-1': {
            phase: 'needs_human',
            terminal_reason: { reason: 'retry_exhausted:pr_draft' }
          }
        }
      });
    }
  );

  test('excludes the commit when the item has no completion intent', () => {
    const store = waiting();
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    store.recordMergeSend(WS, send());

    const ended = settle(store);

    expect(ended.queue.merge_queue).toEqual([]);
    expect(ended.queue.auto_merge_skips['UI-1']).toMatchObject({
      head_sha: HEAD,
      reason: 'retry_exhausted:pr_draft'
    });
  });

  test('ends a forced merge, its send and its place in one write', () => {
    const store = rooted();
    const { authority_id } = store.forceDirectMerge(WS, PIN);
    const authority = store.snapshot(WS).merge_queue[0].authority;
    store.recordMergeSend(
      WS,
      send({ request_id: authority_id }),
      /** @type {any} */ (authority)
    );
    const before = store.snapshot(WS);

    const ended = settle(store, { request_id: authority_id });

    expect(before.direct_merges?.['UI-1'].state).toBe('calling');
    expect(ended.queue.revision).toBe(before.revision + 1);
    expect(ended.queue).toMatchObject({
      merge_queue: [],
      direct_merges: { 'UI-1': { state: 'refused', reason: 'pr_draft' } },
      completion_intents: { 'UI-1': { phase: 'needs_human' } }
    });
    expect(ended.queue.merge_sends?.[PR_URL]).toBeUndefined();
  });

  test('ends nothing for a commit pushed after the send', () => {
    const store = rooted();
    store.recordMergeSend(WS, send());

    const ended = settle(store, { head_sha: NEXT_HEAD });

    expect(ended.queue.merge_sends?.[PR_URL]).toBeUndefined();
    expect(ended.queue.completion_intents['UI-1'].phase).toBe('gating');
    expect(ended.queue.merge_queue).toHaveLength(1);
  });

  test('keeps the evidence and the first deadline of a send across a restart', () => {
    const store = waiting();
    store.recordMergeSend(WS, send());
    store.noteMergeSend(WS, {
      pr_url: PR_URL,
      request_id: 'request-1',
      process: { pid: 4242, started_at: 900 }
    });
    store.noteMergeSend(WS, {
      pr_url: PR_URL,
      request_id: 'request-1',
      exit: { at: 2000, reason: 'merge_failed:unknown' }
    });

    const restored = open().snapshot(WS);

    expect(restored.merge_sends?.[PR_URL]).toEqual(
      send({
        process: { pid: 4242, started_at: 900 },
        exit: { at: 2000, reason: 'merge_failed:unknown' }
      })
    );
  });

  test('takes no second send of a PR while the first is open', () => {
    const store = waiting();
    store.recordMergeSend(WS, send());

    const second = store.recordMergeSend(WS, send({ request_id: 'request-2' }));

    expect(second.ok).toBe(false);
    expect(second.queue.merge_sends?.[PR_URL].request_id).toBe('request-1');
  });

  test.each([
    { name: 'before its deadline', at: 30 * MINUTE, sent: {}, pin: {} },
    {
      name: 'of another commit',
      at: 31 * MINUTE,
      sent: {},
      pin: { head_sha: NEXT_HEAD }
    },
    {
      name: 'on a shared turn',
      at: 31 * MINUTE,
      sent: { turn_id: 'turn-1' },
      pin: {}
    }
  ])('refuses a new [머지] over an open send $name', ({ at, sent, pin }) => {
    const store = waiting();
    store.recordMergeSend(WS, send(sent));
    now = at;

    const clicked = store.forceDirectMerge(WS, { ...PIN, ...pin });

    expect(clicked).toMatchObject({
      ok: false,
      reason: 'merge_call_unconfirmed'
    });
    expect(clicked.queue.merge_sends?.[PR_URL]).toBeDefined();
  });

  test('lets a new [머지] replace a send without a turn after its deadline', () => {
    const store = waiting();
    store.recordMergeSend(WS, send());
    now = 1000 + 30 * MINUTE;

    const clicked = store.forceDirectMerge(WS, PIN);

    expect(clicked.queue.merge_queue[0].authority?.id).toBe(
      clicked.authority_id
    );
    expect(clicked.queue.merge_sends?.[PR_URL]).toBeUndefined();
  });

  test('opens a new forced request over a call whose deadline passed', () => {
    const store = waiting();
    const first = store.forceDirectMerge(WS, PIN).authority_id;
    store.recordMergeSend(
      WS,
      send({ request_id: first }),
      /** @type {any} */ (store.snapshot(WS).merge_queue[0].authority)
    );
    const attached = store.forceDirectMerge(WS, PIN).authority_id;
    now = 1000 + 30 * MINUTE;

    const clicked = store.forceDirectMerge(WS, PIN);

    expect(attached).toBe(first);
    expect(clicked.ok).toBe(true);
    expect(clicked.authority_id).not.toBe(first);
    expect(clicked.queue.direct_merges?.['UI-1']).toBeUndefined();
  });
});

describe('the merge decision of the user in the queue (UI-yvny §3)', () => {
  const HEAD = 'a'.repeat(40);
  const NEXT_HEAD = 'c'.repeat(40);
  const PR_URL = 'https://github.com/o/r/pull/7';
  const NEXT_PR_URL = 'https://github.com/o/r/pull/8';
  const PIN = {
    bead_id: 'UI-1',
    pr_url: PR_URL,
    pr_number: 7,
    head_sha: HEAD,
    target_base: 'main'
  };

  const open = () => createQueueStore({ now: () => 500 });

  /** One Worker PR in `pr_wait`. */
  function waiting() {
    const store = open();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      patch: { status: 'done' }
    });
    return store;
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} [pr_url]
   */
  const ask = (store, pr_url = PR_URL) =>
    store.shelveForMergeDecision(WS, { bead_id: 'UI-1', pr_url });

  /**
   * Click [보관] or [보관 해제], the latter deciding about `released_pr_url`.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {boolean} on
   * @param {string} [released_pr_url]
   */
  const click = (store, on, released_pr_url) =>
    store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'UI-1',
      on,
      ...(released_pr_url === undefined ? {} : { released_pr_url })
    });

  test('names the decision as the source of the shelf across a restart', () => {
    const store = waiting();

    const result = ask(store);

    expect(result.ok).toBe(true);
    expect(open().snapshot(WS).merge_shelved).toEqual({
      'UI-1': { at: 500, source: 'merge_decision' }
    });
  });

  test('takes a queued PR out and leaves its completion intent gating', () => {
    const store = waiting();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: HEAD,
          completion: {
            source_attempt_id: 'att-1',
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: 'UI-1',
              pr_url: PR_URL,
              head_sha: HEAD,
              base_sha: 'b'.repeat(40),
              merged_sha: null
            }
          }
        }
      ]
    });

    const { queue } = ask(store);

    expect(queue.merge_queue).toEqual([]);
    expect(queue.auto_merge_skips).toEqual({});
    expect(queue.completion_intents['UI-1'].phase).toBe('gating');
  });

  test.each([
    {
      name: 'queued merge of a person',
      act: (/** @type {ReturnType<typeof createQueueStore>} */ store) => {
        store.forceDirectMerge(WS, PIN);
      }
    },
    {
      name: 'merge without a known outcome',
      act: (/** @type {ReturnType<typeof createQueueStore>} */ store) => {
        store.forceDirectMerge(WS, PIN);
        store.recordMergeSend(
          WS,
          {
            request_id: 'request-1',
            bead_id: 'UI-1',
            pr_url: PR_URL,
            head_sha: HEAD,
            target_base: 'main',
            turn_id: null,
            sent_at: 1,
            deadline_at: 2,
            process: null,
            exit: null
          },
          /** @type {any} */ (store.snapshot(WS).merge_queue[0].authority)
        );
      }
    },
    {
      name: 'merge request that waits for a verification',
      act: (/** @type {ReturnType<typeof createQueueStore>} */ store) => {
        store.openForceRequest(WS, {
          request_id: 'request-1',
          digest: 'digest',
          target: { kind: 'pr_wait', bead_id: 'UI-1' },
          bead_id: 'UI-1',
          action: 'merge',
          actor: { kind: 'click' },
          reason: null,
          pin: { pr_number: 7, head_sha: HEAD },
          skipped_checks: []
        });
        store.updateForceRequest(WS, 'request-1', { state: 'queued' });
      }
    }
  ])('does not shelve a PR over a $name', ({ act }) => {
    const store = waiting();
    act(store);
    const before = store.snapshot(WS);

    const result = ask(store);

    expect(result.ok).toBe(false);
    expect(store.snapshot(WS)).toEqual(before);
  });

  test('leaves the shelf of a person as it is', () => {
    const store = waiting();
    click(store, true);

    ask(store);
    store.liftMergeDecisionShelf(WS, 'UI-1');

    expect(store.snapshot(WS).merge_shelved).toEqual({ 'UI-1': { at: 500 } });
  });

  test('lifts the shelf it wrote itself', () => {
    const store = waiting();
    ask(store);

    const result = store.liftMergeDecisionShelf(WS, 'UI-1');

    expect(result.ok).toBe(true);
    expect(result.queue.merge_shelved).toEqual({});
  });

  test('keeps a released PR out of the shelf across a restart and a new commit', () => {
    const store = waiting();
    ask(store);
    click(store, false, PR_URL);
    const restarted = open();
    restarted.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', head_sha: NEXT_HEAD, target_base: 'main' }],
      present_ids: ['UI-1']
    });

    const result = ask(restarted);

    expect(result.ok).toBe(false);
    expect(result.queue.merge_released).toEqual({
      'UI-1': { pr_url: PR_URL, at: 500 }
    });
    expect(result.queue.merge_queue).toHaveLength(1);
  });

  test('waits for a new decision once the released PR is another one', () => {
    const store = waiting();
    ask(store);
    click(store, false, PR_URL);

    const result = ask(store, NEXT_PR_URL);

    expect(result.queue).toMatchObject({
      merge_shelved: { 'UI-1': { source: 'merge_decision' } },
      merge_released: {}
    });
  });

  test('records no release for an ordinary [보관 해제], so the PR waits for the user again', () => {
    const store = waiting();
    click(store, true);
    const lifted = click(store, false);

    const result = ask(store);

    expect(lifted.ok).toBe(true);
    expect(lifted.queue.merge_released?.['UI-1']).toBeUndefined();
    expect(result.queue.merge_shelved['UI-1']).toEqual({
      at: 500,
      source: 'merge_decision'
    });
  });

  test.each([
    {
      name: 'a draft',
      hold: (/** @type {ReturnType<typeof createQueueStore>} */ store) =>
        store.leaveMergeQueue(WS, 'UI-1')
    },
    { name: 'the decision of the user', hold: ask }
  ])(
    'remembers across a restart under which authority $name took a queued PR out',
    ({ hold }) => {
      const store = waiting();
      store.enqueueMergeAuto(WS, {
        entries: [{ bead_id: 'UI-1', head_sha: HEAD, target_base: 'main' }]
      });
      const { authority } = store.snapshot(WS).merge_queue[0];

      hold(store);

      const restarted = open().snapshot(WS);
      expect(restarted.merge_queue).toEqual([]);
      expect(restarted.merge_returns).toEqual({ 'UI-1': [authority] });
    }
  );

  test('forgets that authority once the row is finished', () => {
    const store = waiting();
    store.enqueueMergeAuto(WS, {
      entries: [{ bead_id: 'UI-1', head_sha: HEAD, target_base: 'main' }]
    });
    const held = store.leaveMergeQueue(WS, 'UI-1').queue.merge_returns;

    const { queue } = store.moveToDone(WS, { bead_id: 'UI-1' });

    expect(held).toHaveProperty('UI-1');
    expect(queue.merge_returns).toEqual({});
  });

  test('takes a release back when a person shelves the PR again', () => {
    const store = waiting();
    ask(store);
    click(store, false, PR_URL);

    const result = click(store, true);

    expect(result.queue).toMatchObject({
      merge_shelved: { 'UI-1': { at: 500 } },
      merge_released: {}
    });
  });

  test.each([
    {
      name: 'the merged bead moves to done',
      leave: (/** @type {ReturnType<typeof createQueueStore>} */ store) =>
        store.moveToDone(WS, { bead_id: 'UI-1' })
    },
    {
      name: 'the row is discarded',
      leave: (/** @type {ReturnType<typeof createQueueStore>} */ store) =>
        store.removeFromPrWait(WS, { bead_id: 'UI-1' })
    },
    {
      name: 'a person takes the row down',
      leave: (/** @type {ReturnType<typeof createQueueStore>} */ store) =>
        store.forceDropPrWait(WS, {
          bead_id: 'UI-1',
          request_id: 'request-1',
          pr_url: PR_URL,
          pr_number: 7
        })
    }
  ])('drops the release when $name', ({ leave }) => {
    const store = waiting();
    ask(store);
    click(store, false, PR_URL);

    const { queue } = leave(store);

    expect(queue).toMatchObject({ merge_released: {} });
    expect(queue.merge_released?.['UI-1']).toBeUndefined();
  });

  test('keeps the release when a later run delivers the same bead again', () => {
    const store = waiting();
    ask(store);
    click(store, false, PR_URL);

    const { queue } = store.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      patch: { status: 'done' }
    });

    expect(queue.merge_released).toHaveProperty('UI-1');
  });

  test('drops the release of a closed session PR', () => {
    const store = open();
    store.shelveForMergeDecision(WS, {
      bead_id: 'EXT-1',
      pr_url: PR_URL,
      overlay: true
    });
    store.setMergeShelved(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id: 'EXT-1',
      on: false,
      released_pr_url: PR_URL
    });

    const { queue } = store.dropClosedRecords(WS, { 'EXT-1': 'closed' });

    expect(queue).toMatchObject({ merge_released: {} });
    expect(queue.merge_released?.['EXT-1']).toBeUndefined();
  });
});
