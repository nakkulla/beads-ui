import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __resetTimingSettingsForTest,
  __setTimingOverridesForTest
} from '../timing-settings.js';
import { createAutoMerge } from './auto-merge.js';
import { createBeadTimeline } from './bead-timeline.js';
import {
  COMPLETION_RETRY_DELAYS_MS,
  COMPLETION_RETRY_POLICY,
  NEEDS_HUMAN_FAMILIES,
  NEEDS_HUMAN_NOTIFY_CLASSES,
  classifyCompletionFailure,
  completionFailureComment,
  completionFailureSummary,
  createCleanupInterruptionAnnouncer,
  createCompletionActionDriver,
  createCompletionFailureKey,
  createCompletionIntentCoordinator,
  decideCompletionAction,
  foldNeedsHumanReason,
  migrateStoredNeedsHumanReason,
  needsHumanNextAction
} from './completion-intent.js';
import { createForeignHandoffAnnouncer } from './foreign-handoff.js';
import { createLockManager } from './locks.js';
import {
  evaluateMergeGate,
  observedReviewReceiptState,
  reviewReceiptState
} from './merge-gate.js';
import { createMergeQueue } from './merge-queue.js';
import { createNotifier } from './notify.js';
import {
  classifyOperationRecovery,
  repairHandoffDescription
} from './operation-recovery.js';
import { createPrActions } from './pr-actions.js';
import { createPrObservationStore } from './pr-observations.js';
import { createPrPoller } from './pr-poller.js';
import { resolverHistory } from './pr-resolution.js';
import { emitQueueChanged, onQueueChanged } from './queue-events.js';
import { createQueueStore } from './queue-store.js';
import { judgeQuickFixHandoff } from './quick-fix-handoff.js';
import { EXEC_RECEIPT_MERGE_GATE } from './receipt-check.js';
import { createRepoOperationCoordinator } from './repo-operation-coordinator.js';
import { repoOpsVerifyReceiptState } from './repo-ops-display.js';
import { createFailureConversationLauncher } from './resolve-session.js';
import { __resetWorkerRuntimeForTest, getWorkerRuntime } from './runtime.js';
import { verificationProgressFile } from './verification-progress.js';
import { digest, savePrivate } from './verification-queue.js';
import {
  loadWorkRecoveryPolicy,
  workRecoveryClassification
} from './work-recovery-policy.js';

const DRIVER_WS = '/repo';
/** @type {string[]} */
const tmp_dirs = [];

/**
 * @param {Record<string, any>} [patch]
 */
function holdGate(patch = {}) {
  return redGate({
    verdict: {
      enabled: false,
      tier: 'verify',
      gate_badge: '검증 실패',
      reason: 'script_failed'
    },
    evidence: {
      verify: { output_tail: 'build failed', log_path: '/logs/verify-one.log' }
    },
    ...patch
  });
}

/**
 * @param {Record<string, any>} [overrides]
 */
function holdHarness(overrides = {}) {
  const store = seededCompletionStore();
  const comment = vi.fn(commentSpy());
  const hold = vi.fn(async () => {});
  const append = vi.fn();
  const completionGate = vi.fn(async () => holdGate());
  const driver = actionDriver(store, {
    prActions: { completionGate },
    bd: { comment },
    notify: { hold, needsHuman: vi.fn(async () => {}) },
    timeline: { append },
    now: () => 100,
    ...overrides
  });
  return { store, driver, comment, hold, append, completionGate };
}

/**
 * @param {ReturnType<typeof createQueueStore>} store
 * @param {ReturnType<typeof createCompletionActionDriver>} driver
 * @param {string} [root]
 */
async function driveOnce(store, driver, root = 'UI-root') {
  const current = store.snapshot(DRIVER_WS).completion_intents[root];
  const fact = await driver.observe(root, current);
  const action = decideCompletionAction({
    auto_merge: true,
    intent: current,
    fact
  });
  if (action) {
    await driver.onAction(root, action, current);
  }
  await driver.commentsIdle();
  return { fact, action };
}

/**
 * Record a verify of the head that never got a seat.
 *
 * @param {ReturnType<typeof createQueueStore>} store
 */
function holdVerify(store) {
  const { head_sha, base_sha, pr_url } = intent().subject;
  store.ensureRepoOperation(DRIVER_WS, {
    operation_id: 'held-verify',
    repo_id: DRIVER_WS,
    kind: 'verify',
    subjects: [{ bead_id: 'UI-root', merged_sha: head_sha }],
    effective_base_sha: base_sha,
    target_base: 'main',
    target_sha: head_sha,
    verify_head_sha: head_sha,
    verify_stage: 'pre_merge',
    script_mode: '100755',
    script_blob_sha: 'c'.repeat(40),
    pr_verification: {
      bead_id: 'UI-root',
      binding: {
        pr_number: 1,
        pr_url,
        head_sha,
        at: 1,
        reason: 'initial',
        base_changed: false
      }
    }
  });
  const { attempt_id } =
    store.snapshot(DRIVER_WS).repo_operations['held-verify'];
  store.startRepoOperation(DRIVER_WS, {
    operation_id: 'held-verify',
    attempt_id,
    process_identity: { pid: 2, pgid: 2, started_at: 2 },
    log_path: '/logs/held-verify.log'
  });
  store.holdRepoOperationForSeat(DRIVER_WS, {
    operation_id: 'held-verify',
    attempt_id,
    log_digest: null,
    finished_at: 9
  });
  return {
    ok: false,
    action: 'verify_blocked',
    reason: 'seat_wait_expired',
    verify_operation_id: 'held-verify',
    head_sha
  };
}

/** @typedef {ReturnType<typeof createQueueStore>} Store */

/**
 * One failed check of the held head. A person's rerun names the forced request
 * that made it.
 *
 * @param {Store} store
 * @param {string} operation_id
 * @param {{ retry_of?: string, force_request?: string }} [rerun]
 */
function failedCheck(store, operation_id, rerun = {}) {
  const { head_sha, base_sha } = intent().subject;
  store.ensureRepoOperation(DRIVER_WS, {
    operation_id,
    repo_id: DRIVER_WS,
    kind: 'verify',
    subjects: [{ bead_id: 'UI-root', merged_sha: head_sha }],
    effective_base_sha: base_sha,
    target_base: 'main',
    target_sha: head_sha,
    verify_head_sha: head_sha,
    verify_stage: 'pre_merge',
    script_mode: '100755',
    script_blob_sha: 'c'.repeat(40),
    ...rerun
  });
  const { attempt_id } =
    store.snapshot(DRIVER_WS).repo_operations[operation_id];
  store.startRepoOperation(DRIVER_WS, {
    operation_id,
    attempt_id,
    process_identity: { pid: 2, pgid: 2, started_at: 2 },
    log_path: `/logs/${operation_id}.log`
  });
  store.settleRepoOperation(DRIVER_WS, {
    operation_id,
    attempt_id,
    exit_code: 1,
    signal: null,
    failure: {
      code: 'script_failed',
      fingerprint: '',
      detail: '',
      interrupted: false,
      summary: `${operation_id} said why`
    }
  });
}

/** @param {string} operation_id */
function gateOf(operation_id) {
  return holdGate({
    evidence: {
      verify: {
        output_tail: 'build failed',
        log_path: `/logs/${operation_id}.log`
      }
    }
  });
}

/**
 * One pass over the roots, with or without a row in the merge queue.
 *
 * @param {ReturnType<typeof createQueueStore>} store
 * @param {ReturnType<typeof createCompletionActionDriver>} driver
 */
function offQueuePass(store, driver) {
  return createCompletionIntentCoordinator({
    workspace: DRIVER_WS,
    store,
    observe: driver.observe,
    onAction: driver.onAction
  }).reconcile();
}

/** The gate of a PR whose check waits for its landing turn. */
function deferredGate() {
  return holdGate({
    verdict: { enabled: true, tier: 'eligible', reason: null }
  });
}

describe('completion verify hold', () => {
  test('classifies the repo-ops failure at the verify stage', async () => {
    const { store, driver } = holdHarness();

    const fact = await driver.observe(
      'UI-root',
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    );

    expect(fact).toMatchObject({
      state: 'verify_hold',
      failure_key: { stage: 'verify', reason: 'script_failed' },
      op_id: 'verify-one'
    });
  });

  test('holds a failed head and publishes its one handoff', async () => {
    const { store, driver, comment, hold, append } = holdHarness();

    const { action } = await driveOnce(store, driver);

    expect(action?.kind).toBe('hold');
    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [],
      completion_intents: {
        'UI-root': {
          phase: 'holding',
          hold: {
            class: 'pre_merge_hold',
            cause: 'verify_failure',
            reason: 'script_failed',
            operation_id: 'verify-one',
            head_sha: 'a'.repeat(40),
            at: 100,
            comment_at: 100
          }
        }
      }
    });
    expect(append).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: 'merge_step',
        seq: `hold:${'a'.repeat(40)}`,
        summary: '머지 보류 — 검증 실패 · script_failed'
      })
    );
    expect(comment).toHaveBeenCalledTimes(1);
    expect(comment.mock.calls[0][1]).toContain('## 🤖 완료 보류 기록');
    expect(comment.mock.calls[0][1]).toContain(
      '- 원인: script_failed — 머지 전 검증이 실패했습니다.'
    );
    expect(comment.mock.calls[0][1]).toContain(
      `- 대상: ${'a'.repeat(40)} (base ${'b'.repeat(40)})`
    );
    expect(comment.mock.calls[0][1]).toContain(
      '- 다음: 수정 커밋을 같은 브랜치에 push → 자동 재검증·머지 · 또는 [세션에서 이어가기]'
    );
    expect(hold).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        failure_class: '머지 전 검증 실패',
        next_action: '수정 커밋 push(자동 재검증) 또는 [세션에서 이어가기]'
      })
    );
  });

  /** The gate of a head whose verify is held without a seat. */
  function seatGate() {
    return holdGate({
      verdict: {
        enabled: false,
        tier: 'verify',
        gate_badge: '검증 실패',
        reason: 'seat_wait_expired'
      }
    });
  }

  test('holds a head whose check never got a seat without the handoff of a failure', async () => {
    const launchForBead = vi.fn(async () => ({ session: 'launched' }));
    const refusal = vi.fn(async () => null);
    const { store, driver, comment, hold, append, completionGate } =
      holdHarness({
        failureConversation: { launchForBead },
        verifyRepair: { refusal, kick: vi.fn() }
      });
    completionGate.mockResolvedValue(seatGate());

    await driveOnce(store, driver);
    await driver.onAction(
      'UI-root',
      { kind: 'launch_hold_return' },
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    );

    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [],
      completion_intents: {
        'UI-root': { phase: 'holding', hold: { reason: 'seat_wait_expired' } }
      }
    });
    expect(append).not.toHaveBeenCalled();
    expect(comment).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(refusal).not.toHaveBeenCalled();
    expect(launchForBead).not.toHaveBeenCalled();
  });

  test('publishes the handoff of a failure that follows a hold without a seat', async () => {
    const { store, driver, comment, hold, completionGate } = holdHarness();
    completionGate.mockResolvedValueOnce(seatGate());
    await driveOnce(store, driver);

    await driveOnce(store, driver);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].hold
    ).toMatchObject({ reason: 'script_failed', comment_at: 100 });
    expect(comment).toHaveBeenCalledExactlyOnceWith(
      'UI-root',
      expect.stringContaining('script_failed')
    );
    expect(hold).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])(
    'holds the merge of a check that never got a seat when a Worker decides itself: %s',
    async (decides) => {
      const policy = loadWorkRecoveryPolicy();
      const store = seededCompletionStore(
        decides
          ? {
              version: 1,
              attempt_id: 'att-root',
              runner: 'claude',
              lane: 'headless',
              request_id: digest(['worker', 'att-root']),
              source_commit: policy.source_commit,
              digest: policy.digest
            }
          : undefined
      );
      const blocked = holdVerify(store);
      const comment = vi.fn(commentSpy());
      const hold = vi.fn(async () => {});
      const driver = actionDriver(store, {
        prActions: { completionGate: vi.fn(async () => deferredGate()) },
        bd: { comment },
        notify: { hold }
      });

      await driver.onMergeResult('UI-root', 'UI-root', blocked);
      await driver.commentsIdle();

      expect(store.snapshot(DRIVER_WS)).toMatchObject({
        merge_queue: [],
        completion_intents: {
          'UI-root': {
            phase: 'holding',
            hold: { reason: 'seat_wait_expired', operation_id: 'held-verify' }
          }
        }
      });
      expect(comment).not.toHaveBeenCalled();
      expect(hold).not.toHaveBeenCalled();
    }
  );

  test('silences re-observation of the same failed head', async () => {
    const { store, driver, comment, hold, append } = holdHarness();
    await driveOnce(store, driver);
    comment.mockClear();
    hold.mockClear();
    append.mockClear();

    const { action } = await driveOnce(store, driver);

    expect(action?.kind).toBe('hold');
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'holding', hold: { comment_at: 100 } });
    expect(comment).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  test('drops a manually re-queued held head without a second handoff', async () => {
    const { store, driver, comment, hold, append } = holdHarness();
    await driveOnce(store, driver);
    comment.mockClear();
    hold.mockClear();
    append.mockClear();
    const before = store.snapshot(DRIVER_WS);
    const requeued = store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: before.revision,
      entries: [
        { bead_id: 'UI-root', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });
    expect(requeued.ok).toBe(true);
    expect(
      store.snapshot(DRIVER_WS).merge_queue.some((e) => e.bead_id === 'UI-root')
    ).toBe(true);

    await driveOnce(store, driver);

    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [],
      completion_intents: { 'UI-root': { phase: 'holding' } }
    });
    expect(comment).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  test('announces the check a person ran again once more when it fails on the same commit', async () => {
    const { store, driver, hold, completionGate } = holdHarness();
    failedCheck(store, 'verify-one');
    await driveOnce(store, driver);
    failedCheck(store, 'verify-again', {
      retry_of: 'verify-one',
      force_request: 'person-1'
    });
    completionGate.mockResolvedValue(gateOf('verify-again'));

    await driveOnce(store, driver);
    await driveOnce(store, driver);

    expect(
      /** @type {any[][]} */ (hold.mock.calls).map(
        ([input]) => input.reason_detail
      )
    ).toEqual(['verify-one said why', 'verify-again said why']);
  });

  test.each([true, false])(
    'announces a failed rerun of a held commit without a queue row, also after a restart (auto merge %s)',
    async (on) => {
      const { store, driver, hold } = holdHarness();
      failedCheck(store, 'verify-one');
      await driveOnce(store, driver);
      if (!on) {
        store.toggleAutoMerge(DRIVER_WS, {
          expected_revision: store.snapshot(DRIVER_WS).revision,
          on: false
        });
        await offQueuePass(store, driver);
      }
      failedCheck(store, 'verify-again', {
        retry_of: 'verify-one',
        force_request: 'person-1'
      });
      const before = hold.mock.calls.length;

      await offQueuePass(store, driver);
      await offQueuePass(store, driver);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-hold-rerun-'));
      tmp_dirs.push(dir);
      const file = path.join(dir, 'queue.json');
      fs.writeFileSync(file, JSON.stringify(store.snapshot(DRIVER_WS)));
      const restarted = createQueueStore({ filePathFor: () => file });
      await offQueuePass(
        restarted,
        actionDriver(restarted, {
          prActions: { completionGate: async () => gateOf('verify-again') },
          bd: { comment: commentSpy() },
          notify: { hold }
        })
      );

      expect(before).toBe(1);
      expect(hold).toHaveBeenCalledTimes(2);
      expect(hold).toHaveBeenLastCalledWith(
        expect.objectContaining({ reason_detail: 'verify-again said why' })
      );
      expect(
        restarted.snapshot(DRIVER_WS).completion_intents['UI-root']
      ).toMatchObject({
        phase: on ? 'holding' : 'paused',
        hold: { operation_id: 'verify-again' }
      });
    }
  );

  test('stays silent when the same commit is checked again without a person', async () => {
    const { store, driver, hold, completionGate } = holdHarness();
    failedCheck(store, 'verify-one');
    await driveOnce(store, driver);
    failedCheck(store, 'verify-again', { retry_of: 'verify-one' });
    completionGate.mockResolvedValue(gateOf('verify-again'));

    await driveOnce(store, driver);
    await offQueuePass(store, driver);

    expect(hold).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['script_failed', 'verify-two'],
    ['timeout', 'verify-one'],
    ['timeout', 'verify-two']
  ])(
    'refreshes same-head reason %s and operation %s without repeating the handoff',
    async (reason, operation_id) => {
      const { store, driver, comment, hold, append, completionGate } =
        holdHarness();
      await driveOnce(store, driver);
      comment.mockClear();
      hold.mockClear();
      append.mockClear();
      completionGate.mockResolvedValue(
        holdGate({
          verdict: {
            enabled: false,
            tier: 'verify',
            gate_badge: '검증 실패',
            reason
          },
          evidence: {
            verify: {
              output_tail: 'timed out',
              log_path: `/logs/${operation_id}.log`
            }
          }
        })
      );

      await driveOnce(store, driver);

      expect(
        store.snapshot(DRIVER_WS).completion_intents['UI-root'].hold
      ).toMatchObject({
        reason,
        operation_id,
        log_path: `/logs/${operation_id}.log`,
        summary: 'timed out',
        comment_at: 100
      });
      expect(comment).not.toHaveBeenCalled();
      expect(hold).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    }
  );

  test('repins a new head and clears its previous hold', async () => {
    const { store, driver, completionGate } = holdHarness();
    await driveOnce(store, driver);
    completionGate.mockResolvedValue(
      holdGate({ subject: { ...intent().subject, head_sha: 'c'.repeat(40) } })
    );

    const result = await driveOnce(store, driver);

    expect(result.fact.state).toBe('stale');
    expect(result.action).toEqual({ kind: 'gate' });
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'gating',
      hold: null,
      subject: { head_sha: 'c'.repeat(40) }
    });
  });

  test('preserves one hold handoff when the base changes under the same head', async () => {
    const now = vi.fn(() => 100);
    const { store, driver, completionGate, comment, hold, append } =
      holdHarness({ now });
    await driveOnce(store, driver);
    const before = store.snapshot(DRIVER_WS);
    const previous_hold = before.completion_intents['UI-root'].hold;
    const subject = {
      ...before.completion_intents['UI-root'].subject,
      base_sha: 'c'.repeat(40)
    };
    completionGate.mockResolvedValue(
      holdGate({ subject, base_sha: subject.base_sha })
    );
    now.mockReturnValue(200);

    const requeued = store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: before.revision,
      entries: [
        { bead_id: 'UI-root', head_sha: subject.head_sha, target_base: 'main' }
      ]
    });
    const regated = await driveOnce(store, driver);
    const repinned = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const held_again = await driveOnce(store, driver);
    const after = store.snapshot(DRIVER_WS);

    expect(requeued.ok).toBe(true);
    expect(regated.fact.state).toBe('stale');
    expect(regated.action).toEqual({ kind: 'gate' });
    expect(repinned).toMatchObject({
      phase: 'gating',
      subject,
      hold: previous_hold
    });
    expect(held_again.fact.state).toBe('verify_hold');
    expect(held_again.action?.kind).toBe('hold');
    expect(after.completion_intents['UI-root']).toMatchObject({
      phase: 'holding',
      hold: {
        head_sha: subject.head_sha,
        base_sha: subject.base_sha,
        at: 200,
        comment_at: 100
      }
    });
    expect(after.merge_queue).toEqual([]);
    expect(comment).toHaveBeenCalledTimes(1);
    expect(hold).toHaveBeenCalledTimes(1);
    const hold_events = append.mock.calls.filter(
      ([event]) =>
        event.kind === 'merge_step' && event.seq === `hold:${subject.head_sha}`
    );
    expect(hold_events).toHaveLength(1);
  });

  test('prefers the operation ledger summary for the held failure', async () => {
    const { store, driver, comment, hold } = holdHarness();
    const snapshot = store.snapshot.bind(store);
    vi.spyOn(store, 'snapshot').mockImplementation((workspace) => ({
      ...snapshot(workspace),
      repo_operations: /** @type {any} */ ({
        'verify-one': {
          failure: { summary: 'repo-ops verify: npm run build failed' }
        }
      })
    }));

    await driveOnce(store, driver);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].hold?.summary
    ).toBe('repo-ops verify: npm run build failed');
    expect(comment.mock.calls[0][1]).toContain(
      '- 요약: repo-ops verify: npm run build failed'
    );
    expect(hold).toHaveBeenCalledWith(
      expect.objectContaining({
        reason_detail: 'repo-ops verify: npm run build failed'
      })
    );
  });

  test.each(['green', 'conflict'])(
    'merges a held head after observing %s',
    (state) => {
      const current = intent({ phase: 'holding' });

      const action = decideCompletionAction({
        auto_merge: true,
        intent: current,
        fact: { state: /** @type {any} */ (state) }
      });

      expect(action).toEqual({ kind: 'merge_subject' });
    }
  );

  test('terminalizes forged approval from a held head', async () => {
    const { store, driver, completionGate } = holdHarness();
    await driveOnce(store, driver);
    completionGate.mockResolvedValue(
      holdGate({
        verdict: {
          enabled: false,
          tier: 'receipt',
          reason: 'receipt_unbacked:approval_forged'
        }
      })
    );

    await driveOnce(store, driver);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'receipt_unresolvable:approval_forged' }
    });
  });

  test('silences a persisted hold after a store and driver restart', async () => {
    const { store, driver } = holdHarness();
    await driveOnce(store, driver);
    const snapshot = store.snapshot(DRIVER_WS);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-hold-restart-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    fs.writeFileSync(file, JSON.stringify(snapshot));
    const restarted_store = createQueueStore({ filePathFor: () => file });
    const comment = vi.fn(commentSpy());
    const hold = vi.fn(async () => {});
    const append = vi.fn();
    const restarted = actionDriver(restarted_store, {
      prActions: { completionGate: async () => holdGate() },
      bd: { comment },
      notify: { hold, needsHuman: vi.fn(async () => {}) },
      timeline: { append }
    });

    const { action } = await driveOnce(restarted_store, restarted);

    expect(action?.kind).toBe('hold');
    expect(
      restarted_store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'holding', hold: { comment_at: 100 } });
    expect(comment).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  test('keys timeline lines by head even when operations repeat or are absent', async () => {
    const { store, driver, append, comment, hold, completionGate } =
      holdHarness();
    await driveOnce(store, driver);
    for (const [head, log_path] of [
      ['c', '/logs/verify-one.log'],
      ['d', null]
    ]) {
      completionGate.mockResolvedValue(
        holdGate({
          subject: { ...intent().subject, head_sha: String(head).repeat(40) },
          evidence: { verify: { log_path } }
        })
      );
      await driveOnce(store, driver);
      await driveOnce(store, driver);
    }

    const events = append.mock.calls
      .map(([event]) => event)
      .filter((event) => event.seq.startsWith('hold:'));

    expect(events.map((event) => event.seq)).toEqual(
      ['a', 'c', 'd'].map((head) => `hold:${head.repeat(40)}`)
    );
    expect(comment).toHaveBeenCalledTimes(3);
    expect(hold).toHaveBeenCalledTimes(3);
  });

  test('lets a green PR merge between two failed heads without halting', async () => {
    const { store, comment, hold, append } = holdHarness();
    for (const root of ['UI-B', 'UI-C']) {
      store.appendAttempt(DRIVER_WS, {
        expected_revision: store.snapshot(DRIVER_WS).revision,
        attempt: {
          attempt_id: root,
          bead_id: root,
          repo: DRIVER_WS,
          target_base: 'main',
          base_oid: 'b'.repeat(40),
          runner: 'claude'
        }
      });
      store.moveToPrWait(DRIVER_WS, {
        bead_id: root,
        attempt_id: root,
        patch: { status: 'done', finished_at: 1 }
      });
      store.enqueueCompletionIntent(DRIVER_WS, {
        root_bead_id: root,
        source_attempt_id: root,
        target_base: 'main',
        subject: { ...intent().subject, bead_id: root }
      });
    }
    const merged = vi.fn(async (root) => {
      store.moveToDone(DRIVER_WS, { bead_id: root });
      return {
        ok: true,
        action: /** @type {const} */ ('merged'),
        reason: null
      };
    });
    const driver = actionDriver(store, {
      prActions: {
        completionGate: async (/** @type {string} */ root) =>
          holdGate({
            subject: { ...intent().subject, bead_id: root },
            ...(root === 'UI-B'
              ? { verdict: { enabled: true, tier: 'ready' } }
              : {})
          })
      },
      bd: { comment },
      notify: { hold, needsHuman: vi.fn(async () => {}) },
      timeline: { append }
    });
    const merge_queue = createMergeQueue({
      workspace: DRIVER_WS,
      store,
      merge: merged,
      observePr: async () => ({ state: 'MERGED' }),
      onCompletionResult: driver.onMergeResult
    });
    const coordinator = createCompletionIntentCoordinator({
      workspace: DRIVER_WS,
      store,
      observe: driver.observe,
      onAction: driver.onAction
    });

    await coordinator.reconcile();
    await coordinator.reconcile();
    await merge_queue.kick();
    await coordinator.reconcile();
    await driver.commentsIdle();

    await merge_queue.kick();

    expect(merged).toHaveBeenCalledTimes(1);
    expect(merged.mock.calls[0][0]).toBe('UI-B');
    expect(store.snapshot(DRIVER_WS).merge_queue).toEqual([]);
    expect(store.snapshot(DRIVER_WS).completion_intents['UI-C'].phase).toBe(
      'holding'
    );
    expect(comment).toHaveBeenCalledTimes(2);
    expect(hold).toHaveBeenCalledTimes(2);
    expect(merge_queue.state()).toMatchObject({
      active: null,
      failures: {},
      waiting: null
    });
    expect(store.snapshot(DRIVER_WS)).not.toHaveProperty('hold');
  });
});

/**
 * @param {Record<string, unknown>} [patch]
 * @returns {any}
 */
function intent(patch = {}) {
  return {
    target_base: 'main',
    phase: 'gating',
    subject: {
      role: 'root',
      bead_id: 'UI-root',
      pr_url: 'https://github.com/o/r/pull/1',
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      merged_sha: null
    },
    active_op: null,
    terminal_reason: null,
    ...patch
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  __resetTimingSettingsForTest();
  // Only the timeline tests set it; deleting it unconditionally keeps a failed
  // one from leaking a temp state root into the rest of the file.
  delete process.env.XDG_STATE_HOME;
  for (const dir of tmp_dirs.splice(0)) {
    try {
      removeTempDir(dir);
    } catch {
      /* ignore */
    }
  }
});

/**
 * @returns {ReturnType<typeof createQueueStore>}
 */
function seededCompletionStore(
  worker_decision = /** @type {Record<string,any>|undefined} */ (undefined)
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-completion-'));
  tmp_dirs.push(dir);
  const store = createQueueStore({
    filePathFor: () => path.join(dir, 'queue.json')
  });
  store.appendAttempt(DRIVER_WS, {
    expected_revision: 0,
    attempt: {
      attempt_id: 'att-root',
      bead_id: 'UI-root',
      ...(worker_decision ? { worker_decision } : {}),
      repo: DRIVER_WS,
      target_base: 'main',
      base_oid: 'b'.repeat(40),
      runner: 'claude'
    }
  });
  store.moveToPrWait(DRIVER_WS, {
    bead_id: 'UI-root',
    attempt_id: 'att-root',
    patch: { status: 'done', finished_at: 1 }
  });
  store.toggleAutoMerge(DRIVER_WS, {
    expected_revision: store.snapshot(DRIVER_WS).revision,
    on: true
  });
  store.enqueueCompletionIntent(DRIVER_WS, {
    root_bead_id: 'UI-root',
    source_attempt_id: 'att-root',
    target_base: 'main',
    subject: intent().subject
  });
  return store;
}

test
  .skipIf(
    !fs.existsSync(
      path.join(
        os.homedir(),
        '.codex',
        'skills',
        'workflow',
        'scripts',
        'worker-decision.py'
      )
    )
  )
  .each(['pre_merge', 'post_merge'])(
  'worker_decision_roundtrip keeps each %s failure and its recovery on the original PR',
  async (stage) => {
    const policy = loadWorkRecoveryPolicy();
    const pin = {
      version: 1,
      runner: 'codex',
      lane: 'headless',
      digest: policy.digest,
      source_commit: policy.source_commit,
      request_id: digest(['worker', 'att-root']),
      attempt_id: 'att-root'
    };
    let store = seededCompletionStore(pin);
    const state = tmp_dirs.at(-1) || '';
    process.env.XDG_STATE_HOME = state;
    const bead_id = 'UI-root';
    const pre = stage === 'pre_merge';
    const { head_sha, base_sha, pr_url } = intent().subject;
    const candidate = pre ? head_sha : 'd'.repeat(40);
    const snapshot = () => store.snapshot(DRIVER_WS);
    const subject = { ...intent().subject, merged_sha: pre ? null : candidate };
    const script = path.join(state, 'verify.cjs');
    const events = path.join(state, 'events');
    fs.writeFileSync(
      script,
      [
        '#!' + process.execPath,
        "const fs=require('node:fs')",
        "const at=fs.existsSync('events')?fs.readFileSync('events','utf8').split('end').length:1",
        "fs.appendFileSync('events','start ' + at + '\\n')",
        "console.log('verification',at)",
        "fs.appendFileSync('events','end ' + at + '\\n')",
        'process.exit(at<4 ? 1:0)'
      ].join('\n'),
      { mode: 0o700 }
    );
    const notify = { needsHuman: vi.fn(), hold: vi.fn() };
    const merged = vi.fn();
    const remaining = vi.fn();
    const current = () => snapshot().completion_intents[bead_id];
    if (!pre) {
      store.setCompletionSubject(DRIVER_WS, {
        root_bead_id: bead_id,
        phase: 'cleaning',
        subject
      });
    }
    function restore() {
      store = createQueueStore({
        filePathFor: () => path.join(state, 'queue.json')
      });
      const operations = createRepoOperationCoordinator({
        workspace: DRIVER_WS,
        repo: state,
        store,
        locks: createLockManager(),
        gitRun: async (args) => {
          const file = args.at(-1);
          const stdout =
            args[0] === 'show'
              ? '[verify]\nscript = "repo-ops/script/verify"\ntimeout_ms = 12000'
              : args[0] === 'ls-tree'
                ? (file === 'repo-ops/config.toml' ? '100644' : '100755') +
                  ' blob ' +
                  'c'.repeat(40) +
                  '\t' +
                  file
                : '';
          return { code: 0, stdout, stderr: '' };
        },
        verifyCheckout: {
          materialize: async () => ({
            ok: true,
            path: state,
            tree_sha: 'f'.repeat(40)
          }),
          verify: async () => ({ ok: true }),
          cleanup: async () => {}
        },
        transition: /** @type {never} */ ({
          reclaim: () => {},
          materialize: async () => ({ ok: true, path: script })
        })
      });
      async function runVerify() {
        const authority = snapshot().merge_queue.find(
          (row) => row.bead_id === bead_id
        )?.authority;
        const input = {
          repo: state,
          origin: 'origin',
          target_base: 'main',
          base_sha,
          head_sha,
          bead_id,
          pr_url,
          pr_number: 1,
          script_path: 'repo-ops/script/verify',
          ...(pre
            ? { retry_requested_at: authority?.granted_at }
            : { final_sha: candidate, retry_chain: true })
        };
        const launched = await operations.ensureVerify(input);
        expect(launched).toMatchObject({
          ok: true,
          operation_id: expect.any(String)
        });
        const id = String(launched.operation_id);
        const receipt = await operations.waitForTerminal(id, {
          head_sha,
          poll_ms: 40,
          timeout_ms: 12000
        });
        expect(receipt).toMatchObject({
          operation_id: id,
          state: expect.stringMatching(/^(failed|succeeded)$/)
        });
        expect(await operations.ensureVerify(input)).toMatchObject({
          operation_id: id,
          adopted: true
        });
        return /** @type {NonNullable<typeof receipt>} */ (receipt);
      }
      const driver = actionDriver(store, {
        repo: state,
        notify,
        prActions: {
          completionGate: async () => ({
            ok: true,
            subject,
            base_sha,
            verdict: { enabled: true, tier: 'ready' },
            evidence: {}
          }),
          resumeCompletionCleanup: async () => postCheck()
        },
        kickMerge: async () => preCheck()
      });
      async function preCheck() {
        const receipt = await runVerify();
        if (receipt.ok) {
          merged();
          store.moveToDone(DRIVER_WS, { bead_id });
        } else {
          await driver.onMergeResult(bead_id, bead_id, {
            ok: false,
            action: 'verify_blocked',
            reason: receipt.reason,
            head_sha,
            verify_operation_id: receipt.operation_id
          });
        }
      }
      async function postCheck() {
        const receipt = await runVerify();
        if (receipt.ok) {
          remaining();
          store.moveToDone(DRIVER_WS, { bead_id });
        } else {
          store.recordCleanupFailure(DRIVER_WS, {
            bead_id,
            step: 'repo_operations',
            reason: receipt.reason,
            verify_operation_id: receipt.operation_id,
            log_path: receipt.log_path
          });
        }
        return { ok: receipt.ok };
      }
      const coordinator = createCompletionIntentCoordinator({
        workspace: DRIVER_WS,
        store,
        observe: driver.observe,
        onAction: driver.onAction
      });
      return { coordinator, postCheck };
    }
    let runtime = restore();
    if (pre) {
      await runtime.coordinator.reconcile();
    } else {
      await runtime.postCheck();
    }
    const history = () =>
      Object.entries(snapshot().repo_operations).filter(
        ([, op]) => op.kind === 'verify'
      );
    const count = () => fs.readFileSync(events, 'utf8').split('end').length - 1;
    for (let n = 1; n <= 3; n++) {
      expect(count()).toBe(n);
      expect(merged).not.toHaveBeenCalled();
      expect(remaining).not.toHaveBeenCalled();
      const [operation_id, op] = history()[n - 1];
      expect(op).toMatchObject({
        state: 'failed',
        failure: { code: 'script_failed', evidence_confirmed: true }
      });
      const pending = pre
        ? current().hold?.operation_id
        : snapshot().cleanup_failed[bead_id]?.verify_operation_id;
      expect(pending).toBe(operation_id);
      runtime = restore();
      await runtime.coordinator.reconcile();
      expect(count()).toBe(n);
      const item = n === 2 ? 'B' : 'A';
      const file = verificationProgressFile(pin, operation_id);
      /** @param {string[]} [items] */
      function evidence(items = [item]) {
        const command = [
          process.execPath,
          '-e',
          'console.log(process.argv.slice(1).join(","))',
          ...items
        ];
        const check = spawnSync(command[0], command.slice(1), { cwd: state });
        savePrivate(file, {
          version: 1,
          request_id: pin.request_id,
          attempt_id: pin.attempt_id,
          stage,
          operation_id,
          candidate,
          base_sha,
          failure_sha256: op.log_digest,
          causes: { [item]: item },
          affected_items: [item],
          related: [
            {
              command,
              candidate,
              exit: check.status,
              items,
              capture: 'related',
              sha256: createHash('sha256').update(check.stdout).digest('hex')
            }
          ]
        });
        fs.writeFileSync(
          path.join(path.dirname(file), 'related'),
          check.stdout,
          { mode: 0o600 }
        );
      }
      evidence();
      if (n === 3) {
        await runtime.coordinator.reconcile();
        expect(count()).toBe(n);
        evidence(['A', 'B']);
      }
      await runtime.coordinator.reconcile();
      if (pre && count() === n) {
        runtime = restore();
        await runtime.coordinator.reconcile();
      }
      expect(
        store.reserveVerificationProgress(DRIVER_WS, bead_id, operation_id).ok
      ).toBe(false);
    }
    expect(history().map(([, op]) => op.exit_code)).toEqual([1, 1, 1, 0]);
    expect(new Set(history().map(([, op]) => op.log_path)).size).toBe(4);
    expect(count()).toBe(4);
    expect(notify.needsHuman).not.toHaveBeenCalled();
    expect(notify.hold).not.toHaveBeenCalled();
    expect(merged).toHaveBeenCalledTimes(pre ? 1 : 0);
    expect(remaining).toHaveBeenCalledTimes(pre ? 0 : 1);
  },
  90000
);

/**
 * @param {Record<string, unknown>} [patch]
 */
function redGate(patch = {}) {
  return {
    ok: true,
    target_base: 'main',
    base_sha: 'b'.repeat(40),
    subject: intent().subject,
    verdict: {
      enabled: false,
      tier: 'verify',
      reason: 'verify_cmd_failed'
    },
    evidence: {
      verify: {
        head_sha: 'a'.repeat(40),
        ok: false,
        reason: 'verify_cmd_failed',
        output_tail: 'regression',
        log_path: '/state/verify.log'
      }
    },
    ...patch
  };
}

/**
 * @param {ReturnType<typeof createQueueStore>} store
 * @param {Record<string, any>} [overrides]
 */
function actionDriver(store, overrides = {}) {
  return createCompletionActionDriver({
    workspace: DRIVER_WS,
    store,
    prActions: {
      completionGate: vi.fn(async () => redGate())
    },
    ...overrides
  });
}

/**
 * A `bd.comment` stand-in whose recorded calls stay typed as the adapter's
 * `(bead_id, text)` pair.
 *
 * @param {() => void} [effect]
 * @returns {(bead_id: string, text: string) => Promise<void>}
 */
function commentSpy(effect) {
  return async () => {
    if (effect) {
      effect();
    }
  };
}

/**
 * @param {string|null} [op_id]
 */
function mergeOperation(op_id = null) {
  const failure_key = createCompletionFailureKey({
    stage: 'merge_subject',
    reason: 'merge_ready',
    subject_sha: 'a'.repeat(40),
    base_sha: 'b'.repeat(40),
    evidence: {}
  });
  const generated_id = `completion-${createHash('sha256')
    .update(
      JSON.stringify({
        root_bead_id: 'UI-root',
        kind: 'merge_subject',
        repair_round: null,
        stage: failure_key.stage,
        reason: failure_key.reason,
        subject_sha: failure_key.subject_sha,
        base_sha: failure_key.base_sha,
        result_digest: failure_key.result_digest
      })
    )
    .digest('hex')
    .slice(0, 24)}`;
  return {
    op_id: op_id || generated_id,
    kind: /** @type {const} */ ('merge_subject'),
    failure_key,
    attempt_id: null,
    status: /** @type {const} */ ('prepared')
  };
}

/**
 * @param {ReturnType<typeof seededCompletionStore>} store
 */
function terminalizeResolutionTimeout(store) {
  store.prepareCompletionOp(DRIVER_WS, {
    root_bead_id: 'UI-root',
    phase: 'merging',
    op: mergeOperation()
  });
  store.terminalizeCompletionIntent(DRIVER_WS, {
    root_bead_id: 'UI-root',
    terminal: {
      reason: 'resolution_timeout',
      stage: 'conflict_resolution',
      failure_key: null,
      evidence: 'historical timeout',
      log_path: null,
      at: 1
    }
  });
}

describe('a conflict that stopped on retry_wait', () => {
  /**
   * `history` adds the account-preempt lineage that stalled UI-qrte: two
   * paused implementation attempts a later attempt took over, a finished
   * implementation, and a paused verify repair the conflict retry resumed.
   * `orphan_pause` leaves one more paused implementation nobody resumed.
   *
   * @param {boolean} [manual]
   * @param {boolean} [corrected]
   * @param {{ history?: boolean, orphan_pause?: boolean }} [options]
   */
  function interrupted(manual = false, corrected = false, options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    const open = () =>
      createQueueStore({ filePathFor: () => file, now: () => 200 });
    const active_op = mergeOperation();
    const cause = 'session_failed:no_result';
    const scheduled = {
      bead_id: 'UI-root',
      origin_attempt_id: 'res',
      attempts: corrected ? 0 : 1,
      cause,
      next_at: 180
    };
    const head_sha = 'a'.repeat(40);
    const hold = {
      cause: 'verify_failure',
      head_sha,
      base_sha: 'e'.repeat(40),
      reason: 'script_failed',
      at: 50
    };
    /**
     * @param {string} attempt_id
     * @param {string|null} resumed_from
     * @param {Record<string, unknown>} [patch]
     */
    const preempted = (attempt_id, resumed_from, patch = {}) => ({
      attempt_id,
      bead_id: 'UI-root',
      repo: DRIVER_WS,
      target_base: 'main',
      resumed_from,
      status: 'paused',
      cause: 'account_preempt:5h',
      finished_at: 20,
      control: { kind: 'pause', phase: 'done', requested_at: 19 },
      head_oid: head_sha,
      base_oid: hold.base_sha,
      ...patch
    });
    const history = options.history
      ? {
          impl1: preempted('impl1', null),
          impl2: preempted('impl2', 'impl1'),
          impl3: preempted('impl3', 'impl2', {
            status: 'done',
            cause: null,
            control: null
          }),
          vr: preempted('vr', 'impl3', {
            conflict_resolution: true,
            verify_repair: true,
            finished_at: 40
          }),
          ...(options.orphan_pause && { stray: preempted('stray', null) })
        }
      : {};
    const seat = {
      bead_id: 'UI-root',
      resolution_rounds: 1,
      rebase_rounds: 1,
      authority: {
        id: 'click',
        source: 'manual',
        target_base: 'main',
        requested_head_sha: head_sha,
        granted_at: 1
      },
      resolution: {
        state: 'yielded',
        yielded_at: 120,
        deadline_at: 500,
        settled_at: null,
        attempt_id: 'res',
        subject_bead_id: 'UI-root',
        dispatch_head_sha: head_sha,
        head_ref: 'UI-root',
        base_ref: 'main'
      }
    };
    fs.writeFileSync(
      file,
      JSON.stringify({
        auto_merge: !manual,
        merge_queue: manual ? [seat] : [],
        pr_wait: [],
        completion_intents: {
          'UI-root': intent({
            session_pr: true,
            phase: manual ? 'merging' : 'needs_human',
            active_op,
            hold,
            terminal_reason: manual
              ? null
              : {
                  stage: 'conflict_resolution',
                  reason:
                    'conflict_unresolved:resolution_attempt_status_invalid',
                  failure_key: active_op.failure_key,
                  evidence: 'resolution_attempt_status_invalid',
                  at: 110
                }
          })
        },
        ...(options.history && {
          verify_repairs: {
            [intent().subject.pr_url]: {
              bead_id: 'UI-root',
              count: 1,
              reservation: null,
              last_request: {
                attempt_id: 'vr',
                origin_attempt_id: 'vr',
                repo: DRIVER_WS,
                target_base: 'main',
                head_sha,
                head_ref: 'UI-root',
                hold,
                launched: true
              }
            }
          }
        }),
        attempts: {
          ...history,
          res: {
            attempt_id: 'res',
            bead_id: 'UI-root',
            repo: DRIVER_WS,
            ...(options.history && { resumed_from: 'vr' }),
            conflict_resolution: true,
            external_conflict: true,
            target_base: 'main',
            head_oid: head_sha,
            cause,
            status: 'retry_wait',
            finished_at: 100,
            ...(corrected && {
              transport: 'hub',
              hub_phase: 'closed',
              runner: 'codex',
              hub_retry_excluded: true
            }),
            retry: {
              ...scheduled,
              ...(corrected && { recorded_attempts: 1 }),
              max: 3,
              next_at: 300
            }
          }
        },
        lineages: [scheduled]
      })
    );
    return { store: open(), open };
  }
  const successor = {
    url: intent().subject.pr_url,
    state: 'OPEN',
    head_ref: 'UI-root',
    base_ref: 'main',
    head_sha: 'c'.repeat(40),
    base_sha: 'd'.repeat(40),
    mergeable: 'MERGEABLE',
    ancestry: 'ancestor'
  };

  test('settles the dropped row once and retains the old verification and retry evidence across reload', async () => {
    const { store, open } = interrupted();
    const driver = actionDriver(store, {
      prActions: { observeConflict: async () => successor }
    });

    const first = await driver.recoverConflict('UI-root');
    await driver.recoverConflict('UI-root');

    expect(first).toBe('recovered');
    const queue = open().snapshot(DRIVER_WS);
    expect(queue).toMatchObject({
      lineages: [],
      pr_wait: [],
      attempts: {
        res: {
          status: 'superseded',
          retry: { attempts: 1, max: 3, next_at: null }
        }
      },
      merge_queue: [
        {
          bead_id: 'UI-root',
          resolution_rounds: 2,
          rebase_rounds: 3,
          authority: { source: 'automatic' }
        }
      ],
      completion_intents: {
        'UI-root': {
          phase: 'gating',
          active_op: null,
          subject: {
            head_sha: successor.head_sha,
            base_sha: successor.base_sha
          },
          hold: null,
          terminal_reason: null,
          resumed_terminal: { evidence: 'resolution_attempt_status_invalid' },
          conflict_recoveries: [
            {
              origin_attempt_id: 'res',
              head_sha: successor.head_sha,
              base_sha: successor.base_sha,
              hold: { reason: 'script_failed' },
              op: { op_id: mergeOperation().op_id }
            }
          ]
        }
      }
    });
  });

  test.each([
    { mergeable: 'MERGEABLE' },
    { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
  ])(
    'neither recovers nor retries the conflict of a $mergeable draft',
    async (mergeability) => {
      const { store } = interrupted(true);
      const driver = actionDriver(store, {
        prActions: {
          observeConflict: async () => ({
            ...successor,
            ...mergeability,
            is_draft: true
          })
        }
      });

      const verdict = await driver.recoverConflict('UI-root');

      expect(verdict).toBe('wait');
    }
  );

  test('rechecks the successor once after a Hub correction and keeps its new failure across restarts', async () => {
    const { open } = interrupted(false, true);
    const observeConflict = vi.fn(async () => successor);
    const { head_sha, base_sha } = successor;
    const completionGate = vi.fn(async () =>
      holdGate({
        base_sha,
        subject: { ...intent().subject, head_sha, base_sha }
      })
    );

    for (let pass = 0; pass < 3; pass++) {
      const store = open();
      const driver = actionDriver(store, {
        prActions: { observeConflict, completionGate }
      });
      const coordinator = createCompletionIntentCoordinator({
        workspace: DRIVER_WS,
        store,
        recoverConflict: driver.recoverConflict,
        observe: driver.observe,
        onAction: driver.onAction
      });
      await coordinator.reconcile();
      await driver.commentsIdle();
    }

    expect(observeConflict).toHaveBeenCalledTimes(1);
    expect(completionGate).toHaveBeenCalledTimes(1);
    expect(open().snapshot(DRIVER_WS)).toMatchObject({
      lineages: [],
      merge_queue: [],
      attempts: {
        res: {
          status: 'superseded',
          hub_retry_excluded: true,
          retry: {
            origin_attempt_id: 'res',
            recorded_attempts: 1,
            attempts: 0,
            max: 3,
            next_at: null
          }
        }
      },
      completion_intents: {
        'UI-root': {
          phase: 'holding',
          hold: { head_sha, base_sha, reason: 'script_failed' },
          conflict_recoveries: [
            { origin_attempt_id: 'res', hold: { head_sha: 'a'.repeat(40) } }
          ]
        }
      }
    });
  });

  test('preserves a live manual seat and its old receipt pin with automation off', async () => {
    const { store, open } = interrupted(true);
    const driver = actionDriver(store, {
      prActions: { observeConflict: async () => successor }
    });

    await driver.recoverConflict('UI-root');

    expect(open().snapshot(DRIVER_WS)).toMatchObject({
      auto_merge: false,
      lineages: [],
      completion_intents: {
        'UI-root': {
          phase: 'merging',
          subject: { head_sha: successor.head_sha },
          active_op: {
            status: 'prepared',
            failure_key: { subject_sha: successor.head_sha }
          }
        }
      },
      merge_queue: [
        {
          resolution: null,
          resolution_rounds: 1,
          rebase_rounds: 1,
          authority: {
            id: 'click',
            source: 'manual',
            requested_head_sha: 'a'.repeat(40)
          }
        }
      ]
    });
  });

  test('keeps the interrupted input available after a failed queue write', async () => {
    const { store, open } = interrupted();
    const before = store.snapshot(DRIVER_WS);
    vi.spyOn(store, 'resumeResolvedConflict').mockImplementationOnce(() => {
      throw new Error('write failed');
    });
    const driver = actionDriver(store, {
      prActions: { observeConflict: async () => successor }
    });

    const result = await driver.recoverConflict('UI-root');

    expect(result).toBe('wait');
    expect(open().snapshot(DRIVER_WS)).toEqual(before);
  });

  test.each([
    [{ head_sha: 'a'.repeat(40), ancestry: 'equal' }, 'retry'],
    [
      { head_sha: 'a'.repeat(40), ancestry: 'equal', mergeable: 'CONFLICTING' },
      'retry'
    ],
    [{ mergeable: 'CONFLICTING' }, 'retry'],
    [{ mergeable: 'UNKNOWN', merge_state_status: 'DIRTY' }, 'retry'],
    [{ ancestry: 'non_ancestor' }, 'resolution_history_replaced'],
    [
      { ancestry: 'non_ancestor', mergeable: 'CONFLICTING' },
      'resolution_history_replaced'
    ],
    [{ head_ref: 'other' }, 'resolution_subject_mismatch'],
    [{ base_ref: 'other' }, 'resolution_subject_mismatch'],
    [{ mergeable: 'CONFLICTING', ancestry: 'probe_error' }, 'wait'],
    [{ mergeable: 'UNKNOWN' }, 'wait'],
    [{ base_sha: null }, 'wait'],
    [
      {
        mergeable: 'CONFLICTING',
        merge_decision: { pending: true, reason: null }
      },
      'wait'
    ]
  ])(
    'classifies a queued conflict observation %j as %s without spending the retry',
    async (patch, expected) => {
      const { store } = interrupted(true);
      const before = store.snapshot(DRIVER_WS);
      const driver = actionDriver(store, {
        prActions: { observeConflict: async () => ({ ...successor, ...patch }) }
      });

      const result = await driver.recoverConflict('UI-root');

      expect(result).toBe(expected);
      expect(store.snapshot(DRIVER_WS)).toEqual(before);
    }
  );

  test.each([
    { head_sha: 'a'.repeat(40) },
    { head_ref: 'other' },
    { base_ref: 'other' },
    { url: 'https://github.com/o/r/pull/2' },
    { ancestry: 'non_ancestor' },
    { mergeable: 'CONFLICTING' },
    { state: 'MERGED' },
    { base_sha: null }
  ])('keeps the terminal and retry intact for %j', async (patch) => {
    const { store } = interrupted();
    const before = store.snapshot(DRIVER_WS);
    const driver = actionDriver(store, {
      prActions: { observeConflict: async () => ({ ...successor, ...patch }) }
    });

    const result = await driver.recoverConflict('UI-root');

    expect(result).toBe('wait');
    expect(store.snapshot(DRIVER_WS)).toEqual(before);
  });

  test('traces the resolver history past implementation pauses another attempt took over', () => {
    const { store } = interrupted(true, false, { history: true });
    const queue = store.snapshot(DRIVER_WS);

    const trace = resolverHistory(queue, queue.attempts.res);

    expect(trace).toMatchObject({ first: { attempt_id: 'vr' }, history: 1 });
  });

  test('retries a conflict whose earlier implementation pauses were taken over', async () => {
    const { store } = interrupted(true, false, { history: true });
    const driver = actionDriver(store, {
      prActions: {
        observeConflict: async () => ({
          ...successor,
          mergeable: 'CONFLICTING'
        })
      }
    });

    const result = await driver.recoverConflict('UI-root');

    expect(result).toBe('retry');
  });

  test('drops the resolver history while an earlier implementation pause was never taken over', () => {
    const { store } = interrupted(true, false, {
      history: true,
      orphan_pause: true
    });
    const queue = store.snapshot(DRIVER_WS);

    const trace = resolverHistory(queue, queue.attempts.res);

    expect(trace).toBeNull();
  });

  test('keeps waiting while an earlier implementation pause was never taken over', async () => {
    const { store } = interrupted(true, false, {
      history: true,
      orphan_pause: true
    });
    const driver = actionDriver(store, {
      prActions: {
        observeConflict: async () => ({
          ...successor,
          mergeable: 'CONFLICTING'
        })
      }
    });

    const result = await driver.recoverConflict('UI-root');

    expect(result).toBe('wait');
  });

  test('honors a loss of authority while the PR is being read', async () => {
    const { store } = interrupted();
    const driver = actionDriver(store, {
      prActions: {
        observeConflict: async () => {
          store.toggleAutoMerge(DRIVER_WS, {
            expected_revision: store.snapshot(DRIVER_WS).revision,
            on: false
          });
          return successor;
        }
      }
    });

    await driver.recoverConflict('UI-root');

    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      auto_merge: false,
      merge_queue: [],
      lineages: [{ attempts: 1 }]
    });
  });
});

describe('verify-failure hold conversation (UI-gske §3.5)', () => {
  /** A failure-conversation fake that records each automatic launch. */
  function makeConversation() {
    return { launchForBead: vi.fn(async () => ({ session: 'launched' })) };
  }

  /** Let the fire-and-forget launch run to its end. */
  async function settleLaunches() {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /**
   * @param {string} head
   */
  function heldAt(head) {
    return holdGate({
      subject: { ...intent().subject, head_sha: head.repeat(40) }
    });
  }

  test('opens the conversation once after the hold push of a new head', async () => {
    const conversation = makeConversation();
    const { store, driver, hold } = holdHarness({
      failureConversation: conversation,
      repo: '/Users/me/GitHub/beads-ui'
    });

    await driveOnce(store, driver);
    await settleLaunches();

    expect(hold).toHaveBeenCalledTimes(1);
    expect(conversation.launchForBead).toHaveBeenCalledExactlyOnceWith({
      workspace: DRIVER_WS,
      repo: '/Users/me/GitHub/beads-ui',
      bead_id: 'UI-root'
    });
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].hold_launches
    ).toEqual([
      { pr_url: 'https://github.com/o/r/pull/1', head_sha: 'a'.repeat(40) }
    ]);
  });

  /** @param {ReturnType<typeof createQueueStore>} store */
  function storeWithReverifyUse(store) {
    const row = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const basis = {
      pr_url: row.subject.pr_url ?? '',
      head_sha: row.subject.head_sha ?? '',
      operation_id: 'verify-one',
      script_path: 'repo-ops/script/verify',
      script_blob_sha: 'c'.repeat(40),
      comparisons: ['compare-one']
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-reverify-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    const queue = structuredClone(store.snapshot(DRIVER_WS));
    queue.completion_intents['UI-root'].reverify_uses = [
      {
        pr_url: basis.pr_url,
        head_sha: basis.head_sha,
        used_at: 90,
        line: '자동 진행'
      }
    ];
    fs.writeFileSync(file, JSON.stringify(queue));
    const restarted = createQueueStore({ filePathFor: () => file });
    return { restarted, basis };
  }

  test.each(['held', 'cancelled'])(
    'announces the auto reverify %s outcome once',
    async (outcome) => {
      const conversation = makeConversation();
      const { store, driver, hold, comment, append } = holdHarness({
        failureConversation: conversation
      });
      await driveOnce(store, driver);
      await settleLaunches();
      const { restarted, basis } = storeWithReverifyUse(store);
      expect(
        restarted.enqueueAutoReverify(DRIVER_WS, 'UI-root', basis, 'main').ok
      ).toBe(true);
      const next = actionDriver(restarted, {
        prActions: { completionGate: async () => holdGate() },
        bd: { comment },
        notify: { hold },
        timeline: { append },
        failureConversation: conversation,
        now: () => 200
      });

      if (outcome === 'held') {
        await driveOnce(restarted, next);
      } else {
        await next.onMergeResult('UI-root', 'UI-root', {
          ok: false,
          action: 'refused',
          reason: '자동 재검증 취소 · verify_declaration_changed'
        });
      }
      await next.commentsIdle();
      await settleLaunches();
      expect(
        restarted.enqueueMergeManual(DRIVER_WS, {
          expected_revision: restarted.snapshot(DRIVER_WS).revision,
          entries: [
            {
              bead_id: 'UI-root',
              head_sha: basis.head_sha,
              target_base: 'main'
            }
          ]
        }).ok
      ).toBe(true);
      const third = await driveOnce(restarted, next);
      expect(third.action?.kind).toBe('hold');
      await settleLaunches();

      expect(hold).toHaveBeenCalledTimes(2);
      expect(comment).toHaveBeenCalledTimes(2);
      expect(conversation.launchForBead).toHaveBeenCalledTimes(2);
      expect(
        restarted.snapshot(DRIVER_WS).completion_intents['UI-root']
          .reverify_results
      ).toMatchObject([{ outcome }]);
      expect(append).toHaveBeenCalledWith(
        expect.objectContaining({
          summary:
            outcome === 'held'
              ? expect.stringContaining('머지 보류')
              : '자동 재검증 취소 · verify_declaration_changed'
        })
      );
    }
  );

  test('announces an auto reverify once when a person ran the same check again', async () => {
    const { store, driver, hold } = holdHarness();
    failedCheck(store, 'verify-one');
    await driveOnce(store, driver);
    const { restarted, basis } = storeWithReverifyUse(store);
    restarted.enqueueAutoReverify(DRIVER_WS, 'UI-root', basis, 'main');
    failedCheck(restarted, 'verify-again', {
      retry_of: 'verify-one',
      force_request: 'person-1'
    });
    const next = actionDriver(restarted, {
      prActions: { completionGate: async () => gateOf('verify-again') },
      bd: { comment: commentSpy() },
      notify: { hold }
    });

    await driveOnce(restarted, next);
    await offQueuePass(restarted, next);
    await settleLaunches();

    expect(
      restarted.snapshot(DRIVER_WS).completion_intents['UI-root']
        .reverify_results
    ).toMatchObject([{ outcome: 'held' }]);
    expect(hold).toHaveBeenCalledTimes(2);
  });

  test('announces no failure when the check of an auto reverify never got a seat', async () => {
    const conversation = makeConversation();
    const { store, driver, hold, comment, append } = holdHarness({
      failureConversation: conversation
    });
    await driveOnce(store, driver);
    await settleLaunches();
    const { restarted, basis } = storeWithReverifyUse(store);
    restarted.enqueueAutoReverify(DRIVER_WS, 'UI-root', basis, 'main');
    const blocked = holdVerify(restarted);
    const next = actionDriver(restarted, {
      prActions: { completionGate: async () => deferredGate() },
      bd: { comment },
      notify: { hold },
      timeline: { append },
      failureConversation: conversation
    });

    await next.onMergeResult('UI-root', 'UI-root', blocked);
    await next.commentsIdle();
    await settleLaunches();

    expect(restarted.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [],
      completion_intents: {
        'UI-root': {
          phase: 'holding',
          hold: { reason: 'seat_wait_expired', operation_id: 'held-verify' }
        }
      }
    });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(comment).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      held: 'a draft',
      /** @param {ReturnType<typeof createQueueStore>} store */
      leave: async (store) => {
        const drafted = actionDriver(store, {
          prActions: {
            completionGate: async () =>
              redGate({
                verdict: { enabled: false, tier: 'pr_hold', reason: 'pr_draft' }
              })
          }
        });
        await driveOnce(store, drafted);
      },
      release: () => {}
    },
    {
      held: 'the merge decision of the user',
      /** @param {ReturnType<typeof createQueueStore>} store */
      leave: async (store) => {
        store.shelveForMergeDecision(DRIVER_WS, {
          bead_id: 'UI-root',
          pr_url: String(intent().subject.pr_url)
        });
      },
      /** @param {ReturnType<typeof createQueueStore>} store */
      release: (store) =>
        store.setMergeShelved(DRIVER_WS, {
          expected_revision: store.snapshot(DRIVER_WS).revision,
          bead_id: 'UI-root',
          on: false,
          released_pr_url: String(intent().subject.pr_url)
        })
    }
  ])(
    'brings back the commit it was verifying again after $held and verifies it no third time (UI-yvny §1)',
    async ({ leave, release }) => {
      const { store, driver } = holdHarness();
      await driveOnce(store, driver);
      const { restarted, basis } = storeWithReverifyUse(store);
      restarted.enqueueAutoReverify(DRIVER_WS, 'UI-root', basis, 'main');
      const [queued] = restarted.snapshot(DRIVER_WS).merge_queue;
      await leave(restarted);
      const left = restarted.snapshot(DRIVER_WS);
      release(restarted);

      restarted.enqueueMergeAuto(DRIVER_WS, {
        entries: [
          {
            bead_id: 'UI-root',
            head_sha: basis.head_sha,
            completion: {
              source_attempt_id: 'att-root',
              target_base: 'main',
              subject: intent().subject
            }
          }
        ]
      });

      const back = restarted.snapshot(DRIVER_WS).merge_queue;
      await driveOnce(
        restarted,
        actionDriver(restarted, {
          prActions: { completionGate: async () => holdGate() },
          bd: { comment: commentSpy() }
        })
      );
      const third = restarted.enqueueAutoReverify(
        DRIVER_WS,
        'UI-root',
        basis,
        'main'
      );

      expect(left).toMatchObject({
        merge_queue: [],
        completion_intents: {
          'UI-root': {
            phase: 'gating',
            reverify_uses: [{ head_sha: basis.head_sha, used_at: 90 }]
          }
        }
      });
      expect(back).toMatchObject([
        { bead_id: 'UI-root', authority: { id: queued.authority?.id } }
      ]);
      expect(third.ok).toBe(false);
    }
  );

  test('keeps a manual rehold quiet after the reverify allowance was used without enrolment', async () => {
    const conversation = makeConversation();
    const { store, driver, hold, comment, append } = holdHarness({
      failureConversation: conversation
    });
    await driveOnce(store, driver);
    await settleLaunches();
    const { restarted, basis } = storeWithReverifyUse(store);
    const next = actionDriver(restarted, {
      prActions: { completionGate: async () => holdGate() },
      bd: { comment },
      notify: { hold },
      timeline: { append },
      failureConversation: conversation
    });
    const queued = restarted.enqueueMergeManual(DRIVER_WS, {
      expected_revision: restarted.snapshot(DRIVER_WS).revision,
      entries: [
        { bead_id: 'UI-root', head_sha: basis.head_sha, target_base: 'main' }
      ]
    });
    expect(queued.queue.merge_queue[0]?.authority?.source).toBe('manual');

    const { action } = await driveOnce(restarted, next);
    await settleLaunches();

    expect(action?.kind).toBe('hold');
    expect(hold).toHaveBeenCalledTimes(1);
    expect(comment).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(
      restarted.snapshot(DRIVER_WS).completion_intents['UI-root']
        .reverify_results
    ).toEqual([]);
  });

  test('opens nothing when the same head is held again', async () => {
    const conversation = makeConversation();
    const { store, driver } = holdHarness({
      failureConversation: conversation
    });
    await driveOnce(store, driver);

    await driveOnce(store, driver);
    await settleLaunches();

    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
  });

  test('opens nothing for a held head after a store and driver restart', async () => {
    const { store, driver } = holdHarness({
      failureConversation: makeConversation()
    });
    await driveOnce(store, driver);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-hold-launch-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    fs.writeFileSync(file, JSON.stringify(store.snapshot(DRIVER_WS)));
    const restarted_store = createQueueStore({ filePathFor: () => file });
    const conversation = makeConversation();
    const restarted = actionDriver(restarted_store, {
      prActions: { completionGate: async () => holdGate() },
      bd: { comment: vi.fn(commentSpy()) },
      notify: {
        hold: vi.fn(async () => {}),
        needsHuman: vi.fn(async () => {})
      },
      failureConversation: conversation
    });

    const { action } = await driveOnce(restarted_store, restarted);
    await settleLaunches();

    expect(action?.kind).toBe('hold');
    expect(conversation.launchForBead).not.toHaveBeenCalled();
  });

  test('keeps the launched pairs through a store restart', async () => {
    const { store, driver } = holdHarness({
      failureConversation: makeConversation()
    });
    await driveOnce(store, driver);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-hold-launch-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    fs.writeFileSync(file, JSON.stringify(store.snapshot(DRIVER_WS)));

    const restarted_store = createQueueStore({ filePathFor: () => file });

    expect(
      restarted_store.snapshot(DRIVER_WS).completion_intents['UI-root']
        .hold_launches
    ).toEqual([
      { pr_url: 'https://github.com/o/r/pull/1', head_sha: 'a'.repeat(40) }
    ]);
  });

  test('opens nothing for a head that comes back after another head (A→B→A)', async () => {
    const conversation = makeConversation();
    const { store, driver, hold, completionGate } = holdHarness({
      failureConversation: conversation
    });
    await driveOnce(store, driver);
    for (const head of ['c', 'a']) {
      completionGate.mockResolvedValue(heldAt(head));
      await driveOnce(store, driver);
      await driveOnce(store, driver);
    }
    await settleLaunches();

    expect(hold).toHaveBeenCalledTimes(3);
    expect(conversation.launchForBead).toHaveBeenCalledTimes(2);
    expect(
      store
        .snapshot(DRIVER_WS)
        .completion_intents[
          'UI-root'
        ].hold_launches?.map((item) => item.head_sha)
    ).toEqual(['a'.repeat(40), 'c'.repeat(40)]);
  });

  test('opens nothing for a conflicting head', async () => {
    const conversation = makeConversation();
    const { store, driver } = holdHarness({
      failureConversation: conversation,
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            verdict: { enabled: false, tier: 'base', base_badge: '충돌' }
          })
        )
      }
    });

    const { fact } = await driveOnce(store, driver);
    await settleLaunches();

    expect(fact.state).toBe('conflict');
    expect(conversation.launchForBead).not.toHaveBeenCalled();
  });

  test('launches no session while the shared switch is off', async () => {
    const resolve = vi.fn();
    const { store, driver, hold } = holdHarness({
      failureConversation: createFailureConversationLauncher({
        resolveSession: /** @type {any} */ ({ resolve }),
        snapshot: () => ({}),
        getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
        autoLaunchEnabled: () => false,
        log: () => {}
      })
    });

    await driveOnce(store, driver);
    await settleLaunches();

    expect(hold).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('worker/completion-intent decisions', () => {
  test('creates the same SHA-bound key from equivalent bounded evidence', () => {
    const first = createCompletionFailureKey({
      stage: 'merge_gate',
      reason: 'verify_cmd_failed',
      subject_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      evidence: {
        output_tail: 'line 1\r\nline 2'
      }
    });
    const second = createCompletionFailureKey({
      stage: 'merge_gate',
      reason: 'verify_cmd_failed',
      subject_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      evidence: {
        output_tail: 'line 1\nline 2'
      }
    });

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      subject_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      result_digest: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
  });

  test('routes a green root through the existing merge owner', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent(),
      fact: { state: 'green' }
    });

    expect(action).toEqual({ kind: 'merge_subject' });
  });

  test('routes a conflict through the existing conflict owner', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent(),
      fact: { state: 'conflict' }
    });

    expect(action).toEqual({ kind: 'merge_subject' });
  });

  test('enters cleanup after a merged root is authoritatively re-pinned', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({ phase: 'gating' }),
      fact: { state: 'cleanup_repairable' }
    });

    expect(action).toEqual({ kind: 'enter_cleanup' });
  });

  test('stops a repairable cleanup failure for a human with its cause', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({ phase: 'cleaning' }),
      fact: {
        state: 'cleanup_repairable',
        evidence: {
          step: 'branch_cleanup',
          reason: 'worktree_remove_failed',
          detail: 'manager_reason=dirty_unique'
        }
      }
    });

    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'cleanup_failed:worktree_remove_failed',
      terminal: true
    });
  });

  test('reads the cleanup cause from failure_code, reason, then failure_key', () => {
    const cleaning = intent({ phase: 'cleaning' });
    const of = (/** @type {any} */ fact) =>
      decideCompletionAction({ auto_merge: true, intent: cleaning, fact })
        ?.reason;

    expect(
      of({
        state: 'cleanup_repairable',
        evidence: { failure_code: 'deploy_script_failure', reason: 'raw' },
        failure_key: { reason: 'keyed' }
      })
    ).toBe('cleanup_failed:deploy_script_failure');
    expect(
      of({
        state: 'cleanup_repairable',
        evidence: { reason: 'raw' },
        failure_key: { reason: 'keyed' }
      })
    ).toBe('cleanup_failed:raw');
    expect(
      of({
        state: 'cleanup_repairable',
        evidence: {},
        failure_key: { reason: 'keyed' }
      })
    ).toBe('cleanup_failed:keyed');
    expect(of({ state: 'cleanup_repairable' })).toBe(
      'cleanup_failed:unrecorded'
    );
  });

  test('holds a failed pre-merge verification without terminalizing', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent(),
      fact: { state: 'verify_hold' }
    });

    expect(action).toEqual({
      kind: 'hold',
      fact: { state: 'verify_hold' }
    });
  });

  test('re-gates stale pinned evidence instead of consuming it', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent(),
      fact: { state: 'stale' }
    });

    expect(action).toEqual({ kind: 'gate' });
  });

  test('pauses new work while allowing an active operation to settle', () => {
    const pause = decideCompletionAction({
      auto_merge: false,
      intent: intent(),
      fact: { state: 'green' }
    });
    const settle = decideCompletionAction({
      auto_merge: false,
      intent: intent({
        active_op: {
          op_id: 'op-1',
          kind: 'merge_subject',
          status: 'dispatched'
        }
      }),
      fact: { state: 'green' }
    });

    expect(pause).toEqual({ kind: 'pause' });
    expect(settle).toBe(null);
  });

  test('leaves an already paused intent idle while auto-merge is off', () => {
    const action = decideCompletionAction({
      auto_merge: false,
      intent: intent({ phase: 'paused' }),
      fact: { state: 'waiting' }
    });

    expect(action).toBe(null);
  });

  test('reconciles an active operation after auto-merge restarts', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        active_op: {
          op_id: 'op-1',
          kind: 'retry_cleanup',
          status: 'prepared'
        }
      }),
      fact: { state: 'waiting' }
    });

    expect(action).toEqual({ kind: 'reconcile_op' });
  });

  test('resumes paused state through the store-owned phase selector', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({ phase: 'paused' }),
      fact: { state: 'waiting' }
    });

    expect(action).toEqual({ kind: 'resume_intent' });
  });
});

describe('verify command environment retries', () => {
  test.each(['verify_cmd_spawn_error', 'verify_cmd_timeout'])(
    're-evaluates %s once after five minutes and holds that head',
    async (reason) => {
      const store = seededCompletionStore();
      let clock = 1000;
      const completionGate = vi.fn(async () =>
        redGate({
          verdict: { enabled: false, tier: 'verify', reason },
          evidence: { verify: { reason, output_tail: 'environment error' } }
        })
      );
      const hold = vi.fn(async () => {});
      const driver = actionDriver(store, {
        prActions: { completionGate },
        notify: { needsHuman: vi.fn(), hold },
        now: () => clock
      });
      const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
      const fact = await driver.observe('UI-root', current);

      await driver.onAction(
        'UI-root',
        { kind: 'needs_human', reason, fact },
        current
      );

      const scheduled = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
      expect(scheduled).toMatchObject({
        phase: 'retrying',
        auto_resolution: { class: 'retry', attempts: 0, next_at: 301000 }
      });
      expect(
        decideCompletionAction({
          auto_merge: true,
          intent: scheduled,
          fact,
          now: 300999
        })
      ).toBeNull();
      await driver.observe('UI-root', scheduled);
      expect(completionGate).toHaveBeenCalledTimes(1);

      clock = 301000;
      await driver.onAction('UI-root', { kind: 'retry_failed_op' }, scheduled);

      const held = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
      expect(completionGate).toHaveBeenCalledTimes(2);
      expect(held).toMatchObject({
        phase: 'holding',
        terminal_reason: null,
        auto_resolution: null,
        hold: { reason }
      });
      expect(hold).toHaveBeenCalledTimes(1);
      const again = await driver.observe('UI-root', held);
      expect(again.failure_key).toMatchObject({ stage: 'verify', reason });
      await driver.onAction('UI-root', { kind: 'hold', fact: again }, held);
      expect(hold).toHaveBeenCalledTimes(1);
      expect(store.snapshot(DRIVER_WS)).not.toHaveProperty('hold');
    }
  );
});

describe('worker/completion-intent action driver', () => {
  test('binds a verify failure key to the gate subject base authority', async () => {
    const store = seededCompletionStore();
    const base_sha = '1'.repeat(40);
    const subject = { ...intent().subject, base_sha };
    store.setCompletionSubject(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'gating',
      subject
    });
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () => redGate({ base_sha, subject }))
      }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);

    expect(fact).toMatchObject({
      state: 'verify_hold',
      failure_key: { base_sha },
      gated: { base_sha, subject: { base_sha } }
    });
  });

  test('holds a failed verify command immediately and comments once', async () => {
    const store = seededCompletionStore();
    const comment = vi.fn(commentSpy(() => undefined));
    const driver = actionDriver(store, { bd: { comment } });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('verify red action missing');
    }
    await driver.onAction('UI-root', action, current);
    await driver.commentsIdle();

    // `verify_cmd_failed` is still a `retry` reason for the paths that own it,
    // so a needs_human that went through the tables would have parked here.
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'holding',
      auto_resolution: null,
      terminal_reason: null,
      hold: {
        reason: 'verify_cmd_failed',
        log_path: '/state/verify.log',
        operation_id: 'verify',
        comment_at: expect.any(Number)
      }
    });
    expect(comment).toHaveBeenCalledTimes(1);
    expect(comment.mock.calls[0][1]).toContain('- 원인: verify_cmd_failed');
    // UI-5ym8 §3.4: a post-merge pipeline failure raises the SYSTEMIC hold.
    expect(store.snapshot(DRIVER_WS)).not.toHaveProperty('hold');
  });

  test('records the verification hold on the root Bead timeline', async () => {
    const store = seededCompletionStore();
    /** @type {any[]} */
    const events = [];
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) },
      timeline: { append: (/** @type {any} */ input) => events.push(input) }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('verify red action missing');
    }
    await driver.onAction('UI-root', action, current);

    expect(events).toContainEqual({
      bead_id: 'UI-root',
      kind: 'merge_step',
      seq: `hold:${current.subject.head_sha}`,
      summary: '머지 보류 — 검증 실패 · verify_cmd_failed'
    });
  });

  test('reads one event back when the same wall is settled twice', async () => {
    const store = seededCompletionStore();
    const state_root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-ci-tl-'));
    tmp_dirs.push(state_root);
    process.env.XDG_STATE_HOME = state_root;
    const timeline = createBeadTimeline({ workspace_root: DRIVER_WS });
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) },
      timeline
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('verify red action missing');
    }

    await driver.onAction('UI-root', action, current);
    await driver.onAction('UI-root', action, current);

    expect(
      timeline
        .readTimeline('UI-root')
        .filter((event) => event.kind === 'merge_step')
    ).toHaveLength(1);
  });

  test('holds verification when no timeline is injected', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('verify red action missing');
    }
    await driver.onAction('UI-root', action, current);

    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'holding'
    );
  });

  test('holds verification when the timeline append fails', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) },
      timeline: {
        append: () => ({ ok: false, reason: 'write_failed', detail: 'nope' })
      }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('verify red action missing');
    }
    await driver.onAction('UI-root', action, current);

    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'holding'
    );
  });

  test('leaves the queue hold alone on a bead-local needs_human family', () => {
    const store = seededCompletionStore();

    store.terminalizeCompletionIntent(DRIVER_WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'internal_record_failed:merge_subject_pin_failed',
        stage: 'coordinator',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 1
      }
    });

    expect(store.snapshot(DRIVER_WS)).not.toHaveProperty('hold');
  });

  test('comments one failure once across a [머지] re-click', async () => {
    const store = seededCompletionStore();
    const comment = vi.fn(commentSpy(() => undefined));
    const driver = actionDriver(store, { bd: { comment } });
    const first = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.observe('UI-root', first);
    const action = {
      kind: /** @type {const} */ ('needs_human'),
      reason: 'verify_red',
      terminal: true
    };
    await driver.onAction('UI-root', action, first);
    // The re-click moves the terminal to `resumed_terminal`, which is where the
    // second pass has to look for the claim it already made.
    store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: store.snapshot(DRIVER_WS).revision,
      entries: [
        {
          bead_id: 'UI-root',
          head_sha: 'a'.repeat(40),
          target_base: 'main'
        }
      ]
    });
    const resumed = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    await driver.observe('UI-root', resumed);
    await driver.onAction('UI-root', action, resumed);
    await driver.commentsIdle();

    const settled = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    expect(comment).toHaveBeenCalledTimes(1);
    expect(settled.phase).toBe('needs_human');
    expect(settled.terminal_reason?.comment_at).toBe(
      settled.resumed_terminal?.comment_at
    );
  });

  test('comments a second, different operation-less failure', async () => {
    const store = seededCompletionStore();
    const comment = vi.fn(commentSpy(() => undefined));
    const driver = actionDriver(store, { bd: { comment } });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    /**
     * @param {string} reason
     */
    const stop = async (reason) => {
      store.enqueueMergeManual(DRIVER_WS, {
        expected_revision: store.snapshot(DRIVER_WS).revision,
        entries: [
          { bead_id: 'UI-root', head_sha: 'a'.repeat(40), target_base: 'main' }
        ]
      });
      await driver.onAction(
        'UI-root',
        { kind: 'needs_human', reason, terminal: true },
        current
      );
    };

    await stop('root_cleanup_pin_failed');
    await stop('reconciliation_ambiguous');
    await driver.commentsIdle();

    expect(comment).toHaveBeenCalledTimes(2);
  });

  test('keeps the terminal when the failure comment cannot be posted', async () => {
    const store = seededCompletionStore();
    const comment = vi.fn(
      commentSpy(() => {
        throw new Error('bd unavailable');
      })
    );
    const log = vi.fn();
    const driver = actionDriver(store, { bd: { comment }, log });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.observe('UI-root', current);
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'verify_red', terminal: true },
      current
    );
    await driver.commentsIdle();

    expect(comment).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalled();
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'verify_red', comment_at: expect.any(Number) }
    });
  });

  test('skips the failure comment when no bd adapter is injected', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, { bd: {} });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.observe('UI-root', current);
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'verify_red', terminal: true },
      current
    );
    await driver.commentsIdle();

    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'needs_human'
    );
  });

  test('keeps a re-driven verify red terminal instead of retrying it', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'verify_red', terminal: true },
      current
    );
    const settled = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const again = decideCompletionAction({
      auto_merge: true,
      intent: settled,
      fact
    });

    expect(again).toBe(null);
    expect(settled).toMatchObject({
      phase: 'needs_human',
      auto_resolution: null
    });
  });

  test('prerecords a merge operation before kicking the existing driver', async () => {
    const store = seededCompletionStore();
    const kickMerge = vi.fn();
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            verdict: { enabled: true, tier: 'ready', reason: null },
            evidence: {}
          })
        )
      },
      kickMerge
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.observe('UI-root', current);
    await driver.onAction('UI-root', { kind: 'merge_subject' }, current);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'merging',
      active_op: {
        kind: 'merge_subject',
        status: 'prepared',
        attempt_id: null
      }
    });
    expect(kickMerge).toHaveBeenCalledTimes(1);
  });

  test('stops a merged-root cleanup failure with its log, op id and one comment', async () => {
    const store = seededCompletionStore();
    store.recordCleanupFailure(DRIVER_WS, {
      bead_id: 'UI-root',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed',
      output_tail: 'merged regression',
      log_path: '/state/repo-operation-logs/op-77.log'
    });
    const merged_subject = {
      ...intent().subject,
      base_sha: 'c'.repeat(40),
      merged_sha: 'c'.repeat(40)
    };
    const comment = vi.fn(commentSpy(() => undefined));
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            base_sha: 'c'.repeat(40),
            subject: merged_subject,
            verdict: { enabled: false, tier: 'merged', reason: null },
            evidence: {}
          })
        )
      },
      bd: { comment }
    });
    await driver.onMergeResult('UI-root', 'UI-root', {
      ok: false,
      action: 'merged',
      reason: 'verify_cmd_failed',
      cleanup_step: 'post_merge_verify'
    });
    const cleaning = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const fact = await driver.observe('UI-root', cleaning);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: cleaning,
      fact
    });
    if (!action) {
      throw new Error('cleanup action missing');
    }
    await driver.onAction('UI-root', action, cleaning);
    await driver.commentsIdle();

    expect(fact).toMatchObject({
      state: 'cleanup_repairable',
      op_id: 'op-77',
      failure_key: {
        stage: 'post_merge_verify',
        reason: 'verify_cmd_failed',
        subject_sha: 'c'.repeat(40),
        base_sha: 'c'.repeat(40)
      }
    });
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      auto_resolution: null,
      terminal_reason: {
        reason: 'cleanup_failed:verify_cmd_failed',
        op_id: 'op-77',
        log_path: '/state/repo-operation-logs/op-77.log',
        comment_at: expect.any(Number)
      }
    });
    expect(comment).toHaveBeenCalledTimes(1);
    expect(comment.mock.calls[0][0]).toBe('UI-root');
    expect(comment.mock.calls[0][1]).toBe(
      [
        '## 🤖 완료 실패 기록',
        '- 단계: verify',
        '- 원인: cleanup_failed:verify_cmd_failed — 머지 후 검증 명령이 실패했습니다.',
        // The failing run's own line, extracted from the evidence tail once
        // (UI-8wpb §6 row 2).
        '- 요약: merged regression',
        `- 대상: ${'c'.repeat(40)} (base main)`,
        '- 로그: /state/repo-operation-logs/op-77.log',
        '- 재시도: 없음',
        '- 다음: [머지] 재클릭 · 설정 카드 배포 실행 · 코드 수정은 새 Bead'
      ].join('\n')
    );
  });

  test('moves an initially observed merged root from gating into cleaning', async () => {
    const store = seededCompletionStore();
    const merged_subject = {
      ...intent().subject,
      base_sha: 'c'.repeat(40),
      merged_sha: 'c'.repeat(40)
    };
    store.setCompletionSubject(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'gating',
      subject: merged_subject
    });
    store.recordCleanupFailure(DRIVER_WS, {
      bead_id: 'UI-root',
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed'
    });
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            base_sha: merged_subject.base_sha,
            subject: merged_subject,
            verdict: { enabled: false, tier: 'merged', reason: null },
            evidence: {}
          })
        )
      }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('cleanup entry action missing');
    }
    await driver.onAction('UI-root', action, current);

    expect(action).toEqual({ kind: 'enter_cleanup' });
    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'cleaning'
    );
  });

  test('classifies a verified Adapter regression as repairable cleanup evidence', async () => {
    const store = seededCompletionStore();
    store.setCompletionSubject(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      subject: { ...intent().subject, merged_sha: 'c'.repeat(40) }
    });
    store.recordCleanupFailure(DRIVER_WS, {
      bead_id: 'UI-root',
      step: 'deploy',
      reason: 'deploy_failed',
      failure_code: 'adapter_regression',
      retryable: false
    });
    const driver = actionDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);

    expect(fact).toMatchObject({
      state: 'cleanup_repairable',
      failure_key: { stage: 'deploy', reason: 'deploy_failed' }
    });
  });

  test.each([
    ['deploy_config_invalid', undefined],
    ['deploy_missing_for_self', undefined],
    ['deploy_not_detached_for_self', undefined],
    ['deploy_verify_missing', undefined],
    ['deploy_failed', undefined],
    ['managed_pointer_escape', 'pointer_escape'],
    ['managed_restart_effect_ambiguous', 'restart_effect_ambiguous']
  ])(
    'keeps %s on the unified cleanup resolution path',
    async (reason, failure_code) => {
      const store = seededCompletionStore();
      store.setCompletionSubject(DRIVER_WS, {
        root_bead_id: 'UI-root',
        phase: 'cleaning',
        subject: { ...intent().subject, merged_sha: 'c'.repeat(40) }
      });
      store.recordCleanupFailure(DRIVER_WS, {
        bead_id: 'UI-root',
        step: 'deploy',
        reason,
        ...(failure_code ? { failure_code, retryable: false } : {})
      });
      const driver = actionDriver(store);
      const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

      const fact = await driver.observe('UI-root', current);

      expect(fact).toMatchObject({
        state: 'cleanup_repairable',
        failure_key: { stage: 'deploy', reason }
      });
    }
  );

  test('does not notify when a gate subject mutation is refused', async () => {
    const store = seededCompletionStore();
    store.pauseCompletionIntent(DRIVER_WS, { root_bead_id: 'UI-root' });
    const notifyChanged = vi.fn();
    const driver = actionDriver(store, { notifyChanged });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.observe('UI-root', current);
    await driver.onAction('UI-root', { kind: 'gate' }, current);

    expect(notifyChanged).not.toHaveBeenCalled();
    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'paused'
    );
  });

  test('does not notify when a pause mutation is refused', async () => {
    const store = seededCompletionStore();
    store.pauseCompletionIntent(DRIVER_WS, { root_bead_id: 'UI-root' });
    const notifyChanged = vi.fn();
    const driver = actionDriver(store, { notifyChanged });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction('UI-root', { kind: 'pause' }, current);

    expect(notifyChanged).not.toHaveBeenCalled();
  });

  test('stops a cleanup failure the ladder cannot resolve', async () => {
    const store = seededCompletionStore();
    store.setCompletionSubject(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      subject: { ...intent().subject, merged_sha: 'c'.repeat(40) }
    });
    store.recordCleanupFailure(DRIVER_WS, {
      bead_id: 'UI-root',
      step: 'branch_cleanup',
      reason: 'bd_read_failed',
      detail: 'bd unavailable'
    });
    const driver = actionDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    expect(fact).toMatchObject({
      state: 'cleanup_repairable',
      failure_key: { stage: 'branch_cleanup', reason: 'bd_read_failed' }
    });
    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'cleanup_failed:bd_read_failed',
      terminal: true
    });
  });

  test.each([false, true])(
    'leaves owned cleanup untouched until release while another root advances (prepared=%s)',
    async (prepared) => {
      const store = seededCompletionStore();
      let busy = true;
      let notifications = 0;
      const isInFlight = (/** @type {string} */ id) => busy && id === 'UI-root';
      const resumeCompletionCleanup = vi.fn(
        async (/** @type {string} */ id) => {
          if (isInFlight(id)) {
            return { ok: false, reason: 'action_in_flight' };
          }
          store.moveToDone(DRIVER_WS, { bead_id: id });
          return { ok: true };
        }
      );
      const driver = actionDriver(store, {
        prActions: { isInFlight, resumeCompletionCleanup },
        notifyChanged: () => {
          // Bound the feedback loop even when each replay wakes the next.
          if (++notifications <= 8) {
            emitQueueChanged(DRIVER_WS);
          }
        }
      });
      const coordinator = createCompletionIntentCoordinator({
        workspace: DRIVER_WS,
        store,
        retryWakeMs: 0,
        subscribeQueueChanged: onQueueChanged,
        observe: driver.observe,
        onAction: driver.onAction
      });
      const subject = { ...intent().subject, merged_sha: 'c'.repeat(40) };
      store.setCompletionSubject(DRIVER_WS, {
        root_bead_id: 'UI-root',
        phase: 'cleaning',
        subject
      });
      if (prepared) {
        store.prepareCompletionOp(DRIVER_WS, {
          root_bead_id: 'UI-root',
          phase: 'cleaning',
          op: { ...mergeOperation('owned-cleanup'), kind: 'retry_cleanup' }
        });
      }
      const before = store.snapshot(DRIVER_WS);
      try {
        coordinator.start();
        await coordinator.idle();

        expect(store.snapshot(DRIVER_WS).revision).toBe(before.revision);
        expect(notifications).toBe(0);
        expect(resumeCompletionCleanup).not.toHaveBeenCalled();

        const bead_id = 'UI-later';
        const attempt_id = 'att-later';
        store.appendAttempt(DRIVER_WS, {
          expected_revision: store.snapshot(DRIVER_WS).revision,
          attempt: {
            attempt_id,
            bead_id,
            repo: DRIVER_WS,
            target_base: 'main',
            base_oid: 'b'.repeat(40),
            runner: 'claude'
          }
        });
        store.moveToPrWait(DRIVER_WS, {
          bead_id,
          attempt_id,
          patch: { status: 'done', finished_at: 1 }
        });
        store.enqueueCompletionIntent(DRIVER_WS, {
          root_bead_id: bead_id,
          source_attempt_id: attempt_id,
          target_base: 'main',
          subject: { ...intent().subject, bead_id }
        });
        store.setCompletionSubject(DRIVER_WS, {
          root_bead_id: 'UI-later',
          phase: 'cleaning',
          subject: { ...subject, bead_id: 'UI-later' }
        });
        emitQueueChanged(DRIVER_WS);
        await coordinator.idle();

        expect(resumeCompletionCleanup.mock.calls).toEqual([['UI-later']]);
        expect(store.snapshot(DRIVER_WS).completion_intents['UI-root']).toEqual(
          before.completion_intents['UI-root']
        );

        busy = false;
        emitQueueChanged(DRIVER_WS);
        await coordinator.idle();

        expect(resumeCompletionCleanup.mock.calls).toEqual([
          ['UI-later'],
          ['UI-root']
        ]);
        expect(
          store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase
        ).toBe('completed');
      } finally {
        coordinator.stop();
      }
    }
  );

  test('replays a prepared cleanup operation after restart', async () => {
    const store = seededCompletionStore();
    const failure_key = createCompletionFailureKey({
      stage: 'post_merge_cleanup',
      reason: 'cleanup_incomplete',
      subject_sha: 'c'.repeat(40),
      base_sha: 'b'.repeat(40),
      evidence: {}
    });
    store.setCompletionSubject(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      subject: { ...intent().subject, merged_sha: 'c'.repeat(40) }
    });
    store.prepareCompletionOp(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      op: {
        op_id: 'cleanup-restart',
        kind: 'retry_cleanup',
        failure_key,
        attempt_id: null,
        status: 'prepared'
      }
    });
    const resumeCompletionCleanup = vi.fn(async () => {
      store.moveToDone(DRIVER_WS, { bead_id: 'UI-root' });
      return { ok: true, step: null, reason: null };
    });
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(),
        resumeCompletionCleanup
      }
    });

    await driver.onAction(
      'UI-root',
      { kind: 'reconcile_op' },
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    );

    expect(resumeCompletionCleanup).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'completed', active_op: null });
  });

  test('keeps a live resolution deadline nonterminal', async () => {
    const store = seededCompletionStore();
    store.prepareCompletionOp(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      op: mergeOperation()
    });
    const driver = actionDriver(store);

    await driver.onMergeResult('UI-root', 'UI-root', {
      ok: false,
      action: 'conflict_resolution',
      reason: 'resolution_timeout'
    });

    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [{ bead_id: 'UI-root' }],
      completion_intents: {
        'UI-root': {
          phase: 'merging',
          active_op: {
            kind: 'merge_subject',
            op_id: expect.stringMatching(/^completion-[0-9a-f]{24}$/)
          },
          terminal_reason: null
        }
      }
    });
  });

  test.each([
    'resolution_wait_invalid',
    'resolution_attempt_missing',
    'resolution_lineage_ambiguous',
    'resolution_subject_mismatch',
    'resolution_attempt_not_conflict',
    'resolution_attempt_status_invalid',
    'resolution_ready_lineage_active'
  ])(
    'preserves the concrete conflict-resolution failure %s',
    async (reason) => {
      const store = seededCompletionStore();
      store.prepareCompletionOp(DRIVER_WS, {
        root_bead_id: 'UI-root',
        phase: 'merging',
        op: mergeOperation()
      });
      const completionGate = vi.fn();
      const driver = actionDriver(store, { prActions: { completionGate } });

      await driver.onMergeResult('UI-root', 'UI-root', {
        ok: false,
        action: 'conflict_resolution',
        reason
      });

      expect(completionGate).not.toHaveBeenCalled();
      expect(store.snapshot(DRIVER_WS)).toMatchObject({
        merge_queue: [],
        completion_intents: {
          'UI-root': {
            phase: 'needs_human',
            terminal_reason: {
              reason: `conflict_unresolved:${reason}`,
              stage: 'conflict_resolution'
            }
          }
        }
      });
    }
  );

  test.each([
    [
      'CLEAN',
      { enabled: true, tier: 'ready', base_badge: '최신', reason: null }
    ],
    [
      'BEHIND',
      {
        enabled: false,
        tier: 'base',
        base_badge: 'base 뒤처짐',
        reason: 'branch_behind'
      }
    ]
  ])(
    'adopts one historical %s timeout exactly once',
    async (_label, verdict) => {
      const store = seededCompletionStore();
      terminalizeResolutionTimeout(store);
      const completionGate = vi.fn(async () => ({
        ok: true,
        target_base: 'main',
        base_sha: 'd'.repeat(40),
        subject: {
          ...intent().subject,
          head_sha: 'c'.repeat(40),
          base_sha: 'd'.repeat(40)
        },
        verdict,
        evidence: {}
      }));
      const driver = actionDriver(store, { prActions: { completionGate } });
      let queue = store.snapshot(DRIVER_WS);

      const adopted = await driver.adoptLegacyTimeout(
        'UI-root',
        queue.completion_intents['UI-root'],
        queue
      );
      queue = store.snapshot(DRIVER_WS);
      const repeated = await driver.adoptLegacyTimeout(
        'UI-root',
        queue.completion_intents['UI-root'],
        queue
      );

      expect(adopted).toBe(true);
      expect(repeated).toBe(false);
      expect(completionGate).toHaveBeenCalledTimes(1);
      expect(queue).toMatchObject({
        merge_queue: [
          {
            bead_id: 'UI-root',
            resolution_rounds: 0,
            rebase_rounds: 0,
            resolution: null
          }
        ],
        completion_intents: {
          'UI-root': {
            phase: 'merging',
            active_op: {
              kind: 'merge_subject',
              op_id: expect.stringMatching(/^completion-[0-9a-f]{24}$/)
            },
            terminal_reason: null,
            subject: { head_sha: 'c'.repeat(40), base_sha: 'd'.repeat(40) }
          }
        }
      });
    }
  );

  test('adopts one exact live DIRTY leaf at the conservative last round', async () => {
    const store = seededCompletionStore();
    terminalizeResolutionTimeout(store);
    store.appendAttempt(DRIVER_WS, {
      expected_revision: store.snapshot(DRIVER_WS).revision,
      attempt: {
        attempt_id: 'legacy-resolution',
        bead_id: 'UI-root',
        conflict_resolution: true,
        status: 'running',
        started_at: 100
      }
    });
    const completionGate = vi.fn(async () => ({
      ok: true,
      subject: intent().subject,
      verdict: {
        enabled: false,
        tier: 'base',
        base_badge: '충돌',
        reason: 'merge_conflict'
      },
      evidence: {}
    }));
    const driver = actionDriver(store, { prActions: { completionGate } });
    const queue = store.snapshot(DRIVER_WS);

    const adopted = await driver.adoptLegacyTimeout(
      'UI-root',
      queue.completion_intents['UI-root'],
      queue
    );

    expect(adopted).toBe(true);
    expect(store.snapshot(DRIVER_WS).merge_queue).toMatchObject([
      {
        bead_id: 'UI-root',
        resolution_rounds: 1,
        rebase_rounds: 0,
        resolution: {
          attempt_id: 'legacy-resolution',
          subject_bead_id: 'UI-root',
          state: 'waiting'
        }
      }
    ]);
  });

  test('preserves the legacy resolver deadline across a resumed leaf', async () => {
    const store = seededCompletionStore();
    terminalizeResolutionTimeout(store);
    store.appendAttempt(DRIVER_WS, {
      expected_revision: store.snapshot(DRIVER_WS).revision,
      attempt: {
        attempt_id: 'legacy-anchor',
        bead_id: 'UI-root',
        conflict_resolution: true,
        status: 'paused',
        started_at: 100
      }
    });
    store.appendAttempt(DRIVER_WS, {
      expected_revision: store.snapshot(DRIVER_WS).revision,
      attempt: {
        attempt_id: 'legacy-leaf',
        bead_id: 'UI-root',
        conflict_resolution: true,
        resumed_from: 'legacy-anchor',
        status: 'running',
        started_at: 10_000
      }
    });
    const completionGate = vi.fn(async () => ({
      ok: true,
      subject: intent().subject,
      verdict: {
        enabled: false,
        tier: 'base',
        base_badge: '충돌',
        reason: 'merge_conflict'
      },
      evidence: {}
    }));
    const driver = actionDriver(store, { prActions: { completionGate } });
    const queue = store.snapshot(DRIVER_WS);

    const adopted = await driver.adoptLegacyTimeout(
      'UI-root',
      queue.completion_intents['UI-root'],
      queue
    );

    expect(adopted).toBe(true);
    expect(store.snapshot(DRIVER_WS).merge_queue[0].resolution).toMatchObject({
      attempt_id: 'legacy-anchor',
      deadline_at: 100 + 30 * 60 * 1000,
      state: 'waiting'
    });
  });

  test('keeps an unprovable historical DIRTY budget terminal', async () => {
    const store = seededCompletionStore();
    terminalizeResolutionTimeout(store);
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () => ({
          ok: true,
          subject: intent().subject,
          verdict: {
            enabled: false,
            tier: 'base',
            base_badge: '충돌',
            reason: 'merge_conflict'
          },
          evidence: {}
        }))
      }
    });
    const queue = store.snapshot(DRIVER_WS);

    const handled = await driver.adoptLegacyTimeout(
      'UI-root',
      queue.completion_intents['UI-root'],
      queue
    );

    expect(handled).toBe(true);
    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [],
      completion_intents: {
        'UI-root': {
          phase: 'needs_human',
          terminal_reason: {
            reason: 'conflict_unresolved:resolution_lineage_ambiguous'
          }
        }
      }
    });
  });

  test('does not adopt unrelated or contradictory terminal ownership', async () => {
    const unrelated = seededCompletionStore();
    unrelated.terminalizeCompletionIntent(DRIVER_WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'resolution_round_cap',
        stage: 'conflict_resolution',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 1
      }
    });
    const contradictory = seededCompletionStore();
    contradictory.prepareCompletionOp(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      op: {
        ...mergeOperation('wrong-owner'),
        kind: 'retry_cleanup'
      }
    });
    contradictory.terminalizeCompletionIntent(DRIVER_WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'resolution_timeout',
        stage: 'conflict_resolution',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 1
      }
    });
    const completionGate = vi.fn();

    for (const store of [unrelated, contradictory]) {
      const driver = actionDriver(store, { prActions: { completionGate } });
      const queue = store.snapshot(DRIVER_WS);
      const adopted = await driver.adoptLegacyTimeout(
        'UI-root',
        queue.completion_intents['UI-root'],
        queue
      );

      expect(adopted).toBe(false);
      expect(queue.completion_intents['UI-root'].phase).toBe('needs_human');
    }
    expect(completionGate).not.toHaveBeenCalled();
  });

  test('does not adopt a malformed historical timeout', async () => {
    const store = seededCompletionStore();
    terminalizeResolutionTimeout(store);
    const queue = store.snapshot(DRIVER_WS, { copy: true });
    queue.completion_intents['UI-root'] = /** @type {any} */ ({
      phase: 'needs_human',
      subject: null,
      active_op: null,
      terminal_reason: {
        reason: 'resolution_timeout',
        stage: 'conflict_resolution'
      }
    });
    const completionGate = vi.fn();
    const driver = actionDriver(store, { prActions: { completionGate } });

    const adopted = await driver.adoptLegacyTimeout(
      'UI-root',
      queue.completion_intents['UI-root'],
      queue
    );

    expect(adopted).toBe(false);
    expect(completionGate).not.toHaveBeenCalled();
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'resolution_timeout' }
    });
  });
});

describe('worker/completion-intent lifecycle', () => {
  test('skips a parked cleanup head and retries it when its deadline arrives', async () => {
    let now = 999;
    const failure = {
      step: 'branch_cleanup',
      reason: 'remote_branch_delete_failed',
      retry_count: 0,
      next_retry_at: 1000
    };
    const queue = {
      auto_merge: true,
      merge_queue: [{ bead_id: 'UI-root' }, { bead_id: 'UI-later' }],
      completion_intents: {
        'UI-root': intent({ phase: 'cleaning' }),
        'UI-later': intent({
          subject: { ...intent().subject, bead_id: 'UI-later' }
        })
      },
      cleanup_failed: { 'UI-root': failure }
    };
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: DRIVER_WS,
      store: { snapshot: () => queue },
      now: () => now,
      onAction,
      observe: async (bead_id) =>
        bead_id === 'UI-root'
          ? { state: 'cleanup_repairable', evidence: failure }
          : { state: 'green' }
    });

    await coordinator.reconcile();
    now = 1000;
    await coordinator.reconcile();

    expect(onAction.mock.calls).toEqual([
      [
        'UI-later',
        { kind: 'merge_subject' },
        queue.completion_intents['UI-later']
      ],
      [
        'UI-root',
        { kind: 'retry_cleanup' },
        queue.completion_intents['UI-root']
      ]
    ]);
    expect(queue.merge_queue.map((entry) => entry.bead_id)).toEqual([
      'UI-root',
      'UI-later'
    ]);
  });

  test('does nothing for a legacy workspace with no intents', async () => {
    const observe = vi.fn();
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({ auto_merge: false, completion_intents: {} })
      },
      observe,
      onAction
    });

    coordinator.start();
    await coordinator.idle();
    coordinator.stop();

    expect(observe).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
  });

  test('leaves a direct merge to its queue driver while unrelated intents pause', async () => {
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: false,
          merge_queue: [
            {
              bead_id: 'UI-root',
              authority: {
                source: 'manual',
                direct: { bead_id: 'UI-root' }
              }
            }
          ],
          completion_intents: {
            'UI-root': intent({ phase: 'holding' }),
            'UI-other': intent()
          }
        })
      },
      observe: async () => ({ state: /** @type {const} */ ('green') }),
      onAction
    });

    coordinator.start();
    await coordinator.idle();
    coordinator.stop();

    expect(
      onAction.mock.calls.map(([root, action]) => [root, action.kind])
    ).toEqual([['UI-other', 'pause']]);
  });

  test('pauses an idle intent after auto-merge clears its queue position', async () => {
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: false,
          merge_queue: [],
          completion_intents: { 'UI-root': intent() }
        })
      },
      onAction
    });

    coordinator.start();
    await coordinator.idle();
    coordinator.stop();

    expect(onAction).toHaveBeenCalledWith(
      'UI-root',
      { kind: 'pause' },
      expect.objectContaining({ phase: 'gating' })
    );
  });

  test('runs one strict legacy adoption before the runnable head', async () => {
    const historical = intent({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'resolution_timeout',
        stage: 'conflict_resolution'
      }
    });
    const adoptLegacy = vi.fn(async () => true);
    const observe = vi.fn();
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue: [{ bead_id: 'UI-later', resolution: null }],
          completion_intents: {
            'UI-root': historical,
            'UI-later': intent({
              subject: { ...intent().subject, bead_id: 'UI-later' }
            })
          }
        })
      },
      adoptLegacy,
      observe,
      onAction
    });

    await coordinator.reconcile();

    expect(adoptLegacy).toHaveBeenCalledWith(
      'UI-root',
      historical,
      expect.objectContaining({ auto_merge: true })
    );
    expect(observe).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
  });

  test('observes the first runnable completion instead of a yielded root', async () => {
    const later = intent({
      subject: { ...intent().subject, bead_id: 'UI-later' }
    });
    const observe = vi.fn(async () => ({
      state: /** @type {const} */ ('green')
    }));
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue: [
            {
              bead_id: 'UI-root',
              resolution: { state: 'yielded' }
            },
            { bead_id: 'UI-later', resolution: null }
          ],
          completion_intents: {
            'UI-root': intent({ phase: 'merging' }),
            'UI-later': later
          }
        })
      },
      observe,
      onAction
    });

    await coordinator.reconcile();

    expect(observe).toHaveBeenCalledWith(
      'UI-later',
      later,
      expect.objectContaining({ auto_merge: true })
    );
    expect(onAction).toHaveBeenCalledWith(
      'UI-later',
      { kind: 'merge_subject' },
      later
    );
  });

  test('observes the completion behind a root whose observation waits for GitHub', async () => {
    const root = intent();
    const later = intent({
      subject: { ...intent().subject, bead_id: 'UI-later' }
    });
    const wait = {
      state: /** @type {const} */ ('github_wait'),
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read'
    };
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue: [{ bead_id: 'UI-root' }, { bead_id: 'UI-later' }],
          completion_intents: { 'UI-root': root, 'UI-later': later }
        })
      },
      observe: async (bead_id) =>
        bead_id === 'UI-root' ? wait : { state: 'green' },
      onAction
    });

    await coordinator.reconcile();

    expect(onAction.mock.calls).toEqual([
      ['UI-root', { kind: 'github_wait', fact: wait }, root],
      ['UI-later', { kind: 'merge_subject' }, later]
    ]);
  });

  test('judges the next root after rechecking a review receipt wait', async () => {
    const root = intent({
      phase: 'waiting_metadata',
      auto_resolution: {
        class: 'metadata_watch',
        origin_reason: 'review_receipt_missing'
      }
    });
    const later = intent({
      subject: { ...intent().subject, bead_id: 'UI-later' }
    });
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue: [{ bead_id: 'UI-root' }, { bead_id: 'UI-later' }],
          completion_intents: { 'UI-root': root, 'UI-later': later }
        })
      },
      observe: async () => ({ state: 'green' }),
      onAction
    });

    await coordinator.reconcile();

    expect(onAction.mock.calls).toEqual([
      ['UI-root', { kind: 'resume_metadata_check' }, root],
      ['UI-later', { kind: 'merge_subject' }, later]
    ]);
  });

  test('observes the completion behind a held plain row', async () => {
    const later = intent({
      subject: { ...intent().subject, bead_id: 'UI-later' }
    });
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue: [
            {
              bead_id: 'UI-plain',
              hold: { reason: 'github_unreachable', head_sha: null }
            },
            { bead_id: 'UI-later' }
          ],
          completion_intents: { 'UI-later': later }
        })
      },
      observe: async () => ({ state: 'green' }),
      onAction
    });

    await coordinator.reconcile();

    expect(onAction.mock.calls).toEqual([
      ['UI-later', { kind: 'merge_subject' }, later]
    ]);
  });

  test('stops at an unheld plain row ahead of a completion', async () => {
    const later = intent({
      subject: { ...intent().subject, bead_id: 'UI-later' }
    });
    const observe = vi.fn(async () => ({
      state: /** @type {const} */ ('green')
    }));
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue: [{ bead_id: 'UI-plain' }, { bead_id: 'UI-later' }],
          completion_intents: { 'UI-later': later }
        })
      },
      observe,
      onAction: vi.fn()
    });

    await coordinator.reconcile();

    expect(observe).not.toHaveBeenCalled();
  });

  test('coalesces queue wakeups and stops its subscription', async () => {
    const events = new EventEmitter();
    const unsubscribe = vi.fn();
    const onAction = vi.fn(async () => {});
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue: [{ bead_id: 'UI-root' }, { bead_id: 'UI-later' }],
          completion_intents: {
            'UI-root': intent(),
            'UI-later': intent({
              subject: {
                ...intent().subject,
                bead_id: 'UI-later'
              }
            })
          }
        })
      },
      subscribeQueueChanged: (fn) => {
        events.on('changed', fn);
        return unsubscribe;
      },
      observe: async () => ({ state: 'green' }),
      onAction
    });

    coordinator.start();
    events.emit('changed', '/repo');
    events.emit('changed', '/repo');
    await coordinator.idle();
    coordinator.stop();

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith(
      'UI-root',
      { kind: 'merge_subject' },
      expect.objectContaining({ phase: 'gating' })
    );
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('worker/completion-intent resolution policy (UI-hk74 §3)', () => {
  test.each([
    [
      'receipt_unbacked:unit_plan_mismatch',
      'metadata_watch',
      'waiting_metadata'
    ],
    ['spec_id_missing', 'metadata_watch', 'waiting_metadata'],
    ['review_receipt_missing', 'metadata_watch', 'waiting_metadata'],
    ['review_receipt_stale', 'metadata_watch', 'waiting_metadata'],
    ['review_receipt_undetermined', 'metadata_watch', 'waiting_metadata'],
    ['cleanup_prerecord_failed', 'retry', 'retrying'],
    ['cleanup_settlement_record_failed', 'retry', 'retrying'],
    ['completion_gate_spawn_failed', 'retry', 'retrying'],
    ['verify_cmd_failed', 'retry', 'retrying']
  ])('maps %s to the %s class', (reason, expected_class, phase) => {
    const classified = classifyCompletionFailure(reason);

    expect(classified.class).toBe(expected_class);
    expect(classified.phase).toBe(phase);
  });

  // UI-h6t1 §3.4: 계약이 영수증 판정을 두 등급으로 나눈 뒤에도 이 매핑은 그대로다.
  // `badge` 등급은 게이트를 통과해 `receipt_unbacked:*` 사유 자체를 만들지 않으므로
  // 여기 도달하지 않고, 도달하는 `hold` 등급은 전부 사람이 고칠 metadata 문제다.
  test.each(EXEC_RECEIPT_MERGE_GATE.hold.map((code) => [code]))(
    'keeps receipt_unbacked:%s on the metadata watch',
    (code) => {
      const classified = classifyCompletionFailure(`receipt_unbacked:${code}`);

      expect(classified).toMatchObject({
        class: 'metadata_watch',
        phase: 'waiting_metadata'
      });
    }
  );

  test.each([
    ['reconciliation_ambiguous'],
    ['resolution_lineage_ambiguous'],
    ['cleanup_journal_conflict'],
    ['cleanup_completion_unrecorded'],
    ['intent_state_invalid'],
    ['ownership_undecidable']
  ])('keeps %s a human decision', (reason) => {
    const classified = classifyCompletionFailure(reason);

    expect(classified).toMatchObject({ class: 'human', phase: null });
  });

  test('classifies an unknown reason as human', () => {
    const classified = classifyCompletionFailure('brand_new_failure:detail');

    expect(classified.class).toBe('human');
  });

  test('classifies a non-string reason as human', () => {
    const classified = classifyCompletionFailure(null);

    expect(classified.class).toBe('human');
  });

  test.each([
    [
      'completion_gate_spawn_failed',
      'gating',
      'gate',
      'verify_operation_created'
    ],
    ['verify_cmd_failed', 'gating', 'verify', 'verify_settled'],
    [
      'cleanup_prerecord_failed',
      'cleaning',
      'retry_cleanup',
      'cleanup_step_recorded'
    ],
    [
      'cleanup_settlement_record_failed',
      'cleaning',
      'retry_cleanup',
      'cleanup_step_recorded'
    ]
  ])('fixes the re-run of %s', (reason, return_phase, effect, success) => {
    const policy = classifyCompletionFailure(reason).retry;

    expect(policy).toMatchObject({ return_phase, effect, success });
  });

  test('names the durable inputs each retry family re-runs on', () => {
    expect(COMPLETION_RETRY_POLICY.verify_cmd_failed.inputs).toEqual([
      'operation_id',
      'head_sha',
      'base_sha'
    ]);
    expect(COMPLETION_RETRY_POLICY.cleanup_prerecord_failed.inputs).toEqual([
      'merged_sha',
      'cleanup_cursor'
    ]);
  });

  test('widens the retry delay ladder to one, five, and fifteen minutes', () => {
    expect(COMPLETION_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000]);
  });
});

describe('worker/completion-intent auto-resolution decisions (UI-hk74 §4)', () => {
  /**
   * @param {Record<string, unknown>} [patch]
   */
  function retryResolution(patch = {}) {
    return {
      class: 'retry',
      origin_reason: 'verify_cmd_failed',
      origin_stage: 'merge_gate',
      return_phase: 'gating',
      attempts: 0,
      next_at: 1_000,
      last_error: null,
      op: {
        completion_op_id: null,
        failure_key: null,
        continuation: null,
        continuation_mismatch: null,
        operation_id: null,
        head_sha: null,
        base_sha: null,
        merged_sha: null,
        cleanup_cursor: null
      },
      ...patch
    };
  }

  test('waits while a retry delay has not elapsed', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({ phase: 'retrying', auto_resolution: retryResolution() }),
      now: 999
    });

    expect(action).toBe(null);
  });

  test('runs a retry once its next_at has passed', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({ phase: 'retrying', auto_resolution: retryResolution() }),
      now: 1_000
    });

    expect(action).toEqual({ kind: 'retry_failed_op' });
  });

  test('runs an overdue retry immediately after a restart', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({ phase: 'retrying', auto_resolution: retryResolution() }),
      now: 9_000_000
    });

    expect(action).toEqual({ kind: 'retry_failed_op' });
  });

  test('waits out a live operation before spending a retry', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'retrying',
        auto_resolution: retryResolution(),
        active_op: mergeOperation()
      }),
      now: 9_000_000
    });

    expect(action).toEqual({ kind: 'reconcile_op' });
  });

  test('holds the retry delay over the operation that failed', () => {
    const failed_op = mergeOperation();
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'retrying',
        auto_resolution: retryResolution({
          op: {
            ...retryResolution().op,
            completion_op_id: failed_op.op_id
          }
        }),
        active_op: failed_op
      }),
      now: 999
    });

    expect(action).toBe(null);
  });

  test('spends a retry on the operation that failed once it is due', () => {
    const failed_op = mergeOperation();
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'retrying',
        auto_resolution: retryResolution({
          op: {
            ...retryResolution().op,
            completion_op_id: failed_op.op_id
          }
        }),
        active_op: failed_op
      }),
      now: 9_000_000
    });

    expect(action).toEqual({ kind: 'retry_failed_op' });
  });

  test('exhausts a retry whose failed operation is still journaled', () => {
    const failed_op = mergeOperation();
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'retrying',
        auto_resolution: retryResolution({
          attempts: 3,
          next_at: null,
          op: {
            ...retryResolution().op,
            completion_op_id: failed_op.op_id
          }
        }),
        active_op: failed_op
      }),
      now: 9_000_000
    });

    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'retry_exhausted:verify_cmd_failed'
    });
  });

  test('terminalizes a retry that exhausted its budget', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'retrying',
        auto_resolution: retryResolution({ attempts: 3, next_at: null })
      }),
      now: 9_000_000
    });

    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'retry_exhausted:verify_cmd_failed'
    });
  });

  test('pauses a retrying intent when auto-merge goes off', () => {
    const action = decideCompletionAction({
      auto_merge: false,
      intent: intent({ phase: 'retrying', auto_resolution: retryResolution() })
    });

    expect(action).toEqual({ kind: 'pause' });
  });

  test('re-checks metadata for a waiting_metadata intent', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'waiting_metadata',
        auto_resolution: retryResolution({
          class: 'metadata_watch',
          origin_reason: 'receipt_unbacked:unit_plan_mismatch',
          origin_stage: 'coordinator',
          return_phase: 'gating',
          next_at: null
        })
      }),
      now: 1
    });

    expect(action).toEqual({ kind: 'resume_metadata_check' });
  });

  test('fails a resolution phase closed when the record contradicts it', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'waiting_metadata',
        auto_resolution: retryResolution()
      }),
      now: 1
    });

    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'auto_resolution_invalid'
    });
  });

  test('stops a legacy reviewing intent as a retired lane', () => {
    const action = decideCompletionAction({
      auto_merge: true,
      intent: intent({
        phase: 'reviewing',
        auto_resolution: retryResolution({
          class: 'auto_review',
          origin_reason: 'review_receipt_missing',
          origin_stage: 'coordinator',
          return_phase: 'gating',
          attempts: 1,
          next_at: null
        })
      }),
      now: 1
    });

    // Nothing creates a `reviewing` intent any more (UI-d7fy §3.5) and no
    // owner is left to re-drive one, so a record that survived the upgrade
    // stops with the retirement as its cause — folded, since the retired lane
    // is a migration residue and not one of the five families (UI-5ym8 §7).
    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'internal_record_failed:migration:auto_review_retired',
      terminal: true
    });
  });
});

describe('worker/completion-intent auto-resolution driver (UI-hk74 §4/§5)', () => {
  /**
   * Drive one failure through the driver's own settle path.
   *
   * @param {ReturnType<typeof seededCompletionStore>} store
   * @param {Record<string, any>} [overrides]
   */
  function settleDriver(store, overrides = {}) {
    return actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () => ({
          ok: false,
          reason: 'receipt_unbacked:unit_plan_mismatch'
        }))
      },
      ...overrides
    });
  }

  test('parks a metadata failure instead of terminalizing it', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.observe('UI-root', current);
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'receipt_unbacked:unit_plan_mismatch' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'waiting_metadata',
      terminal_reason: null,
      auto_resolution: {
        class: 'metadata_watch',
        origin_reason: 'receipt_unbacked:unit_plan_mismatch',
        return_phase: 'gating',
        attempts: 0
      }
    });
  });

  test('terminalizes a reason the policy table does not cover', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'brand_new_failure' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'internal_record_failed:brand_new_failure' }
    });
  });

  test('returns a corrected metadata watch to the gate', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => redGate());
    const driver = settleDriver(store, { prActions: { completionGate } });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'receipt_unbacked:unit_plan_mismatch' },
      current
    );
    await driver.onAction(
      'UI-root',
      { kind: 'resume_metadata_check' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'gating', auto_resolution: null });
  });

  test('keeps the watch in place when the bd read fails', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => {
      throw new Error('bd unreachable');
    });
    const driver = settleDriver(store, { prActions: { completionGate } });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'receipt_unbacked:unit_plan_mismatch' },
      current
    );
    await driver.onAction(
      'UI-root',
      { kind: 'resume_metadata_check' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'waiting_metadata',
      auto_resolution: { last_error: 'metadata_check_unreadable' }
    });
  });

  test('keeps the watch in place when the gate could not read the bead', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => ({
      ...redGate(),
      authority_unreadable: true,
      verdict: {
        enabled: false,
        tier: 'blocked',
        reason: 'review_receipt_invalid'
      }
    }));
    const driver = settleDriver(store, { prActions: { completionGate } });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'receipt_unbacked:unit_plan_mismatch' },
      current
    );
    await driver.onAction(
      'UI-root',
      { kind: 'resume_metadata_check' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'waiting_metadata',
      terminal_reason: null,
      auto_resolution: { last_error: 'metadata_check_unreadable' }
    });
  });

  test('checks metadata once per process from coordinator passes', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => ({
      ok: false,
      reason: 'receipt_unbacked:unit_plan_mismatch'
    }));
    const driver = settleDriver(store, { prActions: { completionGate } });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'receipt_unbacked:unit_plan_mismatch' },
      current
    );
    completionGate.mockClear();

    await driver.onAction(
      'UI-root',
      { kind: 'resume_metadata_check' },
      current
    );
    await driver.onAction(
      'UI-root',
      { kind: 'resume_metadata_check' },
      current
    );
    await driver.onAction(
      'UI-root',
      { kind: 'resume_metadata_check' },
      current
    );

    expect(completionGate).toHaveBeenCalledTimes(1);
  });

  test('re-checks metadata on every bd issue-change event', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => ({
      ok: false,
      reason: 'receipt_unbacked:unit_plan_mismatch'
    }));
    const driver = settleDriver(store, { prActions: { completionGate } });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'receipt_unbacked:unit_plan_mismatch' },
      current
    );
    completionGate.mockClear();

    await driver.onIssuesChanged();
    await driver.onIssuesChanged();

    expect(completionGate).toHaveBeenCalledTimes(2);
  });

  test('ignores roots outside the metadata watch on a bd issue-change event', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => redGate());
    const driver = settleDriver(store, { prActions: { completionGate } });

    await driver.onIssuesChanged();

    expect(completionGate).not.toHaveBeenCalled();
  });

  test('parks a review-receipt refusal on the metadata watch, not a terminal', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'review_receipt_missing' },
      current
    );

    // The exit is a receipt written to the Bead, which the bd issue-change
    // trigger re-gates (UI-d7fy §3.5) — never a `needs_human` terminal.
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'waiting_metadata',
      auto_resolution: {
        class: 'metadata_watch',
        origin_reason: 'review_receipt_missing'
      }
    });
  });

  test('arms the first retry one minute out', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store, { now: () => 10_000 });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].auto_resolution
    ).toMatchObject({
      class: 'retry',
      return_phase: 'gating',
      attempts: 0,
      next_at: 70_000
    });
  });

  test('arms the first retry at the completion ladder setting', async () => {
    __setTimingOverridesForTest({
      completion_retry_delays_seconds: [180, 600, 1200]
    });
    const store = seededCompletionStore();
    const driver = settleDriver(store, { now: () => 10_000 });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].auto_resolution
    ).toMatchObject({ attempts: 0, next_at: 10_000 + 180_000 });
  });

  test('keeps the verify-environment wait at five minutes whatever the ladder says', async () => {
    __setTimingOverridesForTest({
      completion_retry_delays_seconds: [180, 600, 1200]
    });
    const store = seededCompletionStore();
    const driver = settleDriver(store, { now: () => 10_000 });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'verify_cmd_timeout' },
      current
    );

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].auto_resolution
    ).toMatchObject({ next_at: 10_000 + 300_000 });
  });

  test('clears the retry once the gate produces a verdict', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => redGate());
    const driver = settleDriver(store, {
      prActions: { completionGate },
      now: () => 10_000
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );
    await driver.onAction('UI-root', { kind: 'retry_failed_op' }, current);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'holding', auto_resolution: null });
  });

  test('widens a later retry by the completion ladder setting', async () => {
    __setTimingOverridesForTest({
      completion_retry_delays_seconds: [180, 600, 1200]
    });
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => ({
      ok: false,
      reason: 'completion_gate_spawn_failed'
    }));
    const driver = settleDriver(store, {
      prActions: { completionGate },
      now: () => 10_000
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );
    await driver.onAction('UI-root', { kind: 'retry_failed_op' }, current);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].auto_resolution
    ).toMatchObject({ attempts: 1, next_at: 10_000 + 600_000 });
  });

  test('spends the budget and widens the delay when a retry fails again', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => ({
      ok: false,
      reason: 'completion_gate_spawn_failed'
    }));
    const driver = settleDriver(store, {
      prActions: { completionGate },
      now: () => 10_000
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );
    await driver.onAction('UI-root', { kind: 'retry_failed_op' }, current);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root'].auto_resolution
    ).toMatchObject({ attempts: 1, next_at: 310_000 });
  });

  test('terminalizes with the original reason once the budget is gone', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => ({
      ok: false,
      reason: 'completion_gate_spawn_failed'
    }));
    const driver = settleDriver(store, {
      prActions: { completionGate },
      now: () => 10_000
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );
    for (let round = 0; round < 3; round += 1) {
      await driver.onAction('UI-root', { kind: 'retry_failed_op' }, current);
    }
    const exhausted = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const action = decideCompletionAction({
      auto_merge: true,
      intent: exhausted,
      now: 9_000_000
    });
    await driver.onAction('UI-root', /** @type {any} */ (action), exhausted);

    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'retry_exhausted:completion_gate_spawn_failed'
    });
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'retry_exhausted:completion_gate_spawn_failed'
      }
    });
  });

  test('preserves the retry budget across a pause and resume', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () => ({
      ok: false,
      reason: 'completion_gate_spawn_failed'
    }));
    const driver = settleDriver(store, {
      prActions: { completionGate },
      now: () => 10_000
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );
    await driver.onAction('UI-root', { kind: 'retry_failed_op' }, current);

    await driver.onAction('UI-root', { kind: 'pause' }, current);
    await driver.onAction('UI-root', { kind: 'resume_intent' }, current);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'retrying',
      auto_resolution: { attempts: 1, next_at: 310_000 }
    });
  });

  test('keeps the attempt history across a pause and resume', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store, { now: () => 10_000 });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'completion_gate_spawn_failed' },
      current
    );

    await driver.onAction('UI-root', { kind: 'pause' }, current);
    await driver.onAction('UI-root', { kind: 'resume_intent' }, current);

    expect(store.snapshot(DRIVER_WS).attempts['att-root']).toBeTruthy();
  });

  test('a manual click ends the wait and clears the resolution', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'receipt_unbacked:unit_plan_mismatch' },
      current
    );

    store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: store.snapshot(DRIVER_WS).revision,
      entries: [
        {
          bead_id: 'UI-root',
          head_sha: 'a'.repeat(40),
          target_base: 'main'
        }
      ]
    });

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'gating', auto_resolution: null });
  });

  test('waits instead of hardening when the ancestry probe could not be taken', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'review_receipt_undetermined' },
      current
    );

    // A probe error is not a verdict (UI-d7fy §3.3/§3.5): the next observation
    // re-takes it, so ending the saga on `needs_human` here would make a
    // transient `git` failure terminal.
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'waiting_metadata',
      auto_resolution: { class: 'metadata_watch' }
    });
  });

  test('keeps a second review-receipt refusal on the same metadata watch', async () => {
    const store = seededCompletionStore();
    const driver = settleDriver(store);
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'review_receipt_missing' },
      current
    );

    await driver.onAction(
      'UI-root',
      { kind: 'needs_human', reason: 'review_receipt_stale' },
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    );

    // There is no per-root review budget left to exhaust (UI-d7fy §3.5): the
    // row waits on the receipt for as long as it takes.
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'waiting_metadata',
      auto_resolution: { class: 'metadata_watch' }
    });
  });
});

describe('완료 실패 summary 추출 (UI-8wpb §6 row 2)', () => {
  test('takes the failing line of the verify run output', () => {
    const summary = completionFailureSummary({
      output_tail: ['+ npm test', 'FAIL server/a.test.js', 'done'].join('\n')
    });

    expect(summary).toBe('FAIL server/a.test.js');
  });

  test('falls back to the last line of a run that announced nothing', () => {
    const summary = completionFailureSummary({
      output_tail: ['+ npm test', 'killed after 600s'].join('\n')
    });

    expect(summary).toBe('killed after 600s');
  });

  test('returns null when the failure ran no command', () => {
    expect(completionFailureSummary(null)).toBeNull();
    expect(completionFailureSummary({ log_path: '/x.log' })).toBeNull();
  });

  test('caps the summary at 200 characters', () => {
    expect(
      completionFailureSummary({ output_tail: `Error: ${'x'.repeat(300)}` })
    ).toHaveLength(200);
  });
});

describe('완료 실패 comment 형식 (UI-8w4t §4)', () => {
  test('points at the recorded repair while preserving original failure', () => {
    const comment = completionFailureComment(
      intent(),
      {
        repo_operations: {
          op: {
            recovery: {
              disposition: 'repair',
              reason: null,
              handoff: { handoff_bead_id: 'UI-repair' }
            }
          }
        }
      },
      { op_id: 'op', reason: 'cleanup_failed' }
    );

    expect(comment).toContain(
      '- 다음: 수정 Bead UI-repair의 PR·배포 뒤 [정리 재시도] · 원본 실패 기록은 보존됨'
    );
    expect(comment).toContain('- 복구: repair:repair');
  });

  test.each([
    [
      'verification',
      '검증 오류의 정정을 기다리며, 원인이 고쳐지면 이어갈 수 있습니다.'
    ],
    [
      'reconcile',
      '세션에서 원래 실행과 그 효과를 확인하고, 이어갈 지시 또는 폐기를 결정합니다.'
    ],
    ['new_reason', 'new_reason']
  ])('names the recovery condition %s', (reason, label) => {
    const comment = completionFailureComment(
      intent(),
      {
        repo_operations: {
          op: {
            recovery: { disposition: 'wait', reason, handoff: null }
          }
        }
      },
      { op_id: 'op', reason: 'cleanup_failed' }
    );

    expect(comment).toContain(`- 다음: ${label} — 조건 확인 뒤 [정리 재시도]`);
    expect(comment).toContain(`- 복구: wait:${reason}`);
  });

  /**
   * @param {Record<string, unknown>} patch
   * @returns {string[]}
   */
  function commentLines(patch) {
    return completionFailureComment(
      intent(),
      { repo_operations: {} },
      {
        reason: 'cleanup_incomplete',
        stage: 'coordinator',
        failure_key: null,
        evidence: null,
        log_path: null,
        op_id: null,
        comment_at: null,
        at: 1,
        ...patch
      }
    ).split('\n');
  }

  test('omits the summary line when the failure ran no command', () => {
    expect(commentLines({}).some((line) => line.startsWith('- 요약:'))).toBe(
      false
    );
  });

  test('says verify for the stages a post-merge verification fails in', () => {
    expect(commentLines({ failure_key: { stage: 'merge_gate' } })[1]).toBe(
      '- 단계: verify'
    );
    expect(
      commentLines({ failure_key: { stage: 'post_merge_verify' } })[1]
    ).toBe('- 단계: verify');
  });

  test('says deploy for a deployment stage', () => {
    expect(commentLines({ failure_key: { stage: 'deploy' } })[1]).toBe(
      '- 단계: deploy'
    );
  });

  test('says cleanup for the cleanup cursor steps', () => {
    expect(
      commentLines({ failure_key: { stage: 'post_merge_cleanup' } })[1]
    ).toBe('- 단계: cleanup');
    expect(commentLines({ failure_key: { stage: 'branch_cleanup' } })[1]).toBe(
      '- 단계: cleanup'
    );
  });

  test('says cleanup for the post-merge job cursor step', () => {
    expect(commentLines({ failure_key: { stage: 'post_merge_jobs' } })[1]).toBe(
      '- 단계: cleanup'
    );
  });

  test('carries an unmapped stage token through raw', () => {
    expect(commentLines({ failure_key: { stage: 'merge_subject' } })[1]).toBe(
      '- 단계: merge_subject'
    );
    expect(commentLines({ stage: 'coordinator' })[1]).toBe(
      '- 단계: coordinator'
    );
  });

  test('explains a cleanup failure code with the shared sentence', () => {
    expect(commentLines({ reason: 'base_ff_diverged' })[2]).toBe(
      '- 원인: base_ff_diverged — 로컬 base 브랜치가 원격과 갈라져 fast-forward로 정렬할 수 없습니다.'
    );
  });

  test('carries a code it has no sentence for alone', () => {
    expect(commentLines({ reason: 'cleanup_incomplete' })[2]).toBe(
      '- 원인: cleanup_incomplete'
    );
  });

  test('explains a folded cause with its family sentence', () => {
    expect(
      commentLines({ reason: 'cleanup_failed:remote_branch_delete_failed' })[2]
    ).toBe(
      '- 원인: cleanup_failed:remote_branch_delete_failed — 머지 후 정리가 끝나지 못했습니다.'
    );
  });

  test('prefers the detail sentence over the family sentence', () => {
    expect(
      commentLines({ reason: 'cleanup_failed:verify_cmd_failed' })[2]
    ).toBe(
      '- 원인: cleanup_failed:verify_cmd_failed — 머지 후 검증 명령이 실패했습니다.'
    );
  });
});

describe('worker/completion-intent needs_human 5종 접기 (UI-5ym8 §7)', () => {
  test('names exactly the seven families', () => {
    expect(NEEDS_HUMAN_FAMILIES).toEqual([
      'verify_red',
      'cleanup_failed',
      'retry_exhausted',
      'conflict_unresolved',
      'internal_record_failed',
      'receipt_unresolvable',
      'foreign_handoff'
    ]);
  });

  test.each([
    ['verify_red', 'verify_red'],
    ['cleanup_incomplete', 'cleanup_failed:cleanup_incomplete'],
    ['cleanup_journal_conflict', 'cleanup_failed:cleanup_journal_conflict'],
    [
      'cleanup_completion_unrecorded',
      'cleanup_failed:cleanup_completion_unrecorded'
    ],
    ['cleanup_replay_unavailable', 'cleanup_failed:cleanup_replay_unavailable'],
    ['retry_exhausted:verify_cmd_failed', 'retry_exhausted:verify_cmd_failed'],
    ['resolution_wait_invalid', 'conflict_unresolved:resolution_wait_invalid'],
    [
      'resolution_attempt_missing',
      'conflict_unresolved:resolution_attempt_missing'
    ],
    [
      'resolution_lineage_ambiguous',
      'conflict_unresolved:resolution_lineage_ambiguous'
    ],
    [
      'resolution_subject_mismatch',
      'conflict_unresolved:resolution_subject_mismatch'
    ],
    [
      'resolution_attempt_not_conflict',
      'conflict_unresolved:resolution_attempt_not_conflict'
    ],
    [
      'resolution_attempt_status_invalid',
      'conflict_unresolved:resolution_attempt_status_invalid'
    ],
    [
      'resolution_ready_lineage_active',
      'conflict_unresolved:resolution_ready_lineage_active'
    ],
    ['resolution_round_cap', 'conflict_unresolved:resolution_round_cap'],
    [
      'cleanup_prerecord_failed',
      'internal_record_failed:cleanup_prerecord_failed'
    ],
    [
      'merge_settlement_record_failed',
      'internal_record_failed:merge_settlement_record_failed'
    ],
    [
      'root_cleanup_pin_missing',
      'internal_record_failed:root_cleanup_pin_missing'
    ],
    [
      'merge_subject_pin_failed',
      'internal_record_failed:merge_subject_pin_failed'
    ],
    [
      'reconciliation_ambiguous',
      'internal_record_failed:reconciliation_ambiguous'
    ],
    [
      'auto_resolution_invalid',
      'internal_record_failed:auto_resolution_invalid'
    ],
    ['intent_state_invalid', 'internal_record_failed:intent_state_invalid'],
    ['ownership_undecidable', 'internal_record_failed:ownership_undecidable'],
    [
      'completion_subject_missing',
      'internal_record_failed:completion_subject_missing'
    ],
    [
      'completion_op_in_flight',
      'internal_record_failed:completion_op_in_flight'
    ],
    [
      'auto_review_retired',
      'internal_record_failed:migration:auto_review_retired'
    ],
    [
      'repair_lane_retired',
      'internal_record_failed:migration:repair_lane_retired'
    ]
  ])('folds %s into %s', (raw, folded) => {
    expect(foldNeedsHumanReason(raw)).toBe(folded);
  });

  test.each(
    NEEDS_HUMAN_FAMILIES.flatMap((family) =>
      family === 'foreign_handoff'
        ? [`${family}:foreign_conflict_needs_human`]
        : [family, `${family}:detail:more`]
    )
  )('returns the already-folded %s unchanged', (folded) => {
    expect(foldNeedsHumanReason(folded)).toBe(folded);
  });

  test.each([
    'foreign_deploy_unsupported',
    'foreign_conflict_needs_human',
    'foreign_pr_base_mismatch'
  ])('folds a bare foreign_handoff:%s to itself', (cause) => {
    expect(foldNeedsHumanReason(`foreign_handoff:${cause}`)).toBe(
      `foreign_handoff:${cause}`
    );
  });

  test.each([
    'foreign_deploy_unsupported',
    'foreign_conflict_needs_human',
    'foreign_pr_base_mismatch'
  ])('folds cleanup_failed:foreign_handoff:%s into the handoff', (cause) => {
    expect(
      foldNeedsHumanReason(`cleanup_failed:foreign_handoff:${cause}`)
    ).toBe(`foreign_handoff:${cause}`);
  });

  test('folds the legacy internal_record_failed:foreign_handoff form into the handoff', () => {
    expect(
      foldNeedsHumanReason(
        'internal_record_failed:foreign_handoff:foreign_conflict_needs_human'
      )
    ).toBe('foreign_handoff:foreign_conflict_needs_human');
  });

  test('folds a foreign_handoff with an unknown tail as an internal record failure', () => {
    expect(foldNeedsHumanReason('foreign_handoff:mystery')).toBe(
      'internal_record_failed:foreign_handoff:mystery'
    );
  });

  test('keeps an unknown-tail fold stable on a second pass', () => {
    const once = foldNeedsHumanReason('foreign_handoff:mystery');

    expect(foldNeedsHumanReason(once)).toBe(once);
  });

  test('folds a second time to the same value', () => {
    const once = foldNeedsHumanReason('cleanup_journal_conflict');

    expect(foldNeedsHumanReason(once)).toBe(once);
  });

  test.each([[undefined], [null], [''], ['   '], [42]])(
    'names a missing reason instead of guessing one for %s',
    (absent) => {
      expect(foldNeedsHumanReason(absent)).toBe(
        'internal_record_failed:reason_missing'
      );
    }
  );

  test('leaves the legacy adoption key resolution_timeout out of the conflict family', () => {
    // `adoptLegacyTimeout` matches this token EXACTLY, so a `resolution_`
    // prefix rule would strand every saga it is the only handle for.
    expect(foldNeedsHumanReason('resolution_timeout')).toBe(
      'internal_record_failed:resolution_timeout'
    );
  });
});

describe('cleanup observation retries', () => {
  test.each([
    [3, undefined],
    [1, 2000]
  ])(
    'settles a recovered cleanup operation without replay after failure count %i and deadline %s',
    async (retry_count, next_retry_at) => {
      const store = seededCompletionStore();
      store.prepareCompletionOp(DRIVER_WS, {
        root_bead_id: 'UI-root',
        phase: 'cleaning',
        op: {
          op_id: 'cleanup-crashed',
          kind: 'retry_cleanup',
          failure_key: createCompletionFailureKey({
            stage: 'branch_cleanup',
            reason: 'remote_branch_delete_failed',
            subject_sha: 'a'.repeat(40),
            base_sha: 'b'.repeat(40),
            evidence: {}
          }),
          attempt_id: null,
          status: 'prepared'
        }
      });
      store.recordCleanupFailure(DRIVER_WS, {
        bead_id: 'UI-root',
        step: 'branch_cleanup',
        reason: 'remote_branch_delete_failed',
        retryable: true,
        retry_count,
        next_retry_at
      });
      const resumeCompletionCleanup = vi.fn();
      const append = vi.fn();
      const advance = vi.spyOn(store, 'advanceCompletionOp');
      const notifyChanged = vi.fn();
      const driver = actionDriver(store, {
        now: () => 1000,
        prActions: { resumeCompletionCleanup },
        timeline: { append },
        notifyChanged
      });
      const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

      await driver.observe('UI-root', current);
      await driver.onAction('UI-root', { kind: 'reconcile_op' }, current);

      expect(resumeCompletionCleanup).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(advance).toHaveBeenCalledWith(DRIVER_WS, {
        root_bead_id: 'UI-root',
        op_id: 'cleanup-crashed',
        status: 'consumed',
        next_phase: 'cleaning',
        clear: true
      });
      expect(
        store.snapshot(DRIVER_WS).completion_intents['UI-root']
      ).toMatchObject({
        phase: 'cleaning',
        active_op: null,
        terminal_reason: null
      });
      expect(
        store.snapshot(DRIVER_WS).cleanup_failed['UI-root'].retry_count
      ).toBe(retry_count);
      expect(notifyChanged).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    [0, 999, null],
    [0, 1000, { kind: 'retry_cleanup' }],
    [2, 1001, { kind: 'retry_cleanup' }],
    [
      3,
      1001,
      {
        kind: 'needs_human',
        reason: 'retry_exhausted:cleanup_failed:remote_branch_delete_failed',
        terminal: true
      }
    ]
  ])('decides retry count %i at %i', (retry_count, now, expected) => {
    const action = decideCompletionAction({
      auto_merge: true,
      now,
      intent: intent({ phase: 'cleaning' }),
      fact: {
        state: 'cleanup_repairable',
        evidence: {
          step: 'branch_cleanup',
          reason: 'remote_branch_delete_failed',
          retry_count,
          next_retry_at: 1000
        }
      }
    });

    expect(action).toEqual(expected);
  });

  test.each([
    {
      step: 'branch_cleanup',
      reason: 'worktree_remove_failed',
      detail: 'manager_reason=dirty_unique'
    },
    {
      step: 'repo_operations',
      reason: 'base_fetch_failed',
      retryable: true,
      retry_count: 0,
      next_retry_at: 1000
    },
    { step: 'branch_cleanup', reason: 'remote_branch_delete_failed' }
  ])('terminalizes non-retryable or unscheduled evidence %j', (evidence) => {
    const action = decideCompletionAction({
      auto_merge: true,
      now: 1000,
      intent: intent({ phase: 'cleaning' }),
      fact: { state: 'cleanup_repairable', evidence }
    });

    expect(action).toEqual({
      kind: 'needs_human',
      reason: `cleanup_failed:${evidence.reason}`,
      terminal: true
    });
  });

  test('passes no hold event when terminalizing cleanup failure', async () => {
    const store = seededCompletionStore();
    const terminalize = vi.spyOn(store, 'terminalizeCompletionIntent');
    const driver = actionDriver(store);

    await driver.onAction(
      'UI-root',
      {
        kind: 'needs_human',
        reason: 'cleanup_failed:worktree_remove_failed',
        terminal: true
      },
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    );

    expect(terminalize).toHaveBeenCalledWith(
      DRIVER_WS,
      expect.not.objectContaining({ hold_event: expect.anything() })
    );
    expect(store.snapshot(DRIVER_WS)).not.toHaveProperty('hold');
  });

  test.each([false, true])(
    'records one timeline line for a re-observed cleanup retry round (restart=%s)',
    async (restart) => {
      const store = seededCompletionStore();
      const state_root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'bdui-cleanup-timeline-')
      );
      tmp_dirs.push(state_root);
      process.env.XDG_STATE_HOME = state_root;
      const timeline = createBeadTimeline({ workspace_root: DRIVER_WS });
      store.setCompletionSubject(DRIVER_WS, {
        root_bead_id: 'UI-root',
        phase: 'cleaning',
        subject: { ...intent().subject, merged_sha: 'c'.repeat(40) }
      });
      store.recordCleanupFailure(DRIVER_WS, {
        bead_id: 'UI-root',
        step: 'branch_cleanup',
        reason: 'remote_branch_delete_failed',
        retryable: true,
        retry_count: 1,
        next_retry_at: 1
      });
      const resume = vi.fn(async () => ({ ok: false }));
      const driver = actionDriver(store, {
        timeline,
        prActions: { resumeCompletionCleanup: resume }
      });

      for (let i = 0; i < 2; i++) {
        if (restart) {
          store.prepareCompletionOp(DRIVER_WS, {
            root_bead_id: 'UI-root',
            phase: 'cleaning',
            op: {
              op_id: 'cleanup-restart',
              kind: 'retry_cleanup',
              failure_key: createCompletionFailureKey({
                stage: 'branch_cleanup',
                reason: 'remote_branch_delete_failed',
                subject_sha: 'c'.repeat(40),
                base_sha: 'b'.repeat(40),
                evidence: {}
              }),
              attempt_id: null,
              status: 'prepared'
            }
          });
        }
        await driver.observe(
          'UI-root',
          store.snapshot(DRIVER_WS).completion_intents['UI-root']
        );
        await driver.onAction(
          'UI-root',
          { kind: restart ? 'reconcile_op' : 'retry_cleanup' },
          store.snapshot(DRIVER_WS).completion_intents['UI-root']
        );
      }

      expect(resume).toHaveBeenCalledTimes(2);
      expect(
        timeline
          .readTimeline('UI-root')
          .filter((event) => event.kind === 'merge_step')
      ).toEqual([
        expect.objectContaining({
          event_id: 'merge_step:UI-root:cleanup_retry:2',
          summary: '머지 후 정리 자동 재시도 2/3'
        })
      ]);
      expect(
        store.snapshot(DRIVER_WS).completion_intents['UI-root']
      ).toMatchObject({
        phase: 'cleaning',
        active_op: null,
        terminal_reason: null
      });
    }
  );
});

describe('worker/completion-intent 마이그레이션 토큰 읽기 (UI-5ym8 §7)', () => {
  /**
   * @param {string} reason
   * @returns {ReturnType<typeof createQueueStore>}
   */
  function storeWithTerminal(reason) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-fold-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        completion_intents: {
          'UI-root': {
            ...intent({ phase: 'needs_human' }),
            terminal_reason: {
              reason,
              stage: 'conflict_resolution',
              failure_key: null,
              evidence: null,
              log_path: null,
              op_id: null,
              comment_at: null,
              at: 1
            }
          }
        }
      })
    );
    return createQueueStore({ filePathFor: () => file });
  }

  test.each(['auto_review_retired', 'repair_lane_retired'])(
    'reads the retired-lane residue %s as an internal record failure',
    (retired) => {
      const store = storeWithTerminal(retired);

      const loaded = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

      expect(loaded.terminal_reason?.reason).toBe(
        `internal_record_failed:migration:${retired}`
      );
    }
  );

  test('leaves a live adoption key untouched on load', () => {
    const store = storeWithTerminal('resolution_timeout');

    const loaded = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    expect(loaded.terminal_reason?.reason).toBe('resolution_timeout');
  });

  test('passes a non-retired cause straight through', () => {
    expect(migrateStoredNeedsHumanReason('cleanup_journal_conflict')).toBe(
      'cleanup_journal_conflict'
    );
  });
});

describe('needs_human notification at terminalize (UI-jw27 §2)', () => {
  /** A notifier fake that records every `needsHuman` body it is handed. */
  function makeNotify() {
    /** @type {any[]} */
    const sent = [];
    return {
      sent,
      needsHuman: vi.fn(async (/** @type {any} */ input) => {
        sent.push(input);
      })
    };
  }

  /**
   * Drive one merged root to a terminal cleanup failure recorded at `step`,
   * which is what puts that step into the terminal's `failure_key.stage`.
   *
   * @param {string} step
   * @param {{ notify?: any, failureConversation?: any, worker_decision?:Record<string,any> }} [overrides]
   * @param {string} [cleanup_reason] - The reason the cleanup record carries.
   * @param {(store: ReturnType<typeof seededCompletionStore>) => void} [beforeDrive] - Runs
   * on the recorded store before the driver first sees it.
   */
  async function terminalizeCleanupStep(
    step,
    overrides = {},
    cleanup_reason = 'script_failed',
    beforeDrive = () => {}
  ) {
    const store = seededCompletionStore(overrides.worker_decision);
    store.recordCleanupFailure(DRIVER_WS, {
      bead_id: 'UI-root',
      step,
      reason: cleanup_reason,
      output_tail: 'deploy exited 2',
      log_path: '/state/repo-operation-logs/op-9.log'
    });
    beforeDrive(store);
    const merged_subject = {
      ...intent().subject,
      base_sha: 'c'.repeat(40),
      merged_sha: 'c'.repeat(40)
    };
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            base_sha: 'c'.repeat(40),
            subject: merged_subject,
            verdict: { enabled: false, tier: 'merged', reason: null },
            evidence: {}
          })
        )
      },
      repo: '/Users/me/GitHub/beads-ui',
      ...overrides
    });
    await driver.onMergeResult('UI-root', 'UI-root', {
      ok: false,
      action: 'merged',
      reason: 'script_failed',
      cleanup_step: step
    });

    /** Settle the cleaning-phase intent once, as a reconcile pass would. */
    async function settleOnce() {
      const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
      const fact = await driver.observe('UI-root', current);
      const action = decideCompletionAction({
        auto_merge: true,
        intent: current,
        fact
      });
      if (!action) {
        throw new Error('cleanup action missing');
      }
      await driver.onAction('UI-root', action, current);
      await driver.commentsIdle();
    }

    await settleOnce();
    return { store, settleOnce };
  }

  test.each(['repo_operations', 'branch_cleanup'])(
    'technical_wait retains the %s failure without asking for direction',
    async (step) => {
      const notify = makeNotify();
      const launchForBead = vi.fn();
      const policy = loadWorkRecoveryPolicy();
      const worker_decision = {
        version: 1,
        attempt_id: 'att-root',
        runner: 'claude',
        lane: 'headless',
        request_id: digest(['worker', 'att-root']),
        source_commit: policy.source_commit,
        digest: policy.digest
      };

      const driven = await terminalizeCleanupStep(step, {
        notify,
        failureConversation: { launchForBead },
        worker_decision
      });

      expect(
        driven.store.snapshot(DRIVER_WS).cleanup_failed['UI-root']
      ).toMatchObject({ step, reason: 'script_failed' });
      expect(notify.sent).toEqual([]);
      expect(launchForBead).not.toHaveBeenCalled();
    }
  );

  test('announces a deploy-step terminal as 배포 실패', async () => {
    const notify = makeNotify();

    await terminalizeCleanupStep('repo_operations', { notify });

    expect(notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-root',
        failure_class: '배포 실패',
        reason: 'cleanup_failed:script_failed',
        reason_detail: 'deploy exited 2',
        next_action: '[세션에서 이어가기] 또는 [정리 재시도]',
        pr_url: 'https://github.com/o/r/pull/1',
        repo: '/Users/me/GitHub/beads-ui'
      })
    ]);
  });

  test('leaves the notice of a held cleanup verify to its operation', async () => {
    const notify = makeNotify();
    const launchForBead = vi.fn(async () => null);

    const driven = await terminalizeCleanupStep(
      'repo_operations',
      { notify, failureConversation: { launchForBead } },
      'seat_wait_expired'
    );

    expect(
      driven.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'cleanup_failed:seat_wait_expired' }
    });
    expect(notify.sent).toEqual([]);
    expect(launchForBead).not.toHaveBeenCalled();
  });

  test('terminalizes a post-merge deploy handoff as foreign_handoff without a completion push', async () => {
    const notify = makeNotify();
    const launchForBead = vi.fn(async () => null);

    const driven = await terminalizeCleanupStep(
      'repo_operations',
      { notify, failureConversation: { launchForBead } },
      'foreign_handoff:foreign_deploy_unsupported'
    );

    expect(
      driven.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'foreign_handoff:foreign_deploy_unsupported'
      }
    });
    expect(notify.sent).toEqual([]);
    expect(launchForBead).not.toHaveBeenCalled();
  });

  test('sends the announcer push as the only needs_human push for a post-merge deploy handoff', async () => {
    const notify = makeNotify();
    const announcer = createForeignHandoffAnnouncer({
      workspace: DRIVER_WS,
      repo: null,
      notify
    });
    announcer.announce({
      bead_id: 'UI-root',
      cause: 'foreign_deploy_unsupported',
      identity: 'c'.repeat(40)
    });

    await terminalizeCleanupStep(
      'repo_operations',
      { notify },
      'foreign_handoff:foreign_deploy_unsupported'
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-root',
        failure_class: '외부 PR 사람 처리 필요',
        reason: 'foreign_handoff:foreign_deploy_unsupported',
        next_action: '[세션에서 이어가기]'
      })
    ]);
  });

  test('announces a job-step terminal as post-merge 잡 실패', async () => {
    const notify = makeNotify();

    await terminalizeCleanupStep('post_merge_jobs', { notify });

    expect(notify.sent).toEqual([
      expect.objectContaining({
        failure_class: 'post-merge 잡 실패',
        reason: 'cleanup_failed:script_failed'
      })
    ]);
  });

  test.each([
    'base_containment',
    'branch_cleanup',
    'parent_close',
    'post_merge_cleanup'
  ])('announces a %s terminal as 정리 중단 (UI-gske §3.5)', async (step) => {
    const notify = makeNotify();

    await terminalizeCleanupStep(step, { notify });

    expect(notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-root',
        failure_class: '정리 중단',
        reason: 'cleanup_failed:script_failed',
        next_action: '[세션에서 이어가기] 또는 [정리 재시도]'
      })
    ]);
  });

  test('sends no second 정리 중단 when the terminal adopts the record announced under auto-merge OFF', async () => {
    const notify = makeNotify();
    const launchForBead = vi.fn(async () => ({ session: 'launched' }));
    /** @type {unknown} */
    let announced_at = null;

    const driven = await terminalizeCleanupStep(
      'branch_cleanup',
      { notify, failureConversation: { launchForBead } },
      'script_failed',
      (store) => {
        store.toggleAutoMerge(DRIVER_WS, {
          expected_revision: store.snapshot(DRIVER_WS).revision,
          on: false
        });
        createCleanupInterruptionAnnouncer({
          workspace: DRIVER_WS,
          store,
          notify,
          failureConversation: { launchForBead }
        }).announce('UI-root');
        announced_at = store.snapshot(DRIVER_WS).cleanup_failed['UI-root'].at;
        store.toggleAutoMerge(DRIVER_WS, {
          expected_revision: store.snapshot(DRIVER_WS).revision,
          on: true
        });
      }
    );
    await new Promise((resolve) => setImmediate(resolve));

    const queue = driven.store.snapshot(DRIVER_WS);
    expect(queue.cleanup_failed['UI-root'].at).toBe(announced_at);
    expect(queue.completion_intents['UI-root'].phase).toBe('needs_human');
    expect(notify.sent).toHaveLength(1);
    expect(launchForBead).toHaveBeenCalledTimes(1);
  });

  test('sends nothing for a stage outside the closed class list', async () => {
    const notify = makeNotify();

    const driven = await terminalizeCleanupStep('base_sync', { notify });

    expect(
      driven.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { failure_key: { stage: 'base_sync' } }
    });
    expect(notify.sent).toEqual([]);
  });

  test('does not resend when a re-click re-settles the same terminal', async () => {
    const notify = makeNotify();
    const driven = await terminalizeCleanupStep('repo_operations', { notify });

    // The re-click moves the terminal to `resumed_terminal`, which is where the
    // second pass has to look for the announcement it already made.
    driven.store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: driven.store.snapshot(DRIVER_WS).revision,
      entries: [
        { bead_id: 'UI-root', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });
    await driven.settleOnce();

    expect(notify.sent).toHaveLength(1);
  });

  /** A failure-conversation fake that records each automatic launch. */
  function makeConversation() {
    return {
      launchForBead: vi.fn(async () => ({
        session: 'launched',
        reason: null,
        tmux_session: 'bdui-inquiry',
        tmux_window: 'resolve-UI-root'
      }))
    };
  }

  /** Let the fire-and-forget launch-then-notify chain run to its end. */
  async function settleAnnouncements() {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  test('launches the conversation once and notifies once on a new terminal (UI-jbl1 §3.1)', async () => {
    const notify = makeNotify();
    const conversation = makeConversation();

    await terminalizeCleanupStep('repo_operations', {
      notify,
      failureConversation: conversation
    });
    await settleAnnouncements();

    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(conversation.launchForBead).toHaveBeenCalledWith({
      workspace: DRIVER_WS,
      repo: '/Users/me/GitHub/beads-ui',
      bead_id: 'UI-root'
    });
    expect(notify.sent).toEqual([
      expect.objectContaining({
        failure_class: '배포 실패',
        conversation: expect.objectContaining({
          session: 'launched',
          tmux_window: 'resolve-UI-root'
        })
      })
    ]);
  });

  test('launches nothing again when a re-click re-settles the same terminal', async () => {
    const notify = makeNotify();
    const conversation = makeConversation();
    const driven = await terminalizeCleanupStep('repo_operations', {
      notify,
      failureConversation: conversation
    });

    driven.store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: driven.store.snapshot(DRIVER_WS).revision,
      entries: [
        { bead_id: 'UI-root', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });
    await driven.settleOnce();
    await settleAnnouncements();

    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(notify.sent).toHaveLength(1);
  });

  test('launches nothing for a terminal a restarted driver observes again', async () => {
    const first = makeConversation();
    const driven = await terminalizeCleanupStep('repo_operations', {
      notify: makeNotify(),
      failureConversation: first
    });
    const restarted = makeConversation();
    const notify = makeNotify();
    const driver = actionDriver(driven.store, {
      notify,
      failureConversation: restarted
    });

    const current =
      driven.store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (action) {
      await driver.onAction('UI-root', action, current);
    }
    await settleAnnouncements();

    expect(restarted.launchForBead).not.toHaveBeenCalled();
    expect(notify.sent).toEqual([]);
  });

  test('opens a cleanup-stage terminal conversation once with its 정리 중단 push (UI-gske §3.5)', async () => {
    const notify = makeNotify();
    const conversation = makeConversation();

    await terminalizeCleanupStep('branch_cleanup', {
      notify,
      failureConversation: conversation
    });
    await settleAnnouncements();

    expect(conversation.launchForBead).toHaveBeenCalledExactlyOnceWith({
      workspace: DRIVER_WS,
      repo: '/Users/me/GitHub/beads-ui',
      bead_id: 'UI-root'
    });
    expect(notify.sent).toEqual([
      expect.objectContaining({
        failure_class: '정리 중단',
        conversation: expect.objectContaining({ session: 'launched' })
      })
    ]);
  });

  test('reopens nothing when a re-click re-settles a cleanup-stage terminal', async () => {
    const notify = makeNotify();
    const conversation = makeConversation();
    const driven = await terminalizeCleanupStep('branch_cleanup', {
      notify,
      failureConversation: conversation
    });

    driven.store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: driven.store.snapshot(DRIVER_WS).revision,
      entries: [
        { bead_id: 'UI-root', head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });
    await driven.settleOnce();
    await settleAnnouncements();

    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(notify.sent).toHaveLength(1);
  });

  test('reopens nothing for a cleanup-stage terminal after a store restart', async () => {
    const driven = await terminalizeCleanupStep('branch_cleanup', {
      notify: makeNotify(),
      failureConversation: makeConversation()
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-cleanup-restart-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    fs.writeFileSync(file, JSON.stringify(driven.store.snapshot(DRIVER_WS)));
    const restarted_store = createQueueStore({ filePathFor: () => file });
    const conversation = makeConversation();
    const notify = makeNotify();
    const driver = actionDriver(restarted_store, {
      notify,
      failureConversation: conversation
    });

    const current =
      restarted_store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (action) {
      await driver.onAction('UI-root', action, current);
    }
    await settleAnnouncements();

    expect(current.phase).toBe('needs_human');
    expect(conversation.launchForBead).not.toHaveBeenCalled();
    expect(notify.sent).toEqual([]);
  });

  test('sends only the notification with the fallback line while the switch is off', async () => {
    /** @type {string[]} */
    const messages = [];
    const resolve = vi.fn();
    const driven = await terminalizeCleanupStep('post_merge_jobs', {
      notify: createNotifier({
        getConfig: () => ({
          worker_notify: { enabled: true, cmd: ['discord'] }
        }),
        spawnImpl: (
          /** @type {string} */ _cmd,
          /** @type {string[]} */ args
        ) => {
          messages.push(String(args.at(-1)));
          return { on() {}, unref() {} };
        }
      }),
      failureConversation: createFailureConversationLauncher({
        resolveSession: /** @type {any} */ ({ resolve }),
        snapshot: () => ({}),
        getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
        autoLaunchEnabled: () => false,
        log: () => {}
      })
    });
    await settleAnnouncements();

    expect(
      driven.store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase
    ).toBe('needs_human');
    expect(resolve).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0].split('\n')[0]).toBe(
      '🤖 🙋 확인 필요 · post-merge 잡 실패 — UI-root'
    );
    expect(messages[0]).toContain('대화를 열지 못함 — [세션에서 이어가기]');
  });

  test('terminalizes normally when the notifier throws', async () => {
    const notify = {
      needsHuman: vi.fn(() => {
        throw new Error('notifier broken');
      })
    };

    const driven = await terminalizeCleanupStep('repo_operations', { notify });

    expect(
      driven.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'cleanup_failed:script_failed' }
    });
  });
});

describe('영수증 보류의 해소 가능성 분류 (UI-jxs3 §4)', () => {
  /**
   * A gate that refuses on one receipt hold code, with the violation detail the
   * production chain now carries.
   *
   * @param {string} code
   * @param {string} [detail]
   */
  function receiptHoldGate(code, detail = 'impl_entry (absent) -> user@abc') {
    return redGate({
      verdict: {
        enabled: false,
        tier: 'receipt',
        reason: `receipt_unbacked:${code}`
      },
      evidence: { receipt: { codes: [code], details: [detail] } }
    });
  }

  /**
   * @param {string} code
   * @param {string} [detail]
   */
  async function settleReceiptHold(code, detail) {
    const store = seededCompletionStore();
    const notify = {
      sent: /** @type {any[]} */ ([]),
      needsHuman: vi.fn(async (/** @type {any} */ input) => {
        notify.sent.push(input);
      })
    };
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) },
      notify,
      prActions: {
        completionGate: vi.fn(async () => receiptHoldGate(code, detail))
      }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('receipt hold action missing');
    }
    await driver.onAction('UI-root', action, current);
    await driver.commentsIdle();

    return {
      fact,
      notify,
      intent: store.snapshot(DRIVER_WS).completion_intents['UI-root']
    };
  }

  test('launches the merge-gate hold conversation once (UI-jbl1 §3.1)', async () => {
    const store = seededCompletionStore();
    const launchForBead = vi.fn(async () => ({
      session: 'launched',
      reason: null,
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-UI-root'
    }));
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) },
      notify: { needsHuman: vi.fn(async () => {}) },
      failureConversation: { launchForBead },
      prActions: {
        completionGate: vi.fn(async () => receiptHoldGate('approval_forged'))
      }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('receipt hold action missing');
    }

    await driver.onAction('UI-root', action, current);
    await driver.commentsIdle();

    expect(launchForBead).toHaveBeenCalledTimes(1);
    expect(launchForBead).toHaveBeenCalledWith(
      expect.objectContaining({ bead_id: 'UI-root' })
    );
  });

  test.each(['approval_forged', 'dispatch_forged', 'mode_authority_forged'])(
    'terminalizes %s without waiting for an observation nobody makes',
    async (code) => {
      const settled = await settleReceiptHold(code);

      expect(settled.intent.phase).toBe('needs_human');
      expect(settled.intent.auto_resolution).toBeNull();
      expect(settled.intent.terminal_reason?.reason).toBe(
        `receipt_unresolvable:${code}`
      );
    }
  );

  test.each([
    'unit_plan_mismatch',
    'non_ancestor',
    'ancestry_probe_error',
    'probe_error'
  ])('parks %s in the metadata watch as before', async (code) => {
    const settled = await settleReceiptHold(code);

    expect(settled.intent.phase).toBe('waiting_metadata');
    expect(settled.intent.auto_resolution).toMatchObject({
      class: 'metadata_watch',
      origin_reason: `receipt_unbacked:${code}`
    });
  });

  test('records the moved key as the terminal evidence and a bound failure key', async () => {
    const settled = await settleReceiptHold(
      'approval_forged',
      'impl_entry (absent) -> user@deadbeef'
    );

    expect(settled.intent.terminal_reason).toMatchObject({
      reason: 'receipt_unresolvable:approval_forged',
      evidence: 'impl_entry (absent) -> user@deadbeef',
      failure_key: {
        stage: 'merge_gate',
        reason: 'receipt_unbacked:approval_forged'
      }
    });
  });

  test('leaves the gate reason string untouched', async () => {
    const settled = await settleReceiptHold('approval_forged');

    expect(settled.fact.gated.verdict.reason).toBe(
      'receipt_unbacked:approval_forged'
    );
  });

  test('falls back to the reason when no violation detail travelled', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) },
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            verdict: {
              enabled: false,
              tier: 'receipt',
              reason: 'receipt_unbacked:dispatch_forged'
            },
            evidence: {}
          })
        )
      }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);

    expect(fact.evidence).toBe('receipt_unbacked:dispatch_forged');
  });

  test('announces the merge gate terminal with its own two exits', async () => {
    const settled = await settleReceiptHold('approval_forged');

    expect(settled.notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-root',
        failure_class: '머지 게이트 보류',
        reason: 'receipt_unresolvable:approval_forged',
        next_action: '[머지] 재클릭 또는 [세션에서 이어가기]'
      })
    ]);
  });

  test('sends nothing for a receipt hold that stayed resolvable', async () => {
    const settled = await settleReceiptHold('non_ancestor');

    expect(settled.notify.sent).toEqual([]);
  });

  test('registers receipt_unresolvable as its own needs_human family', () => {
    expect(NEEDS_HUMAN_FAMILIES).toContain('receipt_unresolvable');
  });

  test('folds an already-familied receipt reason to itself', () => {
    const once = foldNeedsHumanReason('receipt_unresolvable:approval_forged');

    expect(once).toBe('receipt_unresolvable:approval_forged');
    expect(foldNeedsHumanReason(once)).toBe(once);
  });
});

describe('머지 기록 실패의 원인 필드 (UI-jxs3 §6.1)', () => {
  /** A gate green enough to reach the merge_subject action. */
  function greenGate() {
    return redGate({
      verdict: { enabled: true, tier: 'eligible', reason: null },
      evidence: {}
    });
  }

  /**
   * @param {ReturnType<typeof seededCompletionStore>} store
   * @param {Record<string, any>} patch
   */
  function storeWith(store, patch) {
    return /** @type {any} */ (
      new Proxy(store, {
        get: (target, key) =>
          Object.hasOwn(patch, key)
            ? patch[/** @type {string} */ (key)]
            : Reflect.get(target, key)
      })
    );
  }

  /**
   * @param {Record<string, any>} patch
   * @param {(intent: any) => any} [asAction] - Rewrites the intent handed to
   * `onAction`, which is how the pin branch is reached: it runs only when the
   * recorded subject differs from the one the gate just read.
   */
  async function settleMerge(patch, asAction = (value) => value) {
    const store = seededCompletionStore();
    const driver = actionDriver(storeWith(store, patch), {
      bd: { comment: vi.fn(commentSpy()) },
      prActions: { completionGate: vi.fn(async () => greenGate()) }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('merge action missing');
    }
    await driver.onAction('UI-root', action, asAction(current));
    await driver.commentsIdle();

    return store.snapshot(DRIVER_WS).completion_intents['UI-root'];
  }

  test('carries the pin conflict as the failure evidence', async () => {
    // The pin only runs when the gate read a subject the intent has not
    // recorded yet, so this fixture moves the head.
    const settled = await settleMerge(
      { setCompletionSubject: () => ({ ok: false, conflict: true }) },
      (current) => ({
        ...current,
        subject: { ...current.subject, head_sha: 'd'.repeat(40) }
      })
    );

    expect(settled.terminal_reason).toMatchObject({
      reason: 'internal_record_failed:merge_subject_pin_failed',
      failure_key: { stage: 'merge_subject', reason: 'merge_ready' }
    });
    expect(settled.terminal_reason?.evidence).toContain(
      'setCompletionSubject conflict=true'
    );
  });

  test('carries the prerecord conflict as the failure evidence', async () => {
    const settled = await settleMerge({
      prepareCompletionOp: () => ({ ok: false, conflict: true })
    });

    expect(settled.terminal_reason).toMatchObject({
      reason: 'internal_record_failed:merge_prerecord_failed',
      failure_key: { stage: 'merge_subject' }
    });
    expect(settled.terminal_reason?.evidence).toContain(
      'prepareCompletionOp conflict=true'
    );
  });
});

describe('worker/completion-intent pre-merge foreign_handoff gate (UI-gsba §3.2)', () => {
  /**
   * Settle one gate refusal that names a foreign handoff cause.
   *
   * @param {string} reason
   */
  async function settleForeignGate(reason) {
    const store = seededCompletionStore();
    const notify = {
      sent: /** @type {any[]} */ ([]),
      needsHuman: vi.fn(async (/** @type {any} */ input) => {
        notify.sent.push(input);
      })
    };
    const launchForBead = vi.fn(async () => null);
    const driver = actionDriver(store, {
      bd: { comment: vi.fn(commentSpy()) },
      notify,
      failureConversation: { launchForBead },
      prActions: { completionGate: vi.fn(async () => ({ ok: false, reason })) }
    });
    const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];

    const fact = await driver.observe('UI-root', current);
    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact
    });
    if (!action) {
      throw new Error('foreign gate action missing');
    }
    await driver.onAction('UI-root', action, current);
    await driver.commentsIdle();

    return {
      notify,
      launchForBead,
      intent: store.snapshot(DRIVER_WS).completion_intents['UI-root']
    };
  }

  test('terminalizes a gate foreign_handoff refusal under that reason', async () => {
    const settled = await settleForeignGate(
      'foreign_handoff:foreign_pr_base_mismatch'
    );

    expect(settled.intent.phase).toBe('needs_human');
    expect(settled.intent.terminal_reason?.reason).toBe(
      'foreign_handoff:foreign_pr_base_mismatch'
    );
  });

  test('sends no needs_human push for a gate foreign_handoff refusal', async () => {
    const settled = await settleForeignGate(
      'foreign_handoff:foreign_pr_base_mismatch'
    );

    expect(settled.notify.sent).toEqual([]);
  });

  test('launches no failure conversation for a gate foreign_handoff refusal', async () => {
    const settled = await settleForeignGate(
      'foreign_handoff:foreign_conflict_needs_human'
    );

    expect(settled.launchForBead).not.toHaveBeenCalled();
  });
});

describe('worker/completion-intent foreign_handoff class (UI-k467 §3.7)', () => {
  test('labels the foreign_handoff stage with the contract notify_label', () => {
    const label = NEEDS_HUMAN_NOTIFY_CLASSES.foreign_handoff;

    expect(label).toBe('외부 PR 사람 처리 필요');
  });

  test('names only the session continuation as the foreign_handoff exit', () => {
    const next = needsHumanNextAction('foreign_handoff');

    expect(next).toBe('[세션에서 이어가기]');
  });

  test('keeps the merge-gate exits apart from the foreign handoff ones', () => {
    const next = needsHumanNextAction('merge_gate');

    expect(next).toBe('[머지] 재클릭 또는 [세션에서 이어가기]');
  });
});

describe('정리 중단 announcer (UI-gske §3.5)', () => {
  /**
   * A store holding one `pr_wait` Bead with no completion intent.
   *
   * @param {string} [file]
   */
  function undrivenStore(file) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-interruption-'));
    tmp_dirs.push(dir);
    const store = createQueueStore({
      filePathFor: () => file ?? path.join(dir, 'queue.json')
    });
    if (file) {
      return store;
    }
    store.appendAttempt(DRIVER_WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-root',
        bead_id: 'UI-root',
        repo: DRIVER_WS,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude'
      }
    });
    store.moveToPrWait(DRIVER_WS, {
      bead_id: 'UI-root',
      attempt_id: 'att-root',
      patch: { status: 'done', finished_at: 1 }
    });
    return store;
  }

  /**
   * @param {ReturnType<typeof undrivenStore>} store
   * @param {string} reason
   */
  function recordBranchStop(store, reason) {
    store.recordCleanupFailure(DRIVER_WS, {
      bead_id: 'UI-root',
      step: 'branch_cleanup',
      reason,
      summary: 'branch -D failed',
      retryable: true,
      retry_count: 0,
      next_retry_at: 61_000
    });
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {{ failureConversation?: any }} [overrides]
   */
  function announcerOver(store, overrides = {}) {
    /** @type {any[]} */
    const sent = [];
    const conversation = {
      launchForBead: vi.fn(async () => ({ session: 'launched' }))
    };
    const announcer = createCleanupInterruptionAnnouncer({
      workspace: DRIVER_WS,
      repo: '/Users/me/GitHub/beads-ui',
      store,
      notify: {
        needsHuman: vi.fn(async (/** @type {any} */ input) => {
          sent.push(input);
        })
      },
      failureConversation: conversation,
      prUrlOf: () => 'https://github.com/o/r/pull/1',
      ...overrides
    });
    return { announcer, sent, conversation };
  }

  /** Let the fire-and-forget launch-then-notify chain run to its end. */
  async function settleAnnouncements() {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  test('announces an undriven stop with a scheduled retry once as 정리 중단', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'local_branch_delete_failed');
    const { announcer, sent, conversation } = announcerOver(store);

    const claimed = announcer.announce('UI-root');
    await settleAnnouncements();

    expect(claimed).toBe(true);
    expect(conversation.launchForBead).toHaveBeenCalledExactlyOnceWith({
      workspace: DRIVER_WS,
      repo: '/Users/me/GitHub/beads-ui',
      bead_id: 'UI-root',
      cleanup_at: store.snapshot(DRIVER_WS).cleanup_failed['UI-root'].at
    });
    expect(sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-root',
        failure_class: '정리 중단',
        reason: 'local_branch_delete_failed',
        reason_detail: 'branch -D failed',
        next_action: '[세션에서 이어가기] 또는 [정리 재시도]',
        conversation: { session: 'launched' },
        pr_url: 'https://github.com/o/r/pull/1',
        repo: '/Users/me/GitHub/beads-ui'
      })
    ]);
  });

  test('leaves a stop on a held verify to the notice of its operation', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'seat_wait_expired');
    const { announcer, sent, conversation } = announcerOver(store);

    const claimed = announcer.announce('UI-root');
    await settleAnnouncements();

    expect(claimed).toBe(false);
    expect(sent).toEqual([]);
    expect(conversation.launchForBead).not.toHaveBeenCalled();
  });

  test('marks the record before the conversation launches', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'local_branch_delete_failed');
    /** @type {unknown} */
    let mark_at_launch;
    const { announcer } = announcerOver(store, {
      failureConversation: {
        launchForBead: vi.fn(async () => {
          mark_at_launch =
            store.snapshot(DRIVER_WS).cleanup_failed['UI-root']
              .interruption_notified_at;
          return { session: 'launched' };
        })
      }
    });

    announcer.announce('UI-root');
    await settleAnnouncements();

    expect(typeof mark_at_launch).toBe('number');
  });

  test('sends nothing when the same record is observed again', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'local_branch_delete_failed');
    const { announcer, sent, conversation } = announcerOver(store);
    announcer.announce('UI-root');

    const again = announcer.announce('UI-root');
    await settleAnnouncements();

    expect(again).toBe(false);
    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });

  test('sends nothing for an announced record after a store restart', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'local_branch_delete_failed');
    announcerOver(store).announcer.announce('UI-root');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-interruption-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    fs.writeFileSync(file, JSON.stringify(store.snapshot(DRIVER_WS)));
    const restarted_store = undrivenStore(file);
    const { announcer, sent, conversation } = announcerOver(restarted_store);

    const claimed = announcer.announce('UI-root');
    await settleAnnouncements();

    expect(claimed).toBe(false);
    expect(conversation.launchForBead).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  test('announces the next record of the same step as a new failure', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'local_branch_delete_failed');
    const { announcer, sent } = announcerOver(store);
    announcer.announce('UI-root');
    recordBranchStop(store, 'local_branch_delete_failed');

    const claimed = announcer.announce('UI-root');
    await settleAnnouncements();

    expect(claimed).toBe(true);
    expect(sent).toHaveLength(2);
  });

  test('leaves a stop a completion intent drives to the completion terminal', async () => {
    const store = seededCompletionStore();
    recordBranchStop(store, 'local_branch_delete_failed');
    const { announcer, sent, conversation } = announcerOver(store);

    const claimed = announcer.announce('UI-root');
    await settleAnnouncements();

    expect(claimed).toBe(false);
    expect(conversation.launchForBead).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(
      store.snapshot(DRIVER_WS).cleanup_failed['UI-root']
    ).not.toHaveProperty('interruption_notified_at');
  });

  test('announces a stop whose intent auto-merge OFF no longer drives', async () => {
    const store = seededCompletionStore();
    store.toggleAutoMerge(DRIVER_WS, {
      expected_revision: store.snapshot(DRIVER_WS).revision,
      on: false
    });
    recordBranchStop(store, 'local_branch_delete_failed');
    const { announcer, sent } = announcerOver(store);

    announcer.announce('UI-root');
    await settleAnnouncements();

    expect(sent).toEqual([
      expect.objectContaining({ failure_class: '정리 중단' })
    ]);
  });

  test('opens the conversation on a newer stop than the needs_human terminal', async () => {
    const store = seededCompletionStore();
    terminalizeResolutionTimeout(store);
    recordBranchStop(store, 'local_branch_delete_failed');
    const resolve = vi.fn(async () => ({ session: 'launched' }));
    const { announcer } = announcerOver(store, {
      failureConversation: createFailureConversationLauncher({
        resolveSession: /** @type {any} */ ({ resolve }),
        snapshot: (workspace) => store.snapshot(workspace),
        getConfig: () => ({ worker_direction_inquiry: { enabled: true } }),
        autoLaunchEnabled: () => true,
        log: () => {}
      })
    });

    announcer.announce('UI-root');
    await settleAnnouncements();

    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'needs_human'
    );
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        failure: expect.objectContaining({
          failure_class: '정리 중단',
          stage: 'branch_cleanup',
          reason: 'local_branch_delete_failed'
        })
      })
    );
  });

  test('leaves an external-PR handoff stop to its own announcer', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'foreign_handoff:foreign_deploy_unsupported');
    const { announcer, sent, conversation } = announcerOver(store);

    const claimed = announcer.announce('UI-root');
    await settleAnnouncements();

    expect(claimed).toBe(false);
    expect(conversation.launchForBead).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  test('sends the push without a session while the shared switch is off', async () => {
    const store = undrivenStore();
    recordBranchStop(store, 'local_branch_delete_failed');
    const resolve = vi.fn();
    const { announcer, sent } = announcerOver(store, {
      failureConversation: createFailureConversationLauncher({
        resolveSession: /** @type {any} */ ({ resolve }),
        snapshot: () => ({}),
        getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
        autoLaunchEnabled: () => false,
        log: () => {}
      })
    });

    announcer.announce('UI-root');
    await settleAnnouncements();

    expect(resolve).not.toHaveBeenCalled();
    expect(sent).toEqual([
      expect.objectContaining({
        failure_class: '정리 중단',
        conversation: expect.objectContaining({
          session: 'not_launched',
          reason: 'disabled'
        })
      })
    ]);
  });
});

describe('red-base follow-up wait (UI-ty6k)', () => {
  const RED_HEAD = 'a'.repeat(40);
  const RED_BASE = 'b'.repeat(40);
  const MOVED_BASE = 'c'.repeat(40);
  const NEW_HEAD = 'd'.repeat(40);
  const LIMIT_MS = 48 * 60 * 60 * 1000;
  const PR_URL = 'https://github.com/o/r/pull/1';

  afterEach(() => {
    __resetWorkerRuntimeForTest();
  });

  /**
   * A failed pre-merge verify whose same-candidate retry already re-ran.
   *
   * @param {Record<string, any>} [patch]
   */
  function failedVerifyOperation(patch = {}) {
    const failure = {
      code: 'script_failed',
      fingerprint: 'f'.repeat(64),
      detail: '',
      interrupted: false,
      summary: 'build failed'
    };
    return {
      schema: 1,
      repo_id: DRIVER_WS,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-root', merged_sha: RED_HEAD }],
      effective_base_sha: RED_BASE,
      target_base: 'main',
      target_sha: RED_HEAD,
      target_tree: 'e'.repeat(40),
      verify_head_sha: RED_HEAD,
      verify_head_shas: [RED_HEAD],
      deploy_worktree: null,
      script_object_type: 'blob',
      script_path: 'repo-ops/script/verify',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      state: 'failed',
      attempt_id: 'verify-one:1',
      requested_at: 1,
      started_at: 2,
      finished_at: 3,
      process_identity: null,
      log_path: '/logs/verify-one.log',
      log_digest: null,
      exit_code: 1,
      signal: null,
      failure,
      retry: {
        first_failure: failure,
        first_fingerprint: failure.fingerprint,
        first_failed_at: 2,
        consumed_key: ['verify-one:1', RED_HEAD, 'blob'],
        absorbed: null,
        outcome: 'consumed',
        blocked_reason: null
      },
      superseded_by: null,
      source: 'automatic',
      manual_run_id: null,
      dismissed: null,
      ...patch
    };
  }

  /**
   * A durable queue file holding the seeded root intent and its operations.
   *
   * @param {Record<string, any>} snapshot
   * @returns {string}
   */
  function queueFile(snapshot) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-followup-'));
    tmp_dirs.push(dir);
    const file = path.join(dir, 'queue.json');
    fs.writeFileSync(file, JSON.stringify(snapshot));
    return file;
  }

  /**
   * @param {{ operations?: Record<string, any>, issues?: Record<string, any>, baseVerdict?: any, store?: ReturnType<typeof createQueueStore>, repo?: string, verifyRepair?: any }} [options]
   */
  function waitHarness(options = {}) {
    const store =
      options.store ||
      createQueueStore({
        now: () => 102,
        filePathFor: () =>
          queueFile({
            ...seededCompletionStore().snapshot(DRIVER_WS),
            repo_operations: options.operations || {
              'verify-one': failedVerifyOperation()
            }
          })
      });
    /** @type {Record<string, any>} */
    const issues = {
      'UI-root': {
        id: 'UI-root',
        status: 'in_progress',
        metadata: { base_red_followup: 'UI-fix1' }
      },
      'UI-fix1': { id: 'UI-fix1', status: 'open', metadata: {} },
      ...options.issues
    };
    const findIssue = vi.fn(async (/** @type {string} */ id) => {
      const issue = issues[id];
      if (issue instanceof Error) {
        throw issue;
      }
      return issue ?? null;
    });
    const comment = vi.fn(commentSpy());
    const hold = vi.fn(async () => {});
    const needsHuman = vi.fn(async () => {});
    const append = vi.fn();
    const conversation = {
      launchForBead: vi.fn(async () => ({ session: 'launched' }))
    };
    const completionGate = vi.fn(async () => holdGate());
    const startCompletionBaseVerify = vi.fn(async () => ({
      ok: true,
      operation_id: 'base-op',
      timeout_ms: 1000
    }));
    const awaitCompletionBaseVerify = vi.fn(async () =>
      Object.hasOwn(options, 'baseVerdict')
        ? options.baseVerdict
        : {
            operation_id: 'base-op',
            state: 'failed',
            reason: 'script_failed'
          }
    );
    const resolveBase = vi.fn(async () => ({
      ok: true,
      base: 'main',
      base_oid: RED_BASE
    }));
    const clock = { now: 100, generation: 1 };
    const observeConflict = vi.fn(
      async (
        /** @type {string} */ _id,
        /** @type {string} */ url,
        /** @type {string} */ head_sha
      ) => ({
        state: 'OPEN',
        url,
        head_sha,
        number: Number(url.split('/').at(-1)),
        base_ref: 'main',
        base_sha: MOVED_BASE,
        is_cross_repository: false
      })
    );
    const gitRun = vi.fn(
      /** @type {(args:string[], options:{timeout_ms?:number})=>Promise<{code:number,stderr:string,stdout:string}>} */ (
        async (args) => ({
          code: 0,
          stderr: '',
          stdout:
            args[0] === 'show'
              ? '[verify]\nscript = "repo-ops/script/verify"'
              : args[0] === 'ls-tree'
                ? `100755 blob ${'d'.repeat(40)}\t${args.at(-1)}`
                : ''
        })
      )
    );
    const driver = actionDriver(store, {
      prActions: {
        completionGate,
        observeConflict,
        startCompletionBaseVerify,
        awaitCompletionBaseVerify
      },
      gitRun,
      bd: {
        comment,
        findIssue,
        readIssue: async (/** @type {string} */ id) => issues[id],
        scanBeads: async () => ({
          generation: clock.generation,
          statuses: Object.fromEntries(
            Object.entries(issues).map(([id, row]) => [id, row.status])
          )
        }),
        listDeps: async (/** @type {string} */ id) => issues[id]?.dependencies
      },
      notify: { hold, needsHuman },
      timeline: { append },
      failureConversation: conversation,
      resolveBase,
      verifyRepair: options.verifyRepair,
      now: () => clock.now,
      ...(options.repo ? { repo: options.repo } : {})
    });
    return {
      store,
      driver,
      issues,
      observeConflict,
      gitRun,
      findIssue,
      comment,
      hold,
      needsHuman,
      append,
      conversation,
      completionGate,
      startCompletionBaseVerify,
      awaitCompletionBaseVerify,
      resolveBase,
      clock
    };
  }

  /** Let fire-and-forget pushes and launches run to their end. */
  async function settle() {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /**
   * @param {ReturnType<typeof waitHarness>} h
   */
  function rootIntent(h) {
    return h.store.snapshot(DRIVER_WS).completion_intents['UI-root'];
  }

  /**
   * A coordinator over the harness store whose only effects are the driver's.
   *
   * @param {ReturnType<typeof waitHarness>} h
   */
  function coordinatorOver(h) {
    return createCompletionIntentCoordinator({
      workspace: DRIVER_WS,
      store: h.store,
      observe: h.driver.observe,
      onAction: h.driver.onAction,
      now: () => h.clock.now
    });
  }

  /**
   * The harness store re-read from its own file by a fresh store instance.
   *
   * @param {ReturnType<typeof waitHarness>} h
   */
  function restartedStore(h) {
    const file = queueFile(h.store.snapshot(DRIVER_WS));
    return createQueueStore({ filePathFor: () => file, now: () => 102 });
  }

  const FIX_SHA = '1'.repeat(40);

  /**
   * Two independently registered PR failures sharing one base-only run.
   *
   * @param {string} bead_id
   * @param {string} head_sha
   * @param {number} number
   * @param {string} operation_id
   * @param {string} repair
   */
  function registeredFailure(bead_id, head_sha, number, operation_id, repair) {
    const failure = {
      ...failedVerifyOperation().failure,
      summary: 'FAIL regression',
      evidence_confirmed: true
    };
    const operation = failedVerifyOperation({
      verify_stage: 'pre_merge',
      failure,
      retry: { ...failedVerifyOperation().retry, first_failure: failure },
      target_sha: head_sha,
      verify_head_sha: head_sha,
      verify_head_shas: [head_sha],
      subjects: [{ bead_id, merged_sha: head_sha }],
      pr_verifications: {
        [bead_id]: {
          head_sha,
          pr_number: number,
          pr_url: `https://github.com/o/r/pull/${number}`,
          at: 1,
          reason: 'initial',
          base_changed: false
        }
      }
    });
    const key = classifyOperationRecovery({
      operation,
      policy_supported: true,
      classify: workRecoveryClassification
    })?.handoff_key;
    const issue = {
      id: repair,
      status: 'open',
      issue_type: 'bug',
      description: repairHandoffDescription({ operation_id, operation }),
      dependencies: [{ id: bead_id, dependency_type: 'discovered-from' }],
      metadata: /** @type {Record<string, any>} */ ({
        route: 'quick_fix',
        repair_of: operation_id,
        repair_key: key,
        worker_created_from: bead_id
      })
    };
    const receipt = `worker@${judgeQuickFixHandoff(issue)?.digest}`;
    issue.metadata.quick_fix_review = receipt;
    const recovery = {
      classification: 'local_code_defect',
      disposition: 'repair',
      reason: null,
      code_defect: true,
      policy_supported: true,
      prover: 'deterministic_owned_script_failure',
      handoff: {
        key,
        state: 'bead_recorded',
        handoff_bead_id: repair,
        reserved_at: 4,
        recorded_at: 5,
        error: null,
        placement: {
          route: 'quick_fix',
          receipt,
          lane: 'parallel',
          placed_at: 6
        }
      }
    };
    return { operation: { ...operation, recovery }, issue };
  }

  /**
   * @param {(snapshot:any,issues:Record<string,any>) => void} [change]
   * @param {boolean} [shared]
   */
  async function sameFailureWaits(change, shared = false) {
    const first = registeredFailure(
      'UI-first',
      NEW_HEAD,
      2,
      'verify-first',
      'UI-fixed'
    );
    const second = registeredFailure(
      'UI-root',
      RED_HEAD,
      1,
      'verify-one',
      'UI-copy'
    );
    if (shared) {
      Object.assign(second.operation.recovery.handoff, {
        handoff_bead_id: first.issue.id,
        state: 'reused',
        placement: first.operation.recovery.handoff.placement
      });
    }
    const h = waitHarness({
      operations: {
        'verify-one': second.operation,
        'verify-first': first.operation,
        'base-op': {
          ...first.operation,
          target: 'base_only',
          recovery: null,
          pr_verifications: undefined,
          target_sha: RED_BASE,
          verify_head_sha: RED_BASE,
          verify_head_shas: [RED_BASE],
          subjects: [{ bead_id: 'UI-first', merged_sha: RED_BASE }]
        }
      },
      issues: {
        'UI-first': { id: 'UI-first', status: 'resolved', metadata: {} },
        'UI-root': { id: 'UI-root', status: 'resolved', metadata: {} },
        'UI-copy': second.issue,
        'UI-fixed': first.issue
      }
    });
    await driveOnce(h.store, h.driver);
    const snapshot = h.store.snapshot(DRIVER_WS, { copy: true });
    const original = structuredClone(snapshot.completion_intents['UI-root']);
    const first_url = 'https://github.com/o/r/pull/2';
    original.subject = {
      ...original.subject,
      bead_id: 'UI-first',
      head_sha: NEW_HEAD,
      pr_url: first_url
    };
    Object.assign(original.auto_resolution?.op ?? {}, {
      operation_id: 'verify-first',
      head_sha: NEW_HEAD
    });
    Object.assign(original.followup_wait ?? {}, {
      links: ['UI-fixed'],
      head_sha: NEW_HEAD
    });
    original.followup_waits = [{ pr_url: first_url, head_sha: NEW_HEAD }];
    snapshot.completion_intents = {
      'UI-first': original,
      ...snapshot.completion_intents
    };
    snapshot.pr_wait.push({ ...snapshot.pr_wait[0], bead_id: 'UI-first' });
    if (!shared) {
      snapshot.queue.push({ ...snapshot.pr_wait[0], bead_id: 'UI-copy' });
    }
    first.issue.status = 'closed';
    Object.assign(first.issue.metadata, {
      impl_review: `opus@${FIX_SHA}`,
      exec_receipt: `main:quick_fix_default@${FIX_SHA}`,
      quick_fix_review: 'self@123456789abc'
    });
    change?.(snapshot, h.issues);
    const file = queueFile(snapshot);
    const restored = waitHarness({
      store: createQueueStore({ filePathFor: () => file, now: () => 102 }),
      issues: h.issues
    });
    restored.resolveBase.mockResolvedValue({
      ok: true,
      base: 'main',
      base_oid: MOVED_BASE
    });
    return restored;
  }

  test('returns each PR for verification once when their shared repair lands', async () => {
    const h = await sameFailureWaits(undefined, true);

    await Promise.all([h.driver.onIssuesChanged(), h.driver.onIssuesChanged()]);
    const saved = restartedStore(h).snapshot(DRIVER_WS);

    expect(saved.merge_queue.map((row) => row.bead_id)).toEqual([
      'UI-first',
      'UI-root'
    ]);
    for (const [id, head_sha] of [
      ['UI-first', NEW_HEAD],
      ['UI-root', RED_HEAD]
    ]) {
      expect(saved.completion_intents[id]).toMatchObject({
        phase: 'gating',
        subject: { base_sha: MOVED_BASE, head_sha },
        followup_wait: { links: ['UI-fixed'], outcome: 'base_moved' }
      });
    }
  });

  test('returns both the direct and untouched duplicate wait once for a landed repair', async () => {
    const h = await sameFailureWaits();
    const before = h.store.snapshot(DRIVER_WS).queue;

    await Promise.all([h.driver.onIssuesChanged(), h.driver.onIssuesChanged()]);
    const saved = restartedStore(h).snapshot(DRIVER_WS);

    expect(saved.merge_queue.map((row) => row.bead_id)).toEqual([
      'UI-first',
      'UI-root'
    ]);
    expect(saved.completion_intents['UI-root']).toMatchObject({
      phase: 'gating',
      subject: { base_sha: MOVED_BASE },
      followup_wait: { links: ['UI-copy'], outcome: 'base_moved' }
    });
    expect(saved.queue).toEqual(before);
    expect(h.resolveBase).toHaveBeenCalledTimes(1);
    expect(h.issues['UI-copy'].status).toBe('open');
    expect(
      h.gitRun.mock.calls.every(([, options]) => Number(options.timeout_ms) > 0)
    ).toBe(true);
  });

  test('checks a changed duplicate again after the remote PR read', async () => {
    const h = await sameFailureWaits();
    const observe = h.observeConflict.getMockImplementation();
    h.observeConflict.mockImplementation(async (id, url, head) => {
      if (id === 'UI-root') {
        h.issues['UI-copy'].comment_count = 1;
      }
      return /** @type {NonNullable<typeof observe>} */ (observe)(
        id,
        url,
        head
      );
    });

    await h.driver.onIssuesChanged();

    expect(rootIntent(h).phase).toBe('waiting_followup');
  });

  test('verifies and merges both returned PRs in order as the first merge advances the base', async () => {
    const h = await sameFailureWaits((snapshot) => {
      for (const row of snapshot.pr_wait) {
        row.pr_url = snapshot.completion_intents[row.bead_id].subject.pr_url;
        row.head_ref = row.bead_id;
      }
    });
    await h.driver.onIssuesChanged();
    const store = restartedStore(h);
    const next = '4'.repeat(40);
    let tip = MOVED_BASE;
    const resolveBase = async () => ({ ok: true, base: 'main', base_oid: tip });
    const gh = {
      prDetail: async (
        /** @type {string} */ _repo,
        /** @type {number} */ number
      ) => ({
        state: 'ok',
        data: {
          state: 'OPEN',
          number,
          url: `https://github.com/o/r/pull/${number}`,
          head_sha: number === 2 ? NEW_HEAD : RED_HEAD,
          head_ref: number === 2 ? 'UI-first' : 'UI-root',
          base_ref: 'main',
          is_cross_repository: false,
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          merged_sha: null
        }
      })
    };
    const read = h.gitRun.getMockImplementation();
    h.gitRun.mockImplementation(async (args, opts) =>
      args[0] === 'ls-tree' && args[1] === next
        ? {
            code: 0,
            stdout: `100755 blob ${'5'.repeat(40)}\t${args.at(-1)}`,
            stderr: ''
          }
        : /** @type {NonNullable<typeof read>} */ (read)(args, opts)
    );
    /** @type {string[][]} */
    const runs = [];
    const operations = createRepoOperationCoordinator({
      workspace: DRIVER_WS,
      repo: DRIVER_WS,
      store,
      locks: createLockManager(),
      now: () => 102,
      fs: /** @type {never} */ ({
        realpathSync: (/** @type {string} */ value) => value
      }),
      gh,
      gitRun: /** @type {never} */ (h.gitRun),
      resolveBase: /** @type {never} */ (resolveBase),
      readDeployIssue: async (id) => h.issues[id],
      runner: /** @type {never} */ ({
        start: (/** @type {any} */ input) => {
          const op =
            store.snapshot(DRIVER_WS).repo_operations[input.operation_id];
          runs.push([input.bead_id, op.effective_base_sha, op.script_blob_sha]);
          return {
            ok: true,
            process_identity: { pid: 1, pgid: 1, started_at: 103 },
            log_path: '/logs/recheck.log'
          };
        },
        readMarker: () => ({ exit_code: 0, signal: null }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }),
      verifyCheckout: {
        materialize: async () => ({
          ok: true,
          path: DRIVER_WS,
          tree_sha: '2'.repeat(40)
        }),
        verify: async () => ({ ok: true }),
        cleanup: async () => {}
      },
      transition: /** @type {never} */ ({
        reclaim: () => {},
        materialize: async () => ({ ok: true, path: '/logs/verify' })
      })
    });
    const prActions = createPrActions(
      /** @type {never} */ ({
        workspace: DRIVER_WS,
        repo: DRIVER_WS,
        store,
        gh,
        resolveBase,
        gitRun: h.gitRun,
        observations: createPrObservationStore(),
        repoOperations: operations,
        bd: { readIssue: async () => ({ metadata: { route: 'quick_fix' } }) }
      })
    );
    const driver = actionDriver(store, {
      prActions,
      resolveBase,
      gitRun: h.gitRun,
      now: () => 102
    });
    const coordinator = createCompletionIntentCoordinator({
      workspace: DRIVER_WS,
      store,
      observe: driver.observe,
      onAction: driver.onAction,
      now: () => 102
    });
    const merge = vi.fn(async (/** @type {string} */ bead_id) => {
      const intent = store.snapshot(DRIVER_WS).completion_intents[bead_id];
      if (
        !store.recordCompletionMergeHead(DRIVER_WS, {
          root_bead_id: bead_id,
          head_sha: intent.subject.head_sha || ''
        }).ok
      ) {
        throw new Error('merge was not authorized');
      }
      store.moveToDone(DRIVER_WS, { bead_id });
      tip = next;
      return {
        ok: true,
        action: /** @type {const} */ ('merged'),
        reason: null
      };
    });
    const queue = createMergeQueue({
      workspace: DRIVER_WS,
      store,
      merge,
      observePr: async () => ({ state: 'MERGED' }),
      onCompletionResult: driver.onMergeResult
    });

    await coordinator.reconcile();
    await queue.kick();
    await coordinator.reconcile();
    await queue.kick();

    expect(runs).toEqual([
      ['UI-first', MOVED_BASE, NEW_HEAD],
      ['UI-root', next, '5'.repeat(40)]
    ]);
    expect(merge.mock.calls.map(([id]) => id)).toEqual(['UI-first', 'UI-root']);
    expect(store.snapshot(DRIVER_WS).merge_queue).toEqual([]);
  });

  test('uses a newer issue scan to recover a review receipt written after closure', async () => {
    const h = await sameFailureWaits((_queue, issues) => {
      delete issues['UI-fixed'].metadata.exec_receipt;
    });
    await h.driver.onIssuesChanged();
    h.issues['UI-fixed'].metadata.exec_receipt =
      `main:quick_fix_default@${FIX_SHA}`;
    h.clock.generation += 1;

    await h.driver.onIssuesChanged();

    expect(rootIntent(h).phase).toBe('gating');
  });

  test.each(['unchanged', 'started', 'human hold', 'new request', 'blocker'])(
    'checks the duplicate before starting a restored verification for %s',
    async (change) => {
      const h = await sameFailureWaits();
      await h.driver.onIssuesChanged();
      const store = restartedStore(h);
      const start = vi.fn(() => ({
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 103 },
        log_path: '/logs/recheck.log'
      }));
      const operations = createRepoOperationCoordinator({
        workspace: DRIVER_WS,
        repo: DRIVER_WS,
        store,
        locks: createLockManager(),
        now: () => 102,
        fs: /** @type {never} */ ({
          realpathSync: (/** @type {string} */ value) => value
        }),
        gitRun: /** @type {never} */ (h.gitRun),
        resolveBase: /** @type {never} */ (h.resolveBase),
        gh: {
          prDetail: async () => ({
            state: 'ok',
            data: await h.observeConflict('UI-root', PR_URL, RED_HEAD)
          })
        },
        readDeployIssue: async (id) => h.issues[id],
        runner: /** @type {never} */ ({ start }),
        verifyCheckout: {
          materialize: async () => ({
            ok: true,
            path: DRIVER_WS,
            tree_sha: '2'.repeat(40)
          }),
          verify: async () => ({ ok: true }),
          cleanup: async () => {}
        },
        transition: /** @type {never} */ ({
          reclaim: () => {},
          materialize: async () => {
            const issue = h.issues['UI-copy'];
            if (change === 'started') {
              issue.started_at = '2026-12-15T12:00:00Z';
            } else if (change === 'human hold') {
              issue.metadata.awaiting_user = true;
            } else if (change === 'new request') {
              issue.comment_count = 1;
            } else if (change === 'blocker') {
              issue.dependencies.push({
                id: 'UI-other',
                dependency_type: 'blocks'
              });
            }
            return { ok: true, path: '/logs/verify' };
          }
        })
      });

      await operations.ensureVerify({
        repo: DRIVER_WS,
        origin: 'origin',
        retry_requested_at: h.clock.now,
        target_base: 'main',
        base_sha: MOVED_BASE,
        head_sha: RED_HEAD,
        bead_id: 'UI-root',
        pr_number: 1,
        pr_url: PR_URL,
        script_path: 'repo-ops/script/verify'
      });

      expect(start).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
    }
  );

  test.each(['missing receipt', 'not contained'])(
    'avoids repeated detail reads after a confirmed rejection for %s',
    async (reason) => {
      const h = await sameFailureWaits((_queue, issues) => {
        if (reason === 'missing receipt') {
          delete issues['UI-fixed'].metadata.exec_receipt;
        }
      });
      if (reason === 'not contained') {
        const read = h.gitRun.getMockImplementation();
        h.gitRun.mockImplementation(async (args, opts) =>
          args[0] === 'merge-base'
            ? { code: 1, stdout: '', stderr: '' }
            : /** @type {NonNullable<typeof read>} */ (read)(args, opts)
        );
      }
      await h.driver.onIssuesChanged();
      h.findIssue.mockClear();
      h.resolveBase.mockClear();

      await h.driver.onIssuesChanged();
      await h.driver.onAction(
        'UI-root',
        { kind: 'check_followup' },
        rootIntent(h)
      );

      expect(rootIntent(h).phase).toBe('waiting_followup');
      expect(h.findIssue.mock.calls.map(([id]) => id)).not.toContain('UI-copy');
      expect(h.resolveBase).not.toHaveBeenCalled();
    }
  );

  test('recovers a missed repair from stored failures even when another PR read fails', async () => {
    const h = await sameFailureWaits();
    h.observeConflict.mockRejectedValueOnce(new Error('PR unavailable'));
    h.completionGate.mockRejectedValue(new Error('gate unavailable'));
    const coordinator = createCompletionIntentCoordinator({
      workspace: DRIVER_WS,
      store: h.store,
      onAction: h.driver.onAction,
      now: () => h.clock.now,
      observe: async () => ({ state: 'github_wait' })
    });

    await coordinator.reconcile();

    expect(
      h.store.snapshot(DRIVER_WS).merge_queue.map((row) => row.bead_id)
    ).toEqual(['UI-root']);
    expect(
      h.findIssue.mock.calls.filter(([id]) => id === 'UI-fixed')
    ).toHaveLength(1);
  });

  test('reads unchanged open repairs once and detects closure without an issue event', async () => {
    const h = await sameFailureWaits((_queue, issues) => {
      issues['UI-fixed'].status = 'open';
    });
    const coordinator = createCompletionIntentCoordinator({
      workspace: DRIVER_WS,
      store: h.store,
      onAction: h.driver.onAction,
      now: () => h.clock.now,
      observe: async () => ({ state: 'github_wait' })
    });
    await coordinator.reconcile();
    h.findIssue.mockClear();

    await coordinator.reconcile();
    const unchanged = h.findIssue.mock.calls.length;
    h.issues['UI-fixed'].status = 'closed';
    await coordinator.reconcile();

    expect(unchanged).toBe(0);
    expect(rootIntent(h).phase).toBe('gating');
  });

  test.each([
    'manual',
    'started',
    'prior start',
    'additional request',
    'claimed',
    'changed body',
    'blocked',
    'human',
    'creator',
    'missing proof',
    'script',
    'mode',
    'fingerprint',
    'base',
    'unconfirmed',
    'unmerged',
    'opted out',
    'disabled',
    'expired',
    'changed PR'
  ])(
    'keeps an unsafe duplicate out of the merge queue for %s',
    async (reason) => {
      const h = await sameFailureWaits((queue, issues) => {
        const copy = issues['UI-copy'];
        const failure = queue.repo_operations['verify-first'];
        switch (reason) {
          case 'manual':
            issues['UI-root'].metadata.base_red_followup = 'UI-copy';
            break;
          case 'started':
            copy.status = 'in_progress';
            break;
          case 'prior start':
            copy.started_at = '2026-12-15T12:00:00Z';
            break;
          case 'additional request':
            copy.comment_count = 1;
            break;
          case 'claimed':
            queue.attempts['working'] = {
              ...queue.attempts['att-root'],
              bead_id: 'UI-copy',
              attempt_id: 'working',
              status: 'pending'
            };
            break;
          case 'changed body':
            copy.description += '\nnew task';
            break;
          case 'blocked':
            copy.dependencies.push({
              id: 'UI-other',
              dependency_type: 'blocks'
            });
            break;
          case 'human':
            copy.metadata.awaiting_user = true;
            break;
          case 'creator':
            copy.metadata.worker_created_from = 'UI-first';
            break;
          case 'missing proof':
            delete issues['UI-fixed'].metadata.impl_review;
            break;
          case 'script':
            failure.script_path = 'repo-ops/script/other';
            break;
          case 'mode':
            failure.script_mode = '100644';
            break;
          case 'fingerprint':
            failure.failure.fingerprint = '0'.repeat(64);
            break;
          case 'base':
            failure.effective_base_sha = NEW_HEAD;
            break;
          case 'unconfirmed':
            delete queue.repo_operations['base-op'].failure.evidence_confirmed;
            break;
          case 'opted out':
            queue.repo_ops_opt_out.verify = true;
            break;
          case 'disabled':
            queue.auto_merge = false;
            break;
        }
      });
      if (reason === 'expired') {
        h.clock.now += LIMIT_MS;
      }
      if (reason === 'unmerged') {
        h.gitRun.mockImplementation(async (args) => ({
          code: args[0] === 'merge-base' ? 1 : 0,
          stdout:
            args[0] === 'show'
              ? '[verify]\nscript = "repo-ops/script/verify"'
              : `100755 blob ${NEW_HEAD}\t${args.at(-1)}`,
          stderr: ''
        }));
      }
      if (reason === 'changed PR') {
        h.observeConflict.mockImplementation(async (_id, url, head_sha) => ({
          state: 'OPEN',
          url,
          number: 2,
          head_sha,
          base_sha: MOVED_BASE,
          base_ref: 'main',
          is_cross_repository: false
        }));
      }

      await h.driver.onIssuesChanged();

      expect(rootIntent(h).phase).toBe(
        reason === 'expired' ? 'holding' : 'waiting_followup'
      );
      expect(
        h.store
          .snapshot(DRIVER_WS)
          .merge_queue.some((row) => row.bead_id === 'UI-root')
      ).toBe(false);
      if (reason !== 'expired') {
        expect(
          h.append.mock.calls.some(
            ([event]) =>
              event.bead_id === 'UI-root' && event.seq.startsWith('wait-skip:')
          )
        ).toBe(true);
      }
    }
  );

  test.each([false, true])(
    'reserves a repair and leaves failure effects quiet (session_pr %s)',
    async (session_pr) => {
      const { attempts, pr_wait, ...seed } =
        seededCompletionStore().snapshot(DRIVER_WS);
      const file = queueFile({
        ...seed,
        completion_intents: {
          'UI-root': { ...seed.completion_intents['UI-root'], session_pr }
        },
        attempts: session_pr ? {} : attempts,
        pr_wait: session_pr ? [] : pr_wait,
        repo_operations: { 'verify-one': failedVerifyOperation() }
      });
      const store = createQueueStore({ filePathFor: () => file });
      const kick = vi.fn();
      const h = waitHarness({
        store,
        issues: {
          'UI-root': { id: 'UI-root', status: 'resolved', metadata: {} }
        },
        verifyRepair: { refusal: vi.fn(async () => null), kick }
      });
      h.completionGate.mockResolvedValue(holdGate({ head_ref: 'UI-root' }));
      const rev = store.snapshot(DRIVER_WS).revision;

      await driveOnce(store, h.driver);
      await settle();
      const saved = createQueueStore({ filePathFor: () => file }).snapshot(
        DRIVER_WS
      );

      expect(saved.revision).toBe(rev + 1);
      expect(saved.merge_queue).toEqual([]);
      expect(saved.verify_repairs[PR_URL]).toMatchObject({
        count: 0,
        reservation: {
          head_sha: RED_HEAD,
          head_ref: 'UI-root',
          launched: false
        }
      });
      expect(kick).toHaveBeenCalledTimes(1);
      expect(h.comment).not.toHaveBeenCalled();
      expect(h.hold).not.toHaveBeenCalled();
      expect(h.conversation.launchForBead).not.toHaveBeenCalled();
    }
  );

  test.each([
    {
      code: 'timeout',
      refusal: null,
      count: 0,
      reason: '띄우지 못함: timeout'
    },
    {
      code: 'script_failed',
      refusal: 'worktree_dirty',
      count: 0,
      reason: '띄우지 못함: worktree_dirty'
    },
    {
      code: 'script_failed',
      refusal: '세션 레인',
      count: 0,
      reason: '띄우지 못함: 세션 레인'
    },
    {
      code: 'script_failed',
      refusal: '다른 저장소 PR',
      count: 0,
      reason: '띄우지 못함: 다른 저장소 PR'
    },
    { code: 'script_failed', refusal: null, count: 2, reason: '한도 도달' }
  ])(
    'holds immediately for $reason',
    async ({ code, refusal, count, reason }) => {
      const operation = failedVerifyOperation();
      const file = queueFile({
        ...seededCompletionStore().snapshot(DRIVER_WS),
        verify_repairs: {
          [PR_URL]: { bead_id: 'UI-root', count, reservation: null }
        },
        repo_operations: {
          'verify-one': {
            ...operation,
            failure: { ...operation.failure, code }
          }
        }
      });
      const store = createQueueStore({ filePathFor: () => file });
      const kick = vi.fn();
      const h = waitHarness({
        store,
        issues: {
          'UI-root': { id: 'UI-root', status: 'resolved', metadata: {} }
        },
        verifyRepair: { refusal: vi.fn(async () => refusal), kick }
      });
      h.completionGate.mockResolvedValue(holdGate({ head_ref: 'UI-root' }));

      await driveOnce(store, h.driver);
      await settle();

      expect(rootIntent(h).phase).toBe('holding');
      expect(h.comment).toHaveBeenCalledWith(
        'UI-root',
        expect.stringContaining(`무인 수리: ${count}회 시도 — ${reason}`)
      );
      expect(h.hold).toHaveBeenCalledTimes(1);
      expect(kick).not.toHaveBeenCalled();
    }
  );

  test('defers a new hold conversation behind the live conversation without spending its slot', async () => {
    const h = waitHarness({
      issues: { 'UI-root': { id: 'UI-root', status: 'resolved', metadata: {} } }
    });
    h.store.recordInteractiveSession(DRIVER_WS, {
      bead_id: 'UI-root',
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%1',
      tmux_session: 'interactive',
      tmux_window: 'resolve',
      launched_at: 10,
      state: 'live'
    });

    await driveOnce(h.store, h.driver);
    await settle();

    expect(h.conversation.launchForBead).not.toHaveBeenCalled();
    expect(rootIntent(h).hold_launches ?? []).toEqual([]);

    h.store.markInteractiveSessionsSettled(DRIVER_WS, 'UI-root', 'done');
    await coordinatorOver(h).reconcile();
    await settle();
    await coordinatorOver(h).reconcile();

    expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(rootIntent(h).hold_launches).toMatchObject([
      { pr_url: PR_URL, head_sha: RED_HEAD }
    ]);
  });

  /**
   * @param {Parameters<typeof waitHarness>[0]} [options]
   */
  async function reverifyWithLiveLink(options = {}) {
    const initial = waitHarness({
      issues: { 'UI-fix1': { id: 'UI-fix1', status: 'closed' } }
    });
    await driveOnce(initial.store, initial.driver);
    await settle();
    const snapshot = structuredClone(initial.store.snapshot(DRIVER_WS));
    const basis = {
      pr_url: PR_URL,
      head_sha: RED_HEAD,
      operation_id: 'verify-one',
      script_path: 'repo-ops/script/verify',
      script_blob_sha: 'c'.repeat(40),
      comparisons: ['compare-one']
    };
    snapshot.completion_intents['UI-root'].reverify_uses = [
      { pr_url: PR_URL, head_sha: RED_HEAD, used_at: 110, line: '자동 진행' }
    ];
    const file = queueFile(snapshot);
    const store = createQueueStore({ filePathFor: () => file });
    expect(
      store.enqueueAutoReverify(DRIVER_WS, 'UI-root', basis, 'main').ok
    ).toBe(true);
    const h = waitHarness({ ...options, store });
    h.clock.now = 120;
    return h;
  }

  test.each([
    ['cannot start', null],
    ['passes', { state: 'succeeded', reason: 'succeeded' }],
    ['times out', { state: 'failed', reason: 'timeout' }]
  ])(
    'announces the reverify rehold when the base-only verify %s',
    async (_label, verdict) => {
      const h = await reverifyWithLiveLink({ baseVerdict: verdict });
      if (verdict === null) {
        h.startCompletionBaseVerify.mockRejectedValueOnce(
          new Error('spawn failed')
        );
      }

      await driveOnce(h.store, h.driver);
      await settle();

      expect(h.startCompletionBaseVerify).toHaveBeenCalledTimes(1);
      expect(rootIntent(h).reverify_results).toMatchObject([
        { outcome: 'held' }
      ]);
      expect(rootIntent(h).phase).toBe('holding');
      expect(h.hold).toHaveBeenCalledTimes(1);
      expect(h.comment).toHaveBeenCalledTimes(1);
      expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
      expect(h.append).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          seq: expect.stringMatching(/^reverify-exit:/)
        })
      );
    }
  );

  test('announces the ordinary wait return when the base fails after auto reverify', async () => {
    const h = await reverifyWithLiveLink();
    await driveOnce(h.store, h.driver);
    const parked = rootIntent(h);
    expect(h.hold).not.toHaveBeenCalled();
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };

    await h.driver.onIssuesChanged();
    await h.driver.commentsIdle();
    await settle();

    expect(parked.followup_wait).toMatchObject({
      stage: 'waiting',
      from_hold: true
    });
    expect(parked.followup_wait).not.toHaveProperty('reverify_pair');
    expect(rootIntent(h).reverify_results).toEqual([]);
    expect(h.hold).toHaveBeenCalledTimes(1);
    expect(h.comment).toHaveBeenCalledTimes(1);
    expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
  });

  test('announces the wait return once when the check a person ran again failed meanwhile', async () => {
    const h = await reverifyWithLiveLink();
    await driveOnce(h.store, h.driver);
    const parked = rootIntent(h).phase;
    failedCheck(h.store, 'verify-again', {
      retry_of: 'verify-one',
      force_request: 'person-1'
    });
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };

    await h.driver.onIssuesChanged();
    await settle();
    await coordinatorOver(h).reconcile();
    await settle();

    expect(parked).toBe('waiting_followup');
    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { operation_id: 'verify-again' }
    });
    expect(h.hold).toHaveBeenCalledTimes(1);
  });

  test('parks a red-base failure in waiting_followup while a linked follow-up is live', async () => {
    const h = waitHarness();

    await driveOnce(h.store, h.driver);

    expect(rootIntent(h)).toMatchObject({
      phase: 'waiting_followup',
      auto_resolution: { class: 'base_red_followup' },
      followup_wait: {
        head_sha: RED_HEAD,
        base_sha: RED_BASE,
        links: ['UI-fix1'],
        base_op_id: 'base-op',
        stage: 'waiting',
        deadline_at: 100 + LIMIT_MS,
        outcome: null
      }
    });
    expect(h.store.snapshot(DRIVER_WS).merge_queue).toEqual([]);
  });

  test('sends no push, comment or conversation when entering the wait', async () => {
    const h = waitHarness();

    await driveOnce(h.store, h.driver);
    await settle();

    expect(h.hold).not.toHaveBeenCalled();
    expect(h.needsHuman).not.toHaveBeenCalled();
    expect(h.comment).not.toHaveBeenCalled();
    expect(h.conversation.launchForBead).not.toHaveBeenCalled();
  });

  test('records one wait line on the root timeline', async () => {
    const h = waitHarness();

    await driveOnce(h.store, h.driver);

    expect(h.append.mock.calls.map(([event]) => event.seq)).toEqual([
      `wait:${RED_HEAD}`
    ]);
  });

  test('runs the base-only verify on the base the PR failed on', async () => {
    const h = waitHarness();

    await driveOnce(h.store, h.driver);

    expect(h.startCompletionBaseVerify).toHaveBeenCalledExactlyOnceWith(
      'UI-root',
      { target_base: 'main', base_sha: RED_BASE }
    );
  });

  test('waits on the repair handoff Bead of the failed verify', async () => {
    const h = waitHarness({
      operations: {
        'verify-one': failedVerifyOperation({
          recovery: {
            classification: 'local_code_defect',
            disposition: 'repair',
            reason: null,
            code_defect: true,
            prover: 'deterministic_owned_script_failure',
            handoff: {
              key: '1'.repeat(64),
              state: 'bead_recorded',
              handoff_bead_id: 'UI-rep1',
              reserved_at: 1,
              recorded_at: 2,
              error: null
            }
          }
        })
      },
      issues: {
        'UI-root': { id: 'UI-root', status: 'in_progress', metadata: {} },
        'UI-rep1': { id: 'UI-rep1', status: 'in_progress', metadata: {} }
      }
    });

    await driveOnce(h.store, h.driver);

    expect(rootIntent(h).followup_wait?.links).toEqual(['UI-rep1']);
  });

  test('holds exactly as before when no linked follow-up exists', async () => {
    const h = waitHarness({
      issues: {
        'UI-root': { id: 'UI-root', status: 'in_progress', metadata: {} }
      }
    });

    await driveOnce(h.store, h.driver);
    await settle();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed', head_sha: RED_HEAD }
    });
    expect(h.hold).toHaveBeenCalledTimes(1);
    expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
  });

  test.each([
    ['a settled follow-up', { 'UI-fix1': { id: 'UI-fix1', status: 'closed' } }],
    [
      'a deferred follow-up',
      { 'UI-fix1': { id: 'UI-fix1', status: 'deferred' } }
    ],
    ['an unreadable follow-up', { 'UI-fix1': new Error('bd down') }],
    [
      'an other-rig, self or malformed link',
      {
        'UI-root': {
          id: 'UI-root',
          status: 'in_progress',
          metadata: { base_red_followup: 'OT-x1,UI-root,UI bad,' }
        },
        'OT-x1': { id: 'OT-x1', status: 'open' }
      }
    ],
    [
      'a link of a hyphenated other rig',
      {
        'UI-root': {
          id: 'UI-root',
          status: 'in_progress',
          metadata: { base_red_followup: 'UI-sub-x1' }
        },
        'UI-sub-x1': { id: 'UI-sub-x1', status: 'open' }
      }
    ]
  ])('holds without a base-only verify behind %s', async (_label, issues) => {
    const h = waitHarness({ issues });

    await driveOnce(h.store, h.driver);

    expect(rootIntent(h).phase).toBe('holding');
    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
  });

  test('holds a failure the same-candidate retry has not re-run', async () => {
    const h = waitHarness({
      operations: {
        'verify-one': failedVerifyOperation({
          retry: null
        })
      }
    });

    await driveOnce(h.store, h.driver);

    expect(rootIntent(h).phase).toBe('holding');
    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
  });

  test.each([
    [
      'passes',
      { operation_id: 'base-op', state: 'succeeded', reason: 'succeeded' }
    ],
    [
      'times out',
      { operation_id: 'base-op', state: 'failed', reason: 'timeout' }
    ],
    ['never settles', null]
  ])(
    'holds once with the plain reason when the base-only verify %s',
    async (_label, verdict) => {
      const h = waitHarness({ baseVerdict: verdict });

      await driveOnce(h.store, h.driver);
      await settle();

      expect(rootIntent(h)).toMatchObject({
        phase: 'holding',
        hold: { reason: 'script_failed', head_sha: RED_HEAD }
      });
      expect(rootIntent(h)).not.toHaveProperty('followup_wait');
      expect(h.startCompletionBaseVerify).toHaveBeenCalledTimes(1);
      expect(h.hold).toHaveBeenCalledTimes(1);
    }
  );

  test('returns the saga to gating on a moved base once the follow-ups settle', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };
    h.resolveBase.mockResolvedValue({
      ok: true,
      base: 'main',
      base_oid: MOVED_BASE
    });

    await h.driver.onIssuesChanged();

    expect(rootIntent(h)).toMatchObject({
      phase: 'gating',
      auto_resolution: null,
      subject: { head_sha: RED_HEAD, base_sha: MOVED_BASE },
      followup_wait: { outcome: 'base_moved' }
    });
    expect(
      h.store.snapshot(DRIVER_WS).merge_queue.map((entry) => entry.bead_id)
    ).toEqual(['UI-root']);
  });

  /**
   * @param {ReturnType<typeof waitHarness>} h
   * @param {'passed'|'failed'|'base_only'|'stale'|'skipped'} [result]
   */
  function recheckGate(h, result = 'passed') {
    const operation_id = 'recheck';
    const attempt_id = 'recheck-attempt';
    const head_sha = result === 'base_only' ? MOVED_BASE : RED_HEAD;
    const ok = result !== 'failed';
    if (result !== 'skipped') {
      h.store.ensureRepoOperation(DRIVER_WS, {
        operation_id,
        attempt_id,
        kind: 'verify',
        repo_id: DRIVER_WS,
        verify_stage: 'pre_merge',
        subjects: [{ bead_id: 'UI-root', merged_sha: head_sha }],
        effective_base_sha: result === 'stale' ? RED_BASE : MOVED_BASE,
        target_base: 'main',
        target_tree: '2'.repeat(40),
        target_sha: head_sha,
        verify_head_sha: head_sha,
        ...(result === 'base_only'
          ? { target: 'base_only' }
          : {
              pr_verification: {
                bead_id: 'UI-root',
                binding: {
                  pr_url: PR_URL,
                  pr_number: 1,
                  head_sha,
                  at: 101,
                  reason: 'base_changed',
                  base_changed: true
                }
              }
            }),
        script_mode: '100755',
        script_path: 'repo-ops/script/verify',
        script_blob_sha: NEW_HEAD
      });
      h.store.startRepoOperation(DRIVER_WS, {
        operation_id,
        attempt_id,
        process_identity: { pid: 1, pgid: 1, started_at: 102 },
        log_path: '/logs/recheck.log'
      });
      h.store.settleRepoOperation(DRIVER_WS, {
        operation_id,
        attempt_id,
        exit_code: ok ? 0 : 1,
        signal: null
      });
    }
    return redGate({
      base_sha: MOVED_BASE,
      subject: { ...intent().subject, base_sha: MOVED_BASE },
      evidence:
        result === 'skipped'
          ? {}
          : { verify: { operation_id, head_sha: RED_HEAD, ok } },
      verdict: ok ? { enabled: true, tier: 'eligible' } : holdGate().verdict
    });
  }

  test.each(['base_only', 'stale', 'skipped', 'failed', 'passed'])(
    'requires an actual successful PR run after restart for %s',
    async (result) => {
      const h = await sameFailureWaits();
      await h.driver.onIssuesChanged();
      const gate = recheckGate(
        h,
        /** @type {Parameters<typeof recheckGate>[1]} */ (result)
      );
      const restored = waitHarness({ store: restartedStore(h) });
      restored.resolveBase.mockResolvedValue({
        ok: true,
        base: 'main',
        base_oid: MOVED_BASE
      });
      restored.completionGate.mockResolvedValue(gate);

      await driveOnce(restored.store, restored.driver);

      expect(rootIntent(restored).phase).toBe(
        result === 'passed' ? 'merging' : 'holding'
      );
      expect(rootIntent(restored).reverify_results).toEqual([]);
      expect(restored.startCompletionBaseVerify).not.toHaveBeenCalled();
    }
  );

  describe('whose PR turned draft before the re-verify (UI-yvny §1)', () => {
    /** @param {Record<string, unknown>} verdict */
    const movedGate = (verdict) =>
      redGate({
        base_sha: MOVED_BASE,
        subject: { ...intent().subject, base_sha: MOVED_BASE },
        verdict,
        evidence: {}
      });

    async function draftedReturn() {
      const h = waitHarness();
      await driveOnce(h.store, h.driver);
      h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };
      h.resolveBase.mockResolvedValue({
        ok: true,
        base: 'main',
        base_oid: MOVED_BASE
      });
      await h.driver.onIssuesChanged();
      h.completionGate.mockResolvedValue(
        movedGate({ enabled: false, tier: 'pr_hold', reason: 'pr_draft' })
      );
      await driveOnce(h.store, h.driver);
      return h;
    }

    test('leaves the queue at gating and tells nobody', async () => {
      const h = await draftedReturn();
      await settle();

      expect(rootIntent(h)).toMatchObject({
        phase: 'gating',
        terminal_reason: null
      });
      expect(h.store.snapshot(DRIVER_WS).merge_queue).toEqual([]);
      expect(h.hold).not.toHaveBeenCalled();
      expect(h.conversation.launchForBead).not.toHaveBeenCalled();
    });

    test('merges the same commit once enrollment brings it back', async () => {
      const h = await draftedReturn();
      h.completionGate.mockResolvedValue(
        movedGate({ enabled: true, tier: 'eligible' })
      );
      h.store.enqueueMergeAuto(DRIVER_WS, {
        entries: [
          {
            bead_id: 'UI-root',
            head_sha: RED_HEAD,
            completion: {
              source_attempt_id: 'att-root',
              target_base: 'main',
              subject: intent().subject
            }
          }
        ]
      });

      const { action } = await driveOnce(h.store, h.driver);

      expect(action).toEqual({ kind: 'merge_subject' });
    });
  });

  test('merges after the one re-verify on the moved base passes', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };
    h.resolveBase.mockResolvedValue({
      ok: true,
      base: 'main',
      base_oid: MOVED_BASE
    });
    await h.driver.onIssuesChanged();
    h.completionGate.mockResolvedValue(recheckGate(h));

    const { action } = await driveOnce(h.store, h.driver);

    expect(action).toEqual({ kind: 'merge_subject' });
  });

  test('holds with the re-verify tail and announces it once when the re-verify fails', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };
    h.resolveBase.mockResolvedValue({
      ok: true,
      base: 'main',
      base_oid: MOVED_BASE
    });
    await h.driver.onIssuesChanged();
    h.completionGate.mockResolvedValue(
      holdGate({
        base_sha: MOVED_BASE,
        subject: { ...intent().subject, base_sha: MOVED_BASE }
      })
    );

    await driveOnce(h.store, h.driver);
    await settle();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed:후속 UI-fix1 착지 뒤 재검증 실패' }
    });
    expect(h.hold).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        reason: 'script_failed:후속 UI-fix1 착지 뒤 재검증 실패'
      })
    );
    expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(h.startCompletionBaseVerify).toHaveBeenCalledTimes(1);
  });

  test('holds right away when the follow-ups settle on an unchanged base', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };

    await h.driver.onIssuesChanged();
    await settle();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed:후속 UI-fix1 끝남·base 그대로' }
    });
    expect(h.hold).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        reason: 'script_failed:후속 UI-fix1 끝남·base 그대로'
      })
    );
  });

  test('keeps waiting while a linked follow-up is still live', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);

    await h.driver.onIssuesChanged();

    expect(rootIntent(h).phase).toBe('waiting_followup');
    expect(h.resolveBase).not.toHaveBeenCalled();
  });

  test('holds at the 48-hour wait limit', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.clock.now = 100 + LIMIT_MS;

    await h.driver.onIssuesChanged();
    await settle();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed:대기 상한 48시간' }
    });
    expect(h.hold).toHaveBeenCalledTimes(1);
  });

  test('never waits twice on the same PR head', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };
    await h.driver.onIssuesChanged();
    h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'open' };
    h.store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: h.store.snapshot(DRIVER_WS).revision,
      entries: [{ bead_id: 'UI-root', head_sha: RED_HEAD, target_base: 'main' }]
    });

    await driveOnce(h.store, h.driver);

    expect(rootIntent(h).phase).toBe('holding');
    expect(h.startCompletionBaseVerify).toHaveBeenCalledTimes(1);
  });

  test('ends the wait on a [머지] click and re-judges the same head', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);

    const clicked = h.store.enqueueMergeManual(DRIVER_WS, {
      expected_revision: h.store.snapshot(DRIVER_WS).revision,
      entries: [{ bead_id: 'UI-root', head_sha: RED_HEAD, target_base: 'main' }]
    });

    expect(clicked.ok).toBe(true);
    expect(rootIntent(h)).toMatchObject({
      phase: 'gating',
      auto_resolution: null
    });
  });

  test('clears the wait and re-judges a newly pushed head', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.completionGate.mockResolvedValue(
      holdGate({ subject: { ...intent().subject, head_sha: NEW_HEAD } })
    );

    const { fact, action } = await driveOnce(h.store, h.driver);

    expect(fact.state).toBe('stale');
    expect(action).toEqual({ kind: 'gate' });
    expect(rootIntent(h)).toMatchObject({
      phase: 'gating',
      subject: { head_sha: NEW_HEAD }
    });
    expect(rootIntent(h)).not.toHaveProperty('followup_wait');
  });

  test('verifies, enrolls and re-gates a head pushed while the wait stands', async () => {
    const state_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-followup-'));
    tmp_dirs.push(state_dir);
    process.env.XDG_STATE_HOME = state_dir;
    const seeded = seededCompletionStore().snapshot(DRIVER_WS);
    const file = queueFile({
      ...seeded,
      attempts: {
        ...seeded.attempts,
        'att-root': {
          ...seeded.attempts['att-root'],
          verify_result: {
            ok: true,
            reason: 'ok',
            pr_url: PR_URL,
            pr_number: 1
          }
        }
      },
      repo_operations: { 'verify-one': failedVerifyOperation() }
    });
    const h = waitHarness({
      store: createQueueStore({ filePathFor: () => file })
    });
    await driveOnce(h.store, h.driver);
    const runtime = getWorkerRuntime();
    const policy = {
      declaration_state: /** @type {const} */ ('present'),
      base_sha: RED_BASE
    };
    const ensureVerify = vi.fn(async (/** @type {any} */ candidate) => ({
      ok: true,
      operation_id: `verify-${candidate.head_sha}`,
      timeout_ms: 1000
    }));
    const poller = createPrPoller({
      workspace: DRIVER_WS,
      repo: DRIVER_WS,
      store: h.store,
      observations: runtime.prObservations,
      getSubscriberCount: () => 0,
      gh: {
        prDetail: async () => ({
          state: 'ok',
          data: {
            number: 1,
            url: PR_URL,
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            merge_state_status: 'CLEAN',
            head_ref: 'UI-root',
            base_ref: 'main',
            head_sha: NEW_HEAD
          }
        })
      },
      readIssue: async () => ({ metadata: { route: 'quick_fix' } }),
      resolveBase: async () =>
        /** @type {any} */ ({ ok: true, base: 'main', base_oid: RED_BASE }),
      repoOperations: {
        hasConfig: async () => ({
          ok: true,
          present: true,
          verify_script_path: 'repo-ops/script/verify'
        }),
        ensureVerify,
        waitForTerminal: async (_id, options) => ({
          state: 'succeeded',
          ok: true,
          reason: 'ok',
          head_sha: options.head_sha,
          effective_base_sha: RED_BASE,
          log_path: `/logs/verify-${options.head_sha}.log`
        }),
        verifyReceipt: () => null
      }
    });
    const enroller = createAutoMerge({
      workspace: DRIVER_WS,
      store: h.store,
      verifyState: () => policy
    });
    h.completionGate.mockImplementation(async () => {
      const observed = runtime.prObservations.get(DRIVER_WS, 'UI-root');
      return redGate({
        subject: { ...intent().subject, head_sha: observed?.pr?.head_sha },
        evidence: { verify: observed?.verify },
        verdict: evaluateMergeGate(observed, {
          review_receipt_state: observedReviewReceiptState(observed),
          verify_receipt_state: repoOpsVerifyReceiptState(
            policy,
            observed?.verify
          )
        })
      });
    });

    await poller.tick();
    enroller.enroll();
    await coordinatorOver(h).reconcile();

    expect(
      ensureVerify.mock.calls.map(([candidate]) => candidate.head_sha)
    ).toEqual([NEW_HEAD]);
    expect(
      h.store.snapshot(DRIVER_WS).merge_queue.map((entry) => entry.bead_id)
    ).toEqual(['UI-root']);
    expect(rootIntent(h)).toMatchObject({
      phase: 'gating',
      auto_resolution: null,
      subject: { head_sha: NEW_HEAD },
      followup_waits: [{ pr_url: PR_URL, head_sha: RED_HEAD }]
    });
    expect(rootIntent(h)).not.toHaveProperty('followup_wait');
  });

  test('keeps the wait through a store restart', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    const before = rootIntent(h);

    const restarted = restartedStore(h).snapshot(DRIVER_WS);

    expect(restarted.completion_intents['UI-root']).toMatchObject({
      phase: 'waiting_followup',
      followup_wait: before.followup_wait,
      followup_waits: [
        { pr_url: 'https://github.com/o/r/pull/1', head_sha: RED_HEAD }
      ]
    });
  });

  test('expires the wait from a coordinator pass with an empty merge queue', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.completionGate.mockClear();
    h.clock.now = 100 + LIMIT_MS;

    await coordinatorOver(h).reconcile();

    expect(h.store.snapshot(DRIVER_WS).merge_queue).toEqual([]);
    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed:대기 상한 48시간' }
    });
    expect(h.completionGate).not.toHaveBeenCalled();
  });

  test('checks a restarted wait from a coordinator pass without a bd event', async () => {
    const first = waitHarness();
    await driveOnce(first.store, first.driver);
    const h = waitHarness({
      store: restartedStore(first),
      issues: { 'UI-fix1': { id: 'UI-fix1', status: 'closed' } }
    });

    await coordinatorOver(h).reconcile();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed:후속 UI-fix1 끝남·base 그대로' }
    });
  });

  test('adopts a base-only verify that settled while the server was down', async () => {
    const first = waitHarness();
    await driveOnce(first.store, first.driver);
    const snapshot = first.store.snapshot(DRIVER_WS);
    const waiting = snapshot.completion_intents['UI-root'];
    const file = queueFile({
      ...snapshot,
      completion_intents: {
        'UI-root': {
          ...waiting,
          followup_wait: {
            ...waiting.followup_wait,
            stage: 'base_verifying',
            deadline_at: null
          }
        }
      },
      repo_operations: {
        ...snapshot.repo_operations,
        'base-op': failedVerifyOperation({
          target: 'base_only',
          subjects: [{ bead_id: 'UI-root', merged_sha: RED_BASE }],
          verify_head_sha: RED_BASE,
          verify_head_shas: [RED_BASE],
          target_sha: RED_BASE
        })
      }
    });
    const h = waitHarness({
      store: createQueueStore({ filePathFor: () => file })
    });
    h.clock.now = 500;

    await coordinatorOver(h).reconcile();

    expect(rootIntent(h).followup_wait).toMatchObject({
      stage: 'waiting',
      deadline_at: 500 + LIMIT_MS
    });
    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
  });

  test('checks an off-queue wait without observing it', () => {
    const current = intent({
      phase: 'waiting_followup',
      auto_resolution: { class: 'base_red_followup' }
    });

    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact: { state: 'waiting' }
    });

    expect(action).toEqual({ kind: 'check_followup' });
  });

  test('re-gates a waiting intent whose head moved', () => {
    const current = intent({
      phase: 'waiting_followup',
      auto_resolution: { class: 'base_red_followup' }
    });

    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact: { state: 'stale' }
    });

    expect(action).toEqual({ kind: 'gate' });
  });

  test('keeps a waiting head on its own record when only the base moved', () => {
    const current = intent({
      phase: 'waiting_followup',
      auto_resolution: { class: 'base_red_followup' }
    });

    const action = decideCompletionAction({
      auto_merge: true,
      intent: current,
      fact: {
        state: 'stale',
        gated: { subject: { ...current.subject, base_sha: MOVED_BASE } }
      }
    });

    expect(action).toEqual({ kind: 'check_followup' });
  });

  test('drops a same-head merge-queue row while checking the wait', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.store.enqueueMerge(DRIVER_WS, {
      expected_revision: h.store.snapshot(DRIVER_WS).revision,
      entries: [{ bead_id: 'UI-root' }]
    });

    await h.driver.onAction(
      'UI-root',
      { kind: 'check_followup' },
      rootIntent(h)
    );

    expect(h.store.snapshot(DRIVER_WS).merge_queue).toEqual([]);
    expect(rootIntent(h).phase).toBe('waiting_followup');
  });

  test('reads the linked follow-ups once per process from coordinator passes', async () => {
    const h = waitHarness();
    await driveOnce(h.store, h.driver);
    h.findIssue.mockClear();
    const coordinator = coordinatorOver(h);

    await coordinator.reconcile();
    await coordinator.reconcile();

    expect(h.findIssue.mock.calls.map(([id]) => id)).toEqual(['UI-fix1']);
  });

  /**
   * The revision 33663 shape (UI-5gf9): the root's `pr_wait` row holds `s1`,
   * `s2` is empty, and the named beads wait in `s1` in order.
   *
   * @param {string[]} serial - Bead ids seated in `s1`.
   */
  function serialLaneStore(serial) {
    const seeded = seededCompletionStore();
    seeded.setSerialLaneCount(DRIVER_WS, {
      expected_revision: seeded.snapshot(DRIVER_WS).revision,
      count: 2
    });
    for (const bead_id of serial) {
      seeded.place(DRIVER_WS, {
        expected_revision: seeded.snapshot(DRIVER_WS).revision,
        bead_id,
        lane: 's1'
      });
    }
    const snapshot = seeded.snapshot(DRIVER_WS, { copy: true });
    snapshot.attempts['att-root'].serial_lane_id = 's1';
    snapshot.pr_wait[0].serial_lane_id = 's1';
    const file = queueFile({
      ...snapshot,
      repo_operations: { 'verify-one': failedVerifyOperation() }
    });
    return createQueueStore({ filePathFor: () => file });
  }

  /**
   * @param {ReturnType<typeof waitHarness>} h
   */
  function laneIds(h) {
    const q = h.store.snapshot(DRIVER_WS);
    return {
      parallel: q.queue.map((/** @type {any} */ entry) => entry.bead_id),
      s1: q.serial_lanes[0].entries.map(
        (/** @type {any} */ entry) => entry.bead_id
      )
    };
  }

  test('moves a linked follow-up waiting in a serial lane to the parallel lane', async () => {
    const h = waitHarness({
      store: serialLaneStore(['UI-a', 'UI-b', 'UI-c', 'UI-fix1'])
    });

    await driveOnce(h.store, h.driver);

    expect(laneIds(h)).toEqual({
      parallel: ['UI-fix1'],
      s1: ['UI-a', 'UI-b', 'UI-c']
    });
  });

  test('records the lane move on the root timeline', async () => {
    const h = waitHarness({
      store: serialLaneStore(['UI-a', 'UI-fix1'])
    });

    await driveOnce(h.store, h.driver);

    expect(
      h.append.mock.calls
        .map(([event]) => event)
        .filter((event) => event.summary.includes('병렬 레인'))
        .map(({ summary, detail }) => ({ summary, detail }))
    ).toEqual([
      {
        summary:
          '머지 대기 — 후속 1건 직렬 레인 → 병렬 레인으로 옮김: UI-fix1(s1)',
        detail: 'UI-fix1(s1)'
      }
    ]);
  });

  test('moves a follow-up seated in a serial lane after the wait began on a later pass', async () => {
    const h = waitHarness({ store: serialLaneStore(['UI-a']) });
    await driveOnce(h.store, h.driver);
    const coordinator = coordinatorOver(h);
    await coordinator.reconcile();
    h.store.place(DRIVER_WS, {
      expected_revision: h.store.snapshot(DRIVER_WS).revision,
      bead_id: 'UI-fix1',
      lane: 's1'
    });

    await coordinator.reconcile();

    expect(laneIds(h)).toEqual({ parallel: ['UI-fix1'], s1: ['UI-a'] });
  });

  test.each([
    ['throws', () => Promise.reject(new Error('fetch failed'))],
    ['answers no base', async () => ({ ok: false, step: 'fetch' })]
  ])(
    'fetches the base again from the next pass after a fetch that %s',
    async (_label, failedFetch) => {
      const h = waitHarness();
      await driveOnce(h.store, h.driver);
      h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };
      h.resolveBase.mockImplementationOnce(/** @type {any} */ (failedFetch));
      await coordinatorOver(h).reconcile();
      h.resolveBase.mockResolvedValue({
        ok: true,
        base: 'main',
        base_oid: MOVED_BASE
      });

      await coordinatorOver(h).reconcile();

      expect(rootIntent(h)).toMatchObject({
        phase: 'gating',
        followup_wait: { head_sha: RED_HEAD, outcome: 'base_moved' }
      });
    }
  );

  test('re-checks a follow-up that closed during the base-only verify', async () => {
    const h = waitHarness();
    h.awaitCompletionBaseVerify.mockImplementation(async () => {
      h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'closed' };
      await h.driver.onIssuesChanged();
      return {
        operation_id: 'base-op',
        state: 'failed',
        reason: 'script_failed'
      };
    });

    await driveOnce(h.store, h.driver);

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed:후속 UI-fix1 끝남·base 그대로' }
    });
  });

  test('holds a foreign target verify failure without reading follow-ups', async () => {
    const h = waitHarness({
      operations: {
        'verify-one': failedVerifyOperation({ repo_id: '/foreign/target' })
      }
    });

    await driveOnce(h.store, h.driver);

    expect(rootIntent(h).phase).toBe('holding');
    expect(h.findIssue).not.toHaveBeenCalled();
    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
  });

  /**
   * A restarted store whose wait stopped at `base_verifying`.
   *
   * @param {Record<string, any>} wait_patch
   * @param {Record<string, any>} [operations]
   */
  async function baseVerifyingStore(wait_patch, operations = {}) {
    const first = waitHarness();
    await driveOnce(first.store, first.driver);
    const snapshot = first.store.snapshot(DRIVER_WS);
    const waiting = snapshot.completion_intents['UI-root'];
    const file = queueFile({
      ...snapshot,
      completion_intents: {
        'UI-root': {
          ...waiting,
          followup_wait: {
            ...waiting.followup_wait,
            stage: 'base_verifying',
            deadline_at: null,
            ...wait_patch
          }
        }
      },
      repo_operations: { ...snapshot.repo_operations, ...operations }
    });
    return createQueueStore({ filePathFor: () => file });
  }

  test('starts the base-only verify again for a wait that never recorded it', async () => {
    const h = waitHarness({
      store: await baseVerifyingStore({ base_op_id: null })
    });

    await coordinatorOver(h).reconcile();

    expect(h.startCompletionBaseVerify).toHaveBeenCalledExactlyOnceWith(
      'UI-root',
      { target_base: 'main', base_sha: RED_BASE }
    );
    expect(rootIntent(h).followup_wait).toMatchObject({
      stage: 'base_verifying',
      base_op_id: 'base-op'
    });
  });

  test.each([false, true])(
    'resumes a refused base-only verify with the original hold authority (from_hold %s)',
    async (from_hold) => {
      const kick = vi.fn();
      const refusal = vi.fn(async () => null);
      const h = waitHarness({
        store: await baseVerifyingStore({ base_op_id: null, from_hold }),
        verifyRepair: { headRef: vi.fn(async () => 'UI-root'), refusal, kick }
      });
      h.startCompletionBaseVerify.mockResolvedValueOnce({
        ok: false,
        operation_id: '',
        timeout_ms: 0
      });

      await coordinatorOver(h).reconcile();

      const snapshot = h.store.snapshot(DRIVER_WS);
      if (from_hold) {
        expect(rootIntent(h)).toMatchObject({
          phase: 'holding',
          hold: {
            reason: 'script_failed:대기 종료: base_verify_not_script_failed'
          }
        });
        expect(refusal).not.toHaveBeenCalled();
      } else {
        expect(snapshot.verify_repairs[PR_URL]).toMatchObject({
          count: 0,
          reservation: { launched: false, head_ref: 'UI-root' }
        });
        expect(kick).toHaveBeenCalledOnce();
        expect(h.hold).not.toHaveBeenCalled();
      }
    }
  );

  test('holds a lost base verification without starting another operation', async () => {
    const h = waitHarness({
      store: await baseVerifyingStore({
        base_op_id: 'missing',
        from_hold: true
      })
    });

    await coordinatorOver(h).reconcile();

    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    expect(rootIntent(h).phase).toBe('holding');
  });

  test('ends a cancelled base-only verification after restart without starting repair', async () => {
    const kick = vi.fn();
    const h = waitHarness({
      store: await baseVerifyingStore(
        { base_op_id: 'base-op' },
        {
          'base-op': failedVerifyOperation({
            target: 'base_only',
            target_sha: RED_BASE,
            verify_head_sha: RED_BASE,
            state: 'cancelled',
            failure: null,
            retry: null,
            cancellation_reason: 'user_request'
          })
        }
      ),
      verifyRepair: {
        headRef: vi.fn(async () => 'UI-root'),
        refusal: vi.fn(async () => null),
        kick
      }
    });

    await coordinatorOver(h).reconcile();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'repo_operation_cancelled' }
    });
    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
  });

  test('ends a wait whose base-only verify never got a seat in the failure of the PR', async () => {
    const h = waitHarness({
      store: await baseVerifyingStore(
        { base_op_id: 'base-op', from_hold: true },
        {
          'base-op': failedVerifyOperation({
            target: 'base_only',
            target_sha: RED_BASE,
            verify_head_sha: RED_BASE,
            state: 'cancelled',
            failure: null,
            retry: null,
            cancellation_reason: 'seat_wait_expired'
          })
        }
      )
    });

    await coordinatorOver(h).reconcile();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: {
        reason: 'script_failed:대기 종료: base_verify_not_script_failed'
      }
    });
  });

  test('leaves a running base-only verify to the operation ledger', async () => {
    const h = waitHarness({
      store: await baseVerifyingStore(
        { base_op_id: 'base-op' },
        {
          'base-op': failedVerifyOperation({
            target: 'base_only',
            target_sha: RED_BASE,
            verify_head_sha: RED_BASE,
            timeout_mode: 'progress',
            timeout_ms: 600_000,
            state: 'running',
            failure: null,
            retry: null,
            exit_code: null,
            finished_at: null
          })
        }
      )
    });

    h.clock.now += LIMIT_MS;
    await coordinatorOver(h).reconcile();

    expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    expect(h.awaitCompletionBaseVerify).not.toHaveBeenCalled();
    expect(rootIntent(h).followup_wait?.stage).toBe('base_verifying');
  });

  test('holds a base-only verify that outlived the wait limit', async () => {
    const h = waitHarness({
      store: await baseVerifyingStore({ base_op_id: 'base-op' })
    });
    h.clock.now = 100 + LIMIT_MS;

    await coordinatorOver(h).reconcile();

    expect(rootIntent(h)).toMatchObject({
      phase: 'holding',
      hold: { reason: 'script_failed:대기 상한 48시간' }
    });
  });

  describe('hold-time link observation (UI-nqbx)', () => {
    const BEFORE_HOLD = '1970-01-01T00:00:00.050Z';
    const AFTER_HOLD = '1970-01-01T00:00:00.200Z';
    const EXIT_TOKENS = [
      'base_verify_not_script_failed',
      'reverify_failed',
      'linked_followups_settled_base_unchanged',
      'wait_limit'
    ];

    /**
     * A row held on its verify failure while its only declared follow-up had
     * closed before the hold, with every effect spy cleared.
     *
     * @param {Parameters<typeof waitHarness>[0]} [options]
     */
    async function heldHarness(options = {}) {
      const h = waitHarness({
        ...options,
        issues: {
          'UI-fix1': {
            id: 'UI-fix1',
            status: 'closed',
            closed_at: BEFORE_HOLD,
            metadata: {}
          },
          ...options.issues
        }
      });
      await driveOnce(h.store, h.driver);
      await settle();
      clearEffects(h);
      return h;
    }

    /**
     * @param {ReturnType<typeof waitHarness>} h
     */
    function clearEffects(h) {
      for (const spy of [
        h.hold,
        h.needsHuman,
        h.comment,
        h.append,
        h.conversation.launchForBead,
        h.startCompletionBaseVerify,
        h.awaitCompletionBaseVerify,
        h.completionGate,
        h.resolveBase,
        h.findIssue
      ]) {
        spy.mockClear();
      }
    }

    /**
     * Reopen the declared follow-up and deliver the bd change event.
     *
     * @param {ReturnType<typeof waitHarness>} h
     */
    async function linkLive(h) {
      h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'open', metadata: {} };
      await h.driver.onIssuesChanged();
      await settle();
    }

    /**
     * Close the declared follow-up after the hold and deliver the bd change
     * event.
     *
     * @param {ReturnType<typeof waitHarness>} h
     */
    async function linkSettled(h) {
      h.issues['UI-fix1'] = {
        id: 'UI-fix1',
        status: 'closed',
        closed_at: AFTER_HOLD,
        metadata: {}
      };
      await h.driver.onIssuesChanged();
      await settle();
    }

    /** @param {ReturnType<typeof waitHarness>} h */
    function baseMoves(h) {
      h.resolveBase.mockResolvedValue({
        ok: true,
        base: 'main',
        base_oid: MOVED_BASE
      });
    }

    /**
     * A hold-entered wait driven to one of its four hold exits.
     *
     * @param {string} token
     */
    async function exitedVia(token) {
      const h = await heldHarness(
        token === 'base_verify_not_script_failed'
          ? {
              baseVerdict: {
                operation_id: 'base-op',
                state: 'succeeded',
                reason: null
              }
            }
          : {}
      );
      await linkLive(h);
      if (token === 'reverify_failed') {
        baseMoves(h);
        await linkSettled(h);
        h.completionGate.mockResolvedValue(
          holdGate({
            base_sha: MOVED_BASE,
            subject: { ...intent().subject, base_sha: MOVED_BASE }
          })
        );
        await driveOnce(h.store, h.driver);
        await settle();
      } else if (token === 'linked_followups_settled_base_unchanged') {
        await linkSettled(h);
      } else if (token === 'wait_limit') {
        h.clock.now = 100 + LIMIT_MS;
        await h.driver.onIssuesChanged();
        await settle();
      }
      return h;
    }

    /**
     * @param {ReturnType<typeof waitHarness>} h
     * @param {string} prefix
     */
    function timelineSeqs(h, prefix) {
      return h.append.mock.calls
        .map(([event]) => event.seq)
        .filter((seq) => String(seq).startsWith(prefix));
    }

    test('joins the wait from a hold once a live declared follow-up appears', async () => {
      const h = await heldHarness();

      await linkLive(h);

      expect(rootIntent(h)).toMatchObject({
        phase: 'waiting_followup',
        auto_resolution: { class: 'base_red_followup' },
        followup_wait: {
          head_sha: RED_HEAD,
          base_sha: RED_BASE,
          links: ['UI-fix1'],
          base_op_id: 'base-op',
          stage: 'waiting',
          deadline_at: 100 + LIMIT_MS,
          outcome: null,
          from_hold: true
        }
      });
    });

    test('runs the base-only verify once on the base the hold failed on', async () => {
      const h = await heldHarness();

      await linkLive(h);

      expect(h.startCompletionBaseVerify).toHaveBeenCalledExactlyOnceWith(
        'UI-root',
        { target_base: 'main', base_sha: RED_BASE }
      );
    });

    test('sends no push, comment or conversation when a hold joins the wait', async () => {
      const h = await heldHarness();

      await linkLive(h);

      expect(h.hold).not.toHaveBeenCalled();
      expect(h.needsHuman).not.toHaveBeenCalled();
      expect(h.comment).not.toHaveBeenCalled();
      expect(h.conversation.launchForBead).not.toHaveBeenCalled();
    });

    test('records the hold-entry wait line on the root timeline', async () => {
      const h = await heldHarness();

      await linkLive(h);

      expect(
        h.append.mock.calls.map(([event]) => [event.seq, event.summary])
      ).toEqual([
        [
          `wait:${RED_HEAD}`,
          '머지 대기 — 보류 중 후속 UI-fix1 연결 · base도 검증 실패 · 착지 대기'
        ]
      ]);
    });

    test('keeps the hold record while the joined wait verifies the base', async () => {
      const h = await heldHarness();
      h.awaitCompletionBaseVerify.mockImplementation(
        () => new Promise(() => {})
      );

      h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'open', metadata: {} };
      h.driver.onIssuesChanged();
      await settle();

      expect(rootIntent(h)).toMatchObject({
        phase: 'waiting_followup',
        followup_wait: { stage: 'base_verifying', from_hold: true },
        hold: { cause: 'verify_failure', head_sha: RED_HEAD }
      });
    });

    test('never joins the wait from a repair handoff Bead the root does not declare', async () => {
      const h = await heldHarness({
        operations: {
          'verify-one': failedVerifyOperation({
            recovery: {
              classification: 'local_code_defect',
              disposition: 'repair',
              reason: null,
              code_defect: true,
              prover: 'deterministic_owned_script_failure',
              handoff: {
                key: '1'.repeat(64),
                state: 'bead_recorded',
                handoff_bead_id: 'UI-rep1',
                reserved_at: 1,
                recorded_at: 2,
                error: null
              }
            }
          })
        },
        issues: {
          'UI-root': { id: 'UI-root', status: 'in_progress', metadata: {} },
          'UI-rep1': {
            id: 'UI-rep1',
            status: 'closed',
            closed_at: BEFORE_HOLD,
            metadata: {}
          }
        }
      });

      h.issues['UI-rep1'] = { id: 'UI-rep1', status: 'open', metadata: {} };
      await h.driver.onIssuesChanged();
      await settle();

      expect(rootIntent(h).phase).toBe('holding');
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('writes nothing for a declared follow-up that closed before the hold', async () => {
      const h = await heldHarness();
      const revision = h.store.snapshot(DRIVER_WS).revision;

      await h.driver.onIssuesChanged();
      await coordinatorOver(h).reconcile();
      await settle();

      expect(h.store.snapshot(DRIVER_WS).revision).toBe(revision);
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('writes nothing for a live follow-up the root does not declare', async () => {
      const h = await heldHarness({
        issues: {
          'UI-root': { id: 'UI-root', status: 'in_progress', metadata: {} }
        }
      });
      const revision = h.store.snapshot(DRIVER_WS).revision;

      await linkLive(h);

      expect(rootIntent(h).phase).toBe('holding');
      expect(h.store.snapshot(DRIVER_WS).revision).toBe(revision);
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('writes nothing for a live follow-up when the failed verify spent no retry', async () => {
      const operation = failedVerifyOperation();
      const h = await heldHarness({
        operations: {
          'verify-one': {
            ...operation,
            retry: { ...operation.retry, outcome: 'not_applicable' }
          }
        }
      });
      const revision = h.store.snapshot(DRIVER_WS).revision;

      await linkLive(h);

      expect(rootIntent(h).phase).toBe('holding');
      expect(h.store.snapshot(DRIVER_WS).revision).toBe(revision);
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('merges after the re-verify once the joined follow-up settles on a moved base', async () => {
      const h = await heldHarness();
      await linkLive(h);
      baseMoves(h);
      await linkSettled(h);
      h.completionGate.mockResolvedValue(recheckGate(h));

      const { action } = await driveOnce(h.store, h.driver);

      expect(action).toEqual({ kind: 'merge_subject' });
    });

    test('returns a hold whose follow-up settled after it to gating on a moved base', async () => {
      const h = await heldHarness();
      baseMoves(h);

      await linkSettled(h);

      expect(rootIntent(h)).toMatchObject({
        phase: 'gating',
        followup_wait: {
          links: ['UI-fix1'],
          outcome: 'base_moved',
          from_hold: true
        }
      });
      expect(h.startCompletionBaseVerify).toHaveBeenCalledTimes(1);
    });

    test.each(EXIT_TOKENS)('holds with the %s exit tail', async (token) => {
      const h = await exitedVia(token);

      expect(rootIntent(h)).toMatchObject({
        phase: 'holding',
        hold: { reason: `script_failed:대기 종료: ${token}` }
      });
    });

    test.each(EXIT_TOKENS)(
      'announces the %s exit once with push, comment, timeline line and conversation',
      async (token) => {
        const h = await exitedVia(token);

        expect(h.hold).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            reason: `script_failed:대기 종료: ${token}`,
            next_action: '수정 커밋 push(자동 재검증) 또는 [세션에서 이어가기]'
          })
        );
        expect(h.comment).toHaveBeenCalledTimes(1);
        expect(timelineSeqs(h, 'hold-exit:')).toEqual([
          `hold-exit:${PR_URL}:${RED_HEAD}`
        ]);
        expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
      }
    );

    test.each(EXIT_TOKENS)(
      'neither waits nor announces again on the same head after the %s exit',
      async (token) => {
        const h = await exitedVia(token);
        const verifies = h.startCompletionBaseVerify.mock.calls.length;
        clearEffects(h);
        h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'open', metadata: {} };

        await h.driver.onIssuesChanged();
        await coordinatorOver(h).reconcile();
        await settle();

        expect(rootIntent(h).phase).toBe('holding');
        expect(h.startCompletionBaseVerify.mock.calls.length).toBe(0);
        expect(verifies).toBeGreaterThan(0);
        expect(h.hold).not.toHaveBeenCalled();
        expect(h.comment).not.toHaveBeenCalled();
        expect(h.conversation.launchForBead).not.toHaveBeenCalled();
      }
    );

    test.each(EXIT_TOKENS)(
      'neither waits nor announces again after a restart following the %s exit',
      async (token) => {
        const h = await exitedVia(token);
        const r = waitHarness({
          store: restartedStore(h),
          issues: {
            'UI-fix1': { id: 'UI-fix1', status: 'open', metadata: {} }
          }
        });
        r.clock.now = h.clock.now;

        await coordinatorOver(r).reconcile();
        await r.driver.onIssuesChanged();
        await settle();

        expect(rootIntent(r).phase).toBe('holding');
        expect(r.startCompletionBaseVerify).not.toHaveBeenCalled();
        expect(r.hold).not.toHaveBeenCalled();
        expect(r.comment).not.toHaveBeenCalled();
        expect(r.conversation.launchForBead).not.toHaveBeenCalled();
      }
    );

    test('writes no wait while auto-merge is off', async () => {
      const h = await heldHarness();
      h.store.toggleAutoMerge(DRIVER_WS, {
        expected_revision: h.store.snapshot(DRIVER_WS).revision,
        on: false
      });

      await linkLive(h);

      expect(rootIntent(h).phase).toBe('holding');
      expect(rootIntent(h)).not.toHaveProperty('followup_wait');
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('leaves a manual merge request made during the link read queued', async () => {
      const h = await heldHarness();
      h.findIssue.mockImplementationOnce(async (/** @type {string} */ id) => {
        h.store.enqueueMergeManual(DRIVER_WS, {
          expected_revision: h.store.snapshot(DRIVER_WS).revision,
          entries: [
            { bead_id: 'UI-root', head_sha: RED_HEAD, target_base: 'main' }
          ]
        });
        return h.issues[id] ?? null;
      });

      await linkLive(h);

      expect(
        h.store.snapshot(DRIVER_WS).merge_queue.map((entry) => entry.bead_id)
      ).toEqual(['UI-root']);
      expect(rootIntent(h)).not.toHaveProperty('followup_wait');
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('writes no wait when the hold changed during the link read', async () => {
      const h = await heldHarness();
      h.findIssue.mockImplementationOnce(async (/** @type {string} */ id) => {
        const held = /** @type {import('./queue-store.js').CompletionHold} */ (
          rootIntent(h).hold
        );
        h.store.holdCompletionIntent(DRIVER_WS, {
          root_bead_id: 'UI-root',
          hold: { ...held, at: held.at + 1 }
        });
        return h.issues[id] ?? null;
      });

      await linkLive(h);

      expect(rootIntent(h).phase).toBe('holding');
      expect(rootIntent(h)).not.toHaveProperty('followup_wait');
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('writes nothing when the root read fails', async () => {
      const h = await heldHarness();
      h.issues['UI-root'] = new Error('bd unavailable');
      const revision = h.store.snapshot(DRIVER_WS).revision;

      await linkLive(h);

      expect(h.store.snapshot(DRIVER_WS).revision).toBe(revision);
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('writes nothing when a follow-up read fails', async () => {
      const h = await heldHarness();
      const revision = h.store.snapshot(DRIVER_WS).revision;
      h.issues['UI-fix1'] = new Error('bd unavailable');

      await h.driver.onIssuesChanged();
      await settle();

      expect(h.store.snapshot(DRIVER_WS).revision).toBe(revision);
      expect(h.startCompletionBaseVerify).not.toHaveBeenCalled();
    });

    test('judges a failed read again on the next coordinator pass', async () => {
      const h = await heldHarness();
      h.issues['UI-fix1'] = new Error('bd unavailable');
      await coordinatorOver(h).reconcile();
      await settle();
      h.issues['UI-fix1'] = { id: 'UI-fix1', status: 'open', metadata: {} };

      await coordinatorOver(h).reconcile();
      await settle();

      expect(rootIntent(h).phase).toBe('waiting_followup');
    });

    test('observes a link already present after a restart on the first coordinator pass', async () => {
      const first = await heldHarness();
      const h = waitHarness({
        store: restartedStore(first),
        issues: { 'UI-fix1': { id: 'UI-fix1', status: 'open', metadata: {} } }
      });

      await coordinatorOver(h).reconcile();
      await settle();

      expect(rootIntent(h)).toMatchObject({
        phase: 'waiting_followup',
        followup_wait: { links: ['UI-fix1'], from_hold: true }
      });
    });

    test('defers the return conversation while the first conversation window is live', async () => {
      const h = await heldHarness();
      h.store.recordInteractiveSession(DRIVER_WS, {
        bead_id: 'UI-root',
        kind: 'resolve',
        provider: 'claude',
        pane_id: '%1',
        tmux_session: 'interactive',
        tmux_window: 'resolve',
        launched_at: 10,
        state: 'live'
      });
      await linkLive(h);

      await linkSettled(h);

      expect(h.conversation.launchForBead).not.toHaveBeenCalled();
      expect(rootIntent(h).hold_return).toMatchObject({
        pr_url: PR_URL,
        head_sha: RED_HEAD
      });
    });

    test('launches the deferred return conversation once the window settles', async () => {
      const h = await heldHarness();
      h.store.recordInteractiveSession(DRIVER_WS, {
        bead_id: 'UI-root',
        kind: 'resolve',
        provider: 'claude',
        pane_id: '%1',
        tmux_session: 'interactive',
        tmux_window: 'resolve',
        launched_at: 10,
        state: 'live'
      });
      await linkLive(h);
      await linkSettled(h);
      h.store.markInteractiveSessionsSettled(DRIVER_WS, 'UI-root', 'done');

      await coordinatorOver(h).reconcile();
      await settle();
      await coordinatorOver(h).reconcile();
      await settle();

      expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
      expect(rootIntent(h)).not.toHaveProperty('hold_return');
    });

    test('launches the deferred return conversation once across a restart', async () => {
      const first = await heldHarness();
      first.store.recordInteractiveSession(DRIVER_WS, {
        bead_id: 'UI-root',
        kind: 'resolve',
        provider: 'claude',
        pane_id: '%1',
        tmux_session: 'interactive',
        tmux_window: 'resolve',
        launched_at: 10,
        state: 'live'
      });
      await linkLive(first);
      await linkSettled(first);
      first.store.markInteractiveSessionsSettled(DRIVER_WS, 'UI-root', 'done');
      const h = waitHarness({
        store: restartedStore(first),
        issues: {
          'UI-fix1': {
            id: 'UI-fix1',
            status: 'closed',
            closed_at: AFTER_HOLD,
            metadata: {}
          }
        }
      });

      await coordinatorOver(h).reconcile();
      await settle();
      await coordinatorOver(h).reconcile();
      await settle();

      expect(first.conversation.launchForBead).not.toHaveBeenCalled();
      expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
    });

    test('keeps the return request when the launch finds the window still running', async () => {
      const h = await heldHarness();
      h.conversation.launchForBead.mockResolvedValue({
        session: 'already_running'
      });
      await linkLive(h);

      await linkSettled(h);

      expect(h.conversation.launchForBead).toHaveBeenCalledTimes(1);
      expect(rootIntent(h).hold_return).toMatchObject({ head_sha: RED_HEAD });
    });

    test('writes nothing when the return launch does not happen again', async () => {
      const h = await heldHarness();
      h.conversation.launchForBead.mockRejectedValue(new Error('tmux gone'));
      await linkLive(h);
      await linkSettled(h);
      const revision = h.store.snapshot(DRIVER_WS).revision;

      await coordinatorOver(h).reconcile();
      await settle();

      expect(h.conversation.launchForBead).toHaveBeenCalledTimes(2);
      expect(h.store.snapshot(DRIVER_WS).revision).toBe(revision);
    });

    test('spends a request whose conversation launched before a restart instead of launching again', async () => {
      const first = await heldHarness();
      first.conversation.launchForBead.mockReturnValue(new Promise(() => {}));
      await linkLive(first);
      await linkSettled(first);
      const requested_at = /** @type {any} */ (rootIntent(first)).hold_return
        .requested_at;
      first.store.recordInteractiveSession(DRIVER_WS, {
        bead_id: 'UI-root',
        kind: 'resolve',
        provider: 'claude',
        pane_id: '%2',
        tmux_session: 'interactive',
        tmux_window: 'resolve',
        launched_at: requested_at,
        state: 'live'
      });
      const h = waitHarness({
        store: restartedStore(first),
        issues: {
          'UI-fix1': {
            id: 'UI-fix1',
            status: 'closed',
            closed_at: AFTER_HOLD,
            metadata: {}
          }
        }
      });

      await coordinatorOver(h).reconcile();
      await settle();

      expect(h.conversation.launchForBead).not.toHaveBeenCalled();
      expect(rootIntent(h)).not.toHaveProperty('hold_return');
    });

    describe('recovery from a missed observation over the real verify path', () => {
      const TREE = '3'.repeat(40);
      const VERIFY_CONFIG = '[verify]\nscript = "repo-ops/script/verify"';
      const PR_DETAIL = {
        number: 1,
        url: PR_URL,
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-root',
        base_ref: 'main',
        head_sha: RED_HEAD
      };

      /** A git stand-in that answers the verify policy reads of any commit. */
      function verifyGit() {
        return vi.fn(async (/** @type {string[]} */ args) => {
          if (args[0] === 'show') {
            return { code: 0, stdout: VERIFY_CONFIG, stderr: '' };
          }
          if (args[0] === 'ls-tree') {
            return args.at(-1) === 'repo-ops/config.toml'
              ? {
                  code: 0,
                  stdout: `100644 blob ${'4'.repeat(40)}\trepo-ops/config.toml`,
                  stderr: ''
                }
              : {
                  code: 0,
                  stdout: `100755 blob ${'5'.repeat(40)}\trepo-ops/script/verify`,
                  stderr: ''
                };
          }
          return { code: 0, stdout: '', stderr: '' };
        });
      }

      /**
       * A real repo operation coordinator over `store` whose verify runs
       * exit 0 at once, and the PR poller that feeds it.
       *
       * @param {ReturnType<typeof createQueueStore>} store
       * @param {string} repo
       * @param {{ starts: string[] }} world
       */
      function verifyPath(store, repo, world) {
        /** @type {Map<string, { exit_code: number, signal: null }>} */
        const markers = new Map();
        const operations = createRepoOperationCoordinator({
          workspace: DRIVER_WS,
          repo,
          store,
          now: () => 102,
          locks: createLockManager(),
          gitRun: /** @type {never} */ (verifyGit()),
          runner: /** @type {never} */ ({
            start: async (/** @type {any} */ input) => {
              world.starts.push(input.operation_id);
              markers.set(input.operation_id, { exit_code: 0, signal: null });
              return {
                ok: true,
                process_identity: { pid: 2, pgid: 2, started_at: 2 },
                log_path: path.join(repo, `${input.operation_id}.log`)
              };
            },
            readMarker: (
              /** @type {string} */ _workspace,
              /** @type {string} */ operation_id
            ) => markers.get(operation_id) ?? null,
            readLaunchMarker: () => null,
            processController: { probe: () => ({ state: 'owned' }) }
          }),
          transition: /** @type {never} */ ({
            materialize: async () => ({
              ok: true,
              path: path.join(repo, 'script')
            }),
            reclaim: () => {}
          }),
          verifyCheckout: /** @type {never} */ ({
            materialize: async () => ({ ok: true, path: repo, tree_sha: TREE }),
            verify: async () => ({ ok: true }),
            cleanup: async () => {}
          })
        });
        const poller = createPrPoller({
          workspace: DRIVER_WS,
          repo,
          store,
          observations: getWorkerRuntime().prObservations,
          getSubscriberCount: () => 0,
          gh: {
            prDetail: async () => ({ state: 'ok', data: PR_DETAIL })
          },
          readIssue: async () => ({ metadata: { route: 'quick_fix' } }),
          resolveBase: async () =>
            /** @type {any} */ ({
              ok: true,
              base: 'main',
              base_oid: MOVED_BASE
            }),
          repoOperations: operations
        });
        return { operations, poller };
      }

      test.each([true, false])(
        'recovers one repair through three pauses and merges once after restart (already verified %s)',
        async (verified) => {
          const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-repair-'));
          tmp_dirs.push(repo);
          const seed = seededCompletionStore().snapshot(DRIVER_WS);
          const cause = 'session_failed:no_result';
          const retry = {
            bead_id: 'UI-root',
            cause,
            attempts: 1,
            origin_attempt_id: 'last',
            next_at: 500
          };
          const shared = {
            bead_id: 'UI-root',
            repo,
            target_base: 'main',
            base_oid: RED_BASE,
            conflict_resolution: true,
            status: 'paused',
            head_oid: NEW_HEAD
          };
          const file = queueFile({
            ...seed,
            attempts: {
              ...seed.attempts,
              repair: {
                ...shared,
                attempt_id: 'repair',
                verify_repair: true,
                finished_at: 5
              },
              second: {
                ...shared,
                attempt_id: 'second',
                resumed_from: 'repair',
                finished_at: 7
              },
              third: {
                ...shared,
                attempt_id: 'third',
                resumed_from: 'second',
                finished_at: 9
              },
              last: {
                ...shared,
                attempt_id: 'last',
                resumed_from: 'third',
                status: 'retry_wait',
                cause,
                head_oid: RED_HEAD,
                finished_at: 11,
                retry: { ...retry, max: 3 }
              }
            },
            lineages: [retry],
            completion_intents: {
              'UI-root': intent({
                phase: 'merging',
                active_op: mergeOperation()
              })
            },
            merge_queue: [
              {
                bead_id: 'UI-root',
                resolution_rounds: 1,
                rebase_rounds: 1,
                resolution: {
                  state: 'yielded',
                  yielded_at: 12,
                  deadline_at: 10,
                  settled_at: null,
                  attempt_id: 'last',
                  subject_bead_id: 'UI-root',
                  dispatch_head_sha: RED_HEAD,
                  head_ref: 'UI-root',
                  base_ref: 'main'
                }
              }
            ],
            verify_repairs: {
              [PR_URL]: { bead_id: 'UI-root', count: 1, reservation: null }
            },
            repo_operations: {
              failed: failedVerifyOperation({
                repo_id: repo,
                subjects: [{ bead_id: 'UI-root', merged_sha: NEW_HEAD }],
                verify_head_sha: NEW_HEAD,
                verify_head_shas: [NEW_HEAD],
                target_sha: NEW_HEAD
              })
            }
          });
          const open = () => createQueueStore({ filePathFor: () => file });
          const world = { starts: /** @type {string[]} */ ([]) };
          /** @param {ReturnType<typeof open>} store */
          async function verify(store) {
            const { operations } = verifyPath(store, repo, world);
            const op = await operations.ensureVerify({
              repo,
              origin: 'origin',
              target_base: 'main',
              base_sha: MOVED_BASE,
              head_sha: RED_HEAD,
              bead_id: 'UI-root',
              pr_number: 1,
              script_path: 'repo-ops/script/verify'
            });
            if (!op.ok || !op.operation_id) {
              throw new Error('verify reservation failed');
            }
            return operations.waitForTerminal(op.operation_id, {
              head_sha: RED_HEAD,
              timeout_ms: op.timeout_ms
            });
          }
          if (verified) {
            await verify(open());
            world.starts.length = 0;
          }
          const store = open();
          const observeConflict = vi.fn(async () => ({
            ...PR_DETAIL,
            ancestry: 'ancestor',
            base_sha: MOVED_BASE
          }));
          const driver = actionDriver(store, {
            repo,
            prActions: { observeConflict }
          });

          const results = await Promise.all([
            driver.recoverConflict('UI-root'),
            driver.recoverConflict('UI-root')
          ]);

          expect(
            results.filter((r) => r === 'recovered'),
            JSON.stringify(results)
          ).toHaveLength(1);
          expect(observeConflict).toHaveBeenCalledWith(
            'UI-root',
            PR_URL,
            NEW_HEAD
          );
          const resumed = open();
          expect(resumed.snapshot(DRIVER_WS)).toMatchObject({
            merge_queue: [
              {
                bead_id: 'UI-root',
                resolution: null,
                resolution_rounds: 1,
                rebase_rounds: 1
              }
            ],
            attempts: {
              repair: { status: 'paused' },
              last: { status: 'superseded' }
            },
            lineages: []
          });
          const current = actionDriver(resumed, {
            repo,
            prActions: {
              completionGate: async () => {
                const receipt = await verify(resumed);
                return redGate({
                  base_sha: MOVED_BASE,
                  subject: { ...intent().subject, base_sha: MOVED_BASE },
                  verdict: {
                    enabled: receipt?.state === 'succeeded',
                    tier: 'ready'
                  }
                });
              }
            }
          });
          await driveOnce(resumed, current);
          const merge = vi.fn(async () => {
            resumed.moveToDone(DRIVER_WS, { bead_id: 'UI-root' });
            return {
              ok: true,
              action: /** @type {const} */ ('merged'),
              reason: null
            };
          });
          const queue = createMergeQueue({
            workspace: DRIVER_WS,
            store: resumed,
            merge,
            observePr: async () => ({ state: 'MERGED' }),
            onCompletionResult: current.onMergeResult
          });
          await queue.kick();
          await queue.kick();
          expect(world.starts).toHaveLength(verified ? 0 : 1);
          expect(merge).toHaveBeenCalledOnce();
          expect(
            open().snapshot(DRIVER_WS).completion_intents['UI-root'].phase
          ).toBe('completed');
        }
      );

      /**
       * The UI-lxxf end state: the poller verified the held head on the
       * moved base and the follow-up closed after the hold, all while the
       * hold-time observation never ran. The server comes back, and one
       * coordinator pass, one poller pass and the enroller run in order.
       */
      async function recoveredAfterRestart() {
        const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-hold-repo-'));
        tmp_dirs.push(repo);
        process.env.XDG_STATE_HOME = path.join(repo, 'state');
        const seeded = seededCompletionStore().snapshot(DRIVER_WS);
        const file = queueFile({
          ...seeded,
          attempts: {
            ...seeded.attempts,
            'att-root': {
              ...seeded.attempts['att-root'],
              verify_result: {
                ok: true,
                reason: 'ok',
                pr_url: PR_URL,
                pr_number: 1
              }
            }
          },
          repo_operations: {
            'verify-one': failedVerifyOperation({ repo_id: repo })
          }
        });
        const first = waitHarness({
          store: createQueueStore({ filePathFor: () => file }),
          repo,
          issues: {
            'UI-fix1': {
              id: 'UI-fix1',
              status: 'closed',
              closed_at: BEFORE_HOLD,
              metadata: {}
            }
          }
        });
        await driveOnce(first.store, first.driver);
        await settle();
        const world = { starts: /** @type {string[]} */ ([]) };
        await verifyPath(first.store, repo, world).poller.tick();
        __resetWorkerRuntimeForTest();
        const h = waitHarness({
          store: restartedStore(first),
          repo,
          issues: {
            'UI-fix1': {
              id: 'UI-fix1',
              status: 'closed',
              closed_at: AFTER_HOLD,
              metadata: {}
            }
          }
        });
        baseMoves(h);
        h.gitRun.mockImplementation(verifyGit());
        const policy = {
          declaration_state: /** @type {const} */ ('present'),
          base_sha: MOVED_BASE
        };
        const runtime = getWorkerRuntime();
        const restarted = verifyPath(h.store, repo, world);
        // The real gate's verify step (pr-actions `gateNow`): ensure the
        // verify of the pinned (base, head), then read its receipt.
        h.completionGate.mockImplementation(async () => {
          runtime.prObservations.record(DRIVER_WS, 'UI-root', {
            error: null,
            pr: PR_DETAIL,
            review_receipt: {
              state: await reviewReceiptState(
                { metadata: { route: 'quick_fix' } },
                RED_HEAD,
                undefined
              ),
              head_sha: RED_HEAD
            }
          });
          const ensured = await restarted.operations.ensureVerify({
            repo,
            origin: 'origin',
            retry_requested_at: h.clock.now,
            target_base: 'main',
            base_sha: MOVED_BASE,
            head_sha: RED_HEAD,
            bead_id: 'UI-root',
            pr_number: 1,
            pr_url: PR_URL,
            script_path: 'repo-ops/script/verify'
          });
          const receipt =
            ensured.ok && typeof ensured.operation_id === 'string'
              ? (await restarted.operations.waitForTerminal(
                  ensured.operation_id,
                  { head_sha: RED_HEAD, timeout_ms: ensured.timeout_ms }
                )) ||
                restarted.operations.verifyReceipt(
                  ensured.operation_id,
                  RED_HEAD
                )
              : null;
          if (receipt?.state === 'succeeded' || receipt?.state === 'failed') {
            runtime.prObservations.recordVerify(
              DRIVER_WS,
              'UI-root',
              /** @type {any} */ (receipt)
            );
          }
          const observed = runtime.prObservations.get(DRIVER_WS, 'UI-root');
          return redGate({
            base_sha: MOVED_BASE,
            subject: { ...intent().subject, base_sha: MOVED_BASE },
            evidence: { verify: observed?.verify },
            verdict: evaluateMergeGate(observed, {
              review_receipt_state: observedReviewReceiptState(observed),
              verify_receipt_state: repoOpsVerifyReceiptState(
                policy,
                observed?.verify
              )
            })
          });
        });
        await coordinatorOver(h).reconcile();
        await settle();
        await restarted.poller.tick();
        createAutoMerge({
          workspace: DRIVER_WS,
          store: h.store,
          verifyState: () => policy
        }).enroll();
        return { h, world };
      }

      test('merges the recovered hold without a [머지] click', async () => {
        const { h } = await recoveredAfterRestart();

        const intent_now = rootIntent(h);

        expect(intent_now).toMatchObject({
          phase: 'merging',
          active_op: { kind: 'merge_subject' },
          subject: { head_sha: RED_HEAD }
        });
      });

      test('adopts the verify the poller ran on the moved base instead of running it again', async () => {
        const { h, world } = await recoveredAfterRestart();

        await driveOnce(h.store, h.driver);

        expect(world.starts).toHaveLength(1);
        expect(
          h.store.snapshot(DRIVER_WS).repo_operations[world.starts[0]]
        ).toMatchObject({
          state: 'succeeded',
          effective_base_sha: MOVED_BASE
        });
      });

      test('returns the recovered row to the merge queue', async () => {
        const { h } = await recoveredAfterRestart();

        expect(
          h.store.snapshot(DRIVER_WS).merge_queue.map((entry) => entry.bead_id)
        ).toEqual(['UI-root']);
      });

      test('runs the joined wait from the first coordinator pass after the restart', async () => {
        const { h } = await recoveredAfterRestart();

        expect(rootIntent(h)).toMatchObject({
          followup_wait: { outcome: 'base_moved', from_hold: true }
        });
        expect(h.startCompletionBaseVerify).toHaveBeenCalledExactlyOnceWith(
          'UI-root',
          { target_base: 'main', base_sha: RED_BASE }
        );
      });
    });
  });
});

describe('deploy condition wait in the completion cleanup (dotfiles-rnyd9)', () => {
  const POLICY = {
    failure_code: 'condition_wait',
    interval_ms: 1_000,
    deadline_ms: 10_000
  };
  const MERGED = 'c'.repeat(40);

  /**
   * Settle one automatic deploy of UI-root on the exit-75 condition wait.
   *
   * @param {any} store
   * @param {string} operation_id
   * @param {number} finished_at
   * @param {string} [retry_of]
   */
  function settleWait(store, operation_id, finished_at, retry_of) {
    store.ensureRepoOperation(DRIVER_WS, {
      operation_id,
      repo_id: DRIVER_WS,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-root', merged_sha: MERGED }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      target_sha: 'b'.repeat(40),
      ...(retry_of ? { retry_of } : {})
    });
    if (retry_of) {
      store.supersedeRepoOperation(DRIVER_WS, {
        operation_id: retry_of,
        successor_id: operation_id
      });
    }
    store.settleRepoOperation(DRIVER_WS, {
      operation_id,
      attempt_id:
        store.snapshot(DRIVER_WS).repo_operations[operation_id].attempt_id,
      exit_code: 75,
      signal: null,
      finished_at,
      conversation_target: true,
      failure: {
        code: 'condition_wait',
        fingerprint: 'f',
        detail: '',
        interrupted: false,
        summary: 'live checkout has uncommitted edits'
      }
    });
    store.recordCleanupFailure(DRIVER_WS, {
      bead_id: 'UI-root',
      step: 'repo_operations',
      reason: 'condition_wait',
      summary: 'live checkout has uncommitted edits'
    });
  }

  /**
   * UI-root merged and its cleanup stopped at the deploy step on the chain
   * head `wait-head`, settled at 0.
   *
   * @param {{ now: number, policy?: any, resume?: (root_bead_id: string) => Promise<any> }} input
   */
  function waitingCleanup(input) {
    const store = seededCompletionStore();
    store.setCompletionSubject(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      subject: { ...intent().subject, merged_sha: MERGED }
    });
    settleWait(store, 'wait-head', 0);
    const clock = { now: input.now };
    const needsHuman = vi.fn(async () => {});
    const comment = vi.fn(commentSpy());
    const append = vi.fn();
    const resumeCompletionCleanup = vi.fn(
      input.resume || (async () => ({ ok: false }))
    );
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(), resumeCompletionCleanup },
      bd: { comment },
      notify: { needsHuman },
      timeline: { append },
      now: () => clock.now,
      conditionWaitPolicy: () =>
        input.policy === undefined ? POLICY : input.policy
    });
    /**
     * One coordinator-shaped pass: observe, decide at the clock, act. A
     * stopped or finished intent decides nothing, so it is not observed.
     */
    async function pass() {
      const current = store.snapshot(DRIVER_WS).completion_intents['UI-root'];
      if (current.phase === 'needs_human' || current.phase === 'completed') {
        return null;
      }
      const fact = await driver.observe('UI-root', current);
      const action = decideCompletionAction({
        auto_merge: true,
        intent: current,
        fact,
        now: clock.now
      });
      if (action) {
        await driver.onAction('UI-root', action, current);
      }
      await driver.commentsIdle();
      return action;
    }
    return {
      store,
      driver,
      clock,
      needsHuman,
      comment,
      append,
      resumeCompletionCleanup,
      pass
    };
  }

  test('waits without a terminal before the recheck time', async () => {
    const env = waitingCleanup({ now: 500 });

    const action = await env.pass();

    expect(action).toBeNull();
    expect(
      env.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'cleaning', terminal_reason: null });
    expect(env.needsHuman).not.toHaveBeenCalled();
    expect(env.comment).not.toHaveBeenCalled();
  });

  test('replays the cleanup once the recheck time came', async () => {
    const env = waitingCleanup({ now: 1_500 });

    const action = await env.pass();

    expect(action).toEqual({ kind: 'retry_cleanup' });
    expect(env.resumeCompletionCleanup).toHaveBeenCalledOnce();
  });

  test('completes the intent when the recheck deploy succeeds', async () => {
    /** @type {ReturnType<typeof createQueueStore>|null} */
    let held = null;
    const env = waitingCleanup({
      now: 1_500,
      resume: async () => {
        held?.moveToDone(DRIVER_WS, { bead_id: 'UI-root' });
        return { ok: true, step: null, reason: null };
      }
    });
    held = env.store;

    await env.pass();

    expect(
      env.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'completed', active_op: null });
  });

  test('returns to the wait without spending the cleanup retry budget when the recheck meets the condition again', async () => {
    /** @type {ReturnType<typeof createQueueStore>|null} */
    let held = null;
    const env = waitingCleanup({
      now: 1_500,
      resume: async () => {
        if (held) {
          settleWait(held, 'wait-next', 1_500, 'wait-head');
        }
        return { ok: false, step: 'repo_operations', reason: 'condition_wait' };
      }
    });
    held = env.store;

    await env.pass();
    const next = await env.pass();

    expect(next).toBeNull();
    expect(
      env.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'cleaning',
      active_op: null,
      terminal_reason: null
    });
    expect(
      env.store.snapshot(DRIVER_WS).cleanup_failed['UI-root']
    ).not.toHaveProperty('retry_count');
    expect(env.append).not.toHaveBeenCalled();
    expect(env.needsHuman).not.toHaveBeenCalled();
  });

  test('returns a recovered replay whose successor met the condition again to the wait', async () => {
    const env = waitingCleanup({ now: 1_000 });
    env.store.prepareCompletionOp(DRIVER_WS, {
      root_bead_id: 'UI-root',
      phase: 'cleaning',
      op: {
        op_id: 'cleanup-crashed',
        kind: 'retry_cleanup',
        failure_key: createCompletionFailureKey({
          stage: 'repo_operations',
          reason: 'condition_wait',
          subject_sha: MERGED,
          base_sha: 'b'.repeat(40),
          evidence: {}
        }),
        attempt_id: null,
        status: 'prepared'
      }
    });
    settleWait(env.store, 'wait-next', 1_500, 'wait-head');
    env.clock.now = 1_600;

    const action = await env.pass();

    expect(action).toEqual({ kind: 'reconcile_op' });
    expect(env.resumeCompletionCleanup).not.toHaveBeenCalled();
    expect(
      env.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'cleaning',
      active_op: null,
      terminal_reason: null
    });
    expect(env.needsHuman).not.toHaveBeenCalled();
  });

  test('stops for a person once when the deadline passed', async () => {
    const env = waitingCleanup({ now: 20_000 });

    await env.pass();
    await env.pass();

    expect(
      env.store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'cleanup_failed:condition_wait' }
    });
    expect(env.resumeCompletionCleanup).not.toHaveBeenCalled();
    expect(env.needsHuman).toHaveBeenCalledOnce();
  });

  test('spends the chain head once-mark at the deadline terminal', async () => {
    const env = waitingCleanup({ now: 20_000 });

    await env.pass();

    expect(
      env.store.snapshot(DRIVER_WS).repo_operations['wait-head'].failure_notice
        ?.consumed_at
    ).toEqual(expect.any(Number));
  });

  test('stops a condition-wait cleanup as before under a pin without the wait', async () => {
    const env = waitingCleanup({ now: 1_500, policy: null });

    const action = await env.pass();

    expect(action).toEqual({
      kind: 'needs_human',
      reason: 'cleanup_failed:condition_wait',
      terminal: true
    });
    expect(env.resumeCompletionCleanup).not.toHaveBeenCalled();
  });

  test('skips a cleanup waiting on a deploy condition so later merges go on', async () => {
    let now = 500;
    const failure = { step: 'repo_operations', reason: 'condition_wait' };
    const queue = {
      auto_merge: true,
      merge_queue: [{ bead_id: 'UI-root' }, { bead_id: 'UI-later' }],
      completion_intents: {
        'UI-root': intent({ phase: 'cleaning' }),
        'UI-later': intent({
          subject: { ...intent().subject, bead_id: 'UI-later' }
        })
      },
      cleanup_failed: { 'UI-root': failure },
      repo_operations: {
        'wait-head': {
          kind: 'deploy',
          state: 'failed',
          failure: { code: 'condition_wait' },
          finished_at: 0,
          subjects: [{ bead_id: 'UI-root', merged_sha: MERGED }],
          source: 'automatic',
          superseded_by: null,
          dismissed: null
        }
      }
    };
    const schedule = {
      tip_id: 'wait-head',
      head_id: 'wait-head',
      next_at: 1_000,
      deadline_at: 10_000
    };
    const onAction = vi.fn();
    const coordinator = createCompletionIntentCoordinator({
      workspace: DRIVER_WS,
      store: { snapshot: () => queue },
      now: () => now,
      conditionWaitPolicy: () => POLICY,
      onAction,
      observe: async (bead_id) =>
        bead_id === 'UI-root'
          ? {
              state: 'cleanup_repairable',
              evidence: failure,
              condition_wait: schedule
            }
          : { state: 'green' }
    });

    await coordinator.reconcile();
    now = 1_000;
    await coordinator.reconcile();

    expect(onAction.mock.calls).toEqual([
      [
        'UI-later',
        { kind: 'merge_subject' },
        queue.completion_intents['UI-later']
      ],
      [
        'UI-root',
        { kind: 'retry_cleanup' },
        queue.completion_intents['UI-root']
      ]
    ]);
  });
});

/**
 * A completion gate that could not reach GitHub (UI-aui8 §3.2).
 *
 * @param {Record<string, unknown>} [patch]
 * @returns {any}
 */
function unreachableGate(patch = {}) {
  return {
    ok: false,
    reason: 'github_unreachable',
    failure_class: 'network',
    wait_point: 'gate_read',
    ...patch
  };
}

/**
 * A merge turn that could not reach GitHub at `wait_point`.
 *
 * @param {string} wait_point
 * @param {string} [failure_class]
 * @returns {any}
 */
function unreachableMerge(wait_point, failure_class = 'network') {
  return {
    ok: false,
    action: 'refused',
    reason: 'github_unreachable',
    failure_class,
    wait_point,
    head_sha: 'a'.repeat(40)
  };
}

/**
 * The root's merge-queue row, where the connection wait is recorded.
 *
 * @param {ReturnType<typeof createQueueStore>} store
 * @returns {any}
 */
function rootRow(store) {
  return store
    .snapshot(DRIVER_WS)
    .merge_queue.find(
      (/** @type {any} */ entry) => entry.bead_id === 'UI-root'
    );
}

/**
 * The `seq` of every GitHub hold start or end line a timeline spy received.
 *
 * @param {{ mock: { calls: any[][] } }} append
 * @returns {string[]}
 */
function githubHoldLines(append) {
  return append.mock.calls
    .map((call) => call[0]?.seq)
    .filter(
      (/** @type {unknown} */ seq) =>
        typeof seq === 'string' && seq.startsWith('gh-')
    );
}

/**
 * Put the seeded root into its merge turn.
 *
 * @param {ReturnType<typeof seededCompletionStore>} store
 * @param {string|null} [op_id]
 */
function startMergeTurn(store, op_id = null) {
  store.prepareCompletionOp(DRIVER_WS, {
    root_bead_id: 'UI-root',
    phase: 'merging',
    op: mergeOperation(op_id)
  });
}

describe('worker/completion-intent — GitHub connection wait (UI-aui8 §3.7)', () => {
  test('waits on GitHub instead of needs_human when the observed gate cannot reach it', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => unreachableGate()) },
      now: () => 100
    });

    const { action } = await driveOnce(store, driver);

    expect(action).toMatchObject({ kind: 'github_wait' });
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'gating',
      active_op: null,
      terminal_reason: null
    });
  });

  test('puts the observed connection wait on the root row with its class and point', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          unreachableGate({ failure_class: 'rate_limit' })
        )
      },
      now: () => 100
    });

    await driveOnce(store, driver);

    expect(rootRow(store).hold).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'gate_read',
      head_sha: 'a'.repeat(40),
      since: 100
    });
  });

  test('keeps since across observations that fail with another class', async () => {
    const store = seededCompletionStore();
    let clock = 100;
    let gate = unreachableGate();
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => gate) },
      now: () => clock
    });
    await driveOnce(store, driver);
    clock = 200;
    gate = unreachableGate({ failure_class: 'rate_limit' });

    await driveOnce(store, driver);

    expect(rootRow(store).hold).toMatchObject({
      failure_class: 'rate_limit',
      since: 100
    });
  });

  test('writes one start line across repeated observations on the connection wait', async () => {
    const { store, driver, append, completionGate } = holdHarness();
    completionGate.mockImplementation(async () => unreachableGate());
    await driveOnce(store, driver);

    await driveOnce(store, driver);

    expect(githubHoldLines(append)).toEqual(['gh-github_unreachable-100']);
  });

  test('ends the connection wait when the next gate verdict reaches GitHub', async () => {
    const { store, driver, append, completionGate } = holdHarness();
    completionGate.mockImplementationOnce(async () => unreachableGate());
    completionGate.mockImplementationOnce(async () =>
      redGate({
        verdict: { enabled: false, tier: 'verify', reason: 'verify_missing' },
        evidence: {}
      })
    );
    await driveOnce(store, driver);

    const { action } = await driveOnce(store, driver);

    expect(action).toMatchObject({ kind: 'gate' });
    expect(rootRow(store).hold).toBeUndefined();
    expect(githubHoldLines(append)).toEqual([
      'gh-github_unreachable-100',
      'gh-github_unreachable-100-end'
    ]);
  });

  test('ends the connection wait before the root stops for a person', async () => {
    const { store, driver, append, completionGate } = holdHarness();
    completionGate.mockImplementationOnce(async () => unreachableGate());
    completionGate.mockImplementationOnce(
      async () => /** @type {any} */ ({ ok: false, reason: 'gh_failed:auth' })
    );
    await driveOnce(store, driver);

    await driveOnce(store, driver);

    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'needs_human'
    );
    expect(githubHoldLines(append)).toEqual([
      'gh-github_unreachable-100',
      'gh-github_unreachable-100-end'
    ]);
  });

  /**
   * A completion gate whose first PR read failed permanently before it read
   * the head (UI-aui8 §3.6).
   *
   * @returns {any}
   */
  function headUnreadGate() {
    return {
      ok: false,
      reason: 'gh_failed:auth',
      failure_class: 'auth',
      head_unread: true
    };
  }

  test('puts the root on the head-unreadable hold when the observed gate never read the head', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => headUnreadGate()) },
      now: () => 100
    });

    await driveOnce(store, driver);

    expect(rootRow(store).hold).toMatchObject({
      reason: 'github_head_unreadable',
      failure_class: 'auth',
      wait_point: 'gate_read'
    });
  });

  test('keeps the intent gating when the observed gate never read the head', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => headUnreadGate()) },
      now: () => 100
    });

    await driveOnce(store, driver);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'gating',
      terminal_reason: null
    });
  });

  test('keeps the merge operation and phase when the merge turn cannot reach GitHub', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    const completionGate = vi.fn();
    const driver = actionDriver(store, {
      prActions: { completionGate },
      now: () => 100
    });

    await driver.onMergeResult(
      'UI-root',
      'UI-root',
      unreachableMerge('merge_command', 'rate_limit')
    );

    expect(completionGate).not.toHaveBeenCalled();
    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'merging',
      active_op: { kind: 'merge_subject', status: 'prepared' },
      terminal_reason: null
    });
  });

  test('puts the merge-turn connection wait on the root row with its class and point', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    const driver = actionDriver(store, { now: () => 100 });

    await driver.onMergeResult(
      'UI-root',
      'UI-root',
      unreachableMerge('merge_command', 'rate_limit')
    );

    expect(rootRow(store).hold).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'merge_command',
      since: 100
    });
  });

  test('waits on GitHub when the re-judgment of a moved candidate cannot reach it', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => unreachableGate()) },
      now: () => 100
    });

    await driver.onMergeResult('UI-root', 'UI-root', {
      ok: false,
      action: 'refused',
      reason: 'verify_candidate_moved',
      head_sha: 'c'.repeat(40)
    });

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'gating',
      active_op: null,
      terminal_reason: null
    });
    expect(rootRow(store).hold).toMatchObject({
      reason: 'github_unreachable',
      wait_point: 'gate_read',
      head_sha: 'c'.repeat(40)
    });
  });

  test('waits on GitHub when the read that pins a merged root cleanup cannot reach it', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => unreachableGate()) },
      now: () => 100
    });

    await driver.onMergeResult('UI-root', 'UI-root', {
      ok: true,
      action: 'merged',
      reason: null
    });

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'gating', terminal_reason: null });
    expect(rootRow(store).hold).toMatchObject({
      reason: 'github_unreachable',
      wait_point: 'gate_read'
    });
  });

  test('hands the earlier failed cleanup to a person instead of entering the cleanup again', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    const driver = actionDriver(store, { now: () => 100 });

    await driver.onMergeResult('UI-root', 'UI-root', {
      ok: false,
      action: 'already_merged',
      reason: 'remote_branch_delete_failed',
      cleanup_step: 'branch_cleanup',
      head_sha: 'a'.repeat(40),
      prior_cleanup_failure: true
    });

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'cleanup_failed:remote_branch_delete_failed' }
    });
  });

  // With no queue row there is nowhere to keep the wait and no observation
  // that would reach the root again, so it stops for a person instead.
  test('stops for a person instead of stranding a waiting root that has no queue row', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    store.dequeueMerge(DRIVER_WS, 'UI-root');
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => unreachableGate()) },
      now: () => 100
    });

    await driver.onMergeResult('UI-root', 'UI-root', {
      ok: true,
      action: 'merged',
      reason: null
    });

    expect(store.snapshot(DRIVER_WS).completion_intents['UI-root'].phase).toBe(
      'needs_human'
    );
  });

  test('ends the completion intent on the third consecutive moved candidate', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            verdict: { enabled: true, tier: 'ready', reason: null },
            evidence: {}
          })
        )
      }
    });
    const moved = {
      ok: false,
      action: 'refused',
      reason: 'verify_candidate_moved',
      head_sha: 'c'.repeat(40)
    };

    for (const op_id of ['op-1', 'op-2', 'op-3']) {
      startMergeTurn(store, op_id);
      await driver.onMergeResult('UI-root', 'UI-root', moved);
    }

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'retry_exhausted:verify_candidate_moved' }
    });
  });

  test('restarts the moved count after another merge result', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            verdict: { enabled: true, tier: 'ready', reason: null },
            evidence: {}
          })
        )
      }
    });
    const moved = {
      ok: false,
      action: 'refused',
      reason: 'verify_candidate_moved',
      head_sha: 'c'.repeat(40)
    };
    const results = [
      moved,
      moved,
      { ok: false, action: 'refused', reason: 'pr_not_mergeable' },
      moved,
      moved
    ];

    for (const [turn, result] of results.entries()) {
      startMergeTurn(store, `op-${turn}`);
      await driver.onMergeResult('UI-root', 'UI-root', result);
    }

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'gating', terminal_reason: null });
  });

  test('restarts the moved count when the root yields to the connection wait', async () => {
    const store = seededCompletionStore();
    const driver = actionDriver(store, {
      prActions: {
        completionGate: vi.fn(async () =>
          redGate({
            verdict: { enabled: true, tier: 'ready', reason: null },
            evidence: {}
          })
        )
      }
    });
    const moved = {
      ok: false,
      action: 'refused',
      reason: 'verify_candidate_moved',
      head_sha: 'c'.repeat(40)
    };
    startMergeTurn(store, 'op-1');
    await driver.onMergeResult('UI-root', 'UI-root', moved);
    startMergeTurn(store, 'op-2');
    await driver.onMergeResult('UI-root', 'UI-root', moved);
    startMergeTurn(store, 'op-3');
    await driver.onMergeResult(
      'UI-root',
      'UI-root',
      unreachableMerge('verify_recheck')
    );

    await driver.onMergeResult('UI-root', 'UI-root', moved);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'gating', terminal_reason: null });
  });

  test('restarts the moved count when an observation yields to the connection wait', async () => {
    const store = seededCompletionStore();
    const completionGate = vi.fn(async () =>
      redGate({
        verdict: { enabled: true, tier: 'ready', reason: null },
        evidence: {}
      })
    );
    const driver = actionDriver(store, {
      prActions: { completionGate },
      now: () => 100
    });
    const moved = {
      ok: false,
      action: 'refused',
      reason: 'verify_candidate_moved',
      head_sha: 'c'.repeat(40)
    };
    startMergeTurn(store, 'op-1');
    await driver.onMergeResult('UI-root', 'UI-root', moved);
    startMergeTurn(store, 'op-2');
    await driver.onMergeResult('UI-root', 'UI-root', moved);
    completionGate.mockImplementationOnce(async () => unreachableGate());
    await driveOnce(store, driver);
    startMergeTurn(store, 'op-3');

    await driver.onMergeResult('UI-root', 'UI-root', moved);

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'gating', terminal_reason: null });
  });

  test('does not kick the merge queue for a merging root that waits on GitHub', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    store.setMergeHold(DRIVER_WS, {
      bead_id: 'UI-root',
      hold: {
        reason: 'github_unreachable',
        head_sha: 'a'.repeat(40),
        auto_review_wait: null,
        failure_class: 'network',
        wait_point: 'merge_command'
      },
      at: 100
    });
    const kickMerge = vi.fn();
    const driver = actionDriver(store, { kickMerge });

    await driver.onAction(
      'UI-root',
      { kind: 'reconcile_op' },
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    );

    expect(kickMerge).not.toHaveBeenCalled();
  });

  test('keeps a merging root in its merge turn when the merge queue cannot reach GitHub', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    const completionGate = vi.fn();
    const driver = actionDriver(store, { prActions: { completionGate } });
    const merge_queue = createMergeQueue({
      workspace: DRIVER_WS,
      store,
      merge: async () => unreachableMerge('merge_command'),
      observePr: async () => ({ state: 'OPEN', error: null }),
      headSha: () => 'a'.repeat(40),
      onCompletionResult: driver.onMergeResult
    });

    await merge_queue.kick();

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({
      phase: 'merging',
      active_op: { kind: 'merge_subject', status: 'prepared' },
      terminal_reason: null
    });
    expect(merge_queue.state().failures).toEqual({});
  });

  test('keeps a merging root on the connection wait when the merge confirm runs out on a transient read', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    let clock = 0;
    const driver = actionDriver(store);
    const merge_queue = createMergeQueue({
      workspace: DRIVER_WS,
      store,
      merge: async () => ({
        ok: true,
        action: 'merge_unconfirmed',
        reason: 'merge_pending'
      }),
      observePr: async () => ({
        state: null,
        error: 'gh_failed',
        failure_class: 'network'
      }),
      headSha: () => 'a'.repeat(40),
      onCompletionResult: driver.onMergeResult,
      now: () => clock,
      setTimer: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
        clock += ms;
        void Promise.resolve().then(fn);
        return 1;
      },
      clearTimer: () => {},
      unconfirmed_poll_ms: 10,
      unconfirmed_wait_ms: 100
    });

    await merge_queue.kick();

    expect(
      store.snapshot(DRIVER_WS).completion_intents['UI-root']
    ).toMatchObject({ phase: 'merging', terminal_reason: null });
    expect(rootRow(store).hold).toMatchObject({
      reason: 'github_unreachable',
      wait_point: 'merge_confirm',
      failure_class: 'network'
    });
  });

  test('merges the waiting root without a click once the next turn reaches GitHub', async () => {
    const store = seededCompletionStore();
    startMergeTurn(store);
    let turns = 0;
    const merge = vi.fn(async () => {
      turns += 1;
      if (turns === 1) {
        return unreachableMerge('merge_command');
      }
      store.moveToDone(DRIVER_WS, { bead_id: 'UI-root' });
      return { ok: true, action: 'merged', reason: null };
    });
    const driver = actionDriver(store);
    const merge_queue = createMergeQueue({
      workspace: DRIVER_WS,
      store,
      merge,
      observePr: async () => ({ state: 'MERGED', error: null }),
      headSha: () => 'a'.repeat(40),
      onCompletionResult: driver.onMergeResult
    });
    await merge_queue.kick();

    await merge_queue.kick();

    expect(merge).toHaveBeenCalledTimes(2);
    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [],
      completion_intents: { 'UI-root': { phase: 'completed' } }
    });
  });

  test('notifies the observed connection wait once it has stood the notify setting (§3.8)', async () => {
    const store = seededCompletionStore();
    const announce = vi.fn();
    let clock = 100;
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => unreachableGate()) },
      announceGithubHold: announce,
      now: () => clock
    });
    await driveOnce(store, driver);
    clock = 100 + 30 * 60 * 1000;

    await driveOnce(store, driver);

    expect(announce.mock.calls).toEqual([
      [
        {
          bead_id: 'UI-root',
          reason: 'github_unreachable',
          since: 100,
          head_sha: 'a'.repeat(40),
          failure_class: 'network',
          wait_point: 'gate_read'
        }
      ]
    ]);
  });

  test('sends nothing for a root whose wait the merge queue already notified (§3.8)', async () => {
    const store = seededCompletionStore();
    store.setMergeHold(DRIVER_WS, {
      bead_id: 'UI-root',
      hold: {
        reason: 'github_unreachable',
        head_sha: 'a'.repeat(40),
        failure_class: 'network',
        wait_point: 'merge_command',
        notified_at: 50
      },
      at: 10
    });
    const announce = vi.fn();
    const driver = actionDriver(store, {
      prActions: { completionGate: vi.fn(async () => unreachableGate()) },
      announceGithubHold: announce,
      now: () => 10 + 30 * 60 * 1000
    });

    await driveOnce(store, driver);

    expect(announce).not.toHaveBeenCalled();
  });
});

describe('worker/completion-intent — a root whose PR is a draft (UI-yvny §1)', () => {
  /** @param {Record<string, unknown>} [patch] */
  const draftGate = (patch = {}) =>
    redGate({
      verdict: {
        enabled: false,
        tier: 'pr_hold',
        gate_badge: '초안 PR',
        base_badge: '',
        reason: 'pr_draft'
      },
      evidence: {},
      ...patch
    });

  test('leaves the queue at gating without an exclusion when the gate reads a draft', async () => {
    const store = seededCompletionStore();
    const needsHuman = vi.fn(async () => {});
    const driver = actionDriver(store, {
      prActions: { completionGate: async () => draftGate() },
      notify: { needsHuman }
    });

    await driveOnce(store, driver);

    expect(store.snapshot(DRIVER_WS)).toMatchObject({
      merge_queue: [],
      auto_merge_skips: {},
      completion_intents: {
        'UI-root': { phase: 'gating', active_op: null, terminal_reason: null }
      }
    });
    expect(needsHuman).not.toHaveBeenCalled();
  });

  test.each(['pr_draft', 'merge_decision_pending'])(
    'returns a merge turn that met %s to gating and leaves the queue',
    async (reason) => {
      const store = seededCompletionStore();
      startMergeTurn(store);
      const driver = actionDriver(store);

      await driver.onMergeResult('UI-root', 'UI-root', {
        ok: false,
        action: 'refused',
        reason,
        head_sha: 'a'.repeat(40)
      });

      expect(store.snapshot(DRIVER_WS)).toMatchObject({
        merge_queue: [],
        auto_merge_skips: {},
        completion_intents: {
          'UI-root': { phase: 'gating', active_op: null, terminal_reason: null }
        }
      });
    }
  );

  test('judges the root behind a draft on the next pass', async () => {
    const root = intent();
    const later = intent({
      subject: { ...intent().subject, bead_id: 'UI-later' }
    });
    let merge_queue = [{ bead_id: 'UI-root' }, { bead_id: 'UI-later' }];
    /** @type {any[]} */
    const actions = [];
    const coordinator = createCompletionIntentCoordinator({
      workspace: '/repo',
      store: {
        snapshot: () => ({
          auto_merge: true,
          merge_queue,
          completion_intents: { 'UI-root': root, 'UI-later': later }
        })
      },
      observe: async (bead_id) =>
        bead_id === 'UI-root'
          ? { state: 'pr_hold', reason: 'pr_draft' }
          : { state: 'green' },
      onAction: async (bead_id, action) => {
        actions.push([bead_id, action.kind]);
        merge_queue = merge_queue.filter((row) => row.bead_id !== bead_id);
      }
    });

    await coordinator.reconcile();
    await coordinator.reconcile();

    expect(actions).toEqual([
      ['UI-root', 'leave_queue'],
      ['UI-later', 'merge_subject']
    ]);
  });
});

describe('worker/completion-intent — the end of merge retries (UI-yvny §4)', () => {
  const HEAD = 'a'.repeat(40);
  const NEXT_HEAD = 'c'.repeat(40);
  const MINUTE = 60_000;
  const START = 1_000_000;

  /**
   * A queued completion root whose gate always passes, over a clock the store
   * and the driver share. `restart` loads the queue file again.
   */
  function refusals() {
    seededCompletionStore();
    const file = path.join(String(tmp_dirs.at(-1)), 'queue.json');
    let now = START;
    let head_sha = HEAD;
    const load = () =>
      createQueueStore({ filePathFor: () => file, now: () => now });
    let store = load();
    const comment = vi.fn(commentSpy());
    const kickMerge = vi.fn();
    const drive = () =>
      actionDriver(store, {
        prActions: {
          completionGate: async () =>
            redGate({
              subject: { ...intent().subject, head_sha },
              verdict: { enabled: true, tier: 'eligible' },
              evidence: {}
            })
        },
        bd: { comment },
        kickMerge,
        now: () => now
      });
    const h = {
      comment,
      kickMerge,
      store: () => store,
      root: () => store.snapshot(DRIVER_WS).completion_intents['UI-root'],
      /** @param {number} minutes */
      at(minutes) {
        now = START + minutes * MINUTE;
      },
      restart() {
        store = load();
      },
      /** @param {string} next */
      push(next) {
        head_sha = next;
        store.setCompletionSubject(DRIVER_WS, {
          root_bead_id: 'UI-root',
          phase: 'gating',
          subject: { ...h.root().subject, head_sha: next }
        });
      },
      /** @param {string} reason */
      async refuse(reason) {
        startMergeTurn(store);
        await h.answer(reason);
      },
      /** @param {string} reason */
      async answer(reason) {
        const driver = drive();
        await driver.onMergeResult('UI-root', 'UI-root', {
          ok: false,
          action: 'refused',
          reason,
          head_sha
        });
        await driver.commentsIdle();
      },
      async reconcile() {
        const driver = drive();
        await createCompletionIntentCoordinator({
          workspace: DRIVER_WS,
          store,
          observe: driver.observe,
          onAction: driver.onAction,
          now: () => now
        }).reconcile();
        await driver.commentsIdle();
      }
    };
    return h;
  }

  test('ends a root at once when its landing turn has no write left', async () => {
    const h = refusals();

    await h.refuse('landing_write_exhausted');

    expect(h.root()).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'retry_exhausted:landing_write_exhausted' }
    });
    expect(h.store().snapshot(DRIVER_WS).merge_queue).toEqual([]);
  });

  test('announces the end of a merge confirmed not landed once', async () => {
    const h = refusals();
    h.store().recordMergeSend(DRIVER_WS, {
      request_id: 'request-1',
      bead_id: 'UI-root',
      pr_url: String(intent().subject.pr_url),
      head_sha: HEAD,
      target_base: 'main',
      turn_id: null,
      sent_at: START,
      deadline_at: START + 30 * MINUTE,
      process: null,
      exit: null
    });
    h.store().settleUnlandedMerge(DRIVER_WS, {
      pr_url: String(intent().subject.pr_url),
      request_id: 'request-1',
      head_sha: HEAD,
      reason: 'pr_draft'
    });

    await h.reconcile();
    h.restart();
    await h.reconcile();

    expect(h.comment).toHaveBeenCalledTimes(1);
    expect(h.comment.mock.calls[0]).toEqual([
      'UI-root',
      expect.stringContaining('retry_exhausted:pr_draft')
    ]);
  });

  test('ends refusals before a send thirty minutes after the first, whatever their reasons', async () => {
    const h = refusals();
    await h.refuse('gate_blocked');
    h.at(10);
    h.restart();
    await h.refuse('landing_owner_changed');
    h.at(29);
    await h.refuse('gate_blocked');
    const before = h.root().phase;
    h.at(30);

    await h.refuse('landing_owner_changed');

    expect(before).toBe('gating');
    expect(h.root()).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'retry_exhausted:landing_owner_changed' }
    });
  });

  test('ends a root whose deadline passed while the server was down before it starts another round', async () => {
    const h = refusals();
    await h.refuse('gate_blocked');
    h.at(31);
    h.restart();

    await h.reconcile();

    expect(h.kickMerge).not.toHaveBeenCalled();
    expect(h.root()).toMatchObject({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'retry_exhausted:gate_blocked',
        stage: 'merge_subject'
      }
    });
  });

  test('ends a root whose deadline ran out right before its send', async () => {
    const h = refusals();

    await h.refuse('retry_exhausted:gate_blocked');

    expect(h.root()).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'retry_exhausted:gate_blocked' }
    });
  });

  test.each([
    {
      wait: 'GitHub',
      /** @param {ReturnType<typeof createQueueStore>} store */
      enter: (store) =>
        store.setMergeHold(DRIVER_WS, {
          bead_id: 'UI-root',
          hold: { reason: 'github_unreachable', head_sha: HEAD },
          at: START + 10 * MINUTE
        }),
      /** @param {ReturnType<typeof createQueueStore>} store */
      leave: (store) =>
        store.setMergeHold(DRIVER_WS, {
          bead_id: 'UI-root',
          hold: null,
          at: START + 100 * MINUTE
        })
    },
    {
      wait: 'a review',
      /** @param {ReturnType<typeof createQueueStore>} store */
      enter: (store) =>
        store.startCompletionAutoResolution(DRIVER_WS, {
          root_bead_id: 'UI-root',
          resolution: /** @type {any} */ ({
            class: 'metadata_watch',
            origin_reason: 'review_receipt_missing',
            origin_stage: 'merge_subject',
            return_phase: 'gating',
            attempts: 0,
            next_at: null,
            last_error: null,
            op: {}
          })
        }),
      /** @param {ReturnType<typeof createQueueStore>} store */
      leave: (store) =>
        store.clearCompletionAutoResolution(DRIVER_WS, {
          root_bead_id: 'UI-root',
          phase: 'gating'
        })
    },
    {
      wait: 'the shared spec',
      /** @param {ReturnType<typeof createQueueStore>} store */
      enter: (store) =>
        store.setMergeHold(DRIVER_WS, {
          bead_id: 'UI-root',
          hold: { reason: 'shared_spec_changed', head_sha: HEAD },
          at: START + 10 * MINUTE
        }),
      /** @param {ReturnType<typeof createQueueStore>} store */
      leave: (store) =>
        store.setMergeHold(DRIVER_WS, {
          bead_id: 'UI-root',
          hold: null,
          at: START + 100 * MINUTE
        })
    },
    {
      wait: 'a draft',
      /** @param {ReturnType<typeof createQueueStore>} store */
      enter: (store) => store.leaveMergeQueue(DRIVER_WS, 'UI-root'),
      /** @param {ReturnType<typeof createQueueStore>} store */
      leave: (store) =>
        store.enqueueMergeAuto(DRIVER_WS, {
          entries: [
            {
              bead_id: 'UI-root',
              head_sha: HEAD,
              completion: {
                source_attempt_id: 'att-root',
                target_base: 'main',
                subject: intent().subject
              }
            }
          ]
        })
    }
  ])(
    'leaves the time spent waiting for $wait out of that deadline',
    async ({ enter, leave }) => {
      const h = refusals();
      await h.refuse('gate_blocked');
      h.at(10);
      const entered = enter(h.store());
      h.at(100);
      h.restart();
      const left = leave(h.store());
      h.at(119);
      await h.refuse('gate_blocked');
      const before = h.root().phase;
      h.at(120);

      await h.refuse('gate_blocked');

      expect([entered.ok, left.ok]).toEqual([true, true]);
      expect([before, h.root().phase]).toEqual(['gating', 'needs_human']);
    }
  );

  test('ends a refusal for a shared spec wait the gate never finds', async () => {
    const h = refusals();
    await h.refuse('shared_spec_unavailable');
    h.at(29);
    await h.refuse('shared_spec_unavailable');
    const before = h.root().phase;
    h.at(30);

    await h.refuse('shared_spec_unavailable');

    expect(before).toBe('gating');
    expect(h.root()).toMatchObject({
      phase: 'needs_human',
      terminal_reason: { reason: 'retry_exhausted:shared_spec_unavailable' }
    });
  });

  test('counts a new commit from its own first refusal', async () => {
    const h = refusals();
    await h.refuse('gate_blocked');
    h.at(29);
    h.push(NEXT_HEAD);
    h.at(31);

    await h.refuse('gate_blocked');

    expect(h.root()).toMatchObject({
      phase: 'gating',
      subject: { head_sha: NEXT_HEAD }
    });
  });

  test('starts the next round a minute after a refusal', async () => {
    const h = refusals();
    await h.refuse('gate_blocked');

    await h.reconcile();
    const at_once = h.kickMerge.mock.calls.length;
    h.at(1);
    await h.reconcile();

    expect(at_once).toBe(0);
    expect(h.kickMerge).toHaveBeenCalledTimes(1);
  });

  test.each([
    { pr: 'an open PR', wait: /** @type {const} */ ('confirming'), gated: 0 },
    { pr: 'a closed PR', wait: /** @type {const} */ ('pr_closed'), gated: 1 }
  ])(
    'gates a root whose sent merge has no known outcome $gated times on $pr',
    async ({ wait, gated }) => {
      const h = refusals();
      h.store().recordMergeSend(DRIVER_WS, {
        request_id: 'request-1',
        bead_id: 'UI-root',
        pr_url: String(intent().subject.pr_url),
        head_sha: HEAD,
        target_base: 'main',
        turn_id: null,
        sent_at: START,
        deadline_at: START + 30 * MINUTE,
        process: null,
        exit: null,
        wait
      });

      await h.reconcile();

      expect(h.kickMerge).toHaveBeenCalledTimes(gated);
    }
  );

  /** The same root once a person forced its merge, and the merge's authority. */
  function forced() {
    const h = refusals();
    h.store().forceDirectMerge(DRIVER_WS, {
      bead_id: 'UI-root',
      pr_url: String(intent().subject.pr_url),
      pr_number: 1,
      head_sha: HEAD,
      target_base: 'main'
    });
    return {
      h,
      queue: () => h.store().snapshot(DRIVER_WS),
      authority: /** @type {any} */ (
        h.store().snapshot(DRIVER_WS).merge_queue[0].authority
      )
    };
  }

  test('ends a forced merge with the refusal that came before its command', async () => {
    const { h, queue } = forced();

    await h.answer('landing_turn_unconfirmed');

    expect(queue().merge_queue).toEqual([]);
    expect(queue().direct_merges?.['UI-root']).toMatchObject({
      state: 'refused',
      reason: 'landing_turn_unconfirmed'
    });
  });

  test('frees the queue from a forced merge whose outcome stays unknown', async () => {
    const { h, queue, authority } = forced();
    h.store().recordMergeSend(
      DRIVER_WS,
      {
        request_id: authority.id,
        bead_id: 'UI-root',
        pr_url: String(intent().subject.pr_url),
        head_sha: HEAD,
        target_base: 'main',
        turn_id: null,
        sent_at: START,
        deadline_at: START + 30 * MINUTE,
        process: null,
        exit: null
      },
      authority
    );

    await h.answer('merge_unconfirmed_timeout');

    expect(queue().merge_queue).toEqual([]);
    expect(queue().direct_merges?.['UI-root'].state).toBe('calling');
    expect(h.root()).toMatchObject({ phase: 'gating', terminal_reason: null });
  });
});
