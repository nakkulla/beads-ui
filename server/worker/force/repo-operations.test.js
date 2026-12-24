/**
 * Forced exits of verifications, deployments, post-merge jobs and cleanups
 * (worker-force-api §2, §3).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanupSkip } from '../pr-failure-skip.js';
import * as sharedFinish from '../shared-finish.js';
import { HEAD_SHA, MERGE_SHA, stepsOf } from './force-attached-fixture.js';
import { SESSION, attemptRecord, operationRecord } from './force-fixture.js';
import {
  DEPLOY_BLOB,
  JOB_BLOB,
  LATER_SHA,
  VERIFY_BLOB,
  createRepoForceFixture
} from './force-repo-fixture.js';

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
    expect(answer.steps[0]).toEqual({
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
      'pass:repo_operation dep → ok',
      'pass:bead UI-1 → ok',
      'continue:cleanup UI-1 → ok',
      'pass:bead UI-2 → ok',
      'continue:cleanup UI-2 → ok'
    ]);
    expect(queue().done).toHaveLength(2);
  });

  test('keeps the shared acceptance open until a real run covers the commit', async () => {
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
      operations: (repo_id) => ({ dep: deployment(repo_id, TIMED_OUT) })
    });
    beads['UI-1'].metadata.shared_spec = { version: 1 };

    const answer = await force(onOperation('dep'), 'pass');
    const open = queue().unconfirmed_acceptances['UI-1'];
    await force(onOperation('dep'), 'run');
    await exit(0);
    await att.prActions.rejudgeAcceptances(workspace);

    expect(answer.outcome).toBe('applied');
    expect(open).toMatchObject({ landing: MERGE_SHA });
    expect(accepted).toHaveLength(1);
    expect(queue().unconfirmed_acceptances).toEqual({});
  });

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

  test('starts nothing for a cleanup whose stopped deployment succeeded since', async () => {
    const { force, queue, runs, exit, att } = mergedRows();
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

    const answer = await force(onCleanup('UI-1'), 'run');

    expect(answer.outcome).toBe('applied');
    expect(queue().done.map((row) => row.bead_id)).toEqual(['UI-1']);
    expect(runs).toHaveLength(3);
  });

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
    expect(stepsOf(answer)).toEqual(['run:cleanup UI-1 → ok']);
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
    expect(stepsOf(answer)).toEqual(['run:cleanup UI-1 → ok']);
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
