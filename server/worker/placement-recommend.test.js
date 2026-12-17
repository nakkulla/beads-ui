import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { computePlacement } from '../../app/utils/placement/compute.js';
import { __setPlacementServiceForTest } from '../placement/service.js';
import { placementPairKey } from '../placement/wire.js';
import { requestWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
import { runnableScanSubscriberCount } from '../ws/monitor-handlers.js';
import { decorateQueue } from '../ws/worker-handlers.js';
import {
  automaticPlan,
  createRecommendDemand,
  mergeTargetStatuses,
  recommendPlacement
} from './placement-recommend.js';
import { __resetWorkerRuntimeForTest, getWorkerRuntime } from './runtime.js';

vi.mock('../workspace-snapshot-runtime.js', async (importOriginal) => ({
  ...(await importOriginal()),
  requestWorkspaceSnapshot: vi.fn()
}));

const WORKSPACE = '/tmp/recommend-test-workspace';
const READY = /** @type {const} */ ({ state: 'ready' });
const FIXED = /** @type {const} */ ({ state: 'fixed_only' });
const ALONE = /** @type {const} */ ({ state: 'no_counterpart' });
const PENDING = /** @type {const} */ ({ state: 'pending', reason: 'judging' });
const UNAVAILABLE = /** @type {const} */ ({
  state: 'unavailable',
  reason: 'key_missing'
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(requestWorkspaceSnapshot).mockReset();
  vi.mocked(requestWorkspaceSnapshot).mockResolvedValue(
    /** @type {any} */ ({ ok: false })
  );
});

afterEach(async () => {
  await vi.advanceTimersByTimeAsync(120_000);
  vi.useRealTimers();
  __setPlacementServiceForTest(null);
  __resetWorkerRuntimeForTest();
});

/**
 * @param {import('../placement/wire.js').PlacementWire['placement_status']} placement_status
 * @param {import('../placement/wire.js').PlacementWire['placement_relations']} [placement_relations]
 */
function projectStatuses(placement_status, placement_relations = {}) {
  const project = vi.fn(() => ({
    placement_status,
    placement_relations,
    placement_progress: { done: 0, total: 0 }
  }));
  __setPlacementServiceForTest(
    /** @type {any} */ ({ onFilled: vi.fn(), project })
  );
  return project;
}

test.each([
  [[PENDING, UNAVAILABLE], UNAVAILABLE],
  [[READY, PENDING], PENDING],
  [[ALONE, ALONE], ALONE],
  [[FIXED, ALONE], FIXED],
  [[FIXED, READY], READY]
])('merges target statuses %j', (statuses, expected) => {
  const merged = mergeTargetStatuses(statuses);

  expect(merged).toEqual(expected);
});

test('extends one workspace demand without resetting the fill cutoff', async () => {
  const onExpire = vi.fn();
  const demand = createRecommendDemand(onExpire);
  const first = demand.renew(WORKSPACE);
  await vi.advanceTimersByTimeAsync(110_000);

  const renewed = demand.renew(WORKSPACE);
  await vi.advanceTimersByTimeAsync(119_999);

  expect(renewed).toEqual({ created: false, started_at: first.started_at });
  expect(demand.has(WORKSPACE)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(demand.count()).toBe(0);
  expect(onExpire).toHaveBeenCalledTimes(1);
});

test('starts observing after a REST-only candidate fill and releases demand on expiry', async () => {
  const project = projectStatuses({});
  const cache = getWorkerRuntime().runnableCache;
  const release = vi.spyOn(cache, 'releaseObservationsIfIdle');
  const before = runnableScanSubscriberCount();
  vi.mocked(requestWorkspaceSnapshot).mockResolvedValue(
    /** @type {any} */ ({
      ok: true,
      stale: false,
      snapshot: { generation: 1, all: [] }
    })
  );

  recommendPlacement(WORKSPACE, ['UI-a']);
  project.mockClear();
  await vi.advanceTimersByTimeAsync(0);

  expect(runnableScanSubscriberCount()).toBe(before + 1);
  expect(cache.fillState(WORKSPACE).filled_at).toBe(Date.now());
  expect(project).toHaveBeenLastCalledWith(WORKSPACE, expect.any(Object), {
    observe: true
  });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runnableScanSubscriberCount()).toBe(before);
  expect(release).toHaveBeenCalledTimes(1);
  decorateQueue(WORKSPACE, getWorkerRuntime().queueStore.snapshot(WORKSPACE));
  expect(project).toHaveBeenLastCalledWith(WORKSPACE, expect.any(Object), {
    observe: false
  });
});

test('reuses an in-flight scan on subsequent recommendation requests', () => {
  projectStatuses({});
  const refresh = vi.spyOn(getWorkerRuntime().runnableCache, 'refresh');

  recommendPlacement(WORKSPACE, ['UI-a']);
  recommendPlacement(WORKSPACE, ['UI-a']);

  expect(refresh).toHaveBeenCalledTimes(1);
  expect(vi.mocked(requestWorkspaceSnapshot).mock.calls).toEqual([
    [WORKSPACE, 'recommend'],
    [WORKSPACE, 'monitor-runnable']
  ]);
});

test('refreshes an expired candidate record within the same demand', async () => {
  projectStatuses({});
  const cache = getWorkerRuntime().runnableCache;
  const refresh = vi.spyOn(cache, 'refresh');
  vi.mocked(requestWorkspaceSnapshot).mockResolvedValue(
    /** @type {any} */ ({
      ok: true,
      stale: false,
      snapshot: { generation: 1, all: [] }
    })
  );
  recommendPlacement(WORKSPACE, ['UI-a']);
  await vi.advanceTimersByTimeAsync(0);

  recommendPlacement(WORKSPACE, ['UI-a']);
  const calls_while_fresh = refresh.mock.calls.length;
  cache.invalidate(WORKSPACE);
  recommendPlacement(WORKSPACE, ['UI-a']);

  expect(calls_while_fresh).toBe(1);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test.each([
  [
    { filled_at: 500, in_flight: true },
    { state: 'pending', reason: 'candidates_loading' }
  ],
  [
    { filled_at: 499, in_flight: false },
    { state: 'pending', reason: 'candidates_loading' }
  ],
  [{ filled_at: 500, in_flight: false }, { state: 'not_candidate' }]
])('classifies a missing target with fill state %j', (fill_state, expected) => {
  projectStatuses({});
  vi.setSystemTime(500);
  vi.spyOn(getWorkerRuntime().runnableCache, 'fillState').mockReturnValue(
    fill_state
  );

  const result = recommendPlacement(WORKSPACE, ['UI-a']);

  expect(result).toMatchObject(expected);
  expect(result).not.toHaveProperty('request');
});

test('drops a placed target from a mixed recommendation', () => {
  projectStatuses({ 'UI-b': READY });
  const store = getWorkerRuntime().queueStore;
  const queue = store.snapshot(WORKSPACE);
  vi.spyOn(store, 'snapshot').mockReturnValue({
    ...queue,
    revision: 7,
    queue: [{ bead_id: 'UI-a', added_at: 1 }]
  });

  const result = recommendPlacement(WORKSPACE, ['UI-a', 'UI-b']);

  expect(result).toMatchObject({
    revision: 7,
    state: 'ready',
    request: {
      endpoint: '/place',
      body: { bead_id: 'UI-b', expected_revision: 7 }
    }
  });
});

/**
 * @param {string} a
 * @param {string} b
 * @returns {import('../placement/wire.js').PlacementRelation}
 */
function conflict(a, b) {
  return {
    a,
    b,
    relation: 'conflict',
    source: 'fixed',
    basis: 'file',
    confidence: null,
    jev_choice: null,
    judged_at: null
  };
}

test('reports only actual parallel overlap of the returned request with existing work', () => {
  const overlap = /** @type {const} */ ({
    relation: 'merge_only',
    source: 'jev',
    jev_choice: 'merge_only',
    confidence: 0.8,
    judged_at: 5
  });
  projectStatuses(
    { A: READY, B: READY },
    {
      'A|P': { ...overlap, a: 'A', b: 'P' },
      'A|B': { ...overlap, a: 'A', b: 'B', overlap: ['later.js'] },
      'B|P': { ...overlap, a: 'B', b: 'P', overlap: ['other.js'] }
    }
  );
  const store = getWorkerRuntime().queueStore;
  const queue = {
    ...store.snapshot(WORKSPACE),
    serial_lanes: [{ id: 's1', entries: [{ bead_id: 'P', added_at: 1 }] }]
  };
  const snapshot = vi
    .spyOn(store, 'snapshot')
    .mockReturnValue(/** @type {any} */ (queue));

  const result = recommendPlacement(WORKSPACE, ['A', 'B']);
  snapshot.mockReturnValue(
    /** @type {any} */ ({ ...queue, placement_strategy: 'conservative' })
  );
  const safe = recommendPlacement(WORKSPACE, ['A']);

  expect(result).toMatchObject({
    placement_strategy: 'aggressive',
    merge_risks: [{ a: 'A', b: 'P', paths: [] }],
    request: { body: { bead_id: 'A', lane: 'parallel' } }
  });
  expect(safe).toMatchObject({
    placement_strategy: 'conservative',
    merge_risks: [],
    request: { body: { bead_id: 'A', lane: 's1' } }
  });
});

test('checks lane growth only for the first bundle that will be sent', () => {
  projectStatuses(
    { 'UI-a': READY, 'UI-b': READY },
    {
      [placementPairKey('UI-b', 'UI-p')]: conflict('UI-b', 'UI-p')
    }
  );
  const store = getWorkerRuntime().queueStore;
  vi.spyOn(store, 'snapshot').mockReturnValue({
    ...store.snapshot(WORKSPACE),
    serial_lane_count: 0,
    serial_lanes: [],
    queue: [{ bead_id: 'UI-p', added_at: 1 }]
  });

  const result = recommendPlacement(WORKSPACE, ['UI-a', 'UI-b']);

  expect(result).toMatchObject({
    state: 'ready',
    request: { body: { bead_id: 'UI-a' } }
  });
});

test('keeps the approved target at the parallel tail when projection fails', () => {
  const project = projectStatuses({});
  project.mockImplementation(() => {
    throw new Error('projection failed');
  });
  const snapshot = getWorkerRuntime().queueStore.snapshot(WORKSPACE);

  const plan = automaticPlan(WORKSPACE, snapshot, ['UI-a']);

  expect(plan.order).toMatchObject([
    { id: 'UI-a', lane: 'parallel', fallback: 'recommend_failed' }
  ]);
});

test('returns an unavailable result if projecting the recommendation throws', () => {
  const project = projectStatuses({});
  project.mockImplementation(() => {
    throw new Error('projection failed');
  });

  const result = recommendPlacement(WORKSPACE, ['UI-a']);

  expect(result).toEqual({
    ok: true,
    revision: 0,
    state: 'unavailable',
    reason: 'recommend_failed'
  });
});

test('recommends the next candidate when the others would need a running occupant bound', () => {
  projectStatuses(
    { 'UI-a': FIXED, 'UI-b': FIXED, 'UI-c': READY },
    {
      'UI-a|UI-r1': conflict('UI-a', 'UI-r1'),
      'UI-a|UI-r2': conflict('UI-a', 'UI-r2'),
      'UI-b|UI-r1': conflict('UI-b', 'UI-r1'),
      'UI-b|UI-r2': conflict('UI-b', 'UI-r2')
    }
  );
  const store = getWorkerRuntime().queueStore;
  vi.spyOn(store, 'snapshot').mockReturnValue({
    ...store.snapshot(WORKSPACE),
    attempts: /** @type {any} */ ({
      r1: { attempt_id: 'r1', bead_id: 'UI-r1', status: 'running' },
      r2: { attempt_id: 'r2', bead_id: 'UI-r2', status: 'running' }
    })
  });

  const result = recommendPlacement(WORKSPACE, ['UI-a', 'UI-b', 'UI-c']);

  expect(result).toMatchObject({
    request: { endpoint: '/place', body: { bead_id: 'UI-c' } }
  });
  expect(result).not.toHaveProperty('warnings');
});

test('reserves conflict slots for a human preview while automatic recommendation stays unavailable', () => {
  const ids = ['UI-a', 'UI-b'];
  const relations = Object.fromEntries([
    [placementPairKey('UI-a', 'UI-b'), conflict('UI-a', 'UI-b')],
    ...ids.map((id) => [placementPairKey(id, 'UI-r'), conflict(id, 'UI-r')])
  ]);
  projectStatuses({ 'UI-a': FIXED, 'UI-b': FIXED }, relations);
  const store = getWorkerRuntime().queueStore;
  const queue = {
    ...store.snapshot(WORKSPACE),
    serial_lane_count: 2,
    serial_lanes: [
      { id: 's1', entries: [{ bead_id: 'UI-s', added_at: 1 }] },
      { id: 's2', entries: [] }
    ],
    pr_wait: [{ bead_id: 'UI-r', added_at: 1 }]
  };
  vi.spyOn(store, 'snapshot').mockReturnValue(/** @type {any} */ (queue));

  const preview = computePlacement({
    queue: decorateQueue(WORKSPACE, queue),
    relations,
    display_order: ids,
    chosen: ids
  });
  const automatic = recommendPlacement(WORKSPACE, ids);

  expect(preview.layout.s2).toEqual(ids);
  expect(automatic).toMatchObject({
    state: 'unavailable',
    reason: 'no_placeable_candidate'
  });
  expect(automatic).not.toHaveProperty('request');
});
