import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { registerWorkspace } from '../registry-watcher.js';
import { recoverSubmittedPlacements } from '../worker/queue-place.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import { workerQueuePlaceHandler } from './worker-queue.js';

const show = vi.hoisted(() => vi.fn());
vi.mock('../bd.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runBdJsonProjected: show
}));
vi.mock('../ws/worker-handlers.js', async (importOriginal) => ({
  ...(await importOriginal()),
  fanout: () => {}
}));

/** @type {string} */
let workspace;
const description = 'separated quick fix';
const digest = createHash('sha256')
  .update(description)
  .digest('hex')
  .slice(0, 12);
const followup = {
  id: 'UI-child',
  status: 'open',
  description,
  metadata: { route: 'quick_fix', quick_fix_review: 'codex@' + digest },
  dependencies: [
    { id: 'UI-parent', dependency_type: 'discovered-from' },
    { id: 'UI-blocker', dependency_type: 'blocks' }
  ]
};

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'followup-http-'));
  registerWorkspace({
    path: workspace,
    database: path.join(workspace, '.beads')
  });
  vi.stubEnv('XDG_STATE_HOME', workspace);
  __resetWorkerRuntimeForTest();
  show.mockReset();
});
afterEach(() => {
  __resetWorkerRuntimeForTest();
  vi.unstubAllEnvs();
  removeTempDir(workspace);
});

/** @param {string} [source_workspace] */
function seedParent(source_workspace = workspace) {
  getWorkerRuntime().queueStore.appendAttempt(source_workspace, {
    expected_revision: 0,
    attempt: {
      attempt_id: 'parent-run',
      bead_id: 'UI-parent',
      status: 'stopped'
    }
  });
}

/** @param {string} bead_id */
function queueInSerialLane(bead_id) {
  const store = getWorkerRuntime().queueStore;
  store.place(workspace, {
    bead_id,
    lane: 's1',
    expected_revision: store.snapshot(workspace).revision
  });
}

/** @param {number} [index]
 * @param {Record<string,unknown>} [options] */
async function submit(index, options = {}) {
  const body = {
    root_dir: workspace,
    bead_id: 'UI-child',
    lane: 's1',
    index,
    expected_revision:
      getWorkerRuntime().queueStore.snapshot(workspace).revision,
    ...options
  };
  const res = {
    set: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn()
  };
  await workerQueuePlaceHandler(
    /** @type {any} */ ({ body }),
    /** @type {any} */ (res)
  );
  return res.json.mock.calls[0][0];
}

test('recovers a chosen automatic seat once after response loss and restart', async () => {
  seedParent();
  show.mockResolvedValue({ ok: true, data: followup });
  const request = {
    expected_revision: 1,
    auto_position: true,
    lane: undefined
  };
  await submit(undefined, request);
  __resetWorkerRuntimeForTest();

  const response = await submit(undefined, request);

  expect(response.positions).toMatchObject([
    { bead_id: 'UI-child', source: 'reused', lane: 'parallel', index: 0 }
  ]);
  expect(getWorkerRuntime().queueStore.snapshot(workspace).queue).toHaveLength(
    1
  );
});

test('keeps synchronous admission for an explicit handoff with an unpublished blocker', async () => {
  seedParent();
  show.mockResolvedValue({ ok: true, data: followup });

  const response = await submit();

  expect(response).toMatchObject({
    applied: true,
    lane: 's1',
    index: 0,
    revision: 3
  });
  expect(show.mock.calls.every((call) => call[1][1] === 'UI-child')).toBe(true);
});

test('keeps a failed lookup before acceptance out of the journal', async () => {
  seedParent();
  show.mockResolvedValue({ ok: false });

  const response = await submit();

  expect(response).toMatchObject({
    applied: false,
    admission_reason: 'bd_snapshot_failed'
  });
  expect(
    getWorkerRuntime().queueStore.snapshot(workspace).followup_requests
  ).toEqual({});
});

test('admits a separated prerequisite with the same HTTP body', async () => {
  seedParent();
  show.mockResolvedValue({
    ok: true,
    data: {
      ...followup,
      dependents: [{ id: 'UI-parent', dependency_type: 'blocks' }]
    }
  });

  const response = await submit();

  expect(response).toMatchObject({
    applied: true,
    lane: 's1',
    index: 0,
    revision: 3
  });
});

test.each(['spec_backed', 'full_plan', 'unknown'])(
  'requires a fresh decision when replay discovers an unpublished %s prerequisite',
  async (route) => {
    seedParent();
    show
      .mockResolvedValueOnce({ ok: true, data: followup })
      .mockResolvedValueOnce({ ok: false });
    const interrupted = await submit();
    show.mockImplementation(async (_family, args) => ({
      ok: true,
      data:
        args[1] === 'UI-child'
          ? followup
          : {
              id: 'UI-blocker',
              status: 'open',
              metadata: { route }
            }
    }));

    await recoverSubmittedPlacements(workspace);

    expect(interrupted.applied).toBe(false);
    expect(getWorkerRuntime().queueStore.snapshot(workspace)).toMatchObject({
      followup_requests: { 'UI-child': { state: 'changed' } },
      serial_lanes: [{ entries: [] }]
    });
  }
);

test('recovers the submitted serial placement with a cold title cache', async () => {
  seedParent();
  queueInSerialLane('UI-blocker');
  const { titleCache, queueStore } = getWorkerRuntime();
  const blocker = {
    id: 'UI-blocker',
    title: 'Prerequisite',
    status: 'open',
    metadata: { route: 'quick_fix' }
  };
  titleCache.refreshFromIssue(workspace, blocker);
  titleCache.refreshFromIssue(workspace, { ...followup, title: 'Follow-up' });
  show
    .mockResolvedValueOnce({ ok: true, data: followup })
    .mockResolvedValueOnce({ ok: false });
  await submit();
  const saved = queueStore.snapshot(workspace).followup_requests['UI-child'];
  __resetWorkerRuntimeForTest();
  show.mockImplementation(async (_family, args) => ({
    ok: true,
    data: args[1] === blocker.id ? blocker : followup
  }));

  await recoverSubmittedPlacements(workspace);

  expect(saved.state).toBe('pending');
  expect(JSON.parse(saved.premises).edges).toEqual([
    ['UI-blocker', 'UI-child']
  ]);
  expect(getWorkerRuntime().queueStore.snapshot(workspace)).toMatchObject({
    followup_requests: { 'UI-child': { state: 'consumed' } },
    serial_lanes: [
      { entries: [{ bead_id: 'UI-blocker' }, { bead_id: 'UI-child' }] }
    ]
  });
});

test('applies a synchronous serial placement while the title cache fills', async () => {
  seedParent();
  queueInSerialLane('UI-blocker');
  queueInSerialLane('UI-dependent');
  const { titleCache, queueStore } = getWorkerRuntime();
  const child = {
    ...followup,
    title: 'Follow-up',
    dependents: [{ id: 'UI-dependent', dependency_type: 'blocks' }]
  };
  show.mockImplementation(async (_family, args) => {
    if (args[1] !== child.id) {
      return { ok: true, data: { id: args[1], title: 'Lane member' } };
    }
    if (queueStore.snapshot(workspace).followup_requests[child.id]) {
      titleCache.refreshFromIssue(workspace, child);
    }
    return { ok: true, data: child };
  });

  const response = await submit(0);

  expect(response).toMatchObject({ applied: true, lane: 's1', index: 1 });
  const request = queueStore.snapshot(workspace).followup_requests[child.id];
  expect(JSON.parse(request.premises).edges).toEqual([
    ['UI-blocker', 'UI-child'],
    ['UI-child', 'UI-dependent']
  ]);
});

test.each(['closed', 'resolved'])(
  'recovers past a %s prerequisite without a route',
  async (status) => {
    seedParent();
    show
      .mockResolvedValueOnce({ ok: true, data: followup })
      .mockResolvedValueOnce({ ok: false });
    await submit();
    show.mockImplementation(async (_family, args) => ({
      ok: true,
      data: args[1] === followup.id ? followup : { id: 'UI-blocker', status }
    }));

    await recoverSubmittedPlacements(workspace);

    expect(getWorkerRuntime().queueStore.snapshot(workspace)).toMatchObject({
      followup_requests: { 'UI-child': { state: 'consumed' } },
      serial_lanes: [{ entries: [{ bead_id: 'UI-child' }] }]
    });
  }
);

test('keeps a source attempt in another workspace out of the local journal', async () => {
  seedParent(path.join(workspace, 'foreign'));
  show.mockResolvedValue({ ok: true, data: followup });

  const response = await submit();

  expect(response.applied).toBe(true);
  expect(
    getWorkerRuntime().queueStore.snapshot(workspace).followup_requests
  ).toEqual({});
});
