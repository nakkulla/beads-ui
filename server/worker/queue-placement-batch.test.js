import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { waitingLayout } from '../../app/utils/placement/compute.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { __setPlacementServiceForTest } from '../placement/service.js';
import * as registry from '../registry-watcher.js';
import * as attach from './attach.js';
import { placementBatchRequest } from './queue-placement-batch.js';
import { createQueueStore } from './queue-store.js';
import { __resetWorkerRuntimeForTest, getWorkerRuntime } from './runtime.js';

// Each unit reads its prerequisites before it writes. Nothing is known here.
vi.mock('../bd.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  runBdJsonProjected: async () => ({ ok: false })
}));

const ATTEMPT_MS = 30000;
/** @type {string} */
let root;
/** @type {ReturnType<typeof createQueueStore>} */
let store;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-check-'));
  store = createQueueStore({
    filePathFor: () => path.join(root, 'queue.json')
  });
  getWorkerRuntime().queueStore = store;
  vi.spyOn(registry, 'getAvailableWorkspaces').mockReturnValue([
    { path: root, database: 'test', pid: 0, version: '1' }
  ]);
  vi.spyOn(attach, 'tickWorkerQueue').mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __setPlacementServiceForTest(null);
  __resetWorkerRuntimeForTest();
  removeTempDir(root);
});

/** @param {string[]} ids */
function submit(ids) {
  const input = {
    version: 1,
    root_dir: root,
    batch_id: crypto.randomUUID(),
    issued_at: Date.now(),
    expected_revision: store.snapshot(root).revision,
    mode: 'append',
    placement_strategy: 'aggressive',
    saved_strategy: 'aggressive',
    groups: [{ ids, preview_lane: 'parallel' }]
  };
  placementBatchRequest(root, input, true);
  return input;
}

/** @param {{batch_id:string,issued_at:number}} input */
function items({ batch_id, issued_at }) {
  const reply = /** @type {any} */ (
    placementBatchRequest(
      root,
      { version: 1, root_dir: root, batch_id, issued_at },
      false
    )
  );
  return reply.state === 'done' ? reply.items : null;
}

/**
 * Admission reads that stay open until the test settles them.
 *
 * @param {string[]} slow
 */
function slowAdmission(slow) {
  /** @type {Record<string,(value:any)=>void>} */
  const settle = {};
  const check = vi
    .spyOn(attach, 'checkWorkerQueueAdmission')
    .mockImplementation((_, id) =>
      slow.includes(id)
        ? new Promise((resolve) => {
            settle[id] = resolve;
          })
        : Promise.resolve({ ok: true, issue: { id, status: 'open' } })
    );
  return { check, settle };
}

test('places a bead whose admission read outlives the first attempt', async () => {
  const { check, settle } = slowAdmission(['A']);
  const input = submit(['A']);

  await vi.advanceTimersByTimeAsync(ATTEMPT_MS + 1000);
  settle.A({ ok: true, issue: { id: 'A', status: 'open' } });
  await vi.waitFor(() => expect(items(input)).not.toBeNull());

  expect(items(input)).toMatchObject([{ id: 'A', state: 'placed' }]);
  expect(check).toHaveBeenCalledTimes(1);
});

test('names the timed out bead on each rejected item of its group', async () => {
  const { check } = slowAdmission(['A', 'B']);
  const input = submit(['A', 'B', 'C']);

  await vi.advanceTimersByTimeAsync(3 * ATTEMPT_MS + 1000);
  await vi.waitFor(() => expect(items(input)).not.toBeNull());

  expect(items(input)).toEqual([
    { id: 'A', state: 'rejected', reason: 'check_timeout' },
    { id: 'B', state: 'rejected', reason: 'check_timeout' },
    { id: 'C', state: 'rejected', reason: 'A · check_timeout' }
  ]);
  expect(check).toHaveBeenCalledTimes(3);
});

test('names the declined bead rather than a slower one as the cause', async () => {
  const { check } = slowAdmission(['A']);
  check.mockImplementationOnce(() => new Promise(() => {}));
  check.mockResolvedValueOnce({ ok: false, reason: 'plan_missing' });
  const input = submit(['A', 'B', 'C']);

  await vi.advanceTimersByTimeAsync(ATTEMPT_MS + 1000);
  await vi.waitFor(() => expect(items(input)).not.toBeNull());

  expect(items(input)).toEqual([
    { id: 'A', state: 'rejected', reason: 'check_timeout' },
    { id: 'B', state: 'rejected', reason: 'plan_missing' },
    { id: 'C', state: 'rejected', reason: 'B · plan_missing' }
  ]);
});

/**
 * Submit an automatic replan. Lanes the layout leaves out are empty.
 *
 * @param {{chosen:string[],layout:Record<string,string[]>,unchecked?:string[],placement_strategy?:string}} selection
 */
function submitReplan({ chosen, layout, unchecked = [], placement_strategy }) {
  const queue = store.snapshot(root);
  const input = {
    version: 1,
    root_dir: root,
    batch_id: crypto.randomUUID(),
    issued_at: Date.now(),
    expected_revision: queue.revision,
    mode: 'replan',
    placement_strategy: placement_strategy || 'aggressive',
    saved_strategy: 'aggressive',
    chosen,
    unchecked,
    display_order: [...chosen, ...unchecked].sort(),
    layout: {
      parallel: [],
      ...Object.fromEntries(queue.serial_lanes.map((lane) => [lane.id, []])),
      ...layout
    },
    pins: {}
  };
  placementBatchRequest(root, input, true);
  return input;
}

/**
 * Admission reads that decline the named beads and pass every other one.
 *
 * @param {Record<string,any>} declined
 */
function declineAdmission(declined) {
  return vi
    .spyOn(attach, 'checkWorkerQueueAdmission')
    .mockImplementation(async (_, id) =>
      Object.hasOwn(declined, id)
        ? { ok: false, reason: declined[id] }
        : { ok: true, issue: { id, status: 'open' } }
    );
}

/**
 * A judged workspace. A conflicting pair belongs in one serial lane, so the
 * planner moves a waiting row of such a pair unless something holds it.
 *
 * @param {string[]} ids
 * @param {[string,string]} conflict
 */
function judge(ids, [a, b]) {
  const ready = Object.fromEntries(ids.map((id) => [id, { state: 'ready' }]));
  __setPlacementServiceForTest(
    /** @type {any} */ ({
      onFilled: vi.fn(),
      project: () => ({
        placement_status: ready,
        placement_waiting_status: ready,
        placement_relations: {
          [a + '|' + b]: {
            a,
            b,
            source: 'jev',
            jev_choice: 'conflict',
            confidence: 0.95,
            relation: 'conflict'
          }
        }
      })
    })
  );
}

/** @param {string} bead_id */
function wait(bead_id) {
  store.place(root, {
    bead_id,
    expected_revision: store.snapshot(root).revision
  });
}

/** @param {{batch_id:string,issued_at:number}} input */
async function settled(input) {
  await vi.waitFor(() => expect(items(input)).not.toBeNull());
  return items(input);
}

test('leaves only the declined bead out of a replan', async () => {
  declineAdmission({ B: 'plan_missing' });

  const input = submitReplan({
    chosen: ['A', 'B', 'C'],
    layout: { parallel: ['A', 'B', 'C'] },
    placement_strategy: 'conservative'
  });

  expect(await settled(input)).toMatchObject([
    { id: 'A', state: 'placed', position: { lane: 'parallel', index: 0 } },
    { id: 'B', state: 'rejected', reason: 'plan_missing' },
    { id: 'C', state: 'placed', position: { lane: 'parallel', index: 1 } }
  ]);
  expect(store.snapshot(root)).toMatchObject({
    revision: input.expected_revision + 1,
    placement_strategy: 'conservative',
    queue: [{ bead_id: 'A' }, { bead_id: 'C' }]
  });
});

test('seats the rest as if the declined bead had been unchecked', async () => {
  judge(['A', 'B', 'C'], ['A', 'B']);
  declineAdmission({ A: 'plan_missing' });
  await settled(
    submitReplan({
      chosen: ['A', 'B', 'C'],
      layout: { parallel: ['C'], s1: ['A', 'B'] }
    })
  );
  const declined = waitingLayout(store.snapshot(root));
  store = createQueueStore({
    filePathFor: () => path.join(root, 'unchecked.json')
  });
  getWorkerRuntime().queueStore = store;

  await settled(
    submitReplan({
      chosen: ['B', 'C'],
      unchecked: ['A'],
      layout: { parallel: ['C'], s1: ['B'] }
    })
  );

  expect(declined).toMatchObject({ parallel: ['C'], s1: ['B'] });
  expect(declined).toEqual(waitingLayout(store.snapshot(root)));
});

test('leaves out a bead whose admission read times out in every attempt', async () => {
  slowAdmission(['A']);
  const input = submitReplan({
    chosen: ['A', 'B'],
    layout: { parallel: ['A', 'B'] }
  });

  await vi.advanceTimersByTimeAsync(3 * ATTEMPT_MS + 1000);

  expect(await settled(input)).toMatchObject([
    { id: 'A', state: 'rejected', reason: 'check_timeout' },
    { id: 'B', state: 'placed', position: { lane: 'parallel', index: 0 } }
  ]);
});

test('reads a failed lookup again although another bead was declined', async () => {
  /** @type {Record<string,string>} */
  const declined = { A: 'plan_missing', B: 'gh_unavailable' };
  const check = declineAdmission(declined);
  const passing = check.getMockImplementation();
  check.mockImplementation(async (...args) => {
    const reply = await /** @type {any} */ (passing)(...args);
    if (args[1] === 'B') {
      delete declined.B;
    }
    return reply;
  });

  const input = submitReplan({
    chosen: ['A', 'B'],
    layout: { parallel: ['A', 'B'] }
  });

  expect(await settled(input)).toMatchObject([
    { id: 'A', state: 'rejected', reason: 'plan_missing' },
    { id: 'B', state: 'placed' }
  ]);
  expect(check.mock.calls.filter(([, id]) => id === 'B')).toHaveLength(2);
});

test('keeps a declined waiting bead in its seat', async () => {
  wait('W');
  judge(['A', 'W'], ['A', 'W']);
  declineAdmission({ W: 'plan_missing' });

  const input = submitReplan({ chosen: ['A'], layout: { s1: ['A', 'W'] } });

  expect(await settled(input)).toMatchObject([
    { id: 'A', state: 'placed' },
    { id: 'W', state: 'rejected', reason: 'plan_missing' }
  ]);
  expect(store.snapshot(root).queue[0].bead_id).toBe('W');
});

test('changes nothing when every bead to place was declined', async () => {
  wait('V');
  declineAdmission({ A: 'plan_missing' });

  const input = submitReplan({
    chosen: ['A'],
    layout: { parallel: ['V', 'A'] },
    placement_strategy: 'conservative'
  });

  expect(await settled(input)).toMatchObject([
    { id: 'V', state: 'unchanged', position: { lane: 'parallel', index: 0 } },
    { id: 'A', state: 'rejected', reason: 'plan_missing' }
  ]);
  expect(store.snapshot(root)).toMatchObject({
    revision: input.expected_revision,
    placement_strategy: 'aggressive',
    queue: [{ bead_id: 'V' }]
  });
});

test('holds a waiting bead the preview did not move', async () => {
  wait('V');
  judge(['A', 'B', 'V'], ['A', 'V']);
  const check = declineAdmission({ B: 'plan_missing' });

  const input = submitReplan({
    chosen: ['A', 'B'],
    layout: { parallel: ['V', 'A', 'B'] }
  });

  expect(await settled(input)).toMatchObject([
    { id: 'V', state: 'unchanged', position: { lane: 'parallel', index: 0 } },
    { id: 'A', state: 'placed' },
    { id: 'B', state: 'rejected' }
  ]);
  expect(check.mock.calls.map(([, id]) => id)).not.toContain('V');
});

test.each([
  {
    why: 'awaits the user',
    admission: {
      ok: true,
      issue: { id: 'B', status: 'open', metadata: { awaiting_user: 'q' } }
    },
    reason: 'not_eligible'
  },
  {
    why: 'is not confirmed as an open issue',
    admission: { ok: true },
    reason: 'issue_not_open'
  }
])('leaves out a new bead that $why', async ({ admission, reason }) => {
  declineAdmission({}).mockImplementation(async (_, id) =>
    id === 'B'
      ? /** @type {any} */ (admission)
      : { ok: true, issue: { id, status: 'open' } }
  );

  const input = submitReplan({
    chosen: ['A', 'B'],
    layout: { parallel: ['A', 'B'] }
  });

  expect(await settled(input)).toMatchObject([
    { id: 'A', state: 'placed' },
    { id: 'B', state: 'rejected', reason }
  ]);
});

test('saves a strategy change that moves no bead', async () => {
  wait('V');
  declineAdmission({});

  const input = submitReplan({
    chosen: [],
    layout: { parallel: ['V'] },
    placement_strategy: 'conservative'
  });

  expect(await settled(input)).toMatchObject([{ id: 'V', state: 'unchanged' }]);
  expect(store.snapshot(root).placement_strategy).toBe('conservative');
});
