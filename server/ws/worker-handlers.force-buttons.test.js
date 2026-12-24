/**
 * The card buttons that existed before the force handler (worker-force-api
 * §4): each keeps its message name and its own change check, and what the
 * Worker used to refuse is now worked on.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMonitorPipelineStore } from '../../app/data/monitor-pipeline-store.js';
import { createWorkerQueueStore } from '../../app/data/worker-queue-store.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { queueFilePath } from '../worker/state-paths.js';
import { pushQueueFrames } from './push-patch.js';

const WS = '/tmp/example/force-buttons';
const PR_URL = 'https://github.com/o/r/pull/7';
const HEAD = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);

vi.mock('../registry-watcher.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  getAvailableWorkspaces: () => [{ path: WS }]
}));

const { setConnWorkspace } = await import('./context.js');
const { __resetWorkerRuntimeForTest, getWorkerRuntime } =
  await import('../worker/runtime.js');
const { __registerWorkerAttachmentForTest, __resetWorkerAttachmentsForTest } =
  await import('../worker/attach.js');
const handlers = await import('./worker-handlers.js');
const { buildMonitorPipeline } = await import('./monitor-handlers.js');

/** @type {string} */
let tmp_state;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-force-buttons-'));
  vi.stubEnv('XDG_STATE_HOME', tmp_state);
  __resetWorkerRuntimeForTest();
  handlers.__resetWorkerQueueForTest();
});

afterEach(() => {
  __resetWorkerAttachmentsForTest();
  handlers.__resetWorkerQueueForTest();
  vi.unstubAllEnvs();
  removeTempDir(tmp_state);
});

/**
 * A workspace whose queue holds `queue` and whose Worker parts are `parts`.
 *
 * @param {Record<string, any>} queue
 * @param {Record<string, any>} [parts]
 */
function workspace(queue, parts = {}) {
  const file = queueFilePath(WS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(queue));
  __registerWorkerAttachmentForTest(
    WS,
    /** @type {any} */ ({
      repo: WS,
      ...parts,
      scheduler: {
        tick: async () => {},
        stop() {},
        forceEnd: async (
          /** @type {string} */ _ws,
          /** @type {string} */ attempt_id
        ) => {
          getWorkerRuntime().queueStore.forceCloseAttempt(WS, {
            attempt_id,
            unconfirmed: null
          });
          return { ok: true, state: 'ended' };
        },
        ...parts.scheduler
      }
    })
  );
  return getWorkerRuntime().queueStore;
}

/**
 * @param {string} type
 * @param {(ws: any, req: any) => unknown} run
 * @param {Record<string, unknown>} payload
 */
async function press(type, run, payload) {
  const sent = /** @type {string[]} */ ([]);
  const socket = /** @type {any} */ ({
    readyState: 1,
    OPEN: 1,
    send: (/** @type {string} */ message) => sent.push(String(message))
  });
  setConnWorkspace(socket, /** @type {any} */ ({ root_dir: WS, db_path: '' }));
  await run(socket, { id: 'press', type, payload });
  return JSON.parse(sent[0]).payload;
}

/** A merge queue whose turn is somebody else's. */
const QUIET_QUEUE = {
  kick: async () => {},
  state: () => ({ active: null, failures: {} })
};

const ROW = {
  bead_id: 'UI-1',
  added_at: 1,
  pr_url: PR_URL,
  merge_sha: MERGED,
  cleanup_cursor: 'repo_operations',
  cleanup_target_sha: MERGED,
  cleanup_head_sha: HEAD
};

/** @param {Record<string, unknown>} fields */
const attempt = (fields) => ({
  bead_id: 'UI-1',
  kind: 'implementation',
  runner: 'claude',
  repo: WS,
  started_at: 100,
  ...fields
});

/** @param {Record<string, unknown>} [fields] */
const failedDeploy = (fields) => ({
  schema: 1,
  repo_id: WS,
  kind: 'deploy',
  subjects: [{ bead_id: 'UI-1', merged_sha: MERGED }],
  effective_base_sha: MERGED,
  target_base: 'main',
  target_sha: MERGED,
  script_path: 'repo-ops/script/deploy',
  script_mode: '100755',
  script_blob_sha: 'c'.repeat(40),
  state: 'failed',
  attempt_id: 'run-1',
  requested_at: 100,
  started_at: 100,
  finished_at: 200,
  exit_code: 1,
  failure: {
    code: 'script_failed',
    fingerprint: 'f',
    detail: '',
    interrupted: false
  },
  source: 'automatic',
  ...fields
});

describe('[완료로 내리기]', () => {
  const landed = {
    confirmLanding: async () => ({ ok: true, merge_sha: MERGED }),
    withActionSlot: async (
      /** @type {string} */ _bead_id,
      /** @type {() => Promise<void>} */ work
    ) => {
      await work();
      return { ok: true };
    },
    closeLanded: async () => ({ ok: true, wrote: false }),
    settleLanded: () => ({ ok: true })
  };

  test('finishes a row whose attempt is still running and says so', async () => {
    const store = workspace(
      {
        pr_wait: [ROW],
        attempts: {
          'UI-1-1': attempt({ attempt_id: 'UI-1-1', status: 'running' })
        }
      },
      { prActions: landed }
    );

    const reply = await press(
      'worker-pr-wait-settle',
      handlers.handleWorkerPrWaitSettle,
      { bead_id: 'UI-1', expected_revision: store.snapshot(WS).revision }
    );

    expect(reply).toMatchObject({
      settled: true,
      reason: null,
      force: {
        outcome: 'applied',
        line: '실행 중이던 시도 1개를 끝내고 완료로 내렸습니다'
      }
    });
  });

  test('stands behind a running deployment and names it', async () => {
    const store = workspace(
      {
        pr_wait: [ROW],
        repo_operations: {
          dep: failedDeploy({
            state: 'running',
            finished_at: null,
            exit_code: null,
            failure: null
          })
        }
      },
      { prActions: landed }
    );

    const reply = await press(
      'worker-pr-wait-settle',
      handlers.handleWorkerPrWaitSettle,
      { bead_id: 'UI-1', expected_revision: store.snapshot(WS).revision }
    );

    expect(reply).toMatchObject({
      settled: false,
      force: {
        target: { kind: 'pr_wait', bead_id: 'UI-1' },
        action: 'settle',
        outcome: 'queued',
        line: '앞선 작업이 끝나면 실행',
        waiting_for: { operation_id: 'dep', generation: 'run-1' }
      }
    });
  });

  test.each(['worker-queue', 'monitor-pipeline'])(
    'keeps the waiting request in every %s frame until it has run',
    async (channel) => {
      const store = workspace(
        {
          pr_wait: [ROW],
          repo_operations: {
            dep: failedDeploy({
              state: 'running',
              finished_at: null,
              exit_code: null,
              failure: null
            })
          }
        },
        { prActions: landed }
      );
      const client =
        channel === 'worker-queue'
          ? createWorkerQueueStore()
          : createMonitorPipelineStore();
      const subscriber = /** @type {any} */ ({
        client_id: 'screen',
        summary: true,
        ws: {
          readyState: 1,
          OPEN: 1,
          send: (/** @type {string} */ raw) => {
            const { type, payload } = JSON.parse(raw);
            if (type.endsWith('-patch')) {
              client.applyPatch(payload);
            } else if ('setSnapshot' in client) {
              client.setSnapshot(payload);
            } else {
              client.set(
                payload.workspaces,
                payload.workspaces_state,
                payload.seq
              );
            }
          }
        }
      });
      // What the screen holds after the server pushed its present queue.
      const shown = () => {
        const queue = handlers.decorateQueue(WS, store.snapshot(WS));
        pushQueueFrames(
          [subscriber],
          /** @type {'worker-queue'} */ (channel),
          channel === 'worker-queue'
            ? { root_dir: WS, queue }
            : {
                workspaces: buildMonitorPipeline({
                  listWorkspaces: () => [{ path: WS }],
                  listHidden: () => [],
                  snapshotFor: () => queue,
                  runnableFor: () => [],
                  sessionActiveFor: () => [],
                  deferredFor: () => []
                }),
                workspaces_state: []
              }
        );
        const held = /** @type {any} */ (client.get());
        return (Array.isArray(held) ? held[0] : held)?.force_waiting;
      };
      const before = shown();

      const { force } = await press(
        'worker-pr-wait-settle',
        handlers.handleWorkerPrWaitSettle,
        { bead_id: 'UI-1', expected_revision: store.snapshot(WS).revision }
      );
      const waiting = shown();
      store.updateForceRequest(WS, force.request_id, {
        state: 'done',
        outcome: 'applied'
      });

      expect(before).toBeUndefined();
      expect(waiting).toEqual([force.request_id]);
      expect(shown()).toBeUndefined();
    }
  );

  test('gives the step and the reason when it really fails', async () => {
    const store = workspace(
      { pr_wait: [ROW] },
      {
        prActions: {
          ...landed,
          closeLanded: async () => ({ ok: false, reason: 'bd_close_failed' })
        }
      }
    );

    const reply = await press(
      'worker-pr-wait-settle',
      handlers.handleWorkerPrWaitSettle,
      { bead_id: 'UI-1', expected_revision: store.snapshot(WS).revision }
    );

    expect(reply).toMatchObject({
      settled: false,
      conflict: false,
      force: {
        outcome: 'failed',
        line: '실패 · settle:pr_wait · bd_close_failed'
      }
    });
  });
});

describe('[머지]', () => {
  const pin = {
    bead_id: 'UI-1',
    pr_url: PR_URL,
    pr_number: 7,
    head_sha: HEAD,
    target_base: 'main'
  };
  const prActions = {
    confirmLanding: async () => ({ ok: false, reason: 'unused' }),
    confirmPin: async () => ({ ok: true, merged: false }),
    forceMergeTarget: async () => ({
      ok: true,
      merged: false,
      direct: pin,
      external: false
    })
  };
  const waiting = {
    pr_wait: [{ bead_id: 'UI-1', added_at: 1, pr_url: PR_URL }]
  };

  test('merges the commit the card showed across an unrelated change', async () => {
    const store = workspace(waiting, {
      prActions,
      mergeQueue: QUIET_QUEUE
    });
    const expected_revision = store.snapshot(WS).revision;
    store.recordAdmission(WS, { bead_id: 'UI-2', reason: 'not_ready' });

    const reply = await press(
      'worker-merge-direct',
      handlers.handleWorkerMergeDirect,
      { ...pin, expected_revision }
    );

    expect(reply).toMatchObject({ applied: true, conflict: false });
    expect(store.snapshot(WS).merge_queue[0].authority?.direct).toMatchObject({
      head_sha: HEAD
    });
  });

  test('leaves a merge the person took back alone', async () => {
    const store = workspace(waiting, {
      prActions,
      mergeQueue: QUIET_QUEUE
    });
    const expected_revision = store.snapshot(WS).revision;
    store.forceDirectMerge(WS, pin);
    store.cancelMerge(WS, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(WS).revision
    });

    const reply = await press(
      'worker-merge-direct',
      handlers.handleWorkerMergeDirect,
      { ...pin, expected_revision }
    );

    expect(reply).toMatchObject({
      applied: false,
      conflict: true,
      reason: 'selection_changed'
    });
    expect(store.snapshot(WS).merge_queue).toEqual([]);
  });
});

describe('✕ 내리기', () => {
  test('ends an attempt the withdrawal does not take', async () => {
    const store = workspace(
      {
        attempts: {
          'UI-1-1': attempt({
            attempt_id: 'UI-1-1',
            status: 'waiting',
            cause: 'prerequisite_unmet',
            finished_at: 200
          })
        }
      },
      {
        scheduler: {
          withdraw: async () => ({ ok: false, reason: 'not_withdrawable' })
        }
      }
    );

    const reply = await press(
      'worker-attempt-withdraw',
      handlers.handleWorkerAttemptWithdraw,
      { attempt_id: 'UI-1-1' }
    );

    expect(reply).toMatchObject({
      withdrawn: true,
      reason: null,
      force: { outcome: 'applied' }
    });
    expect(store.snapshot(WS).attempts['UI-1-1'].status).toBe('stopped');
  });
});

describe('[지금 재시도]', () => {
  test('continues an attempt that has no retry left to pull', async () => {
    const forceResume = vi.fn(async () => ({ ok: true, attempt_id: 'UI-1-2' }));
    workspace(
      {
        attempts: {
          'UI-1-1': attempt({
            attempt_id: 'UI-1-1',
            status: 'failed',
            finished_at: 200
          })
        }
      },
      {
        scheduler: {
          retryNow: async () => ({ ok: false, reason: 'no_retry_lineage' }),
          forceResume
        }
      }
    );

    const reply = await press(
      'worker-attempt-retry-now',
      handlers.handleWorkerAttemptRetryNow,
      { bead_id: 'UI-1' }
    );

    expect(forceResume).toHaveBeenCalledExactlyOnceWith(WS, 'UI-1-1');
    expect(reply).toMatchObject({
      retried: true,
      reason: null,
      force: { outcome: 'started' }
    });
  });
});

describe('[폐기]', () => {
  test('hands an attempt without a process identity to the forced discard', async () => {
    const forceDiscard = vi.fn(async () => ({
      ok: true,
      operation_id: 'discard-1'
    }));
    const store = workspace(
      {
        attempts: {
          'UI-1-1': attempt({ attempt_id: 'UI-1-1', status: 'running' })
        }
      },
      {
        discardCoordinator: {
          forceDiscard,
          forceAbandon: async () => ({ ok: true })
        }
      }
    );

    const reply = await press('worker-discard', handlers.handleWorkerDiscard, {
      bead_id: 'UI-1',
      attempt_id: 'UI-1-1',
      expected_revision: store.snapshot(WS).revision
    });

    expect(forceDiscard).toHaveBeenCalledExactlyOnceWith({
      bead_id: 'UI-1',
      attempt_id: 'UI-1-1'
    });
    expect(reply).toMatchObject({
      conflict: false,
      reason: null,
      force: { outcome: 'applied', line: '폐기했습니다' }
    });
  });
});

describe('실행 중인 검증·배포의 [취소]', () => {
  test('ends a run the ordinary cancel does not support', async () => {
    const forceEnd = vi.fn(async () => ({
      ok: true,
      state: 'ended',
      kind: 'verify',
      bead_ids: ['UI-1']
    }));
    workspace(
      {
        repo_operations: {
          ver: failedDeploy({
            kind: 'verify',
            state: 'running',
            finished_at: null,
            exit_code: null,
            failure: null
          })
        }
      },
      {
        repoOperationCoordinator: {
          cancelRunning: async () => ({
            ok: false,
            code: 'repo_operation_cancel_unsupported'
          }),
          forceResult: async () => ({ ok: true }),
          forceEnd,
          executionLive: () => true,
          deployCards: () => ({}),
          operationWaits: () => new Map()
        }
      }
    );

    const reply = await press(
      'worker-repo-operation-cancel-running',
      handlers.handleWorkerRepoOperationCancelRunning,
      {
        repo_id: WS,
        operation_id: 'ver',
        attempt_id: 'run-1',
        started_at: 100,
        pid: 42,
        confirmed: true
      }
    );

    expect(reply).toMatchObject({
      ok: true,
      force: { line: '작업을 끝냈습니다' }
    });
    expect(forceEnd).toHaveBeenCalledWith({
      operation_id: 'ver',
      reason: 'user_request',
      generation: 'run-1'
    });
  });
});

describe('[배포 없이 정리]와 [배포 재시도]', () => {
  const stopped = {
    pr_wait: [ROW],
    cleanup_failed: {
      'UI-1': {
        step: 'repo_operations',
        reason: 'script_failed',
        at: 10,
        deploy_operation_id: 'dep'
      }
    },
    repo_operations: { dep: failedDeploy() }
  };
  const skip_failure = {
    stage: 'deploy',
    bead_id: 'UI-1',
    pr_url: PR_URL,
    operation_id: 'dep',
    target_base: 'main',
    target_sha: MERGED,
    merge_sha: MERGED,
    base_sha: MERGED,
    head_sha: HEAD
  };
  const parts = () => ({
    prActions: {
      confirmLanding: async () => ({ ok: true, merge_sha: MERGED }),
      forceCleanup: vi.fn(async () => ({ ok: true, step: null, reason: null }))
    },
    repoOperationCoordinator: {
      forceResult: vi.fn(async () => ({
        ok: true,
        already: false,
        kind: 'deploy',
        bead_ids: ['UI-1']
      })),
      executionLive: () => false,
      forcedRun: () => null,
      // What the reply's queue projection reads.
      deployCards: () => ({}),
      operationWaits: () => new Map()
    }
  });

  test('skips the failed deployment the card named', async () => {
    const made = parts();
    const store = workspace(stopped, made);

    const reply = await press(
      'worker-cleanup-retry',
      handlers.handleWorkerCleanupRetry,
      {
        bead_id: 'UI-1',
        skip_failure,
        expected_revision: store.snapshot(WS).revision
      }
    );

    expect(reply).toMatchObject({
      retried: true,
      conflict: false,
      force: {
        target: { kind: 'bead', bead_id: 'UI-1', operation_id: 'dep' },
        action: 'skip',
        outcome: 'applied'
      }
    });
    expect(made.repoOperationCoordinator.forceResult).toHaveBeenCalledTimes(1);
  });

  test('asks for a new choice when the card named another failure', async () => {
    const made = parts();
    const store = workspace(stopped, made);

    const reply = await press(
      'worker-cleanup-retry',
      handlers.handleWorkerCleanupRetry,
      {
        bead_id: 'UI-1',
        skip_failure: { ...skip_failure, operation_id: 'dep-earlier' },
        expected_revision: store.snapshot(WS).revision
      }
    );

    expect(reply).toMatchObject({
      retried: false,
      conflict: true,
      reason: 'selection_changed'
    });
    expect(made.repoOperationCoordinator.forceResult).not.toHaveBeenCalled();
  });

  test.each([
    { step: 'branch_cleanup' },
    { operation_id: 'dep-earlier' },
    { target_base: 'other' },
    { target_sha: HEAD },
    { merge_sha: HEAD }
  ])(
    'asks for a new choice when the retry names another deployment %j',
    async (patch) => {
      const made = parts();
      const store = workspace(stopped, made);

      const reply = await press(
        'worker-cleanup-retry',
        handlers.handleWorkerCleanupRetry,
        {
          bead_id: 'UI-1',
          deploy_retry: {
            step: 'repo_operations',
            operation_id: 'dep',
            target_base: 'main',
            target_sha: MERGED,
            merge_sha: MERGED,
            ...patch
          },
          expected_revision: store.snapshot(WS).revision
        }
      );

      expect(reply).toMatchObject({
        retried: false,
        conflict: true,
        reason: 'selection_changed'
      });
      expect(made.prActions.forceCleanup).not.toHaveBeenCalled();
    }
  );

  test('runs the stopped cleanup again for the deployment it names', async () => {
    const made = parts();
    const store = workspace(stopped, made);

    const reply = await press(
      'worker-cleanup-retry',
      handlers.handleWorkerCleanupRetry,
      {
        bead_id: 'UI-1',
        deploy_retry: {
          step: 'repo_operations',
          operation_id: 'dep',
          target_base: 'main',
          target_sha: MERGED,
          merge_sha: MERGED
        },
        expected_revision: store.snapshot(WS).revision
      }
    );

    expect(reply).toMatchObject({
      retried: true,
      force: { target: { kind: 'cleanup', bead_id: 'UI-1' }, action: 'run' }
    });
    expect(made.prActions.forceCleanup).toHaveBeenCalledWith('UI-1', {
      again: expect.any(String)
    });
  });
});
