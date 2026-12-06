import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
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
  fanout: () => {},
  laneBlocksEdges: () => []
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
  fs.rmSync(workspace, { recursive: true, force: true });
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

async function submit() {
  const body = {
    root_dir: workspace,
    bead_id: 'UI-child',
    lane: 's1',
    expected_revision:
      getWorkerRuntime().queueStore.snapshot(workspace).revision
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

test('requires a fresh decision when replay discovers an unpublished prerequisite', async () => {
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
            metadata: { route: 'spec_backed' }
          }
  }));

  await recoverSubmittedPlacements(workspace);

  expect(interrupted.applied).toBe(false);
  expect(getWorkerRuntime().queueStore.snapshot(workspace)).toMatchObject({
    followup_requests: { 'UI-child': { state: 'changed' } },
    serial_lanes: [{ entries: [] }]
  });
});

test('keeps a source attempt in another workspace out of the local journal', async () => {
  seedParent(path.join(workspace, 'foreign'));
  show.mockResolvedValue({ ok: true, data: followup });

  const response = await submit();

  expect(response.applied).toBe(true);
  expect(
    getWorkerRuntime().queueStore.snapshot(workspace).followup_requests
  ).toEqual({});
});
