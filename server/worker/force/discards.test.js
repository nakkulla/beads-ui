/**
 * Forced exits that belong to the discard coordinator (worker-force-api §2
 * 폐기, §3).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { stepsOf } from './force-attached-fixture.js';
import {
  DISCARD_PR_URL,
  createDiscardFixture,
  discardRecord
} from './force-discard-fixture.js';
import { attemptRecord } from './force-fixture.js';

/** @type {ReturnType<typeof createDiscardFixture>[]} */
const fixtures = [];

afterEach(() => {
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

/** @param {Parameters<typeof createDiscardFixture>[0]} input */
function discardFixture(input) {
  const made = createDiscardFixture(input);
  fixtures.push(made);
  return made;
}

const RUNNING_WITHOUT_IDENTITY = {
  queue: [{ bead_id: 'UI-1', added_at: 1 }],
  attempts: {
    'UI-1-1': attemptRecord({
      attempt_id: 'UI-1-1',
      bead_id: 'UI-1',
      process_identity: null,
      started_at: null,
      verify_result: { pr_number: 7, pr_url: DISCARD_PR_URL }
    })
  }
};

const DISCARD = {
  kind: /** @type {const} */ ('discard'),
  operation_id: 'discard-1'
};

describe('forced discard', () => {
  test('goes to the end for a running attempt with no process identity', async () => {
    const { force, queue, state, beads } = discardFixture({
      queue: RUNNING_WITHOUT_IDENTITY
    });

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'discard'
    );

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('applied');
    expect(state).toEqual({
      worktree: false,
      branch: false,
      remote: false,
      pr: 'CLOSED'
    });
    expect(beads['UI-1'].status).toBe('open');
    expect(queue().queue).toEqual([]);
    expect(queue().process_unconfirmed).toMatchObject({
      'UI-1': { attempt_id: 'UI-1-1', reason: 'identity_unknown' }
    });
  });

  test('ends the recorded process on the way', async () => {
    const identity = { pid: 501, pgid: 501, started_at: 4_000 };
    const { force, processes } = discardFixture({
      queue: {
        attempts: {
          'UI-1-1': {
            ...RUNNING_WITHOUT_IDENTITY.attempts['UI-1-1'],
            process_identity: identity
          }
        }
      },
      processes: [identity]
    });

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'discard'
    );

    expect(answer.outcome).toBe('applied');
    expect(processes.size).toBe(0);
  });

  test('names the backup in the line, because the row is gone by then', async () => {
    const { force } = discardFixture({ queue: RUNNING_WITHOUT_IDENTITY });

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'discard'
    );

    expect(answer.line).toContain('폐기했습니다');
    expect(answer.line).toContain('백업 /archive/UI-1');
    expect(answer.line).toContain(`원본 PR ${DISCARD_PR_URL}`);
  });

  test('discards an attempt that left no worktree or branch behind', async () => {
    const { force, beads } = discardFixture({
      present: false,
      pr: null,
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'failed'
          })
        }
      }
    });

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'discard'
    );

    expect(answer.failure).toBeNull();
    expect(beads['UI-1'].status).toBe('open');
  });

  test('removes nothing when another attempt took over while the source was read', async () => {
    /** @type {any} */
    const made = discardFixture({
      queue: RUNNING_WITHOUT_IDENTITY,
      git: (args) => {
        const next = made?.store.snapshot(made.workspace).attempts['UI-1-2'];
        if (made && !next && args[0] === 'ls-remote') {
          made.store.appendAttempt(made.workspace, {
            expected_revision: made.queue().revision,
            attempt: attemptRecord({
              attempt_id: 'UI-1-2',
              bead_id: 'UI-1',
              resumed_from: 'UI-1-1'
            })
          });
        }
        return null;
      }
    });

    const answer = await made.force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'discard'
    );

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'target_changed' }
    });
    expect(made.queue().discard_operations).toEqual({});
    expect(made.calls.closePr).not.toHaveBeenCalled();
    expect(made.state.worktree).toBe(true);
  });

  test('removes nothing while the attempt still writes its own ending', async () => {
    const made = discardFixture({ queue: RUNNING_WITHOUT_IDENTITY });
    vi.spyOn(made.att.scheduler, 'fenceDiscardAttempt').mockReturnValue(false);

    const answer = await made.force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'discard'
    );

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'attempt_settling' }
    });
    expect(made.calls.closePr).not.toHaveBeenCalled();
    expect(made.state).toMatchObject({ worktree: true, branch: true });
  });

  test('names the step the coordinator stopped at', async () => {
    const { force, queue } = discardFixture({
      queue: RUNNING_WITHOUT_IDENTITY,
      archive: async () => ({ ok: false, reason: 'archive_disk_full' })
    });

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'discard'
    );

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'archive_disk_full' }
    });
    expect(Object.values(queue().discard_operations)).toMatchObject([
      { phase: 'requested', last_error: 'archive_disk_full' }
    ]);
  });
});

describe('forced abandon and finish of a discard', () => {
  test('abandons one that already closed the PR and says how far it went', async () => {
    const { force, queue, calls } = discardFixture({
      pr: 'CLOSED',
      queue: {
        discard_operations: {
          'discard-1': discardRecord({
            phase: 'pr_closed',
            receipts: { pr_closed: { number: 7, at: 5 } },
            last_error: 'worktree_identity_changed'
          })
        }
      }
    });

    const answer = await force(DISCARD, 'abandon');

    expect(answer.outcome).toBe('applied');
    expect(answer.line).toBe(
      '폐기를 포기했습니다 · 끝난 단계는 되돌리지 않았습니다: pr_closed'
    );
    expect(stepsOf(answer)).toEqual(['abandon:discard discard-1 → ok']);
    expect(queue().discard_operations['discard-1']).toMatchObject({
      phase: 'abandoned',
      receipts: {
        pr_closed: { number: 7 },
        forced_abandon: { phase: 'pr_closed', done: ['pr_closed'] }
      }
    });
    expect(calls.closePr).not.toHaveBeenCalled();
    expect(calls.removeWorktree).not.toHaveBeenCalled();
  });

  test('finishes from the recorded phase without repeating the ones done', async () => {
    const { force, queue, calls, state } = discardFixture({
      pr: 'CLOSED',
      queue: {
        discard_operations: {
          'discard-1': discardRecord({
            phase: 'worktree_removed',
            receipts: { pr_closed: { number: 7, at: 5 } },
            last_error: 'local_ref_delete_failed'
          })
        }
      }
    });

    const answer = await force(DISCARD, 'finish');

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('applied');
    expect(calls.closePr).not.toHaveBeenCalled();
    expect(calls.removeWorktree).not.toHaveBeenCalled();
    expect(state).toMatchObject({ branch: false, remote: false });
    expect(queue().discard_operations['discard-1']).toMatchObject({
      phase: 'done'
    });
  });

  test('gives up a discard under way before it clears the Bead', async () => {
    const { force, queue } = discardFixture({
      queue: {
        discard_operations: {
          'discard-1': discardRecord({
            phase: 'pr_closed',
            last_error: 'worktree_identity_changed'
          })
        }
      }
    });

    const answer = await force({ kind: 'bead', bead_id: 'UI-1' }, 'clear');

    expect(answer.outcome).toBe('applied');
    expect(stepsOf(answer)).toContain('abandon:discard discard-1 → ok');
    expect(queue().discard_operations['discard-1'].phase).toBe('abandoned');
  });
});
