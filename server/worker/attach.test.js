import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { isExternalWaitObservation } from '../../app/protocol.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  normalizeBdIssue,
  normalizeBdIssueList,
  normalizeBdReadyRows
} from '../bd-json.js';
import { notifyAccountSwitched } from '../routes/account-switch.js';
import * as claudeUsage from '../routes/claude-usage.js';
import { setConnWorkspace } from '../ws/context.js';
import {
  attemptsWithUsage,
  handleWorkerRepoOperationRun
} from '../ws/worker-handlers.js';
import { createAccountCatalog } from './account-catalog.js';
import {
  RECONCILE_INTERVAL_SECONDS,
  RECORD_RETENTION_INTERVAL_SECONDS,
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest,
  bindExternalWaitHooks,
  createLiveBd,
  createOperationRepairHandoff,
  createWorkerAttachment,
  initWorkerRuntime,
  reevaluateWorkerProviderSwitches,
  resumeWorkerAttempt,
  startWorkerRepoOperationRun,
  stopWorkerAttempt,
  tickWorkerQueue,
  workerSessionOwnerRefusal
} from './attach.js';
import * as attachModule from './attach.js';
import { readAttemptPrompts } from './attempt-prompts.js';
import { createBdMetadata } from './bd-metadata.js';
import { prefixOfBeadId } from './foreign-blocker-status.js';
import {
  pushLogPath as guardPushLogPath,
  install as installGuardHook
} from './guard-hook.js';
import { createNotifier } from './notify.js';
import { emitQueueChanged, onQueueChanged } from './queue-events.js';
import { createQueueStore } from './queue-store.js';
import { recordRepoOpsDisplay } from './repo-ops-display.js';
import { fixtureAccounts } from './runner/fixture-accounts.js';
import { makeFixtureSpawn } from './runner/fixture-spawn.js';
import {
  createWorkerRuntime as buildWorkerRuntime,
  getWorkerRuntime
} from './runtime.js';
import { requestStartNow } from './scheduler.js';
import { createWorkerSessionObservationStore } from './session-observation.js';
import {
  queueFilePath,
  sessionLogPath,
  workspaceStateDir
} from './state-paths.js';
import { RESOLVE_PANE_MARKER } from './tmux-launcher.js';
import {
  __resetWorkspaceActivityForTest,
  onWorkspaceActivity,
  publishWorkspaceActivity
} from './workspace-activity.js';

function createWorkerRuntime() {
  const runtime = buildWorkerRuntime();
  vi.spyOn(runtime.interactiveLauncher, 'listPanesExtended').mockResolvedValue({
    ok: true,
    rows: []
  });
  vi.spyOn(runtime.interactiveLauncher, 'paneAlive').mockResolvedValue('dead');
  return runtime;
}

// 큐 deps는 attach 안에서만 조립된다. 같은 위임 mock으로 그 deps를 붙잡아,
// 생산 조립이 seam을 실제로 연결하는지 본다(UI-p49g §4.1).
const merge_queue_capture = vi.hoisted(() => ({
  /** @type {any} */
  deps: null
}));

test('probes the runner once through an attachment that sees its hold', () => {
  const probeNever = vi.fn();
  const probeNow = vi.fn();
  for (const [root_dir, probe, provider_hold] of [
    ['/no-claude-hold', probeNever, { codex: { since: 1 } }],
    ['/claude-hold', probeNow, { claude: { since: 1 } }],
    ['/same-claude-hold', probeNever, { claude: { since: 1 } }]
  ]) {
    __registerWorkerAttachmentForTest(
      String(root_dir),
      /** @type {any} */ ({
        runtime: { queueStore: { snapshot: () => ({ provider_hold }) } },
        providerHealth: { probeNow: probe, stop: vi.fn() }
      })
    );
  }

  attachModule.probeProviderAfterLogin('agy');
  attachModule.probeProviderAfterLogin('claude');

  expect(probeNow).toHaveBeenCalledExactlyOnceWith('claude');
  expect(probeNever).not.toHaveBeenCalled();
});

describe('external wait hook wiring', () => {
  test('refreshes only the workspace whose record changed', async () => {
    const env = hooksFixture();
    const refresh = vi.fn(async () => {});
    attachModule.__registerWorkerAttachmentForTest(
      '/repo',
      /** @type {any} */ ({
        waitJudge: { refresh, stop: vi.fn() }
      })
    );

    await env.hooks().onRecordChanged('/other', {});
    await env.hooks().onRecordChanged('/repo', {});

    expect(refresh).toHaveBeenCalledExactlyOnceWith(undefined, true);
    attachModule.__resetWorkerAttachmentsForTest();
  });
  /** @type {Array<() => void>} */
  const stops = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) {
      stop();
    }
  });

  /** @param {string} [workspace] */
  function hooksFixture(workspace = '/repo') {
    /** @type {any} */
    let hooks;
    const runtime = /** @type {any} */ ({
      setExternalWaitHooks: (/** @type {any} */ value) => {
        hooks = value;
      },
      queueStore: {
        snapshot: () => ({ wait_notified: {} }),
        claimWaitNotifications: (
          /** @type {string} */ _ws,
          /** @type {string[]} */ keys
        ) => keys,
        recordTimelineEvent: vi.fn()
      }
    });
    const scheduler = {
      resumeExternalWait: vi.fn(async () => ({
        ok: false,
        reason: 'origin_running'
      }))
    };
    const notifier = { externalWaitCompleted: vi.fn(async () => true) };
    stops.push(
      bindExternalWaitHooks({
        runtime,
        workspace,
        repo: workspace,
        scheduler: /** @type {any} */ (scheduler),
        notifier
      })
    );
    return { runtime, scheduler, notifier, hooks: () => hooks };
  }

  test('retries one subscription after origin settlement and then unsubscribes', async () => {
    const env = hooksFixture();
    const record = {
      wait_id: 'w-0123456789ab',
      bead_id: 'B1',
      owner: { kind: 'worker', attempt_id: 'origin' }
    };

    await env.hooks().onCompletion('/repo', record);
    await env.hooks().onCompletion('/repo', record);
    env.scheduler.resumeExternalWait.mockResolvedValue(
      /** @type {any} */ ({ ok: true, attempt_id: 'child' })
    );
    emitQueueChanged('/other');
    emitQueueChanged('/repo');
    await vi.waitFor(() =>
      expect(env.scheduler.resumeExternalWait).toHaveBeenCalledTimes(2)
    );
    emitQueueChanged('/repo');

    expect(env.scheduler.resumeExternalWait).toHaveBeenCalledTimes(2);
    expect(env.scheduler.resumeExternalWait).toHaveBeenLastCalledWith(
      '/repo',
      record.wait_id,
      { mode: 'fork', automatic: true }
    );
  });

  test('notifies session-owned completion without starting a session', async () => {
    const env = hooksFixture();

    await env.hooks().onCompletion('/repo', {
      wait_id: 'w-0123456789ab',
      bead_id: 'B1',
      owner: { kind: 'session' },
      jobs: [{ adapter: 'process', pid: 123, state: 'COMPLETED' }]
    });

    expect(env.notifier.externalWaitCompleted).toHaveBeenCalledOnce();
    expect(env.scheduler.resumeExternalWait).not.toHaveBeenCalled();
  });

  test('forwards a service refusal marker without changing its resume mode', async () => {
    const env = hooksFixture();

    await env.hooks().resume('/repo', 'w-0123456789ab', 'session', {
      refused: 'resume_reserved'
    });

    expect(env.scheduler.resumeExternalWait).toHaveBeenCalledExactlyOnceWith(
      '/repo',
      'w-0123456789ab',
      { mode: 'session', refused: 'resume_reserved' }
    );
  });

  test('routes manual resume to the matching workspace after another attaches', async () => {
    const env = hooksFixture();
    const other = {
      resumeExternalWait: vi.fn(async () => ({ ok: true, attempt_id: 'other' }))
    };
    stops.push(
      bindExternalWaitHooks({
        runtime: env.runtime,
        workspace: '/other',
        repo: '/other',
        scheduler: /** @type {any} */ (other),
        notifier: env.notifier
      })
    );

    await env.hooks().resume('/repo', 'w-0123456789ab', 'fresh');

    expect(env.scheduler.resumeExternalWait).toHaveBeenCalledWith(
      '/repo',
      'w-0123456789ab',
      { mode: 'fresh' }
    );
    expect(other.resumeExternalWait).not.toHaveBeenCalled();
  });
});

describe('operation repair handoff bd adapter', () => {
  const input = {
    title: '배포 스크립트 결함 수정',
    description: '범위와 검증',
    type: 'bug',
    priority: 1,
    metadata: {
      worker_created_from: 'UI-source',
      repair_of: 'op-1',
      repair_key: 'key'
    }
  };

  /** @param {Record<string, any>} [patch] */
  function bdFor(patch = {}) {
    return {
      listByMetadataField: vi.fn(async () => []),
      createTopLevelIssue: vi.fn(async () => 'UI-new'),
      addDep: vi.fn(async () => {}),
      listDeps: vi.fn(async () => []),
      findIssue: vi.fn(async () => ({ status: 'open' })),
      pinQuickFix: vi.fn(async () => {}),
      ...patch
    };
  }

  test('reads current handoff issue facts for the checker', async () => {
    const issue = {
      issue_type: 'bug',
      description: 'current bytes',
      metadata: { route: 'quick_fix' },
      status: 'open'
    };
    const bd = bdFor({ findIssue: vi.fn(async () => issue) });

    expect(await createOperationRepairHandoff(bd).readIssue('UI-new')).toEqual(
      issue
    );
    expect(bd.findIssue).toHaveBeenCalledWith('UI-new');
  });

  test('delegates the route and receipt as one pin', async () => {
    const bd = bdFor();

    await createOperationRepairHandoff(bd).pinQuickFix(
      'UI-new',
      'worker@123456abcdef'
    );

    expect(bd.pinQuickFix).toHaveBeenCalledExactlyOnceWith(
      'UI-new',
      'worker@123456abcdef'
    );
  });

  test('adopts a created issue after its first response was lost', async () => {
    const issues = /** @type {any[]} */ ([]);
    const bd = bdFor({
      listByMetadataField: vi.fn(async () => issues),
      createTopLevelIssue: vi.fn(async () => {
        issues.push({
          id: 'UI-created',
          status: 'open',
          metadata: input.metadata
        });
        throw new Error('response lost');
      })
    });
    const first = createOperationRepairHandoff(bd);

    await expect(first.createIssue(input)).rejects.toThrow('response lost');
    const adopted = await createOperationRepairHandoff(bd).createIssue(input);

    expect(adopted).toBe('UI-created');
    expect(bd.createTopLevelIssue).toHaveBeenCalledTimes(1);
    expect(bd.listByMetadataField).toHaveBeenLastCalledWith(
      'repair_key',
      'key'
    );
  });

  test('refuses creation when the reuse readback fails', async () => {
    const bd = bdFor({
      listByMetadataField: vi.fn(async () => {
        throw new Error('bd unavailable');
      })
    });

    await expect(
      createOperationRepairHandoff(bd).createIssue(input)
    ).rejects.toThrow('bd unavailable');

    expect(bd.createTopLevelIssue).not.toHaveBeenCalled();
  });

  test('creates an ordinary top-level issue when no matching issue exists', async () => {
    const bd = bdFor();

    await createOperationRepairHandoff(bd).createIssue(input);

    expect(bd.createTopLevelIssue).toHaveBeenCalledWith(input);
  });

  test('skips a dependency edge already observed on the repair', async () => {
    const bd = bdFor({
      listDeps: vi.fn(async () => [
        { id: 'UI-source', dependency_type: 'discovered-from' }
      ])
    });

    await createOperationRepairHandoff(bd).addDependency(
      'UI-repair',
      'UI-source',
      'discovered-from'
    );

    expect(bd.addDep).not.toHaveBeenCalled();
  });

  test('adds the missing discovered-from dependency', async () => {
    const bd = bdFor();

    await createOperationRepairHandoff(bd).addDependency(
      'UI-repair',
      'UI-source',
      'discovered-from'
    );

    expect(bd.addDep).toHaveBeenCalledWith(
      'UI-repair',
      'UI-source',
      'discovered-from'
    );
  });

  test('returns null when the referenced issue no longer exists', async () => {
    const bd = bdFor({ findIssue: vi.fn(async () => null) });

    expect(
      await createOperationRepairHandoff(bd).issueStatus('UI-gone')
    ).toBeNull();
  });
});

vi.mock('./merge-queue.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    createMergeQueue: (/** @type {any} */ deps) => {
      merge_queue_capture.deps = deps;
      return actual.createMergeQueue(deps);
    }
  };
});

// The external scan's receipt observation (UI-17mj §2.2) runs the REAL check —
// this wrapper only records that it ran, so a test can tell a cached row from a
// re-checked one, and can make the check throw.
const receipt_check_capture = vi.hoisted(() => ({
  /** @type {any[]} */
  calls: [],
  throws: false
}));
const foreign_prefix_capture = vi.hoisted(() => ({
  /** @type {string|null} */
  value: null
}));

vi.mock('./receipt-check.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    checkReceipts: async (/** @type {any} */ input) => {
      receipt_check_capture.calls.push(input);
      if (receipt_check_capture.throws) {
        throw new Error('receipt check exploded');
      }
      return actual.checkReceipts(input);
    }
  };
});

vi.mock('./foreign-blocker-status.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    cachedIssuePrefixFor: () => foreign_prefix_capture.value,
    prewarmIssuePrefix: vi.fn()
  };
});

vi.mock('../watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    watchDb: vi.fn(() => ({ close: () => {} }))
  };
});

const FIXTURES = path.resolve(process.cwd(), 'server/worker/__fixtures__');

describe('external wait check-now attachment seams', () => {
  test('projects only public coordinates and observations', () => {
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'session', session_ref: 'private' },
      worktree: '/private/tree',
      jobs: [
        {
          adapter: 'process',
          pid: 42,
          submitted_at: '2026-09-21T00:00:00Z',
          log_path: '/logs/job.log',
          workdir: '/private/tree',
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(row).toMatchObject({
      owner_kind: 'session',
      jobs: [{ pid: 42, log_path: '/logs/job.log' }]
    });
    expect(row).not.toHaveProperty('owner');
    expect(row.jobs[0]).not.toHaveProperty('workdir');
  });

  test('projects the slurm sub-job display fields (UI-q15q §3.4)', () => {
    const spawned = {
      total: 1,
      counts: { running: 1, pending: 0, completed: 0, failed: 0, unknown: 0 },
      rows: [{ job_id: '201', state: 'RUNNING' }],
      omitted: 0
    };
    const anchor = {
      user: 'alice',
      workdir: '/work',
      started_at: '2026-09-21T09:00:00'
    };
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'attempt-1' },
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '123',
          submitted_at: '2026-09-21T00:00:00Z',
          log_path: '/logs/job.log',
          name: 'snake',
          anchor,
          spawned,
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(row.jobs[0]).toMatchObject({ name: 'snake', anchor, spawned });
  });

  test('projects the slurm pending capacity and its client check accepts it (UI-qbgj §3.1)', () => {
    const capacity = {
      reason: 'Resources',
      est_start: null,
      partition: 'normal',
      ahead: { jobs: 2, cpus: 8 },
      slurm: {
        cpu_alloc: 4,
        cpu_total: 8,
        mem_alloc_mb: 1024,
        mem_total_mb: 2048
      },
      host: null,
      observed_at: '2026-10-06T06:00:00.000Z'
    };
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'attempt-1' },
      stage: 'hold',
      budget: { turns_total: 3, turns_used: 0 },
      registered_at: '2026-10-06T00:00:00Z',
      next_observation_at: '2026-10-06T00:02:00Z',
      error_count: 0,
      last_error: null,
      completion: null,
      resume: null,
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '123',
          submitted_at: '2026-10-06T00:00:00Z',
          log_path: '/logs/job.log',
          capacity,
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(row.jobs[0]).toMatchObject({ capacity });
    expect(isExternalWaitObservation(row)).toBe(true);
  });

  test('projects a takeover local run and its client check accepts it (UI-qbgj §3.5)', () => {
    const spawned = {
      total: 0,
      counts: { running: 0, pending: 0, completed: 0, failed: 0, unknown: 0 },
      rows: [],
      omitted: 0
    };
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'attempt-1' },
      stage: 'detached',
      budget: { turns_total: 3, turns_used: 3 },
      registered_at: '2026-10-06T00:00:00Z',
      next_observation_at: '2026-10-06T00:02:00Z',
      error_count: 0,
      last_error: null,
      completion: null,
      resume: null,
      jobs: [
        {
          adapter: 'sjob_local',
          ssh_host: 'wallace',
          local_id: 'L003',
          pid: 4242,
          process_start: 'Tue Oct  6 17:00:00 2026',
          workdir: '/work',
          log_path: '/home/u/.sjob/logs/run.log',
          exitcode_path: '/home/u/.sjob/local/L003.exitcode',
          submitted_at: '2026-10-06T08:00:00.000Z',
          expected: ['/work/result'],
          name: 'snake',
          cpus: 16,
          mem_gb: 64,
          takeover_from: {
            job_id: '249043',
            at: '2026-10-06T08:00:00.000Z',
            cancel_failed: true
          },
          spawned,
          state: 'RUNNING',
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(row.jobs[0]).toEqual({
      adapter: 'sjob_local',
      ssh_host: 'wallace',
      local_id: 'L003',
      pid: 4242,
      cpus: 16,
      mem_gb: 64,
      takeover_from: {
        job_id: '249043',
        at: '2026-10-06T08:00:00.000Z',
        cancel_failed: true
      },
      submitted_at: '2026-10-06T08:00:00.000Z',
      log_path: '/home/u/.sjob/logs/run.log',
      state: 'RUNNING',
      observed_at: undefined,
      name: 'snake',
      spawned,
      terminal: null
    });
    expect(isExternalWaitObservation(row)).toBe(true);
  });

  test('projects the slurm takeover marker and its client check accepts it (UI-qbgj §3.4)', () => {
    const takeover = {
      state: 'pending',
      requested_at: '2026-10-06T08:00:00.000Z',
      cpus: 16,
      mem_gb: 64
    };
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'attempt-1' },
      stage: 'detached',
      budget: { turns_total: 3, turns_used: 3 },
      registered_at: '2026-10-06T00:00:00Z',
      next_observation_at: '2026-10-06T00:02:00Z',
      error_count: 0,
      last_error: null,
      completion: null,
      resume: null,
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '249043',
          submitted_at: '2026-10-06T00:00:00Z',
          log_path: '/logs/job.log',
          state: 'PENDING',
          takeover,
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(row.jobs[0]).toMatchObject({ takeover });
    expect(isExternalWaitObservation(row)).toBe(true);
  });

  test('projects only the contract fields of a takeover marker (UI-qbgj §3.4)', () => {
    const takeover = {
      state: 'unknown',
      requested_at: '2026-10-06T08:00:00.000Z',
      cpus: 16,
      mem_gb: 64
    };
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'attempt-1' },
      stage: 'detached',
      budget: { turns_total: 3, turns_used: 3 },
      registered_at: '2026-10-06T00:00:00Z',
      next_observation_at: '2026-10-06T00:02:00Z',
      error_count: 0,
      last_error: null,
      completion: null,
      resume: null,
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '249043',
          submitted_at: '2026-10-06T00:00:00Z',
          log_path: '/logs/job.log',
          state: 'PENDING',
          takeover: { ...takeover, operator: true },
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(row.jobs[0].takeover).toEqual(takeover);
  });

  test('omits capacity from a slurm job that has none', () => {
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'attempt-1' },
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '123',
          submitted_at: '2026-10-06T00:00:00Z',
          log_path: '/logs/job.log',
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(row.jobs[0]).not.toHaveProperty('capacity');
  });

  test('keeps an old slurm job projection without sub-job fields', () => {
    const record = /** @type {any} */ ({
      wait_id: 'w-0123456789ab',
      root_dir: '/repo',
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'attempt-1' },
      jobs: [
        {
          adapter: 'slurm',
          ssh_host: 'wallace',
          job_id: '123',
          submitted_at: '2026-09-21T00:00:00Z',
          log_path: '/logs/job.log',
          terminal: null
        }
      ]
    });

    const row = attachModule.projectExternalWait(record);

    expect(Object.keys(row.jobs[0])).toEqual([
      'adapter',
      'ssh_host',
      'job_id',
      'submitted_at',
      'log_path',
      'state',
      'observed_at',
      'terminal'
    ]);
  });

  test('collects again after an older judgment finishes', async () => {
    /** @type {() => void} */
    let finishOldRead = () => {};
    const old_read = new Promise((resolve) => {
      finishOldRead = () => resolve(undefined);
    });
    const collect = vi.fn().mockReturnValueOnce(old_read).mockResolvedValue([]);
    const onChanged = vi.fn();
    const judge = attachModule.createWaitJudge(
      /** @type {any} */ ({
        workspace: '/repo',
        repo: '/repo',
        listRecords: () => [],
        store: { snapshot: () => ({}), claimWaitNotifications: () => [] },
        notifier: {},
        requestSnapshot: async () => ({ ok: true, snapshot: {} }),
        readFacts: collect,
        onChanged
      })
    );
    const old_judgment = judge.refresh();
    await Promise.resolve();

    const fresh_judgment = judge.refresh(undefined, true);
    finishOldRead();
    await Promise.all([old_judgment, fresh_judgment]);

    expect(collect).toHaveBeenCalledTimes(2);
    expect(onChanged).toHaveBeenCalledTimes(2);
    judge.stop();
  });
});

/**
 * A resolved-base stub for `createLiveBd` (worker-base-scope-alignment §1): the
 * resolver is the ONLY source of a snapshot's base now, so every snapshot test
 * injects one instead of pinning a plain string.
 *
 * @param {string} base
 * @param {string} [base_oid]
 */
function okBase(base, base_oid = 'a'.repeat(40)) {
  return async () => ({
    ok: /** @type {const} */ (true),
    base,
    declared: base !== 'main',
    remote: 'origin',
    remote_ref: `refs/remotes/origin/${base}`,
    base_oid,
    local_only: false
  });
}

/**
 * An UNRESOLVED base stub: a declaration whose step failed.
 *
 * @param {'declaration'|'format'|'remote_prefix'|'remote'|'fetch'|'ref'|'git_error'} step
 */
function failBase(step) {
  return async () => ({
    ok: /** @type {const} */ (false),
    step,
    base: 'ilsun/dv',
    detail: 'test'
  });
}
/**
 * Write a raw line the way the RUNNER now does — straight to the session-log
 * file through its own fd (UI-o2yt §3.1), with no server-side writer.
 *
 * @param {string} attempt_id
 * @param {unknown} event
 */
function writeRunnerLine(attempt_id, event) {
  const file = sessionLogPath(WS, attempt_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`);
}

/** @type {string} */
let tmp_state;
/** @type {string} */
let WS;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-attach-'));
  process.env.XDG_STATE_HOME = tmp_state;
  WS = path.join(tmp_state, 'workspace');
  foreign_prefix_capture.value = null;
  __resetWorkerAttachmentsForTest();
  __resetWorkspaceActivityForTest();
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  delete process.env.BDUI_CONFIG_PATH;
  __resetWorkerAttachmentsForTest();
  __resetWorkspaceActivityForTest();
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

/**
 * @param {() => boolean} pred
 * @param {number} [timeout_ms]
 */
async function waitFor(pred, timeout_ms = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeout_ms) {
    if (pred()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  if (!pred()) {
    throw new Error('waitFor timed out');
  }
}

/**
 * @param {Record<string, any>} config
 */
function fakeBd(config = {}) {
  /** @type {any[]} */
  const calls = [];
  return {
    calls,
    async snapshotBead(/** @type {string} */ bead_id) {
      const c = config[bead_id] || {};
      return {
        ready: c.ready ?? true,
        blocked: c.blocked ?? false,
        repo: c.repo ?? '/repo',
        target_base: c.target_base ?? 'main',
        runner: c.runner ?? 'claude',
        model: c.model ?? 'opus',
        effort: c.effort ?? 'high',
        workflow_mode: null,
        route: c.route ?? null,
        status: c.status ?? '',
        deps: []
      };
    },
    async setMetadata(
      /** @type {string} */ id,
      /** @type {string} */ k,
      /** @type {string} */ v
    ) {
      calls.push(['set', id, k, v]);
    },
    async unsetMetadata(/** @type {string} */ id, /** @type {string} */ k) {
      calls.push(['unset', id, k]);
    },
    async readMetadata(/** @type {string} */ _id, /** @type {string} */ k) {
      if (k === 'workflow_mode') {
        return 'fast_track';
      }
      // The dispatch stamps the mode's AUTHORITY in the same write and confirms
      // it by readback (UI-bu6d §5), so the fake has to echo both or every
      // launch refuses itself.
      return k === 'workflow_mode_source' ? 'worker' : null;
    }
  };
}

const fakeWorktree = {
  pathFor: (/** @type {string} */ _repo, /** @type {string} */ bead_id) =>
    `/wt/${bead_id}`,
  add: async (/** @type {{ bead_id: string }} */ { bead_id }) => ({
    path: `/wt/${bead_id}`,
    branch: bead_id,
    base_oid: 'oid'
  }),
  remove: async () => ({ code: 0 }),
  removeByBranch: async () => ({ ok: true, removed: false, reason: null }),
  removeCompleted: async () => ({
    ok: true,
    removed: false,
    reason: null,
    worktree_removed: false,
    branch_removed: false
  }),
  // The manager owns the repo topology lock and hands it to the modules that
  // run their own ref-mutating git commands, so the fake must offer it too.
  withTopologyLock: async (
    /** @type {string} */ _repo,
    /** @type {any} */ fn
  ) => fn()
};

const okVerify = {
  verifyPrSubmitted: async () => ({
    ok: true,
    reason: 'ok',
    pr_url: 'https://github.com/o/r/pull/1'
  })
};

/**
 * A repo with no exec account defaults. Every test that reaches dispatch needs
 * it for the same reason it needs `okBase`: the temp workspace has no bd rig,
 * so the real `bd kv get` fails and the launch refuses fail-closed.
 */
const noAccountDefaults = async () => ({ ok: true, value: undefined });

/**
 * Persist a `running` attempt the way a PRIOR process left it: the durable
 * record survives, the in-memory session handle does not.
 *
 * @param {any} store
 * @param {string} attempt_id
 * @param {string} bead_id
 */
function seedDetachedAttempt(store, attempt_id, bead_id) {
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: { attempt_id, bead_id }
  });
  store.updateAttempt(WS, {
    attempt_id,
    patch: { status: 'running', pid: 999999, started_at: 1000, repo: '/repo' }
  });
}

/**
 * @param {any} store
 * @param {string} id
 */
function seedQueue(store, id) {
  const rev = store.snapshot(WS).revision;
  store.place(WS, { expected_revision: rev, bead_id: id });
  store.setAutoAdvance(WS, true);
}

/**
 * Adapt a transport-shaped `bd --json` fake to the projected runner contract.
 *
 * The fakes below describe what bd prints — including the single-item-array
 * `show` shape live bd emits — so they run through the SAME projectors
 * production uses instead of hand-rolling the post-projection value.
 *
 * @param {(args: string[], options?: any) => Promise<any>} fake
 * @returns {any}
 */
function asProjected(fake) {
  return async (
    /** @type {string} */ command_family,
    /** @type {string[]} */ args,
    /** @type {any} */ options = {}
  ) => {
    const raw = await fake(args, options);
    if (!raw || raw.code !== 0) {
      return {
        ok: false,
        error: {
          code: 'bd_exit_error',
          message: String((raw && raw.stderr) || 'bd failed')
        }
      };
    }
    const projected =
      command_family === 'show'
        ? normalizeBdIssue(raw.stdoutJson, { expected_id: options.expected_id })
        : command_family === 'ready'
          ? normalizeBdReadyRows(raw.stdoutJson)
          : normalizeBdIssueList(raw.stdoutJson);
    if (!projected.ok) {
      return projected;
    }
    return {
      ok: true,
      protocol: { format: 'bare', schema_version: null },
      data: projected.data
    };
  };
}

describe('worker/attach construction + live loop (F1)', () => {
  for (const { name, review, stop_review } of [
    {
      name: 'projects fresh Codex children and usage while the parent stream is idle',
      review: false,
      stop_review: false
    },
    {
      name: 'releases cancelled Codex review observations without rewriting usage',
      review: true,
      stop_review: true
    },
    {
      name: 'releases Codex observations when a review loses its binding',
      review: true,
      stop_review: false
    }
  ]) {
    test(name, async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-13T00:00:00Z'));
      const runtime = createWorkerRuntime();
      const original_observations = runtime.workerSessionObservations;
      const sessions_root = path.join(tmp_state, 'sessions');
      const rollout_dir = path.join(sessions_root, '2026', '11', '13');
      fs.mkdirSync(rollout_dir, { recursive: true });
      const observations = createWorkerSessionObservationStore({
        sessionsRootFor: () => sessions_root
      });
      runtime.workerSessionObservations = observations;
      const projection_observations = vi
        .spyOn(getWorkerRuntime().workerSessionObservations, 'get')
        .mockImplementation((workspace, attempt_id) =>
          observations.get(workspace, attempt_id)
        );
      const events = new EventEmitter();
      /** @type {(verdict: any) => void} */
      let finish = () => {};
      const done = new Promise((resolve) => {
        finish = resolve;
      });
      const att = createWorkerAttachment(WS, {
        runtime,
        bd: fakeBd({ 'UI-live': { runner: 'codex', model: 'sol', repo: WS } }),
        worktree: fakeWorktree,
        verify: okVerify,
        admission: { validate: async () => ({ ok: true }) },
        resolveBase: okBase('main'),
        kvGet: noAccountDefaults,
        makeRunner: () => ({
          name: 'codex',
          spawn: () => ({ pid: 4242, events, done, kill: vi.fn() })
        })
      });
      __registerWorkerAttachmentForTest(WS, att);
      /**
       * @param {string} id
       * @param {Array<Record<string, any>>} records
       */
      const writeRollout = (id, records) => {
        fs.writeFileSync(
          path.join(rollout_dir, `rollout-${id}.jsonl`),
          `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
        );
      };

      try {
        let tick_result;
        if (review) {
          runtime.queueStore.upsertReviewSessionAttempt(WS, {
            attempt_id: 'review-live',
            patch: {
              bead_id: 'UI-live',
              kind: 'review_session',
              status: 'pending',
              target_base: 'main'
            }
          });
          tick_result = await att.scheduler.dispatchReviewSession(WS, {
            bead_id: 'UI-live',
            attempt_id: 'review-live',
            prompt: 'Review the candidate'
          });
          expect(tick_result).toMatchObject({ ok: true });
        } else {
          runtime.queueStore.place(WS, {
            expected_revision: runtime.queueStore.snapshot(WS).revision,
            bead_id: 'UI-live'
          });
          runtime.queueStore.setAutoAdvance(WS, true);
          requestStartNow(WS, 'UI-live', Date.now());
          tick_result = await att.scheduler.tick(WS);
        }
        expect(
          Object.keys(runtime.queueStore.snapshot(WS).attempts),
          JSON.stringify(tick_result)
        ).toHaveLength(1);
        events.emit('session_id', 'live-root');
        writeRollout('live-root', [
          { type: 'session_meta', payload: { id: 'live-root' } },
          {
            timestamp: '2026-11-13T00:00:01Z',
            type: 'turn_context',
            payload: { turn_id: 'root-turn', model: 'gpt-6.1-sol' }
          },
          {
            timestamp: '2026-11-13T00:00:02Z',
            type: 'token_usage_record',
            payload: {
              thread_id: 'live-root',
              turn_id: 'root-turn',
              turn_token_usage: { input_tokens: 100, output_tokens: 10 }
            }
          }
        ]);
        writeRollout('live-child', [
          {
            timestamp: '2026-11-13T00:00:01Z',
            type: 'session_meta',
            payload: {
              id: 'live-child',
              parent_thread_id: 'live-root',
              thread_source: 'subagent',
              agent_path: '/root/implement'
            }
          },
          {
            timestamp: '2026-11-13T00:00:02Z',
            type: 'turn_context',
            payload: { model: 'gpt-6.1-sol', effort: 'high' }
          }
        ]);
        await vi.advanceTimersByTimeAsync(3100);
        const queue = runtime.queueStore.snapshot(WS);
        const attempt = Object.values(queue.attempts)[0];
        const projected = /** @type {any} */ (
          attemptsWithUsage(queue, WS)[attempt.attempt_id]
        );

        expect(projected).toMatchObject({
          status: 'running',
          usage: { input_tokens: 100, output_tokens: 10 },
          codex_children: [
            {
              thread_id: 'live-child',
              agent_path: '/root/implement',
              model: 'gpt-6.1-sol',
              effort: 'high',
              status: 'running'
            }
          ]
        });
        expect(attempt.usage).toBeNull();
        expect(att.sessionMonitors.size()).toBe(0);
        if (review) {
          const cancelled = runtime.queueStore.setMergeShelved(WS, {
            expected_revision: queue.revision,
            bead_id: 'UI-live',
            on: true,
            overlay: true
          });
          expect(cancelled.cancelled_attempt_ids).toEqual(['review-live']);
          const cancelled_attempt =
            runtime.queueStore.snapshot(WS).attempts['review-live'];

          if (stop_review) {
            await att.scheduler.stopReviewSessionProcess(WS, 'review-live');
          }
          finish({ success: false, reason: 'cancelled', exit: 1 });
          await vi.advanceTimersByTimeAsync(0);

          expect(observations.get(WS, 'review-live')).toBeNull();
          expect(
            runtime.queueStore.snapshot(WS).attempts['review-live']
          ).toEqual(cancelled_attempt);
          await observations.prepareHistorical(WS, cancelled_attempt);
          expect(observations.get(WS, 'review-live')).toBeNull();
        }
      } finally {
        finish({ success: false, reason: 'test_cleanup', exit: 1 });
        await vi.advanceTimersByTimeAsync(0);
        att.sessionMonitors.stopAll();
        observations.clear();
        projection_observations.mockRestore();
        runtime.workerSessionObservations = original_observations;
        vi.useRealTimers();
      }
    });
  }

  test('does not expose the retired cleanup diagnosis attachment action', () => {
    expect(
      /** @type {any} */ (attachModule).diagnoseWorkerCleanup
    ).toBeUndefined();
  });

  test('does not expose the retired parked retry attachment action', () => {
    const retired_export = ['retry', 'Worker', 'Parked', 'Attempt'].join('');

    expect(/** @type {any} */ (attachModule)[retired_export]).toBeUndefined();
  });

  test('createWorkerAttachment builds a scheduler + reconcile timer over REAL deps', () => {
    const runtime = createWorkerRuntime();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    expect(typeof att.scheduler.tick).toBe('function');
    expect(typeof att.scheduler.stop).toBe('function');
    expect(typeof att.scheduler.reconcile).toBe('function');
    expect(typeof att.reconciler.start).toBe('function');
    expect(typeof att.completionIntent.start).toBe('function');
    expect(typeof att.completionIntent.stop).toBe('function');
    // The runtime running-count seam now reflects THIS scheduler.
    expect(runtime.status(WS).running_count).toBe(0);
  });

  test('gate-r1 #1 reconnects a boot completion to the origin-settlement subscription', async () => {
    const runtime = createWorkerRuntime();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    __registerWorkerAttachmentForTest(WS, att);
    const record = runtime.externalWaitStore.insert(WS, {
      root_dir: WS,
      bead_id: 'A-1',
      owner: { kind: 'worker', attempt_id: 'origin' },
      worktree: '/wt/A-1',
      execution_sha: 'a'.repeat(40),
      stage: 'completing',
      jobs: [],
      completion: {
        digest: 'c'.repeat(64),
        completed_at: '2026-09-21T00:00:00.000Z',
        recovery_needed: false
      }
    });
    const resume = vi
      .spyOn(att.scheduler, 'resumeExternalWait')
      .mockResolvedValueOnce({ ok: false, reason: 'origin_running' })
      .mockResolvedValue({ ok: true, attempt_id: 'child' });

    await att.scheduler.settleExternalWaitReservations(WS);
    emitQueueChanged(WS);
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(2));
    emitQueueChanged(WS);

    expect(resume).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenLastCalledWith(WS, record.wait_id, {
      mode: 'fork',
      automatic: true
    });
  });

  test('starts persisted provider probes during attachment startup', async () => {
    const providerHealth = {
      start: vi.fn(async () => {}),
      sync: vi.fn(),
      stop: vi.fn(),
      probeTarget: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      providerHealth: /** @type {any} */ (providerHealth),
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => providerHealth.start.mock.calls.length === 1);

    expect(providerHealth.start).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('stops provider probes when attachments reset', () => {
    const providerHealth = {
      start: vi.fn(async () => {}),
      sync: vi.fn(),
      stop: vi.fn(),
      probeTarget: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      providerHealth: /** @type {any} */ (providerHealth),
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    __registerWorkerAttachmentForTest(WS, att);

    __resetWorkerAttachmentsForTest();

    expect(providerHealth.stop).toHaveBeenCalledWith(WS);
  });

  // UI-3v1h §5.5: 전역 보류가 바뀌면 attach된 저장소마다 큐 변경으로 알린다.
  test('announces a global provider hold change for the attached workspace', async () => {
    const runtime = createWorkerRuntime();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      providerHealth: /** @type {any} */ ({
        start: vi.fn(async () => {}),
        sync: vi.fn(),
        stop: vi.fn(),
        probeTarget: vi.fn()
      }),
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    __registerWorkerAttachmentForTest(WS, att);
    /** @type {string[]} */
    const seen = [];
    const unsubscribe = onQueueChanged((workspace) => {
      seen.push(workspace);
    });

    runtime.queueStore.providerHolds.enter({
      runner: 'claude',
      origin: '/elsewhere',
      target: { kind: 'outage', model: 'opus', account: null }
    });
    await Promise.resolve();
    unsubscribe();

    expect(seen).toContain(path.resolve(WS));
  });

  test('migrates per-repository holds before starting provider probes', async () => {
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          held: {
            attempt_id: 'held',
            bead_id: 'B1',
            runner: 'claude',
            status: 'paused',
            cause: 'provider_outage:usage_limit'
          }
        },
        provider_hold: {
          claude: {
            since: 1,
            generation: 6,
            targets: [
              {
                kind: 'usage_limit',
                model: 'opus',
                account: 'held@example.com',
                detail: 'usage_limit',
                attempt_ids: ['held']
              }
            ]
          }
        }
      })
    );
    const runtime = createWorkerRuntime();
    /** @type {string[]} */
    const members_at_start = [];
    const providerHealth = {
      start: vi.fn(async (/** @type {string} */ workspace) => {
        members_at_start.push(
          ...Object.keys(
            runtime.queueStore.snapshot(workspace).provider_hold_members
          )
        );
      }),
      sync: vi.fn(),
      stop: vi.fn(),
      probeTarget: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      providerHealth: /** @type {any} */ (providerHealth),
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => providerHealth.start.mock.calls.length === 1);

    expect(members_at_start).toEqual(['held']);
    expect(runtime.providerHolds.holds().claude.generation).toBe(7);
  });

  test('routes a bd issue-change event to the metadata re-check', async () => {
    /** @type {Array<() => void>} */
    const listeners = [];
    const onIssuesChanged = vi.fn(async () => {});
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      watchBeads: (
        /** @type {string} */ _root,
        /** @type {() => void} */ onChange
      ) => {
        listeners.push(onChange);
        return { close: () => {} };
      },
      completionActionDriver: /** @type {any} */ ({
        observe: vi.fn(),
        onAction: vi.fn(),
        adoptLegacyTimeout: vi.fn(),
        onAttemptSettled: vi.fn(),
        onMergeResult: vi.fn(),
        onIssuesChanged
      })
    });

    att.beadsChanges.start();
    listeners[0]();
    await Promise.resolve();

    expect(listeners).toHaveLength(1);
    expect(onIssuesChanged).toHaveBeenCalledTimes(1);
  });

  test('publishes and rescans waiting work after a bd issue change', async () => {
    /** @type {Array<() => void>} */
    const listeners = [];
    const activity_listener = vi.fn();
    onWorkspaceActivity(activity_listener);
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      watchBeads: (
        /** @type {string} */ _root,
        /** @type {() => void} */ onChange
      ) => {
        listeners.push(onChange);
        return { close: () => {} };
      }
    });
    const rescan = vi
      .spyOn(att.scheduler, 'rescanWaiting')
      .mockResolvedValue({ checked: 0, returned: 0 });
    att.beadsChanges.start();

    listeners[0]();
    await Promise.resolve();

    expect(rescan).toHaveBeenCalledWith(path.resolve(WS));
    expect(activity_listener).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('binds no bd issue-change watcher before the attachment starts', () => {
    const watchBeads = vi.fn(() => ({ close: () => {} }));
    createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      watchBeads
    });

    expect(watchBeads).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    'hands waiting work to the scheduler only after recovery succeeds (%s)',
    async (recovered) => {
      const runtime_identity = {
        protocol_version: 1,
        pid: process.pid,
        process_started_at: 200,
        started_at: new Date(200).toISOString(),
        instance_id: '11111111-2222-4333-8444-555555555555',
        source_repo: path.join(WS, '.worktrees', '.repo-ops-deploy'),
        source_sha: 'a'.repeat(40),
        host: '127.0.0.1',
        port: 3000,
        health_path: '/healthz'
      };
      vi.stubEnv('BDUI_REPO_DIR', runtime_identity.source_repo);
      vi.stubEnv('BDUI_HOST', runtime_identity.host);
      vi.stubEnv('BDUI_PORT', String(runtime_identity.port));
      try {
        const previous_store = createQueueStore({ now: () => 100 });
        previous_store.toggleAutoAdvance(WS, {
          expected_revision: 0,
          on: true
        });
        previous_store.place(WS, {
          expected_revision: previous_store.snapshot(WS).revision,
          bead_id: 'UI-next'
        });

        const runtime = createWorkerRuntime();
        const spawn = vi.fn((/** @type {any} */ bead) => ({
          bead_id: bead.id,
          pid: 4321,
          process_identity: { pid: 4321, pgid: 4321, started_at: 201 },
          kill: vi.fn(),
          events: new EventEmitter(),
          done: new Promise(() => {})
        }));

        const att = createWorkerAttachment(WS, {
          runtime,
          bd: fakeBd({ 'UI-next': { status: 'open' } }),
          // The pending runner holds its account's launch lock until exit.
          accountCatalog: createAccountCatalog({
            listClaude: async () => ({
              ok: true,
              active_key: 'recovery@example.test',
              accounts: [
                { key: 'recovery@example.test', email: 'recovery@example.test' }
              ]
            }),
            listCodex: async () => ({
              ok: true,
              active_key: null,
              accounts: []
            })
          }),
          worktree: fakeWorktree,
          verify: okVerify,
          admission: { validate: async () => ({ ok: true }) },
          resolveBase: okBase('main'),
          kvGet: noAccountDefaults,

          makeRunner: () => ({ name: 'codex', spawn }),
          runtime_identity
        });
        const resume = vi.fn(async () => {
          if (!recovered) {
            throw new Error('cleanup recovery failed');
          }
          return [];
        });
        att.prActions.resumeRepoOperations = resume;
        __registerWorkerAttachmentForTest(WS, att);

        initWorkerRuntime({ workspaces: [WS], runtime_identity });
        await waitFor(() =>
          recovered ? spawn.mock.calls.length > 0 : resume.mock.calls.length > 0
        );

        expect(runtime.queueStore.snapshot(WS).auto_advance).toBe(recovered);
        expect(spawn).toHaveBeenCalledTimes(recovered ? 1 : 0);
        if (recovered) {
          expect(spawn.mock.calls[0][0].id).toBe('UI-next');
        }
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  test('defaults the attachment git runner cwd to its repository', async () => {
    const gitRun = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const att = createWorkerAttachment(WS, {
      repo: '/repo',
      gitRun,
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });

    await att.gitRun(['status'], { timeout_ms: 1000 });

    expect(gitRun).toHaveBeenCalledWith(['status'], {
      cwd: '/repo',
      timeout_ms: 1000
    });
  });

  test('preserves an explicit cwd for the attachment git runner', async () => {
    const gitRun = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const att = createWorkerAttachment(WS, {
      repo: '/repo',
      gitRun,
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });

    await att.gitRun(['status'], { cwd: '/explicit-repo' });

    expect(gitRun).toHaveBeenCalledWith(['status'], { cwd: '/explicit-repo' });
  });

  test('routes a stranded cleanup retry through the real attachment to Done', async () => {
    const runtime = createWorkerRuntime();
    /** @type {Record<string, string>} */
    const statuses = { 'UI-root': 'resolved' };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        listChildren: async () => [],
        setStatus: async (
          /** @type {string} */ id,
          /** @type {string} */ status
        ) => {
          statuses[id] = status;
        },
        readStatus: async (/** @type {string} */ id) => statuses[id]
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    const store = runtime.queueStore;
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-root',
        bead_id: 'UI-root',
        repo: WS,
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait(WS, {
      bead_id: 'UI-root',
      attempt_id: 'att-root',
      patch: { status: 'done' }
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: 'c'.repeat(40)
      }
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      terminal: {
        reason: 'parent_close_failed',
        stage: 'cleanup',
        failure_key: null,
        evidence: null,
        log_path: null,
        at: 1
      }
    });
    store.recordCleanupFailure(WS, {
      bead_id: 'UI-root',
      step: 'parent_close',
      reason: 'bd_close_failed'
    });
    __registerWorkerAttachmentForTest(WS, att);

    const result = await att.prActions.retryCleanup('UI-root');

    expect(result).toMatchObject({ ok: true, step: null, reason: null });
    expect(store.snapshot(WS)).toMatchObject({
      pr_wait: [],
      cleanup_failed: {},
      done: [{ bead_id: 'UI-root' }],
      completion_intents: {
        'UI-root': { phase: 'completed', terminal_reason: null }
      }
    });
  });

  test('coalesces a clean conflict observation at boot with handoff wakeups before verification', async () => {
    const runtime = createWorkerRuntime();
    vi.spyOn(runtime.failureConversation, 'launchForBead').mockResolvedValue({
      session: 'not_launched',
      reason: 'disabled',
      tmux_session: null,
      tmux_window: null
    });
    const store = runtime.queueStore;
    const bead_id = 'UI-wi8a';
    const pr_url = 'https://github.com/nakkulla/beads-ui/pull/492';
    const old = 'bf547a702db28be8372725418fb6efe832ec7853';
    const head_sha = '2598978dba4fc85009505afae18dd7fcbbf2dddc';
    const base_sha = '5159161edc7f0a0a66a7e5310b8006f61fe79915';
    const failure_key = {
      stage: 'merge_subject',
      reason: 'merge_ready',
      subject_sha: old,
      base_sha,
      result_digest:
        '68df8c5e11e486cd212d5ef06fe7bd7ddd4129df07361c08e5ceadc6960ed5c4'
    };
    const cause = 'session_failed:no_result';
    const retry = {
      attempts: 1,
      max: 3,
      next_at: 100,
      origin_attempt_id: 'res',
      cause
    };
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        auto_merge: true,
        attempts: {
          res: {
            attempt_id: 'res',
            bead_id,
            repo: WS,
            conflict_resolution: true,
            external_conflict: true,
            target_base: 'main',
            head_oid: old,
            cause,
            retry,
            status: 'retry_wait',
            finished_at: 10
          }
        },
        lineages: [{ ...retry, bead_id }],
        completion_intents: {
          [bead_id]: {
            session_pr: true,
            phase: 'needs_human',
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id,
              pr_url,
              base_sha,
              head_sha: old,
              merged_sha: null
            },
            active_op: {
              kind: 'merge_subject',
              op_id: 'completion-7c7e0700bdb4b263569c2395',
              failure_key,
              attempt_id: null,
              status: 'prepared'
            },
            terminal_reason: {
              stage: 'conflict_resolution',
              reason: 'conflict_unresolved:resolution_attempt_status_invalid',
              failure_key,
              at: 11
            }
          }
        }
      })
    );
    const readIssue = async () => ({
      id: bead_id,
      status: 'resolved',
      metadata: { pr_url }
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: { ...fakeBd(), readIssue },
      notify: {},
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      gh: /** @type {any} */ ({
        repoSlug: async () => 'nakkulla/beads-ui',
        prDetail: async () => ({
          state: 'ok',
          data: {
            url: pr_url,
            head_sha,
            head_ref: bead_id,
            base_ref: 'main',
            is_cross_repository: false,
            state: 'OPEN',
            mergeable: 'MERGEABLE'
          }
        })
      }),
      gitRun: async () => ({
        code: 0,
        stdout: base_sha + ' refs/heads/main',
        stderr: ''
      })
    });
    let finish = () => {};
    const pending = new Promise((resolve) => {
      finish = () => resolve(undefined);
    });
    const verify = vi
      .spyOn(att.prActions, 'completionGate')
      .mockImplementation(async () => {
        await pending;
        return {
          ok: true,
          target_base: 'main',
          base_sha,
          subject: {
            role: 'root',
            bead_id,
            pr_url,
            base_sha,
            head_sha,
            merged_sha: null
          },
          verdict: {
            enabled: false,
            tier: 'verify',
            reason: 'verify_cmd_failed'
          },
          evidence: {
            verify: {
              head_sha,
              ok: false,
              reason: 'verify_cmd_failed',
              output_tail: 'failure'
            }
          }
        };
      });

    att.completionIntent.start();
    emitQueueChanged(WS);
    await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
    const queued = store.snapshot(WS);
    emitQueueChanged(WS);
    finish();
    await att.completionIntent.idle();
    emitQueueChanged(WS);
    await att.completionIntent.idle();
    att.completionIntent.stop();

    expect(queued.merge_queue).toMatchObject([{ bead_id }]);
    expect(queued.attempts.res.status).toBe('superseded');
    expect(store.snapshot(WS).lineages).toEqual([]);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).completion_intents[bead_id]).toMatchObject({
      phase: 'holding',
      hold: { head_sha },
      conflict_recoveries: [{ head_sha }]
    });
  });

  test('wires the completion action driver into the default coordinator', async () => {
    const runtime = createWorkerRuntime();
    const completionActionDriver = {
      observe: vi.fn(async () => ({ state: 'green' })),
      onAction: vi.fn(),
      onAttemptSettled: vi.fn(),
      onMergeResult: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      completionActionDriver,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-root',
        bead_id: 'UI-root',
        repo: WS,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude'
      }
    });
    runtime.queueStore.moveToPrWait(WS, {
      bead_id: 'UI-root',
      attempt_id: 'att-root',
      patch: { status: 'done' }
    });
    runtime.queueStore.toggleAutoMerge(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      on: true
    });
    runtime.queueStore.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });

    att.completionIntent.start();
    await att.completionIntent.idle();
    att.completionIntent.stop();

    expect(completionActionDriver.observe).toHaveBeenCalledTimes(1);
    expect(completionActionDriver.onAction).toHaveBeenCalledWith(
      'UI-root',
      { kind: 'merge_subject' },
      expect.objectContaining({ phase: 'gating' })
    );
  });

  test('returns completion merge results to the injected action driver', async () => {
    const runtime = createWorkerRuntime();
    const completionActionDriver = {
      observe: vi.fn(),
      onAction: vi.fn(),
      onAttemptSettled: vi.fn(),
      onMergeResult: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      resolveBase: okBase('main', 'b'.repeat(40)),
      completionActionDriver,
      // A closed PR is a refusal the root hands back; a failed first read
      // would hold the root on its unread head instead (UI-aui8 §3.6).
      gh: /** @type {any} */ ({
        prDetail: vi.fn(async () => ({
          state: 'ok',
          data: {
            number: 1,
            url: 'https://github.com/o/r/pull/1',
            state: 'CLOSED',
            mergeable: 'MERGEABLE',
            merge_state_status: 'CLEAN',
            head_ref: 'UI-root',
            head_sha: 'a'.repeat(40),
            base_ref: 'main',
            merged_sha: null
          }
        }))
      }),
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: 0,
      attempt: {
        attempt_id: 'att-root',
        bead_id: 'UI-root',
        repo: WS,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude',
        verify_result: {
          pr_url: 'https://github.com/o/r/pull/1',
          pr_number: 1
        }
      }
    });
    runtime.queueStore.moveToPrWait(WS, {
      bead_id: 'UI-root',
      attempt_id: 'att-root',
      patch: { status: 'done' }
    });
    runtime.queueStore.enqueueCompletionIntent(WS, {
      root_bead_id: 'UI-root',
      source_attempt_id: 'att-root',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    runtime.queueStore.setCompletionSubject(WS, {
      root_bead_id: 'UI-root',
      phase: 'merging',
      subject: {
        role: 'root',
        bead_id: 'UI-root',
        pr_url: 'https://github.com/o/r/pull/1',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });

    await att.mergeQueue.kick();

    expect(completionActionDriver.onMergeResult).toHaveBeenCalledWith(
      'UI-root',
      'UI-root',
      expect.objectContaining({ ok: false, action: 'refused' })
    );
  });

  test('initWorkerRuntime starts the completion-intent coordinator after recovery', async () => {
    const completionIntent = { start: vi.fn(), stop: vi.fn() };
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      completionIntent,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });

    await waitFor(() => completionIntent.start.mock.calls.length === 1);
    expect(completionIntent.start).toHaveBeenCalledTimes(1);
  });

  test('rescans waiting work once after attachment startup', async () => {
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    const rescan = vi
      .spyOn(att.scheduler, 'rescanWaiting')
      .mockResolvedValue({ checked: 0, returned: 0 });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });

    await waitFor(() => rescan.mock.calls.length === 1);
    expect(rescan).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('reopens the spec windows the switch kept closed once after attachment startup', async () => {
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    const reopen = vi
      .spyOn(att.scheduler, 'reopenDisabledSpecs')
      .mockResolvedValue(undefined);
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });

    await waitFor(() => reopen.mock.calls.length === 1);
    expect(reopen).toHaveBeenCalledExactlyOnceWith(path.resolve(WS));
  });

  test('reset stops the completion-intent coordinator', () => {
    const completionIntent = { start: vi.fn(), stop: vi.fn() };
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      completionIntent,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    __registerWorkerAttachmentForTest(WS, att);

    __resetWorkerAttachmentsForTest();

    expect(completionIntent.stop).toHaveBeenCalledTimes(1);
  });

  test('builds a PR poller that stays silent without a subscriber provider', async () => {
    const runtime = createWorkerRuntime();
    const gh = {
      prDetail: vi.fn(),
      openPrForBranch: vi.fn(),
      checkAvailability: vi.fn(async () => ({ state: 'ok', data: true }))
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      gh,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });

    await att.prPoller.tick();

    expect(gh.prDetail).not.toHaveBeenCalled();
  });

  test('toggle→tick dispatches via the real runner with the PR-submit preamble injected (fake spawn)', async () => {
    const accounts = fixtureAccounts();
    vi.spyOn(claudeUsage, 'resolveCswapPath').mockImplementation(
      accounts.resolveCswapPath
    );
    const runtime = createWorkerRuntime();
    const spawn_impl = makeFixtureSpawn({
      file: path.join(FIXTURES, 'claude-success.jsonl')
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd({ S1: { runner: 'claude' } }),
      worktree: fakeWorktree,
      verify: okVerify,
      // This test probes the spawn/preamble wiring, not the admission gate.
      accountCatalog: accounts.accountCatalog,
      admission: { validate: async () => ({ ok: true }) },
      // …nor the base declaration: the temp workspace is not a git repo, so the
      // real resolver would refuse the dispatch before it reaches spawn.
      resolveBase: okBase('main'),
      kvGet: noAccountDefaults,
      spawn_impl
    });
    __registerWorkerAttachmentForTest(WS, att);

    seedQueue(runtime.queueStore, 'S1');
    // 이 테스트가 보는 것은 spawn/preamble 배선이지 대기 진입 유예(§3.3)가
    // 아니다. `[지금 시작]`이 보내는 것과 같은 명시적 실행 지시로 유예를 걷어,
    // 배치와 같은 순간의 tick이 예전처럼 dispatch에 닿게 한다.
    requestStartNow(WS, 'S1', Date.now());
    // tickWorkerQueue is exactly what the worker-queue-toggle handler calls.
    await tickWorkerQueue(WS);

    await waitFor(() => spawn_impl.captured.calls.length > 0);
    const call = spawn_impl.captured.calls[0];
    expect(call.command).toBe('/fixture/cswap');
    // The always-on PR-submit directive reached the SYSTEM channel (UI-rxp3 §2)…
    const system_prompt =
      call.args[call.args.indexOf('--append-system-prompt') + 1];
    expect(system_prompt).toContain('저장소가 요구하는 검증과 리뷰');
    // … the positional argument carries the task and nothing else …
    expect(call.args[call.args.length - 1]).toBe(
      'Bead S1 작업을 계약 네이티브 흐름으로 완료하라.'
    );
    // … and the retired merge-lock protocol did not.
    expect(system_prompt).not.toContain('/api/worker/merge-lock');
    // No per-session worker token is issued any more.
    expect(call.options.env.BDUI_WORKER_TOKEN).toBe(undefined);
  });

  test('tickWorkerQueue is an inert no-op when no attachment is registered', async () => {
    const store = createQueueStore();
    seedQueue(store, 'S1');
    // No registration → no dispatch, no throw (keeps ws-only tests hermetic).
    await expect(tickWorkerQueue(WS)).resolves.toBeUndefined();
  });

  test('stopWorkerAttempt delegates to the registered scheduler.stop', async () => {
    const stop = vi.fn(async () => true);
    __registerWorkerAttachmentForTest(WS, {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop }
    });
    const result = await stopWorkerAttempt(WS, 'att-9');
    expect(result).toBe(true);
    expect(stop).toHaveBeenCalledWith(path.resolve(WS), 'att-9');
  });

  test('stopWorkerAttempt returns false when no attachment is registered', async () => {
    expect(await stopWorkerAttempt(WS, 'att-9')).toBe(false);
  });

  test('reevaluateWorkerProviderSwitches ticks the queue after the switch pass', async () => {
    /** @type {string[]} */
    const order = [];
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        scheduler: {
          reevaluateProviderSwitches: vi.fn(async () => {
            order.push('reevaluate');
          }),
          tick: vi.fn(async (/** @type {string} */ workspace) => {
            order.push(`tick:${workspace}`);
          })
        }
      })
    );

    await reevaluateWorkerProviderSwitches(WS);

    expect(order).toEqual(['reevaluate', `tick:${path.resolve(WS)}`]);
  });

  test('account switch route triggers a follow pass on every attached workspace', async () => {
    const other = path.join(tmp_state, 'other-workspace');
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { reevaluateProviderSwitches: first } })
    );
    __registerWorkerAttachmentForTest(
      other,
      /** @type {any} */ ({
        scheduler: { reevaluateProviderSwitches: second }
      })
    );

    notifyAccountSwitched('codex');
    await new Promise((resolve) => setImmediate(resolve));

    expect(first).toHaveBeenCalledExactlyOnceWith(path.resolve(WS));
    expect(second).toHaveBeenCalledExactlyOnceWith(path.resolve(other));
  });

  test('checks held Claude reviews only for a Claude login switch', async () => {
    const probeClaudeReviews = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        scheduler: { reevaluateProviderSwitches: vi.fn(async () => {}) },
        providerHealth: { probeClaudeReviews }
      })
    );

    notifyAccountSwitched('codex');
    await new Promise((resolve) => setImmediate(resolve));
    expect(probeClaudeReviews).not.toHaveBeenCalled();
    notifyAccountSwitched('claude');
    await new Promise((resolve) => setImmediate(resolve));

    expect(probeClaudeReviews).toHaveBeenCalledTimes(1);
  });

  test('passes execution overrides through the resume attachment boundary', async () => {
    const resume = vi.fn(async () => ({ ok: true, attempt_id: 'att-10' }));
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { resume } })
    );
    const continuation = {
      continuation: /** @type {const} */ ('auto'),
      exec_override: {
        runner: 'claude',
        model: 'opus-4.8',
        effort: 'xhigh',
        claude_account: 'next@example.com'
      }
    };

    const result = await resumeWorkerAttempt(WS, 'att-9', continuation);

    expect(result).toEqual({ ok: true, attempt_id: 'att-10' });
    expect(resume).toHaveBeenCalledWith(
      path.resolve(WS),
      'att-9',
      expect.objectContaining(continuation)
    );
  });

  test('marks the resume click as the person authority to re-run a post-merge job', async () => {
    const resume = vi.fn(async () => ({ ok: true, attempt_id: 'att-9' }));
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { resume } })
    );

    await resumeWorkerAttempt(WS, 'att-9', { continuation: 'auto' });

    expect(resume).toHaveBeenCalledWith(path.resolve(WS), 'att-9', {
      continuation: 'auto',
      job_retry_authorized: true
    });
  });

  test('routes verification to the registered repository without deploying', async () => {
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        repo: WS,
        repoOperationCoordinator: {
          deployCards: () => ({}),
          requestManualVerify: async () => ({ ok: true, operation_id: 'check' })
        }
      })
    );
    const ws = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(ws, { root_dir: WS, db_path: path.join(WS, 'db') });

    await handleWorkerRepoOperationRun(ws, {
      id: 'check',
      type: 'worker-repo-operation-verify-run',
      payload: { repo_id: WS, request_id: 'check-1' }
    });

    expect(JSON.parse(ws.send.mock.calls[0][0]).payload).toMatchObject({
      ok: true,
      operation_id: 'check'
    });
  });

  test('T2 forwards the explicit deploy placement and key over the worker socket', async () => {
    const requestManualDeploy = vi.fn(async () => ({
      ok: true,
      operation_id: 'receipt'
    }));
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        repo: WS,
        scheduler: { observeQuickfixDeployWaits: vi.fn() },
        repoOperationCoordinator: {
          requestManualDeploy,
          reconcile: vi.fn(),
          deployCards: () => ({})
        }
      })
    );
    const ws = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(ws, { root_dir: WS, db_path: path.join(WS, 'db') });
    const payload = { repo_id: WS, request_id: 'click-1', placement: 'front' };

    await handleWorkerRepoOperationRun(ws, {
      id: 'run',
      type: 'worker-repo-operation-deploy-run',
      payload
    });

    expect(requestManualDeploy).toHaveBeenCalledWith(
      expect.objectContaining({ request_id: 'click-1', placement: 'front' })
    );
    expect(JSON.parse(ws.send.mock.calls[0][0]).payload).toMatchObject({
      ok: true,
      operation_id: 'receipt'
    });
  });

  test('startWorkerRepoOperationRun refuses a repo the workspace does not own', async () => {
    const runManualDeploy = vi.fn(async () => ({ ok: true }));
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        repo: '/repo',
        repoOperationCoordinator: { runManualDeploy }
      })
    );

    expect(
      await startWorkerRepoOperationRun(WS, { repo_id: '/other-repo' })
    ).toEqual({ ok: false, reason: 'target_unresolved' });
    expect(runManualDeploy).not.toHaveBeenCalled();
  });

  test('startWorkerRepoOperationRun refuses a click that names no repo', async () => {
    const runManualDeploy = vi.fn(async () => ({ ok: true }));
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        repo: '/repo',
        repoOperationCoordinator: { runManualDeploy }
      })
    );

    expect(
      await Promise.all([
        startWorkerRepoOperationRun(WS, {}),
        startWorkerRepoOperationRun(WS, { repo_id: '' }),
        startWorkerRepoOperationRun(WS, { repo_id: null })
      ])
    ).toEqual([
      { ok: false, reason: 'target_unresolved' },
      { ok: false, reason: 'target_unresolved' },
      { ok: false, reason: 'target_unresolved' }
    ]);
    expect(runManualDeploy).not.toHaveBeenCalled();
  });

  test('startWorkerRepoOperationRun is inert without an attachment', async () => {
    expect(await startWorkerRepoOperationRun(WS, {})).toEqual({
      ok: false,
      reason: 'target_unresolved'
    });
  });

  test('initWorkerRuntime reconciles the attempts a prior run left running', async () => {
    const runtime = createWorkerRuntime();
    seedDetachedAttempt(runtime.queueStore, 'att-1', 'UI-1');
    // Register an attachment whose PID probe sees the recorded PID as dead.
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      probePid: () => ({ alive: false, started_at: null })
    });
    __registerWorkerAttachmentForTest(WS, att);

    runtime.queueStore.setAutoAdvance(WS, true);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(
      () => runtime.queueStore.snapshot(WS).attempts['att-1'].status === 'done'
    );

    const snap = runtime.queueStore.snapshot(WS);
    // The server died with the session, but the PR was already open — the
    // startup pass recovers it instead of failing it.
    expect(snap.pr_wait.map((e) => e.bead_id)).toEqual(['UI-1']);
    expect(snap.auto_advance).toBe(true);
  });

  test('recovers durable control before monitor replay and ordinary reconcile', async () => {
    const runtime = createWorkerRuntime();
    seedDetachedAttempt(runtime.queueStore, 'pause-1', 'UI-pause');
    runtime.queueStore.updateAttempt(WS, {
      attempt_id: 'pause-1',
      patch: {
        session_id: 'sid-pause',
        process_identity: { pid: 4242, pgid: 4242, started_at: 1000 }
      }
    });
    runtime.queueStore.requestAttemptControl(WS, {
      attempt_id: 'pause-1',
      kind: 'pause'
    });
    seedDetachedAttempt(runtime.queueStore, 'orphan-1', 'UI-orphan');
    /** @type {string[]} */
    const order = [];
    const sessionMonitors = {
      start: vi.fn(() => {
        order.push('monitor');
        return true;
      }),
      stop: vi.fn(),
      stopAll: vi.fn()
    };
    const processController = {
      capture: vi.fn(),
      terminate: vi.fn(async () => {
        order.push('control');
        return {
          ok: true,
          state: /** @type {const} */ ('gone'),
          forced: false
        };
      }),
      probe: vi.fn(() => ({ state: /** @type {const} */ ('gone') })),
      signal: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      processController,
      sessionMonitors,
      probePid: () => {
        order.push('reconcile');
        return { alive: true, started_at: 1000 };
      }
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => order.includes('reconcile'));

    expect(order.indexOf('control')).toBeLessThan(order.indexOf('monitor'));
    expect(order.indexOf('monitor')).toBeLessThan(order.indexOf('reconcile'));
    expect(runtime.queueStore.snapshot(WS).attempts['pause-1']).toMatchObject({
      status: 'paused',
      control: { phase: 'done' }
    });
  });

  test('runs the record migration before anything loads the queue file', async () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          'pre-1': { attempt_id: 'pre-1', bead_id: 'UI-1', status: 'done' }
        }
      })
    );
    const runtime = createWorkerRuntime();
    // The stand-in reduces `queue.json` exactly the way the real §8.3 step 4
    // does. If ANY startup step read the file first, the store would answer
    // from the pre-migration cache and still carry `pre-1`.
    const recordRetention = {
      policy: () => ({ archive_days: 30, delete_days: 180 }),
      migrate: vi.fn(() => {
        fs.writeFileSync(queueFilePath(WS), JSON.stringify({ attempts: {} }));
        return { ok: true, skipped: false, records: 1, moved: 0, events: 0 };
      }),
      sweep: vi.fn(async () => ({ archived: 0, deleted: 0, closed: 0 }))
    };
    const repo_operation_archive = {
      sweep: vi.fn(() => ({ archived: 0 }))
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      recordRetention,
      repoOperationArchive: repo_operation_archive
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => recordRetention.sweep.mock.calls.length > 0);

    expect(recordRetention.migrate).toHaveBeenCalledTimes(1);
    expect(repo_operation_archive.sweep).toHaveBeenCalledTimes(1);
    expect(recordRetention.migrate.mock.invocationCallOrder[0]).toBeLessThan(
      repo_operation_archive.sweep.mock.invocationCallOrder[0]
    );
    expect(runtime.queueStore.snapshot(WS).attempts).toEqual({});
  });

  test('archives repo operations every day even when transcript retention fails', async () => {
    const record_retention = {
      policy: () => ({ archive_days: 30, delete_days: 180 }),
      migrate: () => ({
        ok: true,
        skipped: true,
        records: 0,
        moved: 0,
        events: 0
      }),
      sweep: vi.fn(async () => {
        throw new Error('retention unavailable');
      })
    };
    const repo_operation_archive = { sweep: vi.fn(() => ({ archived: 0 })) };
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      recordRetention: record_retention,
      repoOperationArchive: repo_operation_archive,
      getSubscriberCount: () => 0
    });
    __registerWorkerAttachmentForTest(WS, att);
    // Keep the runtime's background observers off the two-day clock.
    vi.useFakeTimers();
    try {
      att.recordRetentionPoller.start();

      await vi.advanceTimersByTimeAsync(
        RECORD_RETENTION_INTERVAL_SECONDS * 1000 - 1
      );
      expect(repo_operation_archive.sweep).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(
        RECORD_RETENTION_INTERVAL_SECONDS * 1000
      );

      expect(repo_operation_archive.sweep).toHaveBeenCalledTimes(2);
      expect(record_retention.sweep).toHaveBeenCalledTimes(2);
    } finally {
      att.recordRetentionPoller.stop();
      vi.useRealTimers();
    }
  });

  test('reads the workspace external PR registry on every archive pass', () => {
    const runtime = createWorkerRuntime();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    const list = vi.spyOn(runtime.externalPrs, 'list').mockReturnValue([]);

    att.repoOperationArchive.sweep();
    att.repoOperationArchive.sweep();

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(1, path.resolve(WS));
    expect(list).toHaveBeenNthCalledWith(2, path.resolve(WS));
  });

  test('migrates legacy queue prompts before startup recovery runs', async () => {
    const runtime = createWorkerRuntime();
    const store = runtime.queueStore;
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'legacy-prompts',
        bead_id: 'UI-1',
        system_prompt: 'saved system',
        task_prompt: 'saved task'
      }
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      recordRetention: {
        policy: () => ({ archive_days: 30, delete_days: 180 }),
        migrate: () => ({
          ok: true,
          skipped: true,
          records: 0,
          moved: 0,
          events: 0
        }),
        sweep: async () => ({ archived: 0, deleted: 0, closed: 0 })
      }
    });
    const recover = vi
      .spyOn(att.scheduler, 'recoverControls')
      .mockImplementation(async () => {
        expect(
          store.snapshot(WS).attempts['legacy-prompts']
        ).not.toHaveProperty('task_prompt');
        expect(
          readAttemptPrompts(WS, 'UI-1', 'legacy-prompts')?.task_prompt
        ).toBe('saved task');
      });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => recover.mock.calls.length > 0);

    expect(store.snapshot(WS).attempts['legacy-prompts']).not.toHaveProperty(
      'system_prompt'
    );
  });

  test('starts no queue reader when the record migration did not finish', async () => {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: {
          'run-1': {
            attempt_id: 'run-1',
            bead_id: 'UI-1',
            status: 'running',
            pid: 4242
          }
        }
      })
    );
    const runtime = createWorkerRuntime();
    const recordRetention = {
      policy: () => ({ archive_days: 30, delete_days: 180 }),
      migrate: vi.fn(() => ({
        ok: false,
        skipped: false,
        records: 0,
        moved: 0,
        events: 0
      })),
      sweep: vi.fn(async () => ({ archived: 0, deleted: 0, closed: 0 }))
    };
    const probePid = vi.fn(() => ({ alive: true, started_at: 1000 }));
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      recordRetention,
      probePid
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => recordRetention.migrate.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 50));

    // The running attempt's recovery probe and the retention pass are both
    // downstream of the migration; neither may run on a workspace still in the
    // pre-migration layout.
    expect(probePid).not.toHaveBeenCalled();
    expect(recordRetention.sweep).not.toHaveBeenCalled();
  });

  test('retires a persisted repair lane before anything else observes it', async () => {
    // The legacy payload lives in a fixture on purpose: it is the one shape
    // that must still name the retired keys, and the identifier gate in
    // `repair-lane-retirement.test.js` allows exactly that file.
    const legacy = JSON.parse(
      fs.readFileSync(
        path.join(FIXTURES, 'legacy-repair-lane-queue.json'),
        'utf8'
      )
    );
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(legacy));
    const runtime = createWorkerRuntime();
    /** @type {string[]} */
    const order = [];
    /** @type {any} */
    let seen_at_stop = null;
    const sessionMonitors = {
      start: vi.fn((/** @type {string} */ _ws, /** @type {any} */ a) => {
        order.push(`monitor:${a.attempt_id}`);
        return true;
      }),
      stop: vi.fn(),
      stopAll: vi.fn()
    };
    const processController = {
      capture: vi.fn(),
      terminate: vi.fn(async () => {
        order.push('stop');
        // Read the FILE, not the store: the ordering claim is about what is
        // still durable at the moment the kill goes out.
        seen_at_stop = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
        return {
          ok: true,
          state: /** @type {const} */ ('gone'),
          forced: false
        };
      }),
      probe: vi.fn(() => ({ state: /** @type {const} */ ('gone') })),
      signal: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      processController,
      sessionMonitors,
      probePid: () => ({ alive: false, started_at: null })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(
      () =>
        runtime.queueStore.snapshot(WS).completion_intents['UI-root']?.phase ===
        'needs_human'
    );

    // Steps 1-2: the stop went out while the whole legacy record — the keys
    // that identify this session — was still on disk, untouched.
    expect(order).toEqual(['stop']);
    expect(seen_at_stop.attempts['att-repair']).toEqual(
      legacy.attempts['att-repair']
    );
    expect(seen_at_stop.completion_intents['UI-root']).toEqual(
      legacy.completion_intents['UI-root']
    );
    // Step 2: the session reaches a terminal status.
    const snap = runtime.queueStore.snapshot(WS);
    expect(snap.attempts['att-repair']).toMatchObject({
      status: 'failed',
      cause: 'repair_lane_retired'
    });
    // Steps 3-4: the terminal reason, and a rewritten record whose EXACT shape
    // is what proves the retired keys are gone.
    expect(
      JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8')).completion_intents[
        'UI-root'
      ]
    ).toEqual({
      target_base: 'main',
      phase: 'needs_human',
      subject: legacy.completion_intents['UI-root'].subject,
      active_op: null,
      auto_resolution: null,
      paused_resolution: null,
      hold: null,
      terminal_reason: {
        reason: 'repair_lane_retired',
        stage: 'repairing',
        failure_key: legacy.completion_intents['UI-root'].active_op.failure_key,
        evidence: null,
        log_path: '/logs/att-repair.log',
        op_id: 'op-1',
        comment_at: null,
        at: expect.any(Number)
      }
    });
    // The whole reason the stop comes first: no monitor may reattach to it.
    expect(order).not.toContain('monitor:att-repair');
  });

  test('leaves the repair record whole when the session refuses to die', async () => {
    const legacy = JSON.parse(
      fs.readFileSync(
        path.join(FIXTURES, 'legacy-repair-lane-queue.json'),
        'utf8'
      )
    );
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(legacy));
    const runtime = createWorkerRuntime();
    const sessionMonitors = {
      start: vi.fn(() => true),
      stop: vi.fn(),
      stopAll: vi.fn()
    };
    const processController = {
      capture: vi.fn(),
      // The pid is still owned: SIGTERM went out and the process is alive.
      terminate: vi.fn(async () => ({
        ok: false,
        state: /** @type {const} */ ('owned'),
        reason: 'still_running'
      })),
      probe: vi.fn(() => ({ state: /** @type {const} */ ('owned') })),
      signal: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      processController,
      sessionMonitors,
      probePid: () => ({ alive: true, started_at: 1000 })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => processController.terminate.mock.calls.length === 1);
    await waitFor(() => runtime.queueStore.snapshot(WS).revision > 0);

    // The attempt keeps its status: terminalizing it would claim a stop that
    // did not happen.
    expect(
      runtime.queueStore.snapshot(WS).attempts['att-repair']
    ).toMatchObject({ status: 'running' });
    expect(
      runtime.queueStore.snapshot(WS).attempts['att-repair'].cause
    ).toBeNull();
    // Still withheld, so nothing downstream sees a half-retired saga…
    expect(runtime.queueStore.snapshot(WS).completion_intents).toEqual({});
    // …and the keys that name the live session are still on disk, which is what
    // lets the next startup try again.
    expect(
      JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8')).completion_intents[
        'UI-root'
      ]
    ).toEqual(legacy.completion_intents['UI-root']);
  });

  test('recovers discard fences before controls and resumes them after monitor replay', async () => {
    const runtime = createWorkerRuntime();
    seedDetachedAttempt(runtime.queueStore, 'att-1', 'UI-1');
    /** @type {string[]} */
    const order = [];
    const discardCoordinator = {
      recoverFences: vi.fn(() => order.push('discard-fence')),
      recover: vi.fn(async () => order.push('discard-drive'))
    };
    const sessionMonitors = {
      start: vi.fn(() => {
        order.push('monitor');
        return true;
      }),
      stop: vi.fn(),
      stopAll: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      discardCoordinator,
      sessionMonitors,
      probePid: () => {
        order.push('reconcile');
        return { alive: true, started_at: 1000 };
      }
    });
    vi.spyOn(att.scheduler, 'recoverControls').mockImplementation(async () => {
      order.push('control');
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => order.includes('reconcile'));

    expect(order).toEqual([
      'discard-fence',
      'control',
      'monitor',
      'discard-drive',
      'reconcile'
    ]);
  });

  test('initWorkerRuntime replays the session log of a running attempt into the usage store (UI-ediw)', async () => {
    const runtime = createWorkerRuntime();
    seedDetachedAttempt(runtime.queueStore, 'att-1', 'UI-1');
    // The raw stream the PRIOR server persisted before it died.
    writeRunnerLine('att-1', {
      type: 'assistant',
      message: {
        id: 'm1',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 10, output_tokens: 4 }
      }
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      // Alive orphan: reconcile leaves it running, so only the replay writes.
      probePid: () => ({ alive: true, started_at: 1000 })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });

    await waitFor(() => runtime.usageStore.get(WS, 'att-1') !== null);
    expect(runtime.usageStore.get(WS, 'att-1')).toMatchObject({
      input_tokens: 10,
      output_tokens: 4,
      replayed: true
    });
    expect(runtime.queueStore.snapshot(WS).attempts['att-1'].status).toBe(
      'running'
    );
  });

  test('initWorkerRuntime reattaches a monitor that continues where the replay stopped (UI-o2yt §3.3)', async () => {
    const runtime = createWorkerRuntime();
    seedDetachedAttempt(runtime.queueStore, 'att-1', 'UI-1');
    writeRunnerLine('att-1', {
      type: 'assistant',
      message: {
        id: 'm1',
        content: [{ type: 'text', text: 'before' }],
        usage: { input_tokens: 10, output_tokens: 4 }
      }
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      probePid: () => ({ alive: true, started_at: 1000 })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => att.sessionMonitors.size() === 1);
    // The orphan keeps writing to the file the previous process could not read.
    /** @type {any[]} */
    const pushed = [];
    runtime.sessionLog.subscribe((a) => pushed.push(a));
    writeRunnerLine('att-1', {
      type: 'assistant',
      message: {
        id: 'm2',
        content: [{ type: 'text', text: 'after' }],
        usage: { input_tokens: 5, output_tokens: 1 }
      }
    });
    att.sessionMonitors.stop(WS, 'att-1');

    // The replay owns the past, the monitor the rest: counted once each.
    expect(runtime.usageStore.get(WS, 'att-1')).toMatchObject({
      input_tokens: 15,
      output_tokens: 5
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].event.message.content[0].text).toBe('after');
  });

  test('initWorkerRuntime does not monitor an attempt the scheduler is running', async () => {
    const runtime = createWorkerRuntime();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({
        file: path.join(FIXTURES, 'claude-success.jsonl')
      }),
      probePid: () => ({ alive: true, started_at: 1000 })
    });
    __registerWorkerAttachmentForTest(WS, att);
    runtime.queueStore.place(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      bead_id: 'UI-1'
    });
    runtime.queueStore.setAutoAdvance(WS, true);
    await tickWorkerQueue(WS);

    initWorkerRuntime({ workspaces: [WS] });

    // Its own engine already reads that log; a monitor would double-broadcast.
    expect(att.sessionMonitors.size()).toBe(0);
  });

  test('initWorkerRuntime leaves a live tally alone instead of replaying over it', async () => {
    const runtime = createWorkerRuntime();
    seedDetachedAttempt(runtime.queueStore, 'att-1', 'UI-1');
    writeRunnerLine('att-1', {
      type: 'assistant',
      message: {
        id: 'm1',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 10, output_tokens: 4 }
      }
    });
    // A tally already in the store belongs to a session THIS process streams.
    runtime.usageStore.record(WS, 'att-1', {
      message_id: 'm1',
      input_tokens: 99,
      output_tokens: 1
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      probePid: () => ({ alive: true, started_at: 1000 })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });

    expect(runtime.usageStore.get(WS, 'att-1')).toMatchObject({
      input_tokens: 99
    });
    expect(runtime.usageStore.get(WS, 'att-1')?.replayed).toBe(undefined);
  });

  test('the periodic reconcile disposes a dead attempt with no subscribers and auto_advance off', async () => {
    vi.useFakeTimers();
    try {
      const runtime = createWorkerRuntime();
      const att = createWorkerAttachment(WS, {
        runtime,
        bd: fakeBd(),
        worktree: fakeWorktree,
        verify: okVerify,
        spawn_impl: makeFixtureSpawn({ lines: [] }),
        probePid: () => ({ alive: false, started_at: null }),
        getSubscriberCount: () => 0
      });
      __registerWorkerAttachmentForTest(WS, att);

      initWorkerRuntime({ workspaces: [WS], getSubscriberCount: () => 0 });
      await vi.advanceTimersByTimeAsync(0);

      // A detached session that outlived the startup pass and died afterwards:
      // nothing in this process holds its handle, so only the timer sees it.
      seedDetachedAttempt(runtime.queueStore, 'att-late', 'UI-late');
      runtime.queueStore.setAutoAdvance(WS, false);

      await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_SECONDS * 1000);

      const snap = runtime.queueStore.snapshot(WS);
      expect(snap.attempts['att-late'].status).toBe('done');
      expect(snap.pr_wait.map((e) => e.bead_id)).toEqual(['UI-late']);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ['다시 돌린다', false],
    ['자동 검증을 끈 저장소에서는 거절한다', true]
  ])('수정된 수동 검증은 배포 없이 %s', async (_, opted_out) => {
    const runtime = createWorkerRuntime();
    const store = runtime.queueStore;
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        readIssue: async (/** @type {string} */ id) => ({
          id,
          status: 'closed'
        })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    const sha = 'a'.repeat(40);
    store.ensureRepoOperation(WS, {
      operation_id: 'verify-one',
      attempt_id: 'verify-one:1',
      repo_id: WS,
      kind: 'verify',
      subjects: [{ bead_id: 'manual', merged_sha: sha }],
      effective_base_sha: sha,
      target_base: 'main',
      target_sha: sha,
      script_mode: '100755',
      script_blob_sha: sha,
      source: 'manual',
      target: 'base_only'
    });
    store.settleRepoOperation(WS, {
      operation_id: 'verify-one',
      attempt_id: 'verify-one:1',
      exit_code: 1,
      signal: null
    });
    store.recordFixWait(WS, 'repo-op:verify-one', {
      bead_id: 'UI-fix',
      rig: WS,
      entered_at: Date.now(),
      failure_identity: 'ident',
      state: 'rerunning',
      chain_head: null,
      attempt_id: null,
      exhausted_reason: null,
      rerun_request_id: 'fix-wait-verify-one-1000',
      used_identities: ['ident']
    });
    const verify = vi
      .spyOn(att.repoOperationCoordinator, 'requestManualVerify')
      .mockResolvedValue({ ok: true, operation_id: 'verify-two' });
    const deploy = vi.spyOn(att.repoOperationCoordinator, 'runManualDeploy');

    store.setRepoOpsOptOut(WS, {
      expected_revision: store.snapshot(WS).revision,
      kind: 'verify',
      opted_out
    });

    await att.scheduler.reconcileInteractiveSessions(WS);
    await new Promise((resolve) => setImmediate(resolve));

    expect(verify.mock.calls).toEqual(
      opted_out ? [] : [['fix-wait-verify-one-1000']]
    );
    expect(
      store.snapshot(WS).fix_waits['repo-op:verify-one'].exhausted_reason
    ).toBe(opted_out ? '재실행 거절 · verify_opted_out' : null);
    expect(deploy).not.toHaveBeenCalled();
  });

  test('reconciles interactive panes every thirty seconds without subscribers', async () => {
    vi.useFakeTimers();
    try {
      const runtime = createWorkerRuntime();
      const att = createWorkerAttachment(WS, {
        runtime,
        bd: fakeBd(),
        worktree: fakeWorktree,
        verify: okVerify,
        spawn_impl: makeFixtureSpawn({ lines: [] }),
        getSubscriberCount: () => 0
      });
      __registerWorkerAttachmentForTest(WS, att);
      initWorkerRuntime({ workspaces: [WS], getSubscriberCount: () => 0 });
      await vi.advanceTimersByTimeAsync(0);
      runtime.queueStore.recordInteractiveSession(WS, {
        bead_id: 'UI-interactive',
        kind: 'resolve',
        provider: 'claude',
        pane_id: '%1',
        tmux_session: 'interactive',
        tmux_window: 'resolve',
        launched_at: 10,
        state: 'live'
      });

      await vi.advanceTimersByTimeAsync(30_000);

      expect(runtime.queueStore.snapshot(WS).interactive_sessions).toEqual({});
      expect(runtime.interactiveLauncher.listPanesExtended).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(['closed', 'resolved'])(
    'observes interactive bead status %s without subscribers or PR automation',
    async (status) => {
      vi.useFakeTimers();
      try {
        const runtime = createWorkerRuntime();
        const readStatus = vi.fn(async () => status);
        vi.mocked(
          runtime.interactiveLauncher.listPanesExtended
        ).mockImplementation(async (marker) => ({
          ok: true,
          rows:
            marker === RESOLVE_PANE_MARKER
              ? [
                  {
                    key: 'UI-interactive',
                    pane: '%1',
                    dead: '0',
                    agent_running: '',
                    agent_attention: '',
                    session: 'interactive',
                    window: 'resolve',
                    cwd: WS,
                    agent_runtime: 'claude',
                    session_id: null,
                    mux: 'tmux'
                  }
                ]
              : []
        }));
        const att = createWorkerAttachment(WS, {
          runtime,
          bd: { ...fakeBd(), readStatus },
          worktree: fakeWorktree,
          verify: okVerify,
          spawn_impl: makeFixtureSpawn({ lines: [] }),
          getSubscriberCount: () => 0
        });
        __registerWorkerAttachmentForTest(WS, att);
        initWorkerRuntime({ workspaces: [WS], getSubscriberCount: () => 0 });
        await vi.advanceTimersByTimeAsync(0);
        runtime.queueStore.recordInteractiveSession(WS, {
          bead_id: 'UI-interactive',
          kind: 'resolve',
          provider: 'claude',
          pane_id: '%1',
          tmux_session: 'interactive',
          tmux_window: 'resolve',
          launched_at: 10,
          state: 'live',
          session_id: 'existing'
        });
        readStatus.mockClear();

        await vi.advanceTimersByTimeAsync(30_000);

        const snapshot = runtime.queueStore.snapshot(WS);
        expect(snapshot.pr_wait).toEqual([]);
        expect(snapshot.auto_merge).toBe(false);
        expect(readStatus).toHaveBeenCalledExactlyOnceWith('UI-interactive');
        expect(
          snapshot.interactive_sessions['UI-interactive:resolve'].settled_by
        ).toBe(status === 'closed' ? 'bd_closed' : null);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  test('wires the detection layer with the attachment git runner and push record (UI-8mvc §3, UI-1xcd §4)', async () => {
    const PINNED = 'a'.repeat(40);
    const MOVED = 'b'.repeat(40);
    const LANDED = 'c'.repeat(40);
    const runtime = createWorkerRuntime();
    // The two leaves the observation spends now: the attachment's own git
    // runner (the reachability query) and the attempt's own push record. If
    // `createWorkerAttachment` stops handing the runner to the scheduler,
    // nothing below is reached and no `base_drift` is written.
    const gitRun = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'merge-base') {
        // The recorded push IS reachable from the tip the base moved to.
        return { code: args[2] === LANDED ? 0 : 1, stdout: '', stderr: '' };
      }
      return { code: 128, stdout: '', stderr: 'unexpected' };
    });
    // The real prevention-layer artefacts: the hook the attempt installed, and
    // the base-destined push its own pre-push script recorded.
    installGuardHook({
      workspace: path.resolve(WS),
      attempt_id: 'att-1',
      repo: '/repo',
      target_base: 'main'
    });
    fs.appendFileSync(
      guardPushLogPath(path.resolve(WS), 'att-1'),
      `${JSON.stringify({
        local_ref: 'HEAD',
        local_oid: LANDED,
        remote_ref: 'refs/heads/main',
        remote_oid: PINNED
      })}\n`
    );
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      probePid: () => ({ alive: false, started_at: null }),
      resolveBase: okBase('main', MOVED),
      gitRun
    });
    seedDetachedAttempt(runtime.queueStore, 'att-1', 'UI-1');
    runtime.queueStore.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { base_oid: PINNED }
    });

    await att.scheduler.reconcile(path.resolve(WS));

    const attempt = runtime.queueStore.snapshot(WS).attempts['att-1'];
    expect(gitRun).toHaveBeenCalledWith(
      ['merge-base', '--is-ancestor', LANDED, MOVED],
      { cwd: '/repo' }
    );
    expect(attempt.base_drift).toEqual({
      pinned: PINNED,
      observed: MOVED,
      landed: true,
      via: 'direct_push',
      pushed: [LANDED],
      shas: [LANDED]
    });
    expect(attempt.cause).toBe('base_landing_detected');
  });
});

describe('worker/attach waiting activity routing (UI-978d §4)', () => {
  /**
   * Build one subscribed attachment holding a foreign prerequisite wait.
   *
   * @param {string|null} issue_prefix
   */
  function waitingActivityAttachment(issue_prefix) {
    foreign_prefix_capture.value = issue_prefix;
    const runtime = createWorkerRuntime();
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      attempt: { attempt_id: 'waiting-1', bead_id: 'UI-waiting' }
    });
    runtime.queueStore.updateAttempt(WS, {
      attempt_id: 'waiting-1',
      patch: {
        status: 'waiting',
        cause: 'prerequisite_unmet',
        cause_detail: {
          blockers: [{ id: 'OWNER-1', rig: 'OWNER', status: 'open' }]
        }
      }
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      watchBeads: vi.fn(() => ({ close: () => {} })),
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    const rescan = vi
      .spyOn(att.scheduler, 'rescanWaiting')
      .mockResolvedValue({ checked: 0, returned: 0 });
    att.beadsChanges.start();
    return { att, rescan };
  }

  test('rescans when a foreign activity prefix matches', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { rescan } = waitingActivityAttachment('OWNER');

    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('ignores a foreign activity prefix mismatch', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { rescan } = waitingActivityAttachment('OTHER');

    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).not.toHaveBeenCalled();
  });

  test('rescans when a foreign activity prefix is unknown', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { rescan } = waitingActivityAttachment(null);

    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('ignores activity from its own root', () => {
    const { rescan } = waitingActivityAttachment('OWNER');

    publishWorkspaceActivity(path.resolve(WS));

    expect(rescan).not.toHaveBeenCalled();
  });

  /**
   * Build one subscribed attachment holding a `prerequisite_unmet` admission
   * and NO attempt — the queue-only shape UI-d3i1 §6.1 adds. The bead is seated
   * in `lane`, so the same fixture also witnesses that a prerequisite wait
   * leaves the waiting position the user chose alone (UI-tjus §3.3).
   *
   * @param {string|null} rig
   * @param {string} [lane] - `'parallel'` or a serial lane id.
   * @param {{ owner_prefix?: string, blocker_id?: string }} [options]
   */
  function admissionActivityAttachment(rig, lane = 'parallel', options = {}) {
    const { owner_prefix = 'OWNER', blocker_id = 'OWNER-1' } = options;
    foreign_prefix_capture.value = owner_prefix;
    const runtime = createWorkerRuntime();
    runtime.queueStore.place(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      bead_id: 'UI-waiting',
      lane
    });
    runtime.queueStore.recordAdmission(WS, {
      bead_id: 'UI-waiting',
      reason: 'prerequisite_unmet',
      blockers: [{ id: blocker_id, rig, status: 'open' }]
    });
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      watchBeads: vi.fn(() => ({ close: () => {} })),
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    const rescan = vi
      .spyOn(att.scheduler, 'rescanWaiting')
      .mockResolvedValue({ checked: 0, returned: 0 });
    att.beadsChanges.start();
    return { rescan, runtime };
  }

  test('rescans when an admission blocker names the moving rig', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { rescan } = admissionActivityAttachment('OWNER');

    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('rescans when a hyphenated-prefix rig blocker moves', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { rescan } = admissionActivityAttachment(
      prefixOfBeadId('claude-swap-3uj'),
      'parallel',
      { owner_prefix: 'claude-swap', blocker_id: 'claude-swap-3uj' }
    );

    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('rescans a serial-lane member waiting on a foreign prerequisite', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { rescan } = admissionActivityAttachment('OWNER', 's1');

    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).toHaveBeenCalledWith(path.resolve(WS));
  });

  test('leaves a serial waiting member in its own lane while the prerequisite stands', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { runtime } = admissionActivityAttachment('OWNER', 's1');

    publishWorkspaceActivity(path.resolve(owner_root));

    const queue = runtime.queueStore.snapshot(WS);
    expect(queue.queue).toEqual([]);
    expect(queue.serial_lanes[0].entries.map((e) => e.bead_id)).toEqual([
      'UI-waiting'
    ]);
  });

  test('leaves a parallel waiting member at its own index while the prerequisite stands', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { runtime } = admissionActivityAttachment('OWNER');

    publishWorkspaceActivity(path.resolve(owner_root));

    const queue = runtime.queueStore.snapshot(WS);
    expect(queue.queue.map((e) => e.bead_id)).toEqual(['UI-waiting']);
    expect(queue.serial_lanes[0].entries).toEqual([]);
  });

  test('ignores an admission holding only same-rig blockers', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { rescan } = admissionActivityAttachment(null);

    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).not.toHaveBeenCalled();
  });

  test('unsubscribes from activity on stop', () => {
    const owner_root = path.join(tmp_state, 'owner');
    const { att, rescan } = waitingActivityAttachment('OWNER');

    att.beadsChanges.stop();
    publishWorkspaceActivity(path.resolve(owner_root));

    expect(rescan).not.toHaveBeenCalled();
  });
});

describe('worker/attach createLiveBd bd show parsing', () => {
  test('reads overlay keys together and observes the next revision independently', async () => {
    const runJson = vi.fn(async () => ({
      code: 0,
      stdoutJson: { id: 'UI-1', metadata: { mode: 'one', count: 2 } }
    }));
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const first = await bd.readMetadataKeys('UI-1', [
      'mode',
      'count',
      'missing'
    ]);
    runJson.mockResolvedValue({
      code: 0,
      stdoutJson: { id: 'UI-1', metadata: { mode: 'two', count: 3 } }
    });
    const next = await bd.readMetadataKeys('UI-1', ['mode']);

    expect(first).toEqual({ mode: 'one', count: '2', missing: null });
    expect(next).toEqual({ mode: 'two' });
    expect(runJson).toHaveBeenCalledTimes(2);
  });

  test('shares ready within a scan and refreshes after a mutation and outside the scan', async () => {
    let lists = 0;
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),

      runJson: asProjected(async (args) => ({
        code: 0,
        stdoutJson:
          args[0] === 'show'
            ? { id: args[1], status: 'open' }
            : [{ id: 'UI-' + ++lists }]
      }))
    });
    const scan = bd.beginScan();

    const one = await scan('UI-1');
    const two = await scan('UI-2');
    const { runBd } = await import('../bd.js');
    await runBd(['update', 'UI-2', '--status', 'open'], {
      cwd: path.join(tmp_state, 'missing')
    }).catch(() => null);
    const changed = await scan('UI-2');
    const fresh = await bd.snapshotBead('UI-3');

    expect([one.ready, two.ready, changed.ready, fresh.ready]).toEqual([
      true,
      false,
      true,
      true
    ]);
    expect(lists).toBe(3);
  });

  test('shares a concurrent scan failure and retries the next observation', async () => {
    let shows = 0;
    const bd = createLiveBd({
      cwd: WS,
      repo: WS,
      resolveBase: okBase('main'),
      runJson: asProjected(async (args) => {
        if (args[0] === 'show' && ++shows === 1) {
          throw new Error('offline');
        }
        return {
          code: 0,
          stdoutJson:
            args[0] === 'show'
              ? { id: 'UI-1', status: 'open' }
              : [{ id: 'UI-1' }]
        };
      })
    });
    const scan = bd.beginScan();

    const results = await Promise.allSettled([scan('UI-1'), scan('UI-1')]);
    const next = await scan('UI-1');

    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(next.ready).toBe(true);
    expect(shows).toBe(2);
  });

  test('readyBeadIds reads one ready payload into an id set', async () => {
    const runJson = vi.fn(async () => ({
      code: 0,
      stdoutJson: [{ id: 'UI-1' }, { id: 'UI-2' }]
    }));
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const ids = await bd.readyBeadIds();

    expect(ids).toEqual(new Set(['UI-1', 'UI-2']));
    expect(runJson).toHaveBeenCalledTimes(1);
    expect(runJson).toHaveBeenCalledWith(
      ['ready', '--limit', '1000', '--json'],
      { cwd: '/ws' }
    );
  });

  test('readyBeadIds throws when bd ready fails', async () => {
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(async () => ({
        code: 1,
        stdoutJson: null,
        stderr: 'busy'
      }))
    });

    await expect(bd.readyBeadIds()).rejects.toThrow(
      'bd ready failed (bd_exit_error)'
    );
  });

  test('snapshotBead normalizes string labels from the issue', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: {
            id: 'UI-1',
            status: 'open',
            labels: ['worker-ineligible', 3, 'frontend'],
            metadata: {}
          }
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(snap.labels).toEqual(['worker-ineligible', 'frontend']);
  });

  test.each([
    ['preset-1', 'preset-1'],
    [undefined, null],
    [7, null]
  ])(
    'snapshotBead carries applied_exec_preset %s as %s',
    async (stored, expected) => {
      const runJson = vi.fn(async (/** @type {string[]} */ args) =>
        args[0] === 'show'
          ? {
              code: 0,
              stdoutJson: {
                id: 'UI-1',
                status: 'open',
                metadata:
                  stored === undefined ? {} : { applied_exec_preset: stored }
              }
            }
          : { code: 0, stdoutJson: [{ id: 'UI-1' }] }
      );
      const bd = createLiveBd({
        cwd: '/ws',
        repo: '/repo',
        resolveBase: okBase('main'),
        runJson: asProjected(runJson)
      });

      const snap = await bd.snapshotBead('UI-1');

      expect(snap.applied_exec_preset).toBe(expected);
    }
  );

  test.each([undefined, null, 'w-0123456789ab'])(
    'preserves external_wait presence in snapshots (%s)',
    async (value) => {
      const runJson = vi.fn(async (/** @type {string[]} */ args) =>
        args[0] === 'show'
          ? {
              code: 0,
              stdoutJson: {
                id: 'UI-1',
                status: 'open',
                metadata: value === undefined ? {} : { external_wait: value }
              }
            }
          : { code: 0, stdoutJson: [{ id: 'UI-1' }] }
      );
      const bd = createLiveBd({
        cwd: '/ws',
        repo: '/repo',
        resolveBase: okBase('main'),
        runJson: asProjected(runJson)
      });

      const snap = await bd.snapshotBead('UI-1');

      expect(Object.hasOwn(snap, 'external_wait')).toBe(value !== undefined);
      expect(snap.external_wait).toBe(value);
    }
  );

  test('snapshotBead carries awaiting_user only when the key exists', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: {
            id: 'UI-1',
            status: 'open',
            metadata: { awaiting_user: 'spec_review_stale:revise' }
          }
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(Object.hasOwn(snap, 'awaiting_user')).toBe(true);
    expect(snap.awaiting_user).toBe('spec_review_stale:revise');
  });

  test('snapshotBead omits the awaiting_user own-property when the key is absent', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: { id: 'UI-1', status: 'open', metadata: {} }
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(Object.hasOwn(snap, 'awaiting_user')).toBe(false);
  });

  test('snapshotBead keeps a null awaiting_user present', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: {
            id: 'UI-1',
            status: 'open',
            metadata: { awaiting_user: null }
          }
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(Object.hasOwn(snap, 'awaiting_user')).toBe(true);
    expect(snap.awaiting_user).toBeNull();
  });

  test('snapshotBead resolves native spec_id and ignores a differing metadata spec_id', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: {
            id: 'UI-1',
            status: 'open',
            spec_id: ' docs/native.md ',
            metadata: {
              route: 'spec_backed',
              spec_id: 'docs/legacy.md',
              spec_review: 'codex@' + 'a'.repeat(40)
            }
          }
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(snap.spec_id).toBe('docs/native.md');
    expect(snap.spec_id_conflict).toBe(false);
  });

  test('snapshotBead unwraps the single-item-array show shape (live bd) — metadata must not be lost', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            {
              id: 'UI-1',
              status: 'open',
              spec_id: 'docs/spec.md',
              metadata: {
                route: 'spec_backed',
                spec_review: 'codex@' + 'a'.repeat(40),
                plan_path: 42,
                plan_review: 42,
                plan_approval: null,
                last_checked_sha: 'malformed'
              }
            }
          ]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });
    const snap = await bd.snapshotBead('UI-1');
    expect(snap.route).toBe('spec_backed');
    expect(snap.spec_id).toBe('docs/spec.md');
    expect(snap.spec_review).toBe('codex@' + 'a'.repeat(40));
    expect(snap.plan_path).toBe(42);
    expect(snap.plan_review).toBe(42);
    expect(snap.plan_approval).toBeNull();
    expect(snap.last_checked_sha).toBe('malformed');
    expect(snap.ready).toBe(true);
  });

  test('snapshotBead carries the issue title for the start notification', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            { id: 'UI-1', status: 'open', title: '워커 알림', metadata: {} }
          ]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(snap.title).toBe('워커 알림');
  });

  test('snapshotBead leaves the title null when the payload carries none', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [{ id: 'UI-1', status: 'open', metadata: {} }]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(snap.title).toBe(null);
  });

  test('snapshotBead extracts every per-step exec metadata key (dotfiles-mqcj)', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            {
              id: 'UI-1',
              status: 'open',
              metadata: {
                orchestration_speed: 'fast',
                spec_review_model: 'codex',
                spec_review_effort: 'high',
                spec_review_speed: 'fast',
                impl_review_model: 'self',
                impl_review_effort: 'low',
                impl_review_speed: 'default',
                plan_review_model: 'fable',
                plan_review_effort: 'xhigh',
                plan_review_speed: 'fast',
                impl_model: 'luna',
                impl_effort: 'max',
                claude_account: 'user@example.com',
                codex_account: 'account-key'
              }
            }
          ]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });
    const snap = await bd.snapshotBead('UI-1');
    for (const stage of ['spec', 'plan']) {
      for (const field of ['model', 'effort', 'speed']) {
        expect(snap).not.toHaveProperty(`${stage}_review_${field}`);
      }
    }
    expect(snap).toMatchObject({
      orchestration_speed: 'fast',
      impl_review_model: 'self',
      impl_review_effort: 'low',
      impl_review_speed: 'default',
      impl_model: 'luna',
      impl_effort: 'max',
      claude_account: 'user@example.com',
      codex_account: 'account-key'
    });
  });

  test('snapshotBead ignores non-string account pins', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            {
              id: 'UI-1',
              status: 'open',
              metadata: { claude_account: 3, codex_account: false }
            }
          ]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(snap.claude_account).toBeUndefined();
    expect(snap.codex_account).toBeUndefined();
  });

  test('snapshotBead no longer reads the retired review_model key', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            {
              id: 'UI-2',
              status: 'open',
              metadata: { review_model: 'opus' }
            }
          ]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-2' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });
    const snap = await bd.snapshotBead('UI-2');
    expect(/** @type {any} */ (snap).review_model).toBeUndefined();
  });

  test('snapshotBead leaves the per-step exec fields undefined when absent', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [{ id: 'UI-3', status: 'open', metadata: {} }]
        };
      }
      return { code: 0, stdoutJson: [] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });
    const snap = await bd.snapshotBead('UI-3');
    expect(snap.spec_review_model).toBeUndefined();
    expect(snap.spec_review_effort).toBeUndefined();
    expect(snap.spec_review_speed).toBeUndefined();
    expect(snap.impl_review_model).toBeUndefined();
    expect(snap.impl_review_effort).toBeUndefined();
    expect(snap.impl_review_speed).toBeUndefined();
    expect(snap.plan_review_model).toBeUndefined();
    expect(snap.plan_review_effort).toBeUndefined();
    expect(snap.plan_review_speed).toBeUndefined();
    expect(snap.impl_model).toBeUndefined();
    expect(snap.impl_effort).toBeUndefined();
  });

  test('snapshotBead carries the quick_fix self-review judgement inputs', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            {
              id: 'UI-7',
              status: 'open',
              issue_type: 'bug',
              metadata: {
                route: 'quick_fix',
                quick_fix_review: `self@${'a'.repeat(12)}`
              }
            }
          ]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-7' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-7');

    expect(snap.issue_type).toBe('bug');
    expect(snap.quick_fix_review).toBe(`self@${'a'.repeat(12)}`);
  });

  test('snapshotBead leaves both quick_fix judgement inputs undefined when absent', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [{ id: 'UI-7', status: 'open', metadata: {} }]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-7' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-7');

    expect(snap.issue_type).toBeUndefined();
    expect(snap.quick_fix_review).toBeUndefined();
  });

  test('snapshotBead delivers a malformed quick_fix_review as present-and-invalid', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            {
              id: 'UI-7',
              status: 'open',
              issue_type: 42,
              metadata: { route: 'quick_fix', quick_fix_review: 42 }
            }
          ]
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-7' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-7');

    expect(snap.quick_fix_review).toBe(42);
    expect(snap.issue_type).toBe(42);
  });

  test('snapshotBead keeps reading the bare-object show shape', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: {
            id: 'UI-2',
            status: 'open',
            metadata: { route: 'full_plan' }
          }
        };
      }
      return { code: 0, stdoutJson: [] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });
    const snap = await bd.snapshotBead('UI-2');
    expect(snap.route).toBe('full_plan');
    expect(snap.blocked).toBe(true);
  });

  test('snapshotBead ignores a bead target_base and uses the repo declaration', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [
            {
              id: 'UI-3',
              status: 'open',
              metadata: { target_base: 'bead/base' }
            }
          ]
        };
      }
      return { code: 0, stdoutJson: [] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('ilsun/dev'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-3');

    expect(snap.target_base).toBe('ilsun/dev');
  });

  test('snapshotBead carries the resolved base_oid for the cut and the pin', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [{ id: 'UI-4', status: 'open', metadata: {} }]
        };
      }
      return { code: 0, stdoutJson: [] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('ilsun/dev', 'c'.repeat(40)),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-4');

    expect(snap.base_oid).toBe('c'.repeat(40));
    expect(snap.base_unresolved).toBe(null);
  });

  test('snapshotBead reports an unresolved base instead of throwing', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [{ id: 'UI-5', status: 'open', metadata: {} }]
        };
      }
      return { code: 0, stdoutJson: [] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: failBase('ref'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-5');

    expect(snap.target_base).toBe('');
    expect(snap.base_unresolved).toBe('base_unresolved:ref');
  });

  test('snapshotBead re-reads the declaration on every snapshot', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: [{ id: 'UI-6', status: 'open', metadata: {} }]
        };
      }
      return { code: 0, stdoutJson: [] };
    });
    let calls = 0;
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: async () => {
        calls += 1;
        return {
          ok: /** @type {const} */ (true),
          base: calls === 1 ? 'main' : 'ilsun/dev',
          declared: calls !== 1,
          remote: 'origin',
          remote_ref: 'refs/remotes/origin/x',
          base_oid: 'd'.repeat(40),
          local_only: false
        };
      },
      runJson: asProjected(runJson)
    });

    const first = await bd.snapshotBead('UI-6');
    const second = await bd.snapshotBead('UI-6');

    expect([first.target_base, second.target_base]).toEqual([
      'main',
      'ilsun/dev'
    ]);
  });
});

describe('worker/attach target base resolution wiring (worker-base-scope-alignment §1)', () => {
  /**
   * @param {Record<string, any>} [options]
   */
  function attach(options = {}) {
    return createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      ...options
    });
  }

  test('reads the target repo declaration rather than the global config', async () => {
    const declaration = path.join(WS, 'docs', 'agents', 'repo-ops.toml');
    fs.mkdirSync(path.dirname(declaration), { recursive: true });
    fs.writeFileSync(declaration, 'base = "ilsun/dev"\n');
    const file_path = path.join(tmp_state, 'config.toml');
    fs.writeFileSync(file_path, '[worker.target_base]\n"/other" = "nope"\n');
    process.env.BDUI_CONFIG_PATH = file_path;
    const att = attach({
      bd: fakeBd(),
      gitRun: async (/** @type {string[]} */ args) => {
        if (args[0] === 'remote') {
          return { code: 0, stdout: 'origin\n', stderr: '' };
        }
        if (args[0] === 'config') {
          return { code: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-parse') {
          return { code: 0, stdout: 'e'.repeat(40), stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });

    const resolved = await att.resolveBase();

    expect(resolved).toMatchObject({ ok: true, base: 'ilsun/dev' });
  });

  test('memoizes the scan resolution but re-resolves on force', async () => {
    let calls = 0;
    const att = attach({
      bd: fakeBd(),
      gitRun: async (/** @type {string[]} */ args) => {
        if (args[0] === 'fetch') {
          calls += 1;
        }
        if (args[0] === 'remote') {
          return { code: 0, stdout: 'origin\n', stearr: '', stderr: '' };
        }
        if (args[0] === 'config') {
          return { code: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-parse') {
          return { code: 0, stdout: 'f'.repeat(40), stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });

    await att.resolveBase();
    await att.resolveBase();
    await att.resolveBase({ force: true });

    expect(calls).toBe(2);
  });

  test('shares one in-flight resolution across concurrent force calls', async () => {
    let fetch_calls = 0;
    let releaseFetch = () => {};
    const fetch_gate = new Promise((resolve) => {
      releaseFetch = () => resolve(undefined);
    });
    const att = attach({
      bd: fakeBd(),
      gitRun: async (/** @type {string[]} */ args) => {
        if (args[0] === 'fetch') {
          fetch_calls += 1;
          await fetch_gate;
        }
        if (args[0] === 'remote') {
          return { code: 0, stdout: 'origin\n', stderr: '' };
        }
        if (args[0] === 'config') {
          return { code: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-parse') {
          return { code: 0, stdout: 'f'.repeat(40), stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });

    const first = att.resolveBase({ force: true });
    const second = att.resolveBase({ force: true });
    releaseFetch();
    const results = await Promise.all([first, second]);

    expect(fetch_calls).toBe(1);
    expect(results[0]).toBe(results[1]);
  });

  test('clears a failed in-flight resolution so a later force call retries', async () => {
    let fetch_calls = 0;
    const att = attach({
      bd: fakeBd(),
      gitRun: async (/** @type {string[]} */ args) => {
        if (args[0] === 'fetch') {
          fetch_calls += 1;
          return {
            code: fetch_calls <= 3 ? 128 : 0,
            stdout: '',
            stderr: 'network unreachable'
          };
        }
        if (args[0] === 'remote') {
          return { code: 0, stdout: 'origin\n', stderr: '' };
        }
        if (args[0] === 'config') {
          return { code: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-parse') {
          return { code: 0, stdout: 'f'.repeat(40), stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });

    const first = await att.resolveBase({ force: true });
    const second = await att.resolveBase({ force: true });

    expect(first).toMatchObject({ ok: false, step: 'fetch' });
    expect(second).toMatchObject({ ok: true });
    expect(fetch_calls).toBe(4);
  });

  test('resolves different repositories independently while one fetch is in flight', async () => {
    const other_workspace = path.join(tmp_state, 'other-workspace');
    let release_first = () => {};
    const first_gate = new Promise((resolve) => {
      release_first = () => resolve(undefined);
    });
    /** @type {string[]} */
    const fetched = [];
    const gitRun = async (
      /** @type {string[]} */ args,
      /** @type {any} */ options
    ) => {
      if (args[0] === 'fetch') {
        fetched.push(String(options?.cwd));
        if (options?.cwd === WS) {
          await first_gate;
        }
      }
      if (args[0] === 'remote') {
        return { code: 0, stdout: 'origin\n', stderr: '' };
      }
      if (args[0] === 'config') {
        return { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') {
        return { code: 0, stdout: 'f'.repeat(40), stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const first = attach({ bd: fakeBd(), gitRun });
    const second = createWorkerAttachment(other_workspace, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      gitRun
    });

    const blocked = first.resolveBase({ force: true });
    const independent = second.resolveBase({ force: true });
    await expect(independent).resolves.toMatchObject({ ok: true });
    expect(fetched).toContain(other_workspace);
    release_first();
    await expect(blocked).resolves.toMatchObject({ ok: true });
  });

  test.each([
    ['network', 'gh_transient'],
    ['rate_limit', 'gh_transient'],
    ['auth', 'gh_auth'],
    ['unknown', 'gh_unknown']
  ])('preserves %s when refusing a launch', async (failure_class, reason) => {
    const att = attach({
      bd: fakeBd(),
      gh: {
        checkAvailability: async () => ({
          state: 'error',
          reason: 'gh_failed',
          failure_class
        })
      }
    });

    const result = await att.admission.validate(
      /** @type {any} */ ({
        route: 'quick_fix',
        description: 'ready',
        repo: '/repo',
        target_base: 'main'
      })
    );

    expect(result).toEqual({ ok: false, reason });
  });

  test('refuses admission with the failing step when the base is unresolved', async () => {
    const att = attach({
      bd: fakeBd(),
      gh: { checkAvailability: async () => ({ state: 'ok' }) }
    });

    const result = await att.admission.validate(
      /** @type {any} */ ({
        repo: '/repo',
        target_base: '',
        base_oid: null,
        base_unresolved: 'base_unresolved:format',
        route: 'full_plan',
        spec_id: 'docs/spec.md',
        spec_review: `codex@${'a'.repeat(40)}`
      })
    );

    expect(result).toEqual({ ok: false, reason: 'base_unresolved:format' });
  });

  test('forwards a snapshot awaiting_user key into admission', async () => {
    const att = attach({
      bd: fakeBd(),
      gh: { checkAvailability: async () => ({ state: 'ok' }) }
    });

    const result = await att.admission.validate(
      /** @type {any} */ ({
        repo: '/repo',
        target_base: 'main',
        base_oid: 'a'.repeat(40),
        base_unresolved: null,
        route: 'spec_backed',
        spec_id: 'docs/spec.md',
        spec_review: `codex@${'b'.repeat(40)}`,
        awaiting_user: 'spec_review_stale:revise'
      })
    );

    expect(result).toEqual({ ok: false, reason: 'awaiting_user' });
  });

  test.each([false, true])(
    'passes the explicit external wait exception to admission (%s)',
    async (allow_external_wait_resume) => {
      const att = attach({
        bd: fakeBd(),
        gh: { checkAvailability: async () => ({ state: 'ok' }) },
        gitRun: async (/** @type {string[]} */ args) => ({
          code: 0,
          stdout:
            args[0] === 'show' ? '---\nscope:\n  - server/worker/\n---\n' : '',
          stderr: ''
        })
      });

      const result = await att.admission.validate(
        /** @type {any} */ ({
          repo: '/repo',
          target_base: 'main',
          base_oid: 'a'.repeat(40),
          base_unresolved: null,
          route: 'spec_backed',
          spec_id: 'docs/spec.md',
          spec_review: `codex@${'b'.repeat(40)}`,
          external_wait: 'w-0123456789ab'
        }),
        undefined,
        { allow_external_wait_resume }
      );

      expect(result).toEqual(
        allow_external_wait_resume
          ? { ok: true }
          : { ok: false, reason: 'external_wait' }
      );
    }
  );

  test('leaves admission unrefused when the snapshot has no awaiting_user key', async () => {
    const att = attach({
      bd: fakeBd(),
      gh: { checkAvailability: async () => ({ state: 'ok' }) },
      gitRun: async (/** @type {string[]} */ args) => ({
        code: 0,
        stdout:
          args[0] === 'show' ? '---\nscope:\n  - server/worker/\n---\n' : '',
        stderr: ''
      })
    });

    const result = await att.admission.validate(
      /** @type {any} */ ({
        repo: '/repo',
        target_base: 'main',
        base_oid: 'a'.repeat(40),
        base_unresolved: null,
        route: 'spec_backed',
        spec_id: 'docs/spec.md',
        spec_review: `codex@${'b'.repeat(40)}`
      })
    );

    expect(result).toEqual({ ok: true });
  });

  test('asks git about the fetched remote tip, not the branch name', async () => {
    /** @type {string[][]} */
    const git_calls = [];
    const att = attach({
      bd: fakeBd(),
      gh: { checkAvailability: async () => ({ state: 'ok' }) },
      gitRun: async (/** @type {string[]} */ args) => {
        git_calls.push(args);
        return { code: 0, stdout: '', stderr: '' };
      }
    });

    await att.admission.validate(
      /** @type {any} */ ({
        repo: '/repo',
        target_base: 'ilsun/dev',
        base_oid: 'a'.repeat(40),
        base_unresolved: null,
        route: 'full_plan',
        spec_id: 'docs/spec.md',
        spec_review: `codex@${'b'.repeat(40)}`
      })
    );

    expect(git_calls[0]).toEqual([
      'rev-parse',
      '--verify',
      '--quiet',
      `${'a'.repeat(40)}^{commit}`
    ]);
  });

  test.each([
    { plan_review: 'astra@0123456789ab', expected: { ok: true } },
    {
      plan_review: 'malformed',
      expected: { ok: false, reason: 'plan_missing' }
    },
    {
      plan_review: undefined,
      expected: { ok: false, reason: 'plan_missing' }
    }
  ])(
    'carries plan_review $plan_review from metadata into admission',
    async ({ plan_review, expected }) => {
      const bd = createLiveBd({
        cwd: '/ws',
        repo: '/repo',
        resolveBase: okBase('main'),
        runJson: asProjected(async (/** @type {string[]} */ args) => ({
          code: 0,
          stdoutJson:
            args[0] === 'show'
              ? {
                  id: 'UI-1',
                  status: 'open',
                  spec_id: 'docs/spec.md',
                  metadata: {
                    route: 'full_plan',
                    spec_review: `astra@${'b'.repeat(40)}`,
                    plan_path: 'docs/plan.md',
                    ...(plan_review === undefined ? {} : { plan_review })
                  }
                }
              : [{ id: 'UI-1' }]
        }))
      });
      const att = attach({
        bd,
        gh: { checkAvailability: async () => ({ state: 'ok' }) },
        gitRun: async () => ({ code: 0, stdout: '', stderr: '' })
      });

      const snap = await bd.snapshotBead('UI-1');
      const result = await att.admission.validate(snap);

      expect(snap.plan_review).toBe(plan_review);
      expect(result).toEqual(expected);
    }
  );

  test('passes plan and cursor snapshot fields into admission', async () => {
    const spec_sha = 'b'.repeat(40);
    const plan_sha = 'c'.repeat(40);
    const cursor_sha = 'd'.repeat(40);
    /** @type {string[][]} */
    const git_calls = [];
    const att = attach({
      bd: fakeBd(),
      gh: { checkAvailability: async () => ({ state: 'ok' }) },
      gitRun: async (/** @type {string[]} */ args) => {
        git_calls.push(args);
        return {
          code: 0,
          stdout:
            args[0] === 'show' ? '---\nscope:\n  - server/worker/\n---\n' : '',
          stderr: ''
        };
      }
    });

    const result = await att.admission.validate(
      /** @type {any} */ ({
        repo: '/repo',
        target_base: 'main',
        base_oid: 'a'.repeat(40),
        base_unresolved: null,
        route: 'full_plan',
        spec_id: 'docs/spec.md',
        spec_review: `codex@${spec_sha}`,
        plan_path: 'docs/plan.md',
        plan_review: 'astra@0123456789ab',
        plan_approval: `user@${plan_sha}`,
        last_checked_sha: cursor_sha
      })
    );

    expect(result).toEqual({ ok: true });
    expect(git_calls).toContainEqual([
      'rev-parse',
      '--verify',
      '--quiet',
      `${plan_sha}^{commit}`
    ]);
    expect(git_calls).toContainEqual([
      'rev-parse',
      '--verify',
      '--quiet',
      `${cursor_sha}^{commit}`
    ]);
    expect(git_calls).toContainEqual([
      'cat-file',
      '-e',
      `${'a'.repeat(40)}:docs/plan.md`
    ]);
    expect(
      git_calls.filter((args) => args[0] === '--literal-pathspecs')
    ).toEqual([
      [
        '--literal-pathspecs',
        'log',
        '--format=%H',
        '--name-only',
        `${cursor_sha}..${'a'.repeat(40)}`,
        '--',
        'docs/spec.md'
      ],
      [
        '--literal-pathspecs',
        'log',
        '--format=%H',
        '--name-only',
        `${cursor_sha}..${'a'.repeat(40)}`,
        '--',
        'docs/plan.md',
        'server/worker/'
      ]
    ]);
  });
});

describe('worker/attach createLiveBd fail-visible snapshots', () => {
  /**
   * @param {Record<string, any>} by_command - Keyed by the bd subcommand.
   */
  function runnerFor(by_command) {
    return vi.fn(async (/** @type {string[]} */ args) => by_command[args[0]]);
  }

  /**
   * @param {(args: string[], options?: any) => Promise<any>} runJson
   */
  function bdWith(runJson) {
    return createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });
  }

  test('throws when bd show exits non-zero', async () => {
    const runJson = runnerFor({
      show: { code: 1, stderr: 'bd down' },
      ready: { code: 0, stdoutJson: [] }
    });

    await expect(bdWith(runJson).snapshotBead('UI-1')).rejects.toThrow(
      /bd show UI-1 failed \(bd_exit_error\)/
    );
  });

  test('throws when bd show returns an unreadable payload', async () => {
    const runJson = runnerFor({
      show: { code: 0, stdoutJson: 'nonsense' },
      ready: { code: 0, stdoutJson: [] }
    });

    await expect(bdWith(runJson).snapshotBead('UI-1')).rejects.toThrow(
      /bd show UI-1 failed \(bd_json_shape_invalid\)/
    );
  });

  test('throws when bd ready exits non-zero instead of reading as not-ready', async () => {
    const runJson = runnerFor({
      show: { code: 0, stdoutJson: [{ id: 'UI-1', status: 'open' }] },
      ready: { code: 1, stderr: 'bd down' }
    });

    // A bd outage must reach the scheduler as `bd_snapshot_failed`, never as a
    // bead that merely is not in the ready list.
    await expect(bdWith(runJson).snapshotBead('UI-1')).rejects.toThrow(
      /bd ready failed \(bd_exit_error\)/
    );
  });

  test('throws when bd ready returns an unreadable payload', async () => {
    const runJson = runnerFor({
      show: { code: 0, stdoutJson: [{ id: 'UI-1', status: 'open' }] },
      ready: { code: 0, stderr: 'Invalid JSON from bd' }
    });

    await expect(bdWith(runJson).snapshotBead('UI-1')).rejects.toThrow(
      /bd ready failed \(bd_json_shape_invalid\)/
    );
  });

  test('throws when bd ready returns an object with no row list', async () => {
    const runJson = runnerFor({
      show: { code: 0, stdoutJson: [{ id: 'UI-1', status: 'open' }] },
      ready: { code: 0, stdoutJson: { ready: 'not-an-array' } }
    });

    // An unknown shape read as an empty ready set would report a bd fault as a
    // queue full of not-ready beads.
    await expect(bdWith(runJson).snapshotBead('UI-1')).rejects.toThrow(
      /bd ready failed \(bd_json_shape_invalid\)/
    );
  });

  test('reads an empty ready array as nothing runnable', async () => {
    const runJson = runnerFor({
      show: { code: 0, stdoutJson: [{ id: 'UI-1', status: 'open' }] },
      ready: { code: 0, stdoutJson: [] }
    });

    const snap = await bdWith(runJson).snapshotBead('UI-1');

    expect(snap.ready).toBe(false);
  });
});

describe('worker/attach external scan excludes worker-owned beads (UI-b8n8)', () => {
  const PR_URL = 'https://github.com/o/r/pull/9';

  /**
   * @param {any} runtime
   * @param {string[]} bead_ids
   */
  function attachScanning(runtime, bead_ids) {
    return createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        scanBeads: async () => ({
          pr_rows: bead_ids.map((bead_id) => ({ bead_id, pr_url: PR_URL })),
          statuses: Object.fromEntries(bead_ids.map((id) => [id, 'resolved']))
        })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
  }

  /**
   * Record a live (non-terminal) attempt — the durable shape a session in PR
   * Delivery leaves behind while it is still running.
   *
   * @param {any} store
   * @param {string} bead_id
   * @param {string} status
   */
  function seedAttempt(store, bead_id, status) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: `att-${bead_id}`, bead_id }
    });
    store.updateAttempt(WS, {
      attempt_id: `att-${bead_id}`,
      patch: { status, repo: '/repo' }
    });
  }

  test('skips a bead whose attempt is still live', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanning(runtime, ['S1']);
    seedAttempt(runtime.queueStore, 'S1', 'running');

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.list(WS)).toEqual([]);
  });

  test('registers the bead once its attempt is terminal', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanning(runtime, ['S1']);
    seedAttempt(runtime.queueStore, 'S1', 'done');

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.list(WS).map((r) => r.bead_id)).toEqual(['S1']);
  });

  test('shelves a session PR the user decides about as soon as it is registered, with nobody watching (UI-yvny §3)', async () => {
    const runtime = createWorkerRuntime();
    const prDetail = vi.fn();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        readIssue: async () => ({
          status: 'resolved',
          metadata: { pr_url: PR_URL, merge_decision: 'user' }
        }),
        scanBeads: async () => ({
          pr_rows: [{ bead_id: 'S1', pr_url: PR_URL }],
          statuses: { S1: 'resolved' }
        })
      },
      gh: { prDetail, repoSlug: async () => 'o/r' },
      notify: { enabled: () => false, prWaitEntered: async () => {} },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });

    await att.refreshExternalPrs();

    await vi.waitFor(() =>
      expect(runtime.queueStore.snapshot(WS).merge_shelved).toMatchObject({
        S1: { source: 'merge_decision' }
      })
    );
    expect(prDetail).not.toHaveBeenCalled();
  });

  test('keeps a cancelled session PR out when its registry row returns at the same head', async () => {
    const runtime = getWorkerRuntime();
    const store = runtime.queueStore;
    const bd_rows = ['S1'];
    const att = attachScanning(runtime, bd_rows);
    const bead_id = 'S1';
    const head_sha = 'a'.repeat(40);
    const base_sha = 'b'.repeat(40);
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    const enrolled = store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id,
          external: true,
          head_sha,
          target_base: 'main',
          review_hold: true,
          completion: {
            source_attempt_id: null,
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id,
              pr_url: PR_URL,
              head_sha,
              base_sha,
              merged_sha: null
            }
          }
        }
      ]
    });
    expect(enrolled.ok).toBe(true);
    const intent = enrolled.queue.completion_intents[bead_id];
    const hold_reason = 'review_receipt_missing';
    await att.completionActionDriver.onAction(
      bead_id,
      { kind: 'needs_human', reason: hold_reason },
      intent
    );
    store.setMergeHold(WS, {
      bead_id,
      hold: { reason: hold_reason, head_sha },
      at: Date.now()
    });
    const claim = store.claimAutoReviewDispatch(WS, {
      bead_id,
      attempt_id: 'review:1',
      expected: {
        authority_id: enrolled.queue.merge_queue[0].authority?.id ?? '',
        authority_source: 'automatic',
        hold_reason,
        head_sha
      }
    });
    expect(claim.ok).toBe(true);
    await att.refreshExternalPrs();
    expect(runtime.externalPrs.list(WS)).toEqual([]);
    const cancelled = store.cancelMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      bead_id
    });
    expect(cancelled.queue.auto_merge_skips[bead_id]?.reason).toBe(
      'review_hold_cancelled'
    );
    expect(cancelled.cancelled_attempt_ids).toEqual(['review:1']);
    att.autoMerge.enroll();
    await att.refreshExternalPrs();
    expect(runtime.externalPrs.list(WS).map((row) => row.bead_id)).toEqual([
      bead_id
    ]);
    runtime.prObservations.record(WS, bead_id, {
      pr: {
        number: 9,
        url: PR_URL,
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: bead_id,
        head_sha,
        base_ref: 'main'
      },
      session_base_sha: base_sha,
      review_receipt: { state: 'missing', head_sha },
      merge_decision: { pending: false, reason: null }
    });

    const result = att.autoMerge.enroll();

    expect(result.queued).toBe(0);
    expect(result.queue.auto_merge_skips[bead_id]?.head_sha).toBe(head_sha);
    await vi.waitFor(() => {
      expect(Date.now()).toBeGreaterThan(
        cancelled.queue.auto_merge_skips[bead_id].at
      );
    });
    bd_rows.pop();
    await att.refreshExternalPrs();
    expect(
      att.autoMerge.enroll().queue.auto_merge_skips[bead_id]
    ).toBeUndefined();
  });

  test('keeps registering the beads the worker does not own', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanning(runtime, ['S1', 'X1']);
    seedAttempt(runtime.queueStore, 'S1', 'running');

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.list(WS).map((r) => r.bead_id)).toEqual(['X1']);
  });

  test('skips a bead the worker claimed while the scan was observing receipts', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanning(runtime, ['S1']);
    // The receipt observation is awaited, so a dispatch can land between the
    // first exclusion and the registration. The DECIDING read is the second.
    const owned = vi
      .spyOn(att.scheduler, 'externalProtectedBeadIds')
      .mockImplementationOnce(() => new Set())
      .mockImplementation(() => new Set(['S1']));

    await att.refreshExternalPrs();

    expect(owned).toHaveBeenCalledTimes(2);
    expect(runtime.externalPrs.list(WS)).toEqual([]);
  });

  test('keeps the previous rows when the protection set cannot be read', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanning(runtime, ['X1']);
    await att.refreshExternalPrs();
    expect(runtime.externalPrs.list(WS).map((r) => r.bead_id)).toEqual(['X1']);
    vi.spyOn(att.scheduler, 'externalProtectedBeadIds').mockImplementation(
      () => {
        throw new Error('snapshot unreadable');
      }
    );

    await att.refreshExternalPrs();

    // Fail-closed: registering the whole scan is the unsafe side, so the stale
    // rows stay for one pass rather than being replaced blind.
    expect(runtime.externalPrs.list(WS).map((r) => r.bead_id)).toEqual(['X1']);
  });

  test('still sweeps the closed queue when the protection set is unreadable', async () => {
    const runtime = createWorkerRuntime();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        scanBeads: async () => ({ pr_rows: [], statuses: { S1: 'closed' } })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
    seedQueue(runtime.queueStore, 'S1');
    vi.spyOn(att.scheduler, 'externalProtectedBeadIds').mockImplementation(
      () => {
        throw new Error('snapshot unreadable');
      }
    );

    await att.refreshExternalPrs();

    // The sweep reads the caller's own `statuses`; it does not depend on the
    // registry the exclusion guards.
    expect(runtime.queueStore.snapshot(WS).done.map((e) => e.bead_id)).toEqual([
      'S1'
    ]);
  });
});

describe('worker/attach external scan receipt observation (UI-17mj §2.2)', () => {
  const PR_URL = 'https://github.com/o/r/pull/9';
  const QUICK_FIX_RECEIPT = `main:quick_fix_default@${'a'.repeat(40)}`;

  beforeEach(() => {
    receipt_check_capture.calls = [];
    receipt_check_capture.throws = false;
  });

  /**
   * An attachment whose scan reports ONE external row, with whatever receipt
   * metadata the current `metadata` holder carries.
   *
   * @param {any} runtime
   * @param {{ value: Record<string, string>|undefined }} metadata
   */
  function attachScanningMetadata(runtime, metadata) {
    return createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        scanBeads: async () => ({
          pr_rows: [
            {
              bead_id: 'X1',
              pr_url: PR_URL,
              ...(metadata.value === undefined
                ? {}
                : { metadata: metadata.value })
            }
          ],
          statuses: { X1: 'resolved' }
        })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
  }

  test('observes a backed quick_fix receipt as ok', async () => {
    const runtime = createWorkerRuntime();
    // The whole receipt projection matters: `main:*` rests on `route`, so a scan
    // that forwarded only `exec_receipt` would call this bead unbacked.
    const att = attachScanningMetadata(runtime, {
      value: { route: 'quick_fix', exec_receipt: QUICK_FIX_RECEIPT }
    });

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.get(WS, 'X1')?.receipt_check).toMatchObject({
      ok: true,
      probe_error: false
    });
  });

  test('skips the check while every backing key is unchanged', async () => {
    const runtime = createWorkerRuntime();
    const metadata = {
      value: { route: 'quick_fix', exec_receipt: QUICK_FIX_RECEIPT }
    };
    const att = attachScanningMetadata(runtime, metadata);
    await att.refreshExternalPrs();

    await att.refreshExternalPrs();

    expect(receipt_check_capture.calls.length).toBe(1);
    expect(runtime.externalPrs.get(WS, 'X1')?.receipt_check).toMatchObject({
      ok: true
    });
  });

  test('re-checks when one backing key changes', async () => {
    const runtime = createWorkerRuntime();
    /** @type {{ value: Record<string, string>|undefined }} */
    const metadata = {
      value: { route: 'quick_fix', exec_receipt: QUICK_FIX_RECEIPT }
    };
    const att = attachScanningMetadata(runtime, metadata);
    await att.refreshExternalPrs();

    metadata.value = {
      route: 'quick_fix',
      exec_receipt: QUICK_FIX_RECEIPT,
      impl_dispatch: 'main'
    };
    await att.refreshExternalPrs();

    expect(receipt_check_capture.calls.length).toBe(2);
  });

  test('records a probe error when the check throws', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanningMetadata(runtime, {
      value: { route: 'quick_fix', exec_receipt: QUICK_FIX_RECEIPT }
    });
    receipt_check_capture.throws = true;

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.get(WS, 'X1')?.receipt_check).toMatchObject({
      probe_error: true,
      checks: { probe_error_detail: 'check_threw' }
    });
  });

  test('registers the row even when the check throws', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanningMetadata(runtime, {
      value: { route: 'quick_fix', exec_receipt: QUICK_FIX_RECEIPT }
    });
    receipt_check_capture.throws = true;

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.list(WS).map((r) => r.bead_id)).toEqual(['X1']);
  });

  test('claims nothing for a scan that carries no metadata at all', async () => {
    const runtime = createWorkerRuntime();
    const att = attachScanningMetadata(runtime, { value: undefined });

    await att.refreshExternalPrs();

    expect(receipt_check_capture.calls.length).toBe(0);
    expect(runtime.externalPrs.get(WS, 'X1')).toMatchObject({
      receipt_key: null,
      receipt_check: null
    });
  });
});

describe('worker/attach closed-queue sweep trigger (UI-m6bg)', () => {
  /**
   * An attachment whose only bd surface is the whole-list scan the poller pass
   * already makes — the seam the sweep rides.
   *
   * @param {any} runtime
   * @param {() => Promise<any>} scanBeads
   */
  function attachWithScan(runtime, scanBeads) {
    return createWorkerAttachment(WS, {
      runtime,
      bd: { ...fakeBd(), scanBeads },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });
  }

  test('one scan moves a closed queue row into the done lane', async () => {
    const runtime = createWorkerRuntime();
    const scanBeads = vi.fn(async () => ({
      pr_rows: [],
      statuses: { S1: 'closed' }
    }));
    const att = attachWithScan(runtime, scanBeads);
    seedQueue(runtime.queueStore, 'S1');

    await att.refreshExternalPrs();

    const snap = runtime.queueStore.snapshot(WS);
    expect(snap.queue.map((e) => e.bead_id)).toEqual([]);
    expect(snap.done.map((e) => e.bead_id)).toEqual(['S1']);
    expect(scanBeads).toHaveBeenCalledTimes(1);
  });

  test('cleans up with auto_advance off, where no tick pass ever runs', async () => {
    const runtime = createWorkerRuntime();
    const att = attachWithScan(runtime, async () => ({
      pr_rows: [],
      statuses: { S1: 'closed' }
    }));
    seedQueue(runtime.queueStore, 'S1');
    runtime.queueStore.setAutoAdvance(WS, false);
    await tickWorkerQueue(WS);
    expect(runtime.queueStore.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(
      ['S1']
    );

    await att.refreshExternalPrs();

    expect(runtime.queueStore.snapshot(WS).done.map((e) => e.bead_id)).toEqual([
      'S1'
    ]);
  });

  test('spends no bd process per queued bead — the scan IS the read', async () => {
    const runtime = createWorkerRuntime();
    const scanBeads = vi.fn(async () => ({
      pr_rows: [],
      statuses: { S1: 'closed', S2: 'closed', S3: 'closed' }
    }));
    const att = attachWithScan(runtime, scanBeads);
    for (const id of ['S1', 'S2', 'S3']) {
      seedQueue(runtime.queueStore, id);
    }

    await att.refreshExternalPrs();

    expect(scanBeads).toHaveBeenCalledTimes(1);
    expect(runtime.queueStore.snapshot(WS).done.map((e) => e.bead_id)).toEqual([
      'S1',
      'S2',
      'S3'
    ]);
  });

  test('keeps the foreign target of a deferred pinned PR bead after a scan (UI-0d9i §3.4)', async () => {
    const runtime = createWorkerRuntime();
    const pins = {
      foreign_repo: 'git@github.com:acme/research-repo-template.git',
      foreign_path: '/tmp/example/research-repo-template',
      foreign_base: 'main'
    };
    const pr_url = 'https://github.com/acme/research-repo-template/pull/4';
    const att = attachWithScan(runtime, async () => ({
      pr_rows: [],
      deferred_pr_rows: [{ bead_id: 'D1', pr_url, metadata: pins }],
      statuses: { D1: 'deferred' }
    }));

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.targetOf(WS, 'D1')).toMatchObject({
      state: 'ok',
      target: { slug: 'acme/research-repo-template' }
    });
  });

  test('leaves a deferred PR bead out of the external registry (UI-0d9i §3.4)', async () => {
    const runtime = createWorkerRuntime();
    const att = attachWithScan(runtime, async () => ({
      pr_rows: [],
      deferred_pr_rows: [
        {
          bead_id: 'D1',
          pr_url: 'https://github.com/o/r/pull/4',
          metadata: {}
        }
      ],
      statuses: { D1: 'deferred' }
    }));

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.get(WS, 'D1')).toBeNull();
  });

  test('a failed scan mutates nothing', async () => {
    const runtime = createWorkerRuntime();
    const att = attachWithScan(runtime, async () => {
      throw new Error('bd down');
    });
    seedQueue(runtime.queueStore, 'S1');
    const revision = runtime.queueStore.snapshot(WS).revision;

    await expect(att.refreshExternalPrs()).rejects.toThrow(/bd down/);

    expect(runtime.queueStore.snapshot(WS).revision).toBe(revision);
    expect(runtime.queueStore.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(
      ['S1']
    );
  });

  test('does not apply statuses from a generation fenced by a newer mutation', async () => {
    const runtime = createWorkerRuntime();
    const att = attachWithScan(runtime, async () => ({
      generation: 3,
      fresh: false,
      pr_rows: [],
      statuses: { S1: 'closed' }
    }));
    seedQueue(runtime.queueStore, 'S1');

    await att.refreshExternalPrs();

    expect(runtime.queueStore.snapshot(WS).queue.map((e) => e.bead_id)).toEqual(
      ['S1']
    );
    expect(runtime.queueStore.snapshot(WS).done).toEqual([]);
  });

  test('registers an external row for a bead the worker never ran', async () => {
    const runtime = createWorkerRuntime();
    const att = attachWithScan(runtime, async () => ({
      pr_rows: [{ bead_id: 'X1', pr_url: 'https://github.com/o/r/pull/9' }],
      statuses: { X1: 'resolved' }
    }));

    await att.refreshExternalPrs();

    expect(runtime.externalPrs.list(WS).map((r) => r.bead_id)).toEqual(['X1']);
  });

  test('an older scan settling last never applies its stale status', async () => {
    const runtime = createWorkerRuntime();
    /** @type {((value: any) => void)[]} */
    const gate = [];
    const att = attachWithScan(
      runtime,
      () =>
        new Promise((resolve) => {
          gate.push(resolve);
        })
    );
    seedQueue(runtime.queueStore, 'S1');

    const stale = att.refreshExternalPrs();
    const fresh = att.refreshExternalPrs();
    await waitFor(() => gate.length === 2);
    // Newest first: the reopened reading wins and the older `closed` one, which
    // settles after it, must not move the row.
    gate[1]({ pr_rows: [], statuses: { S1: 'open' } });
    await fresh;
    gate[0]({ pr_rows: [], statuses: { S1: 'closed' } });
    await stale;

    const snap = runtime.queueStore.snapshot(WS);
    expect(snap.queue.map((e) => e.bead_id)).toEqual(['S1']);
    expect(snap.done).toEqual([]);
  });
});

describe('worker/attach direct session notices (UI-r7q6)', () => {
  test('posts what sessions delivered between two bead scans', async () => {
    const runtime = createWorkerRuntime();
    const pr_url = 'https://github.com/o/r/pull/9';
    const sha = 'c'.repeat(40);
    /** @type {string[]} */
    const posts = [];
    /** @type {Record<string, any>[]} */
    let rows = [];
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        scanBeads: createBdMetadata({
          runJson: async () => ({
            ok: true,
            data: rows,
            protocol: { format: 'bare', schema_version: null }
          })
        }).scanBeads
      },
      notify: createNotifier({
        getConfig: () => ({
          worker_notify: { enabled: true, cmd: ['discord'] }
        }),
        notices: runtime.channelNotices,
        spawnImpl: (_command, args) => {
          posts.push(String(args.at(-1)));
          return { on() {}, unref() {} };
        }
      }),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      gitRun: async (/** @type {string[]} */ args) => ({
        code: 0,
        stdout:
          args[0] === 'for-each-ref'
            ? 'refs/heads/main refs/remotes/origin/main\n'
            : args[0] === 'log'
              ? `${sha} 1 고친다 (S2)\n`
              : '',
        stderr: ''
      })
    });
    // The Worker's own review of the session's PR is running.
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      attempt: { attempt_id: 'review-1', bead_id: 'S1', kind: 'review_session' }
    });
    runtime.queueStore.updateAttempt(WS, {
      attempt_id: 'review-1',
      patch: { status: 'running' }
    });
    await att.refreshExternalPrs();
    await waitFor(
      () => runtime.channelNotices.get(`direct_scan_start:${WS}`) !== null
    );
    rows = [
      {
        id: 'S1',
        title: '세션이 낸 PR',
        status: 'resolved',
        metadata: { pr_url }
      },
      {
        id: 'S2',
        title: '세션이 반영한 수정',
        status: 'closed',
        created_at: '2026-12-01T00:00:00Z',
        closed_at: new Date(Date.now() + 60_000).toISOString(),
        metadata: { route: 'quick_fix', session_ref: 'codex:s-1@host' }
      }
    ];

    await att.refreshExternalPrs();
    await waitFor(() => posts.length === 2);

    expect(posts).toEqual([
      [
        '🤖 📬 PR 제출 — S1 세션이 낸 PR',
        pr_url,
        '리포: workspace',
        '실행: 직접 세션'
      ].join('\n'),
      [
        '🤖 ✅ 착지 완료 — S2 세션이 반영한 수정',
        `착지: ${sha}`,
        '리포: workspace',
        '실행: 직접 세션 (codex)'
      ].join('\n')
    ]);
  });
});

describe('worker/attach external registry wiring (UI-wwby)', () => {
  const PR_URL = 'https://github.com/o/r/pull/9';

  /**
   * A real attachment whose bd scan registers ONE external row — so the driver
   * and the cleanup both see the registry `attach.js` actually wired, not a
   * stub the test handed them.
   *
   * @param {any} runtime
   * @param {string} bead_id
   */
  function attachWithExternalRow(runtime, bead_id) {
    return createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        scanBeads: async () => ({
          pr_rows: [{ bead_id, pr_url: PR_URL }],
          statuses: { [bead_id]: 'resolved' }
        })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      gh: /** @type {any} */ ({
        checkAvailability: async () => ({ state: 'ok', data: true })
      })
    });
  }

  test('gives the merge driver a repo-backed base containment probe', async () => {
    const runtime = createWorkerRuntime();
    merge_queue_capture.deps = null;

    attachWithExternalRow(runtime, 'X1');

    // 연결을 빠뜨리면 모든 재충돌이 세션 라운드로 과금된다(UI-p49g §4.1).
    expect(typeof merge_queue_capture.deps.baseContained).toBe('function');
  });

  test('connects the completion gate to the merge driver', async () => {
    const att = attachWithExternalRow(createWorkerRuntime(), 'X1');
    const completionGate = vi
      .spyOn(att.prActions, 'completionGate')
      .mockResolvedValue({ ok: true, authority_unreadable: true });

    const verdict = await merge_queue_capture.deps.completionGate?.('X1');

    expect(completionGate).toHaveBeenCalledExactlyOnceWith('X1');
    expect(verdict).toEqual({ ok: true, authority_unreadable: true });
  });

  test.each([
    {
      condition: 'current',
      receipt_base: 'a',
      receipt_head: 'b',
      ok: true,
      expected: 'verified-op'
    },
    {
      condition: 'old base',
      receipt_base: 'c',
      receipt_head: 'b',
      ok: true,
      expected: null
    },
    {
      condition: 'old head',
      receipt_base: 'a',
      receipt_head: 'c',
      ok: true,
      expected: null
    },
    {
      condition: 'failed',
      receipt_base: 'a',
      receipt_head: 'b',
      ok: false,
      expected: null
    }
  ])(
    'exposes a verification wake for $condition evidence',
    ({ receipt_base, receipt_head, ok, expected }) => {
      const runtime = createWorkerRuntime();
      attachWithExternalRow(runtime, 'X1');
      recordRepoOpsDisplay(WS, {
        status: 'resolved',
        source_path: 'repo-ops/config.toml',
        base_ref: 'main',
        base_sha: 'a'.repeat(40),
        verify: { script: 'repo-ops/script/verify', timeout_ms: 1000 },
        deploy: null,
        error_code: null
      });
      runtime.prObservations.record(WS, 'X1', {
        error: null,
        pr: /** @type {any} */ ({
          number: 9,
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_sha: 'b'.repeat(40),
          base_ref: 'main'
        }),
        review_receipt: { state: 'current', head_sha: 'b'.repeat(40) }
      });
      runtime.prObservations.recordVerify(WS, 'X1', {
        operation_id: 'verified-op',
        effective_base_sha: receipt_base.repeat(40),
        head_sha: receipt_head.repeat(40),
        state: ok ? 'succeeded' : 'failed',
        ok,
        reason: ok ? 'succeeded' : 'failed',
        at: 1
      });

      const operation = merge_queue_capture.deps.verifiedOperation('X1');

      expect(operation).toBe(expected);
    }
  );

  test('gives the merge driver a registry-backed isExternalRow', async () => {
    const runtime = createWorkerRuntime();
    const att = attachWithExternalRow(runtime, 'X1');
    runtime.queueStore.enqueueMerge(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      entries: [{ bead_id: 'X1', external: true }]
    });

    // The merge refuses (no real PR behind the fakes) and no observation exists,
    // so the head SHA is unreadable — the branch `isExternalRow` decides.
    await att.mergeQueue.kick();

    // HALTED, not dequeued: the poller does observe a live registry row, so the
    // halt has an end. Drop the dep in `attach.js` and this becomes a dequeue.
    expect(
      runtime.queueStore
        .snapshot(WS)
        .merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['X1']);
  });

  test('dequeues instead once the registry row is gone', async () => {
    const runtime = createWorkerRuntime();
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        scanBeads: async () => ({ pr_rows: [], statuses: {} })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      gh: /** @type {any} */ ({
        checkAvailability: async () => ({ state: 'ok', data: true })
      })
    });
    runtime.queueStore.enqueueMerge(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      entries: [{ bead_id: 'X1', external: true }]
    });

    await att.mergeQueue.kick();

    // Nothing observes it, so halting would be permanent — the head leaves.
    expect(runtime.queueStore.snapshot(WS).merge_queue).toEqual([]);
  });

  test('gives the PR actions a registry-backed drop', async () => {
    const runtime = createWorkerRuntime();
    /** @type {Record<string, string>} */
    const bd_status = { X1: 'resolved' };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        scanBeads: async () => ({
          pr_rows: [{ bead_id: 'X1', pr_url: PR_URL }],
          statuses: { X1: 'resolved' }
        }),
        listChildren: async () => [],
        setStatus: async (
          /** @type {string} */ id,
          /** @type {string} */ status
        ) => {
          bd_status[id] = status;
        },
        readStatus: async (/** @type {string} */ id) => bd_status[id],
        readIssue: async (/** @type {string} */ id) => ({
          id,
          labels: [],
          metadata: { pr_url: PR_URL }
        })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      gitRun: async (/** @type {string[]} */ args) => {
        if (args[0] === 'show' && args[1]?.endsWith(':repo-ops/config.toml')) {
          return { code: 128, stdout: '', stderr: 'missing' };
        }
        return {
          code: 0,
          stdout:
            args.join(' ') === 'remote get-url origin'
              ? 'git@example.test:o/r.git\n'
              : args[0] === 'rev-parse'
                ? `${'b'.repeat(40)}\n`
                : '',
          stderr: ''
        };
      },
      resolveBase: okBase('main', 'b'.repeat(40)),
      gh: /** @type {any} */ ({
        checkAvailability: async () => ({ state: 'ok', data: true })
      })
    });
    // The incident's own state: a bead the worker really owns in `pr_wait`,
    // whose registry row the last scan also produced.
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      attempt: { attempt_id: 'att-X1', bead_id: 'X1' }
    });
    runtime.queueStore.moveToPrWait(WS, {
      bead_id: 'X1',
      attempt_id: 'att-X1',
      patch: { status: 'done', finished_at: 1, repo: '/repo' }
    });
    await att.refreshExternalPrs();
    expect(runtime.externalPrs.list(WS).map((r) => r.bead_id)).toEqual(['X1']);

    // The whole cleanup, through the attachment's own `prActions` — nothing
    // about the registry is stubbed, so a missing `drop` in `attach.js` leaves
    // the row behind for the next enroller pass to trip over.
    const r = await att.prActions.cleanupObservedMerge('X1', 'a'.repeat(40));

    expect(r).toMatchObject({ ok: true, reason: null });
    expect(runtime.externalPrs.list(WS)).toEqual([]);
  });
});

describe('worker/attach base-update result wiring (UI-vzyh §2)', () => {
  test('takes the moved head straight back to the merge gate', async () => {
    const original_head = 'a'.repeat(40);
    const result_head = 'b'.repeat(40);
    const raced_head = 'c'.repeat(40);
    const base_sha = 'd'.repeat(40);
    const runtime = createWorkerRuntime();
    const prDetail = vi
      .fn()
      .mockResolvedValueOnce({
        state: 'ok',
        data: {
          number: 304,
          url: 'https://github.com/o/r/pull/304',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'BEHIND',
          head_ref: 'UI-1',
          head_sha: original_head,
          base_ref: 'main',
          merged_sha: null
        }
      })
      .mockResolvedValue({
        state: 'ok',
        data: {
          number: 304,
          url: 'https://github.com/o/r/pull/304',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          merge_state_status: 'CLEAN',
          head_ref: 'UI-1',
          head_sha: raced_head,
          base_ref: 'main',
          merged_sha: null
        }
      });
    const updateBranch = vi.fn(async () => ({
      state: 'ok',
      data: result_head
    }));
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: {
        ...fakeBd(),
        readIssue: async () => ({
          id: 'UI-1',
          metadata: { route: 'quick_fix' }
        })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      resolveBase: okBase('main', base_sha),
      gitRun: async (/** @type {string[]} */ args) =>
        args[0] === 'show' && args[1]?.endsWith(':repo-ops/config.toml')
          ? { code: 128, stdout: '', stderr: 'missing' }
          : { code: 0, stdout: '', stderr: '' },
      gh: /** @type {any} */ ({
        checkAvailability: async () => ({ state: 'ok', data: true }),
        prDetail,
        updateBranch,
        mergeSquash: vi.fn(),
        closePr: vi.fn()
      })
    });
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-UI-1',
        bead_id: 'UI-1',
        repo: WS,
        target_base: 'main',
        base_oid: base_sha,
        runner: 'codex',
        verify_result: {
          pr_url: 'https://github.com/o/r/pull/304',
          pr_number: 304
        }
      }
    });
    runtime.queueStore.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-UI-1',
      patch: { status: 'done', finished_at: 1 }
    });
    runtime.queueStore.enqueueMergeManual(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      entries: [
        {
          bead_id: 'UI-1',
          head_sha: original_head,
          target_base: 'main'
        }
      ]
    });

    await att.mergeQueue.kick();

    expect(updateBranch).toHaveBeenCalledWith(WS, 304);
    // The queue-owned base update is the ONLY mutation left here (UI-d7fy
    // §3.3): the raced head is re-observed and judged by the merge gate's own
    // ancestry rule, with no second freshness layer of the queue's to satisfy
    // and no carry stamp to vouch for the move.
    expect(updateBranch).toHaveBeenCalledTimes(1);
    const entry = runtime.queueStore.snapshot(WS).merge_queue;
    expect(entry).toHaveLength(1);
    expect(entry[0].authority?.source).toBe('manual');
    expect(entry[0].hold).toBeUndefined();
  });
});

describe('worker/attach GitHub hold push wiring (UI-aui8 §3.8)', () => {
  test('names the queued PR in the hold push when no PR read has succeeded', async () => {
    const head = 'a'.repeat(40);
    const base_sha = 'd'.repeat(40);
    const runtime = createWorkerRuntime();
    const githubHold = vi.fn(async () => {});
    const notify = new Proxy(
      { githubHold },
      {
        get: (target, key) => {
          if (key in target) {
            return /** @type {any} */ (target)[key];
          }
          if (key === 'then') {
            return undefined;
          }
          if (key === 'enabled' || key === 'codexCreditNotice') {
            return () => false;
          }
          return async () => false;
        }
      }
    );
    const att = createWorkerAttachment(WS, {
      runtime,
      notify,
      bd: {
        ...fakeBd(),
        readIssue: async () => ({
          id: 'UI-1',
          metadata: { route: 'quick_fix' }
        })
      },
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      resolveBase: okBase('main', base_sha),
      gitRun: async (/** @type {string[]} */ args) =>
        args[0] === 'show' && args[1]?.endsWith(':repo-ops/config.toml')
          ? { code: 128, stdout: '', stderr: 'missing' }
          : { code: 0, stdout: '', stderr: '' },
      gh: /** @type {any} */ ({
        checkAvailability: async () => ({ state: 'ok', data: true }),
        prDetail: vi.fn(async () => ({
          state: 'error',
          reason: 'gh_failed',
          failure_class: 'auth'
        })),
        updateBranch: vi.fn(),
        mergeSquash: vi.fn(),
        closePr: vi.fn()
      })
    });
    runtime.queueStore.appendAttempt(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-UI-1',
        bead_id: 'UI-1',
        repo: WS,
        target_base: 'main',
        base_oid: base_sha,
        runner: 'codex',
        verify_result: {
          pr_url: 'https://github.com/o/r/pull/304',
          pr_number: 304
        }
      }
    });
    runtime.queueStore.moveToPrWait(WS, {
      bead_id: 'UI-1',
      attempt_id: 'att-UI-1',
      patch: { status: 'done', finished_at: 1 }
    });
    runtime.queueStore.enqueueMergeManual(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      entries: [{ bead_id: 'UI-1', head_sha: head, target_base: 'main' }]
    });

    await att.mergeQueue.kick();

    expect(githubHold).toHaveBeenCalledWith(
      expect.objectContaining({
        bead_id: 'UI-1',
        reason: 'github_head_unreadable',
        pr_url: 'https://github.com/o/r/pull/304'
      })
    );
  });
});

describe('worker/attach — review-session restart recovery (UI-d7fy §5)', () => {
  /**
   * The crash-window state on disk: a queued row with a manual authority, and
   * one `review_session` attempt bound to it.
   *
   * @param {Record<string, any>} attempt
   * @param {Record<string, any>} [row] - Extra durable fields on the queued row.
   */
  function seedReviewSessionQueue(attempt, row = {}) {
    fs.mkdirSync(workspaceStateDir(WS), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        revision: 3,
        pr_wait: [{ bead_id: 'UI-1', attempt_id: 'att-UI-1', added_at: 5 }],
        merge_queue: [
          {
            bead_id: 'UI-1',
            authority: {
              id: 'authority-1',
              source: 'manual',
              granted_at: 10,
              requested_head_sha: 'a'.repeat(40),
              target_base: 'main'
            },
            hold: {
              reason: 'review_receipt_missing',
              head_sha: 'a'.repeat(40),
              since: 10
            },
            ...row
          }
        ],
        attempts: {
          'att-UI-1': {
            attempt_id: 'att-UI-1',
            bead_id: 'UI-1',
            status: 'done',
            repo: '/repo',
            target_base: 'main',
            finished_at: 4,
            pr_url: 'https://example.test/pr/9'
          },
          'review:1': {
            attempt_id: 'review:1',
            bead_id: 'UI-1',
            kind: 'review_session',
            origin: 'click',
            authority_id: 'authority-1',
            head_sha: 'a'.repeat(40),
            repo: '/repo',
            target_base: 'main',
            ...attempt
          }
        }
      })
    );
  }

  /**
   * @param {{ state: 'gone'|'owned' }} probe_state
   */
  function attachWith(probe_state) {
    const runtime = createWorkerRuntime();
    const sessionMonitors = {
      start: vi.fn(() => true),
      stop: vi.fn(),
      settleDead: vi.fn(
        (/** @type {string} */ workspace, /** @type {any} */ a) =>
          runtime.queueStore.snapshot(workspace).attempts[a.attempt_id].status
      ),
      stopAll: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      processController: /** @type {any} */ ({
        capture: vi.fn(),
        terminate: vi.fn(async () => ({
          ok: true,
          state: /** @type {const} */ ('gone'),
          forced: false
        })),
        probe: vi.fn(() => probe_state),
        signal: vi.fn()
      }),
      sessionMonitors,
      // Both probes read the SAME OS, so the harness must not let them
      // disagree: the reconcile pass judges a review session by this one now
      // (review-session lifecycle spec §3.2), and a fixture that called the
      // process owned here and gone there would describe a machine state that
      // cannot exist.
      probePid: () => ({
        alive: probe_state.state === 'owned',
        started_at: probe_state.state === 'owned' ? 1000 : null
      })
    });
    __registerWorkerAttachmentForTest(WS, att);
    return { runtime, att, sessionMonitors };
  }

  test('settles a review session that crashed between the CAS and the launch', async () => {
    // Window 1: `enqueueMergeManual` committed, the process never spawned.
    seedReviewSessionQueue({ status: 'pending' });
    const { runtime } = attachWith({ state: 'gone' });

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(
      () =>
        runtime.queueStore.snapshot(WS).attempts['review:1'].status !==
        'pending'
    );

    // The §5.2 in-flight guard has to clear, or every later [리뷰 후 머지]
    // click on this Bead is a no-op forever.
    expect(runtime.queueStore.snapshot(WS).attempts['review:1']).toMatchObject({
      status: 'failed',
      cause: 'session_lost:never_launched'
    });
    // The row itself survives with its authority intact — the recovery settles
    // the ATTEMPT only, so the gate is what decides the row's hold from here.
    expect(runtime.queueStore.snapshot(WS).merge_queue[0]).toMatchObject({
      authority: { id: 'authority-1' }
    });
  });

  test('settles a review session whose process did not outlive the restart', async () => {
    // Window 2: the session was running when the server died.
    seedReviewSessionQueue({
      status: 'running',
      pid: 4242,
      started_at: 1000,
      process_identity: { pid: 4242, pgid: 4242, started_at: 1000 }
    });
    const { runtime } = attachWith({ state: 'gone' });

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(
      () =>
        runtime.queueStore.snapshot(WS).attempts['review:1'].status !==
        'running'
    );

    expect(runtime.queueStore.snapshot(WS).attempts['review:1']).toMatchObject({
      status: 'failed',
      cause: 'session_lost:process_gone'
    });
  });

  test('settles the guard evidence of a launched session while it is still running', async () => {
    seedReviewSessionQueue({
      status: 'running',
      runner: 'codex',
      pid: 4242,
      started_at: 1000,
      process_identity: { pid: 4242, pgid: 4242, started_at: 1000 }
    });
    const { runtime, sessionMonitors } = attachWith({ state: 'gone' });

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(
      () =>
        runtime.queueStore.snapshot(WS).attempts['review:1'].status !==
        'running'
    );

    expect(sessionMonitors.settleDead).toHaveBeenCalledTimes(1);
    expect(
      /** @type {any} */ (sessionMonitors.settleDead.mock.calls[0])[1]
        .attempt_id
    ).toBe('review:1');
    expect(sessionMonitors.settleDead.mock.results[0].value).toBe('running');
  });

  test('settles no guard evidence for a session that never launched', async () => {
    seedReviewSessionQueue({ status: 'pending', runner: 'codex' });
    const { runtime, sessionMonitors } = attachWith({ state: 'gone' });

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(
      () =>
        runtime.queueStore.snapshot(WS).attempts['review:1'].status !==
        'pending'
    );

    expect(sessionMonitors.settleDead).not.toHaveBeenCalled();
  });

  test('exhausts the claim of an orphaned automatic attempt', async () => {
    seedReviewSessionQueue(
      { status: 'pending', origin: 'auto' },
      {
        review_dispatch: {
          head_sha: 'a'.repeat(40),
          attempt_id: 'review:1',
          state: 'active',
          at: 10
        }
      }
    );
    const { runtime } = attachWith({ state: 'gone' });

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(
      () =>
        runtime.queueStore.snapshot(WS).attempts['review:1'].status !==
        'pending'
    );

    // The recovery supplies neither a final head nor a push verdict, and that
    // omission IS the §5.2 fail-closed case: no automatic dispatch at any
    // head, and the button is the exit.
    expect(
      runtime.queueStore.snapshot(WS).merge_queue[0].review_dispatch
    ).toMatchObject({
      head_sha: null,
      attempt_id: 'review:1',
      state: 'exhausted'
    });
  });

  test('reattaches a review session whose process is still alive', async () => {
    seedReviewSessionQueue({
      status: 'running',
      pid: 4242,
      started_at: 1000,
      process_identity: { pid: 4242, pgid: 4242, started_at: 1000 }
    });
    const { runtime, sessionMonitors } = attachWith({ state: 'owned' });

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => sessionMonitors.start.mock.calls.length > 0);

    expect(runtime.queueStore.snapshot(WS).attempts['review:1'].status).toBe(
      'running'
    );
    expect(
      /** @type {any} */ (sessionMonitors.start.mock.calls[0])[1].attempt_id
    ).toBe('review:1');
  });
});

describe('worker/attach — legacy state migration (master spec §11)', () => {
  test('reconciles repo operations before migration, cleanup resume, and poller start', async () => {
    /** @type {string[]} */
    const order = [];
    const [att] = initWorkerRuntime({
      workspaces: [WS],
      getSubscriberCount: () => 1
    });
    att.scheduler.recoverControls = vi.fn(async () => {});
    att.scheduler.reconcile = vi.fn(async () => {});
    att.discardCoordinator.recover = vi.fn(async () => {});
    att.repoOperationCoordinator.reconcile = vi.fn(async () => {
      order.push('reconcile');
    });
    att.repoOperationCoordinator.refreshDisplay = /** @type {any} */ (
      vi.fn(async () => {})
    );
    att.resolveBase = okBase('main');
    att.repoOperationMigration.run = vi.fn(async () => {
      order.push('migration');
      return { ok: true };
    });
    att.prActions.resumeRepoOperations = vi.fn(async () => {
      order.push('resume');
      return [];
    });
    att.prPoller.start = vi.fn(() => {
      order.push('poller');
    });
    att.reconciler.start = vi.fn();
    att.mergeQueue.start = vi.fn();
    att.autoMerge.start = vi.fn();
    att.completionIntent.start = vi.fn();

    await waitFor(() => order.includes('poller'));

    expect(order).toEqual(['reconcile', 'migration', 'resume', 'poller']);
  });

  test('runs the one-shot migration before the cleanup lane resumes', async () => {
    /** @type {string[]} */
    const order = [];
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      repoOperationMigration: {
        run: vi.fn(async () => {
          order.push('migration');
          return { ok: true };
        })
      }
    });
    att.prActions.resumeRepoOperations = vi.fn(async () => {
      order.push('resume');
      return [];
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });

    await waitFor(() => order.length === 2);
    expect(order).toEqual(['migration', 'resume']);
  });

  test('resumes the cleanup lane even when the migration throws', async () => {
    const resumeRepoOperations = vi.fn(async () => []);
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      repoOperationMigration: {
        run: vi.fn(async () => {
          throw new Error('migration exploded');
        })
      }
    });
    att.prActions.resumeRepoOperations = resumeRepoOperations;
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });

    await waitFor(() => resumeRepoOperations.mock.calls.length === 1);
    expect(resumeRepoOperations).toHaveBeenCalledTimes(1);
  });

  test('builds a migration bound to this attachment by default', () => {
    const att = createWorkerAttachment(WS, {
      runtime: createWorkerRuntime(),
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] })
    });

    expect(typeof att.repoOperationMigration.run).toBe('function');
  });
});

describe('worker/attach blocks edge 수집 (UI-04vo seam C)', () => {
  test('snapshotBead collects direct blocks blockers into deps and blocked_by', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: {
            id: 'UI-1',
            status: 'open',
            metadata: {},
            dependencies: [
              { id: 'UI-blocker', dependency_type: 'blocks' },
              { id: 'UI-soft', dependency_type: 'related' },
              { id: 'UI-parent', dependency_type: 'parent-child' },
              { dependency_type: 'blocks' }
            ]
          }
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(snap.deps).toEqual(['UI-blocker']);
    expect(snap.blocked_by).toEqual(['UI-blocker']);
  });

  test('snapshotBead leaves deps and blocked_by empty without dependencies', async () => {
    const runJson = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'show') {
        return {
          code: 0,
          stdoutJson: { id: 'UI-1', status: 'open', metadata: {} }
        };
      }
      return { code: 0, stdoutJson: [{ id: 'UI-1' }] };
    });
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    const snap = await bd.snapshotBead('UI-1');

    expect(snap.deps).toEqual([]);
    expect(snap.blocked_by).toEqual([]);
  });
});

describe('worker/attach title-cache readback wiring (UI-eey2 §9.2)', () => {
  test('createLiveBd hands a readMetadata readback to onReadback', async () => {
    const onReadback = vi.fn();
    const runJson = vi.fn(async () => ({
      code: 0,
      stdoutJson: { id: 'UI-1', status: 'open', metadata: { pr_url: 'u' } }
    }));
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson),
      onReadback
    });

    await bd.readMetadata('UI-1', 'pr_url');

    expect(onReadback).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'UI-1' })
    );
  });

  test('never lets a throwing onReadback fail the readback', async () => {
    const runJson = vi.fn(async () => ({
      code: 0,
      stdoutJson: { id: 'UI-1', status: 'resolved', metadata: {} }
    }));
    const bd = createLiveBd({
      cwd: '/ws',
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson),
      onReadback: () => {
        throw new Error('cache boom');
      }
    });

    await expect(bd.readStatus('UI-1')).resolves.toBe('resolved');
  });

  test('the attachment routes its bd readbacks into the title cache', async () => {
    const runtime = createWorkerRuntime();
    const refreshFromIssue = vi.spyOn(runtime.titleCache, 'refreshFromIssue');
    const runJson = vi.fn(async () => ({
      code: 0,
      stdoutJson: { id: 'UI-1', status: 'open', metadata: {} }
    }));
    const att = createWorkerAttachment(WS, {
      runtime,
      repo: '/repo',
      resolveBase: okBase('main'),
      runJson: asProjected(runJson)
    });

    await att.bd.readIssue('UI-1');

    expect(refreshFromIssue).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({ id: 'UI-1' })
    );
  });
});

describe('worker/attach hands held guard verdicts to the monitor (guard-hook-bypass-result-judgment §3)', () => {
  /**
   * Start a runtime whose one running attempt already holds a verdict, and
   * report the options the monitor was started with.
   *
   * @param {any[]|null} guard_pending
   */
  async function startWith(guard_pending) {
    const runtime = createWorkerRuntime();
    seedDetachedAttempt(runtime.queueStore, 'att-1', 'UI-1');
    runtime.queueStore.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: /** @type {any} */ ({
        guard_mirror: 'verified',
        ...(guard_pending === null ? {} : { guard_pending })
      })
    });
    const sessionMonitors = {
      start: vi.fn(() => true),
      stop: vi.fn(),
      stopAll: vi.fn()
    };
    const att = createWorkerAttachment(WS, {
      runtime,
      bd: fakeBd(),
      worktree: fakeWorktree,
      verify: okVerify,
      spawn_impl: makeFixtureSpawn({ lines: [] }),
      sessionMonitors,
      probePid: () => ({ alive: true, started_at: 1000 })
    });
    __registerWorkerAttachmentForTest(WS, att);

    initWorkerRuntime({ workspaces: [WS] });
    await waitFor(() => sessionMonitors.start.mock.calls.length > 0);

    return /** @type {any} */ (sessionMonitors.start.mock.calls[0])[2];
  }

  test('passes the attempt guard_pending as a monitor start option', async () => {
    const pending = [
      {
        tool_use_id: 'toolu_1',
        command: 'git -c core.hooksPath=/dev/null diff',
        at: 1,
        log_offset: 512
      }
    ];

    const options = await startWith(pending);

    expect(options.guard_pending).toEqual(pending);
    // The backfill range ends where the tail begins: one boundary, no overlap.
    expect(typeof options.start_offset).toBe('number');
  });

  test('omits the option when the attempt holds nothing', async () => {
    const options = await startWith(null);

    expect(options.guard_pending).toBeUndefined();
    expect(typeof options.start_offset).toBe('number');
  });
});

describe('session ownership refusal without an attachment (UI-68r5 §3.5)', () => {
  /**
   * Record one implementation attempt of B1 in the process queue store.
   *
   * @param {Record<string, any>} patch
   */
  function seedAttempt(patch) {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a1', bead_id: 'B1', finished_at: 5, ...patch }
    });
  }

  test('refuses as unobservable a bead whose failed attempt nothing can judge', async () => {
    seedAttempt({ status: 'failed', cause: 'stale_work_unresolved' });

    const refusal = await workerSessionOwnerRefusal(WS, 'B1');

    expect(refusal).toBe('session_owner_unobservable');
  });

  test('allows a bead with no failed attempt to judge', async () => {
    seedAttempt({ status: 'done' });

    const refusal = await workerSessionOwnerRefusal(WS, 'B1');

    expect(refusal).toBeNull();
  });
});
