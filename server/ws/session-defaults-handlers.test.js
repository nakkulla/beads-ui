import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createExecPresetStore } from '../exec-preset-store.js';
import { commonSet, resolveWorkerUrl } from '../worker-url.js';
import { createExecPresetCoordinator } from '../worker/exec-preset-coordinator.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';

vi.mock('../worker-url.js', () => ({
  resolveWorkerUrl: vi.fn(),
  commonSet: vi.fn()
}));

const kvGetJsonInWorkspace = vi.fn();
const kvSetJsonInWorkspace = vi.fn();
const kvGetJsonAtRoot = vi.fn();
const kvSetJsonAtRoot = vi.fn();
const invalidateSessionDefaults = vi.fn();
const invalidateWorkspaceAccounts = vi.fn();
const tickWorkerQueue = vi.fn();
const recordFollowupPlacement = vi.fn();

const WS_CONN = '/workspace';
const WS_OTHER = '/other-repo';
/** @type {string|undefined} */
let original_state_home;
/** @type {string} */
let tmp_state;

vi.mock('../registry-watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    getAvailableWorkspaces: () => [{ path: WS_CONN }, { path: WS_OTHER }]
  };
});

vi.mock('./context.js', () => ({
  getConnWorkspace: (/** @type {any} */ ws) => ws?.workspace || null,
  readbackFailureDetail: (/** @type {string} */ reason) => ({
    phase: 'readback',
    write_applied: true,
    retry_safe: false,
    reason
  }),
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
  ) => kvSetJsonAtRoot(root, key, value),
  log: () => {}
}));

vi.mock('../worker/attach.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  tickWorkerQueue: (/** @type {string} */ root) => tickWorkerQueue(root)
}));

vi.mock('./monitor-handlers.js', () => ({
  invalidateSessionDefaults: (/** @type {string} */ root) =>
    invalidateSessionDefaults(root),
  invalidateWorkspaceAccounts: (/** @type {string} */ root) =>
    invalidateWorkspaceAccounts(root)
}));

vi.mock('./worker-handlers.js', () => ({
  recordFollowupPlacement: (
    /** @type {string} */ root,
    /** @type {boolean|null} */ value
  ) => recordFollowupPlacement(root, value)
}));

const {
  handleGetSessionDefaults,
  handleGetWorkspaceAccounts,
  handleSetSessionDefaults,
  handleSetWorkerUrlCommon,
  handleSetWorkspaceAccounts
} = await import('./session-defaults-handlers.js');

/** @returns {{ ws: any, sent: any[] }} */
function fakeWs() {
  /** @type {any[]} */
  const sent = [];
  return {
    ws: {
      workspace: { root_dir: WS_CONN },
      /** @param {string} message */
      send(message) {
        sent.push(JSON.parse(message));
      }
    },
    sent
  };
}

beforeEach(() => {
  vi.mocked(resolveWorkerUrl)
    .mockReset()
    .mockResolvedValue({
      status: 'unavailable',
      error: { code: 'helper_unavailable' }
    });
  vi.mocked(commonSet).mockReset();
  original_state_home = process.env.XDG_STATE_HOME;
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-session-preset-'));
  process.env.XDG_STATE_HOME = tmp_state;
  __resetWorkerRuntimeForTest();
  kvGetJsonInWorkspace.mockReset();
  kvSetJsonInWorkspace.mockReset();
  kvGetJsonAtRoot.mockReset();
  kvSetJsonAtRoot.mockReset();
  invalidateSessionDefaults.mockReset();
  invalidateWorkspaceAccounts.mockReset();
  tickWorkerQueue.mockReset().mockResolvedValue(undefined);
  recordFollowupPlacement.mockReset();
});

afterEach(() => {
  __resetWorkerRuntimeForTest();
  if (original_state_home === undefined) {
    delete process.env.XDG_STATE_HOME;
  } else {
    process.env.XDG_STATE_HOME = original_state_home;
  }
  removeTempDir(tmp_state);
  vi.restoreAllMocks();
});

test('rejects a concurrent writer that opened the same workspace account revision', async () => {
  const { ws, sent } = fakeWs();
  let value = { schema: 1, codex_account: 'original' };
  kvGetJsonAtRoot.mockImplementation(async () => ({
    ok: true,
    value,
    found: true
  }));
  kvSetJsonAtRoot.mockImplementation(async (_root, _key, next) => {
    value = next;
    return { ok: true };
  });
  const read = () =>
    handleGetWorkspaceAccounts(ws, {
      id: 'read',
      type: 'get-workspace-accounts',
      payload: { root_dir: WS_OTHER, with_revision: true }
    });
  await read();
  const { revision } = sent[0].payload;
  /** @param {string} account */
  const save = (account) =>
    handleSetWorkspaceAccounts(ws, {
      id: account,
      type: 'set-workspace-accounts',
      payload: {
        root_dir: WS_OTHER,
        expected_revision: revision,
        values: { codex_account: account }
      }
    });

  await Promise.all([save('first'), save('second')]);
  await read();

  expect(sent[0].payload.root_dir).toBe(WS_OTHER);
  expect(sent[1].ok).toBe(true);
  expect(sent[2].error.code).toBe('revision_conflict');
  expect(sent[3].payload.revision).not.toBe(revision);
  expect(sent[3].payload.values.codex_account).toBe('first');
  expect(kvSetJsonAtRoot).toHaveBeenCalledTimes(1);
});

describe('session defaults preset identity', () => {
  function changedDefaultsFixture() {
    const store = getWorkerRuntime().queueStore;
    const applied_exec_preset = {
      id: 'missing',
      name: 'Profile',
      revision: 1,
      applied_at: 10
    };
    store.setOrchestrationDefaults(WS_OTHER, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset
    });
    kvGetJsonAtRoot
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'claude' }
      });
    kvSetJsonAtRoot.mockResolvedValue({ ok: true });
    const req = {
      id: 'set',
      type: /** @type {const} */ ('set-session-defaults'),
      payload: { root_dir: WS_OTHER, values: { impl_runtime: 'claude' } }
    };
    return { ...fakeWs(), store, req, applied_exec_preset };
  }

  test('clears identity using the latest revision after the first CAS conflicts', async () => {
    const { ws, sent, store, req } = changedDefaultsFixture();
    const clear = store.clearAppliedExecPreset.bind(store);
    const clearAppliedExecPreset = vi
      .spyOn(store, 'clearAppliedExecPreset')
      .mockImplementationOnce((workspace, input) => {
        store.setOrchestrationDefaults(workspace, {
          expected_revision: store.snapshot(workspace).revision,
          values: { orchestration_effort: 'high' }
        });
        return clear(workspace, input);
      });
    kvSetJsonAtRoot.mockImplementation(async () => {
      expect(store.snapshot(WS_OTHER).applied_exec_preset).toBeNull();
      store.setOrchestrationDefaults(WS_OTHER, {
        expected_revision: 3,
        values: { orchestration_effort: null }
      });
      return { ok: true };
    });

    await handleSetSessionDefaults(ws, req);

    expect(clearAppliedExecPreset.mock.calls).toEqual([
      [WS_OTHER, { expected_revision: 1, applies_to: ['general'] }],
      [WS_OTHER, { expected_revision: 2, applies_to: ['general'] }]
    ]);
    expect(store.snapshot(WS_OTHER)).toMatchObject({
      applied_exec_preset: null,
      revision: 4
    });
    expect(sent.at(-1)).toMatchObject({
      ok: true,
      payload: {
        root_dir: WS_OTHER,
        preset_clear: { before: 2, after: 3 },
        values: { impl_runtime: 'claude' }
      }
    });
  });

  test.each(['conflict', 'exception'])(
    'refuses the settings write when the retry fails with %s',
    async (failure) => {
      const { ws, sent, store, req, applied_exec_preset } =
        changedDefaultsFixture();
      const clear = store.clearAppliedExecPreset.bind(store);
      let calls = 0;
      const clearAppliedExecPreset = vi
        .spyOn(store, 'clearAppliedExecPreset')
        .mockImplementation((workspace, input) => {
          calls++;
          if (calls === 2 && failure === 'exception') {
            throw new Error('queue unavailable');
          }
          store.setOrchestrationDefaults(workspace, {
            expected_revision: store.snapshot(workspace).revision,
            values: { orchestration_effort: calls === 1 ? 'high' : null }
          });
          return clear(workspace, input);
        });

      await handleSetSessionDefaults(ws, req);

      expect(clearAppliedExecPreset).toHaveBeenCalledTimes(2);
      expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
      expect(kvGetJsonAtRoot).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        ok: false,
        error: { code: 'queue_write_failed' }
      });
      expect(store.snapshot(WS_OTHER).applied_exec_preset).toEqual(
        applied_exec_preset
      );
    }
  );

  test.each(['exception', 'rejection'])(
    'refuses the settings write when the first clear fails with %s',
    async (failure) => {
      const { ws, sent, store, req } = changedDefaultsFixture();
      const clearAppliedExecPreset = vi
        .spyOn(store, 'clearAppliedExecPreset')
        .mockImplementationOnce(() => {
          if (failure === 'exception') {
            throw new Error('queue unavailable');
          }
          return {
            ok: false,
            conflict: false,
            queue: store.snapshot(WS_OTHER)
          };
        });

      await handleSetSessionDefaults(ws, req);

      expect(clearAppliedExecPreset).toHaveBeenCalledTimes(1);
      expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
      expect(sent.at(-1)).toMatchObject({
        ok: false,
        error: { code: 'queue_write_failed' }
      });
    }
  );

  test('keeps the queue revision when identity is already null', async () => {
    const { ws, store, req } = changedDefaultsFixture();
    store.clearAppliedExecPreset(WS_OTHER, { expected_revision: 1 });
    const clearAppliedExecPreset = vi.spyOn(store, 'clearAppliedExecPreset');

    await handleSetSessionDefaults(ws, req);

    expect(clearAppliedExecPreset).not.toHaveBeenCalled();
    expect(store.snapshot(WS_OTHER).revision).toBe(2);
    expect(kvSetJsonAtRoot).toHaveBeenCalledTimes(1);
  });

  test('skips the retry when another writer has already cleared identity', async () => {
    const { ws, sent, store, req } = changedDefaultsFixture();
    const clear = store.clearAppliedExecPreset.bind(store);
    const clearAppliedExecPreset = vi
      .spyOn(store, 'clearAppliedExecPreset')
      .mockImplementationOnce((workspace, input) => {
        clear(workspace, input);
        return clear(workspace, input);
      });

    await handleSetSessionDefaults(ws, req);

    expect(clearAppliedExecPreset).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS_OTHER).applied_exec_preset).toBeNull();
    expect(sent.at(-1).ok).toBe(true);
    expect(sent.at(-1).payload).not.toHaveProperty('preset_clear');
  });

  test.each([
    ['declared', { impl_runtime: 'claude' }, true],
    ['same', { impl_runtime: 'codex' }, false],
    ['undeclared', { impl_effort: 'high' }, false],
    ['cleared', { impl_runtime: null }, true],
    ['missing', { impl_effort: 'high' }, true],
    ['unreadable', { impl_effort: 'high' }, true],
    ['missing-same', { impl_runtime: 'codex' }, false],
    ['write-failed', { impl_runtime: 'claude' }, true],
    ['readback-same', { impl_runtime: 'claude' }, true],
    ['readback-failed', { impl_runtime: 'claude' }, true]
  ])(
    'updates identity only for changed owned keys: %s',
    async (kind, values, clears) => {
      const runtime = getWorkerRuntime();
      const created = runtime.execPresetCoordinator.create({
        expected_revision: 0,
        name: 'Profile',
        settings: { impl_runtime: 'codex' }
      });
      const applied_exec_preset = {
        id: created.presets[0].id,
        name: 'Profile',
        revision: 1,
        applied_at: 10
      };
      runtime.queueStore.setOrchestrationDefaults(WS_OTHER, {
        expected_revision: 0,
        values: { orchestration_model: 'sonnet' },
        applied_exec_preset
      });
      if (kind === 'missing' || kind === 'missing-same') {
        runtime.execPresetCoordinator.delete({
          expected_revision: 1,
          id: applied_exec_preset.id
        });
      } else if (kind === 'unreadable') {
        const presetStore = createExecPresetStore();
        vi.spyOn(presetStore, 'snapshot').mockImplementation(() => {
          throw new Error('unreadable');
        });
        const coordinator = createExecPresetCoordinator({
          queueStore: runtime.queueStore,
          presetStore
        });
        vi.spyOn(
          runtime.execPresetCoordinator,
          'changesAppliedExecPreset'
        ).mockImplementation(coordinator.changesAppliedExecPreset);
      }
      const before = { schema: 1, impl_runtime: 'codex' };
      const after =
        kind === 'readback-same' ? before : { ...before, ...values };
      kvGetJsonAtRoot
        .mockResolvedValueOnce({ ok: true, value: before })
        .mockResolvedValueOnce(
          kind === 'readback-failed'
            ? { ok: false, error: 'unreadable' }
            : { ok: true, value: after }
        );
      kvSetJsonAtRoot.mockResolvedValue(
        kind === 'write-failed'
          ? { ok: false, error: 'write failed' }
          : { ok: true }
      );
      const { ws, sent } = fakeWs();

      await handleSetSessionDefaults(ws, {
        id: 'set',
        type: 'set-session-defaults',
        payload: { root_dir: WS_OTHER, values }
      });

      expect(sent.at(-1).ok).toBe(
        !['write-failed', 'readback-same', 'readback-failed'].includes(kind)
      );
      expect(runtime.queueStore.snapshot(WS_OTHER).applied_exec_preset).toEqual(
        clears ? null : applied_exec_preset
      );
    }
  );
});

describe('session defaults profile-scoped identity release', () => {
  /** @param {Record<string, unknown>} values */
  async function writeDefaults(values) {
    const runtime = getWorkerRuntime();
    const general = runtime.execPresetCoordinator.create({
      expected_revision: 0,
      name: '일반',
      settings: { impl_runtime: 'codex' }
    });
    const quick_fix = runtime.execPresetCoordinator.create({
      expected_revision: 1,
      name: 'quick fix',
      applies_to: 'quick_fix',
      settings: { impl_runtime: 'codex' }
    });
    const general_id = general.presets[0].id;
    const quick_fix_id =
      quick_fix.presets.find((preset) => preset.id !== general_id)?.id ?? '';
    const applied_exec_preset = {
      id: general_id,
      name: '일반',
      revision: 2,
      applied_at: 10
    };
    const applied_quick_fix_preset = {
      id: quick_fix_id,
      name: 'quick fix',
      revision: 2,
      applied_at: 20
    };
    runtime.queueStore.setOrchestrationDefaults(WS_OTHER, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' },
      applied_exec_preset,
      applied_quick_fix_preset
    });
    const before = {
      schema: 1,
      impl_runtime: 'codex',
      quick_fix_impl_runtime: 'codex'
    };
    kvGetJsonAtRoot
      .mockResolvedValueOnce({ ok: true, value: before })
      .mockResolvedValueOnce({ ok: true, value: { ...before, ...values } });
    kvSetJsonAtRoot.mockResolvedValue({ ok: true });
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { root_dir: WS_OTHER, values }
    });

    return {
      sent,
      queue: runtime.queueStore.snapshot(WS_OTHER),
      applied_exec_preset,
      applied_quick_fix_preset
    };
  }

  test('releases only the quick_fix record for a quick_fix key edit', async () => {
    const result = await writeDefaults({ quick_fix_impl_runtime: 'claude' });

    expect(result.queue).toMatchObject({
      applied_exec_preset: result.applied_exec_preset,
      applied_quick_fix_preset: null
    });
  });

  test('releases only the general record for a general key edit', async () => {
    const result = await writeDefaults({ impl_runtime: 'claude' });

    expect(result.queue).toMatchObject({
      applied_exec_preset: null,
      applied_quick_fix_preset: result.applied_quick_fix_preset
    });
  });

  test('releases both records for a patch touching both profiles', async () => {
    const result = await writeDefaults({
      impl_runtime: 'claude',
      quick_fix_impl_runtime: 'claude'
    });

    expect(result.queue).toMatchObject({
      applied_exec_preset: null,
      applied_quick_fix_preset: null,
      revision: 2
    });
  });
});

describe('get-session-defaults root_dir (UI-eey2 §9.5)', () => {
  test('reads the named repo kv', async () => {
    kvGetJsonAtRoot.mockResolvedValue({
      ok: true,
      value: { schema: 1, impl_runtime: 'codex' }
    });
    const { ws, sent } = fakeWs();

    await handleGetSessionDefaults(ws, {
      id: 'get',
      type: 'get-session-defaults',
      payload: { root_dir: WS_OTHER }
    });

    expect(kvGetJsonAtRoot).toHaveBeenCalledWith(
      WS_OTHER,
      'workflow_session_defaults'
    );
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].payload.values).toEqual({ impl_runtime: 'codex' });
  });

  test('keeps the connection kv path when no root_dir is named', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    const { ws, sent } = fakeWs();

    await handleGetSessionDefaults(ws, {
      id: 'get',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
    expect(sent[0].payload.values).toEqual({});
  });

  test('reads the spec window switch back with the queue settings', async () => {
    kvGetJsonAtRoot.mockResolvedValue({ ok: true, value: { schema: 1 } });
    getWorkerRuntime().queueStore.setSpecAuthoringAutoOpen(WS_OTHER, {
      expected_revision: 0,
      enabled: false
    });
    const { ws, sent } = fakeWs();

    await handleGetSessionDefaults(ws, {
      id: 'get',
      type: 'get-session-defaults',
      payload: { root_dir: WS_OTHER, with_revision: true, with_queue: true }
    });

    expect(sent[0].payload.queue_settings).toMatchObject({
      revision: 1,
      spec_authoring_auto_open: false,
      spec_authoring_auto_open_effective: false
    });
  });

  test('refuses an unregistered root_dir', async () => {
    const { ws, sent } = fakeWs();

    await handleGetSessionDefaults(ws, {
      id: 'get',
      type: 'get-session-defaults',
      payload: { root_dir: '/nope' }
    });

    expect(sent[0].error.code).toBe('bad_request');
    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
  });
});

describe('set-session-defaults root_dir (UI-eey2 §9.5)', () => {
  test('writes and reads back the named repo kv, then invalidates it', async () => {
    kvGetJsonAtRoot
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      });
    kvSetJsonAtRoot.mockResolvedValue({ ok: true });
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { root_dir: WS_OTHER, values: { impl_runtime: 'codex' } }
    });

    expect(kvSetJsonAtRoot).toHaveBeenCalledWith(
      WS_OTHER,
      'workflow_session_defaults',
      { schema: 1, impl_runtime: 'codex' }
    );
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].payload.values).toEqual({ impl_runtime: 'codex' });
    expect(invalidateSessionDefaults).toHaveBeenCalledWith(WS_OTHER);
  });

  test.each([
    ['off', { followup_auto_placement: false }, [[WS_OTHER, false]]],
    ['nothing about another key', { impl_runtime: 'codex' }, []]
  ])(
    'tells the follow-up cards %s once it was saved',
    async (_name, values, told) => {
      kvGetJsonAtRoot
        .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
        .mockResolvedValueOnce({ ok: true, value: { schema: 1, ...values } });
      kvSetJsonAtRoot.mockResolvedValue({ ok: true });
      const { ws } = fakeWs();

      await handleSetSessionDefaults(ws, {
        id: 'set',
        type: 'set-session-defaults',
        payload: { root_dir: WS_OTHER, values }
      });

      expect(recordFollowupPlacement.mock.calls).toEqual(told);
    }
  );

  test('invalidates the connection repo when no root_dir is named', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { values: { impl_runtime: 'codex' } }
    });

    expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
    expect(invalidateSessionDefaults).toHaveBeenCalledWith(WS_CONN);
  });

  test('refuses an unregistered root_dir before validating values', async () => {
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { root_dir: '/nope', values: { impl_runtime: 'codex' } }
    });

    expect(sent[0].error.code).toBe('bad_request');
    expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
    expect(invalidateSessionDefaults).not.toHaveBeenCalled();
  });

  test('does not invalidate when the write fails', async () => {
    kvGetJsonAtRoot.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonAtRoot.mockResolvedValue({ ok: false, error: 'db locked' });
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { root_dir: WS_OTHER, values: { impl_runtime: 'codex' } }
    });

    expect(sent[0].error.code).toBe('kv_write_failed');
    expect(invalidateSessionDefaults).not.toHaveBeenCalled();
  });

  test('kicks the named repo scheduler after a confirmed write', async () => {
    kvGetJsonAtRoot
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_runtime: 'codex' }
      });
    kvSetJsonAtRoot.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { root_dir: WS_OTHER, values: { impl_runtime: 'codex' } }
    });

    expect(tickWorkerQueue).toHaveBeenCalledWith(WS_OTHER);
  });

  test('leaves the scheduler alone when the write fails', async () => {
    kvGetJsonAtRoot.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonAtRoot.mockResolvedValue({ ok: false, error: 'db locked' });
    const { ws } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { root_dir: WS_OTHER, values: { impl_runtime: 'codex' } }
    });

    expect(tickWorkerQueue).not.toHaveBeenCalled();
  });
});

describe('set-session-defaults agy runtime (UI-ufgo Phase 4)', () => {
  test('stores agy as the repo default runtime and neon as a reviewer', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          schema: 1,
          impl_runtime: 'agy',
          quick_fix_impl_runtime: 'agy',
          impl_review_model: 'neon'
        }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: {
        values: {
          impl_runtime: 'agy',
          quick_fix_impl_runtime: 'agy',
          impl_review_model: 'neon'
        }
      }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      {
        schema: 1,
        impl_runtime: 'agy',
        quick_fix_impl_runtime: 'agy',
        impl_review_model: 'neon'
      }
    );
    expect(sent[0].ok).toBe(true);
  });

  test('stores a chosen agy id as its family and effort', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          schema: 1,
          quick_fix_impl_runtime: 'agy',
          quick_fix_impl_model: 'carbon',
          quick_fix_impl_effort: 'medium'
        }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { values: { quick_fix_impl_model: 'gemini-4-carbon-medium' } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      {
        schema: 1,
        quick_fix_impl_runtime: 'agy',
        quick_fix_impl_model: 'carbon',
        quick_fix_impl_effort: 'medium'
      }
    );
  });

  test('keeps a stored auto runtime when only an agy id changes', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, impl_runtime: 'auto' }
    });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: { values: { impl_model: 'gemini-4-neon-high' } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      {
        schema: 1,
        impl_runtime: 'auto',
        impl_model: 'neon',
        impl_effort: 'high'
      }
    );
  });

  test('refuses an agy id beside a different effort before touching bd', async () => {
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 'set',
      type: 'set-session-defaults',
      payload: {
        values: { impl_model: 'gemini-4-neon-high', impl_effort: 'low' }
      }
    });

    expect(sent[0].error.code).toBe('bad_request');
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });
});

describe('get-workspace-accounts (UI-d3cb §4)', () => {
  test('returns the three-state layer with its values', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, claude_account: 'a@example.com' }
    });
    const { ws, sent } = fakeWs();

    await handleGetWorkspaceAccounts(ws, {
      id: 'get',
      type: 'get-workspace-accounts',
      payload: {}
    });

    expect(kvGetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workspace_exec_accounts'
    );
    expect(sent[0].payload).toEqual({
      state: 'usable',
      values: { claude_account: 'a@example.com' },
      warnings: []
    });
  });

  test('returns an absent layer as a success', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: undefined });
    const { ws, sent } = fakeWs();

    await handleGetWorkspaceAccounts(ws, {
      id: 'get',
      type: 'get-workspace-accounts',
      payload: {}
    });

    expect(sent[0].payload.state).toBe('absent');
  });

  test('returns an unusable layer with its warnings rather than an error', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: undefined,
      warning: 'kv_value_unparsable'
    });
    const { ws, sent } = fakeWs();

    await handleGetWorkspaceAccounts(ws, {
      id: 'get',
      type: 'get-workspace-accounts',
      payload: {}
    });

    expect(sent[0].error).toBeUndefined();
    expect(sent[0].payload).toEqual({
      state: 'unusable',
      values: {},
      warnings: ['kv_value_unparsable']
    });
  });

  test('fails a bd read failure as kv_read_failed', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({ ok: false, error: 'db locked' });
    const { ws, sent } = fakeWs();

    await handleGetWorkspaceAccounts(ws, {
      id: 'get',
      type: 'get-workspace-accounts',
      payload: {}
    });

    expect(sent[0].error.code).toBe('kv_read_failed');
  });

  test('reads the named repo kv', async () => {
    kvGetJsonAtRoot.mockResolvedValue({ ok: true, value: undefined });
    const { ws } = fakeWs();

    await handleGetWorkspaceAccounts(ws, {
      id: 'get',
      type: 'get-workspace-accounts',
      payload: { root_dir: WS_OTHER }
    });

    expect(kvGetJsonAtRoot).toHaveBeenCalledWith(
      WS_OTHER,
      'workspace_exec_accounts'
    );
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('refuses an unregistered root_dir', async () => {
    const { ws, sent } = fakeWs();

    await handleGetWorkspaceAccounts(ws, {
      id: 'get',
      type: 'get-workspace-accounts',
      payload: { root_dir: '/nope' }
    });

    expect(sent[0].error.code).toBe('bad_request');
    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
  });
});

describe('set-workspace-accounts (UI-d3cb §4)', () => {
  test('writes the merged object and replies with the readback', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, claude_account: 'a@example.com' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { claude_account: 'a@example.com' } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workspace_exec_accounts',
      { schema: 1, claude_account: 'a@example.com' }
    );
    expect(sent[0].payload).toEqual({
      state: 'usable',
      values: { claude_account: 'a@example.com' },
      warnings: []
    });
  });

  test('never touches the session defaults key', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, codex_account: 'k' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { codex_account: 'k' } }
    });

    const keys_touched = [
      ...kvGetJsonInWorkspace.mock.calls,
      ...kvSetJsonInWorkspace.mock.calls
    ].map((call) => call[1]);
    expect(keys_touched).not.toContain('workflow_session_defaults');
    expect(invalidateSessionDefaults).not.toHaveBeenCalled();
  });

  test('drops the monitor cached account layer after a successful write', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, codex_account: 'k' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { codex_account: 'k' } }
    });

    expect(invalidateWorkspaceAccounts).toHaveBeenCalledWith(WS_CONN);
  });

  test('kicks the repo scheduler so gated rows are re-judged after a write', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, claude_account: 'held@example.com' }
      })
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { claude_account: null } }
    });

    expect(tickWorkerQueue).toHaveBeenCalledWith(WS_CONN);
  });

  test('kicks the named repo scheduler for a root_dir write', async () => {
    kvGetJsonAtRoot
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, codex_account: 'k' }
      });
    kvSetJsonAtRoot.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { root_dir: WS_OTHER, values: { codex_account: 'k' } }
    });

    expect(tickWorkerQueue).toHaveBeenCalledWith(WS_OTHER);
  });

  test('leaves the scheduler alone when the account readback mismatches', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { codex_account: 'k' } }
    });

    expect(tickWorkerQueue).not.toHaveBeenCalled();
  });

  test('replies success even when the scheduler kick rejects', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, codex_account: 'k' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    tickWorkerQueue.mockRejectedValue(new Error('tick failed'));
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { codex_account: 'k' } }
    });

    expect(sent[0].ok).toBe(true);
  });

  test('keeps the monitor cached account layer when the readback mismatches', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { codex_account: 'k' } }
    });

    expect(invalidateWorkspaceAccounts).not.toHaveBeenCalled();
  });

  test('refuses an out-of-vocabulary key before touching bd', async () => {
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { impl_runtime: 'codex' } }
    });

    expect(sent[0].error.code).toBe('bad_request');
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('refuses a value containing whitespace', async () => {
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { claude_account: 'a b@example.com' } }
    });

    expect(sent[0].error.code).toBe('bad_request');
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('fails a pre-write read failure as kv_read_failed', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({ ok: false, error: 'db locked' });
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { claude_account: 'a@example.com' } }
    });

    expect(sent[0].error.code).toBe('kv_read_failed');
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('fails a write failure as kv_write_failed', async () => {
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: undefined });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: false, error: 'db locked' });
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { claude_account: 'a@example.com' } }
    });

    expect(sent[0].error.code).toBe('kv_write_failed');
  });

  test('fails a readback that lost the requested value', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { claude_account: 'a@example.com' } }
    });

    expect(sent[0].error.code).toBe('bd_readback_failed');
  });

  test('deletes a key an empty value names', async () => {
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, claude_account: 'a@example.com' }
      })
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { values: { claude_account: '' } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workspace_exec_accounts',
      { schema: 1 }
    );
    expect(sent[0].payload.values).toEqual({});
  });

  test('writes the named repo kv', async () => {
    kvGetJsonAtRoot
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, codex_account: 'k' }
      });
    kvSetJsonAtRoot.mockResolvedValue({ ok: true });
    const { ws } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { root_dir: WS_OTHER, values: { codex_account: 'k' } }
    });

    expect(kvSetJsonAtRoot).toHaveBeenCalledWith(
      WS_OTHER,
      'workspace_exec_accounts',
      { schema: 1, codex_account: 'k' }
    );
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('refuses an unregistered root_dir before validating values', async () => {
    const { ws, sent } = fakeWs();

    await handleSetWorkspaceAccounts(ws, {
      id: 'set',
      type: 'set-workspace-accounts',
      payload: { root_dir: '/nope', values: { codex_account: 'k' } }
    });

    expect(sent[0].error.code).toBe('bad_request');
    expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
  });
});
const COMMON = {
  value: 'http://common:3000',
  state: 'configured',
  revision: 'a'.repeat(64)
};
const WORKER_URL = {
  status: 'ok',
  effective_url: COMMON.value,
  source: 'common',
  common: COMMON,
  warnings: []
};

/** @param {Record<string, unknown>} [patch] */
function commonRequest(patch = {}) {
  return {
    id: 'common',
    type: /** @type {const} */ ('set-worker-url-common'),
    payload: {
      root_dir: WS_OTHER,
      value: 'http://next:3000',
      expected_revision: COMMON.revision,
      ...patch
    }
  };
}

describe('Worker URL session defaults', () => {
  beforeEach(() => {
    vi.mocked(resolveWorkerUrl).mockResolvedValue(WORKER_URL);
    kvGetJsonAtRoot.mockResolvedValue({ ok: true, found: false });
  });

  test('resolves normal absence from the root without writes', async () => {
    const { ws, sent } = fakeWs();

    await handleGetSessionDefaults(ws, {
      id: 'get',
      type: 'get-session-defaults',
      payload: { root_dir: WS_OTHER }
    });

    expect(resolveWorkerUrl).toHaveBeenCalledExactlyOnceWith({
      root: WS_OTHER
    });
    expect(kvGetJsonAtRoot).toHaveBeenCalledTimes(1);
    expect(sent[0].payload).toEqual({
      values: {},
      warnings: [],
      worker_url: WORKER_URL
    });
    expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(commonSet).not.toHaveBeenCalled();
  });

  test('fails a kv read before resolving the Worker address', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonAtRoot.mockResolvedValue({ ok: false, error: 'bd unavailable' });

    await handleGetSessionDefaults(ws, {
      id: 'get',
      type: 'get-session-defaults',
      payload: { root_dir: WS_OTHER }
    });

    expect(sent[0].error.code).toBe('kv_read_failed');
    expect(resolveWorkerUrl).not.toHaveBeenCalled();
  });

  test.each([
    { ok: true, found: true },
    { ok: true, found: true, warning: 'kv_value_unparsable' },
    { ok: true, found: true, value: {}, warning: 'kv_value_unparsable' }
  ])(
    'resolves the address despite an empty or warned kv value %j',
    async (read) => {
      const { ws, sent } = fakeWs();
      kvGetJsonAtRoot.mockResolvedValue(read);

      await handleGetSessionDefaults(ws, {
        id: 'get',
        type: 'get-session-defaults',
        payload: { root_dir: WS_OTHER }
      });

      expect(resolveWorkerUrl).toHaveBeenCalledExactlyOnceWith({
        root: WS_OTHER
      });
      expect(sent[0].payload.worker_url).toEqual(WORKER_URL);
      expect(sent[0].payload.warnings).toEqual(
        read.warning ? [read.warning] : []
      );
    }
  );

  test('preserves stored values and kv warnings when the helper fails', async () => {
    const { ws, sent } = fakeWs();
    const raw = {
      schema: 1,
      impl_speed: 'fast',
      bdui_url: 'http://exception:3000'
    };
    kvGetJsonAtRoot.mockResolvedValue({ ok: true, found: true, value: raw });
    vi.mocked(resolveWorkerUrl).mockResolvedValue({
      status: 'unavailable',
      error: { code: 'helper_unavailable' }
    });

    await handleGetSessionDefaults(ws, {
      id: 'get',
      type: 'get-session-defaults',
      payload: { root_dir: WS_OTHER }
    });

    expect(resolveWorkerUrl).toHaveBeenCalledExactlyOnceWith({
      root: WS_OTHER
    });
    expect(sent[0].payload.values).toEqual({ impl_speed: 'fast' });
    expect(sent[0].payload.warnings).toEqual(['unknown_key:bdui_url']);
    expect(sent[0].payload.worker_url).toEqual({
      status: 'unavailable',
      effective_url: null,
      source: null,
      error: { code: 'helper_unavailable' }
    });
  });

  test.each([true, false])(
    'preserves deletion readback and other keys with helper success %s',
    async (helper_ok) => {
      const { ws, sent } = fakeWs();
      const after = {
        schema: 1,
        workflow_mode: 'fast_track',
        bdui_url: 'http://exception:3000',
        foreign_key: 'preserved'
      };
      kvGetJsonAtRoot
        .mockResolvedValueOnce({
          ok: true,
          found: true,
          value: { ...after, impl_speed: 'fast' }
        })
        .mockResolvedValueOnce({ ok: true, found: true, value: after });
      kvSetJsonAtRoot.mockResolvedValue({ ok: true });
      if (!helper_ok) {
        vi.mocked(resolveWorkerUrl).mockResolvedValue({
          status: 'unavailable',
          error: { code: 'helper_unavailable' }
        });
      }

      await handleSetSessionDefaults(ws, {
        id: 'set',
        type: 'set-session-defaults',
        payload: { root_dir: WS_OTHER, values: { impl_speed: null } }
      });

      expect(sent[0].ok).toBe(true);
      expect(sent[0].payload.values).toEqual({ workflow_mode: 'fast_track' });
      expect(sent[0].payload.worker_url.status).toBe(
        helper_ok ? 'ok' : 'unavailable'
      );
      expect(kvSetJsonAtRoot).toHaveBeenCalledExactlyOnceWith(
        WS_OTHER,
        'workflow_session_defaults',
        after
      );
      expect(resolveWorkerUrl).toHaveBeenCalledExactlyOnceWith({
        root: WS_OTHER
      });
    }
  );

  test('saves common independently and returns the resolved readback', async () => {
    const { ws, sent } = fakeWs();
    vi.mocked(commonSet).mockResolvedValue({ status: 'ok', common: COMMON });

    await handleSetWorkerUrlCommon(ws, commonRequest());

    expect(commonSet).toHaveBeenCalledExactlyOnceWith({
      value: 'http://next:3000',
      expected_revision: COMMON.revision
    });
    expect(sent[0].payload).toEqual({
      common_saved: true,
      common: COMMON,
      worker_url: WORKER_URL
    });
    expect(kvSetJsonAtRoot).not.toHaveBeenCalled();
    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
  });

  test('pins the follow-up read to the original connection root during common save', async () => {
    const { ws, sent } = fakeWs();
    vi.mocked(commonSet).mockImplementationOnce(async () => {
      ws.workspace = { root_dir: WS_OTHER };
      return { status: 'ok', common: COMMON };
    });

    await handleSetWorkerUrlCommon(ws, commonRequest({ root_dir: undefined }));

    expect(sent[0].ok).toBe(true);
    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
    expect(kvGetJsonInWorkspace).not.toHaveBeenCalled();
    expect(resolveWorkerUrl).toHaveBeenCalledExactlyOnceWith({
      root: WS_CONN
    });
  });

  test.each([
    { value: '' },
    { value: false },
    { value: 'http://host/path' },
    { expected_revision: '' },
    { root_dir: '/unregistered' }
  ])('refuses malformed common requests %j', async (patch) => {
    const { ws, sent } = fakeWs();

    await handleSetWorkerUrlCommon(ws, commonRequest(patch));

    expect(sent[0].error.code).toBe('bad_request');
    expect(commonSet).not.toHaveBeenCalled();
  });

  test('resolves a saved common address independently of kv availability', async () => {
    const { ws, sent } = fakeWs();
    vi.mocked(commonSet).mockResolvedValue({ status: 'ok', common: COMMON });
    kvGetJsonAtRoot.mockResolvedValue({ ok: false, error: 'bd unavailable' });

    await handleSetWorkerUrlCommon(ws, commonRequest());

    expect(sent[0].ok).toBe(true);
    expect(sent[0].payload.common_saved).toBe(true);
    expect(sent[0].payload.worker_url).toEqual(WORKER_URL);
    expect(resolveWorkerUrl).toHaveBeenCalledExactlyOnceWith({
      root: WS_OTHER
    });
    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
  });

  test('lets only the first client save a shared revision', async () => {
    const first = fakeWs();
    const second = fakeWs();
    vi.mocked(commonSet)
      .mockResolvedValueOnce({ status: 'ok', common: COMMON })
      .mockResolvedValueOnce({
        status: 'unavailable',
        error: { code: 'revision_conflict' }
      });

    await handleSetWorkerUrlCommon(first.ws, commonRequest());
    await handleSetWorkerUrlCommon(second.ws, commonRequest());

    expect(
      [...first.sent, ...second.sent].filter((reply) => reply.ok)
    ).toHaveLength(1);
    expect(second.sent[0].error.code).toBe('revision_conflict');
    expect(commonSet).toHaveBeenCalledTimes(2);
    expect(resolveWorkerUrl).toHaveBeenCalledExactlyOnceWith({
      root: WS_OTHER
    });
    expect(kvGetJsonAtRoot).not.toHaveBeenCalled();
  });
});
