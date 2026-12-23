/**
 * Forced exits that belong to the discard coordinator (worker-force-api §2
 * 폐기, §3).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createAttachedForceFixture,
  stepsOf
} from './force-attached-fixture.js';
import { attemptRecord } from './force-fixture.js';

const HEAD = 'a'.repeat(40);
const PR_URL = 'https://github.com/o/r/pull/7';

/** @type {ReturnType<typeof createAttachedForceFixture>[]} */
const fixtures = [];

afterEach(() => {
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

/**
 * One Bead with a worktree, a branch and an open PR, each of which really goes
 * away when the coordinator removes it.
 *
 * @param {{ queue: Record<string, any>, processes?: any[], present?: boolean, pr?: string|null, archive?: () => Promise<any> }} input
 */
function discardFixture(input) {
  const state = {
    worktree: input.present !== false,
    branch: input.present !== false,
    remote: input.present !== false,
    pr: input.pr === undefined ? 'OPEN' : input.pr
  };
  const calls = {
    closePr: vi.fn(async () => {
      state.pr = 'CLOSED';
      return { state: 'ok', data: true };
    }),
    removeWorktree: vi.fn(async () => {
      state.worktree = false;
      return { ok: true, removed: true, reason: null };
    })
  };
  const made = createAttachedForceFixture({
    queue: input.queue,
    processes: input.processes,
    beads: { 'UI-1': { status: 'in_progress' } },
    gh: {
      prDetail: async () => ({
        state: 'ok',
        data: {
          number: 7,
          url: PR_URL,
          state: state.pr,
          head_ref: 'UI-1',
          base_ref: 'main',
          head_sha: HEAD
        }
      }),
      closePr: calls.closePr
    },
    git(args) {
      const command = args.join(' ');
      if (command.startsWith('rev-parse --verify --quiet refs/heads/')) {
        return state.branch
          ? { code: 0, stdout: `${HEAD}\n`, stderr: '' }
          : { code: 1, stdout: '', stderr: '' };
      }
      if (command.startsWith('ls-remote')) {
        return {
          code: 0,
          stdout: state.remote ? `${HEAD}\trefs/heads/UI-1\n` : '',
          stderr: ''
        };
      }
      if (command.startsWith('update-ref -d')) {
        state.branch = false;
      }
      if (args[0] === 'push') {
        state.remote = false;
      }
      return null;
    },
    options: () => ({
      recoveryArchive: {
        create:
          input.archive ??
          (async () => ({
            ok: true,
            receipt: {
              path: '/archive/UI-1',
              manifest_sha256: 'e'.repeat(64),
              verified_at: 1
            }
          })),
        createBranch: async () => ({ ok: false, reason: 'unused' }),
        createCommittedSource: async () => ({ ok: false, reason: 'unused' })
      }
    })
  });
  fixtures.push(made);
  Object.assign(made.att.worktree, {
    observeOwnedByBead: async () => ({
      ok: true,
      present: state.worktree,
      path: state.worktree ? '/wt/UI-1' : null,
      branch: state.worktree ? 'UI-1' : null,
      head_sha: state.worktree ? HEAD : null
    }),
    removeByBranch: calls.removeWorktree
  });
  return { ...made, state, calls };
}

const RUNNING_WITHOUT_IDENTITY = {
  queue: [{ bead_id: 'UI-1', added_at: 1 }],
  attempts: {
    'UI-1-1': attemptRecord({
      attempt_id: 'UI-1-1',
      bead_id: 'UI-1',
      process_identity: null,
      started_at: null,
      verify_result: { pr_number: 7, pr_url: PR_URL }
    })
  }
};

/** @param {Record<string, unknown>} fields */
function discardRecord(fields) {
  return {
    operation_id: 'discard-1',
    bead_id: 'UI-1',
    attempt_id: null,
    kind: 'discard',
    requested_at: 1,
    mode: 'unmerged',
    source_snapshot: {
      repo: '/repo',
      worktree: '/wt/UI-1',
      branch: 'UI-1',
      source_head: HEAD,
      local_branch_sha: HEAD,
      remote_branch_sha: HEAD,
      pr: { number: 7 },
      phase_children: [],
      parent_authority: Object.fromEntries(
        [
          'spec_id',
          'plan_path',
          'spec_review',
          'plan_review',
          'plan_approval',
          'shared_spec',
          'shared_source',
          'shared_registration',
          'shared_result',
          'planned_execution'
        ].map((key) => [key, { present: false }])
      )
    },
    receipts: {},
    ...fields
  };
}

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
