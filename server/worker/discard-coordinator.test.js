import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createDiscardCoordinator } from './discard-coordinator.js';
import { createNotifier } from './notify.js';
import { createQueueStore } from './queue-store.js';
import { createFailureConversationLauncher } from './resolve-session.js';

/** @type {string} */
let tmp;
/** @type {string} */
let workspace;

const HEAD_SHA = 'b'.repeat(40);
const MERGED_SHA = 'd'.repeat(40);
const PARENT_AUTHORITY = {
  spec_id: { present: true, value: 'spec-current' },
  plan_path: { present: true, value: 'docs/plan.md' },
  spec_review: { present: true, value: 'codex@spec' },
  plan_review: { present: true, value: 'codex@plan' },
  plan_approval: { present: true, value: 'user@plan' }
};

/**
 * @param {string} id
 * @param {string} parent
 */
function phaseChild(id, parent = 'UI-1') {
  return {
    id,
    status: 'resolved',
    metadata: { parent, plan_task_anchor: `anchor-${id}` }
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-discard-'));
  process.env.XDG_STATE_HOME = path.join(tmp, 'state');
  workspace = path.join(tmp, 'workspace');
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  removeTempDir(tmp);
});

/**
 * @param {{ foreign?: boolean, foreignRepo?: string, foreignPrUrl?: string, attemptless?: boolean, externalRow?: any, prState?: string, closeRace?: boolean, closeReturnsError?: boolean, remoteAutoDeleteOnClose?: boolean, remoteChangesAfterClose?: boolean, worktreeChangesAfterArchive?: boolean, sourceAbsent?: boolean, localRefSha?: string, remoteRefSha?: string, attemptHeadSha?: string, fetchedPrHeadSha?: string, lsRemoteErrorAt?: number, actionInFlight?: () => boolean, schedulerCanDiscard?: boolean, processController?: any, revertBuilder?: any, verifyRevert?: any, rollbackBaseSync?: any, rollbackVerify?: any, gitRun?: any, phaseChildren?: Record<string, any>[], newChildAfterArchive?: Record<string, any>, parentAuthorityChangesAfterArchive?: boolean, partialDeleteOnce?: boolean, readbackFindFailsOnce?: boolean, sessionLog?: any, notify?: any, failureConversation?: any, makeOperationId?: () => string, hubWithoutPr?: boolean }} [options]
 */
function setup(options = {}) {
  const store = createQueueStore({ now: () => 100 });
  if (!options.attemptless) {
    store.appendAttempt(workspace, {
      expected_revision: 0,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'failed',
        repo: '/repo',
        target_base: 'main',
        base_oid: 'base-sha',
        head_oid: options.attemptHeadSha || HEAD_SHA,
        session_id: 'sid-1',
        verify_result: options.hubWithoutPr
          ? null
          : { pr_number: 304, pr_url: 'https://github.com/acme/repo/pull/304' }
      }
    });
    if (options.hubWithoutPr) {
      store.updateAttempt(workspace, {
        attempt_id: 'att-1',
        patch: {
          status: 'running',
          exec: 'session',
          transport: 'hub',
          hub_phase: 'live',
          interactive: {
            pane_id: 'w1:p7',
            tmux_session: 's',
            tmux_window: 'UI-1'
          }
        }
      });
    } else {
      store.moveToPrWait(workspace, {
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        patch: { status: 'done', finished_at: 90 }
      });
    }
  }
  /** @type {string[]} */
  const calls = [];
  let pr_state = options.prState || 'OPEN';
  let local_present = !options.sourceAbsent || !!options.localRefSha;
  let local_sha = options.localRefSha || HEAD_SHA;
  let remote_present = !options.sourceAbsent || !!options.remoteRefSha;
  let remote_sha = options.remoteRefSha || HEAD_SHA;
  let worktree_present = !options.sourceAbsent;
  let worktree_observations = 0;
  let ls_remote_calls = 0;
  let bead_status = options.hubWithoutPr ? 'in_progress' : 'resolved';
  /** @type {Record<string, any>[]} */
  let phase_children = [...(options.phaseChildren || [])];
  let partial_delete_pending = options.partialDeleteOnce === true;
  let deleted_children = false;
  let readback_find_failure_pending = options.readbackFindFailsOnce === true;
  const parent_issue = /** @type {Record<string, any>} */ ({
    id: 'UI-1',
    status: bead_status,
    spec_id: 'spec-current',
    metadata: {
      pr_url: 'https://github.com/acme/repo/pull/304',
      impl_review: 'codex@abc',
      last_checked_sha: HEAD_SHA,
      plan_path: 'docs/plan.md',
      spec_review: 'codex@spec',
      plan_review: 'codex@plan',
      plan_approval: 'user@plan'
    }
  });
  /** @type {string|null} */
  let pr_url = options.hubWithoutPr
    ? null
    : 'https://github.com/acme/repo/pull/304';
  if (options.hubWithoutPr) {
    delete parent_issue.metadata.pr_url;
  }
  const gh = {
    prDetail: vi.fn(async () => {
      calls.push(`gh:detail:${pr_state}`);
      return {
        state: 'ok',
        data: {
          number: 304,
          url: 'https://github.com/acme/repo/pull/304',
          state: pr_state,
          head_ref: 'UI-1',
          base_ref: 'main',
          head_sha: HEAD_SHA,
          merged_sha: pr_state === 'MERGED' ? 'merge-sha' : null
        }
      };
    }),
    closePr: vi.fn(async () => {
      calls.push('gh:close');
      pr_state = options.closeRace ? 'MERGED' : 'CLOSED';
      if (options.remoteAutoDeleteOnClose) {
        remote_present = false;
      }
      if (options.remoteChangesAfterClose) {
        remote_sha = 'c'.repeat(40);
      }
      return options.closeRace
        ? { state: 'error', reason: 'already_merged' }
        : options.closeReturnsError
          ? { state: 'error', reason: 'gh_failed_after_close' }
          : { state: 'ok', data: true };
    })
  };
  if (options.foreign) {
    // A pinned foreign PR (UI-k467 §3.9): the pins name the repository the
    // recorded PR url belongs to.
    Object.assign(parent_issue.metadata, {
      foreign_repo: options.foreignRepo || 'git@github.com:acme/repo.git',
      foreign_path: '/targets/repo',
      foreign_base: 'main',
      ...(options.foreignPrUrl ? { pr_url: options.foreignPrUrl } : {})
    });
    Object.assign(gh, {
      forSlug: vi.fn((/** @type {string} */ slug) => ({
        prDetail: async (
          /** @type {string} */ repo,
          /** @type {number} */ n
        ) => {
          calls.push(`gh:slug:${slug}`);
          return /** @type {any} */ (gh.prDetail)(repo, n);
        },
        closePr: async (
          /** @type {string} */ repo,
          /** @type {number} */ n
        ) => {
          calls.push(`gh:slug:${slug}`);
          return /** @type {any} */ (gh.closePr)(repo, n);
        }
      }))
    });
  }
  const bd = {
    readStatus: vi.fn(async () => {
      calls.push(`bd:status-read:${bead_status}`);
      return bead_status;
    }),
    setStatus: vi.fn(async (_id, status) => {
      calls.push(`bd:status:${status}`);
      bead_status = status;
      parent_issue.status = status;
    }),
    readMetadata: vi.fn(async () => {
      calls.push(`bd:pr-read:${pr_url === null ? 'null' : 'set'}`);
      return pr_url;
    }),
    unsetMetadata: vi.fn(async () => {
      calls.push('bd:pr-unset');
      pr_url = null;
      delete parent_issue.metadata.pr_url;
    }),
    setMetadata: vi.fn(async (_id, _key, value) => {
      calls.push('bd:pr-set');
      pr_url = value;
      parent_issue.metadata.pr_url = value;
    }),
    listChildren: vi.fn(async (bead_id) => {
      calls.push(`bd:children:${bead_id}`);
      return phase_children
        .filter((child) => child.metadata?.parent === bead_id)
        .map((child) => ({ id: child.id, status: child.status }));
    }),
    readIssue: vi.fn(async (bead_id) => {
      calls.push(`bd:issue:${bead_id}`);
      if (bead_id === 'UI-1') {
        return structuredClone(parent_issue);
      }
      const child = phase_children.find(
        (candidate) => candidate.id === bead_id
      );
      if (!child) {
        throw new Error('issue absent');
      }
      return structuredClone(child);
    }),
    findIssue: vi.fn(async (bead_id) => {
      calls.push(`bd:find:${bead_id}`);
      if (deleted_children && readback_find_failure_pending) {
        readback_find_failure_pending = false;
        throw new Error('readback unavailable');
      }
      const child = phase_children.find(
        (candidate) => candidate.id === bead_id
      );
      return child ? structuredClone(child) : null;
    }),
    deleteIssues: vi.fn(async (bead_ids) => {
      calls.push(`bd:delete:${bead_ids.join(',')}`);
      if (partial_delete_pending) {
        partial_delete_pending = false;
        deleted_children = true;
        phase_children = phase_children.filter(
          (child) => child.id !== bead_ids[0]
        );
        throw new Error('delete interrupted');
      }
      deleted_children = true;
      phase_children = phase_children.filter(
        (child) => !bead_ids.includes(child.id)
      );
    }),
    updateFields: vi.fn(async (_bead_id, input) => {
      calls.push('bd:update');
      if (input.status) {
        bead_status = input.status;
        parent_issue.status = input.status;
      }
      for (const key of input.unset || []) {
        delete parent_issue.metadata[key];
      }
    })
  };
  const worktree = {
    observeOwnedByBead: vi.fn(async () => {
      worktree_observations += 1;
      return {
        ok: true,
        present: worktree_present,
        path: worktree_present ? '/repo/.worktrees/UI-1' : null,
        branch: worktree_present ? 'UI-1' : null,
        head_sha:
          worktree_present &&
          options.worktreeChangesAfterArchive &&
          worktree_observations > 1
            ? 'c'.repeat(40)
            : worktree_present
              ? HEAD_SHA
              : null
      };
    }),
    removeByBranch: vi.fn(async (input) => {
      if (
        options.worktreeChangesAfterArchive &&
        input.expected_head === HEAD_SHA
      ) {
        return { ok: false, removed: false, reason: 'identity_changed' };
      }
      if (worktree_present) {
        calls.push('worktree:remove');
        worktree_present = false;
        return { ok: true, removed: true, reason: null };
      }
      return { ok: true, removed: false, reason: null };
    }),
    withTopologyLock: vi.fn(async (_repo, work) => work())
  };
  const defaultGitRun = vi.fn(async (args) => {
    const command = args.join(' ');
    calls.push(`git:${command}`);
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      return local_present
        ? { code: 0, stdout: `${local_sha}\n`, stderr: '' }
        : { code: 1, stdout: '', stderr: '' };
    }
    if (args[0] === 'fetch') {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === 'FETCH_HEAD') {
      return {
        code: 0,
        stdout: `${options.fetchedPrHeadSha || HEAD_SHA}\n`,
        stderr: ''
      };
    }
    if (args[0] === 'cat-file' && args[1] === '-e') {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'update-ref' && args[1] === '-d') {
      local_present = false;
      local_sha = HEAD_SHA;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'ls-remote') {
      ls_remote_calls += 1;
      if (ls_remote_calls === options.lsRemoteErrorAt) {
        return { code: 1, stdout: '', stderr: 'network failed' };
      }
      return remote_present
        ? {
            code: 0,
            stdout: `${remote_sha}\trefs/heads/UI-1\n`,
            stderr: ''
          }
        : { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'push') {
      remote_present = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });
  const gitRun = options.gitRun || defaultGitRun;
  const scheduler = {
    reconcileInteractiveSessions: vi.fn(async () => {}),
    canDiscardAttempt: vi.fn(() => options.schedulerCanDiscard ?? true),
    fenceDiscardAttempt: vi.fn(() => true),
    unfenceDiscardAttempt: vi.fn(() => true),
    finalizeDiscardAttempt: vi.fn(
      /** @returns {Promise<{ok: boolean, reason?: string}>} */
      async () => ({ ok: true })
    ),
    tick: vi.fn(async () => {})
  };
  const archive = {
    create: vi.fn(() => {
      calls.push('archive');
      if (options.newChildAfterArchive) {
        phase_children.push(options.newChildAfterArchive);
      }
      if (options.parentAuthorityChangesAfterArchive) {
        parent_issue.metadata.plan_approval = 'user@new-plan';
      }
      return {
        ok: true,
        receipt: {
          path: '/state/archive',
          manifest_sha256: 'a'.repeat(64),
          verified_at: 200
        }
      };
    }),
    createCommittedSource: vi.fn(() => {
      calls.push('archive:committed-source');
      return {
        ok: true,
        receipt: {
          path: '/state/committed-source-archive',
          manifest_sha256: 'b'.repeat(64),
          verified_at: 200
        }
      };
    })
  };
  const notifyChanged = vi.fn();
  /** @param {Partial<Parameters<typeof createDiscardCoordinator>[0]>} [overrides] */
  const createCoordinator = (overrides = {}) =>
    createDiscardCoordinator({
      workspace,
      repo: '/repo',
      store,
      gh,
      bd,
      worktree,
      gitRun,
      scheduler,
      archive,
      processController: options.processController || {},
      notify: options.notify,
      failureConversation: options.failureConversation,
      sessionLog: options.sessionLog || {
        pathFor: () => '/state/session.jsonl'
      },
      revertBuilder: options.revertBuilder,
      verifyRevert: options.verifyRevert,
      actionInFlight: options.actionInFlight,
      rollbackBaseSync:
        options.rollbackBaseSync ||
        vi.fn(async () => ({ ok: true, sha: 'base-sha' })),
      rollbackVerify:
        options.rollbackVerify || vi.fn(async () => ({ ok: true })),
      makeOperationId: options.makeOperationId || (() => 'discard-1'),
      now: () => 300,
      notifyChanged,
      ...(options.externalRow
        ? {
            external: {
              get: (/** @type {string} */ _ws, /** @type {string} */ id) =>
                id === 'UI-1' ? options.externalRow : null
            }
          }
        : {}),
      ...overrides
    });
  return {
    store,
    calls,
    gh,
    bd,
    worktree,
    gitRun,
    scheduler,
    archive,
    coordinator: createCoordinator(),
    createCoordinator,
    notifyChanged
  };
}

describe('hub discard waiting without a PR', () => {
  const START = 1_000;
  const stages = [
    ['hub_runner_stopping', 'hub_close_timeout_runner'],
    ['hub_window_closing', 'hub_close_timeout_window']
  ];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(START);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** @param {string} reason */
  function setupHub(reason) {
    const needsHuman = vi.fn(async () => {});
    const env = setup({ hubWithoutPr: true, notify: { needsHuman } });
    const finalize = env.scheduler.finalizeDiscardAttempt;
    finalize.mockResolvedValue({ ok: false, reason });
    const clock = {
      now: Date.now,
      setTimer: setTimeout,
      clearTimer: clearTimeout
    };
    let store = env.store;
    const coordinator = env.createCoordinator(clock);
    const operation = () =>
      store.snapshot(workspace).discard_operations['discard-1'];
    const discard = () =>
      coordinator.discard({
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        expected_revision: store.snapshot(workspace).revision
      });
    const restart = () => {
      coordinator.stop();
      store = createQueueStore({ now: Date.now });
      return env.createCoordinator({ ...clock, store });
    };
    return {
      ...env,
      coordinator,
      finalize,
      needsHuman,
      operation,
      discard,
      restart
    };
  }

  test('continues the same discard through both hub stages on its own timer', async () => {
    const env = setupHub('hub_runner_stopping');

    const result = await env.discard();

    expect(result).toEqual({
      ok: true,
      operation_id: 'discard-1',
      pending: 'hub_close_wait',
      phase: 'backup_verified'
    });
    expect(env.operation()).toMatchObject({
      source_snapshot: { pr: null },
      last_error: null,
      receipts: {
        hub_close_wait: {
          stage: 'runner_stopping',
          started_at: START,
          deadline_at: START + 60_000
        }
      }
    });

    env.finalize.mockResolvedValue({ ok: false, reason: 'hub_window_closing' });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(env.operation()).toMatchObject({
      phase: 'backup_verified',
      receipts: {
        hub_close_wait: {
          stage: 'window_closing',
          started_at: START,
          deadline_at: START + 60_000
        }
      }
    });
    expect(env.store.snapshot(workspace).attempts['att-1']?.status).toBe(
      'running'
    );
    expect(env.archive.create).toHaveBeenCalledTimes(1);
    expect(env.needsHuman).not.toHaveBeenCalled();
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
    expect(env.calls.some((call) => call.startsWith('git:push'))).toBe(false);

    env.finalize.mockResolvedValue({ ok: true });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(env.operation()).toMatchObject({
      operation_id: 'discard-1',
      phase: 'done'
    });
    expect(env.archive.create).toHaveBeenCalledTimes(1);
    expect(env.needsHuman).not.toHaveBeenCalled();
    expect(env.gh.prDetail).not.toHaveBeenCalled();
    expect(env.gh.closePr).not.toHaveBeenCalled();
    expect(env.worktree.removeByBranch).toHaveBeenCalledTimes(1);
    expect(
      env.calls.filter((call) => call.startsWith('git:push'))
    ).toHaveLength(1);
    expect(env.finalize).toHaveBeenCalledTimes(3);
  });

  test('persists the deadline before requesting hub shutdown', async () => {
    const env = setupHub('hub_runner_stopping');
    const readWait = vi.fn(() => env.operation()?.receipts.hub_close_wait);
    env.finalize.mockImplementation(async () => {
      readWait();
      return { ok: false, reason: 'hub_runner_stopping' };
    });

    await env.discard();

    expect(readWait).toHaveReturnedWith(
      expect.objectContaining({
        started_at: START,
        deadline_at: START + 60_000
      })
    );
  });

  test.each(stages)(
    'fails %s at the original deadline after a mid-wait restart',
    async (pending, timeout) => {
      const env = setupHub(pending);

      await env.discard();
      await vi.advanceTimersByTimeAsync(22_000);
      const restarted = env.restart();
      expect(vi.getTimerCount()).toBe(0);
      await restarted.recover();
      await vi.advanceTimersByTimeAsync(37_999);

      expect(env.operation()).toMatchObject({
        phase: 'backup_verified',
        last_error: null
      });
      expect(env.needsHuman).not.toHaveBeenCalled();
      expect(env.worktree.removeByBranch).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      const expired = env.operation();
      await restarted.observeBead('UI-1');
      await restarted.recover();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(expired).toMatchObject({
        phase: 'backup_verified',
        last_error: timeout
      });
      expect(env.needsHuman).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: timeout })
      );
      expect(env.archive.create).toHaveBeenCalledTimes(1);
      expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  test.each(stages)(
    'completes %s when the window disappears at 60 seconds',
    async (pending) => {
      const env = setupHub(pending);

      await env.discard();
      await vi.advanceTimersByTimeAsync(59_999);
      const before_deadline = env.operation();
      env.finalize.mockResolvedValue({ ok: true });
      await vi.advanceTimersByTimeAsync(1);

      expect(before_deadline).toMatchObject({
        phase: 'backup_verified',
        last_error: null
      });
      expect(env.operation()).toMatchObject({
        phase: 'done',
        last_error: null
      });
      expect(env.needsHuman).not.toHaveBeenCalled();
      expect(env.worktree.removeByBranch).toHaveBeenCalledTimes(1);
    }
  );

  test.each(stages)(
    'checks expired %s immediately on restart before failing',
    async (pending, timeout) => {
      const env = setupHub(pending);

      await env.discard();
      vi.setSystemTime(START + 61_000);
      await env.restart().recover();

      expect(env.finalize).toHaveBeenCalledTimes(2);
      expect(env.operation()).toMatchObject({
        phase: 'backup_verified',
        last_error: timeout
      });
      expect(env.needsHuman).toHaveBeenCalledTimes(1);
      expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  test.each(stages)(
    'completes expired %s when recovery finds the window gone',
    async (pending) => {
      const env = setupHub(pending);

      await env.discard();
      vi.setSystemTime(START + 61_000);
      env.finalize.mockResolvedValue({ ok: true });
      await env.restart().recover();

      expect(env.operation()).toMatchObject({
        phase: 'done',
        last_error: null
      });
      expect(env.archive.create).toHaveBeenCalledTimes(1);
      expect(env.worktree.removeByBranch).toHaveBeenCalledTimes(1);
      expect(env.needsHuman).not.toHaveBeenCalled();
    }
  );

  test('reports the stage seen at the deadline when the runner has just exited', async () => {
    const env = setupHub('hub_runner_stopping');

    await env.discard();
    await vi.advanceTimersByTimeAsync(59_999);
    env.finalize.mockResolvedValue({ ok: false, reason: 'hub_window_closing' });
    await vi.advanceTimersByTimeAsync(1);

    expect(env.operation()).toMatchObject({
      last_error: 'hub_close_timeout_window',
      receipts: { hub_close_wait: { stage: 'window_closing' } }
    });
  });

  test('shares one fresh wait and the verified backup across duplicate retry clicks', async () => {
    const env = setupHub('hub_window_closing');

    await env.discard();
    await vi.advanceTimersByTimeAsync(60_000);
    const backup = env.operation()?.backup;
    const retried_at = Date.now();
    const retried = await Promise.all([
      env.coordinator.retry('discard-1'),
      env.coordinator.retry('discard-1')
    ]);

    for (const result of retried) {
      expect(result).toMatchObject({
        operation_id: 'discard-1',
        pending: 'hub_close_wait'
      });
    }
    expect(env.operation()).toMatchObject({
      backup,
      last_error: null,
      receipts: {
        hub_close_wait: {
          started_at: retried_at,
          deadline_at: retried_at + 60_000
        }
      }
    });
    expect(vi.getTimerCount()).toBe(1);

    env.finalize.mockResolvedValue({ ok: true });
    env.finalize.mockClear();
    await Promise.all([
      env.coordinator.observeBead('UI-1'),
      env.coordinator.observeBead('UI-1')
    ]);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(env.operation()).toMatchObject({
      operation_id: 'discard-1',
      phase: 'done',
      backup
    });
    expect(env.archive.create).toHaveBeenCalledTimes(1);
    expect(env.finalize).toHaveBeenCalledTimes(1);
    expect(env.worktree.removeByBranch).toHaveBeenCalledTimes(1);
    expect(env.needsHuman).toHaveBeenCalledTimes(1);
  });

  test('fails immediately when hub ownership cannot be confirmed', async () => {
    const env = setupHub('hub_owner_unconfirmed');

    const result = await env.discard();

    expect(result).toMatchObject({
      ok: false,
      reason: 'hub_owner_unconfirmed'
    });
    expect(env.needsHuman).toHaveBeenCalledTimes(1);
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('leaves a legacy persisted failure idle on restart', async () => {
    const env = setupHub('hub_owner_unconfirmed');
    await env.discard();
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-1',
      expected_phase: 'backup_verified',
      next_phase: 'backup_verified',
      patch: { receipts: { hub_close_wait: null } }
    });
    env.store.failDiscardOperation(workspace, {
      operation_id: 'discard-1',
      expected_phase: 'backup_verified',
      reason: 'hub_runner_stopping'
    });
    env.finalize.mockClear();
    env.needsHuman.mockClear();

    await env.restart().recover();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(env.finalize).not.toHaveBeenCalled();
    expect(env.needsHuman).not.toHaveBeenCalled();
    expect(env.operation()?.last_error).toBe('hub_runner_stopping');
  });
});

describe('interactive discard settlement', () => {
  test.each([
    ['parent_reset', 'discard', 'discard'],
    ['rollback_finalized', 'discard', null],
    ['stale_local_ref_removed', 'stale_work_backup_fresh', null]
  ])(
    'settles %s completion only when it ends the bead work',
    async (phase, kind, expected) => {
      const env = setup();
      env.store.recordInteractiveSession(workspace, {
        bead_id: 'UI-1',
        kind: 'inquiry',
        provider: 'claude',
        pane_id: '%1',
        tmux_session: 'interactive',
        tmux_window: 'inquiry',
        launched_at: 10,
        state: 'live'
      });
      env.store.createDiscardOperation(workspace, {
        expected_revision: env.store.snapshot(workspace).revision,
        operation: {
          operation_id: 'interactive-discard',
          bead_id: 'UI-1',
          attempt_id: 'att-1',
          kind: /** @type {'discard'|'stale_work_backup_fresh'} */ (kind),
          source_snapshot: { repo: '/repo', branch: 'UI-1' }
        }
      });
      env.store.advanceDiscardOperation(workspace, {
        operation_id: 'interactive-discard',
        expected_phase: 'requested',
        next_phase: phase
      });
      const completed = vi.spyOn(env.store, 'completeDiscardOperation');
      const settled = vi.spyOn(env.store, 'markInteractiveSessionsSettled');

      const result = await env.coordinator.drive('interactive-discard');

      expect(result.ok).toBe(true);
      expect(
        env.store.snapshot(workspace).interactive_sessions['UI-1:inquiry']
          .settled_by
      ).toBe(expected);
      if (expected) {
        expect(settled).toHaveBeenCalledWith(workspace, 'UI-1', 'discard');
        expect(env.scheduler.reconcileInteractiveSessions).toHaveBeenCalledWith(
          workspace
        );
        expect(completed.mock.invocationCallOrder[0]).toBeLessThan(
          settled.mock.invocationCallOrder[0]
        );
        expect(settled.mock.invocationCallOrder[0]).toBeLessThan(
          env.scheduler.reconcileInteractiveSessions.mock.invocationCallOrder[0]
        );
      } else {
        expect(settled).not.toHaveBeenCalled();
        expect(
          env.scheduler.reconcileInteractiveSessions
        ).not.toHaveBeenCalled();
      }
    }
  );
});

describe('worker discard source eligibility (선행 대기 계층 §5.2)', () => {
  test('discards an attempt that ended on an unmet prerequisite', async () => {
    const env = setup();
    // `폐기` is the only action the 선행 대기 타일 carries, so this status has
    // to be a discardable source or that one button always refuses.
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'waiting',
        cause: 'prerequisite_unmet',
        cause_detail: {
          summary: '선행 미충족으로 착수하지 않았습니다',
          blockers: [{ id: 'UI-9', rig: null, status: 'open' }],
          bead_status: 'open'
        },
        finished_at: 200
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true, operation_id: 'discard-1' });
  });

  test('discards a parked attempt waiting on a user decision', async () => {
    const env = setup();
    // 2026-08-29 held-tile-discard §3 D3: the parked tile draws `폐기`, so the
    // status has to be a discardable source or that button always refuses.
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'parked',
        cause: 'session_parked',
        cause_detail: {
          summary: '사용자 결정을 기다립니다',
          awaiting_user_present: true
        },
        finished_at: 200
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true, operation_id: 'discard-1' });
  });

  test('discards a retry_wait attempt holding an env rung', async () => {
    const env = setup();
    // 같은 정합 원칙: `retry_wait` 타일도 §5.1부터 foot `폐기`를 그린다.
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'retry_wait',
        cause: 'verify_failed:gh_observation_failed',
        retry: {
          cause: 'verify_failed:gh_observation_failed',
          attempts: 1,
          max: 3,
          next_at: 400,
          origin_attempt_id: 'att-1'
        },
        finished_at: 200
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true, operation_id: 'discard-1' });
  });
});

describe('worker discard coordinator unmerged lifecycle', () => {
  test('persists a closed revert PR state before recording the failure', async () => {
    const env = setup({ prState: 'CLOSED' });
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-closed-revert',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-closed-revert',
      expected_phase: 'requested',
      next_phase: 'revert_pr_wait',
      patch: {
        mode: 'merged_revert',
        revert_pr: {
          number: 404,
          url: 'https://github.com/acme/repo/pull/404',
          branch: 'revert-UI-1-op',
          head_sha: HEAD_SHA,
          target_base: 'main',
          state: 'OPEN'
        }
      }
    });
    env.gh.prDetail.mockResolvedValue({
      state: 'ok',
      data: {
        number: 404,
        url: 'https://github.com/acme/repo/pull/404',
        state: 'CLOSED',
        head_ref: 'revert-UI-1-op',
        base_ref: 'main',
        head_sha: HEAD_SHA,
        merged_sha: null
      }
    });

    await env.coordinator.recover();

    expect(
      env.store.snapshot(workspace).discard_operations['discard-closed-revert']
    ).toMatchObject({
      phase: 'revert_pr_wait',
      last_error: 'revert_pr_closed_unmerged',
      revert_pr: { state: 'CLOSED', merged_sha: null }
    });
  });

  test('persists a merged revert PR state before rollback failure', async () => {
    const env = setup({
      prState: 'MERGED',
      rollbackBaseSync: vi.fn(async () => ({
        ok: false,
        reason: 'base_sync_failed'
      }))
    });
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-merged-revert',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-merged-revert',
      expected_phase: 'requested',
      next_phase: 'revert_pr_wait',
      patch: {
        mode: 'merged_revert',
        original_pr: { base_ref: 'main' },
        revert_pr: {
          number: 404,
          url: 'https://github.com/acme/repo/pull/404',
          branch: 'revert-UI-1-op',
          head_sha: HEAD_SHA,
          target_base: 'main',
          state: 'OPEN'
        }
      }
    });
    env.gh.prDetail.mockResolvedValue({
      state: 'ok',
      data: {
        number: 404,
        url: 'https://github.com/acme/repo/pull/404',
        state: 'MERGED',
        head_ref: 'revert-UI-1-op',
        base_ref: 'main',
        head_sha: HEAD_SHA,
        merged_sha: MERGED_SHA
      }
    });

    await env.coordinator.recover();

    expect(
      env.store.snapshot(workspace).discard_operations['discard-merged-revert']
    ).toMatchObject({
      phase: 'rollback_base_sync',
      last_error: 'rollback_base_sync_failed:base_sync_failed',
      revert_pr: { state: 'MERGED', merged_sha: MERGED_SHA }
    });
  });

  test('refuses a merged revert PR whose persisted head identity changed', async () => {
    const env = setup({ prState: 'MERGED' });
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-drift',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-drift',
      expected_phase: 'requested',
      next_phase: 'revert_pr_wait',
      patch: {
        mode: 'merged_revert',
        original_pr: { base_ref: 'main' },
        revert_pr: {
          number: 404,
          url: 'https://github.com/acme/repo/pull/404',
          branch: 'revert-UI-1-op',
          head_sha: HEAD_SHA,
          target_base: 'main'
        }
      }
    });
    env.gh.prDetail.mockResolvedValue({
      state: 'ok',
      data: {
        number: 404,
        url: 'https://github.com/acme/repo/pull/404',
        state: 'MERGED',
        head_ref: 'revert-UI-1-op',
        base_ref: 'main',
        head_sha: 'c'.repeat(40),
        merged_sha: MERGED_SHA
      }
    });

    await env.coordinator.recover();

    expect(
      env.store.snapshot(workspace).discard_operations['discard-drift']
    ).toMatchObject({
      phase: 'revert_pr_wait',
      last_error: 'revert_pr_identity_changed'
    });
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
  });

  test.each([
    ['rollback_source_cleanup', 'worktree:remove'],
    [
      'rollback_source_local_removed',
      `git:update-ref -d refs/heads/UI-1 ${HEAD_SHA}`
    ],
    [
      'rollback_source_remote_removed',
      `git:push --force-with-lease=refs/heads/UI-1:${HEAD_SHA} origin :refs/heads/UI-1`
    ],
    [
      'rollback_revert_local_removed',
      `git:update-ref -d refs/heads/revert-UI-1-op ${HEAD_SHA}`
    ],
    [
      'rollback_revert_remote_removed',
      `git:push --force-with-lease=refs/heads/revert-UI-1-op:${HEAD_SHA} origin :refs/heads/revert-UI-1-op`
    ]
  ])(
    'reconciles a crash after the %s side effect without repeating the mutation',
    async (phase, side_effect) => {
      const env = setup();
      env.store.createDiscardOperation(workspace, {
        expected_revision: env.store.snapshot(workspace).revision,
        operation: {
          operation_id: 'discard-rollback-crash',
          bead_id: 'UI-1',
          attempt_id: 'att-1',
          source_snapshot: {
            repo: '/repo',
            worktree: '/repo/.worktrees/UI-1',
            branch: 'UI-1',
            source_head: HEAD_SHA,
            local_branch_sha: HEAD_SHA,
            remote_branch_sha: HEAD_SHA,
            phase_children: [],
            parent_authority: PARENT_AUTHORITY
          }
        }
      });
      env.store.advanceDiscardOperation(workspace, {
        operation_id: 'discard-rollback-crash',
        expected_phase: 'requested',
        next_phase: phase,
        patch: {
          mode: 'merged_revert',
          original_pr: { base_ref: 'main' },
          revert_pr: {
            number: 404,
            url: 'https://github.com/acme/repo/pull/404',
            branch: 'revert-UI-1-op',
            head_sha: HEAD_SHA,
            target_base: 'main'
          }
        }
      });
      const advance = env.store.advanceDiscardOperation.bind(env.store);
      let injected = false;
      vi.spyOn(env.store, 'advanceDiscardOperation').mockImplementation(
        (ws, input) => {
          if (!injected && input.expected_phase === phase) {
            injected = true;
            return {
              ok: false,
              conflict: false,
              queue: env.store.snapshot(ws)
            };
          }
          return advance(ws, input);
        }
      );

      await env.coordinator.recover();
      const retried = await env.coordinator.retry('discard-rollback-crash');

      expect(retried).toMatchObject({ ok: true });
      expect(env.calls.filter((call) => call === side_effect)).toHaveLength(1);
      expect(
        env.store.snapshot(workspace).discard_operations[
          'discard-rollback-crash'
        ].phase
      ).toBe('done');
    }
  );

  test('resumes after a crash following revert PR readback without recreating the PR', async () => {
    const env = setup();
    const created = env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-revert-worktree',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo', pr: { number: 304 } }
      }
    });
    expect(created.ok).toBe(true);
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-revert-worktree',
      expected_phase: 'requested',
      next_phase: 'revert_pr_created',
      patch: {
        mode: 'merged_revert',
        revert_pr: {
          number: 404,
          url: 'https://github.com/acme/repo/pull/404',
          branch: 'revert-UI-1-op',
          worktree: '/tmp/revert-UI-1-op',
          head_sha: HEAD_SHA
        }
      }
    });

    await env.coordinator.recover();

    expect(
      env.store.snapshot(workspace).discard_operations[
        'discard-revert-worktree'
      ]
    ).toMatchObject({ phase: 'revert_pr_wait' });
    expect(env.bd.setMetadata).toHaveBeenCalledTimes(1);
  });

  test('reuses the exact local revert commit after a crash before phase persistence', async () => {
    const base_sha = 'a'.repeat(40);
    const tree_sha = 'e'.repeat(40);
    const revert_sha = 'f'.repeat(40);
    let head_sha = base_sha;
    /** @type {string|null} */
    let remote_sha = null;
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'symbolic-ref') {
        return { code: 0, stdout: 'revert-UI-1-op\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { code: 0, stdout: `${head_sha}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD^') {
        return { code: 0, stdout: `${base_sha}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') {
        return { code: 0, stdout: `${tree_sha}\n`, stderr: '' };
      }
      if (args[0] === 'status') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'log') {
        return {
          code: 0,
          stdout: 'Revert UI-1\n\nDiscard operation: discard-local\n',
          stderr: ''
        };
      }
      if (args[0] === 'write-tree') {
        return { code: 0, stdout: `${tree_sha}\n`, stderr: '' };
      }
      if (args[0] === 'commit') {
        head_sha = revert_sha;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'ls-remote') {
        return remote_sha === null
          ? { code: 0, stdout: '', stderr: '' }
          : {
              code: 0,
              stdout: `${remote_sha}\trefs/heads/revert-UI-1-op\n`,
              stderr: ''
            };
      }
      if (args[0] === 'push') {
        remote_sha = revert_sha;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const verifyRevert = vi.fn(async () => ({ ok: true }));
    const env = setup({ gitRun, verifyRevert });
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-local',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-local',
      expected_phase: 'requested',
      next_phase: 'revert_local_prepared',
      patch: {
        mode: 'merged_revert',
        original_pr: { url: 'https://github.com/acme/repo/pull/304' },
        revert_pr: {
          branch: 'revert-UI-1-op',
          worktree: '/state/revert-UI-1-op',
          base_sha,
          tree_sha,
          target_base: 'main'
        }
      }
    });
    const advance = env.store.advanceDiscardOperation.bind(env.store);
    let injected = false;
    vi.spyOn(env.store, 'advanceDiscardOperation').mockImplementation(
      (ws, input) => {
        if (!injected && input.expected_phase === 'revert_local_prepared') {
          injected = true;
          return {
            ok: false,
            conflict: false,
            queue: env.store.snapshot(ws)
          };
        }
        return advance(ws, input);
      }
    );

    await env.coordinator.recover();
    await env.coordinator.retry('discard-local');

    expect(
      gitRun.mock.calls.filter(([args]) => args[0] === 'commit')
    ).toHaveLength(1);
    expect(verifyRevert).toHaveBeenCalledTimes(2);
    expect(
      env.store.snapshot(workspace).discard_operations['discard-local']
    ).toMatchObject({
      phase: 'revert_remote_pushed',
      revert_pr: { head_sha: revert_sha }
    });
  });

  test('rebuilds only an exact deterministic prepare residue after a phase crash', async () => {
    const target_sha = 'a'.repeat(40);
    const tree_sha = 'e'.repeat(40);
    let worktree_present = false;
    let local_present = false;
    let worktree_path = '';
    let branch = '';
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'ls-remote') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          code: 0,
          stdout: worktree_present
            ? `worktree ${worktree_path}\nHEAD ${target_sha}\nbranch refs/heads/${branch}\n\n`
            : '',
          stderr: ''
        };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        worktree_present = false;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return local_present
          ? { code: 0, stdout: `${target_sha}\n`, stderr: '' }
          : { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'update-ref') {
        local_present = false;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const revertBuilder = {
      prepare: vi.fn(async (input) => {
        worktree_path = input.worktree;
        branch = input.branch;
        worktree_present = true;
        local_present = true;
        return {
          ok: true,
          worktree: input.worktree,
          branch: input.branch,
          base_sha: target_sha,
          tree_sha
        };
      })
    };
    const env = setup({
      gitRun,
      revertBuilder,
      verifyRevert: vi.fn(async () => ({ ok: true }))
    });
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-prepare',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-prepare',
      expected_phase: 'requested',
      next_phase: 'revert_source_observed',
      patch: {
        mode: 'merged_revert',
        original_pr: { base_ref: 'main' },
        receipts: {
          revert_source_observed: {
            target_base: 'main',
            target_sha
          }
        }
      }
    });
    const advance = env.store.advanceDiscardOperation.bind(env.store);
    let injected = false;
    vi.spyOn(env.store, 'advanceDiscardOperation').mockImplementation(
      (ws, input) => {
        if (!injected && input.expected_phase === 'revert_source_observed') {
          injected = true;
          return {
            ok: false,
            conflict: false,
            queue: env.store.snapshot(ws)
          };
        }
        return advance(ws, input);
      }
    );

    await env.coordinator.recover();
    await env.coordinator.retry('discard-prepare');

    expect(revertBuilder.prepare).toHaveBeenCalledTimes(2);
    expect(
      gitRun.mock.calls.filter(
        ([args]) => args[0] === 'worktree' && args[1] === 'remove'
      )
    ).toHaveLength(1);
    expect(
      gitRun.mock.calls.filter(([args]) => args[0] === 'update-ref')
    ).toHaveLength(1);
    expect(
      env.store.snapshot(workspace).discard_operations['discard-prepare']
    ).toMatchObject({ phase: 'revert_local_prepared' });
  });

  test('keeps the revert PR and operation when exact worktree removal fails', async () => {
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          code: 0,
          stdout: `worktree /tmp/revert-UI-1-op\nHEAD ${HEAD_SHA}\nbranch refs/heads/revert-UI-1-op\n\n`,
          stderr: ''
        };
      }
      if (args[0] === 'rev-parse') {
        return { code: 0, stdout: `${HEAD_SHA}\n`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        return { code: 1, stdout: '', stderr: 'busy' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const env = setup({ gitRun });
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-revert-failure',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo', pr: { number: 304 } }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-revert-failure',
      expected_phase: 'requested',
      next_phase: 'revert_pr_created',
      patch: {
        mode: 'merged_revert',
        revert_pr: {
          number: 404,
          url: 'https://github.com/acme/repo/pull/404',
          branch: 'revert-UI-1-op',
          worktree: '/tmp/revert-UI-1-op',
          head_sha: HEAD_SHA
        }
      }
    });

    await env.coordinator.recover();

    expect(
      env.store.snapshot(workspace).discard_operations['discard-revert-failure']
    ).toMatchObject({
      phase: 'revert_pr_created',
      last_error: 'revert_worktree_remove_failed'
    });
    expect(env.bd.setMetadata).not.toHaveBeenCalled();
  });

  test('archives before cleanup and completes the exact destructive order', async () => {
    const env = setup();
    const revision = env.store.snapshot(workspace).revision;

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: revision
    });

    expect(result).toMatchObject({ ok: true, operation_id: 'discard-1' });
    const archive_at = env.calls.indexOf('archive');
    const close_at = env.calls.indexOf('gh:close');
    const worktree_at = env.calls.indexOf('worktree:remove');
    const bd_at = env.calls.indexOf('bd:update');
    expect(archive_at).toBeGreaterThanOrEqual(0);
    expect(archive_at).toBeLessThan(close_at);
    expect(close_at).toBeLessThan(worktree_at);
    expect(worktree_at).toBeLessThan(bd_at);
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1']
    ).toMatchObject({
      phase: 'done',
      mode: 'unmerged',
      backup: { path: '/state/archive' }
    });
    expect(env.store.snapshot(workspace).pr_wait).toEqual([]);
    expect(env.store.snapshot(workspace).attempts['att-1']).toMatchObject({
      dismissed_at: 100
    });
    // 넷째 인자는 `captureSource`가 포착한 정산 전 status다: replay가 이 단계를
    // 다시 돌릴 때 `discarded`가 된 레코드 대신 이것이 판정 입력이 된다.
    expect(env.scheduler.finalizeDiscardAttempt).toHaveBeenCalledWith(
      workspace,
      'att-1',
      'UI-1',
      'done'
    );
    expect(env.worktree.withTopologyLock).toHaveBeenCalledTimes(3);
  });

  test.each(['done', 'stopped'])(
    'discards the original implementation after a completed verify repair (%s)',
    async (status) => {
      const env = setup();
      env.store.appendAttempt(workspace, {
        expected_revision: env.store.snapshot(workspace).revision,
        attempt: {
          attempt_id: 'repair-1',
          bead_id: 'UI-1',
          resumed_from: 'att-1',
          verify_repair: true,
          status,
          finished_at: 200
        }
      });

      const result = await env.coordinator.discard({
        bead_id: 'UI-1',
        expected_revision: env.store.snapshot(workspace).revision
      });

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(
        env.store.snapshot(workspace).discard_operations['discard-1'].attempt_id
      ).toBe('att-1');
    }
  );

  test.each([
    { status: 'running', verify_repair: true },
    { status: 'done', verify_repair: false }
  ])(
    'protects a $status successor from discard (verify_repair=$verify_repair)',
    async ({ status, verify_repair }) => {
      const env = setup();
      env.store.appendAttempt(workspace, {
        expected_revision: env.store.snapshot(workspace).revision,
        attempt: {
          attempt_id: 'att-2',
          bead_id: 'UI-1',
          resumed_from: 'att-1',
          status,
          ...(verify_repair ? { verify_repair: true } : {})
        }
      });

      const result = await env.coordinator.discard({
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        expected_revision: env.store.snapshot(workspace).revision
      });

      expect(result).toMatchObject({ ok: false, reason: 'attempt_not_leaf' });
    }
  );

  test('discards the implementation attempt, not a later review attempt', async () => {
    const env = setup();
    // A head review attempt for the SAME bead, recorded after the one that
    // opened the PR (UI-hk74 §7). Taking the "last attempt" slot would point
    // the rollback at the reviewer's session.
    env.store.upsertReviewSessionAttempt(workspace, {
      attempt_id: 'review:authority-1:x',
      patch: {
        bead_id: 'UI-1',
        kind: 'review_session',
        status: 'done',
        repo: '/repo',
        finished_at: 9_999
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true });
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1'].attempt_id
    ).toBe('att-1');
  });

  test('archives complete direct phase child JSON before mutation', async () => {
    const child = {
      id: 'UI-1.1',
      status: 'in_progress',
      metadata: { parent: 'UI-1', plan_task_anchor: 'phase-1' },
      description: 'original phase child'
    };
    const env = setup({ phaseChildren: [child] });

    await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(env.archive.create).toHaveBeenCalledWith(
      expect.objectContaining({
        source_snapshot: expect.objectContaining({
          phase_children: [child],
          parent_authority: expect.objectContaining({
            spec_id: { present: true, value: 'spec-current' },
            plan_path: { present: true, value: 'docs/plan.md' }
          })
        })
      })
    );
  });

  test('resolves the archived session log through the read ladder', async () => {
    const readPathFor = vi.fn(() => '/state/beads/UI-1/sessions/att-1.jsonl');
    const env = setup({
      sessionLog: { pathFor: () => '/state/flat.jsonl', readPathFor }
    });

    await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(readPathFor).toHaveBeenCalledWith(workspace, 'att-1', {
      bead_id: 'UI-1'
    });
    expect(env.archive.create).toHaveBeenCalledWith(
      expect.objectContaining({
        session_log_path: '/state/beads/UI-1/sessions/att-1.jsonl'
      })
    );
  });

  test('deletes snapshotted phase children after archive and git cleanup', async () => {
    const env = setup({
      phaseChildren: [
        {
          id: 'UI-1.1',
          status: 'resolved',
          metadata: { parent: 'UI-1', plan_task_anchor: 'phase-1' }
        }
      ]
    });

    await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(env.bd.deleteIssues).toHaveBeenCalledWith(['UI-1.1']);
    expect(env.calls.indexOf('archive')).toBeLessThan(
      env.calls.indexOf('bd:delete:UI-1.1')
    );
    expect(env.calls.indexOf('worktree:remove')).toBeLessThan(
      env.calls.indexOf('bd:delete:UI-1.1')
    );
  });

  test('rejects a nested phase child before creating the archive', async () => {
    const env = setup({
      phaseChildren: [phaseChild('UI-1.1'), phaseChild('UI-1.1.1', 'UI-1.1')]
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: false, reason: 'phase_child_nested' });
    expect(env.archive.create).not.toHaveBeenCalled();
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
  });

  test('rejects a direct child missing its phase anchor before mutation', async () => {
    const env = setup({
      phaseChildren: [
        {
          id: 'UI-1.1',
          status: 'resolved',
          metadata: { parent: 'UI-1' }
        }
      ]
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'phase_child_snapshot_failed'
    });
    expect(env.archive.create).not.toHaveBeenCalled();
  });

  test('stops before delete when a new direct child appears after snapshot', async () => {
    const env = setup({
      phaseChildren: [phaseChild('UI-1.1')],
      newChildAfterArchive: phaseChild('UI-1.2')
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'phase_child_set_changed'
    });
    expect(env.bd.deleteIssues).not.toHaveBeenCalled();
  });

  test('retries only phase children remaining after partial deletion', async () => {
    const env = setup({
      phaseChildren: [phaseChild('UI-1.1'), phaseChild('UI-1.2')],
      partialDeleteOnce: true
    });

    const first = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
    const retry = await env.coordinator.retry('discard-1');

    expect(first).toMatchObject({
      ok: false,
      reason: 'phase_children_delete_failed'
    });
    expect(retry).toMatchObject({ ok: true });
    expect(env.bd.deleteIssues.mock.calls).toEqual([
      [['UI-1.1', 'UI-1.2']],
      [['UI-1.2']]
    ]);
  });

  test('resets parent implementation state without changing approval authority', async () => {
    const env = setup({ phaseChildren: [phaseChild('UI-1.1')] });

    await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    const parent = await env.bd.readIssue('UI-1');

    expect(env.bd.updateFields).toHaveBeenCalledWith('UI-1', {
      status: 'open',
      unset: ['pr_url', 'impl_review', 'last_checked_sha']
    });
    expect(parent.status).toBe('open');
    expect(parent.metadata).not.toHaveProperty('pr_url');
    expect(parent.metadata).not.toHaveProperty('impl_review');
    expect(parent.metadata).not.toHaveProperty('last_checked_sha');
    expect(parent.spec_id).toBe('spec-current');
    expect(parent.metadata.plan_path).toBe('docs/plan.md');
    expect(parent.metadata.spec_review).toBe('codex@spec');
    expect(parent.metadata.plan_review).toBe('codex@plan');
    expect(parent.metadata.plan_approval).toBe('user@plan');
  });

  test('stops parent reset when preserved authority changed after snapshot', async () => {
    const env = setup({
      phaseChildren: [phaseChild('UI-1.1')],
      parentAuthorityChangesAfterArchive: true
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'bd_parent_authority_changed'
    });
    expect(env.bd.updateFields).not.toHaveBeenCalled();
  });

  test('uses child deletion and readback before merged-revert finalization', async () => {
    const env = setup({ phaseChildren: [phaseChild('UI-1.1')] });
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-merged-delete',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: {
          repo: '/repo',
          phase_children: [phaseChild('UI-1.1')],
          parent_authority: PARENT_AUTHORITY
        }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-merged-delete',
      expected_phase: 'requested',
      next_phase: 'rollback_revert_remote_removed',
      patch: {
        mode: 'merged_revert',
        revert_pr: { branch: 'revert-UI-1-op', head_sha: HEAD_SHA }
      }
    });

    await env.coordinator.recover();

    expect(env.bd.deleteIssues).toHaveBeenCalledWith(['UI-1.1']);
    expect(env.bd.findIssue).toHaveBeenCalledWith('UI-1.1');
    expect(
      env.store.snapshot(workspace).discard_operations['discard-merged-delete']
    ).toMatchObject({ phase: 'done' });
  });

  test('preserves the operation and archive when child readback fails', async () => {
    const env = setup({
      phaseChildren: [phaseChild('UI-1.1')],
      readbackFindFailsOnce: true
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
    const repeated = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
    const operation =
      env.store.snapshot(workspace).discard_operations['discard-1'];

    expect(result).toMatchObject({
      ok: false,
      reason: 'phase_children_readback_failed'
    });
    expect(operation).toMatchObject({
      phase: 'remote_ref_removed',
      backup: { path: '/state/archive' },
      last_error: 'phase_children_readback_failed'
    });
    expect(repeated).toMatchObject({ ok: true, reused: true });
  });

  test('fails closed when a legacy merged-revert operation lacks a child snapshot', async () => {
    const env = setup();
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-legacy-merged',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: { repo: '/repo' }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-legacy-merged',
      expected_phase: 'requested',
      next_phase: 'rollback_bead_opened',
      patch: { mode: 'merged_revert' }
    });

    await env.coordinator.recover();

    expect(
      env.store.snapshot(workspace).discard_operations['discard-legacy-merged']
    ).toMatchObject({
      phase: 'rollback_bead_opened',
      last_error: 'phase_child_snapshot_missing'
    });
    expect(env.bd.updateFields).not.toHaveBeenCalled();
  });

  test('switches an OPEN-close race to merged revert without deleting anything', async () => {
    const env = setup({ closeRace: true });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true, pending: 'merged_revert' });
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1']
    ).toMatchObject({
      phase: 'merged_revert',
      mode: 'merged_revert'
    });
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
    expect(env.bd.setStatus).not.toHaveBeenCalled();
  });

  test('returns the active operation for a duplicate click', async () => {
    const env = setup({ prState: 'MERGED' });
    const first = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    const second = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(first).toMatchObject({ pending: 'merged_revert' });
    expect(second).toMatchObject({
      ok: true,
      reused: true,
      operation_id: 'discard-1'
    });
    expect(env.archive.create).toHaveBeenCalledTimes(1);
  });

  test('recovers a persisted post-close phase without closing the PR twice', async () => {
    const env = setup({ prState: 'CLOSED' });
    const started = env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: {
          repo: '/repo',
          workspace,
          worktree: '/repo/.worktrees/UI-1',
          branch: 'UI-1',
          target_base: 'main',
          source_head: HEAD_SHA,
          local_branch_sha: HEAD_SHA,
          remote_branch_sha: HEAD_SHA,
          phase_children: [],
          parent_authority: PARENT_AUTHORITY,
          pr: { number: 304 }
        }
      }
    });
    env.store.advanceDiscardOperation(workspace, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      next_phase: 'pr_closed',
      patch: {
        mode: 'unmerged',
        backup: {
          path: '/state/archive',
          manifest_sha256: 'a'.repeat(64),
          verified_at: 200
        }
      }
    });
    expect(started.ok).toBe(true);

    await env.coordinator.recover();

    expect(env.gh.closePr).not.toHaveBeenCalled();
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1'].phase
    ).toBe('done');
  });

  test('accepts a failed close command when the authoritative readback is CLOSED', async () => {
    const env = setup({ closeReturnsError: true });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true });
    expect(env.gh.closePr).toHaveBeenCalledTimes(1);
  });

  test('skips PR mutation when the worker attempt has no PR', async () => {
    const env = setup();
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: { verify_result: null }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true });
    expect(env.gh.prDetail).not.toHaveBeenCalled();
    expect(env.gh.closePr).not.toHaveBeenCalled();
  });

  test.each(['requested', 'terminated'])(
    'reports the settling refusal during withdrawal control %s',
    async (phase) => {
      const env = setup({ schedulerCanDiscard: false });
      env.store.updateAttempt(workspace, {
        attempt_id: 'att-1',
        patch: {
          status: 'paused',
          process_identity: { pid: 42, pgid: 42, started_at: 1 },
          control: {
            kind: 'pause',
            phase: /** @type {'requested'|'terminated'} */ (phase),
            requested_at: 2,
            last_error: null,
            intent: {
              reason: 'withdraw',
              from_status: 'running',
              from_cause: null
            }
          }
        }
      });

      const result = await env.coordinator.discard({
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        expected_revision: env.store.snapshot(workspace).revision
      });

      expect(result).toMatchObject({ ok: false, reason: 'attempt_settling' });
      expect(env.store.snapshot(workspace).discard_operations).toEqual({});
      expect(env.archive.create).not.toHaveBeenCalled();
    }
  );

  test.each(['parallel', 's1'])(
    'backs up a withdrawn attempt and removes its %s queue entry',
    async (lane) => {
      const env = setup();
      env.store.updateAttempt(workspace, {
        attempt_id: 'att-1',
        patch: {
          status: 'paused',
          cause: 'withdrawn',
          verify_result: null,
          withdrawn: { at: 3, from_status: 'running', from_cause: null },
          control: {
            kind: 'pause',
            phase: 'done',
            requested_at: 2,
            last_error: null,
            intent: {
              reason: 'withdraw',
              from_status: 'running',
              from_cause: null
            }
          }
        }
      });
      env.store.place(workspace, {
        expected_revision: env.store.snapshot(workspace).revision,
        bead_id: 'UI-1',
        lane
      });

      const result = await env.coordinator.discard({
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        expected_revision: env.store.snapshot(workspace).revision
      });

      const queue = env.store.snapshot(workspace);
      expect(result).toMatchObject({ ok: true });
      expect(env.calls.indexOf('archive')).toBeLessThan(
        env.calls.indexOf('worktree:remove')
      );
      expect(queue.queue).toEqual([]);
      expect(
        queue.serial_lanes.every((entry) => entry.entries.length === 0)
      ).toBe(true);
      expect(queue.discard_operations['discard-1'].phase).toBe('done');
      expect((await env.bd.readIssue('UI-1')).status).toBe('open');
      expect(env.gh.closePr).not.toHaveBeenCalled();
    }
  );

  test('refuses a normal external PR row without a worker attempt', async () => {
    const env = setup();
    const store = createQueueStore({ now: () => 100 });
    const external_workspace = `${workspace}-external`;
    const coordinator = createDiscardCoordinator({
      workspace: external_workspace,
      repo: '/repo',
      store,
      gh: env.gh,
      bd: env.bd,
      worktree: env.worktree,
      gitRun: env.gitRun,
      scheduler: env.scheduler,
      archive: env.archive,
      processController: {},
      sessionLog: { pathFor: () => '/state/session.jsonl' },
      external: {
        get: () => ({
          bead_id: 'UI-1',
          pr_url: 'https://github.com/acme/repo/pull/304',
          pr_number: 304
        })
      },
      makeOperationId: () => 'discard-external',
      now: () => 300
    });

    const result = await coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: store.snapshot(external_workspace).revision
    });

    expect(result).toEqual({
      ok: false,
      conflict: false,
      reason: 'attempt_not_found'
    });
    expect(store.snapshot(external_workspace).discard_operations).toEqual({});
    expect(env.gh.closePr).not.toHaveBeenCalled();
    expect(env.archive.create).not.toHaveBeenCalled();
    expect(env.scheduler.finalizeDiscardAttempt).not.toHaveBeenCalled();
  });

  test('uses the legacy pid identity before archiving a running attempt', async () => {
    const processController = {
      probe: vi.fn(() => ({ state: 'owned' })),
      signal: vi.fn(() => ({ ok: true, state: 'owned' })),
      terminate: vi.fn(async () => ({ ok: true, state: 'gone' }))
    };
    const env = setup({ processController });
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'running',
        pid: 4242,
        started_at: 1_000,
        process_identity: null
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true });
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1']
    ).toMatchObject({
      process_identity: { pid: 4242, pgid: 4242, started_at: 1_000 }
    });
    expect(processController.signal).toHaveBeenCalledWith(
      { pid: 4242, pgid: 4242, started_at: 1_000 },
      'SIGSTOP'
    );
    expect(processController.terminate).toHaveBeenCalledWith({
      pid: 4242,
      pgid: 4242,
      started_at: 1_000
    });
  });

  test('refuses a running attempt whose process identity is unavailable', async () => {
    const env = setup();
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'running',
        pid: null,
        process_identity: null
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toEqual({
      ok: false,
      conflict: false,
      reason: 'identity_unknown'
    });
    expect(env.store.snapshot(workspace).discard_operations).toEqual({});
    expect(env.archive.create).not.toHaveBeenCalled();
  });

  test('discards a running session-lane attempt through its window instead of a pid', async () => {
    const processController = {
      probe: vi.fn(() => ({ state: 'owned' })),
      signal: vi.fn(() => ({ ok: true, state: 'owned' })),
      terminate: vi.fn(async () => ({ ok: true, state: 'gone' }))
    };
    const env = setup({ processController });
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'running',
        exec: 'session',
        interactive: { pane_id: '%7', tmux_session: 's', tmux_window: 'UI-1' },
        pid: null,
        process_identity: null
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true });
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1']
    ).toMatchObject({ process_identity: null });
    expect(env.scheduler.finalizeDiscardAttempt).toHaveBeenCalledWith(
      workspace,
      'att-1',
      'UI-1',
      'running'
    );
    expect(processController.signal).not.toHaveBeenCalled();
  });

  test('accepts a branch GitHub auto-deleted after PR close', async () => {
    const env = setup({ remoteAutoDeleteOnClose: true });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true });
    expect(env.calls.some((call) => call.startsWith('git:push '))).toBe(false);
  });

  test('preserves a worktree whose head changed after the archive snapshot', async () => {
    const env = setup({ worktreeChangesAfterArchive: true });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      phase: 'pr_closed',
      reason: 'worktree_identity_changed'
    });
    expect(env.worktree.removeByBranch).toHaveBeenCalledWith({
      repo: '/repo',
      branch: 'UI-1',
      expected_path: '/repo/.worktrees/UI-1',
      expected_head: HEAD_SHA
    });
    expect(env.calls).not.toContain('worktree:remove');
  });

  test('preserves a remote branch whose head changed after PR close', async () => {
    const env = setup({ remoteChangesAfterClose: true });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      phase: 'local_ref_removed',
      reason: 'remote_ref_changed'
    });
    expect(env.calls.some((call) => call.startsWith('git:push '))).toBe(false);
  });

  test('fails closed when remote ref observation errors during cleanup', async () => {
    const env = setup({ lsRemoteErrorAt: 2 });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      phase: 'local_ref_removed',
      reason: 'remote_ref_observe_failed'
    });
    expect(env.calls.some((call) => call.startsWith('git:push '))).toBe(false);
  });

  test('persists a stable operation error when an external effect throws', async () => {
    const env = setup();
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      operation_id: 'discard-1',
      phase: 'pr_closed',
      reason: 'discard_driver_error'
    });
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1']
    ).toMatchObject({
      phase: 'pr_closed',
      last_error: 'discard_driver_error'
    });
  });

  test.each([
    ['runner_terminated', 'gh:close'],
    ['pr_closed', 'worktree:remove'],
    ['worktree_removed', `git:update-ref -d refs/heads/UI-1 ${HEAD_SHA}`],
    [
      'local_ref_removed',
      `git:push --force-with-lease=refs/heads/UI-1:${HEAD_SHA} origin :refs/heads/UI-1`
    ],
    ['remote_ref_removed', 'bd:update']
  ])(
    'retries a crash after the %s side effect without repeating it',
    async (phase, side_effect) => {
      const env = setup();
      const original = env.store.advanceDiscardOperation.bind(env.store);
      let injected = false;
      vi.spyOn(env.store, 'advanceDiscardOperation').mockImplementation(
        (ws, input) => {
          if (!injected && input.expected_phase === phase) {
            injected = true;
            return {
              ok: false,
              conflict: false,
              queue: env.store.snapshot(ws)
            };
          }
          return original(ws, input);
        }
      );

      const first = await env.coordinator.discard({
        bead_id: 'UI-1',
        expected_revision: env.store.snapshot(workspace).revision
      });
      const retried = await env.coordinator.retry('discard-1');

      expect(first).toMatchObject({ ok: false });
      expect(retried).toMatchObject({ ok: true });
      expect(env.calls.filter((call) => call === side_effect)).toHaveLength(1);
    }
  );

  test('deduplicates two concurrent browser requests onto one operation', async () => {
    const env = setup();
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    env.worktree.observeOwnedByBead.mockImplementation(async () => {
      await gate;
      return {
        ok: true,
        present: true,
        path: '/repo/.worktrees/UI-1',
        branch: 'UI-1',
        head_sha: HEAD_SHA
      };
    });
    const revision = env.store.snapshot(workspace).revision;

    const first = env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: revision
    });
    const second = env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: revision
    });
    release();
    const results = await Promise.all([first, second]);

    expect(results.some((result) => result.reused === true)).toBe(true);
    expect(
      Object.keys(env.store.snapshot(workspace).discard_operations)
    ).toEqual(['discard-1']);
    expect(env.archive.create).toHaveBeenCalledTimes(1);
  });

  test('refuses when merge cleanup starts during source capture', async () => {
    const actionInFlight = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const env = setup({ actionInFlight });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toEqual({
      ok: false,
      conflict: false,
      reason: 'action_in_flight'
    });
    expect(actionInFlight).toHaveBeenCalledTimes(2);
    expect(env.archive.create).not.toHaveBeenCalled();
    expect(env.store.snapshot(workspace).discard_operations).toEqual({});
  });

  test('refuses an attempt whose normal completion is settling', async () => {
    const env = setup({ schedulerCanDiscard: false });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toEqual({
      ok: false,
      conflict: false,
      reason: 'attempt_settling'
    });
    expect(env.store.snapshot(workspace).discard_operations).toEqual({});
    expect(env.archive.create).not.toHaveBeenCalled();
  });

  test('archives the pinned PR head when merged cleanup source topology is absent', async () => {
    const attempt_head = 'e'.repeat(40);
    const env = setup({
      prState: 'MERGED',
      sourceAbsent: true,
      attemptHeadSha: attempt_head
    });
    env.store.recordCleanupFailure(workspace, {
      bead_id: 'UI-1',
      step: 'parent_close',
      reason: 'bd_close_failed'
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: true, pending: 'merged_revert' });
    expect(env.archive.create).not.toHaveBeenCalled();
    expect(env.archive.createCommittedSource).toHaveBeenCalledWith(
      expect.objectContaining({
        source_snapshot: expect.objectContaining({
          branch: 'UI-1',
          source_head: HEAD_SHA,
          attempt_head,
          preexisting_absent: true,
          local_branch_sha: null,
          remote_branch_sha: null
        })
      })
    );
    expect(env.gitRun).toHaveBeenCalledWith(
      ['fetch', 'origin', 'refs/pull/304/head'],
      { cwd: '/repo' }
    );
    expect(
      env.store.snapshot(workspace).discard_operations['discard-1']
    ).toMatchObject({
      phase: 'merged_revert',
      backup: { path: '/state/committed-source-archive' }
    });
  });

  test.each([
    ['local', { localRefSha: HEAD_SHA }, HEAD_SHA, null],
    ['remote', { remoteRefSha: HEAD_SHA }, null, HEAD_SHA]
  ])(
    'accepts an exact %s branch residue for an absent merged cleanup worktree',
    async (_kind, residue, local_sha, remote_sha) => {
      const env = setup({
        prState: 'MERGED',
        sourceAbsent: true,
        ...residue
      });
      env.store.recordCleanupFailure(workspace, {
        bead_id: 'UI-1',
        step: 'source_local_removed',
        reason: 'branch_remove_failed'
      });

      const result = await env.coordinator.discard({
        bead_id: 'UI-1',
        expected_revision: env.store.snapshot(workspace).revision
      });

      expect(result).toMatchObject({ ok: true, pending: 'merged_revert' });
      expect(env.archive.createCommittedSource).toHaveBeenCalledWith(
        expect.objectContaining({
          source_snapshot: expect.objectContaining({
            source_head: HEAD_SHA,
            local_branch_sha: local_sha,
            remote_branch_sha: remote_sha
          })
        })
      );
    }
  );

  test('refuses a changed branch residue for an absent merged cleanup worktree', async () => {
    const env = setup({
      prState: 'MERGED',
      sourceAbsent: true,
      remoteRefSha: 'e'.repeat(40)
    });
    env.store.recordCleanupFailure(workspace, {
      bead_id: 'UI-1',
      step: 'source_remote_removed',
      reason: 'branch_remove_failed'
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'source_residue_identity_changed'
    });
    expect(env.archive.createCommittedSource).not.toHaveBeenCalled();
  });

  test('refuses a remote source ref outside the recovery archive head', async () => {
    const env = setup({ remoteRefSha: 'e'.repeat(40) });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'source_remote_ref_mismatch'
    });
    expect(env.archive.create).not.toHaveBeenCalled();
    expect(env.archive.createCommittedSource).not.toHaveBeenCalled();
  });

  test('fails closed when fetched cleanup PR head differs from the pin', async () => {
    const env = setup({
      prState: 'MERGED',
      sourceAbsent: true,
      fetchedPrHeadSha: 'e'.repeat(40)
    });
    env.store.recordCleanupFailure(workspace, {
      bead_id: 'UI-1',
      step: 'parent_close',
      reason: 'bd_close_failed'
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'pull_ref_head_mismatch'
    });
    expect(env.archive.createCommittedSource).not.toHaveBeenCalled();
  });
});

/**
 * @param {{ in_flight?: boolean, residue?: 'worktree'|'branch', archive_failure?: boolean, local_ref_failure?: boolean, clean_resume?: boolean, base_moved?: boolean }} [options]
 */
function setupStaleRecovery(options = {}) {
  const residue = options.residue || 'worktree';
  const store = createQueueStore({ now: () => 100 });
  store.place(workspace, {
    expected_revision: 0,
    bead_id: 'UI-stale',
    lane: 's1'
  });
  const identity = {
    worktree_realpath:
      residue === 'worktree' ? '/repo/.worktrees/UI-stale' : null,
    branch: 'UI-stale',
    head_sha: residue === 'worktree' ? HEAD_SHA : null,
    branch_head_sha: residue === 'branch' ? HEAD_SHA : null,
    base_oid: 'a'.repeat(40),
    status_digest: 'status-1'
  };

  /** @type {string[]} */
  const calls = [];
  let local_ref = HEAD_SHA;
  let local_ref_failure = options.local_ref_failure === true;
  let worktree_present = residue === 'worktree';
  const worktree = {
    removeIfDiscardable: vi.fn(async () => {
      if (residue === 'branch') {
        return local_ref
          ? {
              ok: false,
              state: 'unique',
              cause: 'ahead_not_contained',
              owned: true,
              removed: false,
              identity,
              summary: {
                staged_count: 0,
                unstaged_count: 0,
                untracked_count: 0,
                branch_ahead: 1,
                head_ahead: 0
              }
            }
          : {
              ok: true,
              state: 'absent',
              cause: null,
              owned: false,
              removed: false,
              identity: {
                worktree_realpath: null,
                branch: null,
                head_sha: null,
                branch_head_sha: null,
                base_oid: identity.base_oid,
                status_digest: 'spent-branch'
              },
              summary: {
                staged_count: 0,
                unstaged_count: 0,
                untracked_count: 0,
                branch_ahead: 0,
                head_ahead: 0
              }
            };
      }
      return worktree_present
        ? options.clean_resume
          ? {
              // A clean, base-contained worktree parked only by its resumable
              // session: the admission promoted it to `unique`, the observation
              // never can.
              ok: true,
              state: 'discardable',
              cause: null,
              owned: true,
              removed: false,
              identity,
              summary: {
                staged_count: 0,
                unstaged_count: 0,
                untracked_count: 0,
                branch_ahead: 0,
                head_ahead: 0
              }
            }
          : {
              ok: false,
              state: 'unique',
              cause: 'dirty_unique',
              owned: true,
              removed: false,
              identity,
              summary: {
                staged_count: 1,
                unstaged_count: 1,
                untracked_count: 1,
                branch_ahead: 0,
                head_ahead: 0
              }
            }
        : {
            ok: true,
            state: 'discardable',
            cause: null,
            owned: true,
            removed: false,
            identity: {
              worktree_realpath: null,
              branch: 'UI-stale',
              head_sha: null,
              branch_head_sha: null,
              base_oid: identity.base_oid,
              status_digest: 'spent-branch'
            },
            summary: {
              staged_count: 0,
              unstaged_count: 0,
              untracked_count: 0,
              branch_ahead: 0,
              head_ahead: 0
            }
          };
    }),
    removeByBranch: vi.fn(
      /** @returns {Promise<{ ok: boolean, removed: boolean, reason: string|null }>} */
      async () => {
        if (!worktree_present) {
          return { ok: true, removed: false, reason: null };
        }
        calls.push('cleanup:worktree');
        worktree_present = false;
        return { ok: true, removed: true, reason: null };
      }
    ),
    withTopologyLock: vi.fn(async (_repo, work) => work())
  };
  const archive = {
    create: vi.fn(() => {
      calls.push('archive:verified');
      return {
        ok: true,
        receipt: {
          path: '/state/archive',
          manifest_sha256: 'a'.repeat(64),
          verified_at: 200
        }
      };
    }),
    createBranch: vi.fn(() => {
      if (options.archive_failure) {
        return { ok: false, reason: 'archive_create_failed' };
      }
      calls.push('archive:branch-verified');
      return {
        ok: true,
        receipt: {
          path: '/state/branch-archive',
          manifest_sha256: 'b'.repeat(64),
          verified_at: 200
        }
      };
    })
  };
  const scheduler = {
    activeBeadIds: vi.fn(() => new Set(['UI-stale'])),
    fenceDiscardAttempt: vi.fn(() => true),
    tick: vi.fn(async () => {
      calls.push('scheduler:tick');
    })
  };
  const deps = {
    workspace,
    repo: '/repo',
    store,
    gh: {},
    bd: {},
    worktree,
    gitRun: vi.fn(async (args) => {
      if (args[0] === 'ls-remote') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') {
        return local_ref
          ? { code: 0, stdout: `${local_ref}\n`, stderr: '' }
          : { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'update-ref') {
        calls.push('cleanup:local-ref');
        if (local_ref_failure) {
          local_ref_failure = false;
          return { code: 1, stdout: '', stderr: '' };
        }
        local_ref = '';
      }
      return { code: 0, stdout: '', stderr: '' };
    }),
    scheduler,
    archive,
    processController: {},
    sessionLog: { pathFor: () => '/state/session.jsonl' },
    makeOperationId: () => 'stale-work-1',
    actionInFlight: () => options.in_flight === true,
    now: () => 300
  };
  const coordinator_options = {
    resolveBase: vi.fn(async () => ({
      ok: true,
      base: 'main',
      base_oid: options.base_moved ? 'c'.repeat(40) : identity.base_oid
    }))
  };
  const createCoordinator = () =>
    createDiscardCoordinator(deps, coordinator_options);
  return {
    store,
    identity,
    calls,
    worktree,
    scheduler,
    archive,
    createCoordinator,
    coordinator: createCoordinator()
  };
}

describe('worker discard coordinator stale-work recovery', () => {
  test('cleans branch-only residue with a verified archive and CAS ref delete', async () => {
    const env = setupStaleRecovery({ residue: 'branch' });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toMatchObject({
      ok: true,
      operation_id: 'stale-work-1',
      backup_path: expect.any(String)
    });
    expect(env.calls).toEqual(['archive:branch-verified', 'cleanup:local-ref']);
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
    expect(env.archive.createBranch).toHaveBeenCalledWith({
      workspace,
      archive_id: 'stale-work-1',
      repo: '/repo',
      ref: 'refs/heads/UI-stale',
      base_oid: env.identity.base_oid,
      branch_head_sha: HEAD_SHA
    });
  });

  test('runs no cleanup when branch-only archive creation fails', async () => {
    const env = setupStaleRecovery({
      residue: 'branch',
      archive_failure: true
    });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toMatchObject({ ok: false });
    expect(env.calls).toEqual([]);
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
  });

  test('preserves a verified archive and releases the fence after cleanup failure', async () => {
    const env = setupStaleRecovery({
      residue: 'branch',
      local_ref_failure: true
    });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });
    const operation =
      env.store.snapshot(workspace).discard_operations['stale-work-1'];

    expect(result).toMatchObject({
      ok: false,
      reason: 'local_ref_delete_failed'
    });
    expect(operation).toMatchObject({
      phase: 'abandoned',
      backup: { path: '/state/branch-archive' },
      receipts: { automatic_failure: { reason: 'local_ref_delete_failed' } }
    });
    expect(env.store.activeDiscardBeadIds(workspace).size).toBe(0);
    expect(env.archive.createBranch).toHaveBeenCalledTimes(1);
  });

  test('backs up a clean worktree parked only by a resumable session', async () => {
    const env = setupStaleRecovery({ clean_resume: true });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });
    const queue = env.store.snapshot(workspace);

    expect(result).toMatchObject({
      ok: true,
      operation_id: 'stale-work-1',
      backup_path: expect.any(String)
    });
    expect(env.calls).toEqual([
      'archive:verified',
      'cleanup:worktree',
      'cleanup:local-ref'
    ]);
    expect(queue.discard_operations['stale-work-1']).toMatchObject({
      kind: 'stale_work_backup_fresh',
      phase: 'done'
    });
  });

  test('refuses recovery when the residue identity moved under it', async () => {
    const env = setupStaleRecovery({ clean_resume: true });
    env.worktree.removeIfDiscardable.mockResolvedValueOnce({
      ok: true,
      state: 'discardable',
      cause: null,
      owned: true,
      removed: false,
      identity: { ...env.identity, status_digest: 'status-2' },
      summary: {
        staged_count: 0,
        unstaged_count: 0,
        untracked_count: 0,
        branch_ahead: 0,
        head_ahead: 0
      }
    });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toEqual({
      ok: false,
      conflict: true,
      reason: 'worktree_identity_changed'
    });
    expect(env.calls).toEqual([]);
  });

  test('refuses recovery when the residue can no longer be observed', async () => {
    const env = setupStaleRecovery({ clean_resume: true });
    env.worktree.removeIfDiscardable.mockResolvedValueOnce({
      ok: false,
      state: 'unknown',
      cause: 'observe_failed',
      owned: true,
      removed: false,
      identity: env.identity,
      summary: {
        staged_count: 0,
        unstaged_count: 0,
        untracked_count: 0,
        branch_ahead: 0,
        head_ahead: 0
      }
    });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toEqual({
      ok: false,
      conflict: true,
      reason: 'worktree_identity_changed'
    });
    expect(env.calls).toEqual([]);
  });

  test('starts recovery while dispatch refusal remains visible', async () => {
    const env = setupStaleRecovery();

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });
    const queue = env.store.snapshot(workspace);

    expect(result).toMatchObject({
      ok: true,
      operation_id: 'stale-work-1',
      backup_path: expect.any(String)
    });
    expect(env.calls).toEqual([
      'archive:verified',
      'cleanup:worktree',
      'cleanup:local-ref'
    ]);
    expect(queue.discard_operations['stale-work-1']).toMatchObject({
      kind: 'stale_work_backup_fresh',
      phase: 'done',
      backup: { path: '/state/archive' }
    });
    expect(queue.admission['UI-stale']).toBeUndefined();
    expect(queue.serial_lanes[0].entries[0].bead_id).toBe('UI-stale');
    expect(env.scheduler.activeBeadIds).not.toHaveBeenCalled();
    expect(env.scheduler.tick).not.toHaveBeenCalled();
  });

  test('refuses recovery while a narrow scheduler action is in flight', async () => {
    const env = setupStaleRecovery({ in_flight: true });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toEqual({
      ok: false,
      reason: 'action_in_flight'
    });
    expect(env.store.snapshot(workspace).discard_operations).toEqual({});
    expect(env.archive.create).not.toHaveBeenCalled();
  });

  test('refuses recovery while a durable discard operation is active', async () => {
    const env = setupStaleRecovery();
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'other-operation',
        bead_id: 'UI-stale',
        source_snapshot: { repo: '/repo', branch: 'UI-stale' }
      }
    });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toEqual({
      ok: false,
      reason: 'action_in_flight'
    });
    expect(env.archive.create).not.toHaveBeenCalled();
  });

  test('backs up worktree residue against its recorded base after the base moved', async () => {
    const env = setupStaleRecovery({ base_moved: true });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toMatchObject({
      ok: true,
      operation_id: 'stale-work-1',
      backup_path: expect.any(String)
    });
    expect(env.worktree.removeByBranch).toHaveBeenCalledWith(
      expect.objectContaining({ expected_base_oid: env.identity.base_oid })
    );
    expect(
      env.store.snapshot(workspace).discard_operations['stale-work-1']
        .source_snapshot
    ).toMatchObject({ base_oid: env.identity.base_oid, target_base: 'main' });
  });

  test('preserves stale work when status changes after archive verification', async () => {
    const env = setupStaleRecovery();
    env.worktree.removeByBranch.mockResolvedValueOnce({
      ok: false,
      removed: false,
      reason: 'identity_changed'
    });

    const result = await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'worktree_identity_changed'
    });
    expect(env.worktree.removeByBranch).toHaveBeenCalledWith({
      repo: '/repo',
      branch: 'UI-stale',
      expected_path: env.identity.worktree_realpath,
      expected_head: env.identity.head_sha,
      expected_base_oid: env.identity.base_oid,
      expected_status_digest: env.identity.status_digest
    });
    expect(env.calls).not.toContain('cleanup:worktree');
    expect(
      env.store.snapshot(workspace).discard_operations['stale-work-1']
    ).toMatchObject({
      phase: 'abandoned',
      receipts: { automatic_failure: { reason: 'worktree_identity_changed' } }
    });
  });

  test('keeps a failed automatic backup terminal across restart', async () => {
    const env = setupStaleRecovery({
      archive_failure: true,
      residue: 'branch'
    });

    await env.coordinator.backupFreshResidue(env.identity, {
      bead_id: 'UI-stale'
    });
    await env.createCoordinator().recover();

    expect(env.archive.createBranch).toHaveBeenCalledTimes(1);
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
    expect(
      env.store.snapshot(workspace).discard_operations['stale-work-1'].phase
    ).toBe('abandoned');
  });
});

describe('discard failure notification (UI-jw27 §2)', () => {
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

  test('announces the bead and the cause when a discard phase fails', async () => {
    const notify = makeNotify();
    const env = setup({ notify });
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );

    await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]).toMatchObject({
      bead_id: 'UI-1',
      failure_class: '폐기 실패',
      reason: 'discard_driver_error',
      repo: '/repo'
    });
  });

  test('announces again when the retry click fails again', async () => {
    const notify = makeNotify();
    const env = setup({ notify });
    env.worktree.removeByBranch.mockRejectedValue(new Error('spawn failed'));

    await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
    await env.coordinator.retry('discard-1');

    expect(notify.sent).toHaveLength(2);
  });

  test('announces the settling refusal taken before any phase advanced', async () => {
    const notify = makeNotify();
    const env = setup({ notify });
    env.scheduler.fenceDiscardAttempt.mockReturnValueOnce(false);

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: false, reason: 'attempt_settling' });
    expect(notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-1',
        failure_class: '폐기 실패',
        reason: 'attempt_settling'
      })
    ]);
  });

  test('returns the failure normally when the notifier throws', async () => {
    const notify = {
      needsHuman: vi.fn(() => {
        throw new Error('notifier broken');
      })
    };
    const env = setup({ notify });
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: false, reason: 'discard_driver_error' });
  });

  test('sends nothing when the store refuses the failure write', async () => {
    const notify = makeNotify();
    const env = setup({ notify });
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );
    vi.spyOn(env.store, 'failDiscardOperation').mockReturnValue({
      ok: false,
      conflict: false,
      reason: 'phase_mismatch',
      queue: env.store.snapshot(workspace)
    });

    await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(notify.sent).toEqual([]);
  });

  test('sends nothing when no notifier is wired', async () => {
    const env = setup();
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: false, reason: 'discard_driver_error' });
  });
});

describe('discard failure conversation (UI-jbl1 §3.1)', () => {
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

  /** A failure-conversation fake that records each automatic launch. */
  function makeConversation() {
    return {
      launchForBead: vi.fn(async () => ({
        session: 'launched',
        reason: null,
        tmux_session: 'bdui-inquiry',
        tmux_window: 'resolve-UI-1'
      }))
    };
  }

  /** Let the fire-and-forget launch-then-notify chain run to its end. */
  async function settleAnnouncements() {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  test('launches once and notifies once with the opened window', async () => {
    const notify = makeNotify();
    const conversation = makeConversation();
    const env = setup({ notify, failureConversation: conversation });
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );

    await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
    await settleAnnouncements();

    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(conversation.launchForBead).toHaveBeenCalledWith({
      workspace,
      repo: '/repo',
      bead_id: 'UI-1'
    });
    expect(notify.sent).toEqual([
      expect.objectContaining({
        failure_class: '폐기 실패',
        conversation: expect.objectContaining({ session: 'launched' })
      })
    ]);
  });

  test('launches nothing again when recovery re-observes the failed discard', async () => {
    const notify = makeNotify();
    const conversation = makeConversation();
    const env = setup({ notify, failureConversation: conversation });
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );
    await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
    await settleAnnouncements();

    await env.coordinator.recover();
    await settleAnnouncements();

    expect(conversation.launchForBead).toHaveBeenCalledTimes(1);
    expect(notify.sent).toHaveLength(1);
  });

  test('sends only the notification with the fallback line while the switch is off', async () => {
    /** @type {string[]} */
    const messages = [];
    const resolve = vi.fn();
    const env = setup({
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
        getConfig: () => ({ worker_direction_inquiry: { enabled: true } }),
        autoLaunchEnabled: () => false,
        log: () => {}
      })
    });
    env.worktree.removeByBranch.mockRejectedValueOnce(
      new Error('spawn failed')
    );

    await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
    await settleAnnouncements();

    expect(resolve).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0].split('\n')[0]).toBe(
      '🤖 🙋 확인 필요 · 폐기 실패 — UI-1'
    );
    expect(messages[0]).toContain('대화를 열지 못함 — [세션에서 이어가기]');
  });
});

describe('archive-stage discard failure notification (UI-e98l)', () => {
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
   * A discard whose source is a running attempt, so the operation carries a
   * process identity and `archiveDiscardSource` reaches its own failure writes.
   *
   * @param {any} [options]
   */
  function runningEnv(options) {
    const env = setup(options);
    env.store.updateAttempt(workspace, {
      attempt_id: 'att-1',
      patch: {
        status: 'running',
        pid: 4242,
        started_at: 1_000,
        process_identity: null
      }
    });
    return env;
  }

  /**
   * @param {any} env
   */
  function discard(env) {
    return env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });
  }

  test('announces an unknown process identity observed at the archive stage', async () => {
    const notify = makeNotify();
    const env = runningEnv({
      notify,
      processController: {
        probe: vi.fn(() => ({ state: 'unknown', reason: 'ps_failed' })),
        signal: vi.fn()
      }
    });

    const result = await discard(env);

    expect(result).toMatchObject({ ok: false, reason: 'ps_failed' });
    expect(notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-1',
        failure_class: '폐기 실패',
        reason: 'ps_failed',
        next_action: '[세션에서 이어가기]·[워커로 이어가기]·[폐기 포기]',
        repo: '/repo'
      })
    ]);
  });

  test('announces a quiesce signal the owned runner refused', async () => {
    const notify = makeNotify();
    const env = runningEnv({
      notify,
      processController: {
        probe: vi.fn(() => ({ state: 'owned' })),
        signal: vi.fn(() => ({ ok: false, state: 'gone' }))
      }
    });

    const result = await discard(env);

    expect(result).toMatchObject({ ok: false, reason: 'identity_gone' });
    expect(notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-1',
        failure_class: '폐기 실패',
        reason: 'identity_gone'
      })
    ]);
  });

  test('announces a failed archive creation', async () => {
    const notify = makeNotify();
    const env = runningEnv({
      notify,
      processController: {
        probe: vi.fn(() => ({ state: 'owned' })),
        signal: vi.fn(() => ({ ok: true, state: 'owned' }))
      }
    });
    env.archive.create.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, reason: 'disk_write_failed' })
    );

    const result = await discard(env);

    expect(result).toMatchObject({ ok: false, reason: 'disk_write_failed' });
    expect(notify.sent).toEqual([
      expect.objectContaining({
        bead_id: 'UI-1',
        failure_class: '폐기 실패',
        reason: 'disk_write_failed'
      })
    ]);
  });

  test('sends nothing when the store refuses the archive-stage failure write', async () => {
    const notify = makeNotify();
    const env = runningEnv({
      notify,
      processController: {
        probe: vi.fn(() => ({ state: 'unknown', reason: 'ps_failed' })),
        signal: vi.fn()
      }
    });
    vi.spyOn(env.store, 'failDiscardOperation').mockReturnValue({
      ok: false,
      conflict: false,
      reason: 'phase_mismatch',
      queue: env.store.snapshot(workspace)
    });

    const result = await discard(env);

    expect(result).toMatchObject({ ok: false, reason: 'ps_failed' });
    expect(notify.sent).toEqual([]);
  });

  test('returns the archive-stage failure normally when the notifier throws', async () => {
    const env = runningEnv({
      notify: {
        needsHuman: vi.fn(() => {
          throw new Error('notifier broken');
        })
      },
      processController: {
        probe: vi.fn(() => ({ state: 'unknown', reason: 'ps_failed' })),
        signal: vi.fn()
      }
    });

    const result = await discard(env);

    expect(result).toMatchObject({ ok: false, reason: 'ps_failed' });
  });

  test('returns the archive-stage failure normally when no notifier is wired', async () => {
    const env = runningEnv({
      processController: {
        probe: vi.fn(() => ({ state: 'unknown', reason: 'ps_failed' })),
        signal: vi.fn()
      }
    });

    const result = await discard(env);

    expect(result).toMatchObject({ ok: false, reason: 'ps_failed' });
  });
});

describe('worker discard coordinator abandonment', () => {
  /**
   * Persist one failed operation without driving destructive phases.
   *
   * @param {ReturnType<typeof setup>} env
   * @param {{ phase?: string, process_identity?: any }} [input]
   */
  function seedFailedOperation(env, input = {}) {
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-abandon',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        process_identity: input.process_identity || null,
        source_snapshot: { repo: '/repo', branch: 'UI-1' }
      }
    });
    if (input.phase && input.phase !== 'requested') {
      env.store.advanceDiscardOperation(workspace, {
        operation_id: 'discard-abandon',
        expected_phase: 'requested',
        next_phase: input.phase
      });
    }
    env.store.failDiscardOperation(workspace, {
      operation_id: 'discard-abandon',
      expected_phase: input.phase || 'requested',
      reason: 'archive_failed'
    });
  }

  test('orders resume before write, unfence, and notification', async () => {
    /** @type {string[]} */
    const order = [];
    const processController = {
      probe: vi.fn(() => ({ state: 'owned' })),
      signal: vi.fn(() => {
        order.push('signal');
        return { ok: true, state: 'owned' };
      })
    };
    const env = setup({ processController });
    seedFailedOperation(env, {
      process_identity: { pid: 10, pgid: 10, started_at: 20 }
    });
    const write = env.store.abandonDiscardOperation.bind(env.store);
    vi.spyOn(env.store, 'abandonDiscardOperation').mockImplementation(
      (target_workspace, input) => {
        order.push('write');
        return write(target_workspace, input);
      }
    );
    env.scheduler.unfenceDiscardAttempt.mockImplementation(() => {
      order.push('unfence');
      return true;
    });
    env.notifyChanged.mockImplementation(() => order.push('notify'));

    const result = await env.coordinator.abandon('discard-abandon');

    expect(processController.signal).toHaveBeenCalledWith(
      { pid: 10, pgid: 10, started_at: 20 },
      'SIGCONT'
    );
    expect(order).toEqual(['signal', 'write', 'unfence', 'notify']);
    expect(result).toEqual({
      ok: true,
      operation_id: 'discard-abandon',
      phase: 'abandoned',
      resume: 'continued'
    });
  });

  test('leaves the operation unchanged when SIGCONT fails', async () => {
    const env = setup({
      processController: {
        probe: vi.fn(() => ({ state: 'owned' })),
        signal: vi.fn(() => ({ ok: false, state: 'gone' }))
      }
    });
    seedFailedOperation(env, {
      process_identity: { pid: 10, pgid: 10, started_at: 20 }
    });
    const write = vi.spyOn(env.store, 'abandonDiscardOperation');

    const result = await env.coordinator.abandon('discard-abandon');

    expect(result).toEqual({ ok: false, reason: 'identity_gone' });
    expect(write).not.toHaveBeenCalled();
    expect(
      env.store.snapshot(workspace).discard_operations['discard-abandon']
    ).toMatchObject({ phase: 'requested', last_error: 'archive_failed' });
  });

  test('leaves the operation unchanged when identity is unknown', async () => {
    const env = setup({
      processController: {
        probe: vi.fn(() => ({ state: 'unknown', reason: 'inspect_failed' })),
        signal: vi.fn()
      }
    });
    seedFailedOperation(env, {
      process_identity: { pid: 10, pgid: 10, started_at: 20 }
    });
    const write = vi.spyOn(env.store, 'abandonDiscardOperation');

    const result = await env.coordinator.abandon('discard-abandon');

    expect(result).toEqual({
      ok: false,
      reason: 'identity_unknown:inspect_failed'
    });
    expect(write).not.toHaveBeenCalled();
  });

  test('records gone when no runner remains to resume', async () => {
    const env = setup({
      processController: {
        probe: vi.fn(() => ({ state: 'gone' })),
        signal: vi.fn()
      }
    });
    seedFailedOperation(env, {
      process_identity: { pid: 10, pgid: 10, started_at: 20 }
    });

    const result = await env.coordinator.abandon('discard-abandon');

    expect(result.resume).toBe('gone');
    expect(
      env.store.snapshot(workspace).discard_operations['discard-abandon']
    ).toMatchObject({ phase: 'abandoned', abandon_resume: 'gone' });
  });

  test('rejects an unknown operation', async () => {
    const env = setup();

    const result = await env.coordinator.abandon('missing');

    expect(result.reason).toBe('operation_not_found');
  });

  test('rejects an operation outside requested', async () => {
    const env = setup();
    seedFailedOperation(env, { phase: 'archiving' });

    const result = await env.coordinator.abandon('discard-abandon');

    expect(result.reason).toBe('phase_not_abandonable');
  });

  test('rejects an operation without a failure', async () => {
    const env = setup();
    env.store.createDiscardOperation(workspace, {
      expected_revision: env.store.snapshot(workspace).revision,
      operation: {
        operation_id: 'discard-abandon',
        bead_id: 'UI-1',
        source_snapshot: { repo: '/repo' }
      }
    });

    const result = await env.coordinator.abandon('discard-abandon');

    expect(result.reason).toBe('operation_not_failed');
  });

  test('skips abandoned work during recovery', async () => {
    const env = setup();
    seedFailedOperation(env);
    await env.coordinator.abandon('discard-abandon');
    env.archive.create.mockClear();
    env.scheduler.fenceDiscardAttempt.mockClear();

    await env.coordinator.recover();
    env.coordinator.recoverFences();

    expect(env.archive.create).not.toHaveBeenCalled();
    expect(env.scheduler.fenceDiscardAttempt).not.toHaveBeenCalled();
  });

  test('refuses to drive an abandoned operation', async () => {
    const env = setup();
    seedFailedOperation(env);
    await env.coordinator.abandon('discard-abandon');

    const result = await env.coordinator.drive('discard-abandon');

    expect(result).toEqual({ ok: false, reason: 'operation_abandoned' });
  });

  test('creates a new operation after abandonment', async () => {
    const env = setup({ makeOperationId: () => 'discard-next' });
    seedFailedOperation(env);
    await env.coordinator.abandon('discard-abandon');

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result.operation_id).toBe('discard-next');
    expect(result.reused).not.toBe(true);
  });
});

describe('foreign PR discard (UI-k467 §3.9)', () => {
  test('closes an OPEN foreign PR through the pinned slug and reopens the bead', async () => {
    const env = setup({ foreign: true });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result.ok).toBe(true);
    expect(/** @type {any} */ (env.gh).forSlug).toHaveBeenCalledWith(
      'acme/repo'
    );
    expect(env.calls).toContain('gh:close');
    expect(env.bd.updateFields).toHaveBeenCalledWith(
      'UI-1',
      expect.objectContaining({ status: 'open' })
    );
  });

  test('reads every foreign PR state through the pinned slug', async () => {
    const env = setup({ foreign: true });

    await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    const gh_calls = env.calls.filter((call) => call.startsWith('gh:'));
    const unrouted = gh_calls.filter(
      (call, i) =>
        !call.startsWith('gh:slug:') && gh_calls[i - 1] !== 'gh:slug:acme/repo'
    );
    expect(unrouted).toEqual([]);
  });

  test('refuses a MERGED foreign PR before changing anything', async () => {
    const env = setup({ foreign: true, prState: 'MERGED' });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'foreign_merged_discard_unsupported'
    });
    expect(env.store.snapshot(workspace).discard_operations).toEqual({});
    expect(env.calls).not.toContain('gh:close');
    expect(env.bd.updateFields).not.toHaveBeenCalled();
    expect(env.bd.setStatus).not.toHaveBeenCalled();
  });

  test('refuses before any gh call when the pinned pr_url names another PR than the attempt', async () => {
    const env = setup({
      foreign: true,
      foreignRepo: 'git@github.com:other/b.git',
      foreignPrUrl: 'https://github.com/other/b/pull/8'
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'foreign_pr_ref_mismatch'
    });
    expect(env.calls.filter((call) => call.startsWith('gh:'))).toEqual([]);
    expect(env.store.snapshot(workspace).discard_operations).toEqual({});
  });

  test('closes the OPEN PR of an attempt-less pinned external row and reopens the bead', async () => {
    const env = setup({
      foreign: true,
      attemptless: true,
      externalRow: {
        bead_id: 'UI-1',
        pr_url: 'https://github.com/acme/repo/pull/304',
        pr_number: 304
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result.ok).toBe(true);
    expect(env.calls).toContain('gh:close');
    expect(env.gh.closePr).toHaveBeenCalledTimes(1);
    expect(env.calls[env.calls.indexOf('gh:close') - 1]).toBe(
      'gh:slug:acme/repo'
    );
    expect(env.bd.updateFields).toHaveBeenCalledWith(
      'UI-1',
      expect.objectContaining({ status: 'open' })
    );
    expect(env.archive.create).not.toHaveBeenCalled();
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
  });

  test('refuses an attempt-less pinned external row whose PR is MERGED before any write', async () => {
    const env = setup({
      foreign: true,
      attemptless: true,
      prState: 'MERGED',
      externalRow: {
        bead_id: 'UI-1',
        pr_url: 'https://github.com/acme/repo/pull/304',
        pr_number: 304
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'foreign_merged_discard_unsupported'
    });
    expect(env.store.snapshot(workspace).discard_operations).toEqual({});
    expect(env.bd.updateFields).not.toHaveBeenCalled();
  });

  test('keeps refusing an attempt-less row without pins', async () => {
    const env = setup({
      attemptless: true,
      externalRow: {
        bead_id: 'UI-1',
        pr_url: 'https://github.com/acme/repo/pull/304',
        pr_number: 304
      }
    });

    const result = await env.coordinator.discard({
      bead_id: 'UI-1',
      expected_revision: env.store.snapshot(workspace).revision
    });

    expect(result).toMatchObject({ ok: false, reason: 'attempt_not_found' });
  });
});
