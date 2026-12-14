import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createQueueAutoAdvanceApplier } from '../automation-schedule.js';
import { createAutoAdvanceRestoreController } from './auto-advance-restore.js';
import { createLockManager } from './locks.js';
import { createQueueStore } from './queue-store.js';

const SOURCE_SHA = 'a'.repeat(40);
const INSTANCE_ID = '11111111-2222-4333-8444-555555555555';
/** @type {string} */
let tmp_root;

beforeEach(() => {
  tmp_root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-session-marker-'));
});

afterEach(() => {
  removeTempDir(tmp_root);
});

/**
 * @param {string} body
 */
function placeMarker(body) {
  const marker_dir = path.join(tmp_root, '.worktrees');
  fs.mkdirSync(marker_dir, { recursive: true });
  fs.writeFileSync(
    path.join(marker_dir, '.repo-ops-deploy.restart.json'),
    body,
    'utf8'
  );
}

/**
 * @param {{saved?: boolean, intermediate_save?: boolean, corrupt?: string}} [options]
 */
function createHarness(options = {}) {
  const workspace = path.join(tmp_root, 'workspace');
  const filePathFor = () => path.join(tmp_root, 'queue.json');
  if (options.saved !== undefined) {
    createQueueStore({ filePathFor }).setAutoAdvance(workspace, options.saved);
  }
  if (options.intermediate_save) {
    const intermediate = createQueueStore({ filePathFor });
    intermediate.toggleAutoMerge(workspace, {
      expected_revision: intermediate.snapshot(workspace).revision,
      on: true
    });
  }
  if (options.corrupt !== undefined) {
    fs.writeFileSync(filePathFor(), options.corrupt);
  }
  const store = createQueueStore({ filePathFor });
  const tick = vi.fn(async () => {});
  const notifyChanged = vi.fn();
  const runtime_identity = {
    protocol_version: 1,
    pid: process.pid,
    process_started_at: 200,
    started_at: new Date(200).toISOString(),
    instance_id: INSTANCE_ID,
    source_repo: path.join(tmp_root, '.worktrees', '.repo-ops-deploy'),
    source_sha: SOURCE_SHA,
    host: '127.0.0.1',
    port: 3000,
    health_path: '/healthz'
  };
  const locks = createLockManager();
  const controller = createAutoAdvanceRestoreController({
    runtime_identity,
    env: {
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
  return { workspace, store, controller, tick, locks, notifyChanged };
}

describe('shared-restart across successive boots', () => {
  test.each(['failed', 'old instance', 'unfinished', 'broken'])(
    'restores before a late marker replaces %s',
    async (result) => {
      const { workspace, store, controller, tick, notifyChanged } =
        createHarness({ saved: true, intermediate_save: true });
      const marker = {
        schema: 1,
        target_sha: SOURCE_SHA,
        instance_id: INSTANCE_ID,
        result: 'ok'
      };
      placeMarker(
        result === 'broken'
          ? '{'
          : JSON.stringify({
              ...marker,
              result:
                result === 'old instance'
                  ? 'ok'
                  : result === 'failed'
                    ? 'failed'
                    : undefined,
              instance_id:
                result === 'old instance'
                  ? '99999999-8888-4777-8666-555555555555'
                  : undefined
            })
      );

      await controller.restore();
      const restored = store.snapshot(workspace);
      placeMarker(JSON.stringify(marker));
      await controller.restore();

      expect(restored.auto_advance).toBe(true);
      expect(restored.auto_merge).toBe(true);
      expect(notifyChanged).toHaveBeenCalledTimes(1);
      expect(tick).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    ['missing', {}],
    ['paused', { saved: false }],
    ['broken', { corrupt: '{' }],
    ['unset', { corrupt: '{}' }],
    ['non-boolean', { corrupt: '{"auto_advance":"true"}' }],
    [
      'inconsistent intent',
      {
        corrupt:
          '{"auto_advance":"invalid","auto_advance_restart_pending":true}'
      }
    ]
  ])(
    'leaves a %s queue off even with a success marker',
    async (_label, options) => {
      const { workspace, store, controller, tick } = createHarness(options);
      placeMarker(
        JSON.stringify({
          schema: 1,
          target_sha: SOURCE_SHA,
          instance_id: INSTANCE_ID,
          result: 'ok'
        })
      );

      await controller.restore();

      expect(store.snapshot(workspace).auto_advance).toBe(false);
      expect(tick).not.toHaveBeenCalled();
    }
  );

  test('honors scheduled OFF while restoration waits for the lock', async () => {
    const { workspace, store, controller, tick, locks, notifyChanged } =
      createHarness({ saved: true, intermediate_save: true });
    const apply = createQueueAutoAdvanceApplier({
      queueStore: () => store,
      emitChanged: notifyChanged,
      tick
    });
    const release = await locks.repoOperationLock(workspace);

    const restoring = controller.restore();
    const result = apply(workspace, false);
    release();
    await restoring;

    expect(result).toBe('changed');
    expect(store.snapshot(workspace).auto_advance).toBe(false);
    expect(store.snapshot(workspace)).not.toHaveProperty(
      'auto_advance_restart_pending'
    );
    expect(notifyChanged).toHaveBeenCalledTimes(1);
    expect(tick).not.toHaveBeenCalled();
  });
});
