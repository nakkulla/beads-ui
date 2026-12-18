import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createExecPresetStore } from '../exec-preset-store.js';
import { createExecPresetCoordinator } from './exec-preset-coordinator.js';
import { createQueueStore } from './queue-store.js';

/** @type {string} */
let tmp_dir;
const WORKSPACE = '/tmp/coordinator-workspace';
const RESEED_PRESETS = [
  {
    name: '클로드 라인',
    settings: { orchestration_model: 'opus', impl_runtime: 'claude' }
  },
  {
    name: '클로드 오케 + 코덱스 구현',
    settings: { orchestration_model: 'opus', impl_runtime: 'codex' }
  },
  {
    name: '코덱스 라인',
    settings: {
      orchestration_model: 'sol',
      orchestration_effort: 'xhigh',
      impl_runtime: 'codex'
    }
  }
];

test('preserves legacy mappings and transitions only the configured route', () => {
  const { coordinator, queueStore } = createFixture();
  queueStore.setDifficultyPolicy(WORKSPACE, 0, {
    mode: 'effort',
    general_complex_effort: 'high',
    quick_fix_complex_effort: 'low'
  });
  const bead = {
    bead_id: 'A-1',
    difficulty_input: {
      grade: 'complex',
      status: 'rated',
      mode: 'inherit',
      revision: 'one'
    }
  };
  const run = (/** @type {string} */ route) =>
    /** @type {any} */ (
      coordinator.resolveForDispatch(WORKSPACE, { ...bead, route })
    ).exec;

  queueStore.setOrchestrationDefaults(WORKSPACE, {
    expected_revision: 1,
    values: {
      quick_fix_orchestration_runtime: 'claude',
      quick_fix_orchestration_model: 'auto',
      quick_fix_orchestration_effort: 'auto'
    }
  });

  expect(run('spec_backed').orchestration_effort).toBe('high');
  expect(run('quick_fix').difficulty.controller).toMatchObject({
    status: 'pending',
    axes: { runtime: 'claude', model: 'auto', effort: 'auto' }
  });
  expect(queueStore.snapshot(WORKSPACE).difficulty_policy).toMatchObject({
    quick_fix_complex_effort: 'low'
  });
});

beforeEach(() => {
  tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-coordinator-'));
});

afterEach(() => {
  removeTempDir(tmp_dir);
});

/**
 * Build a coordinator over real queue + preset stores plus an in-memory kv.
 *
 * @param {{ queue?: Record<string, unknown>, preset?: Record<string, unknown>, kv?: Record<string, unknown>, kvFailOn?: 'read'|'write'|null, randomUUID?: () => string, warn?: (message: string) => void }} [options]
 */
function createFixture(options = {}) {
  const queue_file = path.join(tmp_dir, 'queue.json');
  const preset_file = path.join(tmp_dir, 'exec-presets.json');
  if (options.queue) {
    fs.writeFileSync(queue_file, JSON.stringify(options.queue));
  }
  if (options.preset) {
    fs.writeFileSync(preset_file, JSON.stringify(options.preset));
  }
  const queueStore = createQueueStore({ filePathFor: () => queue_file });
  let next_id = 0;
  const presetStore = createExecPresetStore({
    filePath: preset_file,
    randomUUID: options.randomUUID || (() => `copy-${++next_id}`)
  });
  const discover = () => ({
    complete: true,
    states: [
      {
        workspace_key: 'workspace-key',
        display_name: '작업 공간',
        status: /** @type {'ok'} */ ('ok'),
        queue_file,
        raw: fs.existsSync(queue_file)
          ? JSON.parse(fs.readFileSync(queue_file, 'utf8'))
          : null
      }
    ]
  });
  /** @type {Record<string, unknown>|undefined} */
  let kv_value = options.kv;
  const kvGet = vi.fn(async () =>
    options.kvFailOn === 'read'
      ? { ok: false, error: 'kv down' }
      : { ok: true, value: kv_value }
  );
  const kvSet = vi.fn(
    async (
      /** @type {any} */ _ws,
      /** @type {any} */ _key,
      /** @type {any} */ value
    ) => {
      if (options.kvFailOn === 'write') {
        return { ok: false, error: 'kv read-only' };
      }
      kv_value = value;
      return { ok: true };
    }
  );
  const coordinator = createExecPresetCoordinator({
    queueStore,
    presetStore,
    discover,
    workspaceKeyFor: () => 'workspace-key',
    kvGet,
    kvSet,
    warn: options.warn
  });
  return {
    coordinator,
    queueStore,
    presetStore,
    queue_file,
    kvGet,
    kvSet,
    kvValue: () => kv_value
  };
}

describe('exec-preset-coordinator implementation presets', () => {
  test('leaves workspace kv review values untouched by the preset migration', async () => {
    const kv = {
      schema: 1,
      spec_review_model: 'codex',
      plan_review_model: 'fable'
    };
    const warn = vi.fn();
    const fixture = createFixture({
      kv,
      warn,
      queue: { revision: 0 },
      preset: {
        revision: 3,
        reseed_migration: { version: 1 },
        preset_profile_migration: { version: 1 },
        presets: [
          {
            id: 'p1',
            name: '일반',
            settings: {
              spec_review_model: 'astra',
              plan_review_model: 'skip',
              impl_review_model: 'codex'
            }
          },
          {
            id: 'p2',
            name: '구형',
            settings: { spec_review_model: 'codex', removed_key: 'keep' }
          }
        ]
      }
    });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);
    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(fixture.kvValue()).toEqual(kv);
    expect(fixture.kvSet).not.toHaveBeenCalled();
    expect(
      fixture.coordinator.snapshot().presets.map((preset) => preset.id)
    ).toEqual(['p1']);
    expect(warn.mock.calls).toHaveLength(2);
    expect(warn.mock.calls[0][0]).toContain('일반');
    expect(warn.mock.calls[0][0]).toContain('astra');
  });
  test('keeps an old partial profile in the applicable snapshot', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'legacy-1',
            name: '옛 프리셋',
            settings: { orchestration_model: 'sol', impl_model: 'sol' },
            origin: { kind: 'user' }
          },
          {
            id: 'impl-1',
            name: '구현 프리셋',
            settings: { impl_dispatch: 'main' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets.map((preset) => preset.id)).toEqual([
      'legacy-1',
      'impl-1'
    ]);
  });

  test('keeps a full 11-key general profile and hides a preset with an outside key', () => {
    const presetStore = {
      snapshot: () => ({
        revision: 2,
        presets: [
          {
            id: 'profile-17',
            name: '전체 일반 프로필',
            applies_to: /** @type {'general'} */ ('general'),
            settings: {
              impl_review_model: 'self',
              impl_review_effort: 'xhigh',
              impl_review_speed: 'fast',
              impl_dispatch: 'main',
              impl_runtime: 'claude',
              impl_model: 'terra',
              impl_effort: 'max',
              impl_speed: 'fast',
              orchestration_model: 'opus',
              orchestration_effort: 'high',
              orchestration_speed: 'default'
            },
            origin: { kind: /** @type {'user'} */ ('user') }
          },
          {
            id: 'outside',
            name: '외부 키',
            applies_to: /** @type {'general'} */ ('general'),
            settings: { removed_key: 'value' },
            origin: { kind: /** @type {'user'} */ ('user') }
          }
        ]
      })
    };
    const coordinator = createExecPresetCoordinator({
      queueStore: /** @type {any} */ ({}),
      presetStore: /** @type {any} */ (presetStore)
    });

    const snapshot = coordinator.snapshot();

    expect(snapshot.presets.map((preset) => preset.id)).toEqual(['profile-17']);
  });

  test('hides a general preset that still carries a quick_fix key', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'unsplit',
            name: '분리 전 프리셋',
            applies_to: 'general',
            settings: {
              impl_runtime: 'codex',
              quick_fix_impl_model: 'sol'
            },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets).toHaveLength(0);
  });

  test('keeps a quick_fix preset carrying its own eight keys', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'quick-fix-full',
            name: '전체 quick fix 프로필',
            applies_to: 'quick_fix',
            settings: {
              orchestration_model: 'opus',
              orchestration_effort: 'high',
              orchestration_speed: 'default',
              impl_dispatch: 'delegated',
              impl_runtime: 'codex',
              impl_model: 'sol',
              impl_effort: 'high',
              impl_speed: 'fast'
            },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets.map((preset) => preset.id)).toEqual([
      'quick-fix-full'
    ]);
    expect(snapshot.presets[0].compatible).toBe(true);
  });

  test('hides a quick_fix preset carrying a review key', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'quick-fix-review',
            name: '리뷰 키를 든 quick fix',
            applies_to: 'quick_fix',
            settings: { impl_runtime: 'codex', spec_review_model: 'codex' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets).toHaveLength(0);
  });

  test('hides a preset whose outside key survived a real store load', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'retired-key',
            name: '퇴역 키',
            settings: { review_model: 'codex', impl_runtime: 'claude' },
            origin: { kind: 'user' }
          },
          {
            id: 'impl-1',
            name: '구현 프리셋',
            settings: { impl_dispatch: 'main' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets.map((preset) => preset.id)).toEqual(['impl-1']);
  });

  test('marks an implementation preset whose model left the catalog incompatible', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'impl-1',
            name: '구현 프리셋',
            settings: { impl_runtime: 'claude', impl_model: 'terra' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets[0].compatible).toBe(false);
    expect(snapshot.presets[0].incompatibility_reason).toBe(
      'provider_model_mismatch'
    );
  });

  test('accepts the auto literal as a compatible implementation preset', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'impl-1',
            name: '자동',
            settings: {
              impl_dispatch: 'delegated',
              impl_runtime: 'auto',
              impl_model: 'auto',
              impl_effort: 'auto'
            },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    expect(fixture.coordinator.snapshot().presets[0].compatible).toBe(true);
  });

  test('exposes a stored inherit runtime as incompatible rather than migrating it', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'impl-legacy',
            name: '레거시 inherit',
            settings: {
              impl_dispatch: 'delegated',
              impl_runtime: 'inherit',
              impl_model: 'auto',
              impl_effort: 'auto'
            },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets[0].compatible).toBe(false);
    expect(snapshot.presets[0].incompatibility_reason).toBe(
      'invalid_impl_runtime'
    );
  });

  test('reports a quick_fix implementation mismatch under the canonical reason', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'quick-fix-incompatible',
            name: '잘못된 quick_fix',
            applies_to: 'quick_fix',
            settings: { impl_runtime: 'claude', impl_model: 'sol' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets[0].compatible).toBe(false);
    expect(snapshot.presets[0].incompatibility_reason).toBe(
      'provider_model_mismatch'
    );
  });

  test('keeps a loaded preset visible after workflow_mode is stripped', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'workflow-mode',
            name: '이전 프리셋',
            settings: {
              workflow_mode: 'fast_track',
              impl_runtime: 'codex'
            },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets).toHaveLength(1);
    expect(snapshot.presets[0].settings).toEqual({ impl_runtime: 'codex' });
  });
});

describe('exec-preset-coordinator server-global reseed (spec §D)', () => {
  test('replaces every preset with the three seeds and records the marker', async () => {
    const fixture = createFixture({
      preset: {
        revision: 7,
        presets: [
          {
            id: 'old-preset',
            name: '삭제 대상',
            settings: { impl_runtime: 'claude' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const result = await fixture.coordinator.migrateWorkspaces([]);

    expect(result.ok).toBe(true);
    const state = fixture.presetStore.snapshot();
    expect(
      state.presets.map(({ name, settings }) => ({ name, settings }))
    ).toEqual(RESEED_PRESETS);
    expect(state).toHaveProperty('reseed_migration', { version: 1 });
  });

  test('replaces no preset when the reseed marker already exists', async () => {
    const fixture = createFixture({
      preset: {
        revision: 8,
        presets: [
          {
            id: 'kept',
            name: '이미 완료',
            settings: { impl_runtime: 'codex' },
            origin: { kind: 'user' }
          }
        ],
        reseed_migration: { version: 1 }
      }
    });

    const result = await fixture.coordinator.migrateWorkspaces([]);

    expect(result.ok).toBe(true);
    expect(
      fixture.presetStore
        .snapshot()
        .presets.map(({ id, name, settings }) => ({ id, name, settings }))
    ).toEqual([
      { id: 'kept', name: '이미 완료', settings: { impl_runtime: 'codex' } }
    ]);
  });

  test('warns and keeps startup successful when reseed readback fails', async () => {
    const warn = vi.fn();
    const preset_file = path.join(tmp_dir, 'exec-presets.json');
    let reads = 0;
    const presetStore = createExecPresetStore({
      filePath: preset_file,
      fs: /** @type {any} */ ({
        readFileSync(/** @type {any} */ target, /** @type {any} */ options) {
          reads += 1;
          if (target === preset_file && reads === 2) {
            return JSON.stringify({ revision: 0, presets: [] });
          }
          return fs.readFileSync(target, options);
        },
        mkdirSync: fs.mkdirSync,
        writeFileSync: fs.writeFileSync,
        renameSync: fs.renameSync,
        rmSync: fs.rmSync
      })
    });
    const coordinator = createExecPresetCoordinator({
      queueStore: /** @type {any} */ ({}),
      presetStore,
      warn
    });

    const result = await coordinator.migrateWorkspaces([]);

    expect(result.ok).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  test('blocks legacy copies after the reseed marker exists', async () => {
    const createOrReuseImplCopy = vi.fn();
    const replaceAllForReseed = vi.fn();
    const presetStore = {
      snapshot: () => ({
        revision: 8,
        presets: [
          {
            id: 'deleted-legacy',
            name: '삭제된 구형 프리셋',
            settings: { removed_key: 'value' },
            origin: { kind: /** @type {'user'} */ ('user') }
          }
        ],
        reseed_migration: { version: 1 }
      }),
      createOrReuseImplCopy,
      replaceAllForReseed,
      migratePresetProfiles: vi.fn(() => ({ applied: true }))
    };
    const coordinator = createExecPresetCoordinator({
      queueStore: /** @type {any} */ ({}),
      presetStore: /** @type {any} */ (presetStore)
    });

    const result = await coordinator.migrateWorkspaces([]);

    expect(result.ok).toBe(true);
    expect(createOrReuseImplCopy).not.toHaveBeenCalled();
    expect(replaceAllForReseed).not.toHaveBeenCalled();
  });

  test('reads the workspace legacy source before replacing the presets', async () => {
    const fixture = createFixture({
      queue: { revision: 4, default_exec_preset_id: 'source-preset' },
      preset: {
        revision: 2,
        presets: [
          {
            id: 'source-preset',
            name: '워크스페이스 원본',
            settings: { impl_runtime: 'claude' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const result = await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(result.ok).toBe(true);
    expect(fixture.kvValue()).toMatchObject({ impl_runtime: 'claude' });
    expect(
      fixture.presetStore
        .snapshot()
        .presets.map(({ name, settings }) => ({ name, settings }))
    ).toEqual(RESEED_PRESETS);
  });
});

describe('exec-preset-coordinator profile split (design §8)', () => {
  /** @param {Record<string, unknown>} [extra] */
  function splitReadyPresets(extra = {}) {
    return {
      revision: 8,
      presets: [
        {
          id: 'kept',
          name: '이미 완료',
          settings: {
            impl_runtime: 'codex',
            quick_fix_orchestration_model: 'astra',
            quick_fix_orchestration_effort: 'xhigh'
          },
          origin: { kind: 'user' }
        }
      ],
      reseed_migration: { version: 1 },
      ...extra
    };
  }

  test('runs after the reseed so the seeded presets survive the split', async () => {
    const fixture = createFixture({
      preset: {
        revision: 7,
        presets: [
          {
            id: 'old-preset',
            name: '삭제 대상',
            settings: { impl_runtime: 'claude' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    await fixture.coordinator.migrateWorkspaces([]);

    const state = fixture.presetStore.snapshot();
    expect(
      state.presets.map(({ name, settings }) => ({ name, settings }))
    ).toEqual(RESEED_PRESETS);
    expect(state).toHaveProperty('preset_profile_migration', { version: 1 });
  });

  test('lifts the stored quick_fix keys into their own preset', async () => {
    const fixture = createFixture({ preset: splitReadyPresets() });

    await fixture.coordinator.migrateWorkspaces([]);

    const presets = fixture.presetStore.snapshot().presets;
    expect(
      presets.map(({ name, applies_to, settings }) => ({
        name,
        applies_to,
        settings
      }))
    ).toEqual([
      {
        name: '이미 완료',
        applies_to: 'general',
        settings: { impl_runtime: 'codex' }
      },
      {
        name: 'quick fix 기본',
        applies_to: 'quick_fix',
        settings: {
          orchestration_model: 'astra',
          orchestration_effort: 'xhigh'
        }
      }
    ]);
  });

  test('writes the profile marker only once across two starts', async () => {
    const fixture = createFixture({ preset: splitReadyPresets() });
    await fixture.coordinator.migrateWorkspaces([]);
    const after_first = fixture.presetStore.snapshot().revision;

    await fixture.coordinator.migrateWorkspaces([]);

    expect(fixture.presetStore.snapshot().revision).toBe(after_first);
  });

  test('resumes the split on the next start when only its marker is missing', async () => {
    const preset_file = path.join(tmp_dir, 'exec-presets.json');
    fs.writeFileSync(preset_file, JSON.stringify(splitReadyPresets()));
    const resumed = createFixture();

    await resumed.coordinator.migrateWorkspaces([]);

    expect(resumed.presetStore.snapshot()).toHaveProperty(
      'preset_profile_migration',
      { version: 1 }
    );
    expect(
      resumed.presetStore
        .snapshot()
        .presets.filter((preset) => preset.applies_to === 'quick_fix')
    ).toHaveLength(1);
  });

  test('leaves the workspace kv and queue untouched', async () => {
    const fixture = createFixture({
      queue: { revision: 3, orchestration_model: 'opus' },
      preset: splitReadyPresets()
    });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(fixture.kvSet).not.toHaveBeenCalled();
    expect(fixture.queueStore.snapshot(WORKSPACE)).toMatchObject({
      revision: 3,
      orchestration_model: 'opus',
      applied_exec_preset: null,
      applied_quick_fix_preset: null
    });
  });

  test('defers the split while the reseed has not completed', async () => {
    const migratePresetProfiles = vi.fn();
    const presetStore = {
      snapshot: () => ({ revision: 2, presets: [] }),
      createOrReuseImplCopy: vi.fn(),
      replaceAllForReseed: vi.fn(() => ({
        applied: false,
        reason: 'invalid'
      })),
      migratePresetProfiles
    };
    const coordinator = createExecPresetCoordinator({
      queueStore: /** @type {any} */ ({}),
      presetStore: /** @type {any} */ (presetStore),
      warn: () => {}
    });

    await coordinator.migrateWorkspaces([]);

    expect(migratePresetProfiles).not.toHaveBeenCalled();
  });
});

describe('exec-preset-coordinator resolveForDispatch', () => {
  test('supplies the queue orchestration values as the workspace layer', () => {
    const fixture = createFixture();
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet', orchestration_effort: 'high' }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {})
    );

    expect(resolved.ok).toBe(true);
    expect(resolved.settings).toEqual({
      orchestration_model: 'sonnet',
      orchestration_effort: 'high'
    });
    expect(resolved.exec.orchestration_model).toBe('sonnet');
  });

  test('prefers quick_fix orchestration values for a quick_fix route', () => {
    const fixture = createFixture();
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: {
        orchestration_model: 'sonnet',
        orchestration_effort: 'high',
        orchestration_speed: 'default',
        quick_fix_orchestration_model: 'sol',
        quick_fix_orchestration_effort: 'xhigh',
        quick_fix_orchestration_speed: 'fast'
      }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, { route: 'quick_fix' })
    );

    expect(resolved.settings).toEqual({
      orchestration_model: 'sol',
      orchestration_effort: 'xhigh',
      orchestration_speed: 'fast'
    });
    expect(resolved.exec.orchestration_model).toBe('sol');
  });

  test('drops a general speed the quick_fix model does not support', () => {
    const fixture = createFixture();
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: {
        orchestration_model: 'sol',
        orchestration_speed: 'fast',
        quick_fix_orchestration_model: 'opus'
      }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, { route: 'quick_fix' })
    );

    expect(resolved.settings).toEqual({ orchestration_model: 'opus' });
    expect(resolved.exec.orchestration_speed).toBe('default');
    expect(resolved.exec.invalid_reason).toBeUndefined();
  });

  test('dispatches the default for a stored Codex pinned model the catalog dropped', () => {
    const fixture = createFixture({
      queue: { revision: 1, orchestration_model: 'sol-6' }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {})
    );

    expect(fixture.queueStore.snapshot(WORKSPACE).orchestration_model).toBe(
      'sol-6'
    );
    expect(resolved.settings).toEqual({});
    expect(resolved.exec.orchestration_model).toBe('opus');
    expect(resolved.exec.invalid_reason).toBeUndefined();
  });

  test('falls back to the general model when the quick_fix model is unlisted', () => {
    const fixture = createFixture({
      queue: {
        revision: 1,
        orchestration_model: 'sonnet',
        quick_fix_orchestration_model: 'sol-6'
      }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, { route: 'quick_fix' })
    );

    expect(resolved.exec.orchestration_model).toBe('sonnet');
  });

  test('drops the effort and speed stored with a dropped Codex pinned model', () => {
    const fixture = createFixture({
      queue: {
        revision: 1,
        orchestration_model: 'sol-6',
        orchestration_effort: 'max',
        orchestration_speed: 'fast'
      }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {})
    );

    expect(fixture.queueStore.snapshot(WORKSPACE)).toMatchObject({
      orchestration_effort: 'max',
      orchestration_speed: 'fast'
    });
    expect(resolved.settings).toEqual({});
    expect(resolved.exec.orchestration_model).toBe('opus');
    expect(resolved.exec.invalid_reason).toBeUndefined();
  });

  test('uses the general effort and speed when the quick_fix pinned model is dropped', () => {
    const fixture = createFixture({
      queue: {
        revision: 1,
        orchestration_model: 'sonnet',
        orchestration_effort: 'high',
        quick_fix_orchestration_model: 'sol-6',
        quick_fix_orchestration_effort: 'max',
        quick_fix_orchestration_speed: 'fast'
      }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, { route: 'quick_fix' })
    );

    expect(resolved.settings).toEqual({
      orchestration_model: 'sonnet',
      orchestration_effort: 'high'
    });
    expect(resolved.exec.invalid_reason).toBeUndefined();
  });

  test('falls through to general orchestration values for an empty quick_fix profile', () => {
    const fixture = createFixture();
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: {
        orchestration_model: 'sonnet',
        orchestration_effort: 'high'
      }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, { route: 'quick_fix' })
    );

    expect(resolved.settings).toEqual({
      orchestration_model: 'sonnet',
      orchestration_effort: 'high'
    });
  });

  test('keeps a bead pin above the quick_fix workspace value', () => {
    const fixture = createFixture();
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: { quick_fix_orchestration_model: 'sol' }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'quick_fix',
        model: 'opus'
      })
    );

    expect(resolved.settings.orchestration_model).toBe('sol');
    expect(resolved.exec.orchestration_model).toBe('opus');
  });

  test('ignores quick_fix orchestration values for every other route', () => {
    const fixture = createFixture();
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: {
        orchestration_model: 'sonnet',
        quick_fix_orchestration_model: 'sol'
      }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'spec_backed'
      })
    );

    expect(resolved.settings).toEqual({ orchestration_model: 'sonnet' });
    expect(resolved.exec.orchestration_model).toBe('sonnet');
  });

  test('never produces a stamped key', () => {
    const fixture = createFixture();
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: { orchestration_model: 'sonnet' }
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {})
    );

    expect(resolved.exec.stamped_keys).toEqual([]);
  });
});

describe('exec-preset-coordinator profile-scoped applied records', () => {
  function twoProfileFixture() {
    const fixture = createFixture();
    const general = fixture.coordinator.create({
      expected_revision: 0,
      name: '일반',
      settings: { impl_runtime: 'codex' }
    });
    const quick_fix = fixture.coordinator.create({
      expected_revision: 1,
      name: 'quick fix',
      applies_to: /** @type {'quick_fix'} */ ('quick_fix'),
      settings: { impl_runtime: 'claude' }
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
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: { orchestration_model: 'opus' },
      applied_exec_preset,
      applied_quick_fix_preset
    });
    return {
      ...fixture,
      general_id,
      quick_fix_id,
      applied_exec_preset,
      applied_quick_fix_preset
    };
  }

  test('releases the general record when a general key changes', () => {
    const fixture = twoProfileFixture();

    const changed = fixture.coordinator.changesAppliedExecPreset(
      fixture.applied_exec_preset,
      { impl_runtime: 'codex' },
      { impl_runtime: 'claude' },
      'general'
    );

    expect(changed).toBe(true);
  });

  test('keeps the general record when only a quick_fix key changes', () => {
    const fixture = twoProfileFixture();

    const changed = fixture.coordinator.changesAppliedExecPreset(
      fixture.applied_exec_preset,
      { impl_runtime: 'codex', quick_fix_impl_runtime: 'claude' },
      { impl_runtime: 'codex', quick_fix_impl_runtime: 'codex' },
      'general'
    );

    expect(changed).toBe(false);
  });

  test('releases the quick_fix record when its prefixed key changes', () => {
    const fixture = twoProfileFixture();

    const changed = fixture.coordinator.changesAppliedExecPreset(
      fixture.applied_quick_fix_preset,
      { quick_fix_impl_runtime: 'claude' },
      { quick_fix_impl_runtime: 'codex' },
      'quick_fix'
    );

    expect(changed).toBe(true);
  });

  test('keeps the quick_fix record when only a general key changes', () => {
    const fixture = twoProfileFixture();

    const changed = fixture.coordinator.changesAppliedExecPreset(
      fixture.applied_quick_fix_preset,
      { impl_runtime: 'codex' },
      { impl_runtime: 'claude' },
      'quick_fix'
    );

    expect(changed).toBe(false);
  });

  test('reads a quick_fix route against the quick_fix record', () => {
    const fixture = twoProfileFixture();

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'quick_fix',
        impl_runtime: 'codex'
      })
    );

    expect(resolved.exec_preset).toMatchObject({
      id: fixture.quick_fix_id,
      deviated_keys: ['impl_runtime']
    });
  });

  test('reads every other route against the general record', () => {
    const fixture = twoProfileFixture();

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'spec_backed',
        impl_runtime: 'codex'
      })
    );

    expect(resolved.exec_preset).toMatchObject({
      id: fixture.general_id,
      deviated_keys: []
    });
  });

  test('records null for a quick_fix route with no quick_fix record', () => {
    const fixture = twoProfileFixture();
    fixture.queueStore.clearAppliedExecPreset(WORKSPACE, {
      expected_revision: 1,
      applies_to: 'quick_fix'
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, { route: 'quick_fix' })
    );

    expect(resolved.exec_preset).toBe(null);
    expect(
      fixture.queueStore.snapshot(WORKSPACE).applied_exec_preset
    ).toMatchObject({ id: fixture.general_id });
  });
});

describe('exec-preset-coordinator session-defaults migration (spec §F)', () => {
  /**
   * @param {Record<string, unknown>} [extra]
   */
  function legacyQueue(extra = {}) {
    return {
      revision: 4,
      exec_defaults: {
        orchestration_model: 'sonnet',
        orchestration_effort: 'high',
        spec_review_model: 'codex',
        impl_runtime: 'claude'
      },
      ...extra
    };
  }

  test('fills the empty kv session keys from the legacy defaults', async () => {
    const fixture = createFixture({ queue: legacyQueue() });

    const result = await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(result.ok).toBe(true);
    expect(fixture.kvValue()).toMatchObject({
      schema: 1,
      impl_runtime: 'claude'
    });
  });

  test('never writes an orchestration key into the kv session layer', async () => {
    const fixture = createFixture({ queue: legacyQueue() });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(fixture.kvValue()).not.toHaveProperty('orchestration_model');
  });

  test('leaves a kv key the user already chose untouched (fill-only-empty)', async () => {
    const fixture = createFixture({
      queue: legacyQueue(),
      kv: { schema: 1, spec_review_model: 'fable' }
    });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(fixture.kvValue()).toMatchObject({ spec_review_model: 'fable' });
  });

  test('fills the empty queue orchestration values from the legacy defaults', async () => {
    const fixture = createFixture({ queue: legacyQueue() });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    const queue = fixture.queueStore.snapshot(WORKSPACE);
    expect(queue.orchestration_model).toBe('sonnet');
    expect(queue.orchestration_effort).toBe('high');
  });

  test('leaves an orchestration value the user already chose untouched', async () => {
    const fixture = createFixture({
      queue: legacyQueue({ orchestration_model: 'opus' })
    });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(fixture.queueStore.snapshot(WORKSPACE).orchestration_model).toBe(
      'opus'
    );
  });

  test('makes no legacy copy for a partial 18-key preset before reseeding', async () => {
    const fixture = createFixture({
      queue: legacyQueue(),
      preset: {
        revision: 1,
        presets: [
          {
            id: 'legacy-1',
            name: '옛 프리셋',
            settings: {
              orchestration_model: 'sonnet',
              impl_runtime: 'claude',
              impl_model: 'haiku'
            },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const create_copy = vi.spyOn(fixture.presetStore, 'createOrReuseImplCopy');

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(create_copy).not.toHaveBeenCalled();
  });

  test('writes the completion marker and clears the legacy fields', async () => {
    const fixture = createFixture({ queue: legacyQueue() });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    const queue = fixture.queueStore.snapshot(WORKSPACE);
    expect(queue.session_defaults_migration).toMatchObject({ version: 1 });
    const persisted = JSON.parse(fs.readFileSync(fixture.queue_file, 'utf8'));
    expect(Object.hasOwn(persisted, 'exec_defaults')).toBe(false);
  });

  test('replaces a partial 18-key preset after every workspace succeeded', async () => {
    const fixture = createFixture({
      queue: legacyQueue(),
      preset: {
        revision: 1,
        presets: [
          {
            id: 'legacy-1',
            name: '옛 프리셋',
            settings: { orchestration_model: 'sonnet', impl_model: 'haiku' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    const state = fixture.presetStore.snapshot();
    expect(state.presets.map((preset) => preset.id)).not.toContain('legacy-1');
    expect(state).toHaveProperty('reseed_migration', { version: 1 });
  });

  test('writes no marker and keeps the source when the kv write fails', async () => {
    const fixture = createFixture({
      queue: legacyQueue(),
      kvFailOn: 'write'
    });

    const result = await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    // The failed workspace is reported as DEFERRED rather than failing the
    // whole pass: the pass's `ok` gates the worker runtime for every
    // workspace, and one unwritable kv may not close all of them.
    expect(result).toMatchObject({ ok: true, deferred: [WORKSPACE] });
    expect(
      fixture.queueStore.snapshot(WORKSPACE).session_defaults_migration
    ).toBe(null);
    const persisted = JSON.parse(fs.readFileSync(fixture.queue_file, 'utf8'));
    expect(Object.hasOwn(persisted, 'exec_defaults')).toBe(true);
  });

  test('keeps the legacy original when a workspace pass is deferred', async () => {
    const fixture = createFixture({
      queue: legacyQueue(),
      kvFailOn: 'write',
      preset: {
        revision: 1,
        presets: [
          {
            id: 'legacy-1',
            name: '옛 프리셋',
            settings: { orchestration_model: 'sonnet', impl_model: 'haiku' },
            origin: { kind: 'user' }
          }
        ]
      }
    });

    const result = await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(result).toMatchObject({ ok: true, deferred: [WORKSPACE] });
    expect(
      fixture.presetStore.snapshot().presets.map((preset) => preset.id)
    ).toContain('legacy-1');
  });

  test('re-converges on the next start after a partial pass', async () => {
    const failing = createFixture({ queue: legacyQueue(), kvFailOn: 'write' });
    await failing.coordinator.migrateWorkspaces([WORKSPACE]);
    failing.queueStore.__clearCacheForTest();

    const resumed = createFixture();
    const result = await resumed.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(result.ok).toBe(true);
    expect(resumed.kvValue()).not.toHaveProperty('spec_review_model');
    expect(
      resumed.queueStore.snapshot(WORKSPACE).session_defaults_migration
    ).toMatchObject({ version: 1 });
  });

  test('skips a workspace that already carries the completion marker', async () => {
    const fixture = createFixture({
      queue: legacyQueue({
        session_defaults_migration: { version: 1, at: 1 }
      })
    });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(fixture.kvSet).not.toHaveBeenCalled();
  });

  test('keeps the pass ok when one workspace cannot reach its kv', async () => {
    // A workspace whose bd database refuses to open (a pending-schema clone,
    // for instance) cannot be migrated — but it must not close the worker
    // runtime for every OTHER workspace, which is what an `ok:false` pass does
    // at the startup gate.
    const fixture = createFixture({ queue: legacyQueue(), kvFailOn: 'read' });

    const result = await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(result.ok).toBe(true);
    expect(result.deferred).toEqual([WORKSPACE]);
  });

  test('leaves the unreachable workspace unmigrated for the next start', async () => {
    const fixture = createFixture({ queue: legacyQueue(), kvFailOn: 'read' });

    await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(
      fixture.queueStore.snapshot(WORKSPACE).session_defaults_migration
    ).toBe(null);
  });

  test('re-runs the legacy cleanup when the marker exists but residue remains', async () => {
    // A crash between the marker write and clearLegacyExecFields leaves the
    // marker plus the legacy fields; the next pass must still converge.
    const fixture = createFixture({
      queue: legacyQueue({
        session_defaults_migration: { version: 1, at: 1 }
      })
    });

    const result = await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(result.ok).toBe(true);
    const snapshot = /** @type {Record<string, unknown>} */ (
      /** @type {unknown} */ (fixture.queueStore.snapshot(WORKSPACE))
    );
    expect(Object.hasOwn(snapshot, 'default_exec_preset_id')).toBe(false);
    expect(Object.hasOwn(snapshot, 'exec_defaults')).toBe(false);
    expect(fixture.kvSet).not.toHaveBeenCalled();
  });

  test('does nothing for a workspace with no legacy fields', async () => {
    const fixture = createFixture({ queue: { revision: 2 } });

    const result = await fixture.coordinator.migrateWorkspaces([WORKSPACE]);

    expect(result.ok).toBe(true);
    expect(fixture.kvSet).not.toHaveBeenCalled();
    expect(
      fixture.queueStore.snapshot(WORKSPACE).session_defaults_migration
    ).toBe(null);
  });

  test('creates no migration copy for a partial 18-key preset on a re-run', async () => {
    const preset = {
      revision: 1,
      presets: [
        {
          id: 'legacy-1',
          name: '옛 프리셋',
          settings: { orchestration_model: 'sonnet', impl_model: 'haiku' },
          origin: { kind: 'user' }
        }
      ]
    };
    const failing = createFixture({
      queue: legacyQueue(),
      preset,
      kvFailOn: 'write'
    });
    await failing.coordinator.migrateWorkspaces([WORKSPACE]);
    failing.queueStore.__clearCacheForTest();

    const resumed = createFixture();
    await resumed.coordinator.migrateWorkspaces([WORKSPACE]);

    const copies = resumed.presetStore
      .snapshot()
      .presets.filter(
        (entry) =>
          entry.origin.kind === 'legacy-preset-copy' &&
          entry.origin.source_preset_id === 'legacy-1'
      );
    expect(copies).toHaveLength(0);
  });
});

describe('exec-preset-coordinator chip bindings (design §3, §7)', () => {
  test('reads three unbound chips from a file with no bindings field', () => {
    const fixture = createFixture({
      preset: { revision: 1, presets: [] }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.chip_bindings).toEqual({
      complex: null,
      frontend: null,
      backend: null
    });
  });

  test('projects a binding onto a hidden legacy preset as unbound', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'legacy-1',
            name: '옛 프리셋',
            applies_to: 'general',
            settings: { quick_fix_impl_runtime: 'codex' },
            origin: { kind: 'user' }
          }
        ],
        chip_bindings: { complex: 'legacy-1', frontend: null, backend: null }
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.presets).toEqual([]);
    expect(snapshot.chip_bindings.complex).toBe(null);
    expect(fixture.presetStore.snapshot().chip_bindings.complex).toBe(
      'legacy-1'
    );
  });

  test('binds a general preset and reports it in the annotated snapshot', () => {
    const fixture = createFixture();
    const created = fixture.coordinator.create({
      expected_revision: 0,
      name: '일반',
      settings: { impl_runtime: 'codex' }
    });

    const result = /** @type {any} */ (
      fixture.coordinator.bindChip({
        expected_revision: 1,
        chip: 'frontend',
        preset_id: created.presets[0].id
      })
    );

    expect(result.applied).toBe(true);
    expect(result.chip_bindings.frontend).toBe(created.presets[0].id);
  });

  test('refuses to bind a quick_fix preset', () => {
    const fixture = createFixture();
    fixture.coordinator.create({
      expected_revision: 0,
      name: 'quick fix',
      applies_to: /** @type {'quick_fix'} */ ('quick_fix'),
      settings: { impl_runtime: 'claude' }
    });
    const quick_fix_id = fixture.coordinator.snapshot().presets[0].id;

    const result = /** @type {any} */ (
      fixture.coordinator.bindChip({
        expected_revision: 1,
        chip: 'complex',
        preset_id: quick_fix_id
      })
    );

    expect(result.applied).toBe(false);
    expect(result.chip_bindings.complex).toBe(null);
  });

  test('clears a binding in the same mutation that deletes its preset', () => {
    const fixture = createFixture();
    const created = fixture.coordinator.create({
      expected_revision: 0,
      name: '일반',
      settings: { impl_runtime: 'codex' }
    });
    const preset_id = created.presets[0].id;
    fixture.coordinator.bindChip({
      expected_revision: 1,
      chip: 'backend',
      preset_id
    });

    const result = /** @type {any} */ (
      fixture.coordinator.delete({ expected_revision: 2, id: preset_id })
    );

    expect(result.applied).toBe(true);
    expect(result.chip_bindings.backend).toBe(null);
    expect(fixture.presetStore.snapshot().chip_bindings.backend).toBe(null);
  });

  test('reads three unbound quick fix chips from a file with no field', () => {
    const fixture = createFixture({
      preset: { revision: 1, presets: [] }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.quick_fix_chip_bindings).toEqual({
      complex: null,
      frontend: null,
      backend: null
    });
  });

  test('projects a quick fix binding onto a hidden legacy preset as unbound', () => {
    const fixture = createFixture({
      preset: {
        revision: 1,
        presets: [
          {
            id: 'legacy-q',
            name: '옛 quick fix',
            applies_to: 'quick_fix',
            settings: { quick_fix_impl_runtime: 'codex' },
            origin: { kind: 'user' }
          }
        ],
        quick_fix_chip_bindings: {
          complex: 'legacy-q',
          frontend: null,
          backend: null
        }
      }
    });

    const snapshot = fixture.coordinator.snapshot();

    expect(snapshot.quick_fix_chip_bindings.complex).toBe(null);
    expect(fixture.presetStore.snapshot().quick_fix_chip_bindings.complex).toBe(
      'legacy-q'
    );
  });

  test('binds a quick fix preset and reports it in the annotated result', () => {
    const fixture = createFixture();
    fixture.coordinator.create({
      expected_revision: 0,
      name: 'quick fix',
      applies_to: /** @type {'quick_fix'} */ ('quick_fix'),
      settings: { impl_runtime: 'claude' }
    });
    const quick_fix_id = fixture.coordinator.snapshot().presets[0].id;

    const result = /** @type {any} */ (
      fixture.coordinator.bindChip({
        expected_revision: 1,
        chip: 'complex',
        preset_id: quick_fix_id,
        applies_to: 'quick_fix'
      })
    );

    expect(result.quick_fix_chip_bindings.complex).toBe(quick_fix_id);
    expect(result.chip_bindings.complex).toBe(null);
  });

  test('carries both maps on a stale revision rejection', () => {
    const fixture = createFixture();
    fixture.coordinator.create({
      expected_revision: 0,
      name: 'quick fix',
      applies_to: /** @type {'quick_fix'} */ ('quick_fix'),
      settings: { impl_runtime: 'claude' }
    });

    const result = /** @type {any} */ (
      fixture.coordinator.bindChip({
        expected_revision: 0,
        chip: 'complex',
        preset_id: null,
        applies_to: 'quick_fix'
      })
    );

    expect(result.conflict).toBe(true);
    expect(result.quick_fix_chip_bindings).toEqual({
      complex: null,
      frontend: null,
      backend: null
    });
  });
});

describe('exec-preset-coordinator dispatch preset identity (design §7)', () => {
  /** Two general presets with the FIRST recorded as the workspace's. */
  function twoGeneralFixture() {
    const fixture = createFixture();
    fixture.coordinator.create({
      expected_revision: 0,
      name: '워크스페이스',
      settings: { impl_runtime: 'codex' }
    });
    fixture.coordinator.create({
      expected_revision: 1,
      name: '칩',
      settings: { impl_runtime: 'claude' }
    });
    fixture.coordinator.create({
      expected_revision: 2,
      name: 'quick fix',
      applies_to: /** @type {'quick_fix'} */ ('quick_fix'),
      settings: { impl_runtime: 'claude' }
    });
    const presets = fixture.coordinator.snapshot().presets;
    const workspace_id = presets[0].id;
    const chip_id = presets[1].id;
    const quick_fix_id = presets[2].id;
    fixture.queueStore.setOrchestrationDefaults(WORKSPACE, {
      expected_revision: 0,
      values: { orchestration_model: 'opus' },
      applied_exec_preset: {
        id: workspace_id,
        name: '워크스페이스',
        revision: 3,
        applied_at: 10
      }
    });
    return { ...fixture, workspace_id, chip_id, quick_fix_id };
  }

  test('records the preset the issue carries over the workspace record', () => {
    const fixture = twoGeneralFixture();

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'spec_backed',
        applied_exec_preset: fixture.chip_id,
        impl_runtime: 'claude'
      })
    );

    expect(resolved.exec_preset).toMatchObject({
      id: fixture.chip_id,
      name: '칩',
      deviated_keys: []
    });
  });

  test('keeps the workspace record when the issue preset is of another profile', () => {
    const fixture = twoGeneralFixture();

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'spec_backed',
        applied_exec_preset: fixture.quick_fix_id
      })
    );

    expect(resolved.exec_preset).toMatchObject({ id: fixture.workspace_id });
  });

  test('keeps the workspace record when the issue names a deleted preset', () => {
    const fixture = twoGeneralFixture();

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'spec_backed',
        applied_exec_preset: 'gone'
      })
    );

    expect(resolved.exec_preset).toMatchObject({ id: fixture.workspace_id });
  });

  test('records the issue preset even with no workspace record at all', () => {
    const fixture = twoGeneralFixture();
    fixture.queueStore.clearAppliedExecPreset(WORKSPACE, {
      expected_revision: 1,
      applies_to: 'general'
    });

    const resolved = /** @type {any} */ (
      fixture.coordinator.resolveForDispatch(WORKSPACE, {
        route: 'spec_backed',
        applied_exec_preset: fixture.chip_id,
        impl_runtime: 'codex'
      })
    );

    expect(resolved.exec_preset).toMatchObject({
      id: fixture.chip_id,
      deviated_keys: ['impl_runtime']
    });
  });
});
