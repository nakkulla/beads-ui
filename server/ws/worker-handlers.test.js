import createDebug from 'debug';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  sumAttemptUsage,
  summarizeUsage
} from '../../app/utils/token-usage.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { kvGetJson, runBdJsonProjected } from '../bd.js';
import { createExecPresetStore } from '../exec-preset-store.js';
import { registerWorkspace } from '../registry-watcher.js';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest
} from '../worker/attach.js';
import { prepareCompareSnapshot } from '../worker/compare-projection.js';
import { createExecPresetCoordinator } from '../worker/exec-preset-coordinator.js';
import {
  __resetForeignBlockerCachesForTest,
  cachedIssuePrefixFor,
  prewarmIssuePrefix,
  visibleWorkspaceRoots
} from '../worker/foreign-blocker-status.js';
import { createResolveSession } from '../worker/resolve-session.js';
import { runtimeCatalog } from '../worker/runner/index.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import {
  __resetScopeCacheForTest,
  __setScopeCacheForTest,
  createScopeCache
} from '../worker/scope-cache.js';
import { createWorkerSessionObservationStore } from '../worker/session-observation.js';
import { attemptRecordPath, queueFilePath } from '../worker/state-paths.js';
import {
  __resetWorkspaceSnapshotRuntimeForTest,
  __setWorkspaceSnapshotCoordinatorFactoryForTest,
  requestWorkspaceSnapshot
} from '../workspace-snapshot-runtime.js';
import { setConnWorkspace } from './context.js';
import { buildMonitorPipeline } from './monitor-handlers.js';
import {
  decorateQueue,
  detachBeadDetails,
  handleBeadDetail,
  handleGetBeadTimeline,
  handleWorkerAttemptRecheckPr,
  handleWorkerAttemptResume,
  handleWorkerAttemptRetryNow,
  handleWorkerAttemptWithdraw,
  handleWorkerDiscard,
  handleWorkerQueueSetOrchestrationDefaults,
  handleWorkerResolveInSession,
  onWorkerSnapshotRefresh,
  repoOperationSnapshot
} from './worker-handlers.js';

vi.mock('../bd.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    kvGetJson: vi.fn(actual.kvGetJson),
    runBdJsonProjected: vi.fn()
  };
});

// Neither `workspace-snapshot-runtime.js` nor `foreign-blocker-status.js` is
// module-mocked here: both sit in an import cycle with `list-adapters.js`, so a
// factory mock reaches only one of the two readers and the peer lookup silently
// keeps the real function. Their own seams — the coordinator factory and the
// workspace registry under a temporary `$HOME` — have no such split.

const TMP_ROOT = path.join(os.tmpdir(), 'bdui-bead-dependents');
const WS = path.join(TMP_ROOT, 'beads-ui');
const WS_PEER = path.join(TMP_ROOT, 'dotfiles');

/** @type {string|undefined} */
let original_home;
/** @type {string|undefined} */
let original_state_home;

/**
 * A workspace snapshot carrying only what the follow-up lookup reads: the id
 * index and the `blocks_in` edges. `waits_on` is the direction the generation
 * records — the issue waits on those ids, so it is THEIR follow-up.
 *
 * @param {Array<{ id: string, status?: string, waits_on?: string[] }>} issues
 * @returns {any}
 */
function snapshotOf(issues) {
  /** @type {Map<string, any>} */
  const id_index = new Map();
  /** @type {Map<string, string[]>} */
  const blocks_in = new Map();
  for (const issue of issues) {
    id_index.set(issue.id, {
      id: issue.id,
      status: issue.status ?? 'open',
      updated_at: 1,
      closed_at: null
    });
    for (const blocker_id of issue.waits_on ?? []) {
      const waiters = blocks_in.get(blocker_id) ?? [];
      waiters.push(issue.id);
      blocks_in.set(blocker_id, waiters);
    }
  }
  return {
    generation: 1,
    all: [...id_index.values()],
    id_index,
    ready_explain: { ready: [], blocked: [] },
    command_mode: 'embedded-dependencies',
    command_count: 1,
    dependency_edges: [],
    blocks_out: new Map(),
    blocks_in,
    edges_in: new Map()
  };
}

/**
 * Serve one snapshot per workspace root; a root absent from the map gets no
 * coordinator at all, which is what the partial contract turns on. A function
 * value stands for a coordinator whose read throws.
 *
 * @param {Record<string, any>} by_root
 */
function seedSnapshots(by_root) {
  __setWorkspaceSnapshotCoordinatorFactoryForTest(
    /** @type {any} */ (
      (/** @type {{ cwd?: string }} */ options) => {
        const root = String(options?.cwd ?? '');
        return {
          getSnapshot: () => {
            const seeded = by_root[root];
            return typeof seeded === 'function' ? seeded() : (seeded ?? null);
          },
          request: async () => ({ ok: false }),
          signalMutation: () => {},
          onFilled: () => {}
        };
      }
    )
  );
  for (const root of Object.keys(by_root)) {
    requestWorkspaceSnapshot(root, 'test');
  }
}

/**
 * A queue holding one bead in each member lane plus one in `pr_wait`, the same
 * shape the `bead_scope` suite uses so both decorations are read over one set.
 *
 * @returns {Record<string, unknown>}
 */
function laneQueue() {
  return {
    revision: 1,
    auto_advance: false,
    auto_merge: false,
    queue: [{ bead_id: 'UI-1', added_at: 1 }],
    serial_lanes: [
      { id: 's1', entries: [{ bead_id: 'UI-4', added_at: 1 }] },
      { id: 's2', entries: [] }
    ],
    pr_wait: [{ bead_id: 'UI-3', added_at: 1 }],
    done: [],
    attempts: {
      'att-1': { attempt_id: 'att-1', bead_id: 'UI-2', status: 'running' }
    },
    exec_defaults: {}
  };
}

/**
 * Fill both visible rigs' prefix caches.
 */
async function warmForeignPrefixes() {
  registerWorkspace({
    path: WS_PEER,
    database: path.join(WS_PEER, '.beads/db')
  });
  vi.mocked(runBdJsonProjected).mockImplementation(
    async (family, _args, options) =>
      /** @type {any} */ (
        family === 'config'
          ? {
              ok: true,
              data: {
                issue_prefix: options?.cwd === WS ? 'UI' : 'dotfiles'
              }
            }
          : { ok: false }
      )
  );
  prewarmIssuePrefix(WS);
  prewarmIssuePrefix(WS_PEER);
  await vi.waitFor(() => {
    expect(cachedIssuePrefixFor(WS)).toBe('UI');
    expect(cachedIssuePrefixFor(WS_PEER)).toBe('dotfiles');
  });
}

/**
 * Seed display-only title data so decoration needs no issue lookup.
 *
 * @param {string} bead_id
 */
function seedIssue(bead_id) {
  getWorkerRuntime().titleCache.refreshFromIssue(WS, {
    id: bead_id,
    title: `${bead_id} title`,
    dependencies: [],
    metadata: {}
  });
}

/**
 * @param {Array<{ id: string }>} blockers
 * @returns {Record<string, unknown>}
 */
function waitingQueue(blockers) {
  return {
    revision: 1,
    auto_advance: false,
    auto_merge: false,
    queue: [],
    serial_lanes: [],
    pr_wait: [],
    done: [],
    attempts: {
      'att-waiting': {
        attempt_id: 'att-waiting',
        bead_id: 'UI-20',
        status: 'waiting',
        cause_detail: { blockers }
      }
    },
    admission: {},
    exec_defaults: {}
  };
}

/**
 * @param {Array<Record<string, unknown>>} rows
 */
function mockRunnableRows(rows) {
  vi.spyOn(getWorkerRuntime().runnableCache, 'runnablePeek').mockReturnValue(
    /** @type {any} */ (rows)
  );
}

/**
 * @param {Array<Record<string, unknown>>} rows
 */
function mockSessionRows(rows) {
  vi.spyOn(
    getWorkerRuntime().runnableCache,
    'sessionActivePeek'
  ).mockReturnValue(/** @type {any} */ (rows));
}

test('keeps a newly retired old verification and its log in recent history', () => {
  const queue = {
    repo_operations: {
      old: {
        schema: 1,
        repo_id: '/r',
        kind: 'verify',
        state: 'cancelled',
        requested_at: 1,
        finished_at: 101,
        cancellation_reason: 'newer_verify',
        log_path: '/logs/old'
      }
    }
  };

  const snapshot = repoOperationSnapshot(queue, '/r', {}, {});

  expect(snapshot.repo_operations).toMatchObject([
    {
      operation_id: 'old',
      state: 'cancelled',
      cancellation_reason: 'newer_verify',
      log_path: '/logs/old'
    }
  ]);
});

test('projects cancellation targets and a withdrawn manual receipt without exposing an active wait', () => {
  const queue = {
    repo_operations: {
      first: { schema: 1, repo_id: '/r', kind: 'verify', state: 'queued' }
    },
    manual_deploy_requests: [
      {
        operation_id: 'click',
        repo_id: '/r',
        execution_id: null,
        cancelled_at: 123
      }
    ]
  };

  const snapshot = repoOperationSnapshot(queue, '/r', {}, {}, new Map(), [
    { operation_id: 'first', bead_ids: ['UI-a', 'UI-b'] }
  ]);

  expect(snapshot.repo_operations[0].cancel_bead_ids).toEqual(['UI-a', 'UI-b']);
  expect(snapshot.manual_deploy_requests[0]).toMatchObject({
    state: 'cancelled'
  });
});

test('retains a transferred usage supplement across queue projections and comparison reads', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'bdui-transferred-usage-')
  );
  const sessions = path.join(root, '.codex', 'sessions', '2026', '09', '15');
  const attempt = {
    attempt_id: 'history',
    bead_id: 'UI-history',
    runner: 'codex',
    session_id: 'history-session',
    status: 'done',
    started_at: Date.parse('2026-09-15T00:00:00Z'),
    finished_at: Date.parse('2026-09-15T00:01:00Z')
  };
  const file = attemptRecordPath(WS, attempt.bead_id, attempt.attempt_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(attempt));
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(
    path.join(sessions, 'rollout-history-session.jsonl'),
    `${JSON.stringify({ timestamp: '2026-09-15T00:00:01Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-5.6-sol' } })}\n${JSON.stringify({ timestamp: '2026-09-15T00:00:02Z', type: 'token_usage_record', payload: { thread_id: 'history-session', turn_id: 't1', response_id: 'r1', usage: { input_tokens: 40, output_tokens: 4 } } })}\n`
  );
  const runtime = getWorkerRuntime();
  const original = runtime.workerSessionObservations;
  const observations = createWorkerSessionObservationStore({
    sessionsRootFor: () => path.resolve(sessions, '../../..')
  });
  runtime.workerSessionObservations = observations;
  const ws = /** @type {any} */ ({ send: vi.fn(), readyState: 1, OPEN: 1 });
  const payload = {
    id: 'detail',
    root_dir: WS,
    bead_id: attempt.bead_id,
    attempt_id: attempt.attempt_id
  };

  try {
    await handleBeadDetail(ws, {
      id: 'detail-on',
      type: 'subscribe-bead-detail',
      payload
    });
    decorateQueue(WS, runtime.queueStore.snapshot(WS));
    await handleBeadDetail(ws, {
      id: 'detail-again',
      type: 'page-bead-detail',
      payload
    });
    const attempts = runtime.queueStore.readAttemptsForBead(
      WS,
      attempt.bead_id,
      true
    );
    for (let index = 0; index < 2; index += 1) {
      const comparison = await prepareCompareSnapshot(
        {},
        {
          workspaces: [{ root_dir: WS, name: 'history', attempts }],
          observations
        }
      );
      expect(comparison.tasks[0]?.sessions[0]?.usage?.tokens).toBe(44);
    }

    const reply = ws.send.mock.calls
      .map((/** @type {any[]} */ [raw]) => JSON.parse(raw))
      .find((/** @type {any} */ row) => row.id === 'detail-again');
    expect(reply.payload.attempt.usage).toMatchObject({ input_tokens: 40 });
    expect(observations.historicalStats()).toMatchObject({
      body_reads: 1,
      entries: 1
    });
  } finally {
    detachBeadDetails(ws);
    observations.clear();
    runtime.workerSessionObservations = original;
    removeTempDir(root);
  }
});
beforeEach(() => {
  original_home = process.env.HOME;
  original_state_home = process.env.XDG_STATE_HOME;
  // The registry lives under `$HOME/.beads`; an empty one keeps the visible set
  // to exactly the rigs registered below.
  const tmp_home = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-deps-home-'));
  process.env.HOME = tmp_home;
  process.env.XDG_STATE_HOME = tmp_home;
  __resetForeignBlockerCachesForTest();
  vi.mocked(runBdJsonProjected).mockReset();
  vi.mocked(runBdJsonProjected).mockResolvedValue(
    /** @type {any} */ ({ ok: false })
  );
  getWorkerRuntime().titleCache.clear();
  registerWorkspace({ path: WS, database: path.join(WS, '.beads/db') });
  seedSnapshots({});
  __setScopeCacheForTest(
    createScopeCache({
      contextFor: () => ({
        repo: WS,
        resolveBase: async () =>
          /** @type {any} */ ({ ok: false, reason: 'unresolved' }),
        gitRun: async () => ({ code: 128, stdout: '' })
      })
    })
  );
});

afterEach(() => {
  __resetWorkerAttachmentsForTest();
  __resetScopeCacheForTest();
  __resetWorkspaceSnapshotRuntimeForTest();
  __resetForeignBlockerCachesForTest();
  process.env.HOME = original_home;
  process.env.XDG_STATE_HOME = original_state_home;
  vi.restoreAllMocks();
});

test('shows only observed agy subagents and folds them when the invocation ends', () => {
  const log = getWorkerRuntime().sessionLog;
  const attempt_id = 'agy-step';
  const queue = {
    attempts: {
      [attempt_id]: {
        attempt_id,
        bead_id: 'UI-1',
        runner: 'agy',
        session_id: 'sid',
        status: 'running'
      }
    }
  };
  const step = {
    conversation_id: 'sid',
    step_index: 4,
    tool_name: 'invoke_subagent',
    subagent_info: { subagents: [{ role: 'review', initial_prompt: 'secret' }] }
  };
  const read = () =>
    /** @type {any} */ (decorateQueue(WS, queue)).attempts[attempt_id];

  log.publish(WS, attempt_id, {
    event: 'step_update',
    step_update: { ...step, state: 'ACTIVE' }
  });
  const started = read();
  log.publish(WS, attempt_id, {
    event: 'step_update',
    step_update: { ...step, state: 'DONE' }
  });
  const done = read();

  expect(started.legs).toMatchObject([{ state: 'live', runtime: 'agy' }]);
  expect(JSON.stringify(started)).not.toContain('secret');
  expect(done.legs).toMatchObject([{ state: 'done' }]);
});

test('keeps the live usage tally with a delegation snapshot', () => {
  const { usageStore, workerSessionObservations } = getWorkerRuntime();
  const id = 'active-usage';
  const queue = {
    attempts: {
      [id]: {
        attempt_id: id,
        bead_id: 'UI-1',
        runner: 'claude',
        status: 'running'
      }
    }
  };
  try {
    usageStore.record(WS, id, { message_id: 'm', input_tokens: 47 });
    workerSessionObservations.set(WS, id, { live_sessions: [] });

    const attempt = /** @type {any} */ (decorateQueue(WS, queue)).attempts[id];

    expect(attempt.usage).toMatchObject({ input_tokens: 47 });
  } finally {
    usageStore.clearAttempt(WS, id);
    workerSessionObservations.delete(WS, id);
  }
});

test('labels Codex lane children with only their observed effort', () => {
  const child = { agent_path: '/root/unit', model: 'astra', status: 'running' };
  vi.spyOn(
    getWorkerRuntime().workerSessionObservations,
    'lane'
  ).mockReturnValue(
    /** @type {any} */ ({
      provider: 'codex',
      delegations: [{ ...child, effort: 'high' }, child]
    })
  );
  const attempt = {
    attempt_id: 'a',
    bead_id: 'UI-1',
    exec: 'session',
    runner: 'codex',
    status: 'running',
    effort: 'low'
  };

  const queue = /** @type {any} */ (
    decorateQueue(WS, { attempts: { a: attempt } })
  );

  expect(queue.attempts.a.legs).toMatchObject([
    { label: 'unit · codex · astra · high' },
    { label: 'unit · codex · astra' }
  ]);
});

test('binds lane progress to the same live attempt, account and session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-activity-'));
  const file = path.join(dir, 'session.jsonl');
  const observations = getWorkerRuntime().workerSessionObservations;
  const attempt = {
    attempt_id: 'a',
    bead_id: 'UI-1',
    exec: 'session',
    runner: 'claude',
    session_id: 'sid',
    started_at: 1000,
    status: 'running'
  };
  const record = {
    ...attempt,
    provider: 'claude',
    kind: 'session_lane',
    launched_at: 1000,
    state: 'live',
    turn_state: 'running'
  };
  const queue = {
    attempts: { a: attempt },
    interactive_sessions: { 'UI-1:session_lane': record }
  };
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sid',
        timestamp: new Date(2000).toISOString(),
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'Agent',
              id: 'task',
              input: { subagent_type: 'Explore' }
            }
          ]
        }
      }) +
        '\n' +
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sid',
          timestamp: new Date(3000).toISOString(),
          parent_tool_use_id: 'task',
          message: {
            content: [
              { type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } }
            ]
          }
        }) +
        '\n'
    );

    observations.reconcileLanes(WS, queue, () => file);
    const current = /** @type {any} */ (decorateQueue(WS, queue)).attempts.a;
    const foreign = /** @type {any} */ (
      decorateQueue(WS, {
        ...queue,
        attempts: { a: { ...attempt, session_id: 'other' } }
      })
    ).attempts.a;

    const other_account = /** @type {any} */ (
      decorateQueue(WS, {
        ...queue,
        attempts: { a: { ...attempt, claude_account: 'other' } }
      })
    ).attempts.a;

    expect(other_account.last_activity).toBeUndefined();
    expect(current.last_activity).toMatchObject({
      tool: '작업 위임',
      at: 2000
    });
    expect(current.legs[0].last_activity).toMatchObject({
      tool: '파일 읽기',
      at: 3000
    });
    expect(foreign.last_activity).toBeUndefined();
    expect(foreign.legs).toBeUndefined();
  } finally {
    observations.reconcileLanes(WS, {}, () => null);
    removeTempDir(dir);
  }
});

describe('queue defaults preset identity', () => {
  test('strips prompts from transferred attempts added to the queue push', () => {
    const archived = {
      attempt_id: 'archived',
      bead_id: 'UI-1',
      status: 'done',
      system_prompt: 'system',
      task_prompt: 'task',
      disposition_prompt: 'relaunch'
    };
    vi.spyOn(
      getWorkerRuntime().queueStore,
      'readAttemptsForBead'
    ).mockReturnValue([/** @type {any} */ (archived)]);

    const out = /** @type {any} */ (
      decorateQueue(WS, {
        queue: [{ bead_id: 'UI-1', added_at: Date.now() }],
        attempts: {}
      })
    );

    expect(out.attempts.archived).toMatchObject({
      attempt_id: 'archived',
      bead_id: 'UI-1'
    });
    expect(out.attempts.archived).not.toHaveProperty('system_prompt');
    expect(out.attempts.archived).not.toHaveProperty('task_prompt');
    expect(out.attempts.archived).not.toHaveProperty('disposition_prompt');
    expect(archived.task_prompt).toBe('task');
  });
  test.each([true, false])(
    'projects an interactive Discord link when available: %s',
    (available) => {
      const url = 'https://discord.com/channels/guild/thread';
      const threads = new Map(
        available
          ? [['sid', { thread_id: 'thread', guild_id: 'guild', url }]]
          : []
      );
      const read = vi
        .spyOn(getWorkerRuntime().interactiveLauncher, 'readBridgeThreads')
        .mockReturnValue(threads);
      const record = { bead_id: 'UI-1', kind: 'resolve', session_id: 'sid' };

      const result = /** @type {any} */ (
        decorateQueue(WS, { interactive_sessions: { 'UI-1:resolve': record } })
      );

      expect(result.interactive_sessions['UI-1:resolve']).toEqual({
        ...record,
        discord_url: available ? url : null,
        discord_pending: false
      });
      expect(read).toHaveBeenCalledOnce();
      expect(record).not.toHaveProperty('discord_url');
    }
  );
  test.each([
    ['live, no thread, bridge up', 'live', false, true, true],
    ['live, no thread, bridge down', 'live', false, false, false],
    ['live, thread made', 'live', true, true, false],
    ['exiting, no thread, bridge up', 'exiting', false, true, false]
  ])(
    'decorates discord_pending when %s',
    (_name, state, has_thread, bridge_up, expected) => {
      const url = 'https://discord.com/channels/guild/thread';
      vi.spyOn(
        getWorkerRuntime().interactiveLauncher,
        'readBridgeThreads'
      ).mockReturnValue(
        new Map(
          has_thread
            ? [['sid', { thread_id: 'thread', guild_id: 'guild', url }]]
            : []
        )
      );
      vi.spyOn(
        getWorkerRuntime().interactiveLauncher,
        'bridgeActive'
      ).mockReturnValue(bridge_up);
      const record = {
        bead_id: 'UI-1',
        kind: 'resolve',
        session_id: 'sid',
        state
      };

      const result = /** @type {any} */ (
        decorateQueue(WS, { interactive_sessions: { 'UI-1:resolve': record } })
      );

      expect(result.interactive_sessions['UI-1:resolve'].discord_pending).toBe(
        expected
      );
    }
  );
  test.each([
    ['declared', { orchestration_model: 'opus' }, true],
    ['same', { orchestration_model: 'sonnet' }, false],
    ['undeclared', { orchestration_effort: 'high' }, false],
    ['cleared', { orchestration_model: null }, true],
    ['missing', { orchestration_effort: 'high' }, true],
    ['unreadable', { orchestration_effort: 'high' }, true],
    ['missing-same', { orchestration_model: 'sonnet' }, false],
    ['invalid', { orchestration_model: 'invalid' }, false],
    ['conflict', { orchestration_model: 'opus' }, false]
  ])(
    'changes preset identity only with an owned value: %s',
    (kind, values, clears) => {
      const runtime = getWorkerRuntime();
      const created = runtime.execPresetCoordinator.create({
        expected_revision: runtime.execPresetCoordinator.snapshot().revision,
        name: `Profile ${kind}`,
        settings: { orchestration_model: 'sonnet' }
      });
      const preset = created.presets.find(
        (entry) => entry.name === `Profile ${kind}`
      );
      if (!preset) {
        throw new Error('Missing test preset');
      }
      const applied_exec_preset = {
        id: preset.id,
        name: preset.name,
        revision: created.revision,
        applied_at: 10
      };
      const seeded = runtime.queueStore.setOrchestrationDefaults(WS, {
        expected_revision: runtime.queueStore.snapshot(WS).revision,
        values: { orchestration_model: 'sonnet', orchestration_effort: null },
        applied_exec_preset
      });
      if (kind === 'missing' || kind === 'missing-same') {
        runtime.execPresetCoordinator.delete({
          expected_revision: created.revision,
          id: preset.id
        });
      } else if (kind === 'unreadable') {
        const presetStore = createExecPresetStore();
        vi.spyOn(presetStore, 'snapshot').mockImplementation(() => {
          throw new Error('unreadable');
        });
        const coordinator = createExecPresetCoordinator({
          queueStore: runtime.queueStore,
          presetStore
        });
        vi.spyOn(
          runtime.execPresetCoordinator,
          'changesAppliedExecPreset'
        ).mockImplementation(coordinator.changesAppliedExecPreset);
      }
      const socket = /** @type {any} */ ({ send: vi.fn() });
      setConnWorkspace(socket, /** @type {any} */ ({ root_dir: WS }));

      handleWorkerQueueSetOrchestrationDefaults(socket, {
        id: 'defaults',
        type: 'worker-queue-set-orchestration-defaults',
        payload: {
          expected_revision: kind === 'conflict' ? -1 : seeded.queue.revision,
          values
        }
      });

      expect(runtime.queueStore.snapshot(WS).applied_exec_preset).toEqual(
        clears ? null : applied_exec_preset
      );
    }
  );

  /** @param {Record<string, string|null>} values */
  function writeOrchestration(values) {
    const runtime = getWorkerRuntime();
    const general = runtime.execPresetCoordinator.create({
      expected_revision: runtime.execPresetCoordinator.snapshot().revision,
      name: '일반',
      settings: { orchestration_model: 'sonnet' }
    });
    const general_id =
      general.presets.find((entry) => entry.name === '일반')?.id ?? '';
    const quick_fix = runtime.execPresetCoordinator.create({
      expected_revision: general.revision,
      name: 'quick fix',
      applies_to: 'quick_fix',
      settings: { orchestration_model: 'sonnet' }
    });
    const quick_fix_id =
      quick_fix.presets.find((entry) => entry.name === 'quick fix')?.id ?? '';
    const applied_exec_preset = {
      id: general_id,
      name: '일반',
      revision: quick_fix.revision,
      applied_at: 10
    };
    const applied_quick_fix_preset = {
      id: quick_fix_id,
      name: 'quick fix',
      revision: quick_fix.revision,
      applied_at: 20
    };
    const seeded = runtime.queueStore.setOrchestrationDefaults(WS, {
      expected_revision: runtime.queueStore.snapshot(WS).revision,
      values: {
        orchestration_model: 'sonnet',
        quick_fix_orchestration_model: 'sonnet'
      },
      applied_exec_preset,
      applied_quick_fix_preset
    });
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, /** @type {any} */ ({ root_dir: WS }));

    handleWorkerQueueSetOrchestrationDefaults(socket, {
      id: 'defaults',
      type: 'worker-queue-set-orchestration-defaults',
      payload: { expected_revision: seeded.queue.revision, values }
    });

    return {
      queue: runtime.queueStore.snapshot(WS),
      applied_exec_preset,
      applied_quick_fix_preset
    };
  }

  test('releases only the quick_fix record for a quick_fix orchestration edit', () => {
    const result = writeOrchestration({
      quick_fix_orchestration_model: 'opus'
    });

    expect(result.queue).toMatchObject({
      applied_exec_preset: result.applied_exec_preset,
      applied_quick_fix_preset: null
    });
  });

  test('releases only the general record for a general orchestration edit', () => {
    const result = writeOrchestration({ orchestration_model: 'opus' });

    expect(result.queue).toMatchObject({
      applied_exec_preset: null,
      applied_quick_fix_preset: result.applied_quick_fix_preset
    });
  });

  test('releases both records when one write touches both profiles', () => {
    const result = writeOrchestration({
      orchestration_model: 'opus',
      quick_fix_orchestration_model: 'opus'
    });

    expect(result.queue).toMatchObject({
      applied_exec_preset: null,
      applied_quick_fix_preset: null
    });
  });
});

/**
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
function heldQueue(patch = {}) {
  return {
    ...laneQueue(),
    completion_intents: {
      'UI-3': {
        target_base: 'main',
        phase: 'holding',
        subject: {
          role: 'root',
          bead_id: 'UI-3',
          head_sha: 'a'.repeat(40),
          base_sha: 'b'.repeat(40),
          merged_sha: null
        },
        hold: {
          cause: 'verify_failure',
          reason: 'script_failed',
          summary: 'build failed',
          operation_id: 'verify-one',
          log_path: '/logs/verify.log',
          head_sha: 'a'.repeat(40),
          at: 100
        },
        ...patch
      }
    }
  };
}

describe('completion hold projection', () => {
  test('projects bounded hold evidence only while holding', () => {
    const queue = heldQueue();
    queue.completion_intents['UI-3'].hold = {
      cause: 'c'.repeat(300),
      reason: 'r'.repeat(600),
      summary: 's'.repeat(5000),
      operation_id: 'o'.repeat(300),
      log_path: 'p'.repeat(1100),
      head_sha: 'a'.repeat(70),
      at: 100
    };

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.completion_status['UI-3']).toMatchObject({
      phase: 'holding',
      failure_stage: 'verify',
      failure_reason: 'r'.repeat(500),
      log_path: 'p'.repeat(1000),
      hold: {
        cause: 'c'.repeat(200),
        reason: 'r'.repeat(500),
        summary: 's'.repeat(4000),
        operation_id: 'o'.repeat(200),
        log_path: 'p'.repeat(1000),
        head_sha: 'a'.repeat(64),
        at: 100
      }
    });
  });

  test('projects terminal evidence over a leftover hold', () => {
    const queue = heldQueue({
      phase: 'needs_human',
      terminal_reason: {
        reason: 'receipt_unresolvable:approval_forged',
        stage: 'merge_gate',
        evidence: 'forged approval',
        log_path: '/logs/terminal.log'
      }
    });

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.completion_status['UI-3']).toMatchObject({
      phase: 'needs_human',
      hold: null,
      failure_stage: 'merge_gate',
      failure_reason: 'receipt_unresolvable:approval_forged',
      log_path: '/logs/terminal.log'
    });
  });

  test('omits the hold from legacy intent projection', () => {
    const queue = heldQueue({ phase: 'gating', hold: undefined });

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.completion_status['UI-3']).toMatchObject({
      phase: 'gating',
      hold: null
    });
  });

  test('launches a resolution session for a holding row', async () => {
    const runtime = getWorkerRuntime();
    const queue = heldQueue();
    vi.spyOn(runtime.queueStore, 'snapshot').mockReturnValue(
      /** @type {any} */ (queue)
    );
    const resolve = vi
      .spyOn(runtime.resolveSession, 'resolve')
      .mockResolvedValue(
        /** @type {any} */ ({
          launched: true,
          session: 'launched',
          mode: 'fork',
          reason: null
        })
      );
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

    await handleWorkerResolveInSession(socket, {
      id: 'resolve-hold',
      type: 'worker-resolve-in-session',
      payload: { bead_id: 'UI-3', expected_revision: queue.revision }
    });

    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bead_id: 'UI-3',
        failure: {
          failure_class: '머지 전 검증 실패',
          reason: 'script_failed',
          stage: 'verify',
          detail: 'build failed',
          log_path: '/logs/verify.log',
          exit: 'fix_commit_push'
        }
      }),
      expect.any(Function)
    );
    expect(JSON.parse(socket.send.mock.calls[0][0]).payload.launched).toBe(
      true
    );
  });
});

describe('worker attempt route refusal', () => {
  test.each([
    [
      'route_changed',
      { prior_lane: 'quick_fix', current_route: 'spec_backed' }
    ],
    ['worktree_missing', undefined]
  ])(
    'serializes %s without absent route details or fanout',
    async (reason, route_change) => {
      const socket = /** @type {any} */ ({ send: vi.fn() });
      const resume = vi.fn(async () => ({
        ok: false,
        reason,
        route_change
      }));
      setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
      __registerWorkerAttachmentForTest(
        WS,
        /** @type {any} */ ({ scheduler: { resume } })
      );
      const store = getWorkerRuntime().queueStore;
      const revision = store.snapshot(WS).revision;
      const snapshot = vi.spyOn(store, 'snapshot');

      await handleWorkerAttemptResume(socket, {
        id: 'resume-route',
        type: 'worker-attempt-resume',
        // A click with a choice of its own is answered as asked; a plain one
        // goes on through the force handler.
        payload: {
          attempt_id: 'route-prior',
          expected_revision: revision,
          instructions: '이어서 진행'
        }
      });

      const payload = JSON.parse(socket.send.mock.calls[0][0]).payload;
      expect(payload).toMatchObject({
        resumed: false,
        reason
      });
      if (route_change) {
        expect(payload.route_change).toEqual(route_change);
      } else {
        expect(payload).not.toHaveProperty('route_change');
      }
      expect(resume).toHaveBeenCalledOnce();
      expect(socket.send).toHaveBeenCalledOnce();
      expect(snapshot).toHaveBeenCalledOnce();
    }
  );
});

describe('worker attempt PR recheck', () => {
  test.each([
    ['failed', 'attempt_not_running'],
    ['stopped', 'attempt_not_running'],
    ['withdrawn', 'attempt_withdrawn'],
    ['replaced-owner', 'owner_unconfirmed'],
    ['missing', 'attempt_not_found']
  ])('returns the PR recheck refusal for %s', async (attempt_id, reason) => {
    const socket = /** @type {any} */ ({ send: vi.fn() });
    const recheckAttemptPr = vi.fn(async () => ({
      status: 'out_of_scope',
      reason
    }));
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { recheckAttemptPr } })
    );
    const store = getWorkerRuntime().queueStore;
    const before = store.snapshot(WS);

    await handleWorkerAttemptRecheckPr(socket, {
      id: 'recheck',
      type: 'worker-attempt-recheck-pr',
      payload: { attempt_id }
    });

    expect(recheckAttemptPr).toHaveBeenCalledExactlyOnceWith(WS, attempt_id);
    expect(socket.send).toHaveBeenCalledOnce();
    expect(JSON.parse(socket.send.mock.calls[0][0]).payload).toEqual({
      attempt_id,
      status: 'out_of_scope',
      reason
    });
    expect(store.snapshot(WS)).toEqual(before);
  });
});

describe('decorateQueue bead_plan_groups (UI-ruwu §1)', () => {
  const PLAN = 'docs/superpowers/plans/2026-09-29-plan-issue-group.md';

  /**
   * A snapshot carrying the rows a plan group is computed from.
   *
   * @param {Array<{ id: string, anchor?: string, status?: string, plan_path?: string }>} issues
   * @param {Array<Record<string, unknown>>} [blocked]
   * @returns {any}
   */
  function planSnapshot(issues, blocked = []) {
    const all = issues.map((issue) => ({
      id: issue.id,
      status: issue.status ?? 'open',
      updated_at: 1,
      closed_at: null,
      metadata: {
        plan_path: issue.plan_path ?? PLAN,
        ...(issue.anchor === undefined
          ? {}
          : { plan_task_anchor: issue.anchor })
      }
    }));
    return {
      ...snapshotOf([]),
      all,
      id_index: new Map(all.map((issue) => [issue.id, issue])),
      ready_explain: { ready: [], blocked }
    };
  }

  test('maps each lane bead of a plan to its group', () => {
    seedSnapshots({
      [WS]: planSnapshot([
        { id: 'UI-1', anchor: 'Phase 1' },
        { id: 'UI-4', anchor: 'Phase 2' }
      ])
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.keys(out.bead_plan_groups).sort()).toEqual(['UI-1', 'UI-4']);
    expect(out.bead_plan_groups['UI-4']).toMatchObject({
      plan_path: PLAN,
      slug: 'plan-issue-group',
      index: 2,
      total: 2
    });
  });

  test('maps a done-lane bead of a plan to its group', () => {
    seedSnapshots({
      [WS]: planSnapshot([
        { id: 'UI-70', anchor: 'Phase 1', status: 'closed' },
        { id: 'UI-1', anchor: 'Phase 2' }
      ])
    });
    const queue = {
      ...laneQueue(),
      done: [{ bead_id: 'UI-70', added_at: Date.now() }]
    };

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.bead_plan_groups['UI-70']).toMatchObject({
      plan_path: PLAN,
      index: 1,
      total: 2
    });
  });

  test('keeps index and total over members that stand in no lane', () => {
    seedSnapshots({
      [WS]: planSnapshot([
        { id: 'UI-90', anchor: 'Phase 1', status: 'closed' },
        { id: 'UI-1', anchor: 'Phase 2' },
        { id: 'UI-91', anchor: 'Phase 3', status: 'deferred' }
      ])
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.keys(out.bead_plan_groups)).toEqual(['UI-1']);
    expect(out.bead_plan_groups['UI-1']).toMatchObject({ index: 2, total: 3 });
    expect(
      out.bead_plan_groups['UI-1'].members.map(
        (/** @type {any} */ member) => member.id
      )
    ).toEqual(['UI-90', 'UI-1', 'UI-91']);
  });

  test('answers for runnable and session rows like bead_dependents', () => {
    seedSnapshots({
      [WS]: planSnapshot([
        { id: 'UI-9', anchor: 'Phase 1' },
        { id: 'UI-8', anchor: 'Phase 2' }
      ])
    });
    mockRunnableRows([
      { bead_id: 'UI-9', scope_spec_id: '', description_scope: ['app/'] }
    ]);
    mockSessionRows([{ bead_id: 'UI-8', spec_id: '' }]);

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.keys(out.bead_plan_groups).sort()).toEqual(['UI-8', 'UI-9']);
  });

  test('carries a member open blockers from the snapshot explain rows', () => {
    seedSnapshots({
      [WS]: planSnapshot(
        [
          { id: 'UI-1', anchor: 'Phase 1' },
          { id: 'UI-4', anchor: 'Phase 2' }
        ],
        [{ id: 'UI-4', blocked_by: ['UI-1'] }]
      )
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(
      out.bead_plan_groups['UI-4'].members.map(
        (/** @type {any} */ member) => member.blocked_by
      )
    ).toEqual([[], ['UI-1']]);
  });

  test('omits the key when this workspace has no snapshot yet', () => {
    seedSnapshots({});

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.hasOwn(out, 'bead_plan_groups')).toBe(false);
  });

  test('omits the key when no target belongs to a group', () => {
    seedSnapshots({
      [WS]: planSnapshot([
        { id: 'UI-1', anchor: 'Phase 1' },
        { id: 'UI-50', anchor: 'Phase 2' }
      ])
    });
    mockRunnableRows([]);
    mockSessionRows([]);

    const out = /** @type {any} */ (
      decorateQueue(WS, { ...laneQueue(), queue: [], serial_lanes: [] })
    );

    expect(Object.hasOwn(out, 'bead_plan_groups')).toBe(false);
  });

  test('omits the key when the plan fails the group rule', () => {
    seedSnapshots({
      [WS]: planSnapshot([
        { id: 'UI-1', anchor: 'Phase 1-3' },
        { id: 'UI-4', anchor: 'Phase 2' }
      ])
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.hasOwn(out, 'bead_plan_groups')).toBe(false);
  });

  test('omits the key when the snapshot read throws', () => {
    seedSnapshots({
      [WS]: () => {
        throw new Error('coordinator gone');
      }
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.hasOwn(out, 'bead_plan_groups')).toBe(false);
  });
});

describe('decorateQueue bead_dependents (UI-8x90 §6.2)', () => {
  test('projects confirmed completion relationships from visible snapshots', () => {
    registerWorkspace({
      path: WS_PEER,
      database: path.join(WS_PEER, '.beads/db')
    });
    const local = snapshotOf([
      { id: 'UI-session', status: 'closed' },
      { id: 'UI-old', status: 'closed' },
      { id: 'UI-open' },
      { id: 'UI-hidden', status: 'closed', waits_on: ['UI-worker'] }
    ]);
    local.id_index.get('UI-old').closed_at = 100;
    local.id_index.get('UI-session').closed_at = 200;
    local.blocks_out.set('UI-session', ['UI-open', 'UI-old', 'missing']);
    const peer = snapshotOf([{ id: 'B-9', waits_on: ['UI-worker'] }]);
    peer.edges_in.set('UI-worker', [
      { issue_id: 'B-9', type: 'discovered-from' },
      { issue_id: 'B-9', type: 'discovered-from' }
    ]);
    seedSnapshots({ [WS]: local, [WS_PEER]: peer });

    const out = decorateQueue(WS, {
      ...laneQueue(),
      done: [{ bead_id: 'UI-worker', added_at: Date.now() }]
    });

    expect(out.done_relations).toEqual({
      'UI-session': [
        { id: 'UI-open', root_dir: WS, predecessor: true },
        { id: 'UI-old', root_dir: WS, released_at: 100 }
      ],
      'UI-worker': [
        { id: 'B-9', root_dir: WS_PEER, dependent: true, discovered: true }
      ]
    });
  });

  test('omits a completion link when two snapshots claim the same target', () => {
    registerWorkspace({
      path: WS_PEER,
      database: path.join(WS_PEER, '.beads/db')
    });
    seedSnapshots({
      [WS]: snapshotOf([{ id: 'UI-9', waits_on: ['UI-8'] }]),
      [WS_PEER]: snapshotOf([{ id: 'UI-9' }])
    });

    const out = decorateQueue(WS, {
      ...laneQueue(),
      done: [{ bead_id: 'UI-8', added_at: Date.now() }]
    });

    expect(out.done_relations).toBeUndefined();
  });

  test('answers for the same beads bead_scope targets', () => {
    seedSnapshots({
      [WS]: snapshotOf([
        { id: 'UI-1' },
        { id: 'UI-2' },
        { id: 'UI-3' },
        { id: 'UI-4' },
        { id: 'UI-8' },
        { id: 'UI-9' },
        { id: 'UI-20', waits_on: ['UI-1', 'UI-9'] }
      ])
    });
    mockRunnableRows([
      { bead_id: 'UI-9', scope_spec_id: '', description_scope: ['app/'] }
    ]);
    mockSessionRows([{ bead_id: 'UI-8', spec_id: '' }]);

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.keys(out.bead_dependents).sort()).toEqual([
      'UI-1',
      'UI-2',
      'UI-3',
      'UI-4',
      'UI-8',
      'UI-9'
    ]);
    expect(
      Object.keys(out.bead_scope).every((id) => id in out.bead_dependents)
    ).toBe(true);
    expect(out.bead_dependents['UI-1']).toEqual({ ids: ['UI-20'] });
    expect(out.bead_dependents['UI-9']).toEqual({ ids: ['UI-20'] });
  });

  test('leaves closed follow-ups out', () => {
    seedSnapshots({
      [WS]: snapshotOf([
        { id: 'UI-1' },
        { id: 'UI-20', status: 'closed', waits_on: ['UI-1'] },
        { id: 'UI-21', status: 'in_progress', waits_on: ['UI-1'] }
      ])
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(out.bead_dependents['UI-1']).toEqual({ ids: ['UI-21'] });
  });

  test('carries an empty array for a bead nothing visible waits on', () => {
    seedSnapshots({ [WS]: snapshotOf([{ id: 'UI-1' }]) });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(out.bead_dependents['UI-1']).toEqual({ ids: [] });
  });

  test('omits the key when this workspace has no snapshot yet', () => {
    seedSnapshots({});

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(Object.hasOwn(out, 'bead_dependents')).toBe(false);
  });

  test('carries the owning workspace of a peer-held follow-up', () => {
    registerWorkspace({
      path: WS_PEER,
      database: path.join(WS_PEER, '.beads/db')
    });
    seedSnapshots({
      [WS]: snapshotOf([{ id: 'UI-1' }, { id: 'UI-20', waits_on: ['UI-1'] }]),
      [WS_PEER]: snapshotOf([{ id: 'dotfiles-5', waits_on: ['UI-1'] }])
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(out.bead_dependents['UI-1']).toEqual({
      ids: ['UI-20', 'dotfiles-5'],
      root_dirs: { 'dotfiles-5': WS_PEER }
    });
  });

  test('computes from the peers it has when one has no snapshot yet', () => {
    registerWorkspace({
      path: WS_PEER,
      database: path.join(WS_PEER, '.beads/db')
    });
    seedSnapshots({
      [WS]: snapshotOf([{ id: 'UI-1' }, { id: 'UI-20', waits_on: ['UI-1'] }])
    });

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    expect(out.bead_dependents['UI-1']).toEqual({ ids: ['UI-20'] });
  });

  test('omits the key and logs when the decoration context throws', () => {
    seedSnapshots({
      [WS]: () => {
        throw new Error('coordinator gone');
      }
    });
    createDebug.enable('beads-ui:ws');
    const written = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const out = /** @type {any} */ (decorateQueue(WS, laneQueue()));

    createDebug.disable();
    expect(Object.hasOwn(out, 'bead_dependents')).toBe(false);
    expect(
      written.mock.calls.some(([line]) =>
        String(line).includes('bead dependents context failed')
      )
    ).toBe(true);
  });
});

describe('decorateQueue persisted blocker owners (UI-yue8 §6.2)', () => {
  test('carries a foreign blocker from a waiting attempt', async () => {
    await warmForeignPrefixes();
    seedIssue('UI-20');

    const out = /** @type {any} */ (
      decorateQueue(WS, waitingQueue([{ id: 'dotfiles-7' }]))
    );

    expect(out.blocker_workspaces).toEqual({ 'dotfiles-7': WS_PEER });
  });

  test('carries a foreign blocker from prerequisite_unmet admission', async () => {
    await warmForeignPrefixes();
    seedIssue('UI-20');
    const queue = {
      ...waitingQueue([]),
      attempts: {},
      queue: [{ bead_id: 'UI-20', added_at: 1 }],
      admission: {
        'UI-20': {
          reason: 'prerequisite_unmet',
          at: 1,
          blockers: [{ id: 'dotfiles-8' }]
        }
      }
    };

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.blocker_workspaces).toEqual({ 'dotfiles-8': WS_PEER });
  });

  test('omits same-rig and unowned blocker ids', async () => {
    await warmForeignPrefixes();
    seedIssue('UI-20');

    const out = /** @type {any} */ (
      decorateQueue(WS, waitingQueue([{ id: 'UI-9' }, { id: 'ext-1' }]))
    );

    expect(Object.hasOwn(out, 'blocker_workspaces')).toBe(false);
  });

  test('resolves persisted blocker owners without a bd call', async () => {
    await warmForeignPrefixes();
    seedIssue('UI-20');
    vi.mocked(runBdJsonProjected).mockClear();

    const out = /** @type {any} */ (
      decorateQueue(WS, waitingQueue([{ id: 'dotfiles-9' }]))
    );

    expect(out.blocker_workspaces).toEqual({ 'dotfiles-9': WS_PEER });
    expect(runBdJsonProjected).not.toHaveBeenCalled();
  });
});

describe('✕ withdrawal and [지금 재시도] ops (2026-10-01 stall-reconcile)', () => {
  test('records the discard of a row without an attempt that did not begin', async () => {
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    const store = getWorkerRuntime().queueStore;
    const timeline = vi.spyOn(store, 'recordTimelineEvent');
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({
        discardCoordinator: {
          discard: async () => ({ ok: false, reason: 'attempt_settling' })
        }
      })
    );

    await handleWorkerDiscard(socket, {
      id: 'discard-withdrawn',
      type: 'worker-discard',
      payload: {
        bead_id: 'UI-9',
        expected_revision: store.snapshot(WS).revision
      }
    });

    expect(replyOf(socket).payload).toMatchObject({
      accepted: false,
      operation_id: null,
      reason: 'attempt_settling'
    });
    expect(timeline).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({
        bead_id: 'UI-9',
        kind: 'user_action',
        summary: '[폐기] 클릭 · 실패: attempt_settling'
      })
    );
  });
  /**
   * @param {Record<string, any>} scheduler
   */
  function attachedSocket(scheduler) {
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __registerWorkerAttachmentForTest(WS, /** @type {any} */ ({ scheduler }));
    return socket;
  }

  /**
   * @param {any} socket
   * @returns {any}
   */
  function replyOf(socket) {
    return JSON.parse(socket.send.mock.calls[0][0]);
  }

  test('forwards worker-attempt-withdraw to the scheduler and reports the withdrawal', async () => {
    const withdraw = vi.fn(async () => ({ ok: true }));
    const socket = attachedSocket({ withdraw });

    await handleWorkerAttemptWithdraw(socket, {
      id: 'w1',
      type: 'worker-attempt-withdraw',
      payload: { attempt_id: 'a1' }
    });

    expect(withdraw).toHaveBeenCalledExactlyOnceWith(WS, 'a1');
    expect(replyOf(socket).payload).toEqual({
      attempt_id: 'a1',
      withdrawn: true,
      already_settled: false,
      reason: null
    });
  });

  test('carries the reason back when nothing could end the attempt', async () => {
    const socket = attachedSocket({
      withdraw: vi.fn(async () => ({ ok: false, reason: 'attempt_not_found' }))
    });

    await handleWorkerAttemptWithdraw(socket, {
      id: 'w2',
      type: 'worker-attempt-withdraw',
      payload: { attempt_id: 'a1' }
    });

    expect(replyOf(socket).payload).toMatchObject({
      withdrawn: false,
      reason: 'target_unknown',
      force: { outcome: 'failed' }
    });
  });

  test('rejects a withdrawal without an attempt id', async () => {
    const withdraw = vi.fn();
    const socket = attachedSocket({ withdraw });

    await handleWorkerAttemptWithdraw(socket, {
      id: 'w3',
      type: 'worker-attempt-withdraw',
      payload: {}
    });

    expect(replyOf(socket)).toMatchObject({
      ok: false,
      error: { code: 'bad_request' }
    });
    expect(withdraw).not.toHaveBeenCalled();
  });

  test('forwards worker-attempt-retry-now for one bead', async () => {
    const retryNow = vi.fn(async () => ({ ok: true }));
    const socket = attachedSocket({ retryNow });

    await handleWorkerAttemptRetryNow(socket, {
      id: 'r1',
      type: 'worker-attempt-retry-now',
      payload: { bead_id: 'UI-5' }
    });

    expect(retryNow).toHaveBeenCalledExactlyOnceWith(WS, 'UI-5');
    expect(replyOf(socket).payload).toEqual({
      bead_id: 'UI-5',
      retried: true,
      reason: null
    });
  });

  /**
   * @param {Record<string, any>} attempts
   * @returns {Record<string, unknown>}
   */
  function withdrawnQueue(attempts) {
    return {
      revision: 1,
      auto_advance: false,
      auto_merge: false,
      queue: [],
      serial_lanes: [],
      pr_wait: [],
      done: [],
      attempts,
      admission: {},
      exec_defaults: {}
    };
  }

  test('projects the ⏏ material of a bead whose latest attempt was withdrawn', () => {
    const out = /** @type {any} */ (
      decorateQueue(
        WS,
        withdrawnQueue({
          w1: {
            attempt_id: 'w1',
            bead_id: 'UI-9',
            status: 'paused',
            cause: 'withdrawn',
            started_at: 5,
            session_id: 'sid-9',
            withdrawn: {
              at: 9,
              from_status: 'retry_wait',
              from_cause: 'verify_failed:gh_observation_failed'
            }
          }
        })
      )
    );

    expect(out.withdrawn_beads).toEqual({
      'UI-9': {
        attempt_id: 'w1',
        at: 9,
        from_status: 'retry_wait',
        from_cause: 'verify_failed:gh_observation_failed',
        worktree_path: null,
        worktree_present: false,
        branch: 'UI-9',
        has_session: true
      }
    });
  });

  test('drops the ⏏ material once a newer attempt of the bead exists', () => {
    const out = /** @type {any} */ (
      decorateQueue(
        WS,
        withdrawnQueue({
          w1: {
            attempt_id: 'w1',
            bead_id: 'UI-9',
            status: 'paused',
            started_at: 5,
            withdrawn: { at: 9, from_status: 'running', from_cause: null }
          },
          w2: {
            attempt_id: 'w2',
            bead_id: 'UI-9',
            status: 'running',
            started_at: 20,
            resumed_from: 'w1'
          }
        })
      )
    );

    expect(Object.hasOwn(out, 'withdrawn_beads')).toBe(false);
  });

  test('drops the withdrawn chip after the preserved attempt is discarded', () => {
    const out = /** @type {any} */ (
      decorateQueue(
        WS,
        withdrawnQueue({
          w1: {
            attempt_id: 'w1',
            bead_id: 'UI-9',
            status: 'discarded',
            withdrawn: { at: 9, from_status: 'running', from_cause: null }
          }
        })
      )
    );

    expect(Object.hasOwn(out, 'withdrawn_beads')).toBe(false);
  });
});

test.each(['fork', 'fresh'])(
  'checks a failure %s without opening a window or publishing a queue',
  async (mode) => {
    const runtime = getWorkerRuntime();
    const queue = heldQueue();
    vi.spyOn(runtime.queueStore, 'snapshot').mockReturnValue(
      /** @type {any} */ (queue)
    );
    vi.mocked(kvGetJson).mockResolvedValueOnce({ ok: true, value: {} });
    const runSessionHub = vi.fn();
    const metadata =
      mode === 'fork' ? { session_ref: 'claude:source@host' } : {};
    const resolve = createResolveSession({
      getConfig: () => ({}),
      bd: { readIssue: async () => ({ metadata }) },
      runSessionHub,
      sessionRefOptions: {
        home_dir: WS,
        hostname: 'host',
        fs: { readdirSync: () => ['project'], statSync: () => ({ mtimeMs: 1 }) }
      }
    });
    vi.spyOn(runtime.resolveSession, 'resolve').mockImplementation(
      resolve.resolve
    );
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    const refresh = vi.fn();
    const unsubscribe = onWorkerSnapshotRefresh(refresh);

    try {
      await handleWorkerResolveInSession(socket, {
        id: 'resolve',
        type: 'worker-resolve-in-session',
        payload: {
          bead_id: 'UI-3',
          expected_revision: queue.revision,
          precheck: true
        }
      });
    } finally {
      unsubscribe();
    }

    expect(JSON.parse(socket.send.mock.calls[0][0]).payload).toMatchObject({
      launched: false,
      review_target: { mode },
      review_stages: { spec: '', plan: '' }
    });
    expect(runSessionHub).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  }
);

test('returns a direct historical attempt alongside a paged union and a full usage total', async () => {
  const runtime = getWorkerRuntime();
  const archive = Array.from({ length: 25 }, (_, i) => ({
    attempt_id: `attempt-${i}`,
    bead_id: 'UI-detail',
    runner: 'claude',
    status: 'done',
    started_at: i,
    usage: { input_tokens: 2, output_tokens: 1 }
  }));
  // The queue store's public read already resolves duplicates in favor of
  // the current record. Only the worker detail's paging is under test here.
  archive[0] = {
    ...archive[0],
    status: 'failed',
    usage: { input_tokens: 12, output_tokens: 1 }
  };
  vi.spyOn(runtime.queueStore, 'readAttemptsForBead').mockReturnValue(
    /** @type {any} */ (archive)
  );
  const send = vi.fn();
  const ws = /** @type {any} */ ({ send, readyState: 1, OPEN: 1 });

  try {
    await handleBeadDetail(ws, {
      id: 'req-detail',
      type: 'subscribe-bead-detail',
      payload: {
        id: 'detail',
        root_dir: WS,
        bead_id: 'UI-detail',
        attempt_id: 'attempt-0'
      }
    });

    const reply = JSON.parse(send.mock.calls.at(-1)?.[0]).payload;
    expect(reply.attempts.items).toHaveLength(20);
    expect(
      reply.attempts.items.some(
        (/** @type {any} */ row) => row.attempt_id === 'attempt-0'
      )
    ).toBe(false);
    expect(reply.attempt.status).toBe('failed');
    expect(reply.usage.providers.claude.subtotal).toBe(85);
  } finally {
    detachBeadDetails(ws);
  }
});

test('matches legacy timeline usage across current and transferred attempts', async () => {
  const workspace = fs.mkdtempSync(
    path.join(os.tmpdir(), 'bdui-detail-union-')
  );
  const bead_id = 'UI-detail';
  const archive = Array.from({ length: 21 }, (_, i) => ({
    attempt_id: `attempt-${i}`,
    bead_id,
    runner: 'claude',
    status: 'done',
    started_at: i,
    usage: { input_tokens: 2, output_tokens: 1, total_cost_usd: 0.5 }
  }));
  const current = {
    ...archive[0],
    usage: { input_tokens: 12, output_tokens: 1, total_cost_usd: 1 }
  };
  const queue_file = queueFilePath(workspace);
  const send = vi.fn();
  const ws = /** @type {any} */ ({ send, readyState: 1, OPEN: 1 });
  try {
    registerWorkspace({
      path: workspace,
      database: path.join(workspace, '.beads/db')
    });
    fs.mkdirSync(path.dirname(queue_file), { recursive: true });
    fs.writeFileSync(
      queue_file,
      JSON.stringify({ attempts: { [current.attempt_id]: current } })
    );
    for (const row of archive) {
      const file = attemptRecordPath(workspace, bead_id, row.attempt_id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(row));
    }
    const target = { root_dir: workspace, bead_id };
    await handleGetBeadTimeline(ws, {
      id: 'legacy',
      type: 'get-bead-timeline',
      payload: target
    });
    const legacy = JSON.parse(send.mock.calls[0][0]).payload;
    /** @type {Array<{ attempt_id: string, usage: {input_tokens: number} }>} */
    const attempts = legacy.attempts;
    const expected = summarizeUsage(
      sumAttemptUsage(
        Object.fromEntries(attempts.map((row) => [row.attempt_id, row])),
        bead_id,
        runtimeCatalog()
      )
    );

    await handleBeadDetail(ws, {
      id: 'summary',
      type: 'subscribe-bead-detail',
      payload: { ...target, id: 'detail' }
    });
    const detail = JSON.parse(send.mock.calls[1][0]).payload;

    expect(attempts).toHaveLength(21);
    expect(
      attempts.find((row) => row.attempt_id === current.attempt_id)?.usage
        .input_tokens
    ).toBe(12);
    expect(detail.attempts.items).toHaveLength(20);
    expect(detail.usage.providers.claude.subtotal).toBe(73);
    expect(detail.usage).toEqual(expected);
  } finally {
    detachBeadDetails(ws);
    removeTempDir(workspace);
    removeTempDir(path.dirname(queue_file));
  }
});

describe('decorateQueue bead_origins (UI-ntsg §5)', () => {
  /**
   * `UI-src` found every other Bead and waits for the ones in `prerequisites`.
   *
   * @param {Array<{ id: string, status?: string }>} found
   * @param {string[]} [prerequisites]
   */
  function seedFound(found, prerequisites = []) {
    const local = snapshotOf([{ id: 'UI-src' }, ...found]);
    for (const issue of local.all) {
      issue.closed_at = issue.status === 'closed' ? 100 : null;
    }
    local.edges_in.set(
      'UI-src',
      found.map(({ id }) => ({ issue_id: id, type: 'discovered-from' }))
    );
    local.blocks_out.set('UI-src', prerequisites);
    seedSnapshots(
      Object.fromEntries(
        visibleWorkspaceRoots().map((root) => [
          root,
          root === WS ? local : snapshotOf([])
        ])
      )
    );
  }

  test('answers for every lane, a candidate and a deferred Bead', () => {
    seedFound(
      [
        { id: 'UI-1' },
        { id: 'UI-2' },
        { id: 'UI-3', status: 'resolved' },
        { id: 'UI-4' },
        { id: 'UI-candidate' },
        { id: 'UI-deferred', status: 'deferred' },
        { id: 'UI-finished', status: 'closed' }
      ],
      ['UI-1']
    );

    const out = /** @type {any} */ (
      decorateQueue(WS, {
        ...laneQueue(),
        done: [{ bead_id: 'UI-finished', added_at: Date.now() }]
      })
    );

    const followup = {
      kind: 'followup',
      source_id: 'UI-src',
      source_root_dir: WS
    };
    expect(out.bead_origins).toEqual({
      'UI-1': {
        kind: 'prerequisite',
        source_id: 'UI-src',
        source_root_dir: WS
      },
      'UI-2': followup,
      'UI-3': followup,
      'UI-4': followup,
      'UI-candidate': followup,
      'UI-deferred': followup,
      'UI-finished': followup
    });
  });

  test('leaves a Bead closed outside the lanes to its own row', () => {
    seedFound([{ id: 'UI-old', status: 'closed' }]);

    const out = decorateQueue(WS, laneQueue());

    expect(out).not.toHaveProperty('bead_origins');
  });

  test('puts the origin on the closed row of the monitor', () => {
    seedFound([{ id: 'UI-old', status: 'closed' }]);

    const [workspace] = /** @type {any[]} */ (
      buildMonitorPipeline({
        listWorkspaces: () => [{ path: WS }],
        listHidden: () => [],
        snapshotFor: () => laneQueue(),
        runnableFor: () => [],
        sessionActiveFor: () => [],
        deferredFor: () => [],
        titleCache: () => null
      })
    );

    expect(workspace.session_done).toMatchObject([
      {
        id: 'UI-old',
        bead_origin: {
          kind: 'followup',
          source_id: 'UI-src',
          source_root_dir: WS
        }
      }
    ]);
  });
});
