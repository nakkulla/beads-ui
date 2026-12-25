import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { __setPlacementServiceForTest } from '../placement/service.js';
import * as workerAttach from '../worker/attach.js';
import { createQueueStore } from '../worker/queue-store.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import { setConnWorkspace } from './context.js';
import * as handlers from './worker-handlers.js';

// A replan reads its prerequisites before it writes. Nothing is known here.
vi.mock('../bd.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  runBdJsonProjected: async () => ({ ok: false })
}));

/** @type {string} */
let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-ws-'));
  getWorkerRuntime().queueStore = createQueueStore({
    filePathFor: () => path.join(root, 'queue.json')
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  __setPlacementServiceForTest(null);
  __resetWorkerRuntimeForTest();
  removeTempDir(root);
});

/**
 * @param {typeof handlers.handleWorkerQueuePlace} handler
 * @param {import('../../app/protocol.js').RequestEnvelope['type']} type
 * @param {any} payload
 */
async function send(handler, type, payload) {
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: root, db_path: path.join(root, 'db') });
  await handler(socket, { type, id: 'test', payload });
  return JSON.parse(socket.send.mock.calls[0][0]);
}

test('saves a strategy on an empty queue and rejects a concurrently stale change', async () => {
  const handler = handlers.handleWorkerQueueSetPlacementStrategy;
  const type = 'worker-queue-set-placement-strategy';

  const first = await send(handler, type, {
    expected_revision: 0,
    placement_strategy: 'conservative'
  });
  const stale = await send(handler, type, {
    expected_revision: 0,
    placement_strategy: 'aggressive'
  });

  expect(first.payload).toMatchObject({
    applied: true,
    queue: { revision: 1, placement_strategy: 'conservative', queue: [] }
  });
  expect(stale.payload).toMatchObject({
    applied: false,
    conflict: true,
    queue: { revision: 1, placement_strategy: 'conservative' }
  });
});

test('rejects an unsupported strategy without changing the queue', async () => {
  const reply = await send(
    handlers.handleWorkerQueueSetPlacementStrategy,
    'worker-queue-set-placement-strategy',
    { expected_revision: 0, placement_strategy: 'other' }
  );

  expect(reply.error.code).toBe('bad_request');
  expect(getWorkerRuntime().queueStore.snapshot(root).revision).toBe(0);
});

test.each(/** @type {const} */ (['append', 'replan']))(
  'rechecks the selected strategy before committing %s',
  async (mode) => {
    const ids = ['A', 'B'];
    const runtime = getWorkerRuntime();
    const before = runtime.queueStore.snapshot(root);
    vi.spyOn(runtime.runnableCache, 'runnablePeek').mockReturnValue(
      /** @type {any} */ (
        ids.map((bead_id) => ({
          bead_id,
          route: 'quick_fix',
          has_description: true,
          blocked_by: []
        }))
      )
    );
    vi.spyOn(workerAttach, 'tickWorkerQueue').mockResolvedValue(undefined);
    vi.spyOn(workerAttach, 'checkWorkerQueueAdmission').mockResolvedValue({
      ok: true
    });
    __setPlacementServiceForTest(
      /** @type {any} */ ({
        onFilled: vi.fn(),
        project: () => ({
          placement_status: { A: { state: 'ready' }, B: { state: 'ready' } },
          placement_relations: {
            'A|B': {
              a: 'A',
              b: 'B',
              source: 'jev',
              jev_choice: 'merge_only',
              confidence: 0.95,
              relation: 'merge_only',
              overlap: ['a.js'],
              shared_files: ['a.js']
            }
          }
        })
      })
    );
    const preview = {
      chosen: ids,
      display_order: ids,
      placement_strategy: 'conservative'
    };
    const layout = Object.fromEntries(
      before.serial_lanes.map(({ id }) => [id, id === 's1' ? ids : []])
    );

    const result =
      mode === 'append'
        ? await send(
            handlers.handleWorkerQueuePlaceBundle,
            'worker-queue-place-bundle',
            {
              expected_revision: 0,
              lane: 's1',
              binds: [],
              steps: ids.map((bead_id, index) => ({ bead_id, index })),
              append_preview: preview
            }
          )
        : await send(handlers.handleWorkerQueueReplan, 'worker-queue-replan', {
            ...preview,
            expected_revision: 0,
            pins: {},
            unchecked: [],
            layout: { parallel: [], ...layout }
          });

    expect(result.payload).toMatchObject({
      applied: true,
      queue: {
        placement_strategy: 'conservative',
        serial_lanes: expect.arrayContaining([
          expect.objectContaining({
            id: 's1',
            entries: [
              expect.objectContaining({ bead_id: 'A' }),
              expect.objectContaining({ bead_id: 'B' })
            ]
          })
        ])
      }
    });
  }
);
