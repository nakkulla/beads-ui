/**
 * Test fixture for forced discards: one Bead with a worktree, a branch and an
 * open PR, each of which really goes away when the coordinator removes it.
 */
import { vi } from 'vitest';
import { createAttachedForceFixture } from './force-attached-fixture.js';

export const DISCARD_HEAD = 'a'.repeat(40);
const HEAD = DISCARD_HEAD;
export const DISCARD_PR_URL = 'https://github.com/o/r/pull/7';

/**
 * @param {Pick<NonNullable<Parameters<typeof createAttachedForceFixture>[0]>, 'queue'|'processes'|'beads'|'gh'|'git'> & { present?: boolean, pr?: string|null, archive?: () => Promise<any> }} input
 */
export function createDiscardFixture(input) {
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
    beads: input.beads ?? { 'UI-1': { status: 'in_progress' } },
    gh: {
      prDetail: async () => ({
        state: 'ok',
        data: {
          number: 7,
          url: DISCARD_PR_URL,
          state: state.pr,
          head_ref: 'UI-1',
          base_ref: 'main',
          head_sha: HEAD
        }
      }),
      closePr: calls.closePr,
      ...input.gh
    },
    async git(args, options) {
      const answered = await input.git?.(args, options);
      if (answered) {
        return answered;
      }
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

/**
 * One discard of UI-1 as `queue.json` holds it.
 *
 * @param {Record<string, unknown>} fields
 */
export function discardRecord(fields) {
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
