/**
 * Forced exits of the PR 대기 lane (worker-force-api §2, §3): merge, finish,
 * take down, and the review hold.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest,
  forceWorker,
  initWorkerRuntime
} from '../attach.js';
import { evaluateMergeGate } from '../merge-gate.js';
import { emitQueueChanged } from '../queue-events.js';
import { __resetWorkerRuntimeForTest, getWorkerRuntime } from '../runtime.js';
import {
  HEAD_SHA,
  MERGE_SHA,
  NEXT_HEAD_SHA,
  createAttachedForceFixture,
  stepsOf
} from './force-attached-fixture.js';
import { discardRecord } from './force-discard-fixture.js';
import {
  SESSION,
  attemptRecord,
  conversationRecord,
  createForceFixture,
  operationRecord
} from './force-fixture.js';
import { forceWindow } from './window.js';

const PR_URL = 'https://github.com/example/repo/pull/7';
const ROW = {
  kind: /** @type {const} */ ('pr_wait'),
  bead_id: 'UI-1'
};
const PIN = { pr_number: 7, head_sha: HEAD_SHA };
const BASE_TIP = '9'.repeat(40);

/** @type {{ dispose: () => void }[]} */
const fixtures = [];

/**
 * @template {{ dispose: () => void }} T
 * @param {T} made
 * @returns {T}
 */
function keep(made) {
  fixtures.push(made);
  return made;
}

/**
 * One Bead in the PR 대기 lane whose PR is #7.
 *
 * @param {Parameters<typeof createAttachedForceFixture>[0] & { row?: Record<string, unknown> }} [input]
 */
function waitingRow(input = {}) {
  const { row, queue, beads, prs, ...rest } = input;
  return keep(
    createAttachedForceFixture({
      queue: {
        pr_wait: [
          {
            bead_id: 'UI-1',
            added_at: 1,
            pr_url: PR_URL,
            head_ref: 'UI-1',
            ...row
          }
        ],
        ...queue
      },
      beads: {
        'UI-1': {
          status: 'resolved',
          spec_id: 'docs/specs/one.md',
          metadata: { pr_url: PR_URL, route: 'spec_backed' }
        },
        ...beads
      },
      prs: prs ?? { 7: {} },
      git: (args) =>
        args[0] === 'rev-parse'
          ? { code: 0, stdout: `${BASE_TIP}\n`, stderr: '' }
          : null,
      ...rest
    })
  );
}

/** The input of a row whose issue leaves its merge to the user, observed live. */
const decidedByUser = () => ({
  beads: {
    'UI-1': {
      status: 'resolved',
      spec_id: 'docs/specs/one.md',
      metadata: {
        pr_url: PR_URL,
        route: 'spec_backed',
        merge_decision: 'user',
        merge_decision_reason: '배포 확인'
      }
    }
  },
  options: () => ({ getSubscriberCount: () => 1 })
});

/** The same row after GitHub merged its PR. */
const MERGED_PR = {
  7: { state: 'MERGED', merge_sha: MERGE_SHA, merged_sha: MERGE_SHA }
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

describe('forced merge', () => {
  test('merges a row held on its review', async () => {
    const { force, merges } = waitingRow({
      queue: {
        merge_queue: [
          {
            bead_id: 'UI-1',
            authority: null,
            resolution: null,
            resolution_rounds: 0,
            rebase_rounds: 0,
            hold: {
              reason: 'review_receipt_missing',
              head_sha: HEAD_SHA,
              since: 1
            }
          }
        ]
      }
    });

    const answer = await force(ROW, 'merge', { pin: PIN });

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('applied');
    expect(merges).toEqual([[7, HEAD_SHA]]);
  });

  test('ends the resolver and the conversation the queue was yielding to', async () => {
    const { force, merges, signals, queue } = waitingRow({
      processes: [{ pid: 300, started_at: 100 }],
      queue: {
        merge_shelved: { 'UI-1': { at: 5 } },
        attempts: {
          'UI-1-2': attemptRecord({
            attempt_id: 'UI-1-2',
            bead_id: 'UI-1',
            conflict_resolution: true,
            pid: 300,
            process_identity: { pid: 300, pgid: 300, started_at: 100 }
          })
        },
        interactive_sessions: {
          'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
        }
      }
    });

    const answer = await force(ROW, 'merge', { pin: PIN });

    expect(stepsOf(answer)).toEqual([
      'check:pr → ok',
      'clear:conversation_record → ok',
      'end:attempt UI-1-2 → ok',
      'merge:pr → ok'
    ]);
    expect(signals.length).toBeGreaterThan(0);
    expect(merges).toEqual([[7, HEAD_SHA]]);
    expect(queue().interactive_sessions['UI-1:resolve'].settled_by).toBe(
      'forced'
    );
  });

  test('answers with the conflict GitHub reports and merges nothing', async () => {
    const { force, merges } = waitingRow({
      prs: { 7: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' } }
    });

    const answer = await force(ROW, 'merge', { pin: PIN });

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'merge:pr', reason: 'conflict_resolution_required' }
    });
    expect(merges).toEqual([]);
  });

  test('answers with the reason GitHub turned the merge call down', async () => {
    const { force } = waitingRow({ refuseMerge: () => 'protected_branch' });

    const answer = await force(ROW, 'merge', { pin: PIN });

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'merge:pr', reason: 'merge_failed:protected_branch' }
    });
  });

  test('leaves everything alone when the commit is not the one the caller saw', async () => {
    const { force, merges, queue } = waitingRow({
      queue: {
        attempts: {
          'UI-1-2': attemptRecord({
            attempt_id: 'UI-1-2',
            bead_id: 'UI-1',
            status: 'paused'
          })
        }
      }
    });

    const answer = await force(ROW, 'merge', {
      pin: { pr_number: 7, head_sha: NEXT_HEAD_SHA }
    });

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'check:pr', reason: 'target_changed' }
    });
    expect(merges).toEqual([]);
    expect(queue().attempts['UI-1-2'].status).toBe('paused');
  });

  test('ends a draft at its first check and leaves every record alone', async () => {
    const { force, merges, queue } = waitingRow({
      prs: { 7: { is_draft: true } },
      queue: {
        merge_shelved: { 'UI-1': { at: 5 } },
        attempts: {
          'UI-1-2': attemptRecord({
            attempt_id: 'UI-1-2',
            bead_id: 'UI-1',
            status: 'paused'
          })
        },
        interactive_sessions: {
          'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
        },
        discard_operations: {
          'discard-1': discardRecord({
            phase: 'requested',
            last_error: 'archive_failed'
          })
        }
      }
    });
    const records = () => {
      const {
        merge_shelved,
        attempts,
        interactive_sessions,
        discard_operations,
        merge_queue,
        direct_merges
      } = queue();
      return {
        merge_shelved,
        attempts,
        interactive_sessions,
        discard_operations,
        merge_queue,
        direct_merges
      };
    };
    const before = records();

    const answer = await force(ROW, 'merge', { pin: PIN });

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'check:pr', reason: 'pr_draft' }
    });
    expect(merges).toEqual([]);
    expect(records()).toEqual(before);
  });

  test('sends nothing and excludes nothing when the PR turned draft after it was queued', async () => {
    const made = waitingRow();
    vi.spyOn(made.store, 'forceDirectMerge').mockImplementationOnce(
      (workspace, input) => {
        made.prs[7].is_draft = true;
        vi.mocked(made.store.forceDirectMerge).mockRestore();
        return made.store.forceDirectMerge(workspace, input);
      }
    );

    const answer = await made.force(ROW, 'merge', { pin: PIN });

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'merge:pr', reason: 'pr_draft' }
    });
    expect(made.merges).toEqual([]);
    expect(made.queue().auto_merge_skips).toEqual({});
  });

  test('does not merge a commit pushed after the request was queued', async () => {
    const made = waitingRow();
    vi.spyOn(made.store, 'forceDirectMerge').mockImplementationOnce(
      (workspace, input) => {
        made.prs[7].head_sha = NEXT_HEAD_SHA;
        vi.mocked(made.store.forceDirectMerge).mockRestore();
        return made.store.forceDirectMerge(workspace, input);
      }
    );

    const answer = await made.force(ROW, 'merge', { pin: PIN });

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'merge:pr', reason: 'target_changed' }
    });
    expect(made.merges).toEqual([]);
  });

  describe('while the PR is being verified', () => {
    /**
     * @param {Record<string, unknown>} [verification]
     * @param {Record<string, any>} [queue]
     */
    const verified = (verification, queue) =>
      waitingRow({
        processes: [{ pid: 600, started_at: 100 }],
        queue: {
          repo_operations: {
            ver: operationRecord({
              kind: 'verify',
              verify_stage: 'pre_merge',
              subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }],
              target_sha: HEAD_SHA,
              verify_head_sha: HEAD_SHA,
              verify_head_shas: [HEAD_SHA],
              state: 'running',
              started_at: 100,
              process_identity: { pid: 600, pgid: 600, started_at: 100 },
              ...verification
            })
          },
          ...queue
        }
      });

    test('waits for the verification and then merges whatever came of it', async () => {
      const made = verified();

      const answer = await made.force(ROW, 'merge', { pin: PIN });
      const before = [...made.merges];
      made.processes.delete(600);
      await made.handler.drain();

      expect(answer).toMatchObject({
        outcome: 'queued',
        waiting_for: { operation_id: 'ver' }
      });
      expect(before).toEqual([]);
      expect(made.merges).toEqual([[7, HEAD_SHA]]);
    });

    test('waits for one it shares with another PR', async () => {
      const made = verified({
        subjects: [{ bead_id: 'UI-9', merged_sha: HEAD_SHA }],
        pr_verifications: {
          'UI-1': {
            pr_url: PR_URL,
            pr_number: 7,
            head_sha: HEAD_SHA,
            at: 100,
            reason: 'first',
            base_changed: false
          }
        }
      });

      const answer = await made.force(ROW, 'merge', { pin: PIN });

      expect(answer.outcome).toBe('queued');
    });

    test('leaves the verification of another PR alone', async () => {
      const made = verified({
        subjects: [{ bead_id: 'UI-9', merged_sha: HEAD_SHA }]
      });

      const answer = await made.force(ROW, 'merge', { pin: PIN });

      expect(answer.outcome).toBe('applied');
      expect(made.processes.has(600)).toBe(true);
    });

    test('ends the one the caller named and merges at once', async () => {
      const made = verified();
      const { waiting_for } = await made.force(ROW, 'merge', { pin: PIN });

      const answer = await made.force(ROW, 'merge', {
        interrupt: true,
        pin: {
          ...PIN,
          operation_id: waiting_for.operation_id,
          generation: waiting_for.generation
        }
      });

      expect(answer.outcome).toBe('applied');
      expect(made.processes.has(600)).toBe(false);
      expect(made.queue().repo_operations.ver).toMatchObject({
        state: 'cancelled',
        cancellation_reason: 'forced_interrupt'
      });
      expect(made.merges).toEqual([[7, HEAD_SHA]]);
    });

    test('merges nothing when the commit moved while it waited', async () => {
      const made = verified(
        {},
        {
          attempts: {
            'UI-1-2': attemptRecord({
              attempt_id: 'UI-1-2',
              bead_id: 'UI-1',
              status: 'paused'
            })
          }
        }
      );
      await made.force(ROW, 'merge', { pin: PIN, request_id: 'waits-merge' });

      made.prs[7].head_sha = NEXT_HEAD_SHA;
      made.processes.delete(600);
      await made.handler.drain();

      expect(made.queue().force_requests['waits-merge']).toMatchObject({
        outcome: 'failed',
        failure: { step: 'check:pr', reason: 'target_changed' }
      });
      expect(made.merges).toEqual([]);
      expect(made.queue().attempts['UI-1-2'].status).toBe('paused');
    });

    /**
     * A person's [머지] that has to wait for the verification.
     *
     * @param {ReturnType<typeof verified>} made
     */
    const clicked = (made) =>
      made.handler.request(
        {
          request_id: 'clicked-merge',
          target: ROW,
          action: 'merge',
          actor: { kind: 'click' },
          pin: PIN,
          expected_revision: made.queue().revision
        },
        'ws'
      );
    /** @param {any} made */
    const shelve = (made) =>
      made.store.setMergeShelved(made.workspace, {
        bead_id: 'UI-1',
        on: true,
        expected_revision: made.queue().revision
      });

    test.each([
      { name: 'merges a click nobody took back', change: () => {}, merged: 1 },
      { name: 'drops a click the person shelved', change: shelve, merged: 0 }
    ])('$name while it waited', async ({ change, merged }) => {
      const made = verified();
      await clicked(made);

      change(made);
      made.processes.delete(600);
      await made.handler.drain();

      expect(made.merges).toHaveLength(merged);
      expect(made.queue().force_requests['clicked-merge'].failure?.reason).toBe(
        merged ? undefined : 'selection_changed'
      );
    });

    test('asks for a new click when a restart lost what happened meanwhile', async () => {
      const made = verified();
      await clicked(made);

      const after = made.restart();
      made.processes.delete(600);
      await after.handler.drain();

      expect(after.queue().force_requests['clicked-merge']).toMatchObject({
        outcome: 'failed',
        failure: { step: 'merge:pr', reason: 'selection_changed' }
      });
      expect(made.merges).toEqual([]);
    });

    test('applies a session’s request to the newest state, a shelf included', async () => {
      const made = verified();
      await made.force(ROW, 'merge', { pin: PIN });

      shelve(made);
      made.processes.delete(600);
      await made.handler.drain();

      expect(made.merges).toEqual([[7, HEAD_SHA]]);
    });

    test('is offered in the window with the run it would wait for', () => {
      const made = verified();
      vi.spyOn(made.runtime.prObservations, 'get').mockReturnValue(
        /** @type {any} */ ({
          pr: { number: 7, state: 'OPEN', head_sha: HEAD_SHA }
        })
      );

      const { options } = forceWindow(
        { workspace: made.workspace, runtime: made.runtime, att: made.att },
        { kind: 'bead', bead_id: 'UI-1' }
      );

      expect(
        options
          .find(({ action }) => action === 'merge')
          ?.live.map((run) => run.operation_id)
      ).toEqual(['ver']);
    });
  });

  test('turns a started merge into a failure when GitHub refuses it later', async () => {
    const direct = {
      bead_id: 'UI-1',
      pr_number: 7,
      pr_url: PR_URL,
      head_sha: HEAD_SHA,
      target_base: 'main'
    };
    const made = keep(
      createForceFixture({
        queue: { pr_wait: [{ bead_id: 'UI-1', added_at: 1, pr_url: PR_URL }] },
        attachment: () => ({
          prActions: {
            confirmLanding: async () => ({ ok: false, reason: 'unused' }),
            confirmPin: async () => ({ ok: true, merged: false }),
            forceMergeTarget: async () => ({
              ok: true,
              merged: false,
              direct,
              external: false
            })
          },
          // Another row is being merged, so this one only takes its place.
          mergeQueue: { kick: async () => {} }
        })
      })
    );
    const request_id = 'started-merge-1';
    const started = await made.force(ROW, 'merge', { pin: PIN, request_id });
    const authority = made.queue().merge_queue[0].authority;
    made.store.recordDirectMerge(
      '/tmp/example-workspace/force',
      /** @type {any} */ (authority),
      'refused',
      null,
      'merge_failed:protected_branch'
    );

    await made.handler.drain();
    const later = await made.force(ROW, 'merge', { pin: PIN, request_id });

    expect(started.outcome).toBe('started');
    expect(later).toMatchObject({
      outcome: 'failed',
      failure: { step: 'merge:pr', reason: 'merge_failed:protected_branch' },
      history: 'ok'
    });
  });

  describe('whose command GitHub refused without a known reason (UI-yvny §4)', () => {
    /**
     * A forced merge that answered `started` because its refusal says nothing.
     *
     * @param {Parameters<typeof waitingRow>[0]} [input]
     */
    async function unanswered(input) {
      /** @type {string|null} */
      let refusal = 'gh_failed';
      const made = waitingRow({
        refuseMerge: () => refusal,
        answer_wait_ms: 50,
        ...input
      });
      onTestFinished(() => made.att.mergeQueue.stop());
      const started = await made.force(ROW, 'merge', {
        pin: PIN,
        request_id: 'unanswered-merge'
      });
      await vi.waitFor(() => {
        expect(made.merges).toHaveLength(1);
        expect(made.att.prActions.isInFlight('UI-1')).toBe(false);
      });
      // From here the driver hears of queue changes, as it does in a server.
      made.att.mergeQueue.start();
      return {
        made,
        started,
        accept() {
          refusal = null;
        }
      };
    }

    test('sends no second command while the outcome is unknown', async () => {
      const { made, started } = await unanswered();

      const again = await made.force(ROW, 'merge', { pin: PIN });

      expect([started.outcome, again.outcome]).toEqual(['started', 'started']);
      expect(made.merges).toEqual([[7, HEAD_SHA]]);
    });

    test('fails once the merge is confirmed not landed and lets a new request merge', async () => {
      const { made, accept } = await unanswered();
      made.prs[7].is_draft = true;
      await made.att.prPoller.tick();
      await made.handler.drain();
      const ended = made.queue().force_requests['unanswered-merge'];
      made.prs[7].is_draft = false;
      accept();

      await made.force(ROW, 'merge', { pin: PIN, request_id: 'next-merge' });

      expect(ended).toMatchObject({
        outcome: 'failed',
        failure: { step: 'merge:pr', reason: 'pr_draft' }
      });
      await vi.waitFor(
        async () => {
          await made.handler.drain();
          expect(made.queue().force_requests['next-merge'].outcome).toBe(
            'applied'
          );
        },
        { timeout: 5000 }
      );
      expect(made.merges).toHaveLength(2);
    });

    test('neither shelves nor merges again a PR the user decided to merge', async () => {
      const { made } = await unanswered(decidedByUser());

      await made.att.prPoller.tick();
      await made.force(ROW, 'merge', { pin: PIN });

      expect(
        made.runtime.prObservations.get(made.workspace, 'UI-1')?.merge_decision
      ).toEqual({ pending: true, reason: '배포 확인' });
      expect(made.queue().merge_shelved).toEqual({});
      expect(made.merges).toEqual([[7, HEAD_SHA]]);
    });

    test('waits for the user again once the merge is confirmed not landed', async () => {
      const { made, accept } = await unanswered(decidedByUser());
      made.prs[7].is_draft = true;
      await made.att.prPoller.tick();
      await made.handler.drain();
      const ended = made.queue().force_requests['unanswered-merge'];
      await made.att.prPoller.tick();
      const shelf = made.queue().merge_shelved['UI-1'];
      made.prs[7].is_draft = false;
      accept();

      await made.force(ROW, 'merge', { pin: PIN, request_id: 'next-merge' });

      expect(ended.outcome).toBe('failed');
      expect(shelf).toMatchObject({ source: 'merge_decision' });
      await vi.waitFor(() => expect(made.merges).toHaveLength(2), {
        timeout: 5000
      });
    });
  });

  describe('of a PR whose merge the user decides (UI-yvny §3)', () => {
    /**
     * The same PR once the poller saw it.
     *
     * @param {Parameters<typeof waitingRow>[0]} [input]
     */
    async function asked(input) {
      const made = waitingRow({ ...decidedByUser(), ...input });
      await made.att.prPoller.tick();
      return made;
    }

    test('takes the PR off its shelf and merges the chosen commit', async () => {
      const made = await asked();
      const shelf = made.queue().merge_shelved['UI-1'];

      const answer = await made.force(ROW, 'merge', { pin: PIN });

      expect(shelf).toMatchObject({ source: 'merge_decision' });
      expect(answer.outcome).toBe('applied');
      expect(made.merges).toEqual([[7, HEAD_SHA]]);
      expect(made.queue().merge_shelved).toEqual({});
    });

    test('decides nothing about a commit the caller did not see', async () => {
      const made = await asked();

      const answer = await made.force(ROW, 'merge', {
        pin: { pr_number: 7, head_sha: NEXT_HEAD_SHA }
      });

      expect(answer.failure).toMatchObject({ reason: 'target_changed' });
      expect(made.merges).toEqual([]);
      expect(made.queue().merge_shelved['UI-1']).toMatchObject({
        source: 'merge_decision'
      });
    });

    test('waits for the user again after GitHub refused the merge', async () => {
      const made = await asked({ refuseMerge: () => 'protected_branch' });
      await made.force(ROW, 'merge', { pin: PIN });
      const unshelved = made.queue().merge_shelved;

      await made.att.prPoller.tick();

      expect(unshelved).toEqual({});
      expect(made.queue().merge_shelved['UI-1']).toMatchObject({
        source: 'merge_decision'
      });
    });

    test('announces the wait through the notifier of the attachment', async () => {
      const prWaitEntered = vi.fn(async () => {});

      await asked({
        options: () => ({
          getSubscriberCount: () => 1,
          notify: { enabled: () => false, prWaitEntered }
        })
      });

      expect(prWaitEntered).toHaveBeenCalledWith(
        expect.objectContaining({
          bead_id: 'UI-1',
          pr_url: PR_URL,
          merge_decision_wait: true,
          merge_decision_reason: '배포 확인'
        })
      );
    });
  });
});

describe('forced review release', () => {
  const HOLD = {
    kind: /** @type {const} */ ('review_hold'),
    bead_id: 'UI-1'
  };

  /**
   * @param {{ observeReviewReceipt: (bead_id: string) => Promise<any> }} actions
   */
  async function reviewState(actions) {
    return (await actions.observeReviewReceipt('UI-1')).state;
  }

  test('keeps the review condition passed when the gate is judged again and after a restart', async () => {
    const made = waitingRow();
    const before = await reviewState(made.att.prActions);

    const answer = await made.force(HOLD, 'release', { pin: PIN });
    const again = await reviewState(made.att.prActions);
    const restarted = await reviewState(made.restart().att.prActions);

    expect(answer.outcome).toBe('applied');
    expect([before, again, restarted]).toEqual([
      'missing',
      'current',
      'current'
    ]);
  });

  test('still runs the verification before the merge', async () => {
    const made = waitingRow();
    const operations = made.att.repoOperationCoordinator;
    vi.spyOn(operations, 'hasConfig').mockResolvedValue(
      /** @type {any} */ ({
        ok: true,
        verify_script_path: 'repo-ops/script/verify'
      })
    );
    const verify = vi
      .spyOn(operations, 'ensureVerify')
      .mockResolvedValue(
        /** @type {any} */ ({ ok: false, code: 'verify_not_ready' })
      );
    await made.att.prActions.probeMergeability('UI-1');
    const before = verify.mock.calls.length;

    await made.force(HOLD, 'release', { pin: PIN });
    const gated = await made.att.prActions.merge('UI-1');

    expect(before).toBe(0);
    expect(verify).toHaveBeenCalled();
    expect(gated.ok).toBe(false);
    expect(made.merges).toEqual([]);
  });

  test('holds the row again when a new commit arrives', async () => {
    const made = waitingRow();
    await made.force(HOLD, 'release', { pin: PIN });

    made.prs[7].head_sha = NEXT_HEAD_SHA;
    const moved = await reviewState(made.att.prActions);
    made.prs[7].head_sha = HEAD_SHA;
    const moved_back = await reviewState(made.att.prActions);

    expect([moved, moved_back]).toEqual(['missing', 'missing']);
  });

  test('draws the row without the review reason', async () => {
    const made = waitingRow();

    await made.force(HOLD, 'release', { pin: PIN });

    const seen = made.runtime.prObservations.get(made.workspace, 'UI-1');
    expect(
      evaluateMergeGate(seen, {
        review_receipt_state: seen?.review_receipt?.state ?? 'undetermined',
        verify_receipt_state: { declaration_state: 'absent', receipt: null }
      })
    ).toMatchObject({ enabled: true });
  });
});

/**
 * @param {Pick<ReturnType<typeof waitingRow>, 'store'> & { workspace: string }} made
 * @param {string} [operation_id]
 */
function queueDeployment({ store, workspace }, operation_id = 'deploy-1') {
  store.ensureRepoOperation(
    workspace,
    /** @type {any} */ ({ ...operationRecord(), operation_id })
  );
  return store.snapshot(workspace).repo_operations[operation_id].attempt_id;
}

/**
 * @param {Pick<ReturnType<typeof waitingRow>, 'store'> & { workspace: string }} made
 * @param {string} [operation_id]
 */
function startDeployment(made, operation_id = 'deploy-1') {
  made.store.startRepoOperation(made.workspace, {
    operation_id,
    attempt_id: queueDeployment(made, operation_id),
    process_identity: { pid: 500, pgid: 500, started_at: 100 },
    log_path: '/tmp/example/deploy.log',
    target_sha: MERGE_SHA
  });
}

describe('forced settle', () => {
  test('finishes a merged row past the paused attempts later ones continued', async () => {
    // hermes-ops-x7e: two old pauses kept refusing with `attempt_running`.
    const { force, queue, beads } = waitingRow({
      prs: MERGED_PR,
      row: { merge_sha: MERGE_SHA, cleanup_cursor: 'repo_operations' },
      queue: {
        cleanup_failed: {
          'UI-1': { step: 'repo_operations', reason: 'condition_wait', at: 1 }
        },
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'paused'
          }),
          'UI-1-2': attemptRecord({
            attempt_id: 'UI-1-2',
            bead_id: 'UI-1',
            status: 'paused',
            resumed_from: 'UI-1-1'
          }),
          'UI-1-3': attemptRecord({
            attempt_id: 'UI-1-3',
            bead_id: 'UI-1',
            status: 'done',
            finished_at: 200,
            resumed_from: 'UI-1-2'
          })
        }
      }
    });

    const answer = await force(ROW, 'settle');

    expect(answer.failure).toBeNull();
    expect(stepsOf(answer)).toEqual(
      expect.arrayContaining([
        'end:attempt UI-1-1 → ok',
        'end:attempt UI-1-2 → ok',
        'confirm:landing → ok',
        'settle:pr_wait → ok'
      ])
    );
    expect(beads['UI-1'].status).toBe('closed');
    expect(beads['UI-1'].close_reason).toBe('merged: ' + MERGE_SHA);
    expect(queue().pr_wait).toEqual([]);
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
  });

  test('finishes a row whose conversation window is still recorded in another workspace', async () => {
    // hermes-ops-pm1: the window sat elsewhere and kept refusing with
    // `conversation_open`.
    const { force, queue } = waitingRow({
      prs: MERGED_PR,
      row: { merge_sha: MERGE_SHA, cleanup_cursor: 'repo_operations' },
      queue: {
        cleanup_failed: {
          'UI-1': { step: 'repo_operations', reason: 'script_failed', at: 1 }
        },
        interactive_sessions: {
          'UI-1:resolve': conversationRecord({
            bead_id: 'UI-1',
            tmux_session: 'another-workspace',
            cwd: '/another/repo'
          })
        }
      }
    });

    const answer = await force(ROW, 'settle');

    expect(stepsOf(answer)).toEqual([
      'clear:conversation_record → ok',
      'confirm:landing → ok',
      'settle:pr_wait → ok'
    ]);
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
  });

  test('reads the merge commit from GitHub when the row recorded none', async () => {
    const { force, queue } = waitingRow({ prs: MERGED_PR });

    const answer = await force(ROW, 'settle');

    expect(answer.outcome).toBe('applied');
    expect(queue().done[0]).toMatchObject({
      bead_id: 'UI-1',
      merge_sha: MERGE_SHA
    });
  });

  test('replaces a merge commit that is not the one GitHub names', async () => {
    const { force, queue } = waitingRow({
      prs: MERGED_PR,
      row: { merge_sha: '4'.repeat(40) }
    });

    await force(ROW, 'settle');

    expect(queue().done[0].merge_sha).toBe(MERGE_SHA);
  });

  test('takes an unmerged row down and leaves its Bead open', async () => {
    const { force, queue, beads } = waitingRow();

    const answer = await force(ROW, 'settle');

    expect(answer.outcome).toBe('applied');
    expect(answer.steps).toContainEqual({
      step: 'confirm:landing',
      result: 'unconfirmed',
      reason: 'pr_not_merged'
    });
    expect(queue().pr_wait).toEqual([]);
    expect(queue().done).toEqual([]);
    expect(beads['UI-1'].status).toBe('resolved');
  });

  test('leaves the Bead open when the merge commit is not on the remote base', async () => {
    const { force, queue, beads } = waitingRow({
      prs: MERGED_PR,
      git: (args) =>
        args[0] === 'rev-parse'
          ? { code: 0, stdout: BASE_TIP, stderr: '' }
          : args[0] === 'merge-base'
            ? { code: 1, stdout: '', stderr: '' }
            : null
    });

    const answer = await force(ROW, 'settle');

    expect(answer.steps).toContainEqual({
      step: 'confirm:landing',
      result: 'unconfirmed',
      reason: 'not_in_base'
    });
    expect(queue().pr_wait).toEqual([]);
    expect(beads['UI-1'].status).toBe('resolved');
  });

  test('cancels a deployment still waiting for its turn', async () => {
    const { force, queue } = waitingRow({
      prs: MERGED_PR,
      queue: { repo_operations: { 'deploy-1': operationRecord() } }
    });

    const answer = await force(ROW, 'settle');

    expect(stepsOf(answer)).toEqual([
      'detach:repo_operation deploy-1 → ok',
      'confirm:landing → ok',
      'settle:pr_wait → ok'
    ]);
    expect(queue().repo_operations['deploy-1'].state).toBe('cancelled');
  });

  test('gives up a discard under way before it finishes the row', async () => {
    const { force, queue } = waitingRow({
      prs: MERGED_PR,
      queue: {
        discard_operations: {
          'discard-1': discardRecord({
            phase: 'requested',
            last_error: 'archive_failed'
          })
        }
      }
    });

    const answer = await force(ROW, 'settle');

    expect(stepsOf(answer)).toEqual([
      'abandon:discard discard-1 → ok',
      'confirm:landing → ok',
      'settle:pr_wait → ok'
    ]);
    expect(queue().discard_operations['discard-1'].phase).toBe('abandoned');
  });

  /**
   * Let something come up while GitHub is read for the settle, after the first
   * pass has cleared what stood there.
   *
   * @param {ReturnType<typeof waitingRow>} made
   * @param {() => void} arise
   */
  function duringRead(made, arise) {
    const { prActions } = made.att;
    const read = prActions.confirmLanding;
    return vi
      .spyOn(prActions, 'confirmLanding')
      .mockImplementationOnce(async (/** @type {string} */ bead_id) => {
        const found = await read(bead_id);
        arise();
        return found;
      });
  }

  /**
   * @param {ReturnType<typeof waitingRow>} made
   * @param {string} kind
   */
  function openConversation(made, kind) {
    made.store.recordInteractiveSession(
      made.workspace,
      /** @type {any} */ (conversationRecord({ bead_id: 'UI-1', kind }))
    );
  }

  /** @param {ReturnType<typeof waitingRow>} made */
  function pauseAttempt({ store, workspace }) {
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: { attempt_id: 'UI-1-9', bead_id: 'UI-1' }
    });
    store.updateAttempt(workspace, {
      attempt_id: 'UI-1-9',
      patch: { status: 'paused' }
    });
  }

  /** @param {ReturnType<typeof waitingRow>} made */
  function failDiscard({ store, workspace }) {
    store.createDiscardOperation(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: 'UI-1',
        attempt_id: null,
        source_snapshot: { repo: '/repo', branch: 'UI-1' }
      }
    });
    store.failDiscardOperation(workspace, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      reason: 'archive_failed'
    });
  }

  /** @param {ReturnType<typeof waitingRow>} made */
  const unsettled = (made) =>
    Object.values(made.queue().interactive_sessions).filter(
      (record) => record.settled_at === null
    );

  test('settles a conversation opened while GitHub was read, beside the one it already settled', async () => {
    const made = waitingRow({
      prs: MERGED_PR,
      queue: {
        interactive_sessions: {
          'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
        }
      }
    });
    duringRead(made, () => openConversation(made, 'inquiry'));

    const answer = await made.force(ROW, 'settle');

    expect(stepsOf(answer)).toEqual([
      'clear:conversation_record → ok',
      'confirm:landing → ok',
      'clear:conversation_record (2) → ok',
      'settle:pr_wait → ok'
    ]);
    expect(Object.keys(made.queue().interactive_sessions)).toHaveLength(2);
    expect(unsettled(made)).toEqual([]);
  });

  test('settles a conversation opened while the Bead was being closed', async () => {
    const made = waitingRow({ prs: MERGED_PR });
    const close = made.bd.setStatus;
    vi.spyOn(made.bd, 'setStatus').mockImplementationOnce(
      async (bead_id, status) => {
        await close(bead_id, status);
        openConversation(made, 'resolve');
      }
    );

    const answer = await made.force(ROW, 'settle');

    expect(stepsOf(answer)).toContain('clear:conversation_record → ok');
    expect(unsettled(made)).toEqual([]);
  });

  test('settles a conversation opened during the read of a row it only takes down', async () => {
    const made = waitingRow();
    duringRead(made, () => openConversation(made, 'resolve'));

    const answer = await made.force(ROW, 'settle');

    expect(stepsOf(answer)).toEqual([
      'confirm:landing → unconfirmed',
      'clear:conversation_record → ok',
      'remove:pr_wait UI-1 → ok'
    ]);
    expect(unsettled(made)).toEqual([]);
  });

  test.each([
    {
      what: 'an attempt',
      step: 'end:attempt UI-1-9 → ok',
      arise: pauseAttempt
    },
    {
      what: 'a waiting deployment',
      step: 'detach:repo_operation deploy-1 → ok',
      arise: queueDeployment
    },
    {
      what: 'a discard',
      step: 'abandon:discard discard-1 → ok',
      arise: failDiscard
    }
  ])(
    'clears $what that came up while GitHub was read',
    async ({ step, arise }) => {
      const made = waitingRow({ prs: MERGED_PR });
      duringRead(made, () => arise(made));

      const answer = await made.force(ROW, 'settle');

      expect(stepsOf(answer)).toEqual([
        'confirm:landing → ok',
        step,
        'settle:pr_wait → ok'
      ]);
    }
  );

  test('stands behind a deployment that started while GitHub was read', async () => {
    const made = waitingRow({
      prs: MERGED_PR,
      processes: [{ pid: 500, started_at: 100 }]
    });
    duringRead(made, () => startDeployment(made));

    const answer = await made.force(ROW, 'settle');

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'deploy-1' }
    });
    expect(made.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(made.beads['UI-1'].status).toBe('resolved');
  });

  test('puts the Bead back when a deployment started while it was being closed', async () => {
    const made = waitingRow({
      prs: MERGED_PR,
      processes: [{ pid: 500, started_at: 100 }]
    });
    const close = made.bd.setStatus;
    vi.spyOn(made.bd, 'setStatus').mockImplementationOnce(
      async (bead_id, status) => {
        await close(bead_id, status);
        startDeployment(made);
      }
    );

    const answer = await made.force(ROW, 'settle');

    expect(answer.outcome).toBe('queued');
    expect(stepsOf(answer)).toEqual([
      'confirm:landing → ok',
      'restore:bead UI-1 → ok'
    ]);
    expect(made.beads['UI-1'].status).toBe('resolved');
  });

  test('takes the row off a shared deployment it was linked to again', async () => {
    const shared = {
      subjects: [
        { bead_id: 'UI-1', merged_sha: MERGE_SHA },
        { bead_id: 'UI-2', merged_sha: MERGE_SHA }
      ]
    };
    const made = waitingRow({
      prs: MERGED_PR,
      queue: { repo_operations: { 'deploy-1': operationRecord(shared) } }
    });
    duringRead(made, () => {
      made.store.ensureRepoOperation(
        made.workspace,
        /** @type {any} */ ({
          ...operationRecord(shared),
          operation_id: 'deploy-1'
        })
      );
    });

    const answer = await made.force(ROW, 'settle');

    expect(stepsOf(answer)).toEqual([
      'detach:repo_operation deploy-1 → ok',
      'confirm:landing → ok',
      'detach:repo_operation deploy-1 (2) → ok',
      'settle:pr_wait → ok'
    ]);
    expect(made.queue().repo_operations['deploy-1'].subjects).toMatchObject([
      { bead_id: 'UI-2' }
    ]);
  });

  test.each([
    {
      what: 'waits',
      start: false,
      ended: {
        outcome: 'failed',
        failure: { step: 'settle:pr_wait', reason: 'repo_operation_link_kept' }
      }
    },
    {
      what: 'runs',
      start: true,
      ended: { outcome: 'queued', waiting_for: { operation_id: 'deploy-2' } }
    }
  ])(
    'finishes no row that got a deployment that $what while the last one was taken off',
    async ({ start, ended }) => {
      const made = waitingRow({
        prs: MERGED_PR,
        processes: [{ pid: 500, started_at: 100 }]
      });
      const close = made.bd.setStatus;
      vi.spyOn(made.bd, 'setStatus').mockImplementationOnce(
        async (bead_id, status) => {
          await close(bead_id, status);
          queueDeployment(made);
        }
      );
      const { repoOperationCoordinator } = made.att;
      const detach = repoOperationCoordinator.forceDetach;
      vi.spyOn(repoOperationCoordinator, 'forceDetach').mockImplementationOnce(
        async (/** @type {any} */ input) => {
          const detached = await detach(input);
          (start ? startDeployment : queueDeployment)(made, 'deploy-2');
          return detached;
        }
      );

      const answer = await made.force(ROW, 'settle');

      expect(answer).toMatchObject(ended);
      expect(made.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('resolved');
    }
  );

  test('names the clearing step that failed and leaves the Bead open', async () => {
    const made = waitingRow({
      prs: MERGED_PR,
      processes: [{ pid: 600, started_at: 100, survives: true }]
    });
    duringRead(made, () => {
      pauseAttempt(made);
      made.store.updateAttempt(made.workspace, {
        attempt_id: 'UI-1-9',
        patch: {
          status: 'running',
          process_identity: { pid: 600, pgid: 600, started_at: 100 }
        }
      });
    });

    const answer = await made.force(ROW, 'settle');

    expect(answer.failure).toEqual({
      step: 'end:attempt UI-1-9',
      reason: 'process_still_running'
    });
    expect(stepsOf(answer)).toEqual([
      'confirm:landing → ok',
      'end:attempt UI-1-9 → failed'
    ]);
    expect(made.beads['UI-1'].status).toBe('resolved');
  });

  test('reads the landing again after a wait when it was not confirmed before', async () => {
    const made = waitingRow({ processes: [{ pid: 500, started_at: 100 }] });
    duringRead(made, () => startDeployment(made));
    const waiting = await made.force(ROW, 'settle');
    Object.assign(made.prs[7], MERGED_PR[7]);
    made.store.settleRepoOperation(made.workspace, {
      operation_id: 'deploy-1',
      attempt_id: made.queue().repo_operations['deploy-1'].attempt_id,
      exit_code: 1,
      signal: null
    });

    await made.handler.drain();

    expect(waiting.outcome).toBe('queued');
    expect(made.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
  });

  /**
   * A settle whose last write does not take, on a row an old conversation
   * still stood on.
   *
   * @param {() => any} write - What the write does instead.
   */
  function refusedWrite(write) {
    const made = waitingRow({
      prs: MERGED_PR,
      queue: {
        interactive_sessions: {
          'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
        }
      }
    });
    vi.spyOn(made.store, 'forceSettlePrWait').mockImplementationOnce(write);
    return made;
  }

  test.each([
    [
      'does not take',
      () => ({ ok: false, conflict: false }),
      'settle_not_applied'
    ],
    [
      'cannot reach the disk',
      () => {
        throw new Error('ENOSPC: no space left on device');
      },
      'settle_not_saved'
    ]
  ])(
    'puts the Bead back when the last write %s',
    async (_name, write, reason) => {
      const made = refusedWrite(write);

      const answer = await made.force(ROW, 'settle');

      expect(answer).toMatchObject({
        outcome: 'failed',
        failure: { step: 'settle:pr_wait', reason },
        history: 'ok'
      });
      expect(stepsOf(answer)).toEqual([
        'clear:conversation_record → ok',
        'confirm:landing → ok',
        'restore:bead UI-1 → ok',
        'settle:pr_wait → failed'
      ]);
      expect(made.beads['UI-1'].status).toBe('resolved');
      expect(made.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
    }
  );

  test('writes the failed step and the steps before it to the history', async () => {
    const made = refusedWrite(() => ({ ok: false, conflict: false }));

    const answer = await made.force(ROW, 'settle');

    const [line] = made.att.historyFeed.timeline.readTimeline('UI-1').slice(-1);
    expect(line).toMatchObject({
      summary: expect.stringContaining('settle:pr_wait · settle_not_applied'),
      force: { outcome: 'failed', steps: answer.steps }
    });
  });

  test('says so when the Bead cannot be put back either', async () => {
    const made = refusedWrite(() => ({ ok: false, conflict: false }));
    const write = made.bd.setStatus;
    vi.spyOn(made.bd, 'setStatus').mockImplementation(
      async (bead_id, status) => {
        if (status !== 'closed') {
          throw new Error('bd down');
        }
        await write(bead_id, status);
      }
    );

    const answer = await made.force(ROW, 'settle');

    expect(answer.failure).toEqual({
      step: 'settle:pr_wait',
      reason: 'settle_not_applied'
    });
    expect(answer.steps).toContainEqual({
      step: 'restore:bead UI-1',
      result: 'failed',
      reason: 'bd_restore_failed'
    });
    expect(answer.line).toContain('Bead를 원래 상태로 되돌리지 못했습니다');
  });

  test('leaves a Bead that was already closed as it is when the write does not take', async () => {
    const made = refusedWrite(() => ({ ok: false, conflict: false }));
    made.beads['UI-1'].status = 'closed';

    const answer = await made.force(ROW, 'settle');

    expect(answer.outcome).toBe('failed');
    expect(stepsOf(answer)).not.toContain('restore:bead UI-1 → ok');
    expect(made.beads['UI-1'].status).toBe('closed');
  });

  test('stands behind the deployment that is running for the row', async () => {
    const { force, queue } = waitingRow({
      prs: MERGED_PR,
      processes: [{ pid: 500, started_at: 100 }],
      queue: {
        repo_operations: {
          'deploy-1': operationRecord({
            state: 'running',
            started_at: 100,
            process_identity: { pid: 500, pgid: 500, started_at: 100 }
          })
        }
      }
    });

    const answer = await force(ROW, 'settle');

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'deploy-1', bead_ids: ['UI-1'] }
    });
    expect(queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
  });

  test('goes on from the step a restart cut off', async () => {
    const made = waitingRow({ prs: MERGED_PR });
    const request = { request_id: 'cut-off-settle' };
    let reached = () => {};
    const closing = new Promise((resolve) => {
      reached = () => resolve(undefined);
    });
    vi.spyOn(made.bd, 'readStatus').mockImplementationOnce(() => {
      reached();
      return new Promise(() => {});
    });
    void made.force(ROW, 'settle', request);
    await closing;
    const after = made.restart();
    const read = vi.spyOn(after.att.prActions, 'confirmLanding');

    const answer = await after.force(ROW, 'settle', request);

    expect(answer.outcome).toBe('applied');
    expect(read).not.toHaveBeenCalled();
    expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
  });
});

/**
 * Stop the server right after `send` closed the Bead: the read that would
 * confirm the close never answers, so nothing after it happens.
 *
 * @param {ReturnType<typeof waitingRow>} made
 * @param {() => Promise<unknown>} send
 */
async function closedThenCut(made, send) {
  const read = made.bd.readStatus;
  await new Promise((resolve) => {
    vi.spyOn(made.bd, 'readStatus').mockImplementation(async (bead_id) => {
      const status = await read(bead_id);
      if (bead_id === 'UI-1' && status === 'closed') {
        resolve(undefined);
        return new Promise(() => {});
      }
      return status;
    });
    void send();
  });
  vi.mocked(made.bd.readStatus).mockRestore();
}

describe('a settle a restart cut off after it closed the Bead', () => {
  const REQUEST = { request_id: 'cut-off-close' };

  test('puts the Bead back and leaves the row and the request', async () => {
    const made = waitingRow({ prs: MERGED_PR });
    await closedThenCut(made, () => made.force(ROW, 'settle', REQUEST));

    const after = made.restart();
    await after.handler.drain();

    expect(made.beads['UI-1'].status).toBe('resolved');
    expect(after.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(after.queue().force_requests['cut-off-close']).toMatchObject({
      state: 'running',
      steps: [
        { step: 'confirm:landing' },
        { step: 'restore:bead UI-1', result: 'ok', reason: 'resolved' }
      ]
    });
  });

  /** @param {Pick<ReturnType<typeof waitingRow>, 'store'>} made */
  const refuseSave = ({ store }) =>
    vi
      .spyOn(store, 'forceSettlePrWait')
      .mockImplementationOnce(
        () => /** @type {any} */ ({ ok: false, conflict: false })
      );

  /**
   * Let `bd` close Beads and put none back.
   *
   * @param {Pick<ReturnType<typeof waitingRow>, 'bd'>} made
   */
  function refuseReopen({ bd }) {
    const write = bd.setStatus;
    return vi
      .spyOn(bd, 'setStatus')
      .mockImplementation(async (bead_id, status) => {
        if (status !== 'closed') {
          throw new Error('bd down');
        }
        await write(bead_id, status);
      });
  }

  /** What a request says that ended on a Bead it could not put back. */
  const NOT_REOPENED = {
    outcome: 'failed',
    failure: { step: 'restore:bead UI-1', reason: 'bd_restore_failed' }
  };

  /** @param {{ att: any }} server */
  const lastLine = ({ att }) =>
    att.historyFeed.timeline.readTimeline('UI-1').at(-1);

  /**
   * A settle cut off on its close, and the server started again.
   *
   * @param {Parameters<typeof waitingRow>[0]} [input]
   */
  async function cutOff(input) {
    const made = waitingRow({ prs: MERGED_PR, ...input });
    await closedThenCut(made, () => made.force(ROW, 'settle', REQUEST));
    return { made, after: made.restart() };
  }

  test.each([
    {
      what: 'its row cannot be saved',
      outcome: 'failed',
      arise: (/** @type {any} */ after) => refuseSave(after)
    },
    {
      what: 'a deployment runs for it',
      outcome: 'queued',
      arise: (/** @type {any} */ after, /** @type {string} */ workspace) =>
        startDeployment({ ...after, workspace })
    }
  ])(
    'keeps the Bead as it was when it is sent again and $what',
    async ({ outcome, arise }) => {
      const { made, after } = await cutOff({
        processes: [{ pid: 500, started_at: 100 }]
      });
      await after.handler.drain();
      arise(after, made.workspace);

      const answer = await after.force(ROW, 'settle', REQUEST);

      expect(answer.outcome).toBe(outcome);
      expect(made.beads['UI-1'].status).toBe('resolved');
    }
  );

  test('finishes the row once when it is sent again', async () => {
    const { made, after } = await cutOff();
    await after.handler.drain();

    const answer = await after.force(ROW, 'settle', REQUEST);

    expect(answer.outcome).toBe('applied');
    expect(made.beads['UI-1'].status).toBe('closed');
    expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
  });

  test('ends on a Bead that cannot be put back, tries it once, and lets other Beads go on', async () => {
    const other = {
      kind: /** @type {const} */ ('pr_wait'),
      bead_id: 'UI-2'
    };
    const made = waitingRow({
      processes: [{ pid: 500, started_at: 100 }],
      prs: {
        ...MERGED_PR,
        8: { ...MERGED_PR[7], head_ref: 'UI-2' }
      },
      beads: { 'UI-2': { status: 'resolved' } },
      queue: {
        pr_wait: ['UI-1', 'UI-2'].map((bead_id, index) => ({
          bead_id,
          added_at: index + 1,
          pr_url: `https://github.com/example/repo/pull/${index + 7}`,
          head_ref: bead_id
        })),
        repo_operations: {
          'deploy-2': operationRecord({
            subjects: [{ bead_id: 'UI-2', merged_sha: MERGE_SHA }],
            state: 'running',
            started_at: 100,
            process_identity: { pid: 500, pgid: 500, started_at: 100 }
          })
        }
      }
    });
    await made.force(other, 'settle', { request_id: 'other-settle' });
    await closedThenCut(made, () => made.force(ROW, 'settle', REQUEST));
    made.processes.delete(500);
    const down = refuseReopen(made);

    const after = made.restart();
    await after.handler.drain();
    const reported = after.queue().force_requests['cut-off-close'];
    down.mockRestore();
    const later = made.restart();
    await later.handler.drain();

    expect(reported).toMatchObject({
      state: 'done',
      outcome: 'failed',
      failure: { step: 'restore:bead UI-1', reason: 'bd_restore_failed' },
      notes: ['Bead를 원래 상태로 되돌리지 못했습니다'],
      history: 'ok'
    });
    const [line] = after.att.historyFeed.timeline
      .readTimeline('UI-1')
      .slice(-1);
    expect(line.summary).toContain('restore:bead UI-1 · bd_restore_failed');
    expect(line.summary).toContain('Bead를 원래 상태로 되돌리지 못했습니다');
    expect(made.beads['UI-1'].status).toBe('closed');
    expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-2']);
  });

  test('writes a Bead it cannot put back to the history before it answers a resend', async () => {
    const { made, after } = await cutOff();
    refuseReopen(made);

    const answer = await after.force(ROW, 'settle', REQUEST);

    expect(answer).toMatchObject({ ...NOT_REOPENED, history: 'ok' });
    expect(lastLine(after).force).toMatchObject({
      request_id: 'cut-off-close',
      outcome: 'failed'
    });
  });

  test('closes no Bead whose status before it could not be kept', async () => {
    const made = waitingRow({ prs: MERGED_PR });
    const read = made.bd.readStatus;
    vi.spyOn(made.bd, 'readStatus').mockImplementationOnce(async (bead_id) => {
      const status = await read(bead_id);
      vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw new Error('ENOSPC: no space left on device');
      });
      return status;
    });
    const write = vi.spyOn(made.bd, 'setStatus');

    const answer = await made.force(ROW, 'settle');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'settle:pr_wait', reason: 'close_mark_not_saved' }
    });
    expect(write).not.toHaveBeenCalled();
  });

  test('closes no Bead whose status before it nobody could read', async () => {
    const made = waitingRow({ prs: MERGED_PR });
    vi.spyOn(made.bd, 'readStatus').mockResolvedValueOnce(
      /** @type {any} */ (undefined)
    );

    const answer = await made.force(ROW, 'settle');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'settle:pr_wait', reason: 'bd_read_failed' }
    });
    expect(made.beads['UI-1'].status).toBe('resolved');
  });

  describe('that stays closed', () => {
    /**
     * Stop the server at the write that moves the row, once `save` answered it.
     * What it would still have written to the request never gets there.
     *
     * @param {ReturnType<typeof waitingRow>} made
     * @param {(workspace: string, input: any) => any} save
     */
    function stopAtRowSave({ store }, save) {
      vi.spyOn(store, 'forceSettlePrWait').mockImplementationOnce(
        (workspace, input) => {
          const saved = save(workspace, input);
          for (const lost of /** @type {const} */ ([
            'recordForceStep',
            'settleForceClosing',
            'updateForceRequest'
          ])) {
            vi.spyOn(store, lost).mockReturnValue(
              /** @type {any} */ ({ ok: false, conflict: false })
            );
          }
          return saved;
        }
      );
    }

    test('because its row was finished before the request ended', async () => {
      const made = waitingRow({ prs: MERGED_PR });
      const save = made.store.forceSettlePrWait;
      stopAtRowSave(made, save);
      await made.force(ROW, 'settle', REQUEST);

      const after = made.restart();
      await after.handler.drain();

      expect(after.queue().force_requests['cut-off-close'].state).toBe(
        'running'
      );
      expect(made.beads['UI-1'].status).toBe('closed');
    });

    /** The row of a cleanup that had only the close left. */
    const closing = {
      row: { merge_sha: MERGE_SHA, cleanup_cursor: 'parent_close' }
    };

    test('because the ordinary cleanup finished the row first', async () => {
      const { made, after } = await cutOff(closing);

      await after.att.prActions.resumeRepoOperations();
      await after.handler.drain();

      expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('closed');
    });

    test('because the cleanup it waited for finished the row', async () => {
      const { made, after } = await cutOff(closing);
      const read = made.bd.readIssue;
      let go = () => {};
      const held = new Promise((resolve) => {
        go = () => resolve(undefined);
      });
      vi.spyOn(made.bd, 'readIssue').mockImplementationOnce(async (bead_id) => {
        await held;
        return read(bead_id);
      });
      const write = vi.spyOn(made.bd, 'setStatus');

      const cleanup = after.att.prActions.resumeRepoOperations();
      const drained = after.handler.drain();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const during = made.beads['UI-1'].status;
      go();
      await Promise.all([cleanup, drained]);

      expect(during).toBe('closed');
      expect(write).not.toHaveBeenCalledWith('UI-1', 'resolved');
      expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('closed');
    });

    test('because it was closed before the request', async () => {
      const made = waitingRow({
        prs: MERGED_PR,
        beads: { 'UI-1': { status: 'closed' } }
      });
      stopAtRowSave(made, () => ({ ok: false, conflict: false }));
      await made.force(ROW, 'settle', REQUEST);

      const after = made.restart();
      const cut = after.queue().force_requests['cut-off-close'];
      await after.handler.drain();

      expect(cut.state).toBe('running');
      expect(cut.closing).toBeUndefined();
      expect(after.queue().force_requests['cut-off-close'].steps).toEqual([
        expect.objectContaining({ step: 'confirm:landing' })
      ]);
      expect(after.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('closed');
    });
  });

  describe('while the server is still starting', () => {
    /** A settle cut off on its close, before a start that ends on `ended`. */
    async function starting() {
      let ended = () => {};
      const startup = new Promise((resolve) => {
        ended = () => resolve(undefined);
      });
      return { ...(await cutOff({ startup: () => startup })), ended };
    }

    test('puts the Bead back before the resent request goes on', async () => {
      const { made, after, ended } = await starting();
      refuseSave(after);

      const sent = after.force(ROW, 'settle', REQUEST);
      const drained = after.handler.drain();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = after.queue().force_requests['cut-off-close'].steps.length;
      ended();
      const [answer] = await Promise.all([sent, drained]);

      expect(made.beads['UI-1'].status).toBe('resolved');
      expect(before).toBe(1);
      expect(answer).toMatchObject({
        outcome: 'failed',
        failure: { step: 'settle:pr_wait', reason: 'settle_not_applied' }
      });
    });

    test('lets a new request finish the row at once, and leaves it finished', async () => {
      const { made, after, ended } = await starting();
      const drained = after.handler.drain();

      const answer = await after.force(ROW, 'settle');
      ended();
      await drained;

      expect(answer.outcome).toBe('applied');
      expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('closed');
    });
  });

  describe('at a real start of the server', () => {
    afterEach(() => {
      __resetWorkerAttachmentsForTest();
      __resetWorkerRuntimeForTest();
    });

    /**
     * A settle cut off on its close, before a start whose resumed cleanups end
     * as `resume` says.
     *
     * @param {() => Promise<any>} resume
     * @param {(att: any) => void} [prepare] - What else is wrong with it.
     */
    async function startAgain(resume, prepare) {
      let stopped = false;
      const made = waitingRow({
        prs: MERGED_PR,
        options: () => (stopped ? { runtime: getWorkerRuntime() } : {})
      });
      await closedThenCut(made, () => made.force(ROW, 'settle', REQUEST));
      stopped = true;
      __resetWorkerRuntimeForTest();
      const { att } = made.restart();
      vi.spyOn(att.prActions, 'resumeRepoOperations').mockImplementation(
        resume
      );
      prepare?.(att);
      __registerWorkerAttachmentForTest(made.workspace, att);
      initWorkerRuntime({ workspaces: [made.workspace] });
      return { made, att };
    }

    test('goes on with a resent request only after the cleanups were resumed', async () => {
      let ended = () => {};
      const resumed = new Promise((resolve) => {
        ended = () => resolve([]);
      });
      const { made, att } = await startAgain(() => resumed);
      refuseSave({ store: att.runtime.queueStore });
      await vi.waitFor(() =>
        expect(att.prActions.resumeRepoOperations).toHaveBeenCalled()
      );

      const sent = forceWorker(
        made.workspace,
        {
          ...REQUEST,
          target: ROW,
          action: 'settle',
          actor: SESSION,
          reason: '시험'
        },
        'rest'
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const during = made.beads['UI-1'].status;
      ended();
      const answer = await sent;

      expect(during).toBe('closed');
      expect(answer).toMatchObject({
        outcome: 'failed',
        steps: expect.arrayContaining([
          { step: 'restore:bead UI-1', result: 'ok', reason: 'resolved' }
        ])
      });
      expect(made.beads['UI-1'].status).toBe('resolved');
    });

    test('puts the Bead back also when the cleanups cannot be resumed', async () => {
      const { made } = await startAgain(async () => {
        throw new Error('resume failed');
      });

      await vi.waitFor(() =>
        expect(made.beads['UI-1'].status).toBe('resolved')
      );
    });

    const down = async () => {
      throw new Error('down');
    };

    test.each([
      ['discardCoordinator', 'recoverFences'],
      ['scheduler', 'recoverControls'],
      ['discardCoordinator', 'recover'],
      ['scheduler', 'reconcile'],
      ['providerHealth', 'start']
    ])(
      'puts the Bead back also when %s.%s ends the start',
      async (part, name) => {
        const { made, att } = await startAgain(
          async () => [],
          (found) => {
            vi.spyOn(found[part], name).mockImplementation(down);
          }
        );

        await vi.waitFor(() =>
          expect(made.beads['UI-1'].status).toBe('resolved')
        );
        expect(att.prActions.resumeRepoOperations).not.toHaveBeenCalled();
      }
    );

    test('runs no waiting request after a start that ended early', async () => {
      const { made, att } = await startAgain(
        async () => [],
        (found) => {
          const store = found.runtime.queueStore;
          store.openForceRequest(found.workspace, {
            request_id: 'waits-for-its-turn',
            digest: 'digest',
            target: { kind: 'pr_wait', bead_id: 'UI-1' },
            bead_id: 'UI-1',
            action: 'remove',
            actor: SESSION,
            reason: '시험',
            pin: null,
            skipped_checks: []
          });
          store.updateForceRequest(found.workspace, 'waits-for-its-turn', {
            state: 'queued',
            outcome: 'queued'
          });
          vi.spyOn(found.scheduler, 'reconcile').mockImplementation(down);
        }
      );

      await vi.waitFor(() =>
        expect(made.beads['UI-1'].status).toBe('resolved')
      );
      emitQueueChanged(made.workspace);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const queue = att.runtime.queueStore.snapshot(made.workspace);
      expect(queue.force_requests['waits-for-its-turn'].state).toBe('queued');
      expect(queue.pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
    });

    test('reads nothing when the records could not be migrated', async () => {
      const { made, att } = await startAgain(
        async () => [],
        (found) => {
          vi.spyOn(found.recordRetention, 'migrate').mockReturnValue(
            /** @type {any} */ ({ ok: false })
          );
        }
      );
      const read = vi.spyOn(att.runtime.queueStore, 'snapshot');

      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(read).not.toHaveBeenCalled();
      expect(made.beads['UI-1'].status).toBe('closed');
    });
  });

  describe('that had waited behind a deployment', () => {
    /** A settle that waited, ran, and was cut off on its close. */
    async function waitedThenCut() {
      let ended = () => {};
      const startup = new Promise((resolve) => {
        ended = () => resolve(undefined);
      });
      const made = waitingRow({
        prs: MERGED_PR,
        processes: [{ pid: 500, started_at: 100 }],
        startup: () => startup
      });
      startDeployment(made);
      await made.force(ROW, 'settle', REQUEST);
      made.store.settleRepoOperation(made.workspace, {
        operation_id: 'deploy-1',
        attempt_id: made.queue().repo_operations['deploy-1'].attempt_id,
        exit_code: 1,
        signal: null
      });
      await closedThenCut(made, () => made.handler.drain());
      const after = made.restart();
      return { made, after, ended };
    }

    test('goes on by itself once the Bead is back', async () => {
      const { made, after, ended } = await waitedThenCut();
      ended();

      await after.handler.drain();

      expect(after.queue().force_requests['cut-off-close']).toMatchObject({
        outcome: 'applied',
        steps: expect.arrayContaining([
          { step: 'restore:bead UI-1', result: 'ok', reason: 'resolved' }
        ])
      });
      expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('closed');
    });

    test('keeps the Bead as it was when that run cannot save the row', async () => {
      const { made, after, ended } = await waitedThenCut();
      ended();
      refuseSave(after);

      await after.handler.drain();

      expect(after.queue().force_requests['cut-off-close'].outcome).toBe(
        'failed'
      );
      expect(made.beads['UI-1'].status).toBe('resolved');
    });

    test('writes a Bead it cannot put back to the history when a new request takes its place', async () => {
      const { made, after } = await waitedThenCut();
      refuseReopen(made);

      const answer = await after.force(ROW, 'settle');

      expect(answer).toMatchObject({ ...NOT_REOPENED, history: 'ok' });
      expect(lastLine(after).force).toMatchObject({
        request_id: answer.request_id,
        outcome: 'failed'
      });
    });

    test('answers a resend with what became of the Bead', async () => {
      const { made, after, ended } = await waitedThenCut();
      refuseReopen(made);

      const sent = after.force(ROW, 'settle', REQUEST);
      const drained = after.handler.drain();
      ended();
      const [answer] = await Promise.all([sent, drained]);

      expect(answer).toMatchObject(NOT_REOPENED);
    });

    test('runs once when it is sent again while the server starts', async () => {
      const { made, after, ended } = await waitedThenCut();
      const save = vi.spyOn(after.store, 'forceSettlePrWait');

      const sent = after.force(ROW, 'settle', REQUEST);
      const drained = after.handler.drain();
      ended();
      const [answer] = await Promise.all([sent, drained]);
      await vi.waitFor(() =>
        expect(after.queue().force_requests['cut-off-close'].outcome).toBe(
          'applied'
        )
      );

      expect(stepsOf(answer)).toContain('restore:bead UI-1 → ok');
      expect(save).toHaveBeenCalledTimes(1);
      expect(made.beads['UI-1'].status).toBe('closed');
    });

    test('keeps the Bead as it was when a new request takes its place and cannot save the row', async () => {
      const { made, after } = await waitedThenCut();
      refuseSave(after);

      const answer = await after.force(ROW, 'settle');

      expect(made.beads['UI-1'].status).toBe('resolved');
      expect(stepsOf(answer)[0]).toBe('restore:bead UI-1 → ok');
      expect(answer.outcome).toBe('failed');
      expect(after.queue().force_requests['cut-off-close'].failure).toEqual({
        step: 'queue:wait',
        reason: 'superseded'
      });
    });
  });
});

describe('forced row removal', () => {
  test('keeps the row down when the PR list is read again and after a restart', async () => {
    const made = waitingRow();
    await made.force(ROW, 'remove');
    await made.att.refreshExternalPrs();
    const reread = made.runtime.externalPrs.list(made.workspace);

    const after = made.restart();
    await after.att.refreshExternalPrs();

    expect(made.queue().pr_wait).toEqual([]);
    expect(reread).toEqual([]);
    expect(after.runtime.externalPrs.list(made.workspace)).toEqual([]);
  });

  test('draws the row again once the Bead is placed again', async () => {
    const made = waitingRow();
    await made.force(ROW, 'remove');
    made.store.place(made.workspace, {
      bead_id: 'UI-1',
      expected_revision: made.queue().revision
    });

    await made.att.refreshExternalPrs();

    expect(
      made.runtime.externalPrs.list(made.workspace).map((row) => row.bead_id)
    ).toEqual(['UI-1']);
  });

  test('draws the row of a new PR', async () => {
    const made = waitingRow();
    await made.force(ROW, 'remove');
    made.beads['UI-1'].metadata.pr_url =
      'https://github.com/example/repo/pull/8';

    await made.att.refreshExternalPrs();

    expect(
      made.runtime.externalPrs.list(made.workspace).map((row) => row.pr_number)
    ).toEqual([8]);
    expect(made.queue().dropped_prs).toEqual({});
  });

  test('stays down when a run that was still going delivers the same PR', async () => {
    const made = waitingRow({
      queue: {
        attempts: {
          'UI-1-2': attemptRecord({ attempt_id: 'UI-1-2', bead_id: 'UI-1' })
        }
      }
    });
    await made.force(ROW, 'remove');

    made.store.moveToPrWait(made.workspace, {
      bead_id: 'UI-1',
      attempt_id: 'UI-1-2',
      patch: {
        status: 'done',
        finished_at: Date.now(),
        verify_result: { ok: true, reason: 'ok', pr_url: PR_URL, pr_number: 7 }
      }
    });

    expect(made.queue().pr_wait).toEqual([]);
  });
});
