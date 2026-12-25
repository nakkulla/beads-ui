import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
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
