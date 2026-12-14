import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createAutoAdvanceRestoreController } from './auto-advance-restore.js';
import { createLockManager } from './locks.js';
import { createQueueStore } from './queue-store.js';

/** @typedef {ReturnType<typeof createQueueStore>} QueueStore */

const SOURCE_SHA = 'a'.repeat(40);
const ROOT_SHA = 'b'.repeat(40);
const SCRIPT_SHA = 'd'.repeat(40);
const MERGE_SHA = 'e'.repeat(40);

/** @type {string} */
let tmp_root;

beforeEach(() => {
  tmp_root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-auto-restore-'));
});

afterEach(() => {
  removeTempDir(tmp_root);
});

/**
 * @param {string} workspace
 * @param {{ at: number }} clock
 */
function createStore(workspace, clock) {
  return createQueueStore({
    now: () => clock.at,
    filePathFor: () => path.join(workspace, 'queue.json')
  });
}

/**
 * @param {QueueStore} store
 * @param {string} workspace
 */
function seedRunningDeploy(store, workspace) {
  store.ensureRepoOperation(workspace, {
    operation_id: 'self-deploy',
    repo_id: workspace,
    kind: 'deploy',
    subjects: [{ bead_id: 'UI-self', merged_sha: MERGE_SHA }],
    effective_base_sha: ROOT_SHA,
    target_base: 'main',
    script_mode: '100755',
    script_blob_sha: SCRIPT_SHA
  });
  const operation = store.snapshot(workspace).repo_operations['self-deploy'];
  store.startRepoOperation(workspace, {
    operation_id: 'self-deploy',
    attempt_id: operation.attempt_id,
    process_identity: { pid: 1, pgid: 1, started_at: 100 },
    log_path: path.join(workspace, 'deploy.log'),
    target_sha: SOURCE_SHA
  });
}

/**
 * @param {QueueStore} store
 * @param {string} workspace
 */
function succeedDeploy(store, workspace) {
  const operation = store.snapshot(workspace).repo_operations['self-deploy'];
  store.settleRepoOperation(workspace, {
    operation_id: 'self-deploy',
    attempt_id: operation.attempt_id,
    exit_code: 0,
    signal: null
  });
}

/**
 * @param {QueueStore} store
 * @param {string} workspace
 */
function failDeploy(store, workspace) {
  const operation = store.snapshot(workspace).repo_operations['self-deploy'];
  store.settleRepoOperation(workspace, {
    operation_id: 'self-deploy',
    attempt_id: operation.attempt_id,
    exit_code: 1,
    signal: null,
    failure: {
      code: 'deploy_failed',
      fingerprint: 'f'.repeat(64),
      detail: 'test failure',
      interrupted: false
    }
  });
}

/**
 * @param {{ workspace?: string, locks?: ReturnType<typeof createLockManager>, identity?: Record<string,unknown>, env?: NodeJS.ProcessEnv }} [options]
 */
function createHarness(options = {}) {
  const workspace = options.workspace ?? path.join(tmp_root, 'workspace');
  const clock = { at: 100 };
  createStore(workspace, clock).setAutoAdvance(workspace, true);
  const store = createStore(workspace, clock);
  const runtime_identity = {
    protocol_version: 1,
    pid: process.pid,
    process_started_at: 200,
    started_at: new Date(200).toISOString(),
    instance_id: '11111111-2222-4333-8444-555555555555',
    source_repo: path.join(tmp_root, '.worktrees', '.repo-ops-deploy'),
    source_sha: SOURCE_SHA,
    host: '127.0.0.1',
    port: 3000,
    health_path: '/healthz'
  };
  const notifyChanged = vi.fn();
  const tick = vi.fn(async () => {});
  const locks = options.locks ?? createLockManager();
  const controller = createAutoAdvanceRestoreController({
    runtime_identity: { ...runtime_identity, ...options.identity },
    env: options.env ?? {
      BDUI_REPO_DIR: runtime_identity.source_repo,
      BDUI_HOST: runtime_identity.host
    },
    workspace,
    repo: workspace,
    store,
    locks,
    notifyChanged,
    tick
  });
  return { workspace, store, controller, notifyChanged, tick, locks };
}

describe('shared-restart', () => {
  test('restores saved ON once without a deploy', async () => {
    const { controller, store, workspace, notifyChanged, tick } =
      createHarness();

    await Promise.all([controller.restore(), controller.restore()]);
    await controller.restore();

    expect(store.snapshot(workspace).auto_advance).toBe(true);
    expect(store.snapshot(workspace)).not.toHaveProperty(
      'auto_advance_restart_pending'
    );
    expect(notifyChanged).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  test.each(['failed', 'succeeded'])(
    'restores independently of a %s deploy and preserves its state',
    async (state) => {
      const { controller, store, workspace, tick } = createHarness();
      seedRunningDeploy(store, workspace);
      if (state === 'failed') {
        failDeploy(store, workspace);
      } else {
        succeedDeploy(store, workspace);
      }

      await controller.restore();
      await controller.restore();

      const queue = store.snapshot(workspace);
      expect(queue.auto_advance).toBe(true);
      expect(queue.repo_operations['self-deploy'].state).toBe(state);
      expect(tick).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    ['missing service configuration', {}, {}],
    ['development port', { port: 3001 }, undefined],
    ['different host', { host: 'localhost' }, undefined],
    ['another process', { pid: process.pid + 1 }, undefined],
    ['invalid identity', { instance_id: '' }, undefined],
    [
      'different checkout',
      { source_repo: path.resolve('development') },
      undefined
    ],
    [
      'configured development checkout',
      { source_repo: path.resolve('development') },
      { BDUI_REPO_DIR: path.resolve('development'), BDUI_HOST: '127.0.0.1' }
    ]
  ])('keeps saved ON paused for %s', async (_label, identity, env) => {
    const { controller, store, workspace, tick } = createHarness({
      identity,
      env
    });

    await controller.restore();

    expect(store.snapshot(workspace).auto_advance).toBe(false);
    expect(tick).not.toHaveBeenCalled();
  });

  test('lets a manual pause win while waiting for the repository lock', async () => {
    const { controller, store, workspace, locks, tick } = createHarness();
    const release = await locks.repoOperationLock(workspace);

    const restoring = controller.restore();
    store.toggleAutoAdvance(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      on: false
    });
    release();
    await restoring;

    expect(store.snapshot(workspace).auto_advance).toBe(false);
    expect(tick).not.toHaveBeenCalled();
  });

  test('hands off after release and keeps a later pause', async () => {
    let locked = false;
    const locks = {
      ...createLockManager(),
      async repoOperationLock() {
        locked = true;
        return () => {
          locked = false;
        };
      }
    };
    const { controller, store, workspace, notifyChanged, tick } = createHarness(
      { locks }
    );
    const handoffs = /** @type {boolean[]} */ ([]);
    notifyChanged.mockImplementation(() => handoffs.push(locked));
    tick.mockImplementation(async () => {
      handoffs.push(locked);
    });

    await controller.restore();
    store.toggleAutoAdvance(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      on: false
    });
    await controller.restore();

    expect(handoffs).toEqual([false, false]);
    expect(store.snapshot(workspace).auto_advance).toBe(false);
  });

  test('leaves only the workspace with an unhandled halt paused', async () => {
    const { controller, store, workspace, tick } = createHarness();
    const other = createHarness({ workspace: path.join(tmp_root, 'other') });
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: {
        attempt_id: 'blocking-failure',
        bead_id: 'UI-blocked',
        status: 'failed',
        finished_at: 120,
        halted_auto_advance: true
      }
    });

    await controller.restore();
    await other.controller.restore();

    expect(store.snapshot(workspace).auto_advance).toBe(false);
    expect(tick).not.toHaveBeenCalled();
    expect(other.store.snapshot(other.workspace).auto_advance).toBe(true);
  });

  test('retries a failed restore write without repeating handoff', async () => {
    const { controller, store, workspace, tick } = createHarness();
    const tmp = path.join(workspace, 'queue.json.tmp');
    fs.mkdirSync(tmp);

    await controller.restore();
    const paused = store.snapshot(workspace);
    fs.rmdirSync(tmp);
    await controller.restore();
    await controller.restore();

    expect(paused.auto_advance).toBe(false);
    expect(store.snapshot(workspace).auto_advance).toBe(true);
    expect(tick).toHaveBeenCalledTimes(1);
  });
});

test('restores despite an undismissed individual failure', async () => {
  const harness = createHarness();
  harness.store.appendAttempt(harness.workspace, {
    expected_revision: harness.store.snapshot(harness.workspace).revision,
    attempt: {
      attempt_id: 'individual-failure',
      bead_id: 'UI-individual',
      status: 'failed',
      cause: 'session_ended_unresolved',
      finished_at: 120,
      halted_auto_advance: false
    }
  });

  await harness.controller.restore();

  expect(harness.store.snapshot(harness.workspace).auto_advance).toBe(true);
});
