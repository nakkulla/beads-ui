import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  createJevClient,
  createJevKeySource
} from '../placement/jev-client.js';
import { issueMaterial } from '../placement/material.js';
import { createPairCache } from '../placement/pair-cache.js';
import {
  __setPlacementServiceForTest,
  createPlacementService
} from '../placement/service.js';
import * as workerAttach from '../worker/attach.js';
import { placeBundleInQueue } from '../worker/queue-place-bundle.js';
import { createQueueStore } from '../worker/queue-store.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import {
  __resetWorkspaceSnapshotRuntimeForTest,
  __setWorkspaceSnapshotCoordinatorFactoryForTest,
  requestWorkspaceSnapshot
} from '../workspace-snapshot-runtime.js';
import { setConnWorkspace } from './context.js';
import {
  decorateQueue,
  handleWorkerPlacementRejudge,
  handleWorkerQueuePlace,
  handleWorkerQueuePlaceBundle,
  handleWorkerQueueReplan
} from './worker-handlers.js';

vi.mock('../bd.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return { ...actual, runBdJsonProjected: vi.fn() };
});

const WS = '/tmp/example-workspace/project-placement';
const SECRET_BODY = '공개하지 않는 본문';

/** @type {string} */
let dir;
/** @type {ReturnType<typeof createPairCache>|null} */
let installed_cache = null;
/** @type {ReturnType<typeof createQueueStore>|null} */
let original_store = null;

/**
 * @param {string} id
 */
function issueRow(id) {
  return {
    id,
    title: `${id} 제목`,
    issue_type: 'task',
    status: 'open',
    description: `${SECRET_BODY} ${id}`,
    metadata: { route: 'quick_fix' },
    updated_at: 1,
    closed_at: null
  };
}

/**
 * Seed this workspace's snapshot with `ids` as `id_index` rows.
 *
 * @param {string[]} ids
 * @param {string[]} [roots]
 */
function seedSnapshot(ids, roots = [WS]) {
  const all = ids.map(issueRow);
  const snapshot = {
    generation: 1,
    all,
    id_index: new Map(all.map((row) => [row.id, row])),
    ready_explain: { ready: [], blocked: [] },
    command_mode: 'embedded-dependencies',
    command_count: 1,
    dependency_edges: [],
    blocks_out: new Map(),
    blocks_in: new Map(),
    edges_in: new Map()
  };
  __setWorkspaceSnapshotCoordinatorFactoryForTest(
    /** @type {any} */ (
      () => ({
        getSnapshot: () => snapshot,
        request: async () => ({ ok: false }),
        signalMutation: () => {},
        onFilled: () => {}
      })
    )
  );
  for (const root_dir of roots) {
    requestWorkspaceSnapshot(root_dir, 'test');
  }
}

/**
 * A placeable quick_fix 후보 row as the runnable projection carries it.
 *
 * @param {string} bead_id
 * @param {Record<string, unknown>} [overrides]
 */
function candidateRow(bead_id, overrides = {}) {
  return {
    bead_id,
    title: `${bead_id} 제목`,
    route: 'quick_fix',
    spec_state: 'n/a',
    has_description: true,
    awaiting_user: false,
    worker_ineligible: false,
    blocked_by: [],
    ...overrides
  };
}

/**
 * @param {Array<Record<string, unknown>>} rows
 */
function mockCandidates(rows) {
  vi.spyOn(getWorkerRuntime().runnableCache, 'runnablePeek').mockReturnValue(
    /** @type {any} */ (rows)
  );
}

/**
 * A queue with `waiting` in the parallel lane.
 *
 * @param {string[]} waiting
 * @returns {Record<string, unknown>}
 */
function queueWith(waiting) {
  return {
    revision: 1,
    auto_advance: false,
    auto_merge: false,
    queue: waiting.map((bead_id) => ({ bead_id, added_at: 1 })),
    serial_lanes: [{ id: 's1', entries: [] }],
    pr_wait: [],
    done: [],
    attempts: {},
    exec_defaults: {}
  };
}

/**
 * Install a placement service whose pair cache already answers `pairs`.
 *
 * @param {Array<[string, string, ('independent'|'conflict')?]>} [pairs]
 */
function installService(pairs = []) {
  const pairCache = createPairCache({ file: path.join(dir, 'cache.json') });
  pairCache.load();
  installed_cache = pairCache;
  for (const [a, b, choice = 'independent'] of pairs) {
    pairCache.set(
      a,
      b,
      /** @type {any} */ (issueMaterial(issueRow(a), '', null)).digest,
      /** @type {any} */ (issueMaterial(issueRow(b), '', null)).digest,
      { choice, confidence: 0.93, judged_at: 1_234 }
    );
  }
  const fetch = vi.fn();
  const service = createPlacementService({
    client: createJevClient({
      fetch,
      keys: createJevKeySource({
        env: { TYPESAFE_API_KEY: 'fixture-key-not-real' },
        resolveDotfilesRoot: async () => null
      })
    }),
    pairCache,
    specSections: /** @type {any} */ ({
      peek: () => ({ state: 'miss' }),
      fill: async () => {},
      onFilled: () => () => {}
    }),
    callLog: /** @type {any} */ ({ append: async () => {} })
  });
  __setPlacementServiceForTest(service);
  return { service, fetch };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-placement-wire-'));
  getWorkerRuntime().titleCache.clear();
});

afterEach(async () => {
  await installed_cache?.flush();
  installed_cache = null;
  __setPlacementServiceForTest(null);
  __resetWorkspaceSnapshotRuntimeForTest();
  if (original_store) {
    getWorkerRuntime().queueStore = original_store;
    original_store = null;
  }
  removeTempDir(dir);
  vi.restoreAllMocks();
});

describe('decorateQueue placement fields (UI-izba §4.5)', () => {
  test('omits both fields when no placement service is installed', () => {
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1')]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-2'])));

    expect(out).not.toHaveProperty('placement_relations');
    expect(out).not.toHaveProperty('placement_status');
  });

  test('ships a cached jev relation and a ready state', () => {
    installService([['UI-1', 'UI-2']]);
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1')]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-2'])));

    expect(out.placement_relations).toEqual({
      'UI-1|UI-2': {
        a: 'UI-1',
        b: 'UI-2',
        relation: 'independent',
        source: 'jev',
        confidence: 0.93,
        jev_choice: 'independent',
        judged_at: 1_234
      }
    });
    expect(out.placement_status).toEqual({
      'UI-1': { state: 'ready', done: 1, total: 1 }
    });
  });

  test('reads pending for a pair jev has not answered yet', () => {
    installService();
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1')]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-2'])));

    expect(out.placement_status['UI-1']).toEqual({
      state: 'pending',
      reason: 'judging',
      done: 0,
      total: 1
    });
  });

  test('reads fixed_only for a candidate blocked by the waiting bead', () => {
    installService();
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1', { blocked_by: ['UI-2'] })]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-2'])));

    expect(out.placement_relations['UI-1|UI-2']).toMatchObject({
      relation: 'b_first',
      source: 'fixed',
      basis: 'blocks'
    });
    expect(out.placement_status['UI-1']).toEqual({ state: 'fixed_only' });
  });

  test('reads no_counterpart for a lone candidate on an empty queue', () => {
    installService();
    seedSnapshot(['UI-1']);
    mockCandidates([candidateRow('UI-1')]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith([])));

    expect(out.placement_status).toEqual({
      'UI-1': { state: 'no_counterpart' }
    });
  });

  test('recommends only the ordinary candidate alongside unplaced hygiene checks', () => {
    installService();
    seedSnapshot(['UI-1', 'UI-2', 'UI-3']);
    mockCandidates([
      candidateRow('UI-1', { hygiene_kind: 'self_improvement_triage' }),
      candidateRow('UI-2', { hygiene_kind: 'spec_archive' }),
      candidateRow('UI-3', { hygiene_kind: '  ' })
    ]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith([])));

    expect(out.placement_status).toEqual({
      'UI-3': { state: 'no_counterpart' }
    });
  });

  test('reads pending with material_missing when the snapshot lacks the row', () => {
    installService();
    seedSnapshot(['UI-1']);
    mockCandidates([candidateRow('UI-1')]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-9'])));

    expect(out.placement_status['UI-1']).toMatchObject({
      state: 'pending',
      reason: 'material_missing'
    });
  });

  test('gives no state to a candidate that cannot be placed', () => {
    installService();
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1', { awaiting_user: true })]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-2'])));

    expect(out.placement_status).toEqual({});
  });

  test('compares a candidate with an unshelved PR 대기 entry', () => {
    installService();
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1')]);
    const queue = { ...queueWith([]), pr_wait: [{ bead_id: 'UI-2' }] };

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.placement_status['UI-1']).toMatchObject({
      state: 'pending',
      total: 1
    });
  });

  test('leaves a shelved PR 대기 entry out of the comparison', () => {
    installService();
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1')]);
    const queue = {
      ...queueWith([]),
      pr_wait: [{ bead_id: 'UI-2' }],
      merge_shelved: { 'UI-2': { at: 1 } }
    };

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.placement_relations).toEqual({});
    expect(out.placement_status).toEqual({
      'UI-1': { state: 'no_counterpart' }
    });
  });

  test('judges a worker-ineligible candidate like any other', () => {
    installService();
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1', { worker_ineligible: true })]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-2'])));

    expect(out.placement_status['UI-1']).toMatchObject({ state: 'pending' });
  });

  test('counts each pair once in the workspace progress', () => {
    installService([['UI-1', 'UI-2']]);
    seedSnapshot(['UI-1', 'UI-2', 'UI-3']);
    mockCandidates([candidateRow('UI-1'), candidateRow('UI-2')]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-3'])));

    expect(out.placement_progress).toEqual({ done: 1, total: 3 });
  });

  test('carries no issue text on the wire', () => {
    installService([['UI-1', 'UI-2']]);
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1')]);

    const out = /** @type {any} */ (decorateQueue(WS, queueWith(['UI-2'])));

    const wire = JSON.stringify([
      out.placement_relations,
      out.placement_status
    ]);
    expect(wire).not.toContain(SECRET_BODY);
    expect(wire).not.toContain('fixture-key-not-real');
  });
});

describe('decorateQueue lane_states beyond the configured count (UI-lsr4 §3.3)', () => {
  test('ships the occupancy of a lane beyond the configured count as hidden', () => {
    seedSnapshot(['UI-run']);
    mockCandidates([]);
    const queue = {
      ...queueWith([]),
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] }
      ],
      attempts: {
        'att-3': {
          attempt_id: 'att-3',
          bead_id: 'UI-run',
          status: 'running',
          serial_lane_id: 's3'
        }
      }
    };

    const out = /** @type {any} */ (decorateQueue(WS, queue));

    expect(out.lane_states.s3).toEqual({
      hidden: true,
      occupied_by: ['UI-run']
    });
    expect(out.lane_states.s1).not.toHaveProperty('hidden');
    expect(out.lane_states).not.toHaveProperty('s4');
  });
});

describe('worker-placement-rejudge', () => {
  test('replies placement_unavailable without an installed service', async () => {
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

    await handleWorkerPlacementRejudge(socket, {
      id: 'rejudge-1',
      type: 'worker-placement-rejudge',
      payload: {}
    });

    const reply = JSON.parse(socket.send.mock.calls[0][0]);
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe('placement_unavailable');
  });

  test('replies how many cached answers it dropped', async () => {
    installService([['UI-1', 'UI-2']]);
    seedSnapshot(['UI-1', 'UI-2']);
    mockCandidates([candidateRow('UI-1')]);
    decorateQueue(WS, queueWith(['UI-2']));
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

    await handleWorkerPlacementRejudge(socket, {
      id: 'rejudge-2',
      type: 'worker-placement-rejudge',
      payload: {}
    });

    const reply = JSON.parse(socket.send.mock.calls[0][0]);
    expect(reply.ok).toBe(true);
    expect(reply.payload).toMatchObject({ cleared: 1, total: 2 });
  });

  test('delivers completion separately to each requesting connection', async () => {
    const { service, fetch } = installService();
    /** @type {Array<(response: any) => void>} */
    const pending = [];
    fetch.mockImplementation(
      () => new Promise((resolve) => pending.push(resolve))
    );
    const roots = [WS, WS + '-other'];
    seedSnapshot(['A'], roots);
    mockCandidates([candidateRow('A')]);
    const sockets = roots.map((root_dir) => {
      const socket = /** @type {any} */ ({
        send: vi.fn(),
        readyState: 1
      });
      setConnWorkspace(socket, { root_dir, db_path: '/tmp/db' });
      decorateQueue(root_dir, queueWith([]));
      return socket;
    });

    for (const [index, socket] of sockets.entries()) {
      await handleWorkerPlacementRejudge(socket, {
        id: 'refresh-' + index,
        type: 'worker-placement-rejudge',
        payload: { request_id: 'progress-' + index }
      });
    }
    const frames = () =>
      sockets.map((socket) =>
        socket.send.mock.calls.map((/** @type {[string]} */ [frame]) =>
          JSON.parse(frame)
        )
      );
    expect(
      frames().map((messages) =>
        messages.map((/** @type {any} */ message) => message.type)
      )
    ).toEqual([['worker-placement-rejudge'], ['worker-placement-rejudge']]);
    expect(frames().map(([receipt]) => receipt.payload.total)).toEqual([1, 1]);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[0]({ ok: false, status: 500 });
    await vi.waitFor(() => expect(sockets[0].send).toHaveBeenCalledTimes(2));
    expect(sockets[1].send).toHaveBeenCalledTimes(1);
    pending[1]({ ok: false, status: 500 });
    await service.idle();

    expect(frames().map((messages) => messages[1])).toEqual(
      roots.map((root_dir, index) =>
        expect.objectContaining({
          type: 'worker-placement-refresh-progress',
          id: expect.not.stringMatching(/^refresh-/),
          payload: {
            root_dir,
            request_id: 'progress-' + index,
            total: 1,
            done: 1,
            failed: 1,
            changed: 0
          }
        })
      )
    );
  });
});

test('rejects a stale replan without entering the queue mutation', async () => {
  installService();
  seedSnapshot(['A']);
  mockCandidates([]);
  const store = getWorkerRuntime().queueStore;
  vi.spyOn(store, 'snapshot').mockReturnValue(
    /** @type {any} */ (queueWith(['A']))
  );
  const write = vi.spyOn(store, 'replan');
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

  await handleWorkerQueueReplan(socket, {
    id: 'stale',
    type: 'worker-queue-replan',
    payload: {
      expected_revision: 0,
      chosen: [],
      unchecked: [],
      display_order: [],
      pins: {},
      layout: { parallel: ['A'], s1: [] }
    }
  });

  expect(JSON.parse(socket.send.mock.calls[0][0]).payload).toMatchObject({
    conflict: true,
    applied: false
  });
  expect(write).not.toHaveBeenCalled();
});

/**
 * @param {'append'|'replan'} mode
 */
function conflictQueue(mode) {
  installService([
    ['A', 'R', 'conflict'],
    ['A', 'S'],
    ['A', 'B', 'conflict'],
    ['B', 'R'],
    ['B', 'S']
  ]);
  seedSnapshot(['A', 'B', 'R', 'S']);
  const runtime = getWorkerRuntime();
  original_store = runtime.queueStore;
  const queue_file = path.join(dir, 'queue.json');
  const queue = {
    ...queueWith([]),
    serial_lane_count: 2,
    serial_lanes: [
      {
        id: 's1',
        entries: mode === 'append' ? [{ bead_id: 'S', added_at: 1 }] : []
      },
      { id: 's2', entries: [] }
    ],
    pr_wait: [
      { bead_id: 'R', added_at: 1 },
      ...(mode === 'replan'
        ? [{ bead_id: 'S', added_at: 1, serial_lane_id: 's1' }]
        : [])
    ]
  };
  fs.writeFileSync(queue_file, JSON.stringify(queue));
  const store = createQueueStore({ filePathFor: () => queue_file });
  runtime.queueStore = store;
  mockCandidates([candidateRow('A'), candidateRow('B')]);
  vi.spyOn(workerAttach, 'tickWorkerQueue').mockImplementation(async () => {});
  vi.spyOn(workerAttach, 'checkWorkerQueueAdmission').mockResolvedValue({
    ok: true
  });
  return store;
}

/** @param {boolean} [ordinary_first] */
function sharedQueue(ordinary_first = false) {
  const store = conflictQueue('append');
  if (ordinary_first) {
    vi.mocked(workerAttach.checkWorkerQueueAdmission).mockResolvedValueOnce({
      ok: true,
      issue: issueRow('B')
    });
  }
  vi.mocked(workerAttach.checkWorkerQueueAdmission).mockResolvedValueOnce({
    ok: true,
    issue: issueRow('A'),
    shared: {
      group: 'group',
      index: 1,
      revision: 'current',
      work: 'A',
      base_sha: 'a'.repeat(40),
      scope: [],
      ready: true
    }
  });
  return store;
}

test.each([
  { partner: 'ordinary', ids: ['A', 'B'], binds: [], preview: true },
  { partner: 'waiting', ids: ['A', 'S'], binds: [], preview: false },
  { partner: 'bound', ids: ['A'], binds: ['R'], preview: false }
])(
  'places a shared issue with a $partner partner over WS',
  async ({ ids, binds, preview }) => {
    const store = sharedQueue();
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

    await handleWorkerQueuePlaceBundle(socket, {
      id: 'shared-append',
      type: 'worker-queue-place-bundle',
      payload: {
        expected_revision: store.snapshot(WS).revision,
        lane: 's2',
        binds,
        steps: ids.map((bead_id, index) => ({ bead_id, index })),
        ...(preview
          ? { append_preview: { chosen: ids, display_order: ids } }
          : {})
      }
    });

    expect(JSON.parse(socket.send.mock.calls[0][0]).payload).toMatchObject({
      applied: true
    });
    expect(
      store.snapshot(WS).serial_lanes[1].entries.map((entry) => entry.bead_id)
    ).toEqual(ids);
  }
);

test.each([{ ids: ['A', 'B'] }, { ids: ['B', 'A'] }])(
  'registers a mixed automatic WS bundle in selection order $ids',
  async ({ ids }) => {
    const store = sharedQueue(ids[0] === 'B');
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __setPlacementServiceForTest(null);

    await handleWorkerQueuePlaceBundle(socket, {
      id: 'mixed-auto',
      type: 'worker-queue-place-bundle',
      payload: {
        auto_position: true,
        bead_ids: ids,
        expected_revision: store.snapshot(WS).revision
      }
    });

    expect(JSON.parse(socket.send.mock.calls[0][0]).payload).toMatchObject({
      applied: true
    });
    expect(store.snapshot(WS).queue.map((entry) => entry.bead_id)).toEqual(ids);
  }
);

test('rejects a mixed bundle carrying the REST shared request', async () => {
  const store = sharedQueue();
  const before = store.snapshot(WS);

  const outcome = await placeBundleInQueue(WS, {
    lane: 's2',
    binds: [],
    steps: ['A', 'B'].map((bead_id, index) => ({ bead_id, index })),
    expected_revision: before.revision,
    shared_request: { version: 1, revision: 'current' }
  });

  expect(outcome).toMatchObject({
    applied: false,
    reason: 'shared_spec_version'
  });
  expect(store.snapshot(WS).revision).toBe(before.revision);
});

test('rechecks automatic placement after judgments disappear', async () => {
  const store = conflictQueue('append');
  const before = store.snapshot(WS);
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
  __setPlacementServiceForTest(null);

  await handleWorkerQueuePlace(socket, {
    id: 'auto',
    type: 'worker-queue-place',
    payload: {
      bead_id: 'A',
      auto_position: true,
      expected_revision: before.revision
    }
  });

  expect(
    JSON.parse(socket.send.mock.calls[0][0]).payload.positions
  ).toMatchObject([{ source: 'fallback', bead_id: 'A', lane: 'parallel' }]);
  expect(store.snapshot(WS).serial_lanes).toEqual(before.serial_lanes);
});

test('marks only the single bead selected in the UI', async () => {
  const store = conflictQueue('append');
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
  vi.spyOn(Date, 'now').mockReturnValue(123);

  await handleWorkerQueuePlace(socket, {
    id: 'single',
    type: 'worker-queue-place',
    payload: {
      bead_id: 'A',
      expected_revision: store.snapshot(WS).revision,
      request_ref: 'ignored'
    }
  });

  expect(store.snapshot(WS).request_origins).toEqual({
    A: { source: 'ui_placement', at: 123 }
  });
});

test('ignores direct HTTP request evidence in a WebSocket bundle', async () => {
  const store = conflictQueue('append');
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

  await handleWorkerQueuePlaceBundle(socket, {
    id: 'bundle',
    type: 'worker-queue-place-bundle',
    payload: {
      expected_revision: store.snapshot(WS).revision,
      lane: 's2',
      binds: [],
      steps: [{ bead_id: 'A', index: 0 }],
      request_bead_id: 'A',
      request_ref: 'ignored'
    }
  });

  expect(JSON.parse(socket.send.mock.calls[0][0]).payload.applied).toBe(true);
  expect(store.snapshot(WS).request_origins).toEqual({});
});

test.each([
  { lane: 's2', automatic: false, applied: true },
  { lane: 's1', automatic: false, applied: false },
  { lane: 's2', automatic: true, applied: false }
])(
  'rechecks a single conflict seat in $lane (automatic=$automatic) without moving incumbents',
  async ({ lane, automatic, applied }) => {
    const store = conflictQueue('append');
    const before = store.snapshot(WS);
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

    await handleWorkerQueuePlace(socket, {
      id: 'warned-single',
      type: 'worker-queue-place',
      payload: {
        expected_revision: before.revision,
        bead_id: 'A',
        lane,
        index: 0,
        append_preview: {
          chosen: ['A'],
          display_order: ['A', 'B'],
          placement_strategy: 'aggressive',
          ...(automatic ? { policy: 'automatic' } : {})
        }
      }
    });

    const after = store.snapshot(WS);
    expect(JSON.parse(socket.send.mock.calls[0][0]).payload.applied).toBe(
      applied
    );
    expect(after.revision).toBe(before.revision + Number(applied));
    expect(after.pr_wait).toEqual(before.pr_wait);
    expect(after.serial_lanes[0]).toEqual(before.serial_lanes[0]);
    expect(after.serial_lanes[1].entries.map((entry) => entry.bead_id)).toEqual(
      applied ? ['A'] : []
    );
  }
);

test.each([
  {
    chosen: ['S'],
    display_order: ['S'],
    layout: { parallel: [], s1: ['S'], s2: [] }
  },
  { layout: { parallel: ['A'], s1: [], s2: [] } },
  { layout: { parallel: ['A', 'A'], s1: ['S'], s2: [] } },
  { layout: { parallel: ['A'], s1: ['S'], s2: [], s3: [] } },
  {
    chosen: ['unknown'],
    display_order: ['unknown'],
    layout: { parallel: ['unknown'], s1: ['S'], s2: [] }
  },
  { pins: { S: { lane: 'parallel', index: 0 } } }
])(
  'rejects a forged automatic replan %j without changing a waiting seat',
  async (override) => {
    const store = conflictQueue('append');
    const before = store.snapshot(WS);
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
    __setPlacementServiceForTest(null);

    await handleWorkerQueueReplan(socket, {
      id: 'invalid',
      type: 'worker-queue-replan',
      payload: {
        expected_revision: before.revision,
        auto_position: true,
        chosen: ['A'],
        unchecked: [],
        display_order: ['A'],
        layout: { parallel: ['A'], s1: ['S'], s2: [] },
        pins: {},
        ...override
      }
    });

    expect(JSON.parse(socket.send.mock.calls[0][0]).payload.applied).toBe(
      false
    );
    expect(store.snapshot(WS)).toEqual(before);
  }
);

test('reports actual fallback seats after replan judgments disappear and orders direct prerequisites', async () => {
  const store = conflictQueue('append');
  const before = store.snapshot(WS);
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });
  __setPlacementServiceForTest(null);
  vi.mocked(workerAttach.checkWorkerQueueAdmission).mockImplementation(
    async (_root, id) => ({
      ok: true,
      issue: {
        ...issueRow(id),
        dependencies: id === 'A' ? [{ dependency_type: 'blocks', id: 'B' }] : []
      }
    })
  );

  await handleWorkerQueueReplan(socket, {
    id: 'changed',
    type: 'worker-queue-replan',
    payload: {
      expected_revision: before.revision,
      auto_position: true,
      chosen: ['A', 'B'],
      unchecked: [],
      display_order: ['A', 'B'],
      layout: { parallel: [], s1: ['S'], s2: ['A', 'B'] },
      pins: {}
    }
  });

  expect(store.snapshot(WS).queue.map((row) => row.bead_id)).toEqual([
    'B',
    'A'
  ]);
  expect(JSON.parse(socket.send.mock.calls[0][0]).payload).toMatchObject({
    applied: true,
    positions: [
      {
        bead_id: 'A',
        source: 'fallback',
        lane: 'parallel',
        index: 1,
        reason: 'placement_service_missing'
      },
      {
        bead_id: 'B',
        source: 'fallback',
        lane: 'parallel',
        index: 0,
        reason: 'placement_service_missing'
      }
    ]
  });
});

test('applies a warned replan as one queue revision', async () => {
  const store = conflictQueue('replan');
  const before = store.snapshot(WS);
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

  await handleWorkerQueueReplan(socket, {
    id: 'warned-replan',
    type: 'worker-queue-replan',
    payload: {
      expected_revision: before.revision,
      chosen: ['A', 'B'],
      unchecked: [],
      display_order: ['A', 'B'],
      pins: {},
      layout: { parallel: [], s1: [], s2: ['A', 'B'] }
    }
  });

  expect(JSON.parse(socket.send.mock.calls[0][0]).payload.applied).toBe(true);
  const after = store.snapshot(WS);
  expect(after.revision).toBe(before.revision + 1);
  expect(after.serial_lanes[1].entries.map((row) => row.bead_id)).toEqual([
    'A',
    'B'
  ]);
});

test.each([
  ['s2', true],
  ['s1', false]
])(
  'validates the warned append bundle in %s before storing it',
  async (lane, applied) => {
    const store = conflictQueue('append');
    const before = store.snapshot(WS);
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '/tmp/db' });

    await handleWorkerQueuePlaceBundle(socket, {
      id: 'warned-append',
      type: 'worker-queue-place-bundle',
      payload: {
        expected_revision: before.revision,
        lane,
        binds: [],
        steps: ['A', 'B'].map((bead_id, index) => ({ bead_id, index })),
        append_preview: { chosen: ['A', 'B'], display_order: ['A', 'B'] }
      }
    });

    expect(JSON.parse(socket.send.mock.calls[0][0]).payload.applied).toBe(
      applied
    );
    expect(
      store
        .snapshot(WS)
        .serial_lanes.map((row) => row.entries.map((entry) => entry.bead_id))
    ).toEqual([['S'], applied ? ['A', 'B'] : []]);
  }
);
