import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MESSAGE_TYPES } from '../../app/protocol.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  APPLIED_EXEC_PRESET_KEY,
  BEAD_PIN_KEYS,
  QUICK_FIX_PRESET_KEYS
} from '../worker/exec-enums.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { execPresetsFilePath } from '../worker/state-paths.js';
import { settingsRevision } from './settings-revision.js';

/** The two chip keys every editor apply unsets in the same argv (design 4.4). */
const CHIP_KEY_UNSETS = [
  '--unset-metadata',
  'chip_preset_source',
  '--unset-metadata',
  'chip_preset_restore'
];

const runBdInWorkspace = vi.fn();
const runBdJsonProjectedInWorkspace = vi.fn();
const triggerMutationRefreshOnce = vi.fn();
const kvGetJsonInWorkspace = vi.fn();
const kvSetJsonInWorkspace = vi.fn();
const kvGetJsonAtRoot = vi.fn();
const kvSetJsonAtRoot = vi.fn();
const fanoutWorkerQueue = vi.fn();
const invalidateSessionDefaults = vi.fn();

vi.mock('../registry-watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    getAvailableWorkspaces: () => [
      { path: '/workspace' },
      { path: '/other-repo' }
    ]
  };
});

vi.mock('./monitor-handlers.js', () => ({
  invalidateSessionDefaults: (/** @type {string} */ root) =>
    invalidateSessionDefaults(root)
}));

// The workspace effect gate has its own tests; these state an open gate rather
// than probing the live bd binary.
vi.mock('../bd-effect-gate.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    requireBdJsonCapabilityForWorkspace: async () => ({ ok: true })
  };
});

vi.mock('./context.js', () => ({
  getConnWorkspace: (/** @type {any} */ ws) => ws.workspace || null,
  readbackFailureDetail: (/** @type {string} */ reason) => ({
    phase: 'readback',
    write_applied: true,
    retry_safe: false,
    reason
  }),
  runBdInWorkspace: (
    /** @type {any} */ ws,
    /** @type {string[]} */ args,
    /** @type {any} */ options
  ) => runBdInWorkspace(ws, args, options),
  runBdJsonProjectedInWorkspace: (
    /** @type {any} */ ws,
    /** @type {string} */ command_family,
    /** @type {string[]} */ args,
    /** @type {any} */ options
  ) => runBdJsonProjectedInWorkspace(ws, command_family, args, options),
  kvGetJsonInWorkspace: (/** @type {any} */ ws, /** @type {any} */ key) =>
    kvGetJsonInWorkspace(ws, key),
  kvSetJsonInWorkspace: (
    /** @type {any} */ ws,
    /** @type {any} */ key,
    /** @type {any} */ value
  ) => kvSetJsonInWorkspace(ws, key, value),
  kvGetJsonAtRoot: (/** @type {any} */ root, /** @type {any} */ key) =>
    kvGetJsonAtRoot(root, key),
  kvSetJsonAtRoot: (
    /** @type {any} */ root,
    /** @type {any} */ key,
    /** @type {any} */ value
  ) => kvSetJsonAtRoot(root, key, value)
}));

vi.mock('./refresh.js', () => ({
  triggerMutationRefreshOnce: () => triggerMutationRefreshOnce()
}));

vi.mock('./worker-handlers.js', () => ({
  decorateQueue: (
    /** @type {string} */ _workspace_key,
    /** @type {any} */ queue
  ) => queue,
  fanout: (/** @type {string} */ workspace_key, /** @type {any} */ queue) =>
    fanoutWorkerQueue(workspace_key, queue)
}));

const {
  __resetImplPresetsForTest,
  broadcastImplPresets,
  buildApplyImplPresetArgs,
  handleApplyImplPreset,
  handleApplyImplPresetGlobal,
  handleImplPresetCreate,
  handleImplPresetUpdate,
  handleImplPresetBind,
  handleImplPresetDelete,
  handleChipPresetToggle,
  handleSubscribeImplPresets
} = await import('./exec-preset-handlers.js');

/** @type {string} */
let tmp_state;

/** @returns {{ ws: any, sent: any[] }} */
function fakeWs() {
  /** @type {any[]} */
  const sent = [];
  return {
    ws: {
      workspace: { root_dir: '/workspace' },
      /** @param {string} message */
      send(message) {
        sent.push(JSON.parse(message));
      }
    },
    sent
  };
}

/**
 * @param {any} ws
 * @param {any[]} sent
 * @param {Record<string, string>} [settings]
 * @param {'general'|'quick_fix'} [applies_to]
 */
function seedPreset(ws, sent, settings = {}, applies_to = 'general') {
  handleImplPresetCreate(ws, {
    id: 'create',
    type: 'impl-preset-create',
    payload: { expected_revision: 0, name: '프리셋', settings, applies_to }
  });
  return sent[0].payload.presets[0].id;
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-apply-preset-'));
  process.env.XDG_STATE_HOME = tmp_state;
  __resetImplPresetsForTest();
  runBdInWorkspace.mockReset();
  runBdJsonProjectedInWorkspace.mockReset();
  triggerMutationRefreshOnce.mockReset();
  kvGetJsonInWorkspace.mockReset();
  kvSetJsonInWorkspace.mockReset();
  kvGetJsonAtRoot.mockReset();
  kvSetJsonAtRoot.mockReset();
  invalidateSessionDefaults.mockReset();
  fanoutWorkerQueue.mockReset();
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  __resetImplPresetsForTest();
  removeTempDir(tmp_state);
});

test('applies a versioned quick fix recipe without changing inherited reviews or speed', async () => {
  const { ws, sent } = fakeWs();
  const values = {
    quick_fix_impl_runtime: 'codex',
    quick_fix_impl_model: 'sol',
    quick_fix_impl_speed: 'fast',
    impl_review_model: 'fable'
  };
  let stored = /** @type {Record<string,unknown>} */ ({ schema: 1, ...values });
  kvGetJsonInWorkspace.mockImplementation(async () => ({
    ok: true,
    value: stored
  }));
  kvSetJsonInWorkspace.mockImplementation(async (_ws, _key, value) => {
    stored = value;
    return { ok: true };
  });
  const revision = settingsRevision('/workspace', 'workflow_session_defaults', {
    values,
    warnings: []
  });

  await handleApplyImplPresetGlobal(ws, {
    id: 'apply-axes',
    type: 'apply-impl-preset-global',
    payload: {
      preset_id: 'assignment',
      assignment_version: 1,
      assignment_patch: {
        impl_runtime: 'codex',
        impl_model: 'auto',
        impl_effort: 'auto'
      },
      applies_to: 'quick_fix',
      expected_revision: 0,
      expected_queue_revision: 0,
      expected_session_revision: revision
    }
  });

  expect(sent.at(-1)).toMatchObject({
    ok: true,
    payload: { applied: true, queue_applied: true }
  });
  expect(stored).toEqual({
    schema: 1,
    ...values,
    assignment_version: 1,
    quick_fix_impl_model: 'auto',
    quick_fix_impl_dispatch: 'delegated',
    quick_fix_impl_effort: 'auto'
  });
});

describe('global preset identity recording', () => {
  /** @param {Record<string, string>} [settings] */
  function appliedFixture(
    settings = { impl_runtime: 'codex', orchestration_model: 'sol' }
  ) {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, settings);
    const store = getWorkerRuntime().queueStore;
    const applied_exec_preset = {
      id: preset_id,
      name: '프리셋',
      revision: 1,
      applied_at: 10
    };
    store.setOrchestrationDefaults('/workspace', {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset
    });
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, impl_runtime: 'codex' }
    });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const req = {
      id: 'global',
      type: /** @type {const} */ ('apply-impl-preset-global'),
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 1
      }
    };
    return { ws, sent, store, preset_id, applied_exec_preset, req };
  }

  test.each(['before', 'during'])(
    'preserves an issue queued %s the settings write and applies the full preset',
    async (timing) => {
      const { ws, sent, store, preset_id, req } = appliedFixture();
      const placeIssue = () =>
        store.place('/workspace', {
          expected_revision: store.snapshot('/workspace').revision,
          bead_id: 'waiting'
        });
      if (timing === 'before') {
        placeIssue();
      } else {
        kvSetJsonInWorkspace.mockImplementationOnce(async () => {
          placeIssue();
          return { ok: true };
        });
      }

      await handleApplyImplPresetGlobal(ws, req);

      expect(sent.at(-1).payload).toMatchObject({
        applied: true,
        queue_applied: true,
        queue: {
          queue: [{ bead_id: 'waiting' }],
          orchestration_model: 'sol',
          applied_exec_preset: { id: preset_id }
        }
      });
    }
  );

  test('clears identity before kv and commits new identity with queue settings', async () => {
    const { ws, store, preset_id, req } = appliedFixture();
    kvSetJsonInWorkspace.mockImplementation(async () => {
      expect(store.snapshot('/workspace')).toMatchObject({
        revision: 2,
        applied_exec_preset: null,
        orchestration_model: 'sonnet'
      });
      return { ok: true };
    });

    await handleApplyImplPresetGlobal(ws, req);

    expect(store.snapshot('/workspace')).toMatchObject({
      revision: 3,
      orchestration_model: 'sol',
      applied_exec_preset: {
        id: preset_id,
        name: '프리셋',
        revision: 1,
        applied_at: expect.any(Number)
      }
    });
  });

  test.each(['write', 'readback', 'mismatch', 'queue', 'conflict'])(
    'leaves identity null after the %s step fails',
    async (failure) => {
      const { ws, store, req } = appliedFixture();
      if (failure === 'write') {
        kvSetJsonInWorkspace.mockResolvedValue({ ok: false, error: 'failed' });
      } else if (failure === 'readback' || failure === 'mismatch') {
        kvGetJsonInWorkspace
          .mockReset()
          .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
          .mockResolvedValueOnce(
            failure === 'readback'
              ? { ok: false, error: 'failed' }
              : { ok: true, value: { schema: 1 } }
          );
      } else if (failure === 'queue') {
        vi.spyOn(store, 'setOrchestrationDefaults').mockImplementationOnce(
          () => {
            throw new Error('disk full');
          }
        );
      } else {
        kvSetJsonInWorkspace.mockImplementation(async () => {
          store.setOrchestrationDefaults('/workspace', {
            expected_revision: store.snapshot('/workspace').revision,
            values: { orchestration_effort: 'high' }
          });
          return { ok: true };
        });
      }

      await handleApplyImplPresetGlobal(ws, req);

      expect(store.snapshot('/workspace').applied_exec_preset).toBeNull();
    }
  );

  test('rejects a concurrent apply before kv when both start with null identity', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {
      impl_runtime: 'codex',
      orchestration_model: 'sol'
    });
    const runtime = getWorkerRuntime();
    const created = runtime.execPresetCoordinator.create({
      expected_revision: 1,
      name: 'Other',
      settings: { impl_runtime: 'claude', orchestration_model: 'sonnet' }
    });
    const other_id = created.presets.find(
      (preset) => preset.id !== preset_id
    )?.id;
    /** @type {Record<string, unknown>} */
    let kv_values = { schema: 1 };
    kvGetJsonInWorkspace.mockImplementation(async () => ({
      ok: true,
      value: kv_values
    }));
    kvSetJsonInWorkspace.mockImplementation(async (_ws, _key, value) => {
      kv_values = value;
      return { ok: true };
    });

    await Promise.all([
      handleApplyImplPresetGlobal(ws, {
        id: 'first',
        type: 'apply-impl-preset-global',
        payload: { preset_id, expected_revision: 2, expected_queue_revision: 0 }
      }),
      handleApplyImplPresetGlobal(ws, {
        id: 'second',
        type: 'apply-impl-preset-global',
        payload: {
          preset_id: other_id,
          expected_revision: 2,
          expected_queue_revision: 0
        }
      })
    ]);

    expect(kvSetJsonInWorkspace).toHaveBeenCalledTimes(1);
    expect(kv_values).toEqual({ schema: 1, impl_runtime: 'codex' });
    expect(sent.find((reply) => reply.id === 'second').payload).toMatchObject({
      applied: false,
      queue_conflict: true
    });
    expect(runtime.queueStore.snapshot('/workspace')).toMatchObject({
      revision: 2,
      orchestration_model: 'sol',
      applied_exec_preset: { id: preset_id }
    });
  });

  test('keeps empty queue revisions when updating an unapplied preset', () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent);
    const store = getWorkerRuntime().queueStore;
    const clearAppliedExecPreset = vi.spyOn(store, 'clearAppliedExecPreset');

    handleImplPresetUpdate(ws, {
      id: 'update',
      type: 'impl-preset-update',
      payload: {
        id: preset_id,
        expected_revision: 1,
        name: 'Renamed',
        settings: {}
      }
    });

    expect(sent.at(-1).payload.applied).toBe(true);
    expect(clearAppliedExecPreset).not.toHaveBeenCalled();
    expect(store.snapshot('/workspace').revision).toBe(0);
    expect(store.snapshot('/other-repo').revision).toBe(0);
  });

  test('preserves identity and kv when the first clear conflicts', async () => {
    const { ws, sent, store, applied_exec_preset, req } = appliedFixture();
    req.payload.expected_queue_revision = 0;

    await handleApplyImplPresetGlobal(ws, req);

    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(sent.at(-1).payload).toMatchObject({
      queue_applied: false,
      queue_conflict: true
    });
    expect(store.snapshot('/workspace').applied_exec_preset).toEqual(
      applied_exec_preset
    );
  });

  test('preserves global identity when applying a preset to one bead', async () => {
    const { ws, sent, store, preset_id, applied_exec_preset } = appliedFixture({
      impl_runtime: 'codex'
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-one', metadata: { impl_runtime: 'codex' } }
    });

    await handleApplyImplPreset(ws, {
      id: 'one',
      type: 'apply-impl-preset',
      payload: { id: 'UI-one', preset_id, expected_revision: 1 }
    });

    expect(sent.at(-1).ok).toBe(true);
    expect(store.snapshot('/workspace').applied_exec_preset).toEqual(
      applied_exec_preset
    );
  });

  test('records a quick_fix apply in its own identity field', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { orchestration_model: 'astra' },
      'quick_fix'
    );
    const store = getWorkerRuntime().queueStore;
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'global',
      type: 'apply-impl-preset-global',
      payload: { preset_id, expected_revision: 1, expected_queue_revision: 0 }
    });

    expect(store.snapshot('/workspace')).toMatchObject({
      applied_exec_preset: null,
      applied_quick_fix_preset: { id: preset_id, name: '프리셋' }
    });
  });

  test('leaves the quick_fix identity standing when a general preset applies', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { orchestration_model: 'sol' });
    const store = getWorkerRuntime().queueStore;
    const applied_quick_fix_preset = {
      id: 'quick-fix-preset',
      name: 'quick fix',
      revision: 1,
      applied_at: 10
    };
    store.setOrchestrationDefaults('/workspace', {
      expected_revision: 0,
      values: { quick_fix_orchestration_model: 'astra' },
      applied_quick_fix_preset
    });
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'global',
      type: 'apply-impl-preset-global',
      payload: { preset_id, expected_revision: 1, expected_queue_revision: 1 }
    });

    expect(store.snapshot('/workspace').applied_quick_fix_preset).toEqual(
      applied_quick_fix_preset
    );
  });

  test('leaves the general identity standing when a quick_fix preset applies', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { orchestration_model: 'astra' },
      'quick_fix'
    );
    const store = getWorkerRuntime().queueStore;
    const applied_exec_preset = {
      id: 'general-preset',
      name: '일반',
      revision: 1,
      applied_at: 10
    };
    store.setOrchestrationDefaults('/workspace', {
      expected_revision: 0,
      values: { orchestration_model: 'sol' },
      applied_exec_preset
    });
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'global',
      type: 'apply-impl-preset-global',
      payload: { preset_id, expected_revision: 1, expected_queue_revision: 1 }
    });

    expect(store.snapshot('/workspace').applied_exec_preset).toEqual(
      applied_exec_preset
    );
  });

  test('releases only the edited preset profile record', () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'codex' },
      'quick_fix'
    );
    const store = getWorkerRuntime().queueStore;
    const applied_exec_preset = {
      id: preset_id,
      name: '프리셋',
      revision: 1,
      applied_at: 10
    };
    store.setOrchestrationDefaults('/workspace', {
      expected_revision: 0,
      values: { orchestration_model: 'sol' },
      applied_exec_preset,
      applied_quick_fix_preset: applied_exec_preset
    });

    handleImplPresetUpdate(ws, {
      id: 'update',
      type: 'impl-preset-update',
      payload: {
        id: preset_id,
        expected_revision: 1,
        name: '프리셋',
        settings: { impl_runtime: 'claude' }
      }
    });

    expect(store.snapshot('/workspace')).toMatchObject({
      applied_exec_preset,
      applied_quick_fix_preset: null
    });
  });

  test.each(['settings', 'name', 'same', 'other', 'delete'])(
    'invalidates only an actual applied preset update: %s',
    (change) => {
      const { ws, store, preset_id, applied_exec_preset } = appliedFixture();
      store.setOrchestrationDefaults('/other-repo', {
        expected_revision: 0,
        values: { orchestration_model: 'sol' },
        applied_exec_preset
      });
      let id = preset_id;
      let revision = 1;
      if (change === 'other') {
        const created = getWorkerRuntime().execPresetCoordinator.create({
          expected_revision: revision,
          name: 'Other',
          settings: {}
        });
        const other = created.presets.find((preset) => preset.id !== preset_id);
        if (!other) {
          throw new Error('Missing test preset');
        }
        id = other.id;
        revision = created.revision;
      }

      if (change === 'delete') {
        handleImplPresetDelete(ws, {
          id: 'delete',
          type: 'impl-preset-delete',
          payload: { id, expected_revision: revision }
        });
      } else {
        handleImplPresetUpdate(ws, {
          id: 'update',
          type: 'impl-preset-update',
          payload: {
            id,
            expected_revision: revision,
            name:
              change === 'name' || change === 'other' ? 'Renamed' : '프리셋',
            settings: {
              impl_runtime: change === 'settings' ? 'claude' : 'codex',
              orchestration_model: 'sol'
            }
          }
        });
      }

      const expected =
        change === 'settings' || change === 'name' ? null : applied_exec_preset;
      expect(store.snapshot('/workspace').applied_exec_preset).toEqual(
        expected
      );
      expect(store.snapshot('/other-repo').applied_exec_preset).toEqual(
        expected
      );
    }
  );
});

describe('preset updates with keep_applied_records', () => {
  const workspaces = ['/workspace', '/other-repo'];

  /** @param {'general'|'quick_fix'} [applies_to] */
  function appliedUpdateFixture(applies_to = 'general') {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'codex' },
      applies_to
    );
    const current = getWorkerRuntime().execPresetCoordinator.snapshot();
    const store = getWorkerRuntime().queueStore;
    const field =
      applies_to === 'general'
        ? 'applied_exec_preset'
        : 'applied_quick_fix_preset';
    const record = {
      id: preset_id,
      name: '프리셋',
      revision: current.revision,
      applied_at: 10
    };
    for (const workspace of workspaces) {
      const result = store.setOrchestrationDefaults(workspace, {
        expected_revision: 0,
        values: { orchestration_model: 'sol' },
        [field]: record
      });
      expect(result.ok).toBe(true);
    }
    const queues = workspaces.map((workspace) => store.snapshot(workspace));
    const req = {
      id: 'update',
      type: /** @type {const} */ ('impl-preset-update'),
      payload: {
        id: preset_id,
        expected_revision: current.revision,
        name: '프리셋',
        settings: { impl_runtime: 'claude' },
        keep_applied_records: true
      }
    };
    return { ws, sent, current, store, queues, req };
  }

  test.each(/** @type {const} */ (['general', 'quick_fix']))(
    'preserves applied records in both workspaces when saving %s preset settings',
    (applies_to) => {
      const { ws, sent, current, store, queues, req } =
        appliedUpdateFixture(applies_to);
      handleSubscribeImplPresets(ws, {
        id: 'sub',
        type: 'subscribe-impl-presets',
        payload: { id: 'client-1' }
      });
      const clearAppliedExecPreset = vi.spyOn(store, 'clearAppliedExecPreset');
      const snapshot = vi.spyOn(store, 'snapshot');

      handleImplPresetUpdate(ws, req);

      const updated = {
        ...current,
        revision: current.revision + 1,
        presets: [{ ...current.presets[0], settings: req.payload.settings }]
      };
      expect(sent.at(-2)).toMatchObject({
        id: req.id,
        ok: true,
        payload: { applied: true, conflict: false, ...updated }
      });
      expect(sent.at(-1)).toMatchObject({
        type: 'impl-presets-snapshot',
        payload: updated
      });
      expect(snapshot).not.toHaveBeenCalled();
      expect(clearAppliedExecPreset).not.toHaveBeenCalled();
      expect(fanoutWorkerQueue).not.toHaveBeenCalled();
      expect(workspaces.map((workspace) => store.snapshot(workspace))).toEqual(
        queues
      );
    }
  );

  test('rejects a different name even when trimming would match', () => {
    const { ws, sent, current, store, queues, req } = appliedUpdateFixture();
    req.payload.name = ` ${req.payload.name} `;

    handleImplPresetUpdate(ws, req);

    expect(sent.at(-1).payload).toEqual({
      applied: false,
      conflict: false,
      reason: 'invalid',
      ...current
    });
    expect(getWorkerRuntime().execPresetCoordinator.snapshot()).toEqual(
      current
    );
    expect(workspaces.map((workspace) => store.snapshot(workspace))).toEqual(
      queues
    );
    expect(fanoutWorkerQueue).not.toHaveBeenCalled();
  });

  test('clears applied records in both workspaces when the flag is false', () => {
    const { ws, sent, store, queues, req } = appliedUpdateFixture();
    req.payload.keep_applied_records = false;

    handleImplPresetUpdate(ws, req);

    expect(sent.at(-1).payload.applied).toBe(true);
    for (const [index, workspace] of workspaces.entries()) {
      const queue = store.snapshot(workspace);
      expect(queue).toMatchObject({
        revision: queues[index].revision + 1,
        applied_exec_preset: null
      });
      expect(fanoutWorkerQueue).toHaveBeenCalledWith(workspace, queue);
    }
  });

  test.each(['true', 1, null])(
    'rejects a %j flag before judging a stale revision',
    (flag) => {
      const { ws, sent, current, store, queues, req } = appliedUpdateFixture();
      const file_path = execPresetsFilePath();
      const saved = fs.readFileSync(file_path, 'utf8');

      handleImplPresetUpdate(ws, {
        ...req,
        payload: {
          ...req.payload,
          expected_revision: current.revision - 1,
          keep_applied_records: flag
        }
      });

      expect(sent.at(-1).payload).toEqual({
        applied: false,
        conflict: false,
        reason: 'invalid',
        ...current
      });
      expect(fs.readFileSync(file_path, 'utf8')).toBe(saved);
      expect(workspaces.map((workspace) => store.snapshot(workspace))).toEqual(
        queues
      );
      expect(fanoutWorkerQueue).not.toHaveBeenCalled();
    }
  );

  test('reports a stale revision before rejecting a different name', () => {
    const { ws, sent, current, store, queues, req } = appliedUpdateFixture();
    const file_path = execPresetsFilePath();
    const saved = fs.readFileSync(file_path, 'utf8');
    req.payload.expected_revision = current.revision - 1;
    req.payload.name = 'Renamed';

    handleImplPresetUpdate(ws, req);

    expect(sent.at(-1).payload).toEqual({
      applied: false,
      conflict: true,
      ...current
    });
    expect(fs.readFileSync(file_path, 'utf8')).toBe(saved);
    expect(workspaces.map((workspace) => store.snapshot(workspace))).toEqual(
      queues
    );
    expect(fanoutWorkerQueue).not.toHaveBeenCalled();
  });
});

describe('retired 12-key preset protocol', () => {
  test.each([
    'exec-preset-create',
    'exec-preset-update',
    'exec-preset-delete',
    'apply-exec-preset',
    'subscribe-exec-presets',
    'unsubscribe-exec-presets',
    'worker-queue-set-default-exec-preset'
  ])('no longer accepts %s as a message type', (type) => {
    expect(MESSAGE_TYPES).not.toContain(type);
  });

  test('exposes no legacy 12-key handler from the preset channel', async () => {
    const handlers = await import('./exec-preset-handlers.js');

    expect(/** @type {any} */ (handlers).handleApplyExecPreset).toBeUndefined();
    expect(
      /** @type {any} */ (handlers).buildApplyExecPresetArgs
    ).toBeUndefined();
  });
});

describe('broadcastImplPresets', () => {
  test('pushes the current snapshot to a subscriber with no client mutation', () => {
    const { ws, sent } = fakeWs();
    seedPreset(ws, sent, { impl_runtime: 'codex' });
    handleSubscribeImplPresets(ws, {
      id: 'sub',
      type: 'subscribe-impl-presets',
      payload: { id: 'client-1' }
    });
    const before = sent.length;

    broadcastImplPresets();

    const pushed = sent[sent.length - 1];
    expect(sent.length).toBe(before + 1);
    expect(pushed.payload.type).toBe('impl-presets-snapshot');
    expect(
      pushed.payload.presets.map((/** @type {any} */ p) => p.name)
    ).toEqual(['프리셋']);
  });
});

describe('buildApplyImplPresetArgs', () => {
  test('writes every pin key in canonical order with one update argv', () => {
    const args = buildApplyImplPresetArgs(
      'UI-1',
      {
        impl_dispatch: 'delegated',
        impl_effort: 'high',
        orchestration_model: 'sol'
      },
      'preset-1'
    );

    const named = args
      .slice(2)
      .filter((_, index) => index % 2 === 1)
      .map((value) => value.split('=')[0]);
    expect(named).toEqual([
      'orchestration_runtime',
      'orchestration_model',
      'orchestration_effort',
      'orchestration_speed',
      'impl_review_model',
      'impl_review_effort',
      'impl_review_speed',
      'impl_dispatch',
      'impl_runtime',
      'impl_model',
      'impl_effort',
      'impl_speed',
      'applied_exec_preset'
    ]);
    expect(args).toContain('impl_dispatch=delegated');
    expect(args).toContain('impl_effort=high');
    expect(args.slice(2, 10)).toEqual([
      '--unset-metadata',
      'orchestration_runtime',
      '--set-metadata',
      'orchestration_model=sol',
      '--unset-metadata',
      'orchestration_effort',
      '--unset-metadata',
      'orchestration_speed'
    ]);
  });

  test('unsets exactly the 12 pin keys for an empty preset', () => {
    const args = buildApplyImplPresetArgs('UI-1', {}, 'preset-1');

    const named = args.slice(2, -2).filter((_, index) => index % 2 === 1);
    expect(named).toHaveLength(12);
    expect(named).not.toContain('workflow_mode');
    expect(named.slice(0, 4)).toEqual([
      'orchestration_runtime',
      'orchestration_model',
      'orchestration_effort',
      'orchestration_speed'
    ]);
    expect(args.slice(2, -2).filter((_, index) => index % 2 === 0)).toEqual(
      Array(12).fill('--unset-metadata')
    );
  });

  test('records the preset identity in the same argv as the pins', () => {
    const args = buildApplyImplPresetArgs('UI-1', {}, 'preset-1');

    expect(args.slice(-2)).toEqual([
      '--set-metadata',
      'applied_exec_preset=preset-1'
    ]);
  });

  test('keeps the identity key out of the 17 replaced pin keys', () => {
    const args = buildApplyImplPresetArgs('UI-1', {}, 'preset-1');

    expect(BEAD_PIN_KEYS).not.toContain(APPLIED_EXEC_PRESET_KEY);
    expect(
      args.filter((value) => value.startsWith(`${APPLIED_EXEC_PRESET_KEY}=`))
    ).toHaveLength(1);
  });
});

describe('handleApplyImplPreset (Bead metadata path)', () => {
  test.each([undefined, 'spec_backed', 'full_plan'])(
    'replaces general orchestration pins for route %s',
    async (route) => {
      const { ws, sent } = fakeWs();
      const preset_id = seedPreset(ws, sent, {
        orchestration_model: 'astra',
        orchestration_effort: 'ultra'
      });
      runBdJsonProjectedInWorkspace.mockResolvedValue({
        ok: true,
        data: {
          id: 'UI-1',
          metadata: {
            route,
            orchestration_model: 'sol',
            orchestration_speed: 'fast'
          }
        }
      });
      runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

      await handleApplyImplPreset(ws, {
        id: 'apply',
        type: 'apply-impl-preset',
        payload: { id: 'UI-1', preset_id, expected_revision: 1 }
      });

      const args = runBdInWorkspace.mock.calls[0][1];
      expect(args.slice(2, 10)).toEqual([
        '--unset-metadata',
        'orchestration_runtime',
        '--set-metadata',
        'orchestration_model=astra',
        '--set-metadata',
        'orchestration_effort=ultra',
        '--unset-metadata',
        'orchestration_speed'
      ]);
      expect(
        args.some((/** @type {string} */ arg) => arg.includes('quick_fix_'))
      ).toBe(false);
    }
  );

  test('projects a quick_fix preset onto canonical pins of a quick_fix issue', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      {
        orchestration_model: 'sol',
        orchestration_effort: 'ultra',
        orchestration_speed: 'fast'
      },
      'quick_fix'
    );
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-1', metadata: { route: 'quick_fix' } }
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    const args = runBdInWorkspace.mock.calls[0][1];
    expect(args.slice(2, 10)).toEqual([
      '--unset-metadata',
      'orchestration_runtime',
      '--set-metadata',
      'orchestration_model=sol',
      '--set-metadata',
      'orchestration_effort=ultra',
      '--set-metadata',
      'orchestration_speed=fast'
    ]);
    expect(
      args.some((/** @type {string} */ arg) => arg.includes('quick_fix_'))
    ).toBe(false);
  });

  test('keeps existing spec and plan review pins on an issue apply', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'codex', impl_model: 'sol' },
      'quick_fix'
    );
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: {
        id: 'UI-1',
        metadata: {
          route: 'quick_fix',
          spec_review_model: 'codex',
          plan_review_model: 'fable'
        }
      }
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    const named = runBdInWorkspace.mock.calls[0][1]
      .slice(2, -6)
      .filter(
        (/** @type {string} */ _value, /** @type {number} */ index) =>
          index % 2 === 1
      )
      .map((/** @type {string} */ value) => value.split('=')[0]);
    expect(named).not.toContain('spec_review_model');
    expect(named).not.toContain('plan_review_model');
    expect(named).toEqual([
      'orchestration_runtime',
      'orchestration_model',
      'orchestration_effort',
      'orchestration_speed',
      'impl_dispatch',
      'impl_runtime',
      'impl_model',
      'impl_effort',
      'impl_speed',
      'impl_review_model',
      'impl_review_effort',
      'impl_review_speed'
    ]);
  });

  test.each([
    [
      'quick_fix',
      /** @type {'quick_fix'} */ ('quick_fix'),
      { orchestration_model: 'opus', orchestration_effort: 'ultra' },
      'invalid_orchestration_effort'
    ],
    [
      'spec_backed',
      /** @type {'general'} */ ('general'),
      { orchestration_model: 'opus', orchestration_effort: 'ultra' },
      'invalid_orchestration_effort'
    ]
  ])(
    'rejects incompatible %s orchestration projection before writing',
    async (route, applies_to, settings, reason) => {
      const { ws, sent } = fakeWs();
      const preset_id = 'prior';
      const file = execPresetsFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          revision: 1,
          presets: [{ id: preset_id, name: '이전 조합', settings, applies_to }]
        })
      );
      runBdJsonProjectedInWorkspace.mockResolvedValue({
        ok: true,
        data: { id: 'UI-1', metadata: { route } }
      });

      await handleApplyImplPreset(ws, {
        id: 'apply',
        type: 'apply-impl-preset',
        payload: { id: 'UI-1', preset_id, expected_revision: 1 }
      });

      expect(sent[sent.length - 1].error.code).toBe('impl_preset_incompatible');
      expect(sent[sent.length - 1].error.message).toContain(reason);
      expect(runBdInWorkspace).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['quick_fix', /** @type {'general'} */ ('general')],
    ['spec_backed', /** @type {'quick_fix'} */ ('quick_fix')],
    [undefined, /** @type {'quick_fix'} */ ('quick_fix')]
  ])(
    'refuses route %s with a %s preset before any write',
    async (route, applies_to) => {
      const { ws, sent } = fakeWs();
      const preset_id = seedPreset(
        ws,
        sent,
        { impl_runtime: 'codex' },
        applies_to
      );
      runBdJsonProjectedInWorkspace.mockResolvedValue({
        ok: true,
        data: { id: 'UI-1', metadata: { route } }
      });

      await handleApplyImplPreset(ws, {
        id: 'apply',
        type: 'apply-impl-preset',
        payload: { id: 'UI-1', preset_id, expected_revision: 1 }
      });

      expect(sent[sent.length - 1].error.code).toBe('preset_route_mismatch');
      expect(runBdInWorkspace).not.toHaveBeenCalled();
    }
  );

  test('derives the implementation runtime from a model-only preset', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_model: 'sol' });
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-1', metadata: { route: 'spec_backed' } }
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(runBdInWorkspace.mock.calls[0][1]).toContain('impl_runtime=codex');
  });

  test('keeps an explicit runtime above the derived one', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {
      impl_runtime: 'auto',
      impl_model: 'auto'
    });
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-1', metadata: { route: 'spec_backed' } }
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(runBdInWorkspace.mock.calls[0][1]).toContain('impl_runtime=auto');
  });

  test('pins the preset onto the bead and replies with the readback issue', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {
      impl_review_speed: 'fast',
      impl_dispatch: 'delegated',
      impl_runtime: 'auto'
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      protocol: { format: 'bare', schema_version: null },
      data: {
        id: 'UI-1',
        metadata: {
          impl_review_speed: 'fast',
          impl_dispatch: 'delegated'
        }
      }
    });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(runBdInWorkspace).toHaveBeenCalledWith(
      ws,
      buildApplyImplPresetArgs(
        'UI-1',
        {
          impl_review_speed: 'fast',
          impl_dispatch: 'delegated',
          impl_runtime: 'auto'
        },
        preset_id
      ).concat(CHIP_KEY_UNSETS),
      undefined
    );
    const reply = sent[sent.length - 1];
    expect(reply.ok).toBe(true);
    expect(reply.payload.applied).toBe(true);
    expect(reply.payload.issue.id).toBe('UI-1');
    expect(reply.payload).not.toHaveProperty('skipped_orchestration_keys');
    expect(Object.keys(reply.payload).sort()).toEqual([
      'applied',
      'conflict',
      'issue',
      'revision'
    ]);
  });

  test('records the applied preset id on the bead in the same update', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_dispatch: 'main' });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-1', metadata: {} }
    });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(runBdInWorkspace).toHaveBeenCalledTimes(1);
    expect(runBdInWorkspace.mock.calls[0][1]).toContain(
      `${APPLIED_EXEC_PRESET_KEY}=${preset_id}`
    );
  });

  test('reports a conflict without touching bd when the revision is stale', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_dispatch: 'main' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 0 }
    });

    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[sent.length - 1].payload.conflict).toBe(true);
  });

  test('errors when the preset id is unknown', async () => {
    const { ws, sent } = fakeWs();
    seedPreset(ws, sent, { impl_dispatch: 'main' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id: 'nope', expected_revision: 1 }
    });

    expect(sent[sent.length - 1].error.code).toBe('impl_preset_missing');
  });

  test('reports a bd update failure without claiming an apply', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_dispatch: 'main' });
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-1', metadata: {} }
    });
    runBdInWorkspace.mockResolvedValue({ code: 1, stderr: 'bd exploded' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(sent[sent.length - 1].error.code).toBe('bd_update_failed');
  });

  test('maps quick_fix preset values onto a quick_fix issue pin', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_model: 'sol', impl_effort: 'high' },
      'quick_fix'
    );
    runBdJsonProjectedInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        data: { id: 'UI-1', metadata: { route: 'quick_fix' } }
      })
      .mockResolvedValueOnce({ ok: true, data: { id: 'UI-1' } });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(runBdInWorkspace).toHaveBeenCalledWith(
      ws,
      buildApplyImplPresetArgs(
        'UI-1',
        {
          impl_runtime: 'codex',
          impl_model: 'sol',
          impl_effort: 'high'
        },
        preset_id,
        QUICK_FIX_PRESET_KEYS
      ).concat(CHIP_KEY_UNSETS),
      undefined
    );
  });

  test('rejects an incompatible quick_fix issue pin', async () => {
    // `impl_dispatch: main` suspends the STORE's coherence check, so this pair
    // reaches the pin path, where a Bead's target must still be coherent.
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_dispatch: 'main', impl_runtime: 'claude', impl_model: 'sol' },
      'quick_fix'
    );
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-1', metadata: { route: 'quick_fix' } }
    });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(sent[sent.length - 1].error.code).toBe('impl_preset_incompatible');
    expect(sent[sent.length - 1].error.message).toContain(
      'provider_model_mismatch'
    );
    expect(runBdInWorkspace).not.toHaveBeenCalled();
  });
});

describe('handleApplyImplPresetGlobal (profile replacement path)', () => {
  test('writes quick fix review kv keys on a quick fix workspace apply', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      {
        impl_review_model: 'astra',
        impl_review_effort: 'xhigh',
        impl_review_speed: 'fast'
      },
      'quick_fix'
    );
    const initial = {
      schema: 1,
      impl_review_model: 'fable',
      spec_review_model: 'codex'
    };
    const expected = {
      ...initial,
      quick_fix_impl_review_model: 'astra',
      quick_fix_impl_review_effort: 'xhigh',
      quick_fix_impl_review_speed: 'fast'
    };
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: initial })
      .mockResolvedValueOnce({ ok: true, value: expected });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply',
      type: 'apply-impl-preset-global',
      payload: { preset_id, expected_revision: 1, expected_queue_revision: 0 }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual(expected);
    expect(sent.at(-1).payload).toMatchObject({ applied: true });
  });

  test('clears quick fix review kv keys when the quick fix preset omits them', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {}, 'quick_fix');
    const expected = { schema: 1, impl_review_model: 'fable' };
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ...expected,
          quick_fix_impl_review_model: 'astra',
          quick_fix_impl_review_effort: 'xhigh',
          quick_fix_impl_review_speed: 'fast'
        }
      })
      .mockResolvedValueOnce({ ok: true, value: expected });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply',
      type: 'apply-impl-preset-global',
      payload: { preset_id, expected_revision: 1, expected_queue_revision: 0 }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual(expected);
  });
  test('replaces the general kv and queue values and publishes the updated queue', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {
      impl_runtime: 'codex',
      orchestration_model: 'sol'
    });
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: {
          schema: 1,
          workflow_mode: 'fast_track',
          spec_review_model: 'claude',
          impl_dispatch: 'delegated',
          quick_fix_impl_model: 'terra'
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          schema: 1,
          workflow_mode: 'fast_track',
          impl_runtime: 'codex',
          quick_fix_impl_model: 'terra'
        }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    // `impl_dispatch` is not a kv key (UI-bu6d §6), so the writer neither
    // stores nor clears one a previous version left behind — and the readback
    // below drops it rather than reporting it as a workspace default.
    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      {
        schema: 1,
        impl_dispatch: 'delegated',
        spec_review_model: 'claude',
        workflow_mode: 'fast_track',
        impl_runtime: 'codex',
        quick_fix_impl_model: 'terra'
      }
    );
    const reply = sent[sent.length - 1];
    expect(reply.payload).toMatchObject({
      applied: true,
      queue_applied: true,
      values: {
        workflow_mode: 'fast_track',
        impl_runtime: 'codex',
        quick_fix_impl_model: 'terra'
      },
      queue: {
        revision: 2,
        orchestration_model: 'sol',
        orchestration_effort: null,
        orchestration_speed: null
      }
    });
    expect(reply.payload).not.toHaveProperty('lane');
    expect(reply.payload).not.toHaveProperty('skipped_keys');
    expect(fanoutWorkerQueue).toHaveBeenCalledWith(
      '/workspace',
      expect.objectContaining({
        revision: 2,
        orchestration_model: 'sol',
        orchestration_effort: null,
        orchestration_speed: null
      })
    );
  });

  test('preserves the queue quick_fix orchestration keys during a general apply', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { orchestration_model: 'sol' });
    const store = getWorkerRuntime().queueStore;
    store.setOrchestrationDefaults('/workspace', {
      expected_revision: 0,
      values: {
        quick_fix_orchestration_model: 'astra',
        quick_fix_orchestration_effort: 'xhigh'
      }
    });
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 1
      }
    });

    expect(store.snapshot('/workspace')).toMatchObject({
      orchestration_model: 'sol',
      quick_fix_orchestration_model: 'astra',
      quick_fix_orchestration_effort: 'xhigh'
    });
  });

  test('stores a quick_fix preset under the prefixed kv and queue names', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      {
        orchestration_model: 'astra',
        impl_dispatch: 'delegated',
        impl_runtime: 'codex',
        impl_model: 'sol'
      },
      'quick_fix'
    );
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'claude', workflow_mode: 'standard' }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          schema: 1,
          impl_runtime: 'claude',
          workflow_mode: 'standard',
          quick_fix_impl_dispatch: 'delegated',
          quick_fix_impl_runtime: 'codex',
          quick_fix_impl_model: 'sol'
        }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual({
      schema: 1,
      workflow_mode: 'standard',
      impl_runtime: 'claude',
      quick_fix_impl_dispatch: 'delegated',
      quick_fix_impl_runtime: 'codex',
      quick_fix_impl_model: 'sol'
    });
    expect(getWorkerRuntime().queueStore.snapshot('/workspace')).toMatchObject({
      orchestration_model: null,
      quick_fix_orchestration_model: 'astra',
      quick_fix_orchestration_effort: null,
      quick_fix_orchestration_speed: null
    });
  });

  test('unsets an absent quick_fix kv key during a quick_fix apply', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'codex' },
      'quick_fix'
    );
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, quick_fix_impl_model: 'terra' }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, quick_fix_impl_runtime: 'codex' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual({
      schema: 1,
      quick_fix_impl_runtime: 'codex'
    });
  });

  test.each([
    'workflow_mode',
    'bdui_url',
    'base_sync_accept_local_commits',
    'spec_review_model'
  ])(
    'preserves the non-profile session key %s during a quick_fix apply',
    async (key) => {
      const values = {
        workflow_mode: 'fast_track',
        bdui_url: 'http://example.test',
        base_sync_accept_local_commits: true,
        spec_review_model: 'codex'
      };
      const { ws, sent } = fakeWs();
      const preset_id = seedPreset(
        ws,
        sent,
        { impl_runtime: 'codex' },
        'quick_fix'
      );
      kvGetJsonInWorkspace.mockResolvedValue({
        ok: true,
        value: { schema: 1, ...values, quick_fix_impl_runtime: 'codex' }
      });
      kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

      await handleApplyImplPresetGlobal(ws, {
        id: 'apply-global',
        type: 'apply-impl-preset-global',
        payload: {
          preset_id,
          expected_revision: 1,
          expected_queue_revision: 0
        }
      });

      expect(kvSetJsonInWorkspace.mock.calls[0][2]).toHaveProperty(
        key,
        /** @type {Record<string, unknown>} */ (values)[key]
      );
    }
  );

  test('rejects a lane payload before touching kv', async () => {
    const { ws, sent } = fakeWs();

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-with-lane',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id: 'preset',
        expected_revision: 1,
        expected_queue_revision: 0,
        lane: 'general'
      }
    });

    expect(sent[sent.length - 1].error.code).toBe('bad_request');
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('clears a session key the preset does not carry', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_speed: 'fast' }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      { schema: 1, impl_runtime: 'codex' }
    );
  });

  test('never writes impl_dispatch into the workspace kv layer', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {
      impl_dispatch: 'main',
      impl_runtime: 'codex'
    });
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual({
      schema: 1,
      impl_runtime: 'codex'
    });
  });

  test('preserves the five quick_fix kv keys during a general apply', async () => {
    const quick_fix_values = {
      quick_fix_impl_dispatch: 'delegated',
      quick_fix_impl_runtime: 'codex',
      quick_fix_impl_model: 'terra',
      quick_fix_impl_effort: 'high',
      quick_fix_impl_speed: 'default'
    };
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, ...quick_fix_values }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex', ...quick_fix_values }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual({
      schema: 1,
      impl_runtime: 'codex',
      ...quick_fix_values
    });
  });

  test('preserves spec and plan review kv on a general workspace apply', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_speed: 'fast' });
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: {
          schema: 1,
          spec_review_model: 'codex',
          plan_review_model: 'fable'
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          schema: 1,
          impl_speed: 'fast',
          spec_review_model: 'codex',
          plan_review_model: 'fable'
        }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual({
      schema: 1,
      impl_speed: 'fast',
      spec_review_model: 'codex',
      plan_review_model: 'fable'
    });
  });

  test('rejects an unknown lane before touching kv', async () => {
    const { ws, sent } = fakeWs();

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-unknown-lane',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id: 'preset',
        expected_revision: 1,
        expected_queue_revision: 0,
        lane: 'review'
      }
    });

    expect(sent[sent.length - 1].error.code).toBe('bad_request');
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('refuses the kv apply when the initial queue revision conflicts', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {
      impl_runtime: 'codex',
      orchestration_model: 'sol'
    });
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, impl_runtime: 'codex' }
    });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global-first',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });
    fanoutWorkerQueue.mockClear();

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global-conflict',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    const reply = sent[sent.length - 1];
    expect(reply.ok).toBe(true);
    expect(reply.payload).toMatchObject({
      applied: false,
      conflict: false,
      queue_applied: false,
      queue_conflict: true,
      values: { impl_runtime: 'codex' },
      queue: { revision: 2, orchestration_model: 'sol' }
    });
    expect(kvSetJsonInWorkspace).toHaveBeenCalledTimes(1);
    expect(fanoutWorkerQueue).not.toHaveBeenCalled();
  });

  test.each([
    [{ preset_id: 'preset', expected_queue_revision: 0 }],
    [{ preset_id: 'preset', expected_revision: 1 }],
    [
      {
        preset_id: 'preset',
        expected_revision: '1',
        expected_queue_revision: 0
      }
    ],
    [
      {
        preset_id: 'preset',
        expected_revision: 1,
        expected_queue_revision: '0'
      }
    ]
  ])('rejects missing or non-integer revisions: %j', async (payload) => {
    const { ws, sent } = fakeWs();

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload
    });

    expect(sent[sent.length - 1].error.code).toBe('bad_request');
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('reports a kv write failure so the dialog can keep its edit state', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_dispatch: 'main' });
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({
      ok: false,
      error: 'read-only db'
    });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(sent[sent.length - 1].error.code).toBe('kv_write_failed');
  });

  test('reports a readback that does not confirm the write', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_speed: 'fast' });
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(sent[sent.length - 1].error.code).toBe('bd_readback_failed');
    expect(sent[sent.length - 1].error.details).toMatchObject({
      phase: 'readback',
      write_applied: true,
      retry_safe: false
    });
  });
});

describe('handleApplyImplPresetGlobal root_dir kv scope (UI-eey2 §9.5)', () => {
  test('reads, writes and reads back the kv of the NAMED repo only', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });
    kvGetJsonAtRoot
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      });
    kvSetJsonAtRoot.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0,
        root_dir: '/other-repo'
      }
    });

    expect(kvGetJsonAtRoot.mock.calls.map((c) => c[0])).toEqual([
      '/other-repo',
      '/other-repo'
    ]);
    expect(kvSetJsonAtRoot).toHaveBeenCalledWith(
      '/other-repo',
      'workflow_session_defaults',
      { schema: 1, impl_runtime: 'codex' }
    );
    // The CONNECTED repo's kv is never touched.
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(fanoutWorkerQueue).toHaveBeenCalledWith(
      '/other-repo',
      expect.anything()
    );
    expect(invalidateSessionDefaults).toHaveBeenCalledWith('/other-repo');
  });

  test('keeps the connection-addressed kv path when no root_dir is named', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0
      }
    });

    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
    expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
    expect(kvSetJsonInWorkspace).toHaveBeenCalled();
    expect(invalidateSessionDefaults).toHaveBeenCalledWith('/workspace');
  });

  test('refuses an unregistered root_dir before touching any kv', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply-global',
      type: 'apply-impl-preset-global',
      payload: {
        preset_id,
        expected_revision: 1,
        expected_queue_revision: 0,
        root_dir: '/not-registered'
      }
    });

    expect(sent[sent.length - 1].error.code).toBe('bad_request');
    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
  });
});

describe('chip preset bindings (design §3.2)', () => {
  test('binds a general preset to a chip and fans the new snapshot', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });
    handleSubscribeImplPresets(ws, {
      id: 'sub',
      type: 'subscribe-impl-presets',
      payload: { id: 'exec:presets' }
    });
    sent.length = 0;

    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: { expected_revision: 1, chip: 'complex', preset_id }
    });

    expect(sent[0].payload).toMatchObject({ applied: true, revision: 2 });
    expect(sent[0].payload.chip_bindings.complex).toBe(preset_id);
    expect(sent[1].payload.type).toBe('impl-presets-snapshot');
    expect(sent[1].payload.chip_bindings.complex).toBe(preset_id);
  });

  test('refuses a quick_fix preset in the general map with preset_route_mismatch', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'claude' },
      'quick_fix'
    );

    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: { expected_revision: 1, chip: 'complex', preset_id }
    });

    expect(sent[sent.length - 1].error.code).toBe('preset_route_mismatch');
  });

  test('binds a quick_fix preset into the quick fix map and fans both maps', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'claude' },
      'quick_fix'
    );
    handleSubscribeImplPresets(ws, {
      id: 'sub',
      type: 'subscribe-impl-presets',
      payload: { id: 'exec:presets' }
    });
    sent.length = 0;

    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: {
        expected_revision: 1,
        chip: 'complex',
        preset_id,
        applies_to: 'quick_fix'
      }
    });

    expect(sent[0].payload.quick_fix_chip_bindings.complex).toBe(preset_id);
    expect(sent[0].payload.chip_bindings.complex).toBe(null);
    expect(sent[1].payload.quick_fix_chip_bindings.complex).toBe(preset_id);
  });

  test('refuses a general preset in the quick fix map with preset_route_mismatch', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });

    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: {
        expected_revision: 1,
        chip: 'complex',
        preset_id,
        applies_to: 'quick_fix'
      }
    });

    expect(sent[sent.length - 1].error.code).toBe('preset_route_mismatch');
  });

  test('refuses an applies_to outside the vocabulary with bad_request', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });

    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: {
        expected_revision: 1,
        chip: 'complex',
        preset_id,
        applies_to: 'both'
      }
    });

    expect(sent[sent.length - 1].error.code).toBe('bad_request');
  });

  test('unbinds the quick fix map with a null preset id', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'claude' },
      'quick_fix'
    );
    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: {
        expected_revision: 1,
        chip: 'frontend',
        preset_id,
        applies_to: 'quick_fix'
      }
    });
    sent.length = 0;

    handleImplPresetBind(ws, {
      id: 'unbind',
      type: 'impl-preset-bind',
      payload: {
        expected_revision: 2,
        chip: 'frontend',
        preset_id: null,
        applies_to: 'quick_fix'
      }
    });

    expect(sent[0].payload.quick_fix_chip_bindings.frontend).toBe(null);
  });

  test('refuses a chip outside the vocabulary', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });

    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: { expected_revision: 1, chip: 'session', preset_id }
    });

    expect(sent[sent.length - 1].error.code).toBe('bad_request');
  });

  test('unbinds a chip whose preset is deleted', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, { impl_runtime: 'codex' });
    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: { expected_revision: 1, chip: 'backend', preset_id }
    });
    sent.length = 0;

    handleImplPresetDelete(ws, {
      id: 'del',
      type: 'impl-preset-delete',
      payload: { expected_revision: 2, id: preset_id }
    });

    expect(sent[0].payload.chip_bindings.backend).toBe(null);
  });

  test('unbinds a quick fix chip whose preset is deleted', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_runtime: 'claude' },
      'quick_fix'
    );
    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: {
        expected_revision: 1,
        chip: 'backend',
        preset_id,
        applies_to: 'quick_fix'
      }
    });
    sent.length = 0;

    handleImplPresetDelete(ws, {
      id: 'del',
      type: 'impl-preset-delete',
      payload: { expected_revision: 2, id: preset_id }
    });

    expect(sent[0].payload.quick_fix_chip_bindings.backend).toBe(null);
  });
});

describe('chip-preset-toggle (design §4)', () => {
  /**
   * Seed one bound general preset and answer every bd call from one mutable
   * metadata object, so a second toggle reads the first one's write.
   *
   * @param {Record<string, string>} metadata
   * @param {'general'|'quick_fix'} profile - Which profile's preset is bound.
   */
  function boundFixture(metadata = {}, profile = 'general') {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      profile === 'quick_fix'
        ? { impl_runtime: 'claude', impl_effort: 'high' }
        : { impl_runtime: 'codex', impl_model: 'sol' },
      profile
    );
    handleImplPresetBind(ws, {
      id: 'bind',
      type: 'impl-preset-bind',
      payload: {
        expected_revision: 1,
        chip: 'complex',
        preset_id,
        applies_to: profile
      }
    });
    /** @type {Record<string, string>} */
    const state = { ...metadata };
    runBdJsonProjectedInWorkspace.mockImplementation(async () => ({
      ok: true,
      data: { id: 'UI-1', metadata: { ...state } }
    }));
    runBdInWorkspace.mockImplementation(
      async (/** @type {any} */ _ws, /** @type {string[]} */ args) => {
        for (let index = 2; index < args.length; index += 1) {
          if (args[index] === '--set-metadata') {
            const raw = args[index + 1];
            const split = raw.indexOf('=');
            state[raw.slice(0, split)] = raw.slice(split + 1);
          } else if (args[index] === '--unset-metadata') {
            delete state[args[index + 1]];
          }
        }
        return { code: 0, stderr: '' };
      }
    );
    sent.length = 0;
    return { ws, sent, preset_id, state };
  }

  /** @param {any} payload */
  function toggleReq(payload) {
    return {
      id: 'toggle',
      type: /** @type {const} */ ('chip-preset-toggle'),
      payload: { id: 'UI-1', chip: 'complex', expected_revision: 2, ...payload }
    };
  }

  test('applies the bound preset and records the chip and restore point', async () => {
    const { ws, sent, preset_id, state } = boundFixture({
      impl_model: 'terra',
      applied_exec_preset: 'older'
    });

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].payload).toMatchObject({
      applied: 'applied',
      conflict: false,
      revision: 2
    });
    expect(state.chip_preset_source).toBe('complex');
    expect(JSON.parse(state.chip_preset_restore)).toEqual({
      impl_model: 'terra',
      applied_exec_preset: 'older'
    });
    expect(state.applied_exec_preset).toBe(preset_id);
    expect(state.impl_model).toBe('sol');
  });

  test('keeps the first restore point when a later chip apply overwrites', async () => {
    const { ws, state } = boundFixture({ impl_model: 'terra' });
    await handleChipPresetToggle(ws, toggleReq({}));
    const first_point = state.chip_preset_restore;
    state.chip_preset_source = 'frontend';

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(state.chip_preset_restore).toBe(first_point);
  });

  test('restores the pre-click pins on a second click of the same chip', async () => {
    const { ws, sent, state } = boundFixture({ impl_model: 'terra' });
    await handleChipPresetToggle(ws, toggleReq({}));

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].payload).toMatchObject({
      applied: 'restored'
    });
    expect(sent[sent.length - 1].payload).not.toHaveProperty(
      'restore_fallback'
    );
    expect(state).toEqual({ impl_model: 'terra' });
  });

  test('unsets every pin when the restore point is unparsable', async () => {
    const { ws, sent, preset_id, state } = boundFixture({
      impl_model: 'terra',
      chip_preset_source: 'complex',
      chip_preset_restore: '{broken'
    });
    state.applied_exec_preset = preset_id;

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].payload).toMatchObject({
      applied: 'restored',
      restore_fallback: true
    });
    expect(state).toEqual({});
  });

  test('refuses a chip with no binding', async () => {
    const { ws, sent } = boundFixture();
    handleImplPresetBind(ws, {
      id: 'unbind',
      type: 'impl-preset-bind',
      payload: { expected_revision: 2, chip: 'complex', preset_id: null }
    });
    sent.length = 0;

    await handleChipPresetToggle(ws, toggleReq({ expected_revision: 3 }));

    expect(sent[sent.length - 1].error.code).toBe('chip_unbound');
    expect(runBdInWorkspace).not.toHaveBeenCalled();
  });

  test('writes nothing for a quick_fix issue whose quick fix map is unbound', async () => {
    const { ws, sent } = boundFixture({ route: 'quick_fix' });

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].error.code).toBe('chip_unbound');
    expect(runBdInWorkspace).not.toHaveBeenCalled();
  });

  test('writes nothing for a general issue whose general map is unbound', async () => {
    const { ws, sent } = boundFixture({ impl_effort: 'low' }, 'quick_fix');

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].error.code).toBe('chip_unbound');
    expect(runBdInWorkspace).not.toHaveBeenCalled();
  });

  test('applies the quick fix binding to a quick_fix issue', async () => {
    const { ws, sent, preset_id, state } = boundFixture(
      { route: 'quick_fix', impl_effort: 'low', impl_runtime: 'codex' },
      'quick_fix'
    );

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].payload).toMatchObject({
      applied: 'applied',
      conflict: false
    });
    expect(state.applied_exec_preset).toBe(preset_id);
    expect(state.chip_preset_source).toBe('complex');
    expect(state.impl_effort).toBe('high');
    expect(state.impl_runtime).toBe('claude');
  });

  test('restores a quick_fix issue on a second click of the same chip', async () => {
    const { ws, sent, state } = boundFixture(
      { route: 'quick_fix', impl_effort: 'low' },
      'quick_fix'
    );
    await handleChipPresetToggle(ws, toggleReq({}));

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].payload).toMatchObject({
      applied: 'restored'
    });
    expect(state).toEqual({ route: 'quick_fix', impl_effort: 'low' });
  });

  test('reads the general binding for an issue with no route', async () => {
    const { ws, sent, preset_id, state } = boundFixture({});

    await handleChipPresetToggle(ws, toggleReq({}));

    expect(sent[sent.length - 1].payload.applied).toBe('applied');
    expect(state.applied_exec_preset).toBe(preset_id);
  });

  test('carries both maps on a stale preset revision conflict', async () => {
    const { ws, sent } = boundFixture({}, 'quick_fix');

    await handleChipPresetToggle(ws, toggleReq({ expected_revision: 1 }));

    expect(
      sent[sent.length - 1].payload.quick_fix_chip_bindings.complex
    ).not.toBe(null);
  });

  test('carries both maps when the revision moves while the issue is read', async () => {
    const { ws, sent } = boundFixture({ route: 'quick_fix' }, 'quick_fix');
    const read_issue = runBdJsonProjectedInWorkspace.getMockImplementation();
    runBdJsonProjectedInWorkspace.mockImplementationOnce(
      async (/** @type {any[]} */ ...args) => {
        handleImplPresetCreate(ws, {
          id: 'concurrent',
          type: 'impl-preset-create',
          payload: {
            expected_revision: 2,
            name: '동시 생성',
            settings: { impl_runtime: 'codex' },
            applies_to: 'general'
          }
        });
        return read_issue?.(...args);
      }
    );
    sent.length = 0;

    await handleChipPresetToggle(ws, toggleReq({}));

    const payload = sent[sent.length - 1].payload;
    expect(payload).toMatchObject({
      applied: false,
      conflict: true,
      revision: 3
    });
    expect(payload.quick_fix_chip_bindings.complex).not.toBe(null);
    expect(payload.chip_bindings).toEqual({
      complex: null,
      frontend: null,
      backend: null
    });
    expect(runBdInWorkspace).not.toHaveBeenCalled();
  });

  test('answers a stale preset revision with a conflict', async () => {
    const { ws, sent } = boundFixture();

    await handleChipPresetToggle(ws, toggleReq({ expected_revision: 1 }));

    expect(sent[sent.length - 1].payload).toMatchObject({
      applied: false,
      conflict: true,
      revision: 2
    });
    expect(runBdInWorkspace).not.toHaveBeenCalled();
  });

  test('reads and writes the workspace named by root_dir', async () => {
    const { ws, sent } = boundFixture();

    await handleChipPresetToggle(ws, toggleReq({ root_dir: '/other-repo' }));

    expect(sent[sent.length - 1].payload.applied).toBe('applied');
    expect(runBdInWorkspace).toHaveBeenCalledWith(
      ws,
      expect.any(Array),
      expect.objectContaining({ cwd: '/other-repo' })
    );
    expect(runBdJsonProjectedInWorkspace).toHaveBeenCalledWith(
      ws,
      'show',
      ['show', 'UI-1', '--json'],
      expect.objectContaining({ cwd: '/other-repo' })
    );
  });

  test('refuses an unregistered root_dir', async () => {
    const { ws, sent } = boundFixture();

    await handleChipPresetToggle(ws, toggleReq({ root_dir: '/nope' }));

    expect(sent[sent.length - 1].error.code).toBe('bad_request');
    expect(runBdInWorkspace).not.toHaveBeenCalled();
  });

  test('serializes two concurrent toggles of the same issue into apply then restore', async () => {
    const { ws, sent } = boundFixture({ impl_model: 'terra' });

    await Promise.all([
      handleChipPresetToggle(ws, toggleReq({})),
      handleChipPresetToggle(ws, toggleReq({}))
    ]);

    expect(
      sent.filter((entry) => entry.ok).map((entry) => entry.payload.applied)
    ).toEqual(['applied', 'restored']);
  });
});

test.each(['general', 'quick_fix'])(
  'applies automatic review from %s to the canonical issue keys',
  async (profile) => {
    const { ws, sent } = fakeWs();
    const settings = { impl_review_model: 'auto', impl_review_effort: 'auto' };
    const preset_id = seedPreset(
      ws,
      sent,
      settings,
      profile === 'quick_fix' ? 'quick_fix' : 'general'
    );
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: {
        id: 'UI-1',
        metadata: {
          route: profile === 'quick_fix' ? 'quick_fix' : 'spec_backed'
        }
      }
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    expect(sent[0].payload.presets[0].settings).toEqual(settings);
    expect(runBdInWorkspace.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        'impl_review_model=auto',
        'impl_review_effort=auto'
      ])
    );
  }
);

describe('agy presets (UI-ufgo Phase 4)', () => {
  test('stores a chosen agy id as its family and effort on save', () => {
    const { ws, sent } = fakeWs();

    seedPreset(ws, sent, {
      impl_runtime: 'agy',
      impl_model: 'gemini-4-neon-high',
      impl_review_model: 'neon'
    });

    expect(sent[0].payload.presets[0].settings).toEqual({
      impl_runtime: 'agy',
      impl_model: 'neon',
      impl_effort: 'high',
      impl_review_model: 'neon'
    });
  });

  test('pins an agy preset onto a bead as family and effort', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(ws, sent, {
      impl_runtime: 'agy',
      impl_model: 'gemini-4-carbon-xhigh',
      impl_review_model: 'neon'
    });
    runBdJsonProjectedInWorkspace.mockResolvedValue({
      ok: true,
      data: { id: 'UI-1', metadata: { route: 'spec_backed' } }
    });
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });

    await handleApplyImplPreset(ws, {
      id: 'apply',
      type: 'apply-impl-preset',
      payload: { id: 'UI-1', preset_id, expected_revision: 1 }
    });

    const argv = runBdInWorkspace.mock.calls[0][1];
    expect(argv).toEqual(
      expect.arrayContaining([
        'impl_runtime=agy',
        'impl_model=carbon',
        'impl_effort=xhigh',
        'impl_review_model=neon'
      ])
    );
  });

  test('writes a quick_fix agy preset into the prefixed kv keys as family and effort', async () => {
    const { ws, sent } = fakeWs();
    const preset_id = seedPreset(
      ws,
      sent,
      { impl_model: 'gemini-4-argon-medium' },
      'quick_fix'
    );
    const expected = {
      schema: 1,
      quick_fix_impl_runtime: 'agy',
      quick_fix_impl_model: 'argon',
      quick_fix_impl_effort: 'medium'
    };
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({ ok: true, value: expected });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleApplyImplPresetGlobal(ws, {
      id: 'apply',
      type: 'apply-impl-preset-global',
      payload: { preset_id, expected_revision: 1, expected_queue_revision: 0 }
    });

    expect(kvSetJsonInWorkspace.mock.calls[0][2]).toEqual(expected);
  });
});
