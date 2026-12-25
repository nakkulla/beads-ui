import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MESSAGE_TYPES } from '../app/protocol.js';
import { removeTempDir } from '../test/remove-temp-dir.js';
import { __resetConversationSettingsForTest } from './conversation-settings.js';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest,
  __setUnattachedAdmissionCheckForTest,
  createWorkerAttachment
} from './worker/attach.js';
import { EXEC_SETTING_KEYS } from './worker/exec-enums.js';
import {
  __resetRepoOpsDisplayForTest,
  recordRepoOpsDisplay
} from './worker/repo-ops-display.js';
import { getWorkerRuntime } from './worker/runtime.js';
import {
  __resetRegistriesForTest,
  __resetWorkerQueueForTest,
  attachWsServer,
  handleMessage
} from './ws.js';
import { getConnWorkspace, setConnWorkspace } from './ws/context.js';
import { createKeyedFrameNormalizer } from './ws/keyed-frames-fixture.js';
import {
  __refreshWorkerAccountCatalogForTest,
  __setWorkerAccountCatalogForTest,
  __setWorkspaceAccountsReaderForTest,
  decorateQueue,
  workerQueueSubscriberCount
} from './ws/worker-handlers.js';
import { DIRECT_CAPABILITIES } from './ws/worker-handlers.session-finish.js';

// `subscribe-worker-queue`는 세션 레인 스캔을 트리거한다 (UI-0a2m) — 실제 bd
// 프로세스가 뜨지 않도록 스냅샷 요청을 주입 가능한 응답으로 바꾼다. 기본은
// "읽을 수 없음"이라 스캔이 조용히 negative-cache로 끝난다.
const snapshot_seam = vi.hoisted(() => ({
  /** @type {{ ok: boolean, stale?: boolean, snapshot?: any }} */
  response: { ok: false }
}));
vi.mock('./workspace-snapshot-runtime.js', () => ({
  requestWorkspaceSnapshot: async () => snapshot_seam.response,
  peekWorkspaceSnapshot: () => null,
  signalWorkspaceSnapshotMutation: () => {},
  __resetWorkspaceSnapshotRuntimeForTest: () => {},
  __setWorkspaceSnapshotCoordinatorFactoryForTest: () => {}
}));

// [보관 해제] reads the bead's status with a fresh `bd show` (UI-0d9i §3.3).
// A test names the statuses it answers; every other bd read passes through,
// except the prerequisite read of a lane write (UI-ua50): it answers nothing
// known, so no test waits behind another repository's reads.
const bd_show_seam = vi.hoisted(() => ({
  /** @type {Record<string, string>} */
  statuses: {}
}));
vi.mock('./bd.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    /**
     * @param {string} family
     * @param {string[]} args
     * @param {any} [options]
     */
    runBdJsonProjected: async (family, args, options) => {
      if (args[0] === 'show' && Object.hasOwn(bd_show_seam.statuses, args[1])) {
        return {
          ok: true,
          protocol: { format: 'bare', schema_version: null },
          data: { id: args[1], status: bd_show_seam.statuses[args[1]] }
        };
      }
      if (args[0] === 'list' && args.includes('--id')) {
        return { ok: true, data: [] };
      }
      return actual.runBdJsonProjected(family, args, options);
    }
  };
});

/** @type {string} */
let tmp_state;

/**
 * A minimal fake socket that records everything the server sends.
 *
 * @returns {{ sent: string[], readyState: number, OPEN: number, send(msg: string): void }}
 */
function fakeSocket() {
  const normalize = createKeyedFrameNormalizer();
  /** @type {any} */
  const sock = {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      sock.sent.push(normalize(String(msg)));
    }
  };
  return sock;
}

/**
 * @param {{ sent: string[] }} sock
 * @param {string} id
 * @param {string} type
 * @param {Record<string, unknown>} [payload]
 * @returns {Promise<any>}
 */
async function send(sock, id, type, payload) {
  await handleMessage(
    /** @type {any} */ (sock),
    Buffer.from(JSON.stringify({ id, type, payload }))
  );
}

/**
 * @param {{ sent: string[] }} sock
 * @param {string} id
 * @returns {any}
 */
function replyFor(sock, id) {
  for (const raw of sock.sent) {
    const m = JSON.parse(raw);
    if (m.id === id) {
      return m;
    }
  }
  return null;
}

/**
 * @param {{ sent: string[] }} sock
 * @returns {any[]}
 */
function queueSnapshots(sock) {
  return sock.sent
    .map((m) => JSON.parse(m))
    .filter((m) => m.type === 'worker-queue-snapshot')
    .map((m) => m.payload.queue);
}

/**
 * The whole snapshot payload (envelope addressing included), not just `queue`.
 *
 * @param {{ sent: string[] }} sock
 * @returns {any[]}
 */
function queueSnapshotPayloads(sock) {
  return sock.sent
    .map((m) => JSON.parse(m))
    .filter((m) => m.type === 'worker-queue-snapshot')
    .map((m) => m.payload);
}

beforeEach(async () => {
  bd_show_seam.statuses = {};
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-wsq-'));
  process.env.XDG_STATE_HOME = tmp_state;
  __resetRegistriesForTest();
  __resetWorkerQueueForTest();
  // 구독은 계정 조회를 기다리지 않고 시작하고 끝나면 스냅샷을 다시 보낸다. 실제
  // 계정 사용량이 늦게 도착해 단언 사이에 끼어들지 않도록 빈 목록을 먼저 채운다.
  __setWorkerAccountCatalogForTest({
    listClaude: async () => ({ ok: true, accounts: [] })
  });
  __setWorkspaceAccountsReaderForTest(async () => null);
  await __refreshWorkerAccountCatalogForTest();
  __setUnattachedAdmissionCheckForTest(async () => ({ ok: true }));
  __resetRepoOpsDisplayForTest();
  const absent_repo_ops = {
    status: 'absent',
    source_path: 'repo-ops/config.toml',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    verify: null,
    deploy: null,
    error_code: null
  };
  recordRepoOpsDisplay('', /** @type {any} */ (absent_repo_ops));
  recordRepoOpsDisplay(process.cwd(), /** @type {any} */ (absent_repo_ops));
  // Seed DEFAULT_WORKSPACE so bare sockets resolve a deterministic workspace.
  attachWsServer(createServer(), { path: '/ws' });
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  __resetRegistriesForTest();
  __resetWorkerQueueForTest();
  __resetWorkerAttachmentsForTest();
  __resetRepoOpsDisplayForTest();
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

describe('ws worker-queue channel', () => {
  test('async feedback includes the latest preparation in an initial subscription and fresh queue reads', async () => {
    const sock = fakeSocket();
    const state = {
      'UI-1': { feedback_id: 'req', operation: 'start', stage: 'install' }
    };
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({ scheduler: { launchFeedback: () => state } })
    );

    await send(sock, 'sub', 'subscribe-worker-queue', { id: 'q' });
    const current = decorateQueue(
      process.cwd(),
      getWorkerRuntime().queueStore.snapshot(process.cwd())
    );

    expect(queueSnapshots(sock)[0]?.launch_feedback).toEqual(state);
    expect(current.launch_feedback).toEqual(state);
  });

  test('sends the queue again once the hub answers what it supports', async () => {
    const sock = fakeSocket();
    const support = { continue: ['claude'], finish: ['claude'] };
    /** @type {typeof support|null} */
    let known = null;
    vi.spyOn(DIRECT_CAPABILITIES, 'peek').mockImplementation(() => known);
    vi.spyOn(DIRECT_CAPABILITIES, 'refresh').mockImplementation(
      async (changed) => {
        await Promise.resolve();
        known = support;
        changed();
      }
    );

    await send(sock, 'sub', 'subscribe-worker-queue', { id: 'q' });

    await vi.waitFor(() =>
      expect(queueSnapshots(sock).at(-1)?.direct_session).toEqual(support)
    );
    expect(queueSnapshots(sock)[0]?.direct_session).toBeNull();
  });

  test('projects one bounded root completion status', () => {
    const root_bead_id = 'UI-root';
    const snapshot = /** @type {any} */ (
      decorateQueue('', {
        revision: 1,
        slots: 2,
        queue: [],
        attempts: {},
        pr_wait: [{ bead_id: root_bead_id, added_at: 1 }],
        done: [],
        cleanup_failed: {},
        completion_intents: {
          [root_bead_id]: {
            target_base: 'main',
            phase: 'cleaning',
            subject: {
              role: 'root',
              bead_id: root_bead_id,
              pr_url: 'https://github.com/o/r/pull/1',
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              merged_sha: null
            },
            active_op: null,
            terminal_reason: null
          }
        }
      })
    );

    expect(snapshot).not.toHaveProperty('completion_intents');
    expect(
      snapshot.pr_wait.map((/** @type {any} */ entry) => entry.bead_id)
    ).toEqual([root_bead_id]);
    expect(snapshot.completion_status[root_bead_id]).toEqual({
      root_bead_id,
      phase: 'cleaning',
      subject_role: 'root',
      subject_bead_id: root_bead_id,
      head_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      merged_sha: null,
      active_attempt_id: null,
      failure_stage: null,
      failure_reason: null,
      evidence: null,
      log_path: null,
      hold: null,
      terminal_reason: null,
      auto_resolution: null,
      followup_wait: null
    });
  });

  test('projects malformed completion state as an explicit terminal status', () => {
    const snapshot = /** @type {any} */ (
      decorateQueue('', {
        revision: 1,
        slots: 2,
        queue: [],
        attempts: {},
        pr_wait: [{ bead_id: 'UI-root', added_at: 1 }],
        done: [],
        cleanup_failed: {},
        completion_intents: {
          'UI-root': { phase: 'mystery' }
        }
      })
    );

    expect(snapshot.completion_status['UI-root']).toMatchObject({
      phase: 'needs_human',
      terminal_reason: 'intent_state_invalid'
    });
    expect(snapshot.completion_status['UI-root']).toMatchObject({
      failure_stage: 'state',
      failure_reason: 'intent_state_invalid',
      evidence: 'completion_intent_malformed'
    });
  });

  test('projects only UI-safe fields from active discard operations', () => {
    const snapshot = /** @type {any} */ (
      decorateQueue('', {
        revision: 1,
        queue: [],
        attempts: {},
        pr_wait: [],
        done: [],
        discard_operations: {
          active: {
            operation_id: 'active',
            bead_id: 'UI-1',
            attempt_id: 'att-1',
            requested_at: 10,
            mode: 'unmerged',
            phase: 'archived',
            process_identity: { pid: 1, pgid: 1, started_at: 1 },
            source_snapshot: {
              repo: '/secret/repo',
              worktree: '/secret/repo/.worktrees/UI-1',
              session_id: 'secret-session',
              bead_status: 'resolved'
            },
            backup: {
              path: '/local/archive/UI-1',
              manifest_sha256: 'a'.repeat(64),
              verified_at: 20
            },
            original_pr: {
              number: 1,
              url: 'https://github.com/o/r/pull/1',
              state: 'OPEN',
              raw_secret: 'hidden'
            },
            revert_pr: null,
            receipts: { internal: { path: '/secret/receipt' } },
            last_error: null
          },
          completed: {
            operation_id: 'completed',
            bead_id: 'UI-2',
            requested_at: 5,
            mode: 'unmerged',
            phase: 'done',
            source_snapshot: { repo: '/secret/repo' }
          }
        }
      })
    );

    expect(snapshot.discard_operations).toEqual({
      active: {
        operation_id: 'active',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        requested_at: 10,
        mode: 'unmerged',
        phase: 'archived',
        backup: {
          path: '/local/archive/UI-1',
          manifest_sha256: 'a'.repeat(64),
          verified_at: 20
        },
        original_pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'OPEN',
          head_ref: null,
          head_sha: null,
          base_ref: null,
          merged_sha: null
        },
        revert_pr: null,
        hub_close_wait: null,
        last_error: null
      }
    });
    expect(JSON.stringify(snapshot.discard_operations)).not.toContain('secret');
  });

  test('projects the hub close wait stage and deadline of a discard', () => {
    const operation = {
      operation_id: 'waiting',
      bead_id: 'UI-1',
      phase: 'backup_verified',
      receipts: {
        hub_close_wait: {
          stage: 'window_closing',
          started_at: 1000,
          deadline_at: 61000,
          note: '/secret/receipt'
        }
      }
    };

    const snapshot = /** @type {any} */ (
      decorateQueue('', {
        revision: 1,
        queue: [],
        attempts: {},
        pr_wait: [],
        done: [],
        discard_operations: { waiting: operation }
      })
    );

    expect(snapshot.discard_operations.waiting.hub_close_wait).toEqual({
      stage: 'window_closing',
      started_at: 1000,
      deadline_at: 61000
    });
  });

  test('drops a hub close wait with an unknown stage', () => {
    const operation = {
      operation_id: 'waiting',
      bead_id: 'UI-1',
      phase: 'backup_verified',
      receipts: {
        hub_close_wait: { stage: 'other', started_at: 1, deadline_at: 2 }
      }
    };

    const snapshot = /** @type {any} */ (
      decorateQueue('', {
        revision: 1,
        queue: [],
        attempts: {},
        pr_wait: [],
        done: [],
        discard_operations: { waiting: operation }
      })
    );

    expect(snapshot.discard_operations.waiting.hub_close_wait).toBeNull();
  });

  test('projects the optional durable resolution wait record', () => {
    const resolution = {
      attempt_id: 'resolution-1',
      subject_bead_id: 'UI-1',
      deadline_at: 100,
      state: 'yielded',
      yielded_at: 101,
      settled_at: null
    };
    const snapshot = /** @type {any} */ (
      decorateQueue('', {
        revision: 1,
        slots: 2,
        queue: [],
        attempts: {},
        pr_wait: [{ bead_id: 'UI-1', added_at: 1 }],
        done: [],
        cleanup_failed: {},
        merge_queue: [{ bead_id: 'UI-1', resolution_rounds: 1, resolution }],
        completion_intents: {}
      })
    );

    expect(snapshot.merge_queue).toEqual([
      { bead_id: 'UI-1', resolution_rounds: 1, resolution }
    ]);
  });

  test('stores the workspace orchestration defaults under the queue revision', async () => {
    const sock = fakeSocket();

    await send(sock, 'q1', 'worker-queue-set-orchestration-defaults', {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet', orchestration_effort: 'high' }
    });

    expect(replyFor(sock, 'q1').payload).toMatchObject({
      applied: true,
      conflict: false,
      queue: { orchestration_model: 'sonnet', orchestration_effort: 'high' }
    });
  });

  test('rejects a session key on the orchestration-defaults route', async () => {
    const sock = fakeSocket();

    await send(sock, 'q2', 'worker-queue-set-orchestration-defaults', {
      expected_revision: 0,
      values: { spec_review_model: 'codex' }
    });

    expect(replyFor(sock, 'q2').payload.applied).toBe(false);
  });

  test('subscribe emits an initial queue snapshot', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    expect(replyFor(sock, 's1').ok).toBe(true);
    const snaps = queueSnapshots(sock);
    expect(snaps.length).toBe(1);
    expect(snaps[0]).toMatchObject({ revision: 0, queue: [], slots: 2 });
  });

  test('advertises automatic placement and pushes only the first registration', async () => {
    const sock = fakeSocket();
    await send(sock, 'sub', 'subscribe-worker-queue', { id: 'wq' });
    const request = {
      bead_id: 'UI-1',
      expected_revision: 0,
      auto_position: true
    };

    await send(sock, 'first', 'worker-queue-place', request);
    await send(sock, 'again', 'worker-queue-place', request);

    expect(queueSnapshots(sock)).toMatchObject([
      { revision: 0, auto_position: true, queue_actions: 1 },
      { revision: 1, auto_position: true }
    ]);
    expect(replyFor(sock, 'again').payload.positions).toMatchObject([
      { bead_id: 'UI-1', source: 'reused' }
    ]);
  });

  test('place bumps revision and pushes a fresh snapshot to subscribers', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-1',
      expected_revision: 0
    });
    const reply = replyFor(sock, 'm1');
    expect(reply.ok).toBe(true);
    expect(reply.payload.applied).toBe(true);
    expect(reply.payload.queue.revision).toBe(1);

    const snaps = queueSnapshots(sock);
    expect(snaps.length).toBe(1);
    expect(snaps[0].revision).toBe(1);
    expect(snaps[0].queue.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-1'
    ]);
  });

  test('stale-revision place returns a conflict + current snapshot, no push', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-1',
      expected_revision: 0
    });
    sock.sent = [];

    // A second client still thinks revision is 0.
    await send(sock, 'm2', 'worker-queue-place', {
      bead_id: 'UI-2',
      expected_revision: 0
    });
    const reply = replyFor(sock, 'm2');
    expect(reply.ok).toBe(true);
    expect(reply.payload.applied).toBe(false);
    expect(reply.payload.conflict).toBe(true);
    // Current snapshot returned so the client can re-sync + retry.
    expect(reply.payload.queue.revision).toBe(1);
    expect(
      reply.payload.queue.queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1']);
    // No fanout snapshot on conflict.
    expect(queueSnapshots(sock).length).toBe(0);
  });

  test('remove pushes an updated snapshot', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-1',
      expected_revision: 0
    });
    sock.sent = [];

    await send(sock, 'm2', 'worker-queue-remove', {
      bead_id: 'UI-1',
      expected_revision: 1
    });
    const snaps = queueSnapshots(sock);
    expect(snaps.at(-1).queue).toEqual([]);
    expect(snaps.at(-1).revision).toBe(2);
  });

  test('reports an absent bead remove as unapplied', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-queue-remove', {
      bead_id: 'missing',
      expected_revision: 0
    });

    const reply = sock.sent
      .map((/** @type {string} */ raw) => JSON.parse(raw))
      .find((/** @type {any} */ message) => message.id === 'm1');
    expect(reply.payload).toMatchObject({
      applied: false,
      conflict: false,
      queue: { revision: 0 }
    });
    expect(queueSnapshots(sock)).toEqual([]);
  });

  test('two subscribers both receive the fanout snapshot', async () => {
    const a = fakeSocket();
    const b = fakeSocket();
    await send(a, 'sa', 'subscribe-worker-queue', { id: 'wq-a' });
    await send(b, 'sb', 'subscribe-worker-queue', { id: 'wq-b' });
    a.sent = [];
    b.sent = [];

    await send(a, 'm1', 'worker-queue-place', {
      bead_id: 'UI-9',
      expected_revision: 0
    });

    const snapA = queueSnapshots(a);
    const snapB = queueSnapshots(b);
    expect(snapA.length).toBe(1);
    expect(snapB.length).toBe(1);
    expect(snapA[0].queue.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-9'
    ]);
    expect(snapB[0].queue.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-9'
    ]);
  });

  test('toggle persists auto_advance and pushes', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-queue-toggle', {
      on: true,
      expected_revision: 0
    });
    const snaps = queueSnapshots(sock);
    expect(snaps.at(-1).auto_advance).toBe(true);
  });

  test('automation toggle turns only auto advance on in one queue revision', async () => {
    const store = getWorkerRuntime().queueStore;
    const merge_queue_before = store.snapshot('').merge_queue;
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-automation-toggle', {
      on: true,
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: true,
      conflict: false,
      queue: {
        revision: 1,
        auto_advance: true,
        auto_merge: false
      }
    });
    expect(queueSnapshots(sock).at(-1)).toMatchObject({
      revision: 1,
      auto_advance: true,
      auto_merge: false
    });
    expect(store.snapshot('').merge_queue).toEqual(merge_queue_before);
  });

  test('toggle ON kicks the live tick; retired stop never mutates', async () => {
    const tick = vi.fn(async () => {});
    const discard = vi.fn(async () => ({
      ok: true,
      operation_id: 'discard-1',
      phase: 'done'
    }));
    // A registered (fake) attachment for the connection workspace (process.cwd()).
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick },
      discardCoordinator: { discard }
    });

    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-toggle', {
      on: true,
      expected_revision: 0
    });
    // The toggle handler kicked the dispatch loop for this workspace.
    expect(tick).toHaveBeenCalledWith(process.cwd());

    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(process.cwd(), {
      expected_revision: store.snapshot(process.cwd()).revision,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1' }
    });
    await send(sock, 'm2', 'worker-attempt-stop', { attempt_id: 'att-1' });
    expect(discard).not.toHaveBeenCalled();
    const reply = replyFor(sock, 'm2');
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe('action_retired');
  });

  test('worker-attempt-pause reaches the scheduler and its refusal carries a reason (worker-phase1 §5)', async () => {
    const pause = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'no_session_id' });
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop: vi.fn(), pause }
    });

    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'p1', 'worker-attempt-pause', { attempt_id: 'att-1' });
    expect(pause).toHaveBeenCalledWith(process.cwd(), 'att-1', {
      require_durable: false
    });
    const ok_reply = replyFor(sock, 'p1');
    expect(ok_reply.ok).toBe(true);
    expect(ok_reply.payload.paused).toBe(true);
    expect(ok_reply.payload.phase).toBe('done');
    expect(ok_reply.payload.reason).toBe(null);

    await send(sock, 'p2', 'worker-attempt-pause', { attempt_id: 'att-2' });
    const refused = replyFor(sock, 'p2');
    expect(refused.payload.paused).toBe(false);
    expect(refused.payload.phase).toBe(null);
    expect(refused.payload.reason).toBe('no_session_id');
  });

  test('decorateQueue leaves no instructions_restart on any attempt', () => {
    const exec_values = Object.fromEntries(
      EXEC_SETTING_KEYS.map((key) => [key, null])
    );
    /** @param {Record<string, unknown>} over */
    const attempt = (over) => ({
      bead_id: 'UI-1',
      kind: 'implementation',
      session_id: 'sid-1',
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      runner: 'claude',
      model: 'opus',
      effort: 'high',
      speed: 'default',
      claude_account: 'a@example.com',
      exec_values,
      ...over
    });

    const snapshot = /** @type {any} */ (
      decorateQueue('', {
        revision: 1,
        slots: 2,
        queue: [],
        pr_wait: [],
        done: [],
        cleanup_failed: {},
        attempts: {
          live: attempt({ attempt_id: 'live', status: 'running' }),
          settled: attempt({
            attempt_id: 'settled',
            status: 'paused',
            control: { kind: 'pause', phase: 'done', requested_at: 1 }
          }),
          gone: attempt({ attempt_id: 'gone', status: 'failed' })
        }
      })
    );

    expect(
      Object.values(snapshot.attempts).every(
        (/** @type {any} */ row) =>
          !Object.prototype.hasOwnProperty.call(row, 'instructions_restart')
      )
    ).toBe(true);
  });

  test('worker-attempt-pause forwards require_durable and rejects a non-boolean', async () => {
    const pause = vi.fn(async () => ({ ok: true }));
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop: vi.fn(), pause }
    });
    const sock = fakeSocket();

    await send(sock, 'p1', 'worker-attempt-pause', {
      attempt_id: 'att-1',
      require_durable: true
    });
    await send(sock, 'p2', 'worker-attempt-pause', {
      attempt_id: 'att-1',
      require_durable: 'yes'
    });

    expect(pause).toHaveBeenCalledTimes(1);
    expect(pause).toHaveBeenCalledWith(process.cwd(), 'att-1', {
      require_durable: true
    });
    expect(replyFor(sock, 'p2').error.code).toBe('bad_request');
  });

  test('worker-attempt-resume accepts prior_attempt without a decision token', async () => {
    const resume = vi.fn(async () => ({ ok: true, attempt_id: 'att-2' }));
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop: vi.fn(), resume }
    });
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: 0,
      continuation: 'prior_attempt',
      instructions: '이어서 고쳐라'
    });

    expect(replyFor(sock, 'r1').payload).toMatchObject({ resumed: true });
    expect(resume).toHaveBeenCalledWith(
      process.cwd(),
      'att-1',
      expect.objectContaining({
        continuation: 'prior_attempt',
        instructions: '이어서 고쳐라'
      })
    );
  });

  test('worker-attempt-resume refuses prior_attempt carrying an exec_override', async () => {
    const resume = vi.fn(async () => ({ ok: true }));
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop: vi.fn(), resume }
    });
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: 0,
      continuation: 'prior_attempt',
      exec_override: { model: 'opus' }
    });

    expect(replyFor(sock, 'r1').error.code).toBe('bad_request');
    expect(resume).not.toHaveBeenCalled();
  });

  test('rejects a restart click when the sessionless failure no longer reports runner mismatch', async () => {
    const resume = vi.fn(async () => ({ ok: true }));
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop: vi.fn(), resume }
    });
    const sock = fakeSocket();
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(process.cwd(), {
      expected_revision: store.snapshot(process.cwd()).revision,
      attempt: {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        status: 'failed',
        cause: 'stale_work_unresolved',
        cause_detail: { summary: 'remote_branch_owner' }
      }
    });

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: store.snapshot(process.cwd()).revision,
      restart: true
    });

    expect(replyFor(sock, 'r1').payload).toMatchObject({
      resumed: false,
      reason: 'continuation_source_stale'
    });
    expect(resume).not.toHaveBeenCalled();
  });

  test('worker-attempt-resume preserves a structured runner mismatch', async () => {
    const continuation_mismatch = {
      prior_available: true,
      prior: { runner: 'codex' },
      current: { runner: 'claude' },
      decision_token: { source_attempt_id: 'att-1' }
    };
    const resume = vi.fn(async () => ({
      ok: false,
      reason: 'runner_mismatch',
      continuation_mismatch
    }));
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop: vi.fn(), resume }
    });
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'r1').payload).toMatchObject({
      resumed: false,
      reason: 'runner_mismatch',
      continuation_mismatch
    });
  });

  test('worker-attempt-resume forwards a token-bound continuation decision', async () => {
    const decision_token = { source_attempt_id: 'att-1' };
    const resume = vi.fn(async () => ({ ok: true, attempt_id: 'att-2' }));
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick: vi.fn(), stop: vi.fn(), resume }
    });
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: 0,
      continuation: 'fresh_current',
      decision_token,
      instructions: '  실패 로그부터 확인  '
    });

    expect(resume).toHaveBeenCalledWith(process.cwd(), 'att-1', {
      continuation: 'fresh_current',
      decision_token,
      instructions: '실패 로그부터 확인',
      // The click is the person's authority (UI-1eag §3.1).
      job_retry_authorized: true
    });
    expect(replyFor(sock, 'r1').payload.new_attempt_id).toBe('att-2');
  });

  test('worker-attempt-resume rejects non-string instructions', async () => {
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: 0,
      instructions: 42
    });

    expect(replyFor(sock, 'r1').error).toMatchObject({
      code: 'bad_request',
      message: 'invalid instructions'
    });
  });

  test('worker-attempt-resume rejects instructions over 4000 characters', async () => {
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: 0,
      instructions: 'x'.repeat(4001)
    });

    expect(replyFor(sock, 'r1').error).toMatchObject({
      code: 'bad_request',
      message: 'invalid instructions'
    });
  });

  test('worker-attempt-resume rejects a decision without its token', async () => {
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-attempt-resume', {
      attempt_id: 'att-1',
      expected_revision: 0,
      continuation: 'fresh_current'
    });

    expect(replyFor(sock, 'r1').error.code).toBe('bad_request');
  });

  test('every worker ws route the server switches on is a client-sendable MESSAGE_TYPE', () => {
    // The client transport drops any type missing from MESSAGE_TYPES before it
    // reaches the socket, so a server-only route is silently dead in the browser.
    for (const type of [
      'worker-attempt-pause',
      'worker-attempt-stop',
      'worker-attempt-resume',
      'worker-queue-toggle',
      'worker-automation-toggle',
      'worker-queue-place',
      'worker-queue-place-bundle',
      'worker-queue-reorder',
      'worker-queue-remove',
      'worker-queue-set-orchestration-defaults',
      'worker-queue-set-serial-lane-count',
      'worker-merge-queue-add',
      'worker-merge-queue-add-all',
      'worker-merge-queue-remove',
      'worker-discard',
      'worker-pr-discard'
    ]) {
      expect(MESSAGE_TYPES).toContain(type);
    }
  });

  test('an admission-refused place records the reason so every client sees the badge (review finding 4)', async () => {
    let refuse = true;
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        admission: {
          check: async () =>
            refuse ? { ok: false, reason: 'spec_missing' } : { ok: true }
        }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-7',
      expected_revision: 0
    });
    const refused = replyFor(sock, 'm1');
    expect(refused.payload.applied).toBe(false);
    expect(refused.payload.admission_reason).toBe('spec_missing');
    // The refusal is PERSISTED on the queue (badge source), not reply-only.
    expect(refused.payload.queue.admission['UI-7'].reason).toBe('spec_missing');
    expect(refused.payload.queue.queue).toEqual([]);

    // A later admission-passing place clears the stale record.
    refuse = false;
    await send(sock, 'm2', 'worker-queue-place', {
      bead_id: 'UI-7',
      expected_revision: refused.payload.queue.revision
    });
    const placed = replyFor(sock, 'm2');
    expect(placed.payload.applied).toBe(true);
    expect(placed.payload.queue.admission['UI-7']).toBeUndefined();
    expect(
      placed.payload.queue.queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-7']);
  });

  test('worker-ineligible placement preserves the queue and records the refusal', async () => {
    __setUnattachedAdmissionCheckForTest(async () => ({
      ok: false,
      reason: 'worker_ineligible'
    }));
    const sock = fakeSocket();

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-NO',
      expected_revision: 0
    });

    const refused = replyFor(sock, 'm1').payload;
    expect(refused).toMatchObject({
      applied: false,
      conflict: false,
      admission_reason: 'worker_ineligible'
    });
    expect(refused.queue.queue).toEqual([]);
    expect(refused.queue.admission['UI-NO'].reason).toBe('worker_ineligible');
  });

  test('a stale-but-admitted place enters the lane wearing a non-blocking mark (UI-dlim §3.2)', async () => {
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        admission: {
          check: async () => ({
            ok: true,
            stale: { receipt_sha: 'a'.repeat(40), delta_shas: ['b'.repeat(40)] }
          })
        }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-8',
      expected_revision: 0
    });

    const placed = replyFor(sock, 'm1');
    expect(placed.payload.applied).toBe(true);
    expect(
      placed.payload.queue.queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-8']);
    expect(placed.payload.queue.admission['UI-8']).toEqual({
      reason: 'spec_review_stale',
      at: expect.any(Number),
      stale: true
    });
  });

  test('a successful place kicks the live tick (discard spec §1)', async () => {
    // The drag into 대기 is the ONLY dispatch path a discarded bead has, so the
    // placement itself must ask for a dispatch.
    const tick = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick, stop: vi.fn() },
        admission: { check: async () => ({ ok: true }) }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-7',
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').payload.applied).toBe(true);
    expect(tick).toHaveBeenCalledWith(process.cwd());
  });

  test('a stale-revision place kicks no tick', async () => {
    const tick = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick, stop: vi.fn() },
        admission: { check: async () => ({ ok: true }) }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-7',
      expected_revision: 99
    });

    expect(replyFor(sock, 'm1').payload.conflict).toBe(true);
    expect(tick).not.toHaveBeenCalled();
  });

  test('toggle ON kicks a tick with no breaker reset in between', async () => {
    // The breaker-reset step is gone with the breaker (worker-phase2 §2): ▶ is
    // simply auto_advance ON + a tick.
    const tick = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick, stop: vi.fn() },
        repo: '/repo'
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-toggle', {
      on: true,
      expected_revision: 0
    });

    expect(tick).toHaveBeenCalledWith(process.cwd());
  });

  test('worker-queue-set-policy is no longer a routed message type', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', /** @type {any} */ ('worker-queue-set-policy'), {
      key: 'merge_policy',
      value: 'pr_stop',
      expected_revision: 0
    });

    expect(MESSAGE_TYPES).not.toContain('worker-queue-set-policy');
    expect(replyFor(sock, 'm1')?.payload?.applied).toBe(undefined);
  });

  test('toggle OFF does not kick a tick', async () => {
    const tick = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(process.cwd(), {
      // @ts-expect-error minimal fake attachment
      scheduler: { tick, stop: vi.fn() }
    });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm1', 'worker-queue-toggle', {
      on: false,
      expected_revision: 0
    });
    expect(tick).not.toHaveBeenCalled();
  });
});

describe('ws worker-queue-place-bundle (UI-blx2 §3.4)', () => {
  /**
   * A subscribed socket over a queue holding one parallel waiting bead `X`
   * at revision 1.
   */
  async function subscribedWithWaiting() {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm0', 'worker-queue-place', {
      bead_id: 'X',
      expected_revision: 0
    });
    sock.sent = [];
    return sock;
  }

  test('seats a move and an add in one revision and pushes one snapshot', async () => {
    const sock = await subscribedWithWaiting();

    await send(sock, 'm1', 'worker-queue-place-bundle', {
      lane: 's1',
      binds: [],
      steps: [
        { bead_id: 'X', index: 0 },
        { bead_id: 'C', index: 1 }
      ],
      expected_revision: 1
    });

    const reply = replyFor(sock, 'm1').payload;
    expect(reply).toMatchObject({ applied: true, conflict: false });
    expect(reply.queue.revision).toBe(2);
    expect(
      reply.queue.serial_lanes[0].entries.map(
        (/** @type {any} */ e) => e.bead_id
      )
    ).toEqual(['X', 'C']);
    expect(queueSnapshots(sock).map((q) => q.revision)).toEqual([2]);
  });

  test('writes nothing and names the bead when admission refuses an added step', async () => {
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        admission: {
          check: async (/** @type {string} */ bead_id) =>
            bead_id === 'C'
              ? { ok: false, reason: 'spec_missing' }
              : { ok: true }
        }
      })
    );
    const sock = await subscribedWithWaiting();

    await send(sock, 'm1', 'worker-queue-place-bundle', {
      lane: 's1',
      binds: [],
      steps: [
        { bead_id: 'X', index: 0 },
        { bead_id: 'C', index: 1 }
      ],
      expected_revision: 1
    });

    const reply = replyFor(sock, 'm1').payload;
    expect(reply).toMatchObject({
      applied: false,
      conflict: false,
      admission_reason: 'spec_missing',
      bead_id: 'C'
    });
    expect(reply.queue.revision).toBe(1);
    expect(reply.queue.admission.C).toBeUndefined();
    expect(queueSnapshots(sock)).toEqual([]);
  });

  test('replies the store reason when the lane is not configured', async () => {
    const sock = await subscribedWithWaiting();

    await send(sock, 'm1', 'worker-queue-place-bundle', {
      lane: 's3',
      binds: [],
      steps: [{ bead_id: 'X', index: 0 }],
      expected_revision: 1
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      conflict: false,
      reason: 'lane_invalid'
    });
    expect(queueSnapshots(sock)).toEqual([]);
  });

  test('rejects a payload without steps as a bad request', async () => {
    const sock = await subscribedWithWaiting();

    await send(sock, 'm1', 'worker-queue-place-bundle', {
      lane: 's1',
      binds: [],
      steps: [],
      expected_revision: 1
    });

    expect(replyFor(sock, 'm1')).toMatchObject({
      ok: false,
      error: { code: 'bad_request' }
    });
  });

  test('kicks the live tick once for the applied bundle', async () => {
    const tick = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick, stop: vi.fn() },
        admission: { check: async () => ({ ok: true }) }
      })
    );
    const sock = await subscribedWithWaiting();
    tick.mockClear();

    await send(sock, 'm1', 'worker-queue-place-bundle', {
      lane: 's1',
      binds: [],
      steps: [{ bead_id: 'C', index: 0 }],
      expected_revision: 1
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(replyFor(sock, 'm1').payload.applied).toBe(true);
    expect(tick).toHaveBeenCalledTimes(1);
  });
});

describe('ws worker-queue-set-slots (worker-phase2 §3)', () => {
  test('applies a guarded slot edit across another bead registration', async () => {
    const sock = fakeSocket();
    await send(sock, 'first', 'worker-queue-place', {
      bead_id: 'UI-before',
      expected_revision: 0
    });

    await send(sock, 'slots', 'worker-queue-set-slots', {
      queue_actions: 1,
      expected_revision: 0,
      slots: 4
    });

    expect(replyFor(sock, 'slots').payload).toMatchObject({
      applied: true,
      queue: { slots: 4, revision: 2 }
    });
  });

  test('rejects a guarded change to the same setting after a different click', async () => {
    const sock = fakeSocket();
    await send(sock, 'first', 'worker-queue-set-slots', {
      expected_revision: 0,
      slots: 3
    });

    await send(sock, 'late', 'worker-queue-set-slots', {
      queue_actions: 1,
      expected_revision: 0,
      slots: 4
    });

    expect(replyFor(sock, 'late').payload).toMatchObject({
      conflict: true,
      reason: 'selection_changed',
      queue: { slots: 3 }
    });
  });

  test('rejects a guarded removal after a new seat with the same identifier', async () => {
    const sock = fakeSocket();
    const bead_id = 'UI-1';
    await send(sock, 'first', 'worker-queue-place', {
      bead_id,
      expected_revision: 0
    });
    await send(sock, 'removed', 'worker-queue-remove', {
      bead_id,
      expected_revision: 1
    });
    await send(sock, 'again', 'worker-queue-place', {
      bead_id,
      expected_revision: 2
    });

    await send(sock, 'late', 'worker-queue-remove', {
      queue_actions: 1,
      expected_revision: 1,
      bead_id
    });

    expect(replyFor(sock, 'late').payload).toMatchObject({
      conflict: true,
      reason: 'selection_changed',
      queue: { queue: [{ bead_id }] }
    });
  });

  test('is a routed message type', () => {
    expect(MESSAGE_TYPES).toContain('worker-queue-set-slots');
  });

  test('set persists the cap, bumps revision, and pushes a fresh snapshot', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-queue-set-slots', {
      slots: 4,
      expected_revision: 0
    });

    const reply = replyFor(sock, 'm1');
    expect(reply.payload.applied).toBe(true);
    expect(reply.payload.queue.slots).toBe(4);
    expect(queueSnapshots(sock).at(-1).slots).toBe(4);
  });

  test('reports the cap in workspace_info so the editor renders it', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-set-slots', {
      slots: 3,
      expected_revision: 0
    });

    expect(queueSnapshots(sock).at(-1).workspace_info.slots).toBe(3);
  });

  test('a stale expected_revision conflicts without writing or fanning out', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm1', 'worker-queue-set-slots', {
      slots: 4,
      expected_revision: 0
    });
    sock.sent = [];

    await send(sock, 'm2', 'worker-queue-set-slots', {
      slots: 9,
      expected_revision: 0
    });

    const reply = replyFor(sock, 'm2');
    expect(reply.payload.applied).toBe(false);
    expect(reply.payload.conflict).toBe(true);
    expect(reply.payload.queue.slots).toBe(4);
    expect(queueSnapshots(sock).length).toBe(0);
  });

  test('a below-bound value is rejected without a write and without a fanout', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-queue-set-slots', {
      slots: 0,
      expected_revision: 0
    });

    const reply = replyFor(sock, 'm1');
    expect(reply.payload.applied).toBe(false);
    expect(reply.payload.conflict).toBe(false);
    expect(reply.payload.queue.slots).toBe(2);
    expect(queueSnapshots(sock).length).toBe(0);
  });

  test('a non-numeric payload is a bad_request', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-set-slots', {
      slots: '3',
      expected_revision: 0
    });

    const reply = replyFor(sock, 'm1');
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe('bad_request');
  });
});

describe('ws worker-queue pr_wait observations (worker-phase2 §4/§5)', () => {
  const SHA = 'a'.repeat(40);

  /**
   * The workspace key the ws layer files this connection under (the subscriber
   * registry keys on the raw root_dir, not a resolved path).
   *
   * @param {any} sock
   * @returns {string}
   */
  function keyOf(sock) {
    return getConnWorkspace(sock)?.root_dir || '';
  }

  /**
   * Park a bead in `pr_wait` the way the scheduler does (attempt + atomic lane
   * move), so the snapshot decoration has something to describe.
   *
   * @param {string} bead_id
   */
  function parkInPrWait(bead_id) {
    const store = getWorkerRuntime().queueStore;
    const rev = store.snapshot('').revision;
    store.appendAttempt('', {
      expected_revision: rev,
      attempt: { attempt_id: `att-${bead_id}`, bead_id }
    });
    store.moveToPrWait('', {
      bead_id,
      attempt_id: `att-${bead_id}`,
      patch: { status: 'done', finished_at: 1 }
    });
  }

  /**
   * @param {Partial<import('./worker/gh.js').PrDetail>} [pr]
   * @param {'current'|'missing'|'stale'|'invalid'} [review_state]
   */
  function observe(pr = {}, review_state = 'current') {
    getWorkerRuntime().prObservations.record('', 'UI-9', {
      error: null,
      pr: {
        number: 304,
        url: 'https://github.com/o/r/pull/304',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: 'UI-9',
        base_ref: 'main',
        head_sha: SHA,
        ...pr
      },
      review_receipt: { state: review_state, head_sha: SHA }
    });
  }

  test('counts the live subscribers the PR poller gates on', async () => {
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(workerQueueSubscriberCount(keyOf(sock))).toBe(1);
  });

  test('reports zero subscribers after an unsubscribe', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    expect(workerQueueSubscriberCount(keyOf(sock))).toBe(1);

    await send(sock, 's2', 'unsubscribe-worker-queue', { id: 'wq' });

    expect(workerQueueSubscriberCount(keyOf(sock))).toBe(0);
  });

  test('the snapshot carries the observed PR and its merge gate', async () => {
    parkInPrWait('UI-9');
    observe();
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    const obs = queueSnapshots(sock).at(-1).pr_observations['UI-9'];
    expect(obs.pr).toMatchObject({ number: 304, head_sha: SHA });
    expect(obs.gate).toMatchObject({ enabled: true, gate_badge: '머지 가능' });
  });

  test('the snapshot carries the recorded receipt warning', async () => {
    parkInPrWait('UI-9');
    getWorkerRuntime().queueStore.updateAttempt('', {
      attempt_id: 'att-UI-9',
      patch: {
        receipt_check: {
          ok: false,
          probe_error: false,
          checked_at: 5,
          violations: [{ code: 'main_receipt_unbacked', detail: 'main:bead' }],
          checks: {}
        }
      }
    });
    observe();
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(
      queueSnapshots(sock).at(-1).pr_observations['UI-9'].receipt_check
    ).toEqual({
      ok: false,
      probe_error: false,
      codes: ['main_receipt_unbacked'],
      blocking_codes: [],
      badge_codes: ['main_receipt_unbacked']
    });
  });

  test('omits the receipt warning when no attempt recorded one', async () => {
    parkInPrWait('UI-9');
    observe();
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(
      queueSnapshots(sock).at(-1).pr_observations['UI-9'].receipt_check
    ).toBe(null);
  });

  test('never lets the cached snapshot gate decide a receipt', async () => {
    parkInPrWait('UI-9');
    getWorkerRuntime().queueStore.updateAttempt('', {
      attempt_id: 'att-UI-9',
      patch: {
        receipt_check: {
          ok: false,
          probe_error: false,
          checked_at: 5,
          violations: [{ code: 'dispatch_forged', detail: 'x' }],
          checks: {}
        }
      }
    });
    observe();
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(
      queueSnapshots(sock).at(-1).pr_observations['UI-9'].gate
    ).toMatchObject({ enabled: true, tier: 'eligible' });
  });

  test('the snapshot rejects a verify receipt pinned to an older base', async () => {
    parkInPrWait('UI-9');
    observe();
    getWorkerRuntime().prObservations.recordVerify('', 'UI-9', {
      effective_base_sha: 'a'.repeat(40),
      head_sha: SHA,
      ok: true,
      reason: 'ok',
      at: 1
    });
    const repo_ops = {
      status: 'resolved',
      source_path: 'repo-ops/config.toml',
      base_ref: 'main',
      base_sha: 'b'.repeat(40),
      verify: { script: 'repo-ops/script/verify', timeout_ms: 1000 },
      deploy: null,
      error_code: null
    };
    recordRepoOpsDisplay('', /** @type {any} */ (repo_ops));
    recordRepoOpsDisplay(process.cwd(), /** @type {any} */ (repo_ops));
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(
      queueSnapshots(sock).at(-1).pr_observations['UI-9'].gate
    ).toMatchObject({
      enabled: false,
      tier: 'verify',
      reason: 'verify_missing'
    });
  });

  test('the snapshot refuses a stale implementation review', async () => {
    parkInPrWait('UI-9');
    observe({}, 'stale');
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(
      queueSnapshots(sock).at(-1).pr_observations['UI-9'].gate
    ).toMatchObject({
      enabled: false,
      tier: 'review',
      reason: 'review_receipt_stale'
    });
  });

  test('an unobserved pr_wait bead is gated shut, never enabled', async () => {
    parkInPrWait('UI-9');
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(
      queueSnapshots(sock).at(-1).pr_observations['UI-9'].gate
    ).toMatchObject({ enabled: false, tier: 'unobserved' });
  });

  test('a closed-unmerged PR keeps the bead in pr_wait with a visible state', async () => {
    parkInPrWait('UI-9');
    observe({ state: 'CLOSED' });
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    const snap = queueSnapshots(sock).at(-1);
    expect(snap.pr_wait.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-9'
    ]);
    expect(snap.pr_observations['UI-9'].gate).toMatchObject({
      tier: 'closed_unmerged',
      gate_badge: 'PR closed'
    });
  });

  test('carries no observations when pr_wait is empty', async () => {
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).pr_observations).toEqual({});
  });

  /**
   * Seed the external registry the way a bd scan would (UI-7agi §1).
   *
   * @param {string} bead_id
   */
  function registerExternal(bead_id) {
    getWorkerRuntime().externalPrs.replace('', [
      {
        bead_id,
        pr_url: 'https://github.com/o/r/pull/777',
        pr_number: 777
      }
    ]);
  }

  test('overlays an external PR row onto pr_wait without touching queue.json', () => {
    registerExternal('UI-ext');

    const persisted = getWorkerRuntime().queueStore.snapshot('');

    expect(persisted.pr_wait).toEqual([]);
  });

  /**
   * Register an attachment whose worktree manager answers a fixed verdict —
   * the only input `wt_present` has (UI-w0hi §3).
   *
   * @param {boolean} exists
   */
  function registerWorktree(exists) {
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        prActions: { merge: vi.fn(), discard: vi.fn() },
        repo: '/repo',
        worktree: { exists: () => exists }
      })
    );
  }

  test('the snapshot carries the external row flagged as external', async () => {
    registerExternal('UI-ext');
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).pr_wait).toEqual([
      {
        bead_id: 'UI-ext',
        added_at: expect.any(Number),
        external: true,
        wt_present: false,
        repo_slug: 'o/r',
        pr_url: 'https://github.com/o/r/pull/777',
        pr_number: 777
      }
    ]);
  });

  test('carries the foreign verdict of an external row onto the snapshot', async () => {
    getWorkerRuntime().externalPrs.replace(
      '',
      [
        {
          bead_id: 'UI-ext',
          pr_url: 'https://github.com/other/repo/pull/12',
          pr_number: 12
        }
      ],
      { origin_slug: 'o/r' }
    );
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).pr_wait[0]).toMatchObject({
      foreign: true,
      repo_slug: 'other/repo',
      pr_url: 'https://github.com/other/repo/pull/12',
      pr_number: 12
    });
  });

  test('leaves a same-repo external row without a foreign flag', async () => {
    getWorkerRuntime().externalPrs.replace(
      '',
      [
        {
          bead_id: 'UI-ext',
          pr_url: 'https://github.com/o/r/pull/777',
          pr_number: 777
        }
      ],
      { origin_slug: 'o/r' }
    );
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).pr_wait[0].foreign).toBeUndefined();
  });

  test('reports wt_present true when the delivering worktree is still there', async () => {
    registerExternal('UI-ext');
    registerWorktree(true);
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).pr_wait[0].wt_present).toBe(true);
  });

  test('reports wt_present false when the worktree is gone', async () => {
    registerExternal('UI-ext');
    registerWorktree(false);
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).pr_wait[0].wt_present).toBe(false);
  });

  test('reports wt_present false when no attachment is registered', async () => {
    registerExternal('UI-ext');
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).pr_wait[0].wt_present).toBe(false);
  });

  test('an external row gets the same observation/gate decoration as a worker row', async () => {
    registerExternal('UI-9');
    observe();
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(
      queueSnapshots(sock).at(-1).pr_observations['UI-9'].gate
    ).toMatchObject({ enabled: true, gate_badge: '머지 가능' });
  });

  test('a bead already in the durable lane is not duplicated by the overlay', async () => {
    parkInPrWait('UI-9');
    registerExternal('UI-9');
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    const lane = queueSnapshots(sock).at(-1).pr_wait;
    expect(lane.map((/** @type {any} */ e) => e.bead_id)).toEqual(['UI-9']);
    expect(lane[0].external).toBe(undefined);
  });
});

describe('ws worker REVISE disposition (UI-hs11 §3.2)', () => {
  /**
   * @param {{ fix?: any, approve?: any }} actions
   */
  function registerDisposition(actions) {
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        prActions: { merge: vi.fn(), discard: vi.fn() },
        reviseDisposition: {
          fix: actions.fix || vi.fn(),
          approve: actions.approve || vi.fn()
        }
      })
    );
  }

  test('worker-revise-fix reaches the action and reports the dispatched attempt', async () => {
    const fix = vi.fn(async () => ({ ok: true, attempt_id: 'a2' }));
    registerDisposition({ fix });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-revise-fix', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(fix).toHaveBeenCalledWith('UI-1');
    expect(replyFor(sock, 'm1').payload).toMatchObject({
      bead_id: 'UI-1',
      ok: true,
      conflict: false,
      attempt_id: 'a2'
    });
  });

  test('worker-revise-fix preserves and forwards a continuation decision', async () => {
    const decision_token = { source_attempt_id: 'a1' };
    const continuation_mismatch = {
      prior_available: true,
      prior: { runner: 'codex' },
      current: { runner: 'claude' },
      decision_token
    };
    const fix = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        reason: 'runner_mismatch',
        continuation_mismatch
      })
      .mockResolvedValueOnce({ ok: true, attempt_id: 'a2' });
    registerDisposition({ fix });
    const sock = fakeSocket();

    await send(sock, 'r1', 'worker-revise-fix', {
      bead_id: 'UI-1',
      expected_revision: 0
    });
    await send(sock, 'r2', 'worker-revise-fix', {
      bead_id: 'UI-1',
      expected_revision: 0,
      continuation: 'fresh_current',
      decision_token
    });

    expect(replyFor(sock, 'r1').payload.continuation_mismatch).toEqual(
      continuation_mismatch
    );
    expect(fix).toHaveBeenLastCalledWith('UI-1', {
      continuation: 'fresh_current',
      decision_token
    });
    expect(replyFor(sock, 'r2').payload.attempt_id).toBe('a2');
  });

  test('worker-revise-approve reaches the action and reports the new receipt sha', async () => {
    const approve = vi.fn(async () => ({ ok: true, sha: 'f'.repeat(40) }));
    registerDisposition({ approve });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-revise-approve', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(approve).toHaveBeenCalledWith('UI-1');
    expect(replyFor(sock, 'm1').payload).toMatchObject({
      ok: true,
      sha: 'f'.repeat(40)
    });
  });

  test('a stale revision refuses the disposition without acting', async () => {
    const fix = vi.fn();
    registerDisposition({ fix });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-revise-fix', {
      bead_id: 'UI-1',
      expected_revision: 99
    });

    expect(fix).not.toHaveBeenCalled();
    expect(replyFor(sock, 'm1').payload.conflict).toBe(true);
  });

  test('a bead the action does not find parked is refused with its reason', async () => {
    registerDisposition({
      approve: async () => ({ ok: false, reason: 'not_parked' })
    });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-revise-approve', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      ok: false,
      conflict: false,
      reason: 'not_parked'
    });
  });

  test('an action throw collapses to reason error, never an unhandled rejection', async () => {
    registerDisposition({
      fix: async () => {
        throw new Error('boom');
      }
    });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-revise-fix', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      ok: false,
      reason: 'error'
    });
  });

  test('is inert without a registered attachment', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-revise-fix', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      ok: false,
      reason: 'no_attachment'
    });
  });

  test('rejects a payload without a bead_id', async () => {
    const sock = fakeSocket();

    await send(sock, 'm1', 'worker-revise-approve', { expected_revision: 0 });

    expect(replyFor(sock, 'm1').ok).toBe(false);
  });

  // 거부된 처분도 fanout을 타지만, 구독자가 이미 같은 큐를 들고 있으면 프레임은
  // 나가지 않는다(UI-d509 dedup) — 회신의 `queue`가 현재 상태를 전달한다.
  test('does not re-send the unchanged queue when the disposition was refused', async () => {
    registerDisposition({
      fix: async () => ({ ok: false, reason: 'not_parked' })
    });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-revise-fix', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      ok: false,
      reason: 'not_parked'
    });
    expect(queueSnapshots(sock)).toHaveLength(0);
  });

  test('a queue with nothing parked carries an empty observation map', async () => {
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).revise_parked).toEqual({});
  });
});

describe('ws worker cleanup retry', () => {
  /**
   * @param {any} forceCleanup
   */
  function registerCleanupRetry(forceCleanup) {
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        repo: process.cwd(),
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        prActions: {
          confirmLanding: async () => ({
            ok: true,
            merge_sha: 'c'.repeat(40)
          }),
          forceCleanup
        }
      })
    );
  }

  /** Put UI-1 in the PR 대기 lane with a cleanup that stopped. */
  function seedStoppedRow() {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt('', {
      expected_revision: store.snapshot('').revision,
      attempt: { attempt_id: 'att-1', bead_id: 'UI-1', repo: process.cwd() }
    });
    store.moveToPrWait('', {
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      patch: { status: 'done' }
    });
    store.recordCleanupFailure('', {
      bead_id: 'UI-1',
      step: 'parent_close',
      reason: 'bd_close_failed'
    });
    return store;
  }

  test('rejects a stale revision with the current queue before acting', async () => {
    const forceCleanup = vi.fn();
    registerCleanupRetry(forceCleanup);
    const sock = fakeSocket();

    await send(sock, 'c1', 'worker-cleanup-retry', {
      bead_id: 'UI-1',
      expected_revision: 99
    });

    expect(forceCleanup).not.toHaveBeenCalled();
    expect(replyFor(sock, 'c1').payload).toMatchObject({
      bead_id: 'UI-1',
      retried: false,
      conflict: true,
      reason: 'selection_changed',
      queue: { revision: 0 }
    });
  });

  test('rejects a malformed failure skip without converting it into a cleanup retry', async () => {
    const forceCleanup = vi.fn();
    registerCleanupRetry(forceCleanup);
    const sock = fakeSocket();

    await send(sock, 'skip', 'worker-cleanup-retry', {
      bead_id: 'UI-1',
      expected_revision: 0,
      skip_failure: { stage: 'deploy' }
    });

    expect(forceCleanup).not.toHaveBeenCalled();
    expect(replyFor(sock, 'skip').payload).toMatchObject({
      retried: false,
      conflict: true
    });
  });

  test.each(['skip_failure', 'deploy_retry'])(
    'rejects a guarded cleanup after the operation pinned by %s advances',
    async (field) => {
      const store = getWorkerRuntime().queueStore;
      const sock = fakeSocket();
      const forceCleanup = vi.fn(async () => ({ ok: true }));
      registerCleanupRetry(forceCleanup);
      const bead_id = 'UI-1';
      const operation_id = 'deploy-pinned';
      const merge_sha = 'b'.repeat(40);
      const target_sha = 'a'.repeat(40);
      const target_base = 'main';
      const initial = store.ensureRepoOperation('', {
        operation_id,
        repo_id: process.cwd(),
        kind: 'deploy',
        subjects: [{ bead_id, merged_sha: merge_sha }],
        target_base,
        effective_base_sha: target_sha,
        script_mode: '100755',
        script_blob_sha: 'c'.repeat(40)
      }).queue;
      const pin = { operation_id, target_sha, target_base, merge_sha };
      const request = {
        bead_id,
        expected_revision: initial.revision,
        queue_actions: 1,
        [field]:
          field === 'deploy_retry'
            ? { ...pin, step: 'repo_operations' }
            : {
                ...pin,
                stage: 'deploy',
                bead_id,
                pr_url: 'https://github.com/o/r/pull/7',
                base_sha: target_sha,
                head_sha: 'd'.repeat(40)
              }
      };
      store.startRepoOperation('', {
        operation_id,
        attempt_id: initial.repo_operations[operation_id].attempt_id,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(tmp_state, 'deploy.log'),
        target_sha
      });

      await send(sock, 'late', 'worker-cleanup-retry', request);

      expect(replyFor(sock, 'late').payload).toMatchObject({
        conflict: true,
        reason: 'selection_changed'
      });
      expect(forceCleanup).not.toHaveBeenCalled();
    }
  );

  test('runs the cleanup once and replies and fans out the latest queue', async () => {
    const store = seedStoppedRow();
    const forceCleanup = vi.fn(async () => {
      store.setAutoAdvance('', true);
      return { ok: true, pending: false, step: null, reason: null };
    });
    registerCleanupRetry(forceCleanup);
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'c1', 'worker-cleanup-retry', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    const current_revision = store.snapshot('').revision;
    expect(forceCleanup).toHaveBeenCalledTimes(1);
    expect(replyFor(sock, 'c1').payload).toMatchObject({
      bead_id: 'UI-1',
      retried: true,
      conflict: false,
      reason: null,
      force: { outcome: 'applied', line: '정리를 마쳤습니다' },
      queue: { revision: current_revision }
    });
    expect(queueSnapshots(sock).at(-1).revision).toBe(current_revision);
  });

  test('says which part is missing when no attachment is registered', async () => {
    const store = seedStoppedRow();
    const sock = fakeSocket();

    await send(sock, 'c1', 'worker-cleanup-retry', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'c1').payload).toMatchObject({
      retried: false,
      conflict: false,
      reason: 'worker_not_attached'
    });
  });

  test('collapses a thrown action into the step it happened in', async () => {
    const store = seedStoppedRow();
    registerCleanupRetry(async () => {
      throw new Error('boom');
    });
    const sock = fakeSocket();

    await send(sock, 'c1', 'worker-cleanup-retry', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'c1').payload).toMatchObject({
      retried: false,
      conflict: false,
      force: {
        outcome: 'failed',
        failure: { step: 'run:cleanup UI-1' }
      }
    });
  });

  test('rejects an empty bead id', async () => {
    const sock = fakeSocket();

    await send(sock, 'c1', 'worker-cleanup-retry', {
      bead_id: '',
      expected_revision: 0
    });

    expect(replyFor(sock, 'c1').error.code).toBe('bad_request');
  });

  test('carries a stranded real attachment row through canonical cleanup to Done', async () => {
    const runtime = getWorkerRuntime();
    /** @type {Record<string, string>} */
    const statuses = { 'UI-root': 'resolved' };
    const attachment = createWorkerAttachment(process.cwd(), {
      runtime,
      bd: {
        snapshotBead: async () => ({
          ready: true,
          blocked: false,
          repo: process.cwd(),
          target_base: 'main',
          status: 'resolved',
          deps: []
        }),
        listChildren: async () => [],
        setStatus: async (
          /** @type {string} */ id,
          /** @type {string} */ status
        ) => {
          statuses[id] = status;
        },
        readStatus: async (/** @type {string} */ id) => statuses[id],
        readMetadata: async () => null
      },
      worktree: {
        removeByBranch: async () => ({
          ok: true,
          removed: false,
          reason: null
        }),
        withTopologyLock: async (
          /** @type {string} */ _repo,
          /** @type {any} */ run
        ) => run()
      },
      verify: {
        verifyPrSubmitted: async () => ({
          ok: true,
          reason: 'ok',
          pr_url: 'https://github.com/o/r/pull/1'
        })
      },
      gh: /** @type {any} */ ({
        repoSlug: async () => 'o/r',
        prDetail: async () => ({
          state: 'ok',
          data: {
            number: 1,
            url: 'https://github.com/o/r/pull/1',
            state: 'MERGED',
            head_ref: 'UI-root',
            head_sha: 'a'.repeat(40),
            base_ref: 'main',
            merge_sha: 'c'.repeat(40),
            merged_sha: 'c'.repeat(40)
          }
        })
      }),
      gitRun: async (/** @type {string[]} */ args) => ({
        code: 0,
        stdout: args[0] === 'rev-parse' ? `${'d'.repeat(40)}\n` : '',
        stderr: ''
      }),
      spawn_impl: vi.fn()
    });
    const store = runtime.queueStore;
    store.appendAttempt('', {
      expected_revision: store.snapshot('').revision,
      attempt: {
        attempt_id: 'att-root',
        bead_id: 'UI-root',
        repo: process.cwd(),
        target_base: 'main',
        base_oid: 'b'.repeat(40)
      }
    });
    store.moveToPrWait('', {
      bead_id: 'UI-root',
      attempt_id: 'att-root',
      patch: {
        status: 'done',
        verify_result: /** @type {any} */ ({
          pr_number: 1,
          pr_url: 'https://github.com/o/r/pull/1'
        })
      }
    });
    store.enqueueCompletionIntent('', {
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
    store.terminalizeCompletionIntent('', {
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
    store.recordCleanupFailure('', {
      bead_id: 'UI-root',
      step: 'parent_close',
      reason: 'bd_close_failed'
    });
    __registerWorkerAttachmentForTest(process.cwd(), attachment);
    const sock = fakeSocket();

    await send(sock, 'c1', 'worker-cleanup-retry', {
      bead_id: 'UI-root',
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'c1').payload).toMatchObject({
      retried: true,
      conflict: false,
      queue: {
        cleanup_failed: {},
        done: [{ bead_id: 'UI-root' }],
        completion_status: {
          'UI-root': { phase: 'completed', terminal_reason: null }
        }
      }
    });
    expect(store.snapshot('').pr_wait).toEqual([]);
  });
});

describe('ws worker merge queue (UI-5v7d §3)', () => {
  /**
   * Park a bead in the durable `pr_wait` lane, which is the membership
   * `worker-merge-queue-add` checks.
   *
   * @param {string} bead_id
   */
  function parkInPrWait(bead_id) {
    const store = getWorkerRuntime().queueStore;
    const rev = store.snapshot('').revision;
    store.appendAttempt('', {
      expected_revision: rev,
      attempt: { attempt_id: `att-${bead_id}`, bead_id }
    });
    store.moveToPrWait('', {
      bead_id,
      attempt_id: `att-${bead_id}`,
      patch: {
        status: 'done',
        finished_at: 1,
        target_base: 'main',
        base_oid: 'e'.repeat(40)
      }
    });
  }

  /**
   * @param {string} bead_id
   * @param {Partial<import('./worker/gh.js').PrDetail>} [pr]
   */
  function observeGreen(bead_id, pr = {}) {
    const sha = 'f'.repeat(40);
    getWorkerRuntime().prObservations.record('', bead_id, {
      error: null,
      pr: {
        number: 7,
        url: `https://github.com/o/r/pull/7`,
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        merge_state_status: 'CLEAN',
        head_ref: bead_id,
        base_ref: 'main',
        head_sha: sha,
        ...pr
      },
      review_receipt: { state: 'current', head_sha: sha },
      merge_decision: { pending: false, reason: null }
    });
  }

  /**
   * The two stop seams a cancel could reach (UI-d7fy §5.6): only the
   * review-session PROCESS stop may be used, never the generic attempt stop.
   *
   * @type {any}
   */
  let stop_review_session = null;
  /** @type {any} */
  let stop_attempt = null;

  /**
   * A driver stub whose `kick` never merges: these tests assert the QUEUE
   * contract, and letting the real loop run would reach `gh`.
   *
   * @param {{ active?: string|null, probe?: Record<string, unknown> }} [state]
   * `probe` replaces the click-time probe's answer.
   */
  function registerDriver(state = {}) {
    const kick = vi.fn(async () => {});
    stop_review_session = vi.fn(async () => true);
    stop_attempt = vi.fn(async () => true);
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: {
          tick: vi.fn(),
          stop: stop_attempt,
          stopReviewSessionProcess: stop_review_session
        },
        prActions: {
          merge: vi.fn(),
          discard: vi.fn(),
          // Whether an irreversible merge EFFECT is running — the only thing
          // that may refuse a [취소] (UI-58w8 §1).
          isInFlight: () => false,
          // The click-time authoritative identity read the manual authority
          // binds (UI-58w8 §1).
          probeMergeability: vi.fn(
            async () =>
              state.probe ?? {
                ok: true,
                kind: 'clean',
                reason: null,
                head_sha: 'f'.repeat(40),
                base_ref: 'main',
                external: false
              }
          )
        },
        mergeQueue: {
          kick,
          state: () => ({ active: state.active ?? null, failures: {} })
        }
      })
    );
    return kick;
  }

  test('queues a pr_wait bead and kicks the driver', async () => {
    parkInPrWait('UI-1');
    const kick = registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const rev = getWorkerRuntime().queueStore.snapshot('').revision;

    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: rev
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: true,
      conflict: false,
      queued: 1
    });
    expect(getWorkerRuntime().queueStore.snapshot('').merge_queue).toEqual([
      {
        bead_id: 'UI-1',
        resolution_rounds: 0,
        rebase_rounds: 0,
        resolution: null,
        authority: {
          id: expect.any(String),
          source: 'manual',
          granted_at: expect.any(Number),
          requested_head_sha: 'f'.repeat(40),
          target_base: 'main',
          clicked_at: expect.any(Number)
        }
      }
    ]);
    expect(kick).toHaveBeenCalled();
  });

  test('a stale revision refuses the queue placement without acting', async () => {
    parkInPrWait('UI-1');
    const kick = registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: 99
    });

    expect(replyFor(sock, 'm1').payload.conflict).toBe(true);
    expect(getWorkerRuntime().queueStore.snapshot('').merge_queue).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  test('persists a token-bound background continuation decision', async () => {
    parkInPrWait('UI-1');
    const kick = registerDriver();
    const store = getWorkerRuntime().queueStore;
    store.enqueueMerge('', {
      expected_revision: store.snapshot('').revision,
      entries: [{ bead_id: 'UI-1' }]
    });
    const token = {
      source_attempt_id: 'att-UI-1',
      source_attempt_digest: 'source',
      observed_queue_revision: store.snapshot('').revision,
      preset_id: 'p1',
      preset_revision: 1,
      effective_exec_digest: 'exec'
    };
    store.requireMergeContinuation('', {
      bead_id: 'UI-1',
      subject_bead_id: 'UI-1',
      mismatch: {
        continuation_required: true,
        prior_available: true,
        prior: { runner: 'codex' },
        current: { runner: 'claude' },
        decision_token: token
      }
    });
    const action = /** @type {any} */ (
      store.snapshot('').merge_queue[0].continuation_action
    );
    const sock = fakeSocket();

    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision,
      continuation: 'fresh_current',
      decision_token: action.mismatch.decision_token
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: true,
      conflict: false,
      continuation_decided: true
    });
    expect(store.snapshot('').merge_queue[0].continuation_action).toMatchObject(
      {
        continuation: 'fresh_current',
        decision_token: {
          observed_queue_revision: store.snapshot('').revision
        }
      }
    );
    expect(kick).toHaveBeenCalled();
  });

  test('queuing the same bead twice is a no-op, not a second place in line', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;

    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });
    await send(sock, 'm2', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload.applied).toBe(false);
    expect(store.snapshot('').merge_queue.length).toBe(1);
  });

  test('keeps a later PR outside a guarded bulk merge', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    registerDriver();
    const sock = fakeSocket();
    const store = getWorkerRuntime().queueStore;
    const expected_revision = store.snapshot('').revision;
    parkInPrWait('UI-2');
    observeGreen('UI-2');

    await send(sock, 'all', 'worker-merge-queue-add-all', {
      expected_revision,
      queue_actions: 1,
      targets: ['UI-1']
    });

    expect(replyFor(sock, 'all').payload).toMatchObject({
      applied: true,
      queued: 1
    });
    expect(store.snapshot('').merge_queue.map((row) => row.bead_id)).toEqual([
      'UI-1'
    ]);
    expect(store.snapshot('').merge_queue[0].authority?.direct).toBeUndefined();
  });

  test('keeps a later request outside a guarded bulk cancellation', async () => {
    parkInPrWait('UI-1');
    parkInPrWait('UI-2');
    registerDriver();
    const sock = fakeSocket();
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'first', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });
    const expected_revision = store.snapshot('').revision;
    await send(sock, 'second', 'worker-merge-queue-add', {
      bead_id: 'UI-2',
      expected_revision
    });

    await send(sock, 'stop', 'worker-merge-queue-remove', {
      all: true,
      expected_revision,
      queue_actions: 1,
      targets: ['UI-1']
    });

    expect(replyFor(sock, 'stop').payload.applied).toBe(true);
    expect(store.snapshot('').merge_queue.map((row) => row.bead_id)).toEqual([
      'UI-2'
    ]);
  });

  test('add-all queues every mergeable row in lane order', async () => {
    parkInPrWait('UI-1');
    parkInPrWait('UI-2');
    parkInPrWait('UI-3');
    observeGreen('UI-1');
    observeGreen('UI-2');
    // UI-3 is unobserved → the gate refuses → add-all leaves it out.
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: true,
      queued: 2
    });
    expect(
      getWorkerRuntime()
        .queueStore.snapshot('')
        .merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
  });

  test('add-all leaves a green row out when repo-ops policy is invalid', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    const invalid_repo_ops = {
      status: 'error',
      source_path: 'repo-ops/config.toml',
      base_ref: 'main',
      base_sha: 'b'.repeat(40),
      verify: null,
      deploy: null,
      error_code: 'repo_ops_config_invalid'
    };
    recordRepoOpsDisplay('', /** @type {any} */ (invalid_repo_ops));
    recordRepoOpsDisplay(process.cwd(), /** @type {any} */ (invalid_repo_ops));
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      queued: 0
    });
    expect(getWorkerRuntime().queueStore.snapshot('').merge_queue).toEqual([]);
  });

  test('the auto-merge toggle persists the flag and enrolls what is eligible', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    const kick = registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-auto-toggle', {
      on: true,
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: true,
      conflict: false
    });
    const q = getWorkerRuntime().queueStore.snapshot('');
    expect(q.auto_merge).toBe(true);
    expect(q.merge_queue.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-1'
    ]);
    expect(kick).toHaveBeenCalled();
  });

  /**
   * A resolved declaration with a `[verify]` lane at the same base the bead
   * observed — the shape that makes the gate demand a receipt.
   */
  function recordDeclaredVerify() {
    const repo_ops = {
      status: 'resolved',
      source_path: 'repo-ops/config.toml',
      base_ref: 'main',
      base_sha: 'e'.repeat(40),
      verify: { script: 'repo-ops/script/verify', timeout_ms: 1000 },
      deploy: null,
      error_code: null
    };
    recordRepoOpsDisplay('', /** @type {any} */ (repo_ops));
    recordRepoOpsDisplay(process.cwd(), /** @type {any} */ (repo_ops));
  }

  test('the auto-merge toggle holds a row whose declared verify has no receipt', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    recordDeclaredVerify();
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-auto-toggle', {
      on: true,
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(getWorkerRuntime().queueStore.snapshot('').merge_queue).toEqual([]);
  });

  test('the auto-merge toggle enrolls a row whose verify lane is opted out', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    recordDeclaredVerify();
    const store = getWorkerRuntime().queueStore;
    store.setRepoOpsOptOut('', {
      expected_revision: store.snapshot('').revision,
      kind: 'verify',
      opted_out: true
    });
    const kick = registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-auto-toggle', {
      on: true,
      expected_revision: store.snapshot('').revision
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(
      store
        .snapshot('')
        .merge_queue.map((/** @type {any} */ entry) => entry.bead_id)
    ).toEqual(['UI-1']);
    expect(kick).toHaveBeenCalled();
  });

  test('automation ON starts dispatch without observing PRs or enrolling merges', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    const tick = vi.fn(async () => {});
    const observe = vi.fn(async () => {});
    const kick = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick, stop: vi.fn() },
        prActions: { merge: vi.fn(), discard: vi.fn() },
        mergeQueue: {
          kick,
          state: () => ({ active: null, failures: {} })
        },
        prPoller: { tick: observe }
      })
    );
    const store = getWorkerRuntime().queueStore;
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-automation-toggle', {
      on: true,
      expected_revision: store.snapshot('').revision
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(tick).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledWith(process.cwd());
    expect(observe).not.toHaveBeenCalled();
    expect(store.snapshot('').merge_queue).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  test('automation OFF keeps auto merge and every merge entry without starting ON effects', async () => {
    parkInPrWait('UI-1');
    parkInPrWait('UI-2');
    const tick = vi.fn(async () => {});
    const observe = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick, stop: vi.fn() },
        prActions: { merge: vi.fn(), discard: vi.fn() },
        mergeQueue: {
          kick: vi.fn(async () => {}),
          state: () => ({ active: 'UI-1', failures: {} })
        },
        prPoller: { tick: observe }
      })
    );
    const store = getWorkerRuntime().queueStore;
    store.enqueueMerge('', {
      expected_revision: store.snapshot('').revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });
    store.toggleAutoMerge('', {
      expected_revision: store.snapshot('').revision,
      on: true
    });
    store.toggleAutoAdvance('', {
      expected_revision: store.snapshot('').revision,
      on: true
    });
    const merge_queue_before = store.snapshot('').merge_queue;
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-automation-toggle', {
      on: false,
      expected_revision: store.snapshot('').revision
    });
    await Promise.resolve();

    expect(replyFor(sock, 'm1').payload.queue).toMatchObject({
      auto_advance: false,
      auto_merge: true
    });
    expect(store.snapshot('').merge_queue).toEqual(merge_queue_before);
    expect(
      store
        .snapshot('')
        .merge_queue.map((/** @type {any} */ entry) => entry.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
    expect(tick).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
  });

  test('automation conflict returns the current queue without starting effects', async () => {
    const tick = vi.fn(async () => {});
    const observe = vi.fn(async () => {});
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick, stop: vi.fn() },
        prActions: { merge: vi.fn(), discard: vi.fn() },
        mergeQueue: {
          kick: vi.fn(async () => {}),
          state: () => ({ active: null, failures: {} })
        },
        prPoller: { tick: observe }
      })
    );
    const sock = fakeSocket();

    await send(sock, 'm1', 'worker-automation-toggle', {
      on: true,
      expected_revision: 99
    });
    await Promise.resolve();

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      conflict: true,
      queue: { revision: 0, auto_advance: false, auto_merge: false }
    });
    expect(tick).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
  });

  test('turning the toggle OFF also empties the waiting queue', async () => {
    parkInPrWait('UI-1');
    parkInPrWait('UI-2');
    observeGreen('UI-1');
    observeGreen('UI-2');
    registerDriver({ active: 'UI-1' });
    const store = getWorkerRuntime().queueStore;
    store.enqueueMerge('', {
      expected_revision: store.snapshot('').revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }]
    });
    store.toggleAutoMerge('', {
      expected_revision: store.snapshot('').revision,
      on: true
    });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-auto-toggle', {
      on: false,
      expected_revision: store.snapshot('').revision
    });

    // 켜진 채 큐만 비우면 다음 관측에서 다시 차므로 "중단"이 중단이 아니게 된다
    // (UI-yk55 §5.2). 진행 중인 항목은 이미 GitHub에 도달했으므로 남긴다.
    const q = store.snapshot('');
    expect(q.auto_merge).toBe(false);
    expect(q.merge_queue.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      'UI-1'
    ]);
  });

  test('an OFF click during the ON observation cancels the enrolment', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    /** @type {() => void} */
    let release = () => {};
    const observing = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        prActions: { merge: vi.fn(), discard: vi.fn() },
        mergeQueue: {
          kick: vi.fn(async () => {}),
          state: () => ({ active: null, failures: {} })
        },
        // The gh round-trip §5.3 runs before enrolling — held open here so the
        // OFF click lands inside it.
        prPoller: { tick: () => observing }
      })
    );
    const store = getWorkerRuntime().queueStore;
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-auto-toggle', {
      on: true,
      expected_revision: store.snapshot('').revision
    });
    await send(sock, 'm2', 'worker-merge-auto-toggle', {
      on: false,
      expected_revision: store.snapshot('').revision
    });
    release();
    await new Promise((r) => setTimeout(r, 0));

    // Enrolling on the flag the first request SAW would merge after a stop.
    expect(store.snapshot('').auto_merge).toBe(false);
    expect(store.snapshot('').merge_queue).toEqual([]);
  });

  test('a stale revision refuses the auto-merge toggle without acting', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-auto-toggle', {
      on: true,
      expected_revision: 99
    });

    expect(replyFor(sock, 'm1').payload.conflict).toBe(true);
    expect(getWorkerRuntime().queueStore.snapshot('').auto_merge).toBe(false);
  });

  test('the toggle refuses a payload without an on flag', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-auto-toggle', {
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').error?.code).toBe('bad_request');
  });

  test('add-all leaves out a row excluded at the same head', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    registerDriver();
    const store = getWorkerRuntime().queueStore;
    store.recordMergeSkip('', {
      bead_id: 'UI-1',
      head_sha: 'f'.repeat(40),
      reason: 'verify_cmd_failed'
    });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: store.snapshot('').revision
    });

    // 두 호출자가 같은 공용 함수를 쓰므로 제외 필터도 같이 걸린다 (§4.2).
    expect(replyFor(sock, 'm1').payload.applied).toBe(false);
    expect(store.snapshot('').merge_queue).toEqual([]);
  });

  test('add-all with nothing mergeable applies nothing', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      conflict: false,
      queued: 0
    });
  });

  test('a stale revision refuses add-all without acting', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: 99
    });

    expect(replyFor(sock, 'm1').payload.conflict).toBe(true);
    expect(getWorkerRuntime().queueStore.snapshot('').merge_queue).toEqual([]);
  });

  test('removes a waiting item', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    await send(sock, 'm2', 'worker-merge-queue-remove', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload.applied).toBe(true);
    expect(store.snapshot('').merge_queue).toEqual([]);
  });

  test('refuses to remove the item the driver is merging', async () => {
    parkInPrWait('UI-1');
    registerDriver({ active: 'UI-1' });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    await send(sock, 'm2', 'worker-merge-queue-remove', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload).toMatchObject({
      applied: false,
      reason: 'merge_active'
    });
    expect(store.snapshot('').merge_queue.length).toBe(1);
  });

  test('cancels an item held by a running review session (UI-d7fy §5.6)', async () => {
    parkInPrWait('UI-1');
    registerDriver({ active: 'UI-1' });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });
    const authority_id = store.snapshot('').merge_queue[0].authority?.id || '';
    store.upsertReviewSessionAttempt('', {
      attempt_id: 'review:x',
      patch: {
        bead_id: 'UI-1',
        kind: 'review_session',
        status: 'running',
        authority_id,
        head_sha: 'f'.repeat(40)
      }
    });

    await send(sock, 'm2', 'worker-merge-queue-remove', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    // The driver holds the item while the reviewer is out, but cancelling IS
    // how the authority is reclaimed — only the merge effect itself locks it.
    expect(replyFor(sock, 'm2').payload.applied).toBe(true);
    expect(store.snapshot('').merge_queue).toEqual([]);
    // …and the same write settled the session (§5.6), before any process stop.
    expect(store.snapshot('').attempts['review:x']).toMatchObject({
      status: 'failed',
      cause: 'cancelled'
    });
    // PROCESS-ONLY: the generic attempt stop would overwrite that cancellation
    // cause with `stopped`, revert the session's stamps, and reopen the bead's
    // claim while its PR is still open.
    expect(stop_review_session).toHaveBeenCalledWith(process.cwd(), 'review:x');
    expect(stop_attempt).not.toHaveBeenCalled();
  });

  test('the bulk cancel stops the review sessions it settled (UI-d7fy §5.6)', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });
    const authority_id = store.snapshot('').merge_queue[0].authority?.id || '';
    store.upsertReviewSessionAttempt('', {
      attempt_id: 'review:x',
      patch: {
        bead_id: 'UI-1',
        kind: 'review_session',
        status: 'running',
        authority_id,
        head_sha: 'f'.repeat(40)
      }
    });

    await send(sock, 'm2', 'worker-merge-queue-remove', {
      all: true,
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload.applied).toBe(true);
    expect(store.snapshot('').attempts['review:x']).toMatchObject({
      status: 'failed',
      cause: 'cancelled'
    });
    // [일괄 머지 중단] settled the same sessions the single cancel does, so it
    // owes them the same process stop.
    expect(stop_review_session).toHaveBeenCalledWith(process.cwd(), 'review:x');
  });

  test('add-all leaves out an EXTERNAL conflicting row even on a green gate', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1', {
      mergeable: 'CONFLICTING',
      merge_state_status: 'DIRTY'
    });
    getWorkerRuntime().externalPrs.replace('', [
      {
        bead_id: 'UI-EXT',
        pr_url: 'https://github.com/o/r/pull/9',
        pr_number: 9
      }
    ]);
    observeGreen('UI-EXT', {
      mergeable: 'CONFLICTING',
      merge_state_status: 'DIRTY'
    });
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    // The durable conflicting row IS queued (its click dispatches a resolution);
    // the external one cannot dispatch anything, so it is left out.
    expect(
      getWorkerRuntime()
        .queueStore.snapshot('')
        .merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1']);
  });

  test('add-all ignores a paused resolution attempt that was already resumed', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt('', {
      expected_revision: store.snapshot('').revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'paused',
        conflict_resolution: true
      }
    });
    store.appendAttempt('', {
      expected_revision: store.snapshot('').revision,
      attempt: {
        attempt_id: 'res-2',
        bead_id: 'UI-1',
        status: 'done',
        resumed_from: 'res-1'
      }
    });
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: store.snapshot('').revision
    });

    // The paused ancestor is spent history — its child ended, so the row is
    // mergeable exactly as the lane draws it.
    expect(store.snapshot('').merge_queue.length).toBe(1);
  });

  test('add-all leaves out a row whose LEAF resolution session is paused', async () => {
    parkInPrWait('UI-1');
    observeGreen('UI-1');
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt('', {
      expected_revision: store.snapshot('').revision,
      attempt: {
        attempt_id: 'res-1',
        bead_id: 'UI-1',
        status: 'paused',
        conflict_resolution: true
      }
    });
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add-all', {
      expected_revision: store.snapshot('').revision
    });

    expect(store.snapshot('').merge_queue).toEqual([]);
  });

  test('bulk remove drops every waiting item and keeps the active one', async () => {
    parkInPrWait('UI-1');
    parkInPrWait('UI-2');
    parkInPrWait('UI-3');
    registerDriver({ active: 'UI-1' });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    store.enqueueMerge('', {
      expected_revision: store.snapshot('').revision,
      entries: [{ bead_id: 'UI-1' }, { bead_id: 'UI-2' }, { bead_id: 'UI-3' }]
    });

    await send(sock, 'm1', 'worker-merge-queue-remove', {
      all: true,
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm1').payload.applied).toBe(true);
    expect(
      store.snapshot('').merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-1']);
  });

  test('rejects a queue-add payload without a bead_id', async () => {
    const sock = fakeSocket();

    await send(sock, 'm1', 'worker-merge-queue-add', { expected_revision: 0 });

    expect(replyFor(sock, 'm1').ok).toBe(false);
  });

  test('the snapshot carries the driver state for the lane badges', async () => {
    parkInPrWait('UI-1');
    registerDriver({ active: 'UI-1' });
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock).at(-1).merge_queue_state).toEqual({
      active: 'UI-1',
      failures: {}
    });
  });

  test('is inert without a registered attachment', async () => {
    parkInPrWait('UI-1');
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    // A manual click IS a continuation authority (UI-58w8 §1), and an
    // authority needs the head/base the click observed — without an
    // attachment there is nothing to observe through, so the click refuses
    // instead of queuing an identity-less entry.
    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      reason: 'no_attachment'
    });
    expect(getWorkerRuntime().queueStore.snapshot('').merge_queue).toEqual([]);
  });

  test('shelves a waiting row and drops its queue entry', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    await send(sock, 'm2', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: true,
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload).toMatchObject({
      bead_id: 'UI-1',
      applied: true,
      conflict: false
    });
    expect(replyFor(sock, 'm2').payload.queue.merge_shelved).toHaveProperty(
      'UI-1'
    );
    expect(store.snapshot('').merge_queue).toEqual([]);
  });

  test('refuses a stale shelve revision as a conflict', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: true,
      expected_revision: 99
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      conflict: true
    });
    expect(getWorkerRuntime().queueStore.snapshot('').merge_shelved).toEqual(
      {}
    );
  });

  test('refuses to shelve the item the driver is merging', async () => {
    parkInPrWait('UI-1');
    registerDriver({ active: 'UI-1' });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    await send(sock, 'm2', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: true,
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload).toMatchObject({
      applied: false,
      conflict: false,
      reason: 'merge_active'
    });
    expect(store.snapshot('').merge_queue.length).toBe(1);
    expect(store.snapshot('').merge_shelved).toEqual({});
  });

  test('shelves an active item that only waits on its review session', async () => {
    parkInPrWait('UI-1');
    registerDriver({ active: 'UI-1' });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });
    store.upsertReviewSessionAttempt('', {
      attempt_id: 'review:x',
      patch: {
        bead_id: 'UI-1',
        kind: 'review_session',
        status: 'running',
        authority_id: store.snapshot('').merge_queue[0].authority?.id || '',
        head_sha: 'f'.repeat(40)
      }
    });

    await send(sock, 'm2', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: true,
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload.applied).toBe(true);
    expect(store.snapshot('').attempts['review:x']).toMatchObject({
      status: 'failed',
      cause: 'cancelled'
    });
    expect(stop_review_session).toHaveBeenCalledWith(process.cwd(), 'review:x');
    expect(stop_attempt).not.toHaveBeenCalled();
  });

  test('refuses a bead without a PR 대기 row as not_pr_wait', async () => {
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-9',
      on: true,
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      conflict: false,
      reason: 'not_pr_wait'
    });
  });

  test('shelves a same-repo external row', async () => {
    getWorkerRuntime().externalPrs.replace('', [
      {
        bead_id: 'UI-EXT',
        pr_url: 'https://github.com/o/r/pull/9',
        pr_number: 9
      }
    ]);
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-EXT',
      on: true,
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      bead_id: 'UI-EXT',
      applied: true,
      conflict: false
    });
    expect(
      getWorkerRuntime().queueStore.snapshot('').merge_shelved
    ).toHaveProperty('UI-EXT');
  });

  test('refuses a foreign-repository row as foreign', async () => {
    getWorkerRuntime().externalPrs.replace(
      '',
      [
        {
          bead_id: 'UI-EXT',
          pr_url: 'https://github.com/other/repo/pull/9',
          pr_number: 9
        }
      ],
      { origin_slug: 'o/r' }
    );
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-EXT',
      on: true,
      expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: false,
      conflict: false,
      reason: 'foreign'
    });
    expect(getWorkerRuntime().queueStore.snapshot('').merge_shelved).toEqual(
      {}
    );
  });

  test('unshelves a row and keeps it out of the queue', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    bd_show_seam.statuses = { 'UI-1': 'resolved' };
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: true,
      expected_revision: store.snapshot('').revision
    });

    await send(sock, 'm2', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: false,
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload.applied).toBe(true);
    expect(store.snapshot('').merge_shelved).toEqual({});
    expect(store.snapshot('').merge_queue).toEqual([]);
  });

  test('refuses a [머지] on a shelved row with reason shelved', async () => {
    parkInPrWait('UI-1');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: true,
      expected_revision: store.snapshot('').revision
    });

    await send(sock, 'm2', 'worker-merge-queue-add', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot('').revision
    });

    expect(replyFor(sock, 'm2').payload).toMatchObject({
      applied: false,
      conflict: false,
      reason: 'shelved'
    });
    expect(store.snapshot('').merge_queue).toEqual([]);
  });

  test('add-all leaves out a shelved row', async () => {
    parkInPrWait('UI-1');
    parkInPrWait('UI-2');
    observeGreen('UI-1');
    observeGreen('UI-2');
    registerDriver();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const store = getWorkerRuntime().queueStore;
    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      on: true,
      expected_revision: store.snapshot('').revision
    });

    await send(sock, 'm2', 'worker-merge-queue-add-all', {
      expected_revision: store.snapshot('').revision
    });

    expect(
      store.snapshot('').merge_queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-2']);
  });

  test('rejects a shelve payload without a boolean on', async () => {
    const sock = fakeSocket();

    await send(sock, 'm1', 'worker-merge-shelve', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').ok).toBe(false);
  });

  describe('[머지] click while GitHub is unreachable (UI-aui8 §3.10)', () => {
    const UNREACHABLE_PROBE = {
      ok: false,
      kind: 'blocked',
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read',
      head_sha: null,
      base_ref: null,
      external: false
    };

    test('replies the connection wait without queuing or kicking', async () => {
      parkInPrWait('UI-1');
      const kick = registerDriver({ probe: UNREACHABLE_PROBE });
      const sock = fakeSocket();
      await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

      await send(sock, 'm1', 'worker-merge-queue-add', {
        bead_id: 'UI-1',
        expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
      });

      expect(replyFor(sock, 'm1').payload).toMatchObject({
        applied: false,
        conflict: false,
        queued: 0,
        reason: 'github_unreachable',
        failure_class: 'network',
        wait_point: 'gate_read'
      });
      expect(getWorkerRuntime().queueStore.snapshot('').merge_queue).toEqual(
        []
      );
      expect(kick).not.toHaveBeenCalled();
    });

    test('keeps the refused click in the history with its Korean reason', async () => {
      parkInPrWait('UI-1');
      registerDriver({ probe: UNREACHABLE_PROBE });
      const timeline = vi.spyOn(
        getWorkerRuntime().queueStore,
        'recordTimelineEvent'
      );
      const sock = fakeSocket();

      await send(sock, 'm1', 'worker-merge-queue-add', {
        bead_id: 'UI-1',
        expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
      });

      expect(timeline).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          bead_id: 'UI-1',
          kind: 'user_action',
          summary: '[머지] 클릭 — 거부: GitHub 연결 대기'
        })
      );
    });

    test('keeps a permanent GitHub refusal in the history with its class phrase', async () => {
      parkInPrWait('UI-1');
      registerDriver({
        probe: {
          ok: false,
          kind: 'blocked',
          reason: 'gh_failed:auth',
          failure_class: 'auth',
          head_unread: true,
          head_sha: null,
          base_ref: null,
          external: false
        }
      });
      const timeline = vi.spyOn(
        getWorkerRuntime().queueStore,
        'recordTimelineEvent'
      );
      const sock = fakeSocket();

      await send(sock, 'm1', 'worker-merge-queue-add', {
        bead_id: 'UI-1',
        expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
      });

      expect(timeline).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          kind: 'user_action',
          summary: '[머지] 클릭 — 거부: GitHub 인증 실패'
        })
      );
    });

    test('keeps a queued click in the history as queued', async () => {
      parkInPrWait('UI-1');
      registerDriver();
      const timeline = vi.spyOn(
        getWorkerRuntime().queueStore,
        'recordTimelineEvent'
      );
      const sock = fakeSocket();

      await send(sock, 'm1', 'worker-merge-queue-add', {
        bead_id: 'UI-1',
        expected_revision: getWorkerRuntime().queueStore.snapshot('').revision
      });

      expect(timeline).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          kind: 'user_action',
          summary: '[머지] 클릭 — 큐 등록'
        })
      );
    });
  });
});

describe('ws worker PR actions (worker-phase2 §6)', () => {
  test('worker-discard forwards a row without an attempt to the durable coordinator', async () => {
    const discard = vi.fn(async () => ({
      ok: true,
      operation_id: 'discard-1',
      pending: 'merged_revert'
    }));
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        discardCoordinator: { discard }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'd1', 'worker-discard', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(discard).toHaveBeenCalledWith({
      bead_id: 'UI-1',
      expected_revision: 0
    });
    expect(replyFor(sock, 'd1').payload).toMatchObject({
      bead_id: 'UI-1',
      operation_id: 'discard-1',
      accepted: true,
      pending: 'merged_revert'
    });
  });

  test('worker-discard asks for a new choice with a fresh queue on a stale revision', async () => {
    const discard = vi.fn();
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        discardCoordinator: { discard }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'd1', 'worker-discard', {
      bead_id: 'UI-1',
      expected_revision: 99
    });

    expect(discard).not.toHaveBeenCalled();
    expect(replyFor(sock, 'd1').payload).toMatchObject({
      accepted: false,
      conflict: true,
      reason: 'selection_changed',
      queue: { revision: 0 }
    });
  });

  test('worker-discard does not report a reused active operation as completed', async () => {
    const discard = vi.fn(async () => ({
      ok: true,
      reused: true,
      operation_id: 'discard-1',
      phase: 'runner_terminated'
    }));
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        discardCoordinator: { discard }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'd1', 'worker-discard', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'd1').payload).toMatchObject({
      accepted: true,
      discarded: false,
      reused: true,
      phase: 'runner_terminated'
    });
  });

  test('worker-discard retries the exact failed operation id', async () => {
    const store = getWorkerRuntime().queueStore;
    const created = store.createDiscardOperation(process.cwd(), {
      expected_revision: 0,
      operation: {
        operation_id: 'discard-retry',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: {}
      }
    });
    store.failDiscardOperation(process.cwd(), {
      operation_id: 'discard-retry',
      expected_phase: 'requested',
      reason: 'archive_failed'
    });
    const discard = vi.fn();
    const forceFinish = vi.fn(async () => ({
      ok: true,
      operation_id: 'discard-retry',
      phase: 'requested'
    }));
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        discardCoordinator: { discard, forceFinish, forceAbandon: vi.fn() }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'd1', 'worker-discard', {
      bead_id: 'UI-1',
      attempt_id: 'att-1',
      operation_id: 'discard-retry',
      expected_revision: created.queue.revision + 1
    });

    expect(forceFinish).toHaveBeenCalledWith('discard-retry');
    expect(discard).not.toHaveBeenCalled();
    expect(replyFor(sock, 'd1').payload).toMatchObject({
      operation_id: 'discard-retry',
      accepted: true,
      discarded: false,
      phase: 'requested'
    });
  });

  test('worker-discard returns the terminal recovery receipt after lane removal', async () => {
    const store = getWorkerRuntime().queueStore;
    const created = store.createDiscardOperation(process.cwd(), {
      expected_revision: 0,
      operation: {
        operation_id: 'discard-complete',
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        source_snapshot: {}
      }
    });
    store.advanceDiscardOperation(process.cwd(), {
      operation_id: 'discard-complete',
      expected_phase: 'requested',
      next_phase: 'bead_pr_url_cleared',
      patch: {
        backup: {
          path: '/state/discard-complete',
          manifest_sha256: 'a'.repeat(64),
          verified_at: 10
        },
        original_pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'CLOSED'
        }
      }
    });
    store.completeDiscardOperation(process.cwd(), {
      operation_id: 'discard-complete',
      expected_phase: 'bead_pr_url_cleared'
    });
    const discard = vi.fn(async () => ({
      ok: true,
      operation_id: 'discard-complete'
    }));
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        discardCoordinator: { discard }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'd1', 'worker-discard', {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(process.cwd()).revision
    });

    expect(created.ok).toBe(true);
    expect(replyFor(sock, 'd1').payload).toMatchObject({
      operation_id: 'discard-complete',
      accepted: true,
      discarded: true,
      phase: 'done',
      receipt: {
        archive_path: '/state/discard-complete',
        original_pr: {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
          state: 'CLOSED'
        },
        revert_pr: null
      }
    });
  });

  test('retired PR discard never acts even with a stale revision', async () => {
    const discard = vi.fn();
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        discardCoordinator: { discard }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'r1', 'worker-pr-discard', {
      bead_id: 'UI-1',
      expected_revision: 99
    });

    expect(discard).not.toHaveBeenCalled();
    expect(replyFor(sock, 'r1').error.code).toBe('action_retired');
  });

  test('retired PR discard returns action_retired without coordinator work', async () => {
    const discard = vi.fn(async () => ({
      ok: false,
      reason: 'pr_already_merged'
    }));
    __registerWorkerAttachmentForTest(
      process.cwd(),
      /** @type {any} */ ({
        scheduler: { tick: vi.fn(), stop: vi.fn() },
        discardCoordinator: { discard }
      })
    );
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'r1', 'worker-pr-discard', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(discard).not.toHaveBeenCalled();
    expect(replyFor(sock, 'r1').error.code).toBe('action_retired');
  });

  test('retired PR discard returns action_retired without an attachment', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'r1', 'worker-pr-discard', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(sock, 'r1').error.code).toBe('action_retired');
  });
});

describe('ws retired worker-attempt-dismiss (UI-rj02)', () => {
  test('rejects the retired message as unknown', async () => {
    const sock = fakeSocket();

    await send(sock, 'd1', 'worker-attempt-dismiss', {
      attempt_id: 'att-1',
      expected_revision: 1
    });

    expect(replyFor(sock, 'd1').error.code).toBe('unknown_type');
    expect(MESSAGE_TYPES).not.toContain('worker-attempt-dismiss');
  });
});

describe('ws worker-queue snapshot decoration', () => {
  const WS_DEPLOY = {
    root_dir: '/tmp/wq-deployment',
    db_path: '/tmp/wq-deployment/.beads/db'
  };

  test('keeps retired deployment state off the public snapshot', () => {
    const snapshot = decorateQueue(WS_DEPLOY.root_dir, {
      revision: 1,
      queue: [],
      pr_wait: [],
      done: [],
      attempts: {},
      last_deploy: { outcome: 'launched' },
      reconcile: { 'UI-old': { stage: 'complete' } }
    });

    expect(snapshot).not.toHaveProperty('last_deploy');
    expect(snapshot).not.toHaveProperty('reconcile');
  });

  test('keeps legacy admission unchanged without stale-work payload', () => {
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_DEPLOY.root_dir, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {},
        admission: { 'UI-1': { reason: 'worktree_stale_work', at: 1 } }
      })
    );

    expect(snapshot.admission['UI-1']).toEqual({
      reason: 'worktree_stale_work',
      at: 1
    });
  });
});

describe('ws worker-queue snapshot retention (UI-qbbg §4)', () => {
  const DAY_MS = 86_400_000;
  const WS_RETENTION = '/tmp/wq-retention';

  test('drops an aged-out done bead and its attempts from the snapshot', () => {
    const now = Date.now();
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [
          { bead_id: 'UI-old', added_at: now - 8 * DAY_MS },
          { bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }
        ],
        attempts: {
          'att-old': {
            attempt_id: 'att-old',
            bead_id: 'UI-old',
            status: 'done',
            finished_at: now - 9 * DAY_MS
          },
          'att-fresh': {
            attempt_id: 'att-fresh',
            bead_id: 'UI-fresh',
            status: 'done',
            finished_at: now - 1 * DAY_MS
          }
        }
      })
    );

    expect(
      snapshot.done.map((/** @type {any} */ entry) => entry.bead_id)
    ).toEqual(['UI-fresh']);
    expect(Object.keys(snapshot.attempts)).toEqual(['att-fresh']);
  });

  test('strips the internal-only fields from a retained terminal attempt', () => {
    const now = Date.now();
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
        attempts: {
          'att-fresh': {
            attempt_id: 'att-fresh',
            bead_id: 'UI-fresh',
            status: 'done',
            finished_at: now - 1 * DAY_MS,
            base_drift: { pinned: 'a'.repeat(40) },
            verify_result: { ok: true },
            usage_legs: [{ receipt_id: 'r1' }]
          }
        }
      })
    );

    expect(snapshot.attempts['att-fresh']).not.toHaveProperty('base_drift');
    expect(snapshot.attempts['att-fresh']).not.toHaveProperty('verify_result');
    expect(snapshot.attempts['att-fresh'].usage_legs).toEqual([
      { receipt_id: 'r1' }
    ]);
  });

  test('decorates a queue-resident terminal attempt with its impl_actor', () => {
    const now = Date.now();
    const raw = {
      revision: 1,
      queue: [],
      pr_wait: [],
      done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
      attempts: {
        'att-fresh': {
          attempt_id: 'att-fresh',
          bead_id: 'UI-fresh',
          status: 'done',
          finished_at: now - 1 * DAY_MS,
          receipt_check: {
            checks: {
              exec_receipt: {
                kind: 'delegated',
                actor: 'gpt-5-codex',
                effort: 'high',
                sha: 'a'.repeat(40)
              }
            }
          }
        }
      }
    };

    const snapshot = /** @type {any} */ (decorateQueue(WS_RETENTION, raw));

    expect(snapshot.attempts['att-fresh'].impl_actor).toEqual({
      kind: 'delegated',
      model: 'gpt-5-codex',
      effort: 'high',
      label: 'gpt-5-codex/high'
    });
    expect(snapshot.attempts['att-fresh']).not.toHaveProperty('receipt_check');
    expect(raw.attempts['att-fresh']).not.toHaveProperty('impl_actor');
  });

  test('reads a legacy raw receipt string the same way', () => {
    const now = Date.now();
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
        attempts: {
          'att-fresh': {
            attempt_id: 'att-fresh',
            bead_id: 'UI-fresh',
            status: 'done',
            finished_at: now - 1 * DAY_MS,
            receipt_check: {
              checks: {
                exec_receipt: `delegated:gpt-5-codex:high@${'b'.repeat(40)}`
              }
            }
          }
        }
      })
    );

    expect(snapshot.attempts['att-fresh'].impl_actor.label).toBe(
      'gpt-5-codex/high'
    );
  });

  test('marks a directly implemented attempt as main', () => {
    const now = Date.now();
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
        attempts: {
          'att-fresh': {
            attempt_id: 'att-fresh',
            bead_id: 'UI-fresh',
            status: 'done',
            finished_at: now - 1 * DAY_MS,
            receipt_check: {
              checks: {
                exec_receipt: `main:bead@${'c'.repeat(40)}`
              }
            }
          }
        }
      })
    );

    expect(snapshot.attempts['att-fresh'].impl_actor.kind).toBe('main');
  });

  test('marks impl_actor mixed when the units disagree about the implementer', () => {
    const now = Date.now();
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
        attempts: {
          'att-fresh': {
            attempt_id: 'att-fresh',
            bead_id: 'UI-fresh',
            status: 'done',
            finished_at: now - 1 * DAY_MS,
            receipt_check: {
              checks: {
                units: [
                  `delegated:gpt-5-codex:high@${'d'.repeat(40)}`,
                  `main:bead@${'e'.repeat(40)}`
                ]
              }
            }
          }
        }
      })
    );

    expect(snapshot.attempts['att-fresh'].impl_actor).toMatchObject({
      kind: 'mixed',
      label: '혼합 2종'
    });
  });

  test('collapses agreeing units into one impl_actor', () => {
    const now = Date.now();
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
        attempts: {
          'att-fresh': {
            attempt_id: 'att-fresh',
            bead_id: 'UI-fresh',
            status: 'done',
            finished_at: now - 1 * DAY_MS,
            receipt_check: {
              checks: {
                units: [
                  `delegated:gpt-5-codex:high@${'d'.repeat(40)}`,
                  `delegated:gpt-5-codex:high@${'e'.repeat(40)}`
                ]
              }
            }
          }
        }
      })
    );

    expect(snapshot.attempts['att-fresh'].impl_actor.label).toBe(
      'gpt-5-codex/high'
    );
  });

  test('omits impl_actor when no receipt was preserved', () => {
    const now = Date.now();
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
        attempts: {
          'att-fresh': {
            attempt_id: 'att-fresh',
            bead_id: 'UI-fresh',
            status: 'done',
            finished_at: now - 1 * DAY_MS
          }
        }
      })
    );

    expect(snapshot.attempts['att-fresh']).not.toHaveProperty('impl_actor');
  });

  test('decorates a transferred attempt the retention callback tops up', () => {
    const now = Date.now();
    const record = {
      attempt_id: 'att-transferred',
      bead_id: 'UI-fresh',
      status: 'done',
      finished_at: now - 2 * DAY_MS,
      receipt_check: {
        checks: {
          exec_receipt: `delegated:gpt-5-codex:high@${'f'.repeat(40)}`
        }
      }
    };
    const store = getWorkerRuntime().queueStore;
    const spy = vi
      .spyOn(store, 'readAttemptsForBead')
      .mockImplementation(
        (/** @type {string} */ _ws, /** @type {string} */ bead_id) =>
          /** @type {any} */ (bead_id === 'UI-fresh' ? [record] : [])
      );

    const snapshot = /** @type {any} */ (
      decorateQueue(WS_RETENTION, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-fresh', added_at: now - 1 * DAY_MS }],
        attempts: {}
      })
    );

    spy.mockRestore();
    expect(snapshot.attempts['att-transferred'].impl_actor.label).toBe(
      'gpt-5-codex/high'
    );
    expect(snapshot.attempts['att-transferred']).not.toHaveProperty(
      'receipt_check'
    );
    expect(record).toHaveProperty('receipt_check');
    expect(record).not.toHaveProperty('impl_actor');
  });

  test('keeps an aged-out attempt out of the mutation reply queue', async () => {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt('', {
      expected_revision: store.snapshot('').revision,
      attempt: {
        attempt_id: 'att-old',
        bead_id: 'UI-old',
        status: 'done',
        finished_at: Date.now()
      }
    });
    store.moveToDone('', { bead_id: 'UI-old' });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const future = Date.now() + 8 * DAY_MS;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(future);

    await send(sock, 'm1', 'worker-queue-set-slots', {
      slots: 4,
      expected_revision: store.snapshot('').revision
    });

    const reply = replyFor(sock, 'm1');
    clock.mockRestore();
    expect(reply.payload.applied).toBe(true);
    expect(reply.payload.queue.attempts).toEqual({});
    expect(reply.payload.queue.done).toEqual([]);
  });
});

describe('ws worker-queue subscription addressing', () => {
  const WS_A = { root_dir: '/tmp/wq-ws-A', db_path: '/tmp/wq-ws-A/.beads/db' };
  const WS_B = { root_dir: '/tmp/wq-ws-B', db_path: '/tmp/wq-ws-B/.beads/db' };

  test('unsubscribe after a workspace switch removes the old-workspace subscription', async () => {
    const a = fakeSocket();
    const b = fakeSocket();
    setConnWorkspace(/** @type {any} */ (a), { ...WS_A });
    setConnWorkspace(/** @type {any} */ (b), { ...WS_A });
    await send(a, 's1', 'subscribe-worker-queue', { id: 'wq' });
    // The client unsubscribes AFTER set-workspace already repointed the
    // connection — the entry to remove lives under the PREVIOUS workspace key.
    setConnWorkspace(/** @type {any} */ (a), { ...WS_B });
    await send(a, 'u1', 'unsubscribe-worker-queue', { id: 'wq' });
    expect(replyFor(a, 'u1').payload.unsubscribed).toBe(true);
    a.sent = [];

    await send(b, 'm1', 'worker-queue-place', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(replyFor(b, 'm1').payload.applied).toBe(true);
    expect(queueSnapshots(a).length).toBe(0);
  });

  test('emits the subscribe snapshot under the fixed payload schema', async () => {
    const sock = fakeSocket();
    setConnWorkspace(/** @type {any} */ (sock), { ...WS_A });

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    const payload = queueSnapshotPayloads(sock).at(-1);
    expect(Object.keys(payload)).toEqual([
      'type',
      'id',
      'seq',
      'root_dir',
      'queue'
    ]);
  });

  test('addresses the subscribe snapshot to the connection workspace', async () => {
    const sock = fakeSocket();
    setConnWorkspace(/** @type {any} */ (sock), { ...WS_A });

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshotPayloads(sock).at(-1).root_dir).toBe(WS_A.root_dir);
  });

  test('addresses a fanout snapshot to the workspace it describes', async () => {
    const sock = fakeSocket();
    setConnWorkspace(/** @type {any} */ (sock), { ...WS_A });
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-1',
      expected_revision: 0
    });

    expect(queueSnapshotPayloads(sock).at(-1).root_dir).toBe(WS_A.root_dir);
  });
});

describe('ws worker-queue 직렬 레인 (UI-04vo Phase 3)', () => {
  test('routes a lane-aware place into a serial lane', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-1',
      lane: 's1',
      expected_revision: 0
    });

    const reply = replyFor(sock, 'm1');
    expect(reply.payload.applied).toBe(true);
    expect(
      reply.payload.queue.serial_lanes[0].entries.map(
        (/** @type {any} */ e) => e.bead_id
      )
    ).toEqual(['UI-1']);
    expect(reply.payload.queue.queue).toEqual([]);
  });

  test('routes a lane-aware reorder within a serial lane', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm0', 'worker-queue-set-serial-lane-count', {
      count: 2,
      expected_revision: 0
    });
    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-1',
      lane: 's2',
      expected_revision: 1
    });
    await send(sock, 'm2', 'worker-queue-place', {
      bead_id: 'UI-2',
      lane: 's2',
      expected_revision: 2
    });

    await send(sock, 'm3', 'worker-queue-reorder', {
      bead_id: 'UI-2',
      lane: 's2',
      to_index: 0,
      expected_revision: 3
    });

    const reply = replyFor(sock, 'm3');
    expect(reply.payload.applied).toBe(true);
    expect(
      reply.payload.queue.serial_lanes[1].entries.map(
        (/** @type {any} */ e) => e.bead_id
      )
    ).toEqual(['UI-2', 'UI-1']);
  });

  test('routes worker-queue-set-serial-lane-count and returns truncated entries to parallel', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm0', 'worker-queue-set-serial-lane-count', {
      count: 2,
      expected_revision: 0
    });
    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-x',
      lane: 's2',
      expected_revision: 1
    });

    await send(sock, 'm2', 'worker-queue-set-serial-lane-count', {
      count: 1,
      expected_revision: 2
    });

    const reply = replyFor(sock, 'm2');
    expect(reply.payload.applied).toBe(true);
    expect(reply.payload.queue.serial_lanes).toHaveLength(1);
    expect(
      reply.payload.queue.queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-x']);
    expect(queueSnapshots(sock).at(-1).serial_lane_count).toBe(1);
  });

  test('rejects a non-integer serial lane count payload', async () => {
    const sock = fakeSocket();

    await send(sock, 'bad', 'worker-queue-set-serial-lane-count', {
      count: 'two',
      expected_revision: 0
    });

    expect(replyFor(sock, 'bad').error.code).toBe('bad_request');
  });

  test('retires the worker-queue-set-pr-wait-hold message type', async () => {
    const sock = fakeSocket();

    await send(sock, 'gone', 'worker-queue-set-pr-wait-hold', {
      on: true,
      expected_revision: 0
    });

    const reply = replyFor(sock, 'gone');
    expect(reply.ok).toBe(false);
  });

  test('snapshot derives per-lane corrections from blocks edges', async () => {
    const cache = getWorkerRuntime().titleCache;
    cache.refreshFromIssue(process.cwd(), {
      id: 'UI-a',
      title: 'blocker',
      labels: [],
      dependencies: []
    });
    cache.refreshFromIssue(process.cwd(), {
      id: 'UI-b',
      title: 'blockee',
      labels: [],
      dependencies: [{ id: 'UI-a', dependency_type: 'blocks' }]
    });
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm1', 'worker-queue-place', {
      bead_id: 'UI-b',
      lane: 's1',
      expected_revision: 0
    });

    await send(sock, 'm2', 'worker-queue-place', {
      bead_id: 'UI-a',
      lane: 's1',
      expected_revision: 1
    });

    const snap = queueSnapshots(sock).at(-1);
    expect(snap.bead_blocked_by['UI-b']).toEqual(['UI-a']);
    expect(snap.lane_states.s1.cycle).toBe(false);
    expect(snap.lane_states.s1.corrections).toEqual([
      { bead_id: 'UI-b', after: 'UI-a' }
    ]);
    expect(snap.lane_states.s1.order).toEqual(['UI-a', 'UI-b']);
  });

  test('snapshot exposes serial lane occupancy from durable attempts', async () => {
    const store = getWorkerRuntime().queueStore;
    store.setSerialLaneCount(process.cwd(), {
      expected_revision: store.snapshot(process.cwd()).revision,
      count: 2
    });
    store.appendAttempt(process.cwd(), {
      expected_revision: store.snapshot(process.cwd()).revision,
      attempt: {
        attempt_id: 'att-lane',
        bead_id: 'UI-run',
        status: 'running',
        serial_lane_id: 's1'
      }
    });
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    const snap = queueSnapshots(sock).at(-1);
    expect(snap.lane_states.s1.occupied_by).toEqual(['UI-run']);
    expect(snap.lane_states.s2.occupied_by).toEqual([]);
  });
});

describe('worker repo-ops opt-out toggle (UI-lsti §3)', () => {
  test('refreshes the global switch on open repository controls', async () => {
    __resetConversationSettingsForTest();
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const enabled = !queueSnapshots(sock).at(-1).conversation_auto_launch;

    try {
      await send(sock, 'm1', 'conversation-settings-set', {
        expected_revision: 0,
        values: { auto_launch: enabled }
      });

      expect(replyFor(sock, 'm1').payload.ok).toBe(true);
      expect(queueSnapshots(sock).at(-1).conversation_auto_launch).toBe(
        enabled
      );
    } finally {
      __resetConversationSettingsForTest();
    }
  });

  test('broadcasts automatic resolution and rejects a stale overwrite', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const type = 'worker-queue-set-repo-ops-auto-resolve';

    await send(sock, 'm1', type, { enabled: true, expected_revision: 0 });
    await send(sock, 'm2', type, { enabled: false, expected_revision: 0 });

    expect(replyFor(sock, 'm1').payload).toMatchObject({ applied: true });
    expect(replyFor(sock, 'm2').payload).toMatchObject({
      conflict: true,
      queue: { revision: 1, repo_ops_auto_resolve: true }
    });
    expect(queueSnapshots(sock).at(-1)).toMatchObject({
      repo_ops_auto_resolve: true,
      conversation_auto_launch: expect.any(Boolean),
      repo_ops_opt_out: { verify: false, deploy: false }
    });
  });

  test('broadcasts the spec window switch and rejects a stale overwrite', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    const type = 'worker-queue-set-spec-authoring-auto-open';

    await send(sock, 'm1', type, { enabled: false, expected_revision: 0 });
    await send(sock, 'm2', type, { enabled: true, expected_revision: 0 });

    expect(replyFor(sock, 'm1').payload).toMatchObject({ applied: true });
    expect(replyFor(sock, 'm2').payload).toMatchObject({
      conflict: true,
      queue: { revision: 1, spec_authoring_auto_open: false }
    });
    expect(queueSnapshots(sock).at(-1)).toMatchObject({
      spec_authoring_auto_open: false,
      spec_authoring_auto_open_effective: false
    });
  });

  test('persists an opt-out and pushes it in the fanout snapshot', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await send(sock, 'm1', 'worker-repo-ops-opt-out-toggle', {
      kind: 'verify',
      opted_out: true,
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').payload).toMatchObject({
      applied: true,
      conflict: false,
      queue: { revision: 1, repo_ops_opt_out: { verify: true, deploy: false } }
    });
    expect(queueSnapshots(sock).at(-1).repo_ops_opt_out).toEqual({
      verify: true,
      deploy: false
    });
  });

  test('opts a kind back in', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm1', 'worker-repo-ops-opt-out-toggle', {
      kind: 'deploy',
      opted_out: true,
      expected_revision: 0
    });
    sock.sent = [];

    await send(sock, 'm2', 'worker-repo-ops-opt-out-toggle', {
      kind: 'deploy',
      opted_out: false,
      expected_revision: 1
    });

    expect(queueSnapshots(sock).at(-1).repo_ops_opt_out).toEqual({
      verify: false,
      deploy: false
    });
  });

  test('answers a stale revision with a conflict and the current queue', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await send(sock, 'm1', 'worker-repo-ops-opt-out-toggle', {
      kind: 'verify',
      opted_out: true,
      expected_revision: 0
    });

    await send(sock, 'm2', 'worker-repo-ops-opt-out-toggle', {
      kind: 'deploy',
      opted_out: true,
      expected_revision: 0
    });

    expect(replyFor(sock, 'm2').payload).toMatchObject({
      applied: false,
      conflict: true,
      queue: { revision: 1, repo_ops_opt_out: { verify: true, deploy: false } }
    });
  });

  test('rejects an unknown kind as a bad request', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-repo-ops-opt-out-toggle', {
      kind: 'publish',
      opted_out: true,
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').error.code).toBe('bad_request');
  });

  test('rejects a non-boolean opted_out as a bad request', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    await send(sock, 'm1', 'worker-repo-ops-opt-out-toggle', {
      kind: 'verify',
      opted_out: 'yes',
      expected_revision: 0
    });

    expect(replyFor(sock, 'm1').error.code).toBe('bad_request');
  });

  test('is a client-sendable MESSAGE_TYPE', () => {
    expect(MESSAGE_TYPES).toContain('worker-repo-ops-opt-out-toggle');
  });
});

describe('ws worker-queue bead_workflow + running overlay (UI-eey2 §9.2/§9.3)', () => {
  const WS_STEP = '/tmp/wq-stepper';

  /**
   * @param {string} bead_id
   * @param {string} route
   */
  function seedWorkflow(bead_id, route) {
    getWorkerRuntime().titleCache.refreshFromIssue(WS_STEP, {
      id: bead_id,
      title: `제목 ${bead_id}`,
      status: 'open',
      metadata: { route }
    });
  }

  test('carries a projection for queue, serial, pr_wait, running and done beads', () => {
    for (const bead_id of ['UI-q', 'UI-s', 'UI-p', 'UI-r', 'UI-d']) {
      seedWorkflow(bead_id, 'quick_fix');
    }

    const snapshot = /** @type {any} */ (
      decorateQueue(WS_STEP, {
        revision: 1,
        queue: [{ bead_id: 'UI-q', added_at: 1 }],
        serial_lanes: [{ id: 'lane-1', entries: [{ bead_id: 'UI-s' }] }],
        pr_wait: [{ bead_id: 'UI-p', added_at: 2 }],
        // 갓 끝난 완료 행이어야 retention 안에 남고, 완료 행의 PR 링크 재료가
        // 여기 실린다.
        done: [{ bead_id: 'UI-d', added_at: Date.now() }],
        attempts: {
          'att-1': {
            attempt_id: 'att-1',
            bead_id: 'UI-r',
            status: 'running',
            started_at: 1
          }
        }
      })
    );

    expect(Object.keys(snapshot.bead_workflow).sort()).toEqual([
      'UI-d',
      'UI-p',
      'UI-q',
      'UI-r',
      'UI-s'
    ]);
    expect(snapshot.bead_workflow['UI-q'].route).toBe('quick_fix');
  });

  test('omits a bead whose record has not landed', () => {
    seedWorkflow('UI-known', 'spec_backed');

    const snapshot = /** @type {any} */ (
      decorateQueue(WS_STEP, {
        revision: 1,
        queue: [
          { bead_id: 'UI-known', added_at: 1 },
          { bead_id: 'UI-never-cached', added_at: 2 }
        ],
        pr_wait: [],
        done: [],
        attempts: {}
      })
    );

    expect(snapshot.bead_workflow).toHaveProperty('UI-known');
    expect(snapshot.bead_workflow).not.toHaveProperty('UI-never-cached');
  });

  test('overlays last_activity and legs onto a RUNNING attempt only', () => {
    const runtime = getWorkerRuntime();
    runtime.sessionLog.publish(WS_STEP, 'att-run', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: '검증을 돌립니다.' }] }
    });
    /** @param {string} status */
    const withSessions = (status) => ({
      attempt_id: status === 'running' ? 'att-run' : 'att-done',
      bead_id: 'UI-1',
      status,
      started_at: 1,
      delegation_sessions: [
        {
          launch_id: 'launch-1',
          provider: 'codex',
          role: 'implementation',
          model: 'gpt-5.6-sol',
          effort: null,
          session_id: 'thread-1',
          turn_id: 'turn-1',
          status: 'running',
          started_at: 10,
          completed_at: null,
          last_event_at: 11
        },
        {
          launch_id: 'launch-2',
          provider: 'codex',
          role: 'review-consult',
          model: 'gpt-5.6-sol',
          effort: null,
          session_id: 'thread-2',
          turn_id: 'turn-2',
          status: 'done',
          started_at: 20,
          completed_at: '2026-08-18T04:27:02.000Z',
          last_event_at: 21
        }
      ]
    });

    const snapshot = /** @type {any} */ (
      decorateQueue(WS_STEP, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {
          'att-run': withSessions('running'),
          'att-done': withSessions('done')
        }
      })
    );

    expect(snapshot.attempts['att-run'].last_activity).toMatchObject({
      kind: 'assistant',
      text: '답변 작성'
    });
    expect(snapshot.attempts['att-run'].legs).toEqual([
      {
        last_event_at: 11,
        role: 'implementation',
        runtime: 'codex',
        model: 'gpt-5.6-sol',
        state: 'live',
        ordinal: 1,
        label: '구현 unit 1 · codex · gpt-5.6-sol'
      },
      {
        role: 'review-consult',
        runtime: 'codex',
        model: 'gpt-5.6-sol',
        state: 'done',
        ordinal: 1,
        label: 'review-consult · codex · gpt-5.6-sol'
      }
    ]);
    expect(snapshot.attempts['att-done']).not.toHaveProperty('last_activity');
    expect(snapshot.attempts['att-done']).not.toHaveProperty('legs');
  });

  test('derives a done leg from a usage receipt with no observed launch', () => {
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_STEP, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {
          'att-legs': {
            attempt_id: 'att-legs',
            bead_id: 'UI-1',
            status: 'running',
            started_at: 1,
            usage_legs: [
              {
                receipt_id: 'r1',
                provider: 'codex',
                role: 'implementation',
                session_id: 'thread-9',
                turn_id: 'turn-9',
                model: 'gpt-5.6-sol',
                effort: null,
                usage: {
                  input_tokens: 1,
                  output_tokens: 1,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                  reasoning_output_tokens: 0
                },
                completed_at: '2026-08-18T04:27:02.000Z'
              }
            ]
          }
        }
      })
    );

    expect(snapshot.attempts['att-legs'].legs).toEqual([
      {
        role: 'implementation',
        runtime: 'codex',
        model: 'gpt-5.6-sol',
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          reasoning_output_tokens: 0
        },
        state: 'done',
        ordinal: 1,
        label: '구현 unit 1 · codex · gpt-5.6-sol'
      }
    ]);
  });

  test('labels a claude subagent leg with its agent type (UI-2mpn §6.2)', () => {
    const launch = 'toolu_01AgentAAAAAAAAAAAAAAAA';
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_STEP, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {
          'att-sub': {
            attempt_id: 'att-sub',
            bead_id: 'UI-1',
            status: 'running',
            started_at: 1,
            delegation_sessions: [
              {
                launch_id: launch,
                provider: 'claude',
                role: 'subagent',
                agent_type: 'general-purpose',
                model: 'claude-sonnet-4-5-20250929',
                effort: null,
                session_id: launch,
                turn_id: launch,
                status: 'running',
                started_at: 1000,
                completed_at: null,
                last_event_at: 2000
              }
            ]
          }
        }
      })
    );

    expect(snapshot.attempts['att-sub'].legs).toEqual([
      {
        last_event_at: 2000,
        role: 'subagent',
        runtime: 'claude',
        model: 'claude-sonnet-4-5-20250929',
        agent_type: 'general-purpose',
        state: 'live',
        ordinal: 1,
        label: 'general-purpose · claude · claude-sonnet-4-5-20250929'
      }
    ]);
  });

  test('falls back to a subagent label when the call named no type', () => {
    const launch = 'toolu_01AgentBBBBBBBBBBBBBBBB';
    const snapshot = /** @type {any} */ (
      decorateQueue(WS_STEP, {
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {
          'att-anon': {
            attempt_id: 'att-anon',
            bead_id: 'UI-1',
            status: 'running',
            started_at: 1,
            delegation_sessions: [
              {
                launch_id: launch,
                provider: 'claude',
                role: 'subagent',
                agent_type: null,
                model: null,
                effort: null,
                session_id: launch,
                turn_id: launch,
                status: 'running',
                started_at: null,
                completed_at: null,
                last_event_at: null
              }
            ]
          }
        }
      })
    );

    expect(snapshot.attempts['att-anon'].legs[0]).toMatchObject({
      label: 'subagent · claude',
      state: 'live'
    });
    expect(snapshot.attempts['att-anon'].legs[0]).not.toHaveProperty(
      'agent_type'
    );
  });
});

describe('worker-queue session_active projection (UI-0a2m)', () => {
  afterEach(() => {
    snapshot_seam.response = { ok: false };
    getWorkerRuntime().runnableCache.clear();
  });

  /**
   * @param {string} name
   * @returns {{ root_dir: string, db_path: string }}
   */
  function wsFor(name) {
    return {
      root_dir: `/tmp/wq-sess-${name}`,
      db_path: `/tmp/wq-sess-${name}/.beads/db`
    };
  }

  /**
   * @param {Array<Record<string, unknown>>} rows
   */
  function seedScan(rows) {
    snapshot_seam.response = {
      ok: true,
      stale: false,
      snapshot: { all: rows }
    };
  }

  const SESSION_ROW = {
    id: 'UI-sess',
    title: '세션 작업',
    status: 'in_progress',
    labels: [],
    metadata: { route: 'quick_fix' },
    updated_at: '2026-08-24T00:00:00Z'
  };

  test('subscribe triggers the session scan and re-pushes the filled snapshot', async () => {
    const ws = wsFor('push');
    const sock = fakeSocket();
    setConnWorkspace(/** @type {any} */ (sock), { ...ws });
    seedScan([SESSION_ROW]);

    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });

    expect(queueSnapshots(sock)[0].session_active).toEqual([]);
    await vi.waitFor(() => {
      expect(queueSnapshots(sock).length).toBeGreaterThan(1);
    });
    const last = queueSnapshots(sock).at(-1);
    expect(last.session_active).toHaveLength(1);
    expect(last.session_active[0]).toMatchObject({
      bead_id: 'UI-sess',
      status: 'in_progress',
      title: '세션 작업',
      route: 'quick_fix'
    });
  });

  test('decorateQueue excludes lane members and active attempts from session_active', async () => {
    const ws = wsFor('excl');
    const sock = fakeSocket();
    setConnWorkspace(/** @type {any} */ (sock), { ...ws });
    seedScan([
      SESSION_ROW,
      { ...SESSION_ROW, id: 'UI-sess2', title: '세션 작업 2' }
    ]);
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await vi.waitFor(() => {
      expect(
        getWorkerRuntime().runnableCache.sessionActivePeek(ws.root_dir)
      ).toHaveLength(2);
    });

    const snapshot = /** @type {any} */ (
      decorateQueue(ws.root_dir, {
        revision: 1,
        slots: 2,
        queue: [{ bead_id: 'UI-sess', added_at: 0 }],
        pr_wait: [],
        done: [],
        attempts: {
          a1: { attempt_id: 'a1', bead_id: 'UI-sess2', status: 'running' }
        },
        cleanup_failed: {}
      })
    );

    expect(snapshot.session_active).toEqual([]);
  });

  test('done-lane membership keeps a session row visible', async () => {
    const ws = wsFor('done');
    const sock = fakeSocket();
    setConnWorkspace(/** @type {any} */ (sock), { ...ws });
    seedScan([SESSION_ROW]);
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    await vi.waitFor(() => {
      expect(
        getWorkerRuntime().runnableCache.sessionActivePeek(ws.root_dir)
      ).toHaveLength(1);
    });

    const snapshot = /** @type {any} */ (
      decorateQueue(ws.root_dir, {
        revision: 1,
        slots: 2,
        queue: [],
        pr_wait: [],
        done: [{ bead_id: 'UI-sess', added_at: 3 }],
        attempts: {},
        cleanup_failed: {}
      })
    );

    expect(snapshot.session_active).toHaveLength(1);
    expect(snapshot.session_active[0].bead_id).toBe('UI-sess');
  });

  test('cold cache decorates an empty session_active without a scan', () => {
    const snapshot = /** @type {any} */ (
      decorateQueue('/tmp/wq-sess-cold', {
        revision: 1,
        slots: 2,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {},
        cleanup_failed: {}
      })
    );

    expect(snapshot.session_active).toEqual([]);
  });
});

describe('ws worker-queue-place-plan (UI-ruwu §3)', () => {
  const PLAN = 'docs/superpowers/plans/2026-09-29-plan-issue-group.md';

  afterEach(() => {
    snapshot_seam.response = { ok: false };
    __setUnattachedAdmissionCheckForTest(async () => ({ ok: true }));
    getWorkerRuntime().runnableCache.clear();
  });

  /**
   * @param {string} id
   * @param {string} anchor
   * @param {string} [status]
   * @returns {Record<string, unknown>}
   */
  function planIssue(id, anchor, status = 'open') {
    return {
      id,
      title: id,
      status,
      labels: [],
      metadata: { plan_path: PLAN, plan_task_anchor: anchor },
      updated_at: '2026-09-29T00:00:00Z'
    };
  }

  /**
   * @param {Array<Record<string, unknown>>} all
   * @param {Array<Record<string, unknown>>} [blocked]
   */
  function seedPlan(all, blocked = []) {
    snapshot_seam.response = {
      ok: true,
      stale: false,
      snapshot: {
        generation: 1,
        all,
        ready_explain: { ready: [], blocked }
      }
    };
  }

  /**
   * @param {{ sent: string[] }} sock
   * @param {Record<string, unknown>} [patch]
   * @returns {Promise<any>}
   */
  async function placePlan(sock, patch = {}) {
    await send(sock, 'pp', 'worker-queue-place-plan', {
      plan_path: PLAN,
      lane: 's1',
      expected_revision: 0,
      ...patch
    });
    return replyFor(sock, 'pp');
  }

  /**
   * @param {any} queue
   * @param {string} lane_id
   * @returns {string[]}
   */
  function laneIds(queue, lane_id) {
    return queue.serial_lanes
      .find((/** @type {any} */ lane) => lane.id === lane_id)
      .entries.map((/** @type {any} */ entry) => entry.bead_id);
  }

  test('puts two unplaced members into the serial lane in anchor order in one revision', async () => {
    seedPlan([planIssue('UI-b', 'Phase 2'), planIssue('UI-a', 'Phase 1')]);
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload.applied).toBe(true);
    expect(reply.payload.placed).toEqual(['UI-a', 'UI-b']);
    expect(reply.payload.skipped).toEqual([]);
    expect(reply.payload.queue.revision).toBe(1);
    expect(laneIds(reply.payload.queue, 's1')).toEqual(['UI-a', 'UI-b']);
    expect(reply.payload.queue.queue).toEqual([]);
  });

  test('lets a blocks edge between members override the anchor order', async () => {
    seedPlan(
      [planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')],
      [{ id: 'UI-a', blocked_by: ['UI-b'] }]
    );
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(laneIds(reply.payload.queue, 's1')).toEqual(['UI-b', 'UI-a']);
  });

  test('seats a sibling already in the lane after the blocker placed now', async () => {
    seedPlan(
      [
        planIssue('UI-a', 'Phase 1'),
        planIssue('UI-b', 'Phase 2'),
        planIssue('UI-c', 'Phase 3')
      ],
      [{ id: 'UI-c', blocked_by: ['UI-b'] }]
    );
    const sock = fakeSocket();
    await send(sock, 'm0', 'worker-queue-place', {
      bead_id: 'UI-c',
      lane: 's1',
      expected_revision: 0
    });

    const reply = await placePlan(sock, { expected_revision: 1 });

    expect(reply.payload.placed).toEqual(['UI-a', 'UI-b']);
    expect(laneIds(reply.payload.queue, 's1')).toEqual([
      'UI-a',
      'UI-b',
      'UI-c'
    ]);
  });

  test('fans the placed group out to subscribers', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    await placePlan(sock);

    const pushed = queueSnapshots(sock).filter(
      (snapshot) => snapshot.revision === 1
    );
    expect(pushed.length).toBeGreaterThan(0);
    expect(laneIds(pushed[0], 's1')).toEqual(['UI-a', 'UI-b']);
  });

  test('takes the single place path when one member is eligible', async () => {
    seedPlan([
      planIssue('UI-a', 'Phase 1', 'closed'),
      planIssue('UI-b', 'Phase 2')
    ]);
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload.applied).toBe(true);
    expect(reply.payload.placed).toEqual(['UI-b']);
    expect(laneIds(reply.payload.queue, 's1')).toEqual(['UI-b']);
  });

  test('writes nothing when no member is eligible', async () => {
    seedPlan([
      planIssue('UI-a', 'Phase 1', 'closed'),
      planIssue('UI-b', 'Phase 2', 'in_progress')
    ]);
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-worker-queue', { id: 'wq' });
    sock.sent = [];

    const reply = await placePlan(sock);

    expect(reply.payload).toMatchObject({
      applied: false,
      conflict: false,
      reason: 'no_eligible',
      placed: [],
      skipped: []
    });
    expect(reply.payload.queue.revision).toBe(0);
    expect(queueSnapshots(sock).filter((s) => s.revision > 0)).toEqual([]);
  });

  test('leaves a member already in the queue where it is', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    const sock = fakeSocket();
    await send(sock, 'm0', 'worker-queue-place', {
      bead_id: 'UI-a',
      expected_revision: 0
    });

    const reply = await placePlan(sock, { expected_revision: 1 });

    expect(reply.payload.placed).toEqual(['UI-b']);
    expect(
      reply.payload.queue.queue.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual(['UI-a']);
    expect(laneIds(reply.payload.queue, 's1')).toEqual(['UI-b']);
  });

  test('skips a member the server admission refuses without placing or recording it', async () => {
    seedPlan([
      planIssue('UI-a', 'Phase 1'),
      planIssue('UI-b', 'Phase 2'),
      planIssue('UI-c', 'Phase 3')
    ]);
    __setUnattachedAdmissionCheckForTest(async (_root, bead_id) =>
      bead_id === 'UI-b'
        ? { ok: false, reason: 'worker_ineligible' }
        : { ok: true }
    );
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload.skipped).toEqual([
      { id: 'UI-b', reason: 'worker_ineligible' }
    ]);
    expect(reply.payload.placed).toEqual(['UI-a', 'UI-c']);
    expect(laneIds(reply.payload.queue, 's1')).toEqual(['UI-a', 'UI-c']);
    expect(reply.payload.queue.admission).toEqual({});
  });

  test('takes the single place path when admission leaves one survivor', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    __setUnattachedAdmissionCheckForTest(async (_root, bead_id) =>
      bead_id === 'UI-a' ? { ok: false, reason: 'spec_missing' } : { ok: true }
    );
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload.placed).toEqual(['UI-b']);
    expect(reply.payload.skipped).toEqual([
      { id: 'UI-a', reason: 'spec_missing' }
    ]);
  });

  test('writes nothing and records no refusal when admission refuses every member', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    __setUnattachedAdmissionCheckForTest(async () => ({
      ok: false,
      reason: 'worker_ineligible'
    }));
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload).toMatchObject({
      applied: false,
      reason: 'no_eligible',
      placed: []
    });
    expect(reply.payload.skipped.map((/** @type {any} */ s) => s.id)).toEqual([
      'UI-a',
      'UI-b'
    ]);
    expect(reply.payload.queue.revision).toBe(0);
    expect(reply.payload.queue.admission).toEqual({});
  });

  test('refuses a stale expected_revision as a conflict before any admission work', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    const admission = vi.fn(async () => ({ ok: true }));
    __setUnattachedAdmissionCheckForTest(admission);
    const sock = fakeSocket();
    await send(sock, 'm0', 'worker-queue-place', {
      bead_id: 'UI-other',
      expected_revision: 0
    });
    admission.mockClear();

    const reply = await placePlan(sock, { expected_revision: 0 });

    expect(reply.payload).toMatchObject({ applied: false, conflict: true });
    expect(admission).not.toHaveBeenCalled();
    expect(laneIds(reply.payload.queue, 's1')).toEqual([]);
  });

  test('reports a conflict when the queue moves during admission', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    const store = getWorkerRuntime().queueStore;
    __setUnattachedAdmissionCheckForTest(async (root, bead_id) => {
      if (bead_id === 'UI-b') {
        store.place(root, { expected_revision: 0, bead_id: 'UI-other' });
      }
      return { ok: true };
    });
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload).toMatchObject({
      applied: false,
      conflict: true,
      placed: []
    });
    expect(laneIds(reply.payload.queue, 's1')).toEqual([]);
  });

  test('answers plan_group_not_found for a plan that yields no group', async () => {
    seedPlan([
      planIssue('UI-a', 'Phase 1'),
      { ...planIssue('UI-b', 'Phase 2'), metadata: { plan_path: PLAN } }
    ]);
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload).toMatchObject({
      applied: false,
      reason: 'plan_group_not_found'
    });
    expect(reply.payload.queue.revision).toBe(0);
  });

  test('answers snapshot_unavailable when the workspace snapshot cannot be read', async () => {
    snapshot_seam.response = { ok: false };
    const sock = fakeSocket();

    const reply = await placePlan(sock);

    expect(reply.payload).toMatchObject({
      applied: false,
      reason: 'snapshot_unavailable'
    });
  });

  test('refuses a parallel lane as a bad request', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    const sock = fakeSocket();

    await placePlan(sock, { lane: 'parallel' });

    expect(replyFor(sock, 'pp').error.code).toBe('bad_request');
    expect(getWorkerRuntime().queueStore.snapshot(process.cwd()).revision).toBe(
      0
    );
  });

  test('refuses a serial lane beyond the configured count as a bad request', async () => {
    seedPlan([planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')]);
    const sock = fakeSocket();

    await placePlan(sock, { lane: 's5' });

    expect(replyFor(sock, 'pp').error.code).toBe('bad_request');
  });

  test('refuses a payload without a plan_path as a bad request', async () => {
    const sock = fakeSocket();

    await placePlan(sock, { plan_path: '  ' });

    expect(replyFor(sock, 'pp').error.code).toBe('bad_request');
  });

  test('is a client-sendable message type', () => {
    expect(MESSAGE_TYPES).toContain('worker-queue-place-plan');
  });
});
