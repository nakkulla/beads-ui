/**
 * Forced exits of the PR 대기 lane (worker-force-api §2, §3): merge, finish,
 * take down, and the review hold.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { evaluateMergeGate } from '../merge-gate.js';
import {
  HEAD_SHA,
  MERGE_SHA,
  NEXT_HEAD_SHA,
  createAttachedForceFixture,
  stepsOf
} from './force-attached-fixture.js';
import { discardRecord } from './force-discard-fixture.js';
import {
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

/** The same row after GitHub merged its PR. */
const MERGED_PR = {
  7: { state: 'MERGED', merge_sha: MERGE_SHA, merged_sha: MERGE_SHA }
};

afterEach(() => {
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
  function queueDeployment({ store, workspace }) {
    store.ensureRepoOperation(
      workspace,
      /** @type {any} */ ({ ...operationRecord(), operation_id: 'deploy-1' })
    );
    return store.snapshot(workspace).repo_operations['deploy-1'].attempt_id;
  }

  /** @param {ReturnType<typeof waitingRow>} made */
  function startDeployment(made) {
    made.store.startRepoOperation(made.workspace, {
      operation_id: 'deploy-1',
      attempt_id: queueDeployment(made),
      process_identity: { pid: 500, pgid: 500, started_at: 100 },
      log_path: '/tmp/example/deploy.log',
      target_sha: MERGE_SHA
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
