import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import * as registry from '../registry-watcher.js';
import * as attach from '../worker/attach.js';
import { createQueueStore } from '../worker/queue-store.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import { handleMessage } from './connection.js';
import * as context from './context.js';

// Each unit reads its prerequisites before it writes. Nothing is known here.
vi.mock('../bd.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  runBdJsonProjected: async () => ({ ok: false })
}));

const SUBMIT = 'worker-placement-batch';
const STATUS = SUBMIT + '-status';
/** @type {string} */
let root;
/** @type {ReturnType<typeof createQueueStore>} */
let store;
const tick = vi.fn(async () => {});
const filePathFor = () => path.join(root, 'queue.json');

function gate() {
  /** @type {(value:{ok:boolean})=>void} */
  let resolve = () => {};
  /** @type {Promise<{ok:boolean}>} */
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function restart() {
  store = createQueueStore({ filePathFor });
  getWorkerRuntime().queueStore = store;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-restart-'));
  restart();
  vi.spyOn(registry, 'getAvailableWorkspaces').mockReturnValue([
    { path: root, database: 'test', pid: 0, version: '1' }
  ]);
  vi.spyOn(attach, 'tickWorkerQueue').mockImplementation(tick.mockClear());
  vi.spyOn(attach, 'checkWorkerQueueAdmission').mockImplementation(
    async (_, id) => ({ ok: true, issue: { id, status: 'open' } })
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetWorkerRuntimeForTest();
  removeTempDir(root);
});

/** @param {string[][]} [groups] */
function request(groups = [['A'], ['B']]) {
  return {
    version: 1,
    root_dir: root,
    batch_id: crypto.randomUUID(),
    issued_at: Date.now(),
    expected_revision: store.snapshot(root).revision,
    mode: 'append',
    placement_strategy: 'aggressive',
    saved_strategy: 'aggressive',
    groups: groups.map((ids) => ({ ids, preview_lane: 'parallel' }))
  };
}

/** @param {string} type
 * @param {any} payload
 * @param {boolean} [read_only] */
async function send(type, payload, read_only = false) {
  const send = vi.fn();
  await handleMessage(
    /** @type {any} */ ({ send, read_only }),
    Buffer.from(JSON.stringify({ type, payload, id: crypto.randomUUID() }))
  );
  const reply = JSON.parse(send.mock.calls[0][0]);
  return reply.payload || reply.error;
}

/** @param {{batch_id:string,issued_at:number}} input */
function status({ batch_id, issued_at }) {
  return send(STATUS, { version: 1, root_dir: root, batch_id, issued_at });
}

/** @param {{batch_id:string,issued_at:number}} input */
async function completed(input) {
  await vi.waitFor(async () =>
    expect((await status(input)).state).toBe('done')
  );
  return status(input);
}

test('첫 응답이 사라져도 다음 선택을 넣는다', async () => {
  const input = request();
  const altered = { ...input, groups: input.groups.slice(1) };

  const [first, second] = await Promise.all([
    send(SUBMIT, input),
    send(SUBMIT, input)
  ]);

  expect(first.state).toBe('accepted');
  expect(second.batch_id).toBe(input.batch_id);
  expect((await send(SUBMIT, altered)).code).toBe('batch_conflict');
  expect((await completed(input)).items).toMatchObject([
    { id: 'A', state: 'placed' },
    { id: 'B', state: 'placed' }
  ]);
  expect(tick).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(store.snapshot(root))).not.toContain(input.batch_id);
  store.remove(root, {
    bead_id: 'A',
    expected_revision: store.snapshot(root).revision
  });
  restart();
  expect((await send(SUBMIT, input)).state).toBe('done');
  expect(store.snapshot(root).queue.map((row) => row.bead_id)).toEqual(['B']);
  expect(tick).toHaveBeenCalledTimes(2);
});

test('rejects ambiguous groups, unregistered paths, future clocks and read-only callers', async () => {
  const input = request([['A'], ['A']]);
  const good = request();

  const replies = await Promise.all([
    send(SUBMIT, input),
    send(SUBMIT, { ...good, root_dir: root + '-other' }),
    send(SUBMIT, good, true),
    send(STATUS, { ...good, root_dir: root + '-other' }),
    send(SUBMIT, { ...good, issued_at: Date.now() + 60000 })
  ]);

  expect(replies.every((reply) => reply.code)).toBe(true);
  const expired = { ...good, issued_at: good.issued_at - 86400001 };
  expect((await status(expired)).state).toBe('expired');
  expect((await send(SUBMIT, expired)).state).toBe('expired');
  expect(fs.existsSync(filePathFor())).toBe(false);
  expect(tick).not.toHaveBeenCalled();
});

test.each([{ ids: ['A', 'B'] }, { ids: ['B', 'A'] }])(
  'registers mixed shared and ordinary monitor members in order $ids',
  async ({ ids }) => {
    const input = request([ids]);
    vi.mocked(attach.checkWorkerQueueAdmission).mockImplementation(
      async (_, id) => ({
        ok: true,
        issue: { id, status: 'open' },
        ...(id === 'A'
          ? {
              shared: {
                group: 'group',
                index: 1,
                revision: 'current',
                work: 'A',
                base_sha: 'a'.repeat(40),
                scope: [],
                ready: true
              }
            }
          : {})
      })
    );

    await send(SUBMIT, input);
    const result = await completed(input);

    expect(result.items).toMatchObject(
      ids.map((id) => ({ id, state: 'placed' }))
    );
    expect(store.snapshot(root).queue.map((row) => row.bead_id)).toEqual(ids);
    expect(tick).toHaveBeenCalledTimes(1);
  }
);

test.each(['withdrawal', 'strategy'])(
  'keeps a concurrent seat from masking a %s during admission',
  async (change) => {
    const input = request([['A'], ['B', 'C']]);
    const slow = gate();
    vi.mocked(attach.checkWorkerQueueAdmission).mockImplementationOnce(
      () => slow.promise
    );
    await send(SUBMIT, input);
    await vi.waitFor(() =>
      expect(attach.checkWorkerQueueAdmission).toHaveBeenCalledTimes(3)
    );
    const revision = () => store.snapshot(root).revision;
    store.place(root, { expected_revision: revision(), bead_id: 'B' });
    store.place(root, { expected_revision: revision(), bead_id: 'unrelated' });
    const before = await status(input);

    if (change === 'withdrawal') {
      store.place(root, { expected_revision: revision(), bead_id: 'C' });
      store.remove(root, { expected_revision: revision(), bead_id: 'C' });
    } else {
      store.setPlacementStrategy(root, {
        expected_revision: revision(),
        placement_strategy: 'conservative'
      });
    }
    const observed = await status(input);
    slow.resolve({ ok: true });
    await completed(input);

    expect(before.items[2].state).toBe('processing');
    expect(observed.items.slice(1)).toMatchObject([
      { id: 'B', state: 'reused' },
      { id: 'C', state: 'rejected', reason: 'selection_changed' }
    ]);
    expect(store.snapshot(root).queue.map((row) => row.bead_id)).not.toContain(
      'C'
    );
  }
);

test('독립 항목과 거절 사유를 분리한다', async () => {
  store.place(root, { expected_revision: 0, bead_id: 'A' });
  const input = {
    ...request([['A', 'B'], ['C', 'D'], ['E']]),
    placement_strategy: 'conservative'
  };
  vi.mocked(attach.checkWorkerQueueAdmission).mockImplementation(
    async (_, id) =>
      id === 'D'
        ? { ok: false, reason: 'shared_spec_invalid' }
        : { ok: true, issue: { id, status: 'open' } }
  );

  expect((await send(SUBMIT, input)).state).toBe('accepted');
  const reply = await completed(input);

  expect(reply.items).toMatchObject([
    { id: 'A', state: 'reused' },
    { id: 'B', reason: 'bundle_changed' },
    { id: 'C', state: 'rejected' },
    { id: 'D', reason: 'shared_spec_invalid' },
    {
      id: 'E',
      state: 'placed',
      position: { lane: 'parallel', index: 1, source: 'fallback' }
    }
  ]);
  restart();
  expect(store.snapshot(root).placement_strategy).toBe('conservative');
  expect(store.snapshot(root).queue.map((row) => row.bead_id)).toEqual([
    'A',
    'E'
  ]);
  expect(tick).toHaveBeenCalledTimes(1);
});

test('rechecks a whole layout and keeps the excluded row pinned', async () => {
  store.place(root, { expected_revision: 0, bead_id: 'A' });
  const base = request();
  const input = {
    ...base,
    groups: undefined,
    mode: 'replan',
    chosen: ['B'],
    unchecked: ['A'],
    display_order: ['B'],
    layout: {
      parallel: ['A', 'B'],
      ...Object.fromEntries(
        store.snapshot(root).serial_lanes.map((lane) => [lane.id, []])
      )
    },
    pins: { A: { lane: 'parallel', index: 0 } }
  };

  const reply = await send(SUBMIT, input);

  expect(reply.state).toBe('accepted');
  expect((await completed(input)).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'B', state: 'placed' })
    ])
  );
  expect(store.snapshot(root).queue.map((row) => row.bead_id)).toEqual([
    'A',
    'B'
  ]);
  expect(tick).toHaveBeenCalledTimes(1);
});

test.each(
  /** @type {const} */ ([
    'gh_unavailable',
    'base_unresolved:git_error',
    'base_unresolved:fetch'
  ])
)(
  'registers once after two transient %s admission failures',
  async (reason) => {
    const input = request([['A']]);
    const check = vi.mocked(attach.checkWorkerQueueAdmission);
    check
      .mockResolvedValueOnce({ ok: false, reason })
      .mockResolvedValueOnce({ ok: false, reason });

    await send(SUBMIT, input);
    const reply = await completed(input);

    expect(reply.items[0]).toMatchObject({ id: 'A', state: 'placed' });
    expect(check).toHaveBeenCalledTimes(3);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(store.snapshot(root).queue.map((row) => row.bead_id)).toEqual(['A']);
  }
);

test.each(/** @type {const} */ (['bd_snapshot_failed', 'gh_unavailable']))(
  '다시 시작해도 승인과 남은 횟수를 보존한다 %s',
  async (reason) => {
    const input = request([['A']]);
    const pending = gate();
    const check = vi.mocked(attach.checkWorkerQueueAdmission);
    check
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue({ ok: false, reason });

    expect((await send(SUBMIT, input)).state).toBe('accepted');
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    restart();
    const { recoverPlacementBatches } =
      await import('../worker/queue-placement-batch.js');
    await Promise.all([
      recoverPlacementBatches(root),
      recoverPlacementBatches(root)
    ]);
    pending.resolve({ ok: true });
    const reply = await completed(input);

    expect(reply.items[0]).toMatchObject({
      state: 'rejected',
      reason
    });
    expect(check).toHaveBeenCalledTimes(3);
    expect(tick).not.toHaveBeenCalled();
  }
);

const DEFER_CASES = [
  'cancel',
  'config',
  'defer',
  'failed',
  'partial',
  'unknown',
  'refused'
];
test.each(DEFER_CASES)(
  'retains %s through a delayed admission and reload',
  async (action) => {
    const input = request();
    const slow = gate();
    vi.mocked(attach.checkWorkerQueueAdmission).mockImplementationOnce(
      () => slow.promise
    );
    let deferred = false;
    vi.spyOn(context, 'runBdJsonProjectedInWorkspace').mockImplementation(
      /** @type {any} */ (
        async (/** @type {any} */ _ws, /** @type {string} */ family) =>
          family === 'show' && deferred && action === 'unknown'
            ? { ok: false }
            : {
                ok: true,
                data:
                  family === 'show'
                    ? {
                        id: 'A',
                        status: deferred ? 'deferred' : 'open',
                        metadata: {}
                      }
                    : [{ id: 'Z', status: 'open' }]
              }
      )
    );
    vi.spyOn(context, 'runBdInWorkspace').mockImplementation(
      /** @type {any} */ (
        async (/** @type {any} */ _ws, /** @type {string[]} */ args) => {
          if (
            action === 'failed' ||
            (action === 'partial' && args[0] === 'dep')
          ) {
            return { code: 1, stderr: 'refused' };
          }
          deferred = args[0] === 'defer';
          return { code: 0 };
        }
      )
    );

    expect((await send(SUBMIT, input)).state).toBe('accepted');
    await vi.waitFor(() =>
      expect(attach.checkWorkerQueueAdmission).toHaveBeenCalledTimes(2)
    );
    if (action === 'cancel') {
      store.place(root, {
        bead_id: 'A',
        expected_revision: store.snapshot(root).revision
      });
      store.remove(root, {
        bead_id: 'A',
        expected_revision: store.snapshot(root).revision
      });
    } else if (action === 'config') {
      for (const placement_strategy of /** @type {const} */ ([
        'conservative',
        'aggressive'
      ])) {
        store.setPlacementStrategy(root, {
          placement_strategy,
          expected_revision: store.snapshot(root).revision
        });
      }
    } else {
      // An external defer wins after the pending admission read saw open.
      deferred = action === 'refused';
      const payload = {
        root_dir: root,
        bead_id: 'A',
        source: 'detail',
        remove_edges: action === 'partial' ? ['Z'] : []
      };
      const reply = await send('worker-bead-defer', payload);
      expect(reply.outcome).toBe(action === 'defer' ? 'applied' : action);
      if (action === 'refused') {
        expect(reply).toMatchObject({
          applied: false,
          reason: 'already_deferred'
        });
        expect(context.runBdInWorkspace).not.toHaveBeenCalled();
      }
      if (reply.applied) {
        expect(
          (
            await send('worker-bead-revive', {
              root_dir: root,
              bead_id: 'A',
              restore_edges: []
            })
          ).applied
        ).toBe(true);
      }
    }
    if (action === 'defer' || action === 'partial') {
      const delayed = {
        ...input,
        batch_id: crypto.randomUUID(),
        groups: [input.groups[0]]
      };
      expect((await send(SUBMIT, delayed)).items[0].state).toBe('rejected');
      restart();
      const { recoverPlacementBatches } =
        await import('../worker/queue-placement-batch.js');
      await recoverPlacementBatches(root);
    }
    slow.resolve({ ok: true });
    const reply = await completed(input);
    restart();

    expect(reply.items[0].state).toBe(
      action === 'failed' ? 'placed' : 'rejected'
    );
    if (['defer', 'partial', 'refused'].includes(action)) {
      expect(reply.items[0].reason).toBe('deferred');
      expect(tick).toHaveBeenCalledTimes(1);
    }
    expect(store.snapshot(root).queue.map((row) => row.bead_id)).toEqual(
      action === 'failed' ? ['A', 'B'] : action === 'config' ? [] : ['B']
    );
  }
);

test('never treats damaged history as permission to re-register', async () => {
  const input = request();
  fs.writeFileSync(
    filePathFor(),
    JSON.stringify({ revision: 0, placement_batches: { broken: true } })
  );
  restart();

  const reply = await status(input);

  expect(reply.state).toBe('unknown');
  expect((await send(SUBMIT, input)).state).toBe('unknown');
  expect(tick).not.toHaveBeenCalled();
});

test('retains the original rename failure when the first queue cannot be read back', () => {
  const failure = Object.assign(new Error('first rename failed'), {
    code: 'EIO'
  });
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw failure;
  });

  const firstWrite = () => store.editPlacementBatches(root, () => true);

  expect(firstWrite).toThrow(failure);
  expect(fs.existsSync(filePathFor())).toBe(false);
  expect(store.snapshot(root).placement_batches).toBeUndefined();
});

test.each(['before', 'after'])(
  'reconciles a lost write result %s the file replacement',
  async (when) => {
    const input = request([['A']]);
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      const registering =
        dst === filePathFor() &&
        JSON.parse(fs.readFileSync(src, 'utf8')).queue.length > 0;
      if (registering && when === 'before') {
        throw new Error('disk write failed');
      }
      rename(src, dst);
      if (registering) {
        throw new Error('lost rename reply');
      }
    });

    expect((await send(SUBMIT, input)).state).toBe('accepted');
    const reply = await completed(input);

    restart();
    expect(reply.items[0].state).toBe(when === 'after' ? 'placed' : 'rejected');
    expect(store.snapshot(root).queue).toHaveLength(when === 'after' ? 1 : 0);
    expect(tick).toHaveBeenCalledTimes(when === 'after' ? 1 : 0);
    expect((await send(SUBMIT, input)).items).toEqual(reply.items);
  }
);
