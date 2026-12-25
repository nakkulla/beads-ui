/**
 * Forced exits of verifications, deployments, post-merge jobs and cleanups
 * (worker-force-api §2, §3).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createAutoMerge } from '../auto-merge.js';
import { cleanupSkip } from '../pr-failure-skip.js';
import * as sharedFinish from '../shared-finish.js';
import {
  queueFilePath,
  repoOperationLaunchMarkerPath,
  repoOperationMarkerPath
} from '../state-paths.js';
import {
  HEAD_SHA,
  MERGE_SHA,
  NEXT_HEAD_SHA,
  stepsOf
} from './force-attached-fixture.js';
import {
  SESSION,
  attemptRecord,
  conversationRecord,
  operationRecord
} from './force-fixture.js';
import {
  BASE_SHA,
  DEPLOY_BLOB,
  JOB_BLOB,
  LATER_SHA,
  VERIFY_BLOB,
  createRepoForceFixture,
  showEnd
} from './force-repo-fixture.js';
import { parseForceRequest } from './request.js';

const MERGED_PR = {
  state: 'MERGED',
  merge_sha: MERGE_SHA,
  merged_sha: MERGE_SHA
};
const JOB_KEY = `move-data.sh@${JOB_BLOB}`;

/** @type {{ dispose: () => void }[]} */
const fixtures = [];

/** @param {string} operation_id */
const onOperation = (operation_id) => ({
  kind: /** @type {const} */ ('repo_operation'),
  operation_id
});
/** @param {string} bead_id */
const onCleanup = (bead_id) => ({
  kind: /** @type {const} */ ('cleanup'),
  bead_id
});

/**
 * Beads whose PRs were merged as {@link MERGE_SHA} and whose cleanup stands
 * at `repo_operations`, on a repository of its own.
 *
 * @param {Omit<Parameters<typeof createRepoForceFixture>[0], 'queue'> & {
 *   rows?: string[],
 *   cursor?: string,
 *   failed?: Record<string, unknown>,
 *   operations?: (repo_id: string) => Record<string, Record<string, unknown>>,
 *   queue?: (repo_id: string) => Record<string, unknown>
 * }} [input] - `failed` is the stop recorded for every row.
 */
function mergedRows(input = {}) {
  const {
    rows = ['UI-1'],
    cursor = 'repo_operations',
    failed,
    operations,
    queue,
    beads,
    ...rest
  } = input;
  const made = createRepoForceFixture({
    queue: (workspace) => ({
      pr_wait: rows.map((bead_id, index) => ({
        bead_id,
        added_at: index + 1,
        pr_url: `https://github.com/example/repo/pull/${index + 7}`,
        head_ref: bead_id,
        merge_sha: MERGE_SHA,
        cleanup_cursor: cursor,
        cleanup_target_sha: MERGE_SHA,
        cleanup_head_sha: HEAD_SHA
      })),
      ...(failed
        ? {
            cleanup_failed: Object.fromEntries(
              rows.map((bead_id) => [
                bead_id,
                { step: cursor, at: 10, ...failed }
              ])
            )
          }
        : {}),
      repo_operations: operations?.(workspace) ?? {},
      ...queue?.(workspace)
    }),
    beads: {
      ...Object.fromEntries(
        rows.map((bead_id, index) => [
          bead_id,
          {
            status: 'resolved',
            spec_id: 'docs/specs/one.md',
            metadata: {
              pr_url: `https://github.com/example/repo/pull/${index + 7}`
            }
          }
        ])
      ),
      ...beads
    },
    prs: Object.fromEntries(
      rows.map((bead_id, index) => [
        index + 7,
        { ...MERGED_PR, head_ref: bead_id }
      ])
    ),
    ...rest
  });
  fixtures.push(made);
  return made;
}

/**
 * A deployment of {@link MERGE_SHA} as the coordinator records it.
 *
 * @param {string} repo_id
 * @param {Record<string, unknown>} [fields]
 */
function deployment(repo_id, fields = {}) {
  return operationRecord({
    repo_id,
    subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }],
    effective_base_sha: MERGE_SHA,
    target_sha: MERGE_SHA,
    script_blob_sha: DEPLOY_BLOB,
    timeout_ms: 1_000,
    ...fields
  });
}

/**
 * A verification another Bead's PR waits on.
 *
 * @param {string} repo_id
 * @param {Record<string, unknown>} [fields]
 */
function verification(repo_id, fields = {}) {
  return operationRecord({
    repo_id,
    kind: 'verify',
    subjects: [{ bead_id: 'UI-9', merged_sha: LATER_SHA }],
    effective_base_sha: MERGE_SHA,
    target_sha: LATER_SHA,
    verify_head_sha: LATER_SHA,
    verify_head_shas: [LATER_SHA],
    verify_stage: 'pre_merge',
    script_path: 'repo-ops/script/verify',
    script_blob_sha: VERIFY_BLOB,
    ...fields
  });
}

/**
 * A post-merge job together with the ledger entry that names it.
 *
 * @param {Record<string, unknown>} [fields]
 * @param {'intent'|'applied'} [state]
 */
function jobQueue(fields = {}, state = 'intent') {
  return (/** @type {string} */ repo_id) => ({
    repo_operations: {
      job: operationRecord({
        repo_id,
        kind: 'job',
        subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }],
        effective_base_sha: MERGE_SHA,
        target_sha: MERGE_SHA,
        script_path: 'repo-ops/post-merge.d/move-data.sh',
        script_blob_sha: JOB_BLOB,
        started_at: 100,
        finished_at: 200,
        ...fields
      })
    },
    post_merge_jobs: {
      [JOB_KEY]: { state, operation_id: 'job', repo_id, at: 100 }
    }
  });
}

const FAILED = {
  state: 'failed',
  started_at: 100,
  finished_at: 200,
  exit_code: 1,
  failure: {
    code: 'script_failed',
    fingerprint: 'f',
    detail: '',
    interrupted: false
  }
};

const SUCCEEDED = {
  state: 'succeeded',
  started_at: 100,
  finished_at: 200,
  exit_code: 0
};

/** A verification of UI-1's head before its PR was merged. */
const BEFORE_MERGE = {
  ...FAILED,
  subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }],
  target_sha: HEAD_SHA,
  verify_head_sha: HEAD_SHA,
  verify_head_shas: [HEAD_SHA],
  verify_stage: 'pre_merge'
};

/** What a script that outlived its time limit leaves behind (UI-6kvo). */
const TIMED_OUT = {
  state: 'running',
  execution_hold: 'deployment_unconfirmed',
  hold_reason: 'timeout_exit_124',
  started_at: 100,
  exit_code: 124
};

/** @param {number} pid */
const runningAs = (pid) => ({
  state: 'running',
  started_at: 100,
  process_identity: { pid, pgid: pid, started_at: 100 }
});

/** Long enough for a cleanup to start what it would start. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

afterEach(() => {
  vi.restoreAllMocks();
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

describe('forced pass', () => {
  test('finishes the Bead of a deployment whose script timed out', async () => {
    const { force, queue, beads, runs } = mergedRows({
      failed: { reason: 'deployment_unconfirmed', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) }),
      service_commit: LATER_SHA
    });

    const answer = await force(onOperation('dep'), 'pass');

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('applied');
    expect(beads['UI-1'].status).toBe('closed');
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(queue().repo_operations.dep).toMatchObject({
      forced: {
        action: 'pass',
        actor: SESSION,
        reason: '시험',
        skipped_checks: ['script_exit_code', 'execution_unconfirmed'],
        observed_sha: LATER_SHA
      },
      exit_code: 124
    });
    expect(runs).toEqual([]);
  });

  test('says so when the service cannot be asked which commit it runs', async () => {
    const { force } = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });

    const answer = await force(onOperation('dep'), 'pass');

    expect(answer.outcome).toBe('applied');
    expect(answer.steps).toContainEqual({
      step: 'pass:repo_operation dep',
      result: 'ok',
      reason: 'service_commit_unconfirmed'
    });
    expect(answer.notes).toEqual(['서버가 답한 커밋: 확인 못 함']);
  });

  test('leaves another Bead of the same commit without a deployment', async () => {
    const { force, att, runs } = mergedRows({
      rows: ['UI-1', 'UI-2'],
      failed: { reason: 'deployment_unconfirmed', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });
    await force(onOperation('dep'), 'pass');

    const evidence = await att.repoOperationCoordinator.deploymentEvidence(
      'dep',
      { target_base: 'main', merged_sha: MERGE_SHA }
    );
    const retried = await force(onCleanup('UI-2'), 'run');

    expect(evidence.state).toBe('failed');
    expect(retried.outcome).toBe('started');
    expect(runs.map((run) => [run.kind, run.target_sha])).toEqual([
      ['deploy', MERGE_SHA]
    ]);
  });

  test('leaves another Bead of the same candidate without a verification', async () => {
    const { force, queue, runs, exit } = mergedRows({
      rows: ['UI-1', 'UI-2'],
      declares: ['verify']
    });
    await force(onCleanup('UI-1'), 'run');
    await exit(1);
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    await exit(1);
    await vi.waitFor(() =>
      expect(queue().cleanup_failed['UI-1']).toBeDefined()
    );
    const verified = runs[1].operation_id;

    const passed = await force(onOperation(verified), 'pass');
    const other = await force(onCleanup('UI-2'), 'run');

    expect(passed.outcome).toBe('applied');
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(other.outcome).toBe('started');
    expect(runs).toHaveLength(3);
  });

  test('lets one Bead of a shared deployment go and leaves the other on it', async () => {
    const { force, queue } = mergedRows({
      rows: ['UI-1', 'UI-2'],
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...TIMED_OUT,
          subjects: [
            { bead_id: 'UI-1', merged_sha: MERGE_SHA },
            { bead_id: 'UI-2', merged_sha: MERGE_SHA }
          ]
        })
      })
    });

    const answer = await force(
      { kind: 'bead', bead_id: 'UI-1', operation_id: 'dep' },
      'pass'
    );

    expect(answer.outcome).toBe('applied');
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-2']);
    const operation = queue().repo_operations.dep;
    expect(operation.forced).toBeUndefined();
    expect(operation.execution_hold).toBe('deployment_unconfirmed');
    expect(Object.keys(operation.forced_subjects ?? {})).toEqual(['UI-1']);
  });

  test('names every Bead a whole operation lets go', async () => {
    const { force, queue } = mergedRows({
      rows: ['UI-1', 'UI-2'],
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...TIMED_OUT,
          subjects: [
            { bead_id: 'UI-1', merged_sha: MERGE_SHA },
            { bead_id: 'UI-2', merged_sha: MERGE_SHA }
          ]
        })
      })
    });

    const answer = await force(onOperation('dep'), 'pass');

    expect(stepsOf(answer)).toEqual([
      'confirm:landing UI-1 → ok',
      'confirm:landing UI-2 → ok',
      'pass:repo_operation dep → ok',
      'pass:bead UI-1 → ok',
      'continue:cleanup UI-1 → ok',
      'pass:bead UI-2 → ok',
      'continue:cleanup UI-2 → ok'
    ]);
    expect(queue().done).toHaveLength(2);
  });

  describe('of an operation several Beads share', () => {
    /** @param {Omit<Parameters<typeof mergedRows>[0], 'rows'|'operations'>} [input] */
    const shared = (input) =>
      mergedRows({
        ...input,
        rows: ['UI-1', 'UI-2'],
        operations: (repo_id) => ({
          dep: deployment(repo_id, {
            ...TIMED_OUT,
            subjects: [
              { bead_id: 'UI-1', merged_sha: MERGE_SHA },
              { bead_id: 'UI-2', merged_sha: MERGE_SHA }
            ]
          })
        })
      });
    const ONE_OPEN = {
      7: { head_ref: 'UI-1' },
      8: { ...MERGED_PR, head_ref: 'UI-2' }
    };

    test('finishes the Bead whose merge is confirmed beside one whose is not', async () => {
      const { force, queue } = shared({ prs: ONE_OPEN });

      const answer = await force(onOperation('dep'), 'pass');

      expect(stepsOf(answer)).toEqual([
        'confirm:landing UI-1 → failed',
        'confirm:landing UI-2 → ok',
        'pass:repo_operation dep → ok',
        'pass:bead UI-2 → ok',
        'continue:cleanup UI-2 → ok'
      ]);
      expect(answer).toMatchObject({
        outcome: 'failed',
        failure: { step: 'confirm:landing UI-1', reason: 'pr_not_merged' },
        notes: expect.arrayContaining(['나머지 Bead는 처리했습니다: UI-2'])
      });
      expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-2']);
    });

    test('cleans nothing up later for the Bead whose merge was not confirmed', async () => {
      const made = shared({ prs: ONE_OPEN });
      await made.force(onOperation('dep'), 'pass');

      const after = made.restart();
      const remove = vi.spyOn(after.att.worktree, 'removeCompleted');
      await after.att.repoOperationCoordinator.reconcile(made.workspace);
      await after.att.prActions.resumeRepoOperations();

      const { dep } = after.queue().repo_operations;
      expect(Object.keys(dep.forced_subjects ?? {})).toEqual(['UI-2']);
      expect(dep).toMatchObject({ state: 'failed', dismissed: null });
      expect(remove).not.toHaveBeenCalled();
      expect(after.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('resolved');
    });

    test('finishes the second Bead when the cleanup of the first one fails', async () => {
      const { force, queue } = shared({
        worktree: {
          removeCompleted: async (
            /** @type {{ branch: string }} */ { branch }
          ) =>
            branch === 'UI-1'
              ? { ok: false, removed: false, reason: 'worktree_dirty' }
              : {
                  ok: true,
                  removed: false,
                  reason: null,
                  worktree_removed: false,
                  branch_removed: false
                }
        }
      });

      const answer = await force(onOperation('dep'), 'pass');

      expect(answer).toMatchObject({
        outcome: 'failed',
        failure: { step: 'continue:cleanup UI-1' }
      });
      expect(stepsOf(answer)).toContain('continue:cleanup UI-2 → ok');
      expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-2']);
    });
  });

  test.each([
    { action: 'pass', left: TIMED_OUT },
    { action: 'skip', left: FAILED }
  ])(
    'keeps the shared acceptance open after a $action until a real run covers the commit',
    async ({ action, left }) => {
      /** @type {any[]} */
      const accepted = [];
      vi.spyOn(sharedFinish, 'finishSharedSpec').mockImplementation(
        async (root, _issue, source) => {
          accepted.push(
            typeof source === 'function'
              ? await source(root, 'main', false)
              : source
          );
          return true;
        }
      );
      const { force, queue, att, beads, exit, workspace } = mergedRows({
        failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
        operations: (repo_id) => ({ dep: deployment(repo_id, left) })
      });
      beads['UI-1'].metadata.shared_spec = { version: 1 };

      const answer = await force(onOperation('dep'), action);
      const open = queue().unconfirmed_acceptances['UI-1'];
      await force(onOperation('dep'), 'run');
      await exit(0);
      await att.prActions.rejudgeAcceptances(workspace);

      expect(answer.outcome).toBe('applied');
      expect(open).toMatchObject({ landing: MERGE_SHA });
      expect(accepted).toHaveLength(1);
      expect(queue().unconfirmed_acceptances).toEqual({});
    }
  );

  test('finishes a quick_fix that waits on a deployment nobody confirmed', async () => {
    const { force, queue, beads } = mergedRows({
      rows: [],
      beads: {
        'UI-1': {
          status: 'resolved',
          route: 'quick_fix',
          metadata: { impl_review: `approve:self@${MERGE_SHA}` }
        }
      },
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) }),
      queue: (repo) => ({
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            repo,
            target_base: 'main',
            quickfix_lane: true,
            status: 'waiting',
            cause: 'landing_deploy_wait',
            finished_at: 200,
            head_sha: MERGE_SHA,
            quickfix_landing: {
              cursor: 'repo_operations',
              head_sha: MERGE_SHA,
              reason: null,
              at: 200,
              deploy_wait: {
                bead_id: 'UI-1',
                target_base: 'main',
                merged_sha: MERGE_SHA,
                repo,
                attempt_id: 'UI-1-1',
                operation_id: 'dep',
                state: 'running',
                started_at: 100
              }
            }
          })
        }
      })
    });

    const answer = await force(onOperation('dep'), 'pass');

    expect(answer.outcome).toBe('started');
    await vi.waitFor(() =>
      expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1'])
    );
    expect(beads['UI-1'].status).toBe('closed');
  });

  test('goes on past a job whose outcome nobody knows', async () => {
    const { force, queue, runs } = mergedRows({
      cursor: 'post_merge_jobs',
      jobs: ['move-data.sh'],
      failed: { reason: `post_merge_job_outcome_unknown:${JOB_KEY}` },
      queue: jobQueue(FAILED)
    });

    const answer = await force(onOperation('job'), 'pass');

    expect(answer.outcome).toBe('applied');
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(queue().post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'applied',
      forced: 'pass'
    });
    expect(runs).toEqual([]);
  });
});

describe('forced skip', () => {
  test('finishes the cleanup without the deployment that failed', async () => {
    const { force, queue, runs } = mergedRows({
      failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({ dep: deployment(repo_id, FAILED) })
    });

    const answer = await force(onOperation('dep'), 'skip');

    expect(answer.outcome).toBe('applied');
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(queue().repo_operations.dep.state).toBe('failed');
    expect(runs).toEqual([]);
  });
});

describe('a pass of the verification before the merge', () => {
  test('leaves the merged row its own verification', async () => {
    const { force, queue, runs } = mergedRows({
      declares: ['verify', 'deploy'],
      operations: (repo_id) => ({ pre: verification(repo_id, BEFORE_MERGE) })
    });

    await force({ kind: 'bead', bead_id: 'UI-1', operation_id: 'pre' }, 'pass');

    expect(runs.map((run) => run.kind)).toEqual(['verify']);
    expect(queue().repo_operations.pre.forced_subjects?.['UI-1']).toMatchObject(
      { action: 'pass' }
    );
    expect(
      queue().repo_operations.pre.forced_subjects?.['UI-1'].merged_sha
    ).toBeUndefined();
  });

  test('answers no merged row, whatever commit its mark names', async () => {
    const { att, runs } = mergedRows({
      declares: ['verify', 'deploy'],
      operations: (repo_id) => ({
        pre: verification(repo_id, {
          ...BEFORE_MERGE,
          forced_subjects: {
            'UI-1': {
              request_id: 'forced-before-the-merge',
              action: 'pass',
              actor: SESSION,
              reason: '시험',
              skipped_checks: [],
              at: 300,
              merged_sha: MERGE_SHA
            }
          }
        })
      })
    });

    void att.prActions.resumeRepoOperations();
    await settle();

    expect(runs.map((run) => run.kind)).toEqual(['verify']);
  });
});

describe('a skip of the verification before the merge', () => {
  test.each([
    { target: { kind: 'repo_operation', operation_id: 'ver' } },
    { target: { kind: 'bead', bead_id: 'UI-9', operation_id: 'ver' } },
    { target: { kind: 'bead', bead_id: 'UI-9' } }
  ])('is no operation of $target.kind', async ({ target }) => {
    const { force, queue } = mergedRows({
      operations: (repo_id) => ({ ver: verification(repo_id, FAILED) })
    });
    const before = queue();

    const answer = await force(/** @type {any} */ (target), 'skip');

    expect(answer).toMatchObject({ ok: false, code: 'action_unknown' });
    expect(queue().revision).toBe(before.revision);
  });

  test('stays one after the merge', async () => {
    const { force, queue } = mergedRows({
      operations: (repo_id) => ({
        ver: verification(repo_id, { ...FAILED, verify_stage: 'post_merge' })
      })
    });

    const answer = await force(onOperation('ver'), 'skip');

    expect(answer.outcome).toBe('applied');
    expect(queue().repo_operations.ver.forced_subjects?.['UI-9']).toMatchObject(
      { action: 'skip' }
    );
  });
});

describe('forced fail', () => {
  test('takes away the reserved retry for good', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...FAILED,
          state: 'retry_pending',
          log_path: '/tmp/deploy.log',
          retry: {
            first_failure: FAILED.failure,
            first_fingerprint: 'f',
            first_failed_at: 200,
            consumed_key: null,
            absorbed: null,
            outcome: 'pending',
            blocked_reason: null
          }
        })
      })
    });
    const reserved = made.queue().repo_operations.dep.state;

    const answer = await made.force(onOperation('dep'), 'fail');
    const restarted = made.restart();
    await restarted.att.repoOperationCoordinator.reconcile(made.workspace);
    await restarted.att.prActions.resumeRepoOperations();

    expect(reserved).toBe('retry_pending');
    expect(answer.outcome).toBe('applied');
    expect(restarted.queue().repo_operations.dep).toMatchObject({
      state: 'failed',
      failure: { code: 'forced_fail' },
      forced: { action: 'fail' }
    });
    expect(made.runs).toEqual([]);
  });

  test('ends the recheck of a deployment that waits on a condition', async () => {
    const made = mergedRows({
      failed: { reason: 'condition_wait', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...FAILED,
          finished_at: Date.now() - 60 * 60 * 1000,
          exit_code: 75,
          failure: { ...FAILED.failure, code: 'condition_wait' }
        })
      })
    });

    await made.force(onOperation('dep'), 'fail');
    const restarted = made.restart();
    await restarted.att.scheduler.reconcile(made.workspace);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const { cleanup_failed } = restarted.queue();
    expect(made.runs).toEqual([]);
    expect(cleanup_failed['UI-1']).toMatchObject({
      step: 'repo_operations',
      reason: 'forced_fail',
      deploy_operation_id: 'dep'
    });
    expect(
      cleanupSkip(restarted.queue(), 'UI-1', made.workspace)
    ).toMatchObject({ stage: 'deploy', operation_id: 'dep' });
  });
});

describe('forced run', () => {
  test('deploys past a deployment whose end nobody could confirm', async () => {
    const { force, queue, runs, exit } = mergedRows({
      failed: { reason: 'deployment_unconfirmed', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });

    const answer = await force(onOperation('dep'), 'run');
    await exit(0);

    expect(answer.outcome).toBe('started');
    expect(runs.map((run) => run.kind)).toEqual(['deploy']);
    expect(queue().repo_operations.dep.covered_by).toBe(runs[0].operation_id);
  });

  test('runs once however often the same request is sent', async () => {
    const { force, runs, exit } = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });
    const again = { request_id: 'same-request-1' };

    const first = await force(onOperation('dep'), 'run', again);
    const second = await force(onOperation('dep'), 'run', again);
    await exit(0);
    const third = await force(onOperation('dep'), 'run');

    expect(second).toEqual(first);
    expect(third.outcome).toBe('started');
    expect(runs).toHaveLength(2);
  });

  /**
   * A verification after the merge that nobody confirmed the end of, although
   * its script group is gone.
   *
   * @param {string[]} rows
   */
  const heldVerification = (rows) =>
    mergedRows({
      rows,
      declares: ['verify', 'deploy'],
      operations: (repo_id) => ({
        ver: verification(repo_id, {
          state: 'running',
          started_at: 5_000,
          execution_hold: 'cleanup_unconfirmed',
          hold_reason: 'supervisor_lost',
          subjects: rows.map((bead_id) => ({ bead_id, merged_sha: MERGE_SHA })),
          target_sha: MERGE_SHA,
          verify_head_sha: HEAD_SHA,
          verify_head_shas: [HEAD_SHA],
          verify_stage: 'post_merge'
        })
      })
    });

  test('takes only its own Bead off a held verification when the cleanup runs again', async () => {
    const made = heldVerification(['UI-1', 'UI-2']);
    showEnd(made, 'ver');

    const answer = await made.force(onCleanup('UI-1'), 'run');

    expect(stepsOf(answer)).toContain('detach:repo_operation ver → ok');
    const { ver } = made.queue().repo_operations;
    expect(ver.subjects.map((subject) => subject.bead_id)).toEqual(['UI-2']);
    expect(ver.state).not.toBe('cancelled');
  });

  test('cancels a held verification no other Bead is on when the cleanup runs again', async () => {
    const made = heldVerification(['UI-1']);
    showEnd(made, 'ver');

    await made.force(onCleanup('UI-1'), 'run');

    expect(made.queue().repo_operations.ver.state).toBe('cancelled');
    expect(made.runs.map((run) => run.kind)).toEqual(['verify']);
  });

  test('waits when nobody can say the held verification of a cleanup is over', async () => {
    const made = heldVerification(['UI-1']);

    const answer = await made.force(onCleanup('UI-1'), 'run');

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'ver', unconfirmed: true }
    });
    expect(made.runs).toEqual([]);
  });

  test('runs a named deployment although the workspace turned deployment off', async () => {
    const { force, runs } = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, FAILED) }),
      queue: () => ({ repo_ops_opt_out: { verify: false, deploy: true } })
    });

    const answer = await force(onOperation('dep'), 'run');

    expect(answer.outcome).toBe('started');
    expect(runs.map((run) => run.kind)).toEqual(['deploy']);
  });

  test('deploys for a cleanup whose deployment has no confirmed end', async () => {
    const { force, runs } = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });

    const answer = await force(onCleanup('UI-1'), 'run');

    expect(answer.outcome).toBe('started');
    expect(runs.map((run) => run.kind)).toEqual(['deploy']);
  });

  test.each([
    [
      'took the row over',
      { result: { kind: 'takeover', line: '제가 이어 하겠습니다', at: 100 } }
    ],
    [
      'reserved it for the Worker',
      {
        handoff: {
          line: 'Worker가 이어 갑니다',
          source: 'button',
          reserved_at: 100,
          target: { kind: 'cleanup', identity: 'UI-1' }
        }
      }
    ]
  ])(
    'settles a conversation that %s before it runs the cleanup again',
    async (_name, conversation) => {
      const { force, queue } = mergedRows({
        failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
        operations: (repo_id) => ({ dep: deployment(repo_id, FAILED) }),
        queue: () => ({
          interactive_sessions: {
            'UI-1:resolve': conversationRecord({
              bead_id: 'UI-1',
              conversation: { stop: 'cleanup_failed', ...conversation }
            })
          }
        })
      });
      const [open] = Object.values(queue().interactive_sessions);

      const answer = await force(onCleanup('UI-1'), 'run');

      expect(open.conversation).toMatchObject(conversation);
      expect(stepsOf(answer)).toEqual([
        'confirm:landing UI-1 → ok',
        'clear:conversation_record → ok',
        'run:cleanup UI-1 → ok'
      ]);
      expect(
        queue().interactive_sessions['UI-1:resolve'].settled_at
      ).not.toBeNull();
    }
  );

  test.each([
    ['a cleanup', onCleanup('UI-1'), FAILED, 'run:cleanup UI-1'],
    ['a cleanup', onCleanup('UI-1'), TIMED_OUT, 'run:repo_operation dep'],
    ['a deployment', onOperation('dep'), FAILED, 'run:repo_operation dep']
  ])(
    'does not deploy for %s when the base lost the commit that failed',
    async (_name, target, fields, step) => {
      const { force, queue, runs } = mergedRows({
        failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
        operations: (repo_id) => ({
          dep: deployment(repo_id, { ...fields, target_sha: LATER_SHA })
        })
      });
      const stopped = queue().cleanup_failed['UI-1'];

      const answer = await force(target, 'run');

      expect(answer).toMatchObject({
        outcome: 'failed',
        failure: {
          step,
          reason: expect.stringContaining(
            'deployment_target_not_covering_failed'
          )
        }
      });
      expect(runs).toEqual([]);
      expect(queue().cleanup_failed['UI-1']).toEqual(stopped);
    }
  );

  test('does not deploy when the base lost that commit while the request waited, across a restart', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({
        dep: deployment(repo_id, { ...FAILED, target_sha: LATER_SHA })
      })
    });
    made.repo.tip = LATER_SHA;
    made.repo.lock_held = true;
    const request_id = 'waits-for-the-lock';
    const waited = await made.force(onOperation('dep'), 'run', { request_id });
    const after = made.restart();
    made.repo.tip = MERGE_SHA;
    made.repo.lock_held = false;

    await after.att.repoOperationCoordinator.reconcile(made.workspace);
    await after.handler.drain();

    expect(waited.outcome).toBe('queued');
    expect(made.runs).toEqual([]);
    expect(after.queue().force_requests[request_id]).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'deployment_target_not_covering_failed' }
    });
  });

  test('looks for the commit of the last retry in the base, not of the first run', async () => {
    const { force, runs } = mergedRows({
      failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({
        dep: deployment(repo_id, FAILED),
        'dep-2': deployment(repo_id, {
          ...FAILED,
          retry_of: 'dep',
          requested_at: 300,
          target_sha: LATER_SHA
        })
      })
    });

    const answer = await force(onCleanup('UI-1'), 'run');

    expect(answer.failure).toEqual({
      step: 'run:cleanup UI-1',
      reason: 'repo_operations:deployment_target_not_covering_failed'
    });
    expect(runs).toEqual([]);
  });

  test('deploys the new end of the base when it contains the commit that failed', async () => {
    const { force, runs, repo } = mergedRows({
      failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({ dep: deployment(repo_id, FAILED) })
    });
    repo.tip = LATER_SHA;

    const answer = await force(onCleanup('UI-1'), 'run');

    expect(answer.outcome).toBe('started');
    expect(runs.map((run) => run.target_sha)).toEqual([LATER_SHA]);
  });

  test.each([
    ['', MERGE_SHA],
    [' and the base moved on', LATER_SHA]
  ])(
    'starts nothing for a cleanup whose stopped deployment succeeded since%s',
    async (_name, tip) => {
      const { force, queue, runs, exit, att, repo } = mergedRows();
      await force(onCleanup('UI-1'), 'run');
      await exit(1);
      await vi.waitFor(() => expect(runs).toHaveLength(2));
      await exit(1);
      await vi.waitFor(() =>
        expect(queue().cleanup_failed['UI-1']).toBeDefined()
      );
      await att.repoOperationCoordinator.ensureDeploy({
        target_base: 'main',
        target_sha: MERGE_SHA,
        subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }],
        retry_authorized: true
      });
      await exit(0);
      repo.tip = tip;

      const answer = await force(onCleanup('UI-1'), 'run');

      expect(answer.outcome).toBe('applied');
      expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(runs).toHaveLength(3);
    }
  );

  test('runs a job whose outcome is unknown and finishes the row', async () => {
    const { force, queue, runs, exit } = mergedRows({
      cursor: 'post_merge_jobs',
      jobs: ['move-data.sh'],
      failed: { reason: `post_merge_job_outcome_unknown:${JOB_KEY}` },
      queue: jobQueue(FAILED)
    });

    const answer = await force(onOperation('job'), 'run');
    await exit(0);
    await vi.waitFor(() => expect(queue().done).toHaveLength(1));

    expect(answer.outcome).toBe('started');
    expect(runs.map((run) => run.kind)).toEqual(['job']);
    expect(queue().post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'applied',
      operation_id: runs[0].operation_id
    });
  });

  test('leaves a job that succeeded alone when the cleanup runs again', async () => {
    const { force, queue, runs } = mergedRows({
      cursor: 'post_merge_jobs',
      jobs: ['move-data.sh'],
      queue: jobQueue({ state: 'succeeded', exit_code: 0 }, 'applied')
    });

    const answer = await force(onCleanup('UI-1'), 'run');

    expect(answer.outcome).toBe('applied');
    expect(queue().done).toHaveLength(1);
    expect(runs).toEqual([]);
  });

  test('runs a job that succeeded again when it is asked for by name', async () => {
    const { force, queue, runs, exit } = mergedRows({
      jobs: ['move-data.sh'],
      queue: jobQueue({ state: 'succeeded', exit_code: 0 }, 'applied')
    });

    const answer = await force(onOperation('job'), 'run');
    await exit(0);

    expect(answer.outcome).toBe('started');
    expect(runs.map((run) => run.kind)).toEqual(['job']);
    expect(queue().post_merge_jobs[JOB_KEY].operation_id).toBe(
      runs[0].operation_id
    );
  });
});

describe('a run whose end is not confirmed', () => {
  /** Held, its supervisor gone and a child of its script group still there. */
  const GROUP_ALIVE = {
    state: 'running',
    started_at: 100,
    process_identity: { pid: 600, pgid: 600, started_at: 100 },
    execution_hold: 'cleanup_unconfirmed',
    hold_reason: 'supervisor_lost'
  };
  /** Held, its supervisor gone and nothing that says what became of its script. */
  const NOBODY_KNOWS = {
    ...GROUP_ALIVE,
    timeout_mode: 'progress',
    timeout_ms: 1_000
  };

  test.each([
    { about: 'a deployment', target: 'dep' },
    { about: 'the held verification itself', target: 'ver' }
  ])(
    'keeps $about waiting while a child of the held script lives',
    async ({ target }) => {
      const { force, runs } = mergedRows({
        declares: ['verify', 'deploy'],
        processes: [{ pid: 601, pgid: 600, started_at: 100 }],
        operations: (repo_id) => ({
          dep: deployment(repo_id, FAILED),
          ver: verification(repo_id, GROUP_ALIVE)
        })
      });

      const answer = await force(onOperation(target), 'run');

      expect(answer).toMatchObject({
        outcome: 'queued',
        waiting_for: { operation_id: 'ver' }
      });
      expect(runs).toEqual([]);
    }
  );

  test('keeps a verification waiting behind a held deployment whose child lives', async () => {
    const { force, runs } = mergedRows({
      declares: ['verify', 'deploy'],
      processes: [{ pid: 601, pgid: 600, started_at: 100 }],
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...GROUP_ALIVE,
          execution_hold: 'deployment_unconfirmed'
        }),
        ver: verification(repo_id, FAILED)
      })
    });

    const answer = await force(onOperation('ver'), 'run');

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'dep' }
    });
    expect(runs).toEqual([]);
  });

  test('keeps a verification waiting for its own end until a person settles it', async () => {
    const { force, handler, queue, runs } = mergedRows({
      declares: ['verify', 'deploy'],
      operations: (repo_id) => ({ ver: verification(repo_id, NOBODY_KNOWS) })
    });

    const answer = await force(onOperation('ver'), 'run', {
      request_id: 'waits-for-an-end'
    });
    await handler.drain();
    const before = runs.length;
    const held = queue().repo_operations.ver.execution_hold;
    await force({ kind: 'bead', bead_id: 'UI-9', operation_id: 'ver' }, 'fail');
    await handler.drain();

    expect(answer).toMatchObject({
      outcome: 'queued',
      line: '앞선 작업의 종료가 확인되면 실행',
      waiting_for: { operation_id: 'ver', unconfirmed: true }
    });
    expect([before, held]).toEqual([0, 'cleanup_unconfirmed']);
    expect(runs.map((run) => run.kind)).toEqual(['verify']);
    expect(queue().force_requests['waits-for-an-end'].outcome).toBe('started');
  });

  test('starts no job beside a deployment that may still run', async () => {
    const { force, runs } = mergedRows({
      jobs: ['move-data.sh'],
      queue: (repo_id) => {
        const { repo_operations, post_merge_jobs } = jobQueue(FAILED)(repo_id);
        return {
          repo_operations: {
            ...repo_operations,
            dep: deployment(repo_id, {
              ...TIMED_OUT,
              subjects: [{ bead_id: 'UI-9', merged_sha: MERGE_SHA }]
            })
          },
          post_merge_jobs
        };
      }
    });

    const answer = await force(onOperation('job'), 'run');

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'dep', unconfirmed: true }
    });
    expect(runs).toEqual([]);
  });

  test('keeps a deployment behind a verification the deploy lock says nothing about', async () => {
    const { force, runs } = mergedRows({
      declares: ['verify', 'deploy'],
      operations: (repo_id) => ({
        dep: deployment(repo_id, FAILED),
        ver: verification(repo_id, NOBODY_KNOWS)
      })
    });

    const answer = await force(onOperation('dep'), 'run');

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { own: true }
    });
    expect(runs).toEqual([]);
  });

  test.each([
    { about: 'nothing says what became of its script', processes: [] },
    {
      about: 'only its supervisor could be ended',
      processes: [{ pid: 600, started_at: 100 }]
    }
  ])(
    'cancels no held run when $about, and keeps the next one behind it',
    async ({ processes }) => {
      const { force, queue, runs } = mergedRows({
        declares: ['verify', 'deploy'],
        processes,
        operations: (repo_id) => ({
          dep: deployment(repo_id, FAILED),
          ver: verification(repo_id, NOBODY_KNOWS)
        })
      });

      const cancelled = await force(onOperation('ver'), 'cancel');
      const next = await force(onOperation('dep'), 'run');

      expect(cancelled).toMatchObject({
        outcome: 'failed',
        failure: {
          step: 'cancel:repo_operation ver',
          reason: 'process_unconfirmed'
        }
      });
      expect(queue().repo_operations.ver).toMatchObject({
        state: 'running',
        execution_hold: 'cleanup_unconfirmed'
      });
      expect(next.outcome).toBe('queued');
      expect(runs).toEqual([]);
    }
  );

  test('cancels a held run whose script group is known to be gone', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({ ver: verification(repo_id, NOBODY_KNOWS) })
    });
    showEnd(made, 'ver');

    const answer = await made.force(onOperation('ver'), 'cancel');

    expect(answer.outcome).toBe('applied');
    expect(made.queue().repo_operations.ver.state).toBe('cancelled');
  });

  /** A held verification of UI-9, with a failed deployment to run after it. */
  const clearable = () =>
    mergedRows({
      declares: ['verify', 'deploy'],
      operations: (repo_id) => ({
        dep: deployment(repo_id, FAILED),
        ver: verification(repo_id, NOBODY_KNOWS)
      })
    });
  const UI_9 = { kind: /** @type {const} */ ('bead'), bead_id: 'UI-9' };

  test('keeps the next run behind a held one after its last Bead was cleared, across a restart', async () => {
    const made = clearable();

    const cleared = await made.force(UI_9, 'clear');
    const later = made.restart();
    const next = await later.force(onOperation('dep'), 'run');
    await later.att.repoOperationCoordinator.reconcile(made.workspace);

    expect(cleared.outcome).toBe('applied');
    expect(cleared.steps).toContainEqual(
      expect.objectContaining({
        step: 'detach:repo_operation ver',
        reason: 'operation_verify_unconfirmed'
      })
    );
    expect(cleared.notes).toEqual([
      '종료를 확인하지 못한 작업의 기록은 남아 뒤의 실행을 막습니다'
    ]);
    const { ver } = later.queue().repo_operations;
    expect(ver.subjects.map((subject) => subject.bead_id)).not.toContain(
      'UI-9'
    );
    expect(ver.execution_hold).toBe('cleanup_unconfirmed');
    expect(next.outcome).toBe('queued');
    expect(made.runs).toEqual([]);
  });

  test('cancels a held run without a Bead once its end shows, and starts the next', async () => {
    const made = clearable();
    await made.force(UI_9, 'clear');
    await made.force(onOperation('dep'), 'run');

    showEnd(made, 'ver');
    await made.att.repoOperationCoordinator.reconcile(made.workspace);

    expect(made.queue().repo_operations.ver.state).toBe('cancelled');
    expect(made.runs.map((run) => run.kind)).toEqual(['deploy']);
  });

  test('lets the next run go when a person settles the held one without a Bead', async () => {
    const made = clearable();
    await made.force(UI_9, 'clear');
    await made.force(onOperation('dep'), 'run');

    const settled = await made.force(onOperation('ver'), 'fail');
    await made.att.repoOperationCoordinator.reconcile(made.workspace);

    expect(settled.outcome).toBe('applied');
    expect(made.runs.map((run) => run.kind)).toEqual(['deploy']);
  });

  test('deploys past a held deployment whose last Bead was cleared', async () => {
    const { force, queue, runs, exit } = mergedRows({
      operations: (repo_id) => ({
        dep: deployment(repo_id, FAILED),
        old: deployment(repo_id, {
          ...TIMED_OUT,
          subjects: [{ bead_id: 'UI-9', merged_sha: MERGE_SHA }]
        })
      })
    });
    await force(UI_9, 'clear');
    const kept = queue().repo_operations.old.execution_hold;

    const answer = await force(onOperation('dep'), 'run');
    await exit(0);

    expect(kept).toBe('deployment_unconfirmed');
    expect(answer.outcome).toBe('started');
    expect(queue().repo_operations.old.covered_by).toBe(runs[0].operation_id);
  });

  test('cancels a held run with its last Bead when its end is known', async () => {
    const made = clearable();
    showEnd(made, 'ver');

    const answer = await made.force(UI_9, 'clear');

    expect(answer.outcome).toBe('applied');
    expect(answer.notes ?? []).toEqual([]);
    expect(made.queue().repo_operations.ver.state).toBe('cancelled');
  });
});

describe('a Bead taken off a run that is over', () => {
  const UI_1 = { kind: /** @type {const} */ ('bead'), bead_id: 'UI-1' };

  /** Its process is gone, and nothing says how it ended. */
  const LOST = {
    ...runningAs(600),
    log_path: '/tmp/example/run.log',
    deploy_worktree: '/tmp/example/checkout'
  };
  /** Claimed for a launch long ago, and nothing ever ran. */
  const CLAIMED = { state: 'queued', deploy_launch_requested_at: 100 };
  const OVER = [
    {
      what: 'a verification whose process is gone',
      kind: 'verify',
      left: LOST
    },
    { what: 'a deployment whose process is gone', kind: 'deploy', left: LOST },
    {
      what: 'a deployment claimed and never run',
      kind: 'deploy',
      left: CLAIMED
    }
  ];

  /**
   * One operation on these Beads that is over and that nobody settled.
   *
   * @param {string} kind
   * @param {Record<string, unknown>} left
   * @param {string[]} [bead_ids]
   */
  const unsettled = (kind, left, bead_ids = ['UI-1']) =>
    mergedRows({
      declares: ['verify', 'deploy'],
      operations: (repo_id) => ({
        op: (kind === 'verify' ? verification : deployment)(repo_id, {
          ...left,
          subjects: bead_ids.map((bead_id) => ({
            bead_id,
            merged_sha: MERGE_SHA
          })),
          target_sha: MERGE_SHA
        })
      })
    });

  /** @param {ReturnType<typeof mergedRows>} made */
  async function reconcileTwice(made) {
    await made.att.repoOperationCoordinator.reconcile(made.workspace);
    await made.att.repoOperationCoordinator.reconcile(made.workspace);
  }

  test.each(OVER)(
    'cancels $what with its last Bead',
    async ({ kind, left }) => {
      const made = unsettled(kind, left);

      const answer = await made.force(UI_1, 'clear');
      await reconcileTwice(made);

      expect(made.queue().repo_operations.op).toMatchObject({
        state: 'cancelled',
        cancellation_reason: 'user_request'
      });
      expect(made.runs).toEqual([]);
      expect(answer.steps).toContainEqual({
        step: 'detach:repo_operation op',
        result: 'ok',
        reason: `operation_${kind}_ended`
      });
    }
  );

  test.each(OVER)(
    'keeps $what for the other Bead on it',
    async ({ kind, left }) => {
      const made = unsettled(kind, left, ['UI-1', 'UI-9']);

      await made.force(UI_1, 'clear');
      const { op } = made.queue().repo_operations;
      await reconcileTwice(made);

      expect(op.subjects.map((subject) => subject.bead_id)).toEqual(['UI-9']);
      expect(op.state).toBe(left.state);
      // Only a script that ran has a retry to give the other Bead.
      expect(made.runs.map((run) => run.kind)).toEqual(
        left === LOST ? [kind] : []
      );
    }
  );

  /**
   * A running deployment of UI-1 at {@link MERGE_SHA}. Its launch record also
   * names the script group, as a supervisor's does, unless `names_group` says
   * it was never written.
   *
   * @param {Parameters<typeof mergedRows>[0] & { names_group?: boolean }} [input]
   */
  async function deploying({ names_group = true, ...input } = {}) {
    const made = mergedRows(input);
    const { operation_id } =
      await made.att.repoOperationCoordinator.ensureDeploy({
        target_base: 'main',
        target_sha: MERGE_SHA,
        subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }]
      });
    const file = repoOperationLaunchMarkerPath(
      made.workspace,
      operation_id,
      made.queue().repo_operations[operation_id].attempt_id
    );
    if (names_group) {
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...JSON.parse(fs.readFileSync(file, 'utf8')),
          script_identity: { pid: 90_000, pgid: 90_000, started_at: 5_000 }
        })
      );
    }
    return { made, operation_id };
  }

  test.each([
    {
      what: 'keeps the success of a script nobody had read yet',
      exit_code: 0,
      ended: { state: 'succeeded', exit_code: 0 }
    },
    {
      what: 'cancels a script that failed, without the retry it would get',
      exit_code: 3,
      ended: { state: 'cancelled', exit_code: 3, retry: null }
    },
    {
      what: 'keeps the success of a script cut at its time limit when the service runs its commit',
      exit_code: 124,
      marker: { timed_out: true },
      service_commit: MERGE_SHA,
      ended: { state: 'succeeded' }
    },
    {
      what: 'cancels a script cut at its time limit when the service runs another commit',
      exit_code: 124,
      marker: { timed_out: true },
      service_commit: HEAD_SHA,
      ended: { state: 'cancelled', exit_code: 124 }
    },
    {
      what: 'counts no exit 0 as a success when the checkout is not at its commit',
      exit_code: 0,
      aligned: false,
      ended: { state: 'cancelled', exit_code: 0 }
    }
  ])('$what', async ({ exit_code, marker, service_commit, aligned, ended }) => {
    const { made, operation_id } = await deploying({ service_commit });
    made.leaveExit(exit_code, marker);
    made.repo.aligned = aligned ?? true;

    const answer = await made.force(UI_1, 'clear');
    const cleared = made.queue().repo_operations[operation_id];
    await reconcileTwice(made);

    expect(cleared).toMatchObject(ended);
    expect(answer.outcome).toBe('applied');
    expect(made.runs).toHaveLength(1);
  });

  test.each([
    {
      what: 'its Worker died before it recorded the start',
      left: { state: 'queued' }
    },
    {
      what: 'it reports its progress',
      left: {
        ...LOST,
        timeout_mode: 'progress',
        timeout_ms: 1_000,
        log_path: '/tmp/example/op.log'
      }
    }
  ])('keeps an unread success also when $what', async ({ left }) => {
    const made = unsettled('deploy', left);
    const { attempt_id } = made.queue().repo_operations.op;
    const ran = { target_sha: MERGE_SHA, started_at: 100 };
    const files = {
      [repoOperationLaunchMarkerPath(made.workspace, 'op', attempt_id)]: {
        ...ran,
        pid: 600,
        pgid: 600,
        log_path: '/tmp/example/op.log'
      },
      [repoOperationMarkerPath(made.workspace, 'op', attempt_id)]: {
        ...ran,
        exit_code: 0,
        signal: null,
        finished_at: 200
      }
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(content));
    }

    const answer = await made.force(UI_1, 'clear');

    expect(made.queue().repo_operations.op.state).toBe('succeeded');
    expect(answer.steps).toContainEqual({
      step: 'detach:repo_operation op',
      result: 'ok',
      reason: 'operation_deploy_succeeded'
    });
  });

  test('holds a script whose group nobody saw end in the way of the next', async () => {
    const { made, operation_id } = await deploying({ names_group: false });
    made.leaveExit(124, { timed_out: true, cleanup_unconfirmed: true });

    const answer = await made.force(UI_1, 'clear');

    expect(made.queue().repo_operations[operation_id]).toMatchObject({
      state: 'running',
      execution_hold: 'cleanup_unconfirmed',
      subjects: [{ bead_id: 'manual' }]
    });
    expect(answer.notes).toEqual([
      '종료를 확인하지 못한 작업의 기록은 남아 뒤의 실행을 막습니다'
    ]);
  });

  test('deploys nothing again for a row that was finished meanwhile', async () => {
    const made = unsettled('deploy', LOST);

    const answer = await made.force(
      { kind: 'pr_wait', bead_id: 'UI-1' },
      'settle'
    );
    await reconcileTwice(made);

    expect(made.runs).toEqual([]);
    expect(answer.outcome).toBe('applied');
    expect(made.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(made.queue().repo_operations.op.state).toBe('cancelled');
  });

  test('fails on a link that stays', async () => {
    const made = unsettled('deploy', LOST, ['UI-1', 'UI-9']);
    vi.spyOn(made.store, 'detachRepoOperation').mockReturnValue(
      /** @type {any} */ ({ ok: false, conflict: false })
    );

    const answer = await made.force(UI_1, 'clear');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: {
        step: 'detach:repo_operation op',
        reason: 'repo_operation_link_kept'
      }
    });
    expect(stepsOf(answer)).toEqual(['detach:repo_operation op → failed']);
  });

  test('fails on a link that came back while the Bead was cleared', async () => {
    const made = unsettled('deploy', LOST);
    const { repoOperationCoordinator } = made.att;
    const detach = repoOperationCoordinator.forceDetach;
    vi.spyOn(repoOperationCoordinator, 'forceDetach').mockImplementationOnce(
      async (/** @type {any} */ input) => {
        const detached = await detach(input);
        made.store.ensureRepoOperation(made.workspace, {
          .../** @type {any} */ (deployment(made.workspace)),
          operation_id: 'again'
        });
        return detached;
      }
    );

    const answer = await made.force(UI_1, 'clear');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: {
        step: 'clear:bead_records',
        reason: 'repo_operation_link_kept'
      }
    });
  });

  test('stands behind a deployment that started while the Bead was cleared', async () => {
    const made = mergedRows({
      processes: [{ pid: 600, started_at: 100 }],
      operations: (repo_id) => ({
        op: deployment(repo_id, { deploy_launch_requested_at: undefined })
      }),
      queue: () => ({
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'paused'
          })
        }
      })
    });
    const { scheduler } = made.att;
    const end = scheduler.forceEnd;
    vi.spyOn(scheduler, 'forceEnd').mockImplementationOnce(
      async (/** @type {string} */ workspace, /** @type {string} */ id) => {
        const ended = await end(workspace, id);
        made.store.startRepoOperation(workspace, {
          operation_id: 'op',
          attempt_id: made.queue().repo_operations.op.attempt_id,
          process_identity: { pid: 600, pgid: 600, started_at: 100 },
          log_path: '/tmp/example/run.log'
        });
        return ended;
      }
    );

    const answer = await made.force(UI_1, 'clear');

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'op' }
    });
    expect(made.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
  });
});

describe('a deployment asked for in the settings', () => {
  /** @param {any} made */
  async function askInSettings(made) {
    const { repoOperationCoordinator } = made.att;
    const asked = await repoOperationCoordinator.requestManualDeploy({
      placement: 'normal',
      request_id: 'settings-request-1'
    });
    await repoOperationCoordinator.reconcile(made.workspace);
    return asked;
  }

  test('deploys past a deployment whose end nobody could confirm', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });

    const asked = await askInSettings(made);
    const launched = made.runs.map((run) => run.kind);
    await made.exit(0);

    expect(asked.ok).toBe(true);
    expect(launched).toEqual(['deploy']);
    expect(made.queue().repo_operations.dep.covered_by).toBe(
      made.runs[0].operation_id
    );
  });

  test('waits for the deploy lock before it does', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });
    made.repo.lock_held = true;

    await askInSettings(made);

    expect(made.runs).toEqual([]);
  });

  test('waits while a child of the held deployment lives', async () => {
    const made = mergedRows({
      processes: [{ pid: 601, pgid: 600, started_at: 100 }],
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...TIMED_OUT,
          process_identity: { pid: 600, pgid: 600, started_at: 100 }
        })
      })
    });

    await askInSettings(made);

    expect(made.runs).toEqual([]);
  });

  test('changes nothing for a deployment that starts by itself', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });
    made.repo.tip = LATER_SHA;

    await made.att.repoOperationCoordinator.ensureDeploy({
      target_base: 'main',
      target_sha: LATER_SHA,
      subjects: [{ bead_id: 'UI-2', merged_sha: LATER_SHA }]
    });
    await made.att.repoOperationCoordinator.reconcile(made.workspace);

    expect(made.runs).toEqual([]);
  });
});

describe('a job run a restart cut off', () => {
  const REQUEST = {
    request_id: 'job-run-cut-off',
    target: onOperation('job'),
    action: 'run',
    actor: SESSION,
    reason: '시험'
  };

  /**
   * The failed job, the record a forced run made for it, and the request that
   * was still open when the server stopped.
   *
   * @param {{ linked: boolean, started?: boolean }} at - Whether the ledger
   * already names the new record, and whether its script had started.
   */
  function cutOff({ linked, started = false }) {
    const parsed = /** @type {any} */ (
      parseForceRequest(REQUEST, 'rest', { runningSessions: () => [] })
    );
    return mergedRows({
      cursor: 'post_merge_jobs',
      jobs: ['move-data.sh'],
      queue: (repo_id) => {
        const { repo_operations, post_merge_jobs } = jobQueue(
          linked ? { ...FAILED, superseded_by: 'again' } : FAILED
        )(repo_id);
        return {
          repo_operations: {
            ...repo_operations,
            again: {
              ...repo_operations.job,
              superseded_by: null,
              attempt_id: 'operation-attempt-2',
              force_request: REQUEST.request_id,
              ...(started
                ? { ...FAILED, started_at: 300 }
                : {
                    state: 'queued',
                    started_at: null,
                    finished_at: null,
                    exit_code: null,
                    failure: null
                  })
            }
          },
          post_merge_jobs: {
            [JOB_KEY]: {
              ...post_merge_jobs[JOB_KEY],
              operation_id: linked ? 'again' : 'job'
            }
          },
          force_requests: {
            [REQUEST.request_id]: {
              ...parsed.request,
              bead_id: null,
              at: 100,
              state: 'running',
              steps: [],
              skipped_checks: []
            }
          }
        };
      }
    });
  }

  test.each([
    { linked: false, when: 'before the ledger named it' },
    { linked: true, when: 'before its script started' }
  ])('goes on when it was cut $when', async ({ linked }) => {
    const made = cutOff({ linked });
    await made.att.repoOperationCoordinator.reconcile(made.workspace);

    const answer = await made.force(REQUEST.target, 'run', {
      request_id: REQUEST.request_id
    });

    expect(answer.outcome).toBe('started');
    expect(made.runs.map((run) => run.kind)).toEqual(['job']);
    expect(made.queue().post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'intent',
      operation_id: made.runs[0].operation_id
    });
  });

  test('does not run again a job that had started', async () => {
    const made = cutOff({ linked: true, started: true });

    const answer = await made.force(REQUEST.target, 'run', {
      request_id: REQUEST.request_id
    });

    expect(answer.outcome).toBe('started');
    expect(made.runs).toEqual([]);
  });
});

test('closes no job for the next Bead on a success a patch wrote', async () => {
  const made = mergedRows({
    rows: ['UI-2'],
    cursor: 'post_merge_jobs',
    jobs: ['move-data.sh'],
    queue: jobQueue(FAILED)
  });
  await made.force({ kind: 'queue' }, 'patch', {
    path: ['repo_operations', 'job', 'state'],
    value: 'succeeded'
  });

  const answer = await made.force(onCleanup('UI-2'), 'run');

  expect(answer.failure?.reason).toContain('post_merge_job_outcome_unknown');
  expect(made.queue().post_merge_jobs[JOB_KEY].state).toBe('intent');
  expect(made.queue().done).toEqual([]);
});

describe('a forced cleanup without a confirmed landing', () => {
  const failedDeploy = {
    failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
    operations: (/** @type {string} */ repo_id) => ({
      dep: deployment(repo_id, FAILED)
    })
  };
  const failedVerify = {
    declares: /** @type {('verify'|'deploy')[]} */ (['verify', 'deploy']),
    failed: { reason: 'script_failed', verify_operation_id: 'ver' },
    operations: (/** @type {string} */ repo_id) => ({
      ver: verification(repo_id, {
        ...FAILED,
        subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }],
        target_sha: MERGE_SHA,
        verify_head_sha: HEAD_SHA,
        verify_head_shas: [HEAD_SHA],
        verify_stage: 'post_merge'
      })
    })
  };
  const failedJob = {
    cursor: 'post_merge_jobs',
    jobs: ['move-data.sh'],
    failed: { reason: 'script_failed' },
    queue: jobQueue(FAILED)
  };
  const ONLY_UI_1 = {
    kind: /** @type {const} */ ('bead'),
    bead_id: 'UI-1',
    operation_id: 'dep'
  };

  /** @param {Parameters<typeof mergedRows>[0]} input */
  function observed(input) {
    const made = mergedRows(input);
    return {
      ...made,
      remove: vi.spyOn(made.att.worktree, 'removeCompleted')
    };
  }

  test.each([
    ['[배포 없이 정리]', failedDeploy, ONLY_UI_1, 'skip'],
    ['a passed deployment', failedDeploy, onOperation('dep'), 'pass'],
    ['a passed verification', failedVerify, onOperation('ver'), 'pass'],
    ['a skipped job', failedJob, onOperation('job'), 'skip'],
    ['a cleanup run again', failedDeploy, onCleanup('UI-1'), 'run'],
    [
      'a branch cleanup run again',
      { cursor: 'branch_cleanup', failed: { reason: 'script_failed' } },
      onCleanup('UI-1'),
      'run'
    ],
    ['a cleanup left out', failedDeploy, onCleanup('UI-1'), 'skip']
  ])(
    'cleans nothing up after %s while the PR is open',
    async (_name, input, target, action) => {
      const { force, queue, beads, runs, remove } = observed({
        ...input,
        prs: { 7: { head_ref: 'UI-1' } }
      });

      const answer = await force(target, action);

      expect(answer).toMatchObject({
        outcome: 'failed',
        failure: {
          step: expect.stringMatching(/^confirm:landing/),
          reason: 'pr_not_merged'
        }
      });
      expect(remove).not.toHaveBeenCalled();
      expect(runs).toEqual([]);
      expect(beads['UI-1'].status).toBe('resolved');
      expect(queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
    }
  );

  test('leaves no result behind that would clean up after a restart', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) }),
      prs: { 7: { head_ref: 'UI-1' } }
    });

    const answer = await made.force(onOperation('dep'), 'pass');
    const after = made.restart();
    const remove = vi.spyOn(after.att.worktree, 'removeCompleted');
    await after.att.prActions.resumeRepoOperations();

    expect(stepsOf(answer)).toEqual(['confirm:landing UI-1 → failed']);
    expect(after.queue().repo_operations.dep.forced_subjects).toBeUndefined();
    expect(remove).not.toHaveBeenCalled();
    expect(after.queue().pr_wait.map((row) => row.bead_id)).toEqual(['UI-1']);
  });

  test.each(['run', 'skip'])(
    'gives nothing up for a cleanup %s it cannot confirm',
    async (action) => {
      const { force, queue } = observed({
        ...failedDeploy,
        prs: { 7: { head_ref: 'UI-1' } },
        queue: () => ({
          attempts: {
            'UI-1-1': attemptRecord({
              attempt_id: 'UI-1-1',
              bead_id: 'UI-1',
              status: 'paused'
            })
          },
          interactive_sessions: {
            'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
          }
        })
      });

      const answer = await force(onCleanup('UI-1'), action);

      expect(answer.steps).toHaveLength(1);
      expect(queue().attempts['UI-1-1'].status).toBe('paused');
      expect(
        queue().interactive_sessions['UI-1:resolve'].settled_at
      ).toBeNull();
    }
  );

  test('says the merge commit is not on the remote base', async () => {
    const { force, repo, remove } = observed(failedDeploy);
    repo.tip = HEAD_SHA;

    const answer = await force(ONLY_UI_1, 'skip');

    expect(answer.failure).toEqual({
      step: 'confirm:landing UI-1',
      reason: 'not_in_base'
    });
    expect(remove).not.toHaveBeenCalled();
  });

  test('says why GitHub could not be read', async () => {
    const { force, remove } = observed({ ...failedDeploy, prs: {} });

    const answer = await force(ONLY_UI_1, 'skip');

    expect(answer.failure).toEqual({
      step: 'confirm:landing UI-1',
      reason: 'pr_read_failed:gh_failed'
    });
    expect(remove).not.toHaveBeenCalled();
  });

  /**
   * The merged row of `failedDeploy` or a later step, recording `merge_sha`
   * instead of the commit GitHub names.
   *
   * @param {string|undefined} merge_sha
   * @param {string} [cleanup_cursor]
   */
  const recording =
    (merge_sha, cleanup_cursor = 'repo_operations') =>
    () => ({
      pr_wait: [
        {
          bead_id: 'UI-1',
          added_at: 1,
          pr_url: 'https://github.com/example/repo/pull/7',
          head_ref: 'UI-1',
          merge_sha,
          cleanup_cursor,
          cleanup_target_sha: MERGE_SHA,
          cleanup_head_sha: HEAD_SHA
        }
      ]
    });
  const atBranches = {
    cursor: 'branch_cleanup',
    failed: { reason: 'script_failed' }
  };
  const UPDATED = {
    step: 'update:merge_sha UI-1',
    result: 'ok',
    reason: MERGE_SHA
  };

  test.each(
    [
      ['no merge commit', undefined],
      ['another merge commit', HEAD_SHA]
    ].flatMap(([recorded, merge_sha]) => [
      [
        recorded,
        '[배포 없이 정리]',
        merge_sha,
        failedDeploy,
        ONLY_UI_1,
        'skip'
      ],
      [
        recorded,
        'a passed deployment',
        merge_sha,
        failedDeploy,
        onOperation('dep'),
        'pass'
      ],
      [
        recorded,
        'a cleanup run again',
        merge_sha,
        atBranches,
        onCleanup('UI-1'),
        'run'
      ],
      [
        recorded,
        'a cleanup left out',
        merge_sha,
        atBranches,
        onCleanup('UI-1'),
        'skip'
      ]
    ])
  )(
    'corrects a row that recorded %s and finishes %s',
    async (_recorded, _what, merge_sha, input, target, action) => {
      const { force, queue, beads, runs } = observed({
        .../** @type {typeof failedDeploy} */ (input),
        queue: recording(
          /** @type {string|undefined} */ (merge_sha),
          input === atBranches ? 'branch_cleanup' : 'repo_operations'
        )
      });

      const answer = await force(
        /** @type {typeof ONLY_UI_1} */ (target),
        /** @type {string} */ (action)
      );

      expect(answer.outcome).toBe('applied');
      expect(answer.steps[0]).toEqual(UPDATED);
      expect(answer.steps[1]).toMatchObject({
        step: expect.stringMatching(/^confirm:landing/),
        result: 'ok'
      });
      expect(queue().done[0]).toMatchObject({
        bead_id: 'UI-1',
        merge_sha: MERGE_SHA
      });
      expect(beads['UI-1'].status).toBe('closed');
      expect(runs).toEqual([]);
    }
  );

  test('cleans nothing up when the corrected merge commit is not on the remote base', async () => {
    const { force, queue, repo, remove } = observed({
      ...failedDeploy,
      queue: recording(undefined)
    });
    repo.tip = HEAD_SHA;

    const answer = await force(ONLY_UI_1, 'skip');

    expect(answer.steps).toEqual([
      UPDATED,
      {
        step: 'confirm:landing UI-1',
        result: 'failed',
        reason: 'not_in_base'
      }
    ]);
    expect(answer.outcome).toBe('failed');
    expect(remove).not.toHaveBeenCalled();
    expect(queue().pr_wait.map((row) => row.merge_sha)).toEqual([MERGE_SHA]);
  });

  test('corrects nothing while GitHub does not call the PR merged', async () => {
    const { force, queue, remove } = observed({
      ...failedDeploy,
      queue: recording(HEAD_SHA),
      prs: { 7: { head_ref: 'UI-1' } }
    });

    const answer = await force(ONLY_UI_1, 'skip');

    expect(stepsOf(answer)).toEqual(['confirm:landing UI-1 → failed']);
    expect(remove).not.toHaveBeenCalled();
    expect(queue().pr_wait.map((row) => row.merge_sha)).toEqual([HEAD_SHA]);
  });
});

/** One merged row that recorded {@link HEAD_SHA}; GitHub names another. */
const RECORDED_WRONG = {
  pr_wait: [
    {
      bead_id: 'UI-1',
      added_at: 1,
      pr_url: 'https://github.com/example/repo/pull/7',
      head_ref: 'UI-1',
      merge_sha: HEAD_SHA,
      cleanup_cursor: 'repo_operations',
      cleanup_target_sha: MERGE_SHA,
      cleanup_head_sha: HEAD_SHA
    }
  ]
};

/**
 * Let a deployment of `target_sha` linked to UI-1 by {@link HEAD_SHA} run and
 * fail for good, so its id is the one the coordinator gives it.
 *
 * @param {ReturnType<typeof mergedRows>} made
 * @param {string} target_sha
 * @returns {Promise<string>}
 */
async function failedDeployment(made, target_sha) {
  const { ensureDeploy, reconcile } = made.att.repoOperationCoordinator;
  const { operation_id } = await ensureDeploy({
    target_base: 'main',
    target_sha,
    subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }]
  });
  await made.exit(1);
  await reconcile(made.workspace);
  await made.exit(1);
  expect(made.queue().repo_operations[operation_id].state).toBe('failed');
  return operation_id;
}

describe('a result forced for a row that recorded another merge commit', () => {
  test.each(
    /** @type {const} */ (['pass', 'skip']).flatMap((action) => [
      {
        action,
        what: 'the base moved on',
        target_sha: MERGE_SHA,
        tip: LATER_SHA
      },
      {
        action,
        what: 'the deployment does not hold the merge',
        target_sha: HEAD_SHA,
        tip: MERGE_SHA
      },
      {
        action,
        what: 'the base stands where it was',
        target_sha: MERGE_SHA,
        tip: MERGE_SHA
      }
    ])
  )(
    'deploys nothing after a $action when $what',
    async ({ action, target_sha, tip }) => {
      const made = mergedRows({ queue: () => RECORDED_WRONG });
      made.repo.tip = target_sha;
      const operation_id = await failedDeployment(made, target_sha);
      made.repo.tip = tip;
      const before = made.runs.length;

      const answer = await made.force(onOperation(operation_id), action);

      expect(made.runs).toHaveLength(before);
      expect(answer.outcome).toBe('applied');
      expect(made.beads['UI-1'].status).toBe('closed');
    }
  );

  test.each([
    { action: 'pass', left: FAILED, how: 'failed' },
    { action: 'skip', left: FAILED, how: 'failed' },
    { action: 'pass', left: SUCCEEDED, how: 'succeeded' }
  ])(
    'goes on to the deployment, not to another verification, after a $action of one that $how',
    async ({ action, left }) => {
      const { force, runs } = mergedRows({
        declares: ['verify', 'deploy'],
        queue: (repo_id) => ({
          ...RECORDED_WRONG,
          repo_operations: {
            ver: verification(repo_id, {
              ...left,
              subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }],
              target_sha: HEAD_SHA,
              verify_head_sha: HEAD_SHA,
              verify_head_shas: [HEAD_SHA],
              verify_stage: 'post_merge'
            })
          }
        })
      });

      const answer = await force(onOperation('ver'), action);

      expect(runs.map((run) => run.kind)).toEqual(['deploy']);
      expect(answer.outcome).toBe('started');
    }
  );

  test.each(['pass', 'skip'])(
    'closes on the real success of a deployment that holds the merge after a %s, although the base moved on',
    async (action) => {
      const made = mergedRows({ queue: () => RECORDED_WRONG });
      const { operation_id } =
        await made.att.repoOperationCoordinator.ensureDeploy({
          target_base: 'main',
          target_sha: MERGE_SHA,
          subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }]
        });
      await made.exit(0);
      made.repo.tip = LATER_SHA;

      const answer = await made.force(onOperation(operation_id), action);

      expect(made.runs).toHaveLength(1);
      expect(answer.outcome).toBe('applied');
      expect(made.beads['UI-1'].status).toBe('closed');
      // A real success needs no mark, which would keep a shared acceptance open.
      expect(
        made.queue().repo_operations[operation_id].forced_subjects
      ).toBeUndefined();
    }
  );

  test('goes on with the cleanup when nobody can say that the deployment holds the merge', async () => {
    const made = mergedRows({
      queue: (repo_id) => ({
        ...RECORDED_WRONG,
        repo_operations: {
          dep: deployment(repo_id, {
            ...SUCCEEDED,
            subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }]
          })
        }
      }),
      prs: {
        7: {
          state: 'MERGED',
          merge_sha: HEAD_SHA,
          merged_sha: HEAD_SHA,
          head_ref: 'UI-1'
        }
      },
      git: (args) =>
        args[0] === 'merge-base' &&
        args.at(-2) === HEAD_SHA &&
        args.at(-1) === MERGE_SHA
          ? { code: 128, stdout: '', stderr: 'bad object' }
          : null
    });
    made.repo.tip = LATER_SHA;

    const answer = await made.force(onOperation('dep'), 'pass');

    expect(answer.outcome).toBe('started');
    expect(made.runs.map((run) => run.target_sha)).toEqual([LATER_SHA]);
  });

  test('records no other deployment when it is cut off before the result is written', async () => {
    const made = mergedRows({
      queue: (repo_id) => ({
        ...RECORDED_WRONG,
        repo_operations: {
          dep: deployment(repo_id, {
            ...TIMED_OUT,
            subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }]
          })
        }
      })
    });
    made.repo.tip = LATER_SHA;
    const write = vi
      .spyOn(made.att.repoOperationCoordinator, 'forceResult')
      .mockReturnValue(new Promise(() => {}));
    void made.force(onOperation('dep'), 'pass');
    await vi.waitFor(() => expect(write).toHaveBeenCalled());

    const after = made.restart();
    void after.att.prActions.resumeRepoOperations();
    await settle();

    expect(Object.keys(after.queue().repo_operations)).toEqual(['dep']);
    expect(after.queue().pr_wait[0].merge_sha).toBe(MERGE_SHA);
    expect(made.runs).toEqual([]);
  });

  test.each([
    { what: 'holds the merge', target_sha: MERGE_SHA, tip: LATER_SHA },
    { what: 'does not hold the merge', target_sha: HEAD_SHA, tip: MERGE_SHA }
  ])(
    'deploys nothing when it is cut off after the result of a deployment that $what',
    async ({ target_sha, tip }) => {
      const made = mergedRows({ queue: () => RECORDED_WRONG });
      made.repo.tip = target_sha;
      const operation_id = await failedDeployment(made, target_sha);
      made.repo.tip = tip;
      const before = made.runs.length;
      const clean = vi
        .spyOn(made.att.prActions, 'forceCleanup')
        .mockReturnValue(new Promise(() => {}));
      void made.force(onOperation(operation_id), 'pass');
      await vi.waitFor(() => expect(clean).toHaveBeenCalled());

      const after = made.restart();
      void after.att.prActions.resumeRepoOperations();
      await settle();

      expect(made.runs).toHaveLength(before);
      expect(after.queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(made.beads['UI-1'].status).toBe('closed');
    }
  );

  test('counts on no success of a deployment that does not hold the merge', async () => {
    const both = ['UI-1', 'UI-2'].map((bead_id) => ({
      bead_id,
      merged_sha: HEAD_SHA
    }));
    const made = mergedRows({
      queue: (repo_id) => ({
        ...RECORDED_WRONG,
        repo_operations: {
          dep: deployment(repo_id, {
            ...TIMED_OUT,
            subjects: both,
            effective_base_sha: HEAD_SHA,
            target_sha: HEAD_SHA
          })
        }
      })
    });
    const write = vi
      .spyOn(made.att.repoOperationCoordinator, 'forceResult')
      .mockReturnValue(new Promise(() => {}));
    void made.force(onOperation('dep'), 'pass');
    await vi.waitFor(() => expect(write).toHaveBeenCalled());

    const after = made.restart();
    after.store.settleRepoOperation(made.workspace, {
      operation_id: 'dep',
      attempt_id: after.queue().repo_operations.dep.attempt_id,
      exit_code: 0,
      signal: null
    });
    void after.att.prActions.resumeRepoOperations();
    await settle();

    expect(after.queue().pr_wait[0].merge_sha).toBe(MERGE_SHA);
    expect(after.queue().repo_operations.dep).toMatchObject({
      state: 'succeeded',
      subjects: both
    });
    expect(made.runs.map((run) => run.target_sha)).toEqual([MERGE_SHA]);
    expect(after.queue().done).toEqual([]);
  });
});

describe('a result forced for an earlier PR of the Bead', () => {
  /** What a person let the Bead's first PR, merged as {@link HEAD_SHA}, pass. */
  const FORCED_BEFORE = {
    'UI-1': {
      request_id: 'forced-for-the-first-pr',
      action: 'pass',
      actor: SESSION,
      reason: '시험',
      skipped_checks: [],
      at: 300,
      merged_sha: HEAD_SHA
    }
  };

  /**
   * The Bead is taken up again and delivers PR #8, merged as `merge_sha`, whose
   * cleanup stands at `cursor` when the server starts again.
   *
   * @param {ReturnType<typeof mergedRows>} made
   * @param {{ merge_sha: string, cursor?: string }} next
   */
  function deliverAgain(made, { merge_sha, cursor = 'repo_operations' }) {
    const pr_url = 'https://github.com/example/repo/pull/8';
    Object.assign(made.beads['UI-1'], {
      status: 'resolved',
      metadata: { pr_url }
    });
    const file = queueFilePath(made.workspace);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...saved,
        done: [],
        pr_wait: [
          {
            ...RECORDED_WRONG.pr_wait[0],
            pr_url,
            merge_sha,
            cleanup_cursor: cursor
          }
        ]
      })
    );
    return made.restart();
  }

  test('does not let the next PR pass on the deployment both use', async () => {
    const made = mergedRows({
      queue: () => RECORDED_WRONG,
      prs: {
        7: {
          state: 'MERGED',
          merge_sha: HEAD_SHA,
          merged_sha: HEAD_SHA,
          head_ref: 'UI-1'
        },
        8: { ...MERGED_PR, head_ref: 'UI-1' }
      }
    });
    const operation_id = await failedDeployment(made, MERGE_SHA);
    await made.force(onOperation(operation_id), 'pass');
    const first = made.beads['UI-1'].status;
    const before = made.runs.length;

    const after = deliverAgain(made, { merge_sha: MERGE_SHA });
    await after.att.prActions.resumeRepoOperations();
    const stopped = after.queue().cleanup_failed['UI-1'];
    const status = made.beads['UI-1'].status;
    const started = made.runs.length;
    const again = await after.force(onCleanup('UI-1'), 'run');

    expect(first).toBe('closed');
    expect(status).toBe('resolved');
    expect(stopped).toMatchObject({
      step: 'repo_operations',
      reason: 'script_failed',
      deploy_operation_id: operation_id
    });
    expect(started).toBe(before);
    expect(again.outcome).toBe('started');
    expect(made.runs).toHaveLength(before + 1);
  });

  test('leaves the next PR a deployment of its own', async () => {
    const made = mergedRows({
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...FAILED,
          subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }],
          target_sha: HEAD_SHA,
          forced_subjects: FORCED_BEFORE
        })
      })
    });

    void made.att.prActions.resumeRepoOperations();
    await settle();

    expect(made.runs.map((run) => run.target_sha)).toEqual([MERGE_SHA]);
    expect(made.beads['UI-1'].status).toBe('resolved');
  });

  test('ends no recheck of a deployment the next PR waits on', async () => {
    const made = mergedRows({
      failed: { reason: 'condition_wait', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...FAILED,
          subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }],
          finished_at: Date.now() - 60 * 60 * 1000,
          exit_code: 75,
          failure: { ...FAILED.failure, code: 'condition_wait' },
          forced_subjects: FORCED_BEFORE
        })
      })
    });

    await made.att.scheduler.reconcile(made.workspace);

    await vi.waitFor(() =>
      expect(made.runs.map((run) => run.kind)).toEqual(['deploy'])
    );
  });

  test('goes past no job of the next PR', async () => {
    const made = mergedRows({
      cursor: 'post_merge_jobs',
      jobs: ['move-data.sh'],
      queue: jobQueue({
        ...FAILED,
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }],
        forced_subjects: FORCED_BEFORE
      })
    });

    await made.att.prActions.resumeRepoOperations();

    expect(made.beads['UI-1'].status).toBe('resolved');
    expect(made.queue().cleanup_failed['UI-1'].reason).toBe(
      `post_merge_job_outcome_unknown:${JOB_KEY}`
    );
  });

  describe('on a job whose ledger that result closed', () => {
    const NEXT = { merge_sha: LATER_SHA, cursor: 'post_merge_jobs' };

    /**
     * A failed job a person let the first PR pass, by a real request, and the
     * next PR of the Bead whose tree carries the same file.
     *
     * @param {Record<string, unknown>} [job]
     */
    async function passedBefore(job = FAILED) {
      const made = mergedRows({
        cursor: 'post_merge_jobs',
        jobs: ['move-data.sh'],
        failed: { reason: `post_merge_job_outcome_unknown:${JOB_KEY}` },
        prs: {
          7: { ...MERGED_PR, head_ref: 'UI-1' },
          8: {
            state: 'MERGED',
            merge_sha: LATER_SHA,
            merged_sha: LATER_SHA,
            head_ref: 'UI-1'
          }
        },
        queue: jobQueue(job)
      });
      await made.force(onOperation('job'), 'pass');
      const passed = {
        status: made.beads['UI-1'].status,
        ledger: made.queue().post_merge_jobs[JOB_KEY]
      };
      made.repo.tip = LATER_SHA;
      return { made, passed, after: deliverAgain(made, NEXT) };
    }

    test('stops the next PR on what the job really did', async () => {
      const { made, passed, after } = await passedBefore();

      await after.att.prActions.resumeRepoOperations();

      expect(passed).toMatchObject({
        status: 'closed',
        ledger: { state: 'applied', forced: 'pass' }
      });
      expect(made.beads['UI-1'].status).toBe('resolved');
      expect(after.queue().cleanup_failed['UI-1']).toMatchObject({
        step: 'post_merge_jobs',
        reason: `post_merge_job_outcome_unknown:${JOB_KEY}`
      });
      expect(made.runs).toEqual([]);
    });

    test.each(['pass', 'skip'])(
      'lets the next PR go on with a %s of its own',
      async (action) => {
        const { made, after } = await passedBefore();
        await after.att.prActions.resumeRepoOperations();

        const answer = await after.force(onOperation('job'), action);

        expect(answer.outcome).toBe('applied');
        expect(made.beads['UI-1'].status).toBe('closed');
        expect(made.runs).toEqual([]);
      }
    );

    test.each([
      { what: 'the job', target: onOperation('job') },
      { what: 'the cleanup', target: onCleanup('UI-1') }
    ])(
      'runs the job for the next PR when $what is asked to run again',
      async ({ target }) => {
        const { made, after } = await passedBefore();
        await after.att.prActions.resumeRepoOperations();

        const answer = await after.force(target, 'run');
        made.leaveExit(0);

        expect(answer.outcome).toBe('started');
        expect(made.runs.map((run) => run.kind)).toEqual(['job']);
        await vi.waitFor(() =>
          expect(made.beads['UI-1'].status).toBe('closed')
        );
        const ledger = after.queue().post_merge_jobs[JOB_KEY];
        expect(ledger).toMatchObject({
          state: 'applied',
          operation_id: made.runs[0].operation_id
        });
        expect(ledger.forced).toBeUndefined();
      }
    );

    test('runs a job for the next PR that never ran', async () => {
      const { made, after } = await passedBefore({
        ...FAILED,
        started_at: null
      });

      void after.att.prActions.resumeRepoOperations();

      await vi.waitFor(() =>
        expect(made.runs.map((run) => run.kind)).toEqual(['job'])
      );
    });

    test.each([
      {
        what: 'a job that really succeeded',
        bead_id: 'UI-1',
        job: SUCCEEDED,
        ledger: {}
      },
      {
        what: 'a result that names no merge',
        bead_id: 'UI-1',
        job: {
          ...FAILED,
          forced_subjects: {
            'UI-1': { ...FORCED_BEFORE['UI-1'], merged_sha: undefined }
          }
        },
        ledger: { forced: 'pass' }
      },
      {
        what: 'a result forced for another Bead',
        bead_id: 'UI-2',
        job: { ...FAILED, forced_subjects: FORCED_BEFORE },
        ledger: { forced: 'pass' }
      }
    ])('stays applied after $what', async ({ bead_id, job, ledger }) => {
      const made = mergedRows({
        rows: [bead_id],
        cursor: 'post_merge_jobs',
        jobs: ['move-data.sh'],
        queue: (repo_id) => {
          const seeded = jobQueue(job, 'applied')(repo_id);
          return {
            ...seeded,
            post_merge_jobs: {
              [JOB_KEY]: { ...seeded.post_merge_jobs[JOB_KEY], ...ledger }
            }
          };
        }
      });

      await made.att.prActions.resumeRepoOperations();

      expect(made.beads[bead_id].status).toBe('closed');
      expect(made.runs).toEqual([]);
    });
  });

  test('closes the next PR on no shared acceptance left open', async () => {
    vi.spyOn(sharedFinish, 'finishSharedSpec').mockRejectedValue(
      new Error('shared_spec_result')
    );
    const made = mergedRows({
      cursor: 'parent_close',
      operations: (repo_id) => ({
        dep: deployment(repo_id, {
          ...FAILED,
          subjects: [{ bead_id: 'UI-1', merged_sha: HEAD_SHA }],
          forced_subjects: FORCED_BEFORE
        })
      })
    });
    made.beads['UI-1'].metadata.shared_spec = { version: 1 };

    await made.att.prActions.resumeRepoOperations();

    expect(made.queue().unconfirmed_acceptances).toEqual({});
    expect(made.queue().cleanup_failed['UI-1']).toMatchObject({
      step: 'parent_close',
      reason: 'shared_spec_result'
    });
  });
});

describe('forced cleanup where deployment is turned off', () => {
  const OPTED_OUT = () => ({
    repo_ops_opt_out: { verify: false, deploy: true }
  });
  const UNDEPLOYED = {
    step: 'run:deploy UI-1',
    result: 'skipped',
    reason: 'deploy_opted_out'
  };

  test.each([
    ['failed', FAILED, 'script_failed'],
    ['has no confirmed end', TIMED_OUT, 'deployment_unconfirmed']
  ])(
    'finishes without deploying when the deployment %s, and says so',
    async (_name, fields, reason) => {
      const { force, queue, runs } = mergedRows({
        failed: { reason, deploy_operation_id: 'dep' },
        operations: (repo_id) => ({ dep: deployment(repo_id, fields) }),
        queue: OPTED_OUT
      });

      const answer = await force(onCleanup('UI-1'), 'run');

      expect(runs).toEqual([]);
      expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
      expect(answer.steps).toEqual([
        { step: 'confirm:landing UI-1', result: 'ok' },
        UNDEPLOYED,
        { step: 'run:cleanup UI-1', result: 'ok' }
      ]);
      expect(answer.skipped_checks).toContain('deploy_opted_out');
      expect(answer.line).toBe(
        '정리를 마쳤습니다 · 배포를 꺼 둔 저장소라 배포하지 않았습니다'
      );
    }
  );

  test('writes the same to the history', async () => {
    const { force, att } = mergedRows({
      failed: { reason: 'script_failed', deploy_operation_id: 'dep' },
      operations: (repo_id) => ({ dep: deployment(repo_id, FAILED) }),
      queue: OPTED_OUT
    });

    await force(onCleanup('UI-1'), 'run');

    expect(att.historyFeed.timeline.readTimeline('UI-1')).toContainEqual(
      expect.objectContaining({
        summary: expect.stringContaining('배포하지 않았습니다'),
        force: expect.objectContaining({
          steps: expect.arrayContaining([UNDEPLOYED]),
          skipped_checks: expect.arrayContaining(['deploy_opted_out'])
        })
      })
    );
  });

  test('says only what the setting will do while the verification before it still runs', async () => {
    const { force, runs } = mergedRows({
      declares: ['verify', 'deploy'],
      queue: OPTED_OUT
    });

    const answer = await force(onCleanup('UI-1'), 'run');

    expect(runs.map((run) => run.kind)).toEqual(['verify']);
    expect(answer.outcome).toBe('started');
    expect(stepsOf(answer)).toEqual([
      'confirm:landing UI-1 → ok',
      'run:cleanup UI-1 → ok'
    ]);
    expect(answer.skipped_checks).not.toContain('deploy_opted_out');
    expect(answer.line).toBe(
      '시작했습니다 · 배포를 꺼 둔 저장소라 배포 없이 정리합니다'
    );
  });

  test('warns that the deployment it cut off is not followed by another', async () => {
    const { force, runs } = mergedRows({
      processes: [{ pid: 600, started_at: 100 }],
      operations: (repo_id) => ({ dep: deployment(repo_id, runningAs(600)) }),
      queue: OPTED_OUT
    });
    const waited = await force(onCleanup('UI-1'), 'run');
    const { operation_id, generation } = waited.waiting_for;

    const answer = await force(onCleanup('UI-1'), 'run', {
      interrupt: true,
      pin: { operation_id, generation }
    });

    expect(runs).toEqual([]);
    expect(answer.notes).toEqual([
      '배포 중단됨, 서버 상태 확인 필요',
      '배포를 꺼 둔 저장소라 배포하지 않았습니다'
    ]);
  });

  test('says nothing of a deployment the cleanup was already past', async () => {
    const { force, queue } = mergedRows({
      cursor: 'branch_cleanup',
      failed: { reason: 'script_failed' },
      queue: OPTED_OUT
    });

    const answer = await force(onCleanup('UI-1'), 'run');

    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(stepsOf(answer)).toEqual([
      'confirm:landing UI-1 → ok',
      'run:cleanup UI-1 → ok'
    ]);
    expect(answer.skipped_checks).not.toContain('deploy_opted_out');
  });
});

describe('forced cancel', () => {
  test('ends the script and says the server may be half deployed', async () => {
    const { force, queue, processes } = mergedRows({
      processes: [{ pid: 500, started_at: 100 }],
      operations: (repo_id) => ({ dep: deployment(repo_id, runningAs(500)) })
    });

    const answer = await force(onOperation('dep'), 'cancel');

    expect(answer.outcome).toBe('applied');
    expect(answer.notes).toEqual(['배포 중단됨, 서버 상태 확인 필요']);
    expect(processes.has(500)).toBe(false);
    expect(queue().repo_operations.dep).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'user_request'
    });
  });

  test('fails naming the step when the script outlives the signals', async () => {
    const { force, queue } = mergedRows({
      processes: [{ pid: 500, started_at: 100, survives: true }],
      operations: (repo_id) => ({ dep: deployment(repo_id, runningAs(500)) })
    });

    const answer = await force(onOperation('dep'), 'cancel');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: {
        step: 'cancel:repo_operation dep',
        reason: 'still_alive_after_kill'
      }
    });
    expect(queue().repo_operations.dep.state).toBe('running');
  });
});

describe('a request behind a running script', () => {
  const running = {
    processes: [{ pid: 600, started_at: 100 }],
    operations: (/** @type {string} */ repo_id) => ({
      dep: deployment(repo_id, FAILED),
      ver: verification(repo_id, runningAs(600))
    })
  };

  test('runs by itself once that script ended, across a restart', async () => {
    const made = mergedRows(running);

    const answer = await made.force(onOperation('dep'), 'run', {
      request_id: 'waiting-run-1'
    });
    const before = made.runs.length;
    made.processes.delete(600);
    const restarted = made.restart();
    await restarted.handler.drain();

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'ver', bead_ids: ['UI-9'] }
    });
    expect(before).toBe(0);
    expect(made.runs.map((run) => run.kind)).toEqual(['deploy']);
    expect(restarted.queue().force_requests['waiting-run-1'].outcome).toBe(
      'started'
    );
  });

  test('runs once for two requests that came together', async () => {
    const made = mergedRows(running);

    const answers = await Promise.all([
      made.force(onOperation('dep'), 'run', { request_id: 'together-1' }),
      made.force(onOperation('dep'), 'run', { request_id: 'together-2' })
    ]);
    made.processes.delete(600);
    await made.handler.drain();

    expect(answers.map(({ outcome }) => outcome)).toEqual(['queued', 'queued']);
    expect(made.queue().force_requests['together-1']).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'superseded' }
    });
    expect(made.queue().force_requests['together-2'].outcome).toBe('started');
    expect(made.runs.map((run) => run.kind)).toEqual(['deploy']);
  });

  test.each([
    { newer: 'run', deployed: 1 },
    { newer: 'skip', deployed: 0 }
  ])(
    'deploys $deployed times when a newer $newer replaces a run that waited for the lock, across a restart',
    async ({ newer, deployed }) => {
      const made = mergedRows({
        operations: (repo_id) => ({ dep: deployment(repo_id, FAILED) })
      });
      made.repo.lock_held = true;
      const waited = await made.force(onOperation('dep'), 'run', {
        request_id: 'waits-for-lock'
      });
      const later = made.restart();

      await later.force(onOperation('dep'), newer);
      made.repo.lock_held = false;
      await later.att.repoOperationCoordinator.reconcile(made.workspace);
      await later.handler.drain();
      await later.att.repoOperationCoordinator.reconcile(made.workspace);

      expect(waited).toMatchObject({
        outcome: 'queued',
        waiting_for: { own: true }
      });
      expect(later.queue().force_requests['waits-for-lock']).toMatchObject({
        outcome: 'failed',
        failure: { reason: 'superseded' }
      });
      expect(made.runs).toHaveLength(deployed);
      expect(
        later
          .queue()
          .manual_deploy_requests.filter(
            (row) => row.cancelled_at === undefined && !row.execution_id
          )
      ).toEqual([]);
    }
  );

  test('ends the run the caller named and goes ahead of it', async () => {
    const { force, queue, runs, processes, att, workspace } =
      mergedRows(running);
    const waited = await force(onOperation('dep'), 'run');
    const { operation_id, generation } = waited.waiting_for;

    const answer = await force(onOperation('dep'), 'run', {
      interrupt: true,
      pin: { operation_id, generation }
    });
    await att.repoOperationCoordinator.reconcile(workspace);

    expect(answer.outcome).toBe('started');
    expect(answer.steps[0]).toEqual({
      step: 'interrupt:repo_operation ver',
      result: 'ok',
      reason: 'verify · UI-9'
    });
    expect(processes.has(600)).toBe(false);
    expect(queue().repo_operations.ver).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'forced_interrupt'
    });
    expect(runs.map((run) => run.kind)).toEqual(['deploy']);
  });

  test('leaves a run the caller did not name alone', async () => {
    const { force, runs, processes } = mergedRows(running);

    const answer = await force(onOperation('dep'), 'run', {
      interrupt: true,
      pin: { operation_id: 'ver', generation: 'an-earlier-run' }
    });

    expect(answer).toMatchObject({
      outcome: 'queued',
      waiting_for: { operation_id: 'ver' }
    });
    expect(processes.has(600)).toBe(true);
    expect(runs).toEqual([]);
  });

  test('keeps the warning of a cut deployment in the history of the repository', async () => {
    const { force, att } = mergedRows({
      declares: ['verify', 'deploy'],
      processes: [{ pid: 600, started_at: 100 }],
      operations: (repo_id) => ({
        dep: deployment(repo_id, runningAs(600)),
        ver: verification(repo_id, FAILED)
      })
    });
    const waited = await force(onOperation('ver'), 'run');
    const { operation_id, generation } = waited.waiting_for;

    await force(onOperation('ver'), 'run', {
      request_id: 'request-cuts-deploy',
      interrupt: true,
      pin: { operation_id, generation }
    });

    const kept = att.historyFeed
      .read({ limit: 200 })
      .events.map((/** @type {any} */ event) => event.force)
      .find(
        (/** @type {any} */ line) => line?.request_id === 'request-cuts-deploy'
      );
    expect(kept?.notes).toEqual(['배포 중단됨, 서버 상태 확인 필요']);
  });

  test('records that a deployment was cut when nothing deploys after it', async () => {
    const { force, att } = mergedRows({
      processes: [{ pid: 600, started_at: 100 }],
      operations: (repo_id) => ({ dep: deployment(repo_id, runningAs(600)) })
    });
    const waited = await force(onCleanup('UI-1'), 'skip');
    const { operation_id, generation } = waited.waiting_for;

    const answer = await force(onCleanup('UI-1'), 'skip', {
      interrupt: true,
      pin: { operation_id, generation }
    });

    expect(answer.outcome).toBe('applied');
    expect(answer.notes).toEqual(['배포 중단됨, 서버 상태 확인 필요']);
    const lines = att.historyFeed.timeline
      .readTimeline('UI-1')
      .map((/** @type {{ summary: string }} */ entry) => entry.summary);
    expect(lines.join('\n')).toContain('배포 중단됨, 서버 상태 확인 필요');
  });
});

describe('a held commit whose check a person ran again (UI-n22x)', () => {
  const PR_URL = 'https://github.com/example/repo/pull/7';
  const HOLD = {
    class: 'pre_merge_hold',
    cause: 'verify_failure',
    reason: 'script_failed',
    summary: 'unit tests failed',
    operation_id: 'check',
    log_path: '/tmp/check.log',
    head_sha: HEAD_SHA,
    base_sha: BASE_SHA,
    at: 300,
    comment_at: 300
  };
  /** What a held commit keeps on record whatever its check says later. */
  const KEPT = {
    reverify_uses: [
      { pr_url: PR_URL, head_sha: HEAD_SHA, used_at: 200, line: 'used' }
    ],
    reverify_results: [
      { pr_url: PR_URL, head_sha: HEAD_SHA, outcome: 'held', at: 250 }
    ]
  };

  /**
   * UI-1's PR held on the check `check` of its commit.
   *
   * @param {{ auto_merge?: boolean, check?: Record<string, unknown>, intent?: Record<string, unknown>, queue?: Record<string, unknown> }} [input]
   */
  function heldPullRequest(input = {}) {
    const { auto_merge = true, check, intent, queue } = input;
    const made = createRepoForceFixture({
      declares: ['verify'],
      queue: (workspace) => ({
        auto_merge,
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'done',
            repo: workspace,
            target_base: 'main',
            base_oid: BASE_SHA,
            finished_at: 150
          })
        },
        pr_wait: [
          { bead_id: 'UI-1', added_at: 1, pr_url: PR_URL, head_ref: 'UI-1' }
        ],
        completion_intents: {
          'UI-1': {
            target_base: 'main',
            phase: 'holding',
            subject: {
              role: 'root',
              bead_id: 'UI-1',
              pr_url: PR_URL,
              head_sha: HEAD_SHA,
              base_sha: BASE_SHA,
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null,
            hold: HOLD,
            ...KEPT,
            ...intent
          }
        },
        repo_operations: {
          check: verification(workspace, {
            ...BEFORE_MERGE,
            effective_base_sha: BASE_SHA,
            ...check
          })
        },
        ...queue
      }),
      beads: { 'UI-1': { status: 'resolved', metadata: { pr_url: PR_URL } } },
      prs: { 7: {} }
    });
    fixtures.push(made);
    return made;
  }

  /**
   * The Worker's own passes after a check ended: the completion driver, then
   * the enroller that reads the PR as GitHub shows it.
   *
   * @param {{ workspace: string, att: any, store: any }} made
   * @param {string} [head_sha]
   */
  async function pass({ workspace, att, store }, head_sha = HEAD_SHA) {
    await att.completionIntent.reconcile();
    createAutoMerge({
      workspace,
      store,
      verifyState: () => ({ declaration_state: 'present', base_sha: BASE_SHA }),
      headSha: () => head_sha,
      baseRef: () => 'main',
      observedAt: () => 1,
      lane: () => [{ bead_id: 'UI-1', external: false }],
      candidates: () => [{ bead_id: 'UI-1', external: false }],
      completionSeed: () => ({
        source_attempt_id: 'UI-1-1',
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id: 'UI-1',
          pr_url: PR_URL,
          head_sha,
          base_sha: BASE_SHA,
          merged_sha: null
        }
      })
    }).scan();
  }

  /** @param {{ queue: () => import('../queue-store.js').Queue }} made */
  const standing = ({ queue }) => {
    const { completion_intents, merge_queue } = queue();
    const { phase, hold, reverify_uses, reverify_results } =
      completion_intents['UI-1'];
    return {
      phase,
      hold,
      kept: { reverify_uses, reverify_results },
      queued: merge_queue.map((row) => row.bead_id)
    };
  };

  test.each([
    ['holds the failed check', { ...HOLD }, {}],
    [
      'never got a seat for its check',
      { ...HOLD, reason: 'seat_wait_expired', comment_at: null },
      {
        state: 'cancelled',
        cancellation_reason: 'seat_wait_expired',
        failure: null,
        exit_code: null
      }
    ]
  ])(
    'goes back to the merge gate by the ordinary enrollment when it %s',
    async (_what, hold, check) => {
      const made = heldPullRequest({ check, intent: { hold } });

      const answer = await made.force(onOperation('check'), 'run');
      await made.exit(0);
      await pass(made);

      expect(answer.outcome).toBe('started');
      expect(standing(made)).toMatchObject({
        phase: 'gating',
        hold: null,
        queued: ['UI-1']
      });
      expect(made.queue().merge_queue[0].authority ?? null).toBeNull();
    }
  );

  test.each(['holding', 'paused'])(
    'waits for a person while merging is off and its root is %s',
    async (phase) => {
      const made = heldPullRequest({ auto_merge: false, intent: { phase } });

      await made.force(onOperation('check'), 'run');
      await made.exit(0);
      await pass(made);
      await pass(made);

      expect(standing(made)).toMatchObject({
        phase: 'paused',
        hold: null,
        queued: []
      });
    }
  );

  test('is let go once after a restart between the end of the check and the hold', async () => {
    const made = heldPullRequest();
    await made.force(onOperation('check'), 'run');
    await made.exit(0);

    const restarted = made.restart();
    await pass({ ...restarted, workspace: made.workspace });
    await restarted.att.completionIntent.reconcile();
    const again = made.restart();
    await pass({ ...again, workspace: made.workspace });

    expect(standing(again)).toMatchObject({ hold: null, queued: ['UI-1'] });
    expect(
      again.att.historyFeed.timeline
        .readTimeline('UI-1')
        .filter((/** @type {any} */ entry) =>
          entry.event_id.includes('hold-release')
        )
    ).toHaveLength(1);
  });

  test.each([true, false])(
    'keeps its exclusion from merging and what it used of the automatic check (auto merge %s)',
    async (auto_merge) => {
      const skip = { head_sha: HEAD_SHA, reason: 'merge_conflict', at: 5 };
      const made = heldPullRequest({
        auto_merge,
        queue: { auto_merge_skips: { 'UI-1': skip } }
      });
      const before = standing(made).kept;

      await made.force(onOperation('check'), 'run');
      await made.exit(0);
      await pass(made);

      expect(standing(made)).toMatchObject({ kept: before, queued: [] });
      expect(made.queue().auto_merge_skips['UI-1']).toEqual(skip);
    }
  );

  test('keeps its exclusion once merging is turned on again', async () => {
    const skip = { head_sha: HEAD_SHA, reason: 'merge_conflict', at: 5 };
    const made = heldPullRequest({
      auto_merge: false,
      intent: { phase: 'paused' },
      queue: { auto_merge_skips: { 'UI-1': skip } }
    });
    await made.force(onOperation('check'), 'run');
    await made.exit(0);
    await pass(made);

    made.store.toggleAutoMerge(made.workspace, {
      expected_revision: made.queue().revision,
      on: true
    });
    await pass(made);

    expect(standing(made)).toMatchObject({ hold: null, queued: [] });
    expect(made.queue().auto_merge_skips['UI-1']).toEqual(skip);
  });

  test('leaves the hold and the verdict of a commit that came meanwhile alone', async () => {
    const made = heldPullRequest();
    await made.force(onOperation('check'), 'run');
    const next = {
      ...HOLD,
      operation_id: 'next-check',
      head_sha: NEXT_HEAD_SHA,
      at: 400,
      comment_at: 400
    };
    const { store, workspace } = made;
    store.setCompletionSubject(workspace, {
      root_bead_id: 'UI-1',
      phase: 'gating',
      subject: {
        .../** @type {any} */ (made.queue().completion_intents['UI-1'].subject),
        head_sha: NEXT_HEAD_SHA
      }
    });
    store.holdCompletionIntent(workspace, {
      root_bead_id: 'UI-1',
      hold: /** @type {any} */ (next)
    });

    await made.exit(0);
    await pass(made, NEXT_HEAD_SHA);

    expect(standing(made)).toMatchObject({
      phase: 'holding',
      hold: next,
      queued: []
    });
  });

  test.each(['pass', 'skip'])(
    'keeps its hold when a person called the check a %s',
    async (action) => {
      const made = heldPullRequest();

      await made.force(onOperation('check'), action);
      await pass(made);

      expect(standing(made).hold).toMatchObject({ operation_id: 'check' });
    }
  );

  test('gives the run a person asked for one automatic retry, however often the request or the server comes back', async () => {
    const made = heldPullRequest();
    const request = { request_id: 'one-retry-only' };
    await made.force(onOperation('check'), 'run', request);
    await made.exit(1);
    await made.att.repoOperationCoordinator.reconcile(made.workspace);
    await made.exit(1);
    const spent = made.runs.length;

    await made.force(onOperation('check'), 'run', request);
    const restarted = made.restart();
    await restarted.att.repoOperationCoordinator.reconcile(made.workspace);
    await restarted.handler.drain();
    await restarted.force(onOperation('check'), 'run', request);
    await restarted.att.repoOperationCoordinator.reconcile(made.workspace);

    expect(spent).toBe(2);
    expect(made.runs).toHaveLength(2);
    expect(
      Object.values(restarted.queue().repo_operations).map((row) => row.state)
    ).toEqual(['failed', 'failed']);
  });

  test('stays held when its check fails again', async () => {
    const made = heldPullRequest();

    await made.force(onOperation('check'), 'run');
    await made.exit(1);
    await pass(made);

    expect(standing(made)).toMatchObject({ phase: 'holding', queued: [] });
  });
});
