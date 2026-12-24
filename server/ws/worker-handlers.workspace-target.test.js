/**
 * Every worker MUTATION must honour an optional `payload.root_dir` (UI-qrfo §5).
 *
 * Table-driven over all mutation actions on purpose: a single-action test
 * cannot catch a leftover `workspaceKeyOf(ws)` in another handler, and that
 * leftover is exactly the bug this change can leave behind.
 *
 * The observation seam is `worker/attach.js`. Every mutation reaches
 * it with the resolved workspace key — either directly (the attachment actions)
 * or through the snapshot decoration every reply carries — so "which workspace
 * did this handler decide on" is one uniform assertion instead of seventeen
 * bespoke ones.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const state = vi.hoisted(() => ({
  /** @type {string[]} */
  attach_calls: [],
  /** @type {string[]} */
  workspaces: [],
  merge_reason: 'no_attachment',
  /** @type {{ ok: boolean, stale?: boolean, snapshot?: any }} */
  snapshot_response: { ok: false }
}));

// `worker-queue-place-plan` reads its targets from a fresh workspace snapshot;
// answering it here keeps the table from spawning a real `bd` per repo.
vi.mock('../workspace-snapshot-runtime.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    requestWorkspaceSnapshot: vi.fn(async () => state.snapshot_response)
  };
});

// The defer/revive ops read bd through this seam (UI-0d9i); it passes through
// to the real reader unless a test answers it.
vi.mock('../bd.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    runBdJsonProjected: vi.fn(actual.runBdJsonProjected)
  };
});

vi.mock('../registry-watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    getAvailableWorkspaces: () =>
      state.workspaces.map((workspace_path) => ({ path: workspace_path }))
  };
});

vi.mock('../worker/attach.js', () => {
  /**
   * @param {unknown} result
   * @returns {(workspace_key: string, ...rest: unknown[]) => any}
   */
  const rec = (result) => (workspace_key) => {
    state.attach_calls.push(String(workspace_key));
    return typeof result === 'function' ? result() : result;
  };
  return {
    // Empty wait judgment (UI-n99w §6.3). Not routed through `rec` because
    // decorateQueue calls it on every projection, which would swamp the
    // workspace-targeting assertions this file makes on attach_calls.
    workerWaitState: () => ({ wait_reasons: [], external_waits: [] }),
    workerLaunchFeedback: () => undefined,
    checkWorkerQueueAdmission: rec(() => Promise.resolve({ ok: true })),
    discardWorkerPr: rec(() => Promise.resolve({ ok: true })),
    forceWorker: rec(() =>
      Promise.resolve({
        ok: true,
        outcome: 'failed',
        line: '실패 · check:pr · target_changed',
        steps: [],
        failure: { step: 'check:pr', reason: 'target_changed' },
        waiting_for: null
      })
    ),
    enqueueWorkerManualMerge: rec(() =>
      Promise.resolve({
        ok: false,
        conflict: false,
        reason: state.merge_reason,
        queue: { revision: 0, merge_queue: [] }
      })
    ),
    enrollWorkerMergeCandidates: rec(() => ({
      applied: false,
      conflict: false,
      queued: 0
    })),
    kickWorkerMergeQueue: rec(() => Promise.resolve()),
    observeWorkerPrs: rec(() => Promise.resolve()),
    pauseWorkerAttempt: rec(() => Promise.resolve({ ok: true })),
    refreshWorkerExternalPrs: rec(() => Promise.resolve(false)),
    resumeWorkerAttempt: rec(() =>
      Promise.resolve({ ok: true, attempt_id: 'a2' })
    ),
    reviseApproveWorkerBead: rec(() => Promise.resolve({ ok: true })),
    reviseFixWorkerBead: rec(() => Promise.resolve({ ok: true })),
    stopWorkerReviewSessionProcess: rec(() => Promise.resolve(true)),
    tickWorkerQueue: rec(() => Promise.resolve()),
    workerMergeQueueState: rec(() => ({ active: null, failures: {} })),
    workerSlots: rec(() => null),
    workerWorktreeExists: rec(() => false)
  };
});

const { runBdJsonProjected } = await import('../bd.js');
const { setConnWorkspace } = await import('./context.js');
const { getWorkerRuntime } = await import('../worker/runtime.js');
const handlers = await import('./worker-handlers.js');

const WS_CONN = '/tmp/example/repo-conn';
const WS_TARGET = '/tmp/example/repo-target';
const WS_FORBIDDEN = '/tmp/example/repo-unregistered';

/** @type {string} */
let tmp_state;

/**
 * @returns {any}
 */
function fakeSocket() {
  return {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      this.sent.push(String(msg));
    }
  };
}

/**
 * The mutation actions §5 enumerates, each with the minimal payload
 * that reaches its workspace decision.
 *
 * @type {Array<{ action: string, run: (ws: any, req: any) => unknown, payload: Record<string, unknown> }>}
 */
const MUTATIONS = [
  {
    action: 'worker-queue-place',
    run: handlers.handleWorkerQueuePlace,
    payload: { bead_id: 'UI-1', expected_revision: 0 }
  },
  {
    action: 'worker-queue-place-plan',
    run: handlers.handleWorkerQueuePlacePlan,
    payload: { plan_path: 'plans/p.md', lane: 's1', expected_revision: 0 }
  },
  {
    action: 'worker-queue-reorder',
    run: handlers.handleWorkerQueueReorder,
    payload: { bead_id: 'UI-1', to_index: 0, expected_revision: 0 }
  },
  {
    action: 'worker-queue-toggle',
    run: handlers.handleWorkerQueueToggle,
    payload: { on: true, expected_revision: 0 }
  },
  {
    action: 'worker-automation-toggle',
    run: handlers.handleWorkerAutomationToggle,
    payload: { on: true, expected_revision: 0 }
  },
  {
    action: 'worker-queue-set-slots',
    run: handlers.handleWorkerQueueSetSlots,
    payload: { slots: 2, expected_revision: 0 }
  },
  {
    action: 'worker-queue-set-serial-lane-count',
    run: handlers.handleWorkerQueueSetSerialLaneCount,
    payload: { count: 3, expected_revision: 0 }
  },
  {
    action: 'worker-queue-remove',
    run: handlers.handleWorkerQueueRemove,
    payload: { bead_id: 'UI-1', expected_revision: 0 }
  },
  {
    action: 'worker-attempt-pause',
    run: handlers.handleWorkerAttemptPause,
    payload: { attempt_id: 'a1' }
  },
  {
    action: 'worker-attempt-resume',
    run: handlers.handleWorkerAttemptResume,
    payload: { attempt_id: 'a1', expected_revision: 0 }
  },
  {
    action: 'worker-merge-direct',
    run: handlers.handleWorkerMergeDirect,
    payload: {
      bead_id: 'UI-1',
      pr_url: 'https://github.com/o/r/pull/304',
      pr_number: 304,
      head_sha: 'a'.repeat(40),
      target_base: 'main',
      expected_revision: 0
    }
  },
  {
    action: 'worker-merge-queue-add',
    run: handlers.handleWorkerMergeQueueAdd,
    payload: { bead_id: 'UI-1', expected_revision: 0 }
  },
  {
    action: 'worker-merge-queue-add-all',
    run: handlers.handleWorkerMergeQueueAddAll,
    payload: { expected_revision: 0 }
  },
  {
    action: 'worker-merge-auto-toggle',
    run: handlers.handleWorkerMergeAutoToggle,
    payload: { on: true, expected_revision: 0 }
  },
  {
    action: 'worker-merge-queue-remove',
    run: handlers.handleWorkerMergeQueueRemove,
    payload: { bead_id: 'UI-1', expected_revision: 0 }
  },
  {
    action: 'worker-merge-shelve',
    run: handlers.handleWorkerMergeShelve,
    payload: { bead_id: 'UI-1', on: true, expected_revision: 0 }
  },
  {
    action: 'worker-revise-fix',
    run: handlers.handleWorkerReviseFix,
    payload: { bead_id: 'UI-1', expected_revision: 0 }
  },
  {
    action: 'worker-revise-approve',
    run: handlers.handleWorkerReviseApprove,
    payload: { bead_id: 'UI-1', expected_revision: 0 }
  }
];

/**
 * Dispatch one mutation and let the handlers' fire-and-forget follow-ups settle,
 * so a pending microtask cannot leak its observation into the next test.
 *
 * @param {{ action: string, run: (ws: any, req: any) => unknown }} row
 * @param {Record<string, unknown>} payload
 */
async function dispatch(row, payload) {
  const sock = fakeSocket();
  setConnWorkspace(sock, { root_dir: WS_CONN, db_path: '' });
  await row.run(sock, { id: 'r1', type: row.action, payload });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return {
    sock,
    keys: [...new Set(state.attach_calls)],
    replies: /** @type {string[]} */ (sock.sent).map((raw) => JSON.parse(raw))
  };
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-wst-'));
  process.env.XDG_STATE_HOME = tmp_state;
  state.attach_calls = [];
  state.workspaces = [WS_CONN, WS_TARGET];
  state.merge_reason = 'no_attachment';
  state.snapshot_response = { ok: false };
  handlers.__resetWorkerQueueForTest();
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  handlers.__resetWorkerQueueForTest();
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

describe('worker-queue-remove batch', () => {
  const row = {
    action: 'worker-queue-remove',
    run: handlers.handleWorkerQueueRemove
  };
  test.each([{ bead_ids: [] }, { bead_ids: ['A', 1] }])(
    'rejects invalid $bead_ids',
    async ({ bead_ids }) => {
      const { replies } = await dispatch(row, {
        bead_ids,
        expected_revision: 0
      });

      expect(replies[0].error.code).toBe('bad_request');
    }
  );

  test('clears a prerequisite wait before work starts but keeps preserved work', async () => {
    const store = getWorkerRuntime().queueStore;
    const revision = () => store.snapshot(WS_CONN).revision;
    const bead_ids = ['blocked', 'started'];
    for (const bead_id of bead_ids) {
      store.place(WS_CONN, { bead_id, expected_revision: revision() });
      store.appendAttempt(WS_CONN, {
        expected_revision: revision(),
        attempt: {
          attempt_id: bead_id,
          bead_id,
          status: 'waiting',
          cause: 'prerequisite_unmet',
          base_oid: 'a'.repeat(40),
          head_oid: (bead_id === 'blocked' ? 'a' : 'b').repeat(40)
        }
      });
    }

    const { replies } = await dispatch(row, {
      bead_ids,
      expected_revision: revision()
    });

    expect(replies[0].payload).toMatchObject({
      removed: ['blocked'],
      skipped: ['started'],
      remaining: 1
    });
  });

  test('clears only confirmed waiting entries in one revision', async () => {
    const store = getWorkerRuntime().queueStore;
    const revision = () => store.snapshot(WS_CONN).revision;
    const bead_ids = ['A', 'B', 'C', 'run', 'retry', 'pr', 'discard'];
    for (const bead_id of bead_ids) {
      store.place(WS_CONN, {
        bead_id,
        lane: bead_id === 'C' ? 's1' : 'parallel',
        expected_revision: revision()
      });
    }
    const old = revision();
    store.place(WS_CONN, { bead_id: 'new', expected_revision: old });
    for (const bead_id of ['run', 'retry', 'pr']) {
      store.appendAttempt(WS_CONN, {
        expected_revision: revision(),
        attempt: {
          attempt_id: bead_id,
          bead_id,
          status: bead_id === 'retry' ? 'retry_wait' : 'running'
        }
      });
    }
    store.moveToPrWait(WS_CONN, {
      bead_id: 'pr',
      attempt_id: 'pr',
      patch: { status: 'done', done_kind: 'pr_stop' }
    });
    store.createDiscardOperation(WS_CONN, {
      expected_revision: revision(),
      operation: {
        operation_id: 'op',
        bead_id: 'discard',
        attempt_id: null,
        process_identity: null,
        source_snapshot: { repo: WS_CONN }
      }
    });
    const before = revision();

    const stale = await dispatch(row, { bead_ids, expected_revision: old });
    const fresh = await dispatch(row, { bead_ids, expected_revision: before });

    expect(stale.replies[0].payload).toMatchObject({ conflict: true });
    expect(fresh.replies[0].payload).toMatchObject({
      applied: true,
      removed: ['A', 'B', 'C'],
      skipped: ['run', 'retry', 'pr', 'discard'],
      remaining: 4,
      queue: { revision: before + 1 }
    });
    expect(store.snapshot(WS_CONN).queue.map((e) => e.bead_id)).toEqual([
      'run',
      'retry',
      'discard',
      'new'
    ]);
    expect(store.snapshot(WS_CONN).pr_wait.map((e) => e.bead_id)).toEqual([
      'pr'
    ]);
  });
});

test('rejects a direct request mixed with a legacy skip before dispatch', async () => {
  const row = MUTATIONS.find((item) => item.action === 'worker-merge-direct');
  if (!row) {
    throw new Error('direct handler missing');
  }

  const { keys, replies } = await dispatch(row, {
    ...row.payload,
    skip_failure: {}
  });

  expect(keys).toEqual([]);
  expect(replies[0].error.code).toBe('bad_request');
});

describe.each(MUTATIONS)('$action workspace targeting (UI-qrfo §5)', (row) => {
  test('acts on the workspace named by root_dir', async () => {
    const { keys } = await dispatch(row, {
      ...row.payload,
      root_dir: WS_TARGET
    });

    expect(keys).toEqual([WS_TARGET]);
  });

  test('leaves the connection workspace untouched', async () => {
    await dispatch(row, { ...row.payload, root_dir: WS_TARGET });

    expect(getWorkerRuntime().queueStore.snapshot(WS_CONN).revision).toBe(0);
  });

  test('rejects a root_dir outside the available workspace list', async () => {
    const { keys, replies } = await dispatch(row, {
      ...row.payload,
      root_dir: WS_FORBIDDEN
    });

    expect(replies).toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'bad_request' })
      })
    ]);
    expect(keys).toEqual([]);
  });

  test('acts on the connection workspace when root_dir is absent', async () => {
    const { keys } = await dispatch(row, { ...row.payload });

    expect(keys).toEqual([WS_CONN]);
  });
});

describe('worker-queue-place-plan target repo (UI-ruwu §3)', () => {
  const PLAN = 'docs/superpowers/plans/2026-09-29-plan-issue-group.md';

  /**
   * @param {string} id
   * @param {string} anchor
   * @returns {Record<string, unknown>}
   */
  function planIssue(id, anchor) {
    return {
      id,
      status: 'open',
      metadata: { plan_path: PLAN, plan_task_anchor: anchor }
    };
  }

  beforeEach(() => {
    state.snapshot_response = {
      ok: true,
      stale: false,
      snapshot: {
        generation: 1,
        all: [planIssue('UI-a', 'Phase 1'), planIssue('UI-b', 'Phase 2')],
        ready_explain: { ready: [], blocked: [] }
      }
    };
  });

  const row = /** @type {any} */ (
    MUTATIONS.find((entry) => entry.action === 'worker-queue-place-plan')
  );

  test('writes the group into the queue of the repo root_dir names', async () => {
    await dispatch(row, {
      ...row.payload,
      plan_path: PLAN,
      root_dir: WS_TARGET
    });

    const store = getWorkerRuntime().queueStore;
    expect(
      store.snapshot(WS_TARGET).serial_lanes[0].entries.map((e) => e.bead_id)
    ).toEqual(['UI-a', 'UI-b']);
    expect(store.snapshot(WS_CONN).serial_lanes[0].entries).toEqual([]);
  });

  test('writes into the connection repo only when root_dir is absent', async () => {
    await dispatch(row, { ...row.payload, plan_path: PLAN });

    const store = getWorkerRuntime().queueStore;
    expect(
      store.snapshot(WS_CONN).serial_lanes[0].entries.map((e) => e.bead_id)
    ).toEqual(['UI-a', 'UI-b']);
    expect(store.snapshot(WS_TARGET).serial_lanes[0].entries).toEqual([]);
  });

  test('writes into no repo when root_dir is outside the workspace list', async () => {
    await dispatch(row, {
      ...row.payload,
      plan_path: PLAN,
      root_dir: WS_FORBIDDEN
    });

    const store = getWorkerRuntime().queueStore;
    expect(store.snapshot(WS_CONN).serial_lanes[0].entries).toEqual([]);
    expect(store.snapshot(WS_TARGET).serial_lanes[0].entries).toEqual([]);
    expect(store.snapshot(WS_FORBIDDEN).serial_lanes[0].entries).toEqual([]);
  });
});

describe.each([
  {
    action: 'worker-bead-defer-preview',
    run: handlers.handleWorkerBeadDeferPreview,
    payload: { bead_id: 'UI-1' }
  },
  {
    action: 'worker-bead-defer',
    run: handlers.handleWorkerBeadDefer,
    payload: { bead_id: 'UI-1', reason: '나중에', remove_edges: [] }
  },
  {
    action: 'worker-bead-revive-preview',
    run: handlers.handleWorkerBeadRevivePreview,
    payload: { bead_id: 'UI-1' }
  },
  {
    action: 'worker-bead-revive',
    run: handlers.handleWorkerBeadRevive,
    payload: { bead_id: 'UI-1', restore_edges: [] }
  }
])('$action workspace targeting (UI-0d9i §3.3)', (row) => {
  beforeEach(() => {
    // An `open` bead: every op reads it once and refuses before any write.
    vi.mocked(runBdJsonProjected).mockReset();
    vi.mocked(runBdJsonProjected).mockResolvedValue(
      /** @type {any} */ ({
        ok: true,
        protocol: { format: 'bare', schema_version: null },
        data: { id: 'UI-1', status: 'open', metadata: {} }
      })
    );
  });

  afterEach(() => {
    vi.mocked(runBdJsonProjected).mockReset();
  });

  test('reads bd in the workspace named by root_dir', async () => {
    await dispatch(row, { ...row.payload, root_dir: WS_TARGET });

    const cwds = vi
      .mocked(runBdJsonProjected)
      .mock.calls.map((call) => /** @type {any} */ (call[2])?.cwd);
    expect(cwds.length).toBeGreaterThan(0);
    expect(new Set(cwds)).toEqual(new Set([WS_TARGET]));
  });

  test('reads no bd when root_dir is outside the workspace list', async () => {
    const { replies } = await dispatch(row, {
      ...row.payload,
      root_dir: WS_FORBIDDEN
    });

    expect(replies[0].error.code).toBe('bad_request');
    expect(vi.mocked(runBdJsonProjected)).not.toHaveBeenCalled();
  });
});

test('does not export the retired cleanup diagnosis websocket handler', () => {
  expect(
    /** @type {any} */ (handlers).handleWorkerCleanupDiagnose
  ).toBeUndefined();
});

test('forwards lane_occupied from manual merge placement', async () => {
  state.merge_reason = 'lane_occupied';
  const row = /** @type {any} */ (
    MUTATIONS.find((entry) => entry.action === 'worker-merge-queue-add')
  );

  const { replies } = await dispatch(row, row.payload);

  expect(replies[0].payload).toMatchObject({
    applied: false,
    conflict: false,
    reason: 'lane_occupied'
  });
});

test('forwards shelved from manual merge placement', async () => {
  state.merge_reason = 'shelved';
  const row = /** @type {any} */ (
    MUTATIONS.find((entry) => entry.action === 'worker-merge-queue-add')
  );

  const { replies } = await dispatch(row, row.payload);

  expect(replies[0].payload).toMatchObject({
    applied: false,
    conflict: false,
    reason: 'shelved'
  });
});

describe.each([
  {
    action: 'worker-attempt-stop',
    run: handlers.handleWorkerAttemptStop,
    payload: { attempt_id: 'a1' }
  },
  {
    action: 'worker-pr-discard',
    run: handlers.handleWorkerPrDiscard,
    payload: { bead_id: 'UI-1', expected_revision: 0 }
  }
])('$action retired action', (row) => {
  test('returns action_retired without workspace mutation', async () => {
    const { keys, replies } = await dispatch(row, {
      ...row.payload,
      root_dir: WS_TARGET
    });

    expect(keys).toEqual([]);
    expect(replies).toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'action_retired' })
      })
    ]);
  });
});
