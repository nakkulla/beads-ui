import { describe, expect, test } from 'vitest';
import {
  IMPL_RUNTIMES as CLIENT_IMPL_RUNTIMES,
  QUICK_FIX_KV_KEYS as CLIENT_QUICK_FIX_KV_KEYS,
  QUICK_FIX_LANE_MAP as CLIENT_QUICK_FIX_LANE_MAP,
  QUICK_FIX_ORCHESTRATION_KEYS as CLIENT_QUICK_FIX_ORCHESTRATION_KEYS,
  SIDE_AGENTS as CLIENT_SIDE_AGENTS,
  isHttpOriginValue as clientIsHttpOriginValue
} from '../../app/views/settings-dialog/session-model.js';
import {
  isHttpOriginValue,
  normalizeSessionDefaults,
  validateSessionDefaultsPatch
} from '../session-defaults.js';
import * as enums from './exec-enums.js';
import {
  ACCOUNT_KEYS,
  APPLIES_TO_VALUES,
  BEAD_APPLY_KEYS,
  BEAD_PIN_KEYS,
  EXEC_SETTING_KEYS,
  GENERAL_PRESET_KEYS,
  GENERAL_PRESET_KV_KEYS,
  IMPL_RUNTIMES,
  LEGACY_REVIEW_KEYS,
  ORCHESTRATION_KEYS,
  PLAN_REVIEW_MODELS,
  QUICK_FIX_IMPL_KEYS,
  QUICK_FIX_KV_KEYS,
  QUICK_FIX_LANE_MAP,
  QUICK_FIX_ORCHESTRATION_KEYS,
  QUICK_FIX_PRESET_KEYS,
  REVIEW_EFFORTS,
  REVIEW_SPEEDS,
  REVIEW_STEP_MODELS,
  SESSION_REVIEW_KEYS,
  SIDE_AGENTS,
  WORKSPACE_KV_KEYS,
  execSettingEnums,
  implPresetEnums,
  inferImplRuntime,
  normalizeAppliesTo,
  presetKeysFor,
  presetKvKeysFor,
  sessionDefaultEnums,
  validateExecSettings,
  validateImplPresetSettings,
  validateImplSettings,
  validateOrchestrationPin
} from './exec-enums.js';
import { reviewAutoSupport } from './execution-defaults.js';
import { resolveCatalog } from './runner-catalog.js';

test.each([
  ['auto', 'low'],
  ['opus', 'auto'],
  ['auto', 'auto'],
  ['opus', 'high']
])(
  'persists independent review choices %s and %s for both profiles',
  (model, effort) => {
    const settings = { impl_review_model: model, impl_review_effort: effort };
    const values = {
      ...settings,
      quick_fix_impl_review_model: model,
      quick_fix_impl_review_effort: effort
    };

    const stored = normalizeSessionDefaults({ schema: 1, ...values });

    expect(stored.values).toMatchObject(values);
    expect(validateSessionDefaultsPatch(values)).toMatchObject({
      ok: true,
      patch: values
    });
    for (const applies_to of ['general', 'quick_fix']) {
      expect(validateImplPresetSettings(settings, { applies_to })).toEqual({
        ok: true
      });
    }
  }
);

describe('validateExecSpeeds', () => {
  const AGY_CATALOG = resolveCatalog({
    agy_names: ['gemini-4-neon-high'],
    warn: () => {}
  });

  test('rejects fast for an agy family under an auto runtime', () => {
    const settings = {
      impl_runtime: 'auto',
      impl_model: 'neon',
      impl_effort: 'high',
      impl_speed: 'fast'
    };

    const result = enums.validateExecSpeeds(settings, AGY_CATALOG);

    expect(result).toEqual({ ok: false, reason: 'impl_speed_unsupported' });
  });

  test('prevents a review fast override when the provider is still automatic', () => {
    const result = validateImplPresetSettings({
      impl_review_model: 'auto',
      impl_review_speed: 'fast'
    });

    expect(result).toEqual({
      ok: false,
      reason: 'impl_review_speed_unsupported'
    });
  });

  test('rejects fast for the neon reviewer', () => {
    const settings = { impl_review_model: 'neon', impl_review_speed: 'fast' };

    const result = enums.validateExecSpeeds(settings, AGY_CATALOG);

    expect(result).toEqual({
      ok: false,
      reason: 'impl_review_speed_unsupported'
    });
  });
});

describe('validateOrchestrationPin', () => {
  test('locks explicit controller models while allowing open axes', () => {
    const fixed = {
      orchestration_model: 'astra',
      orchestration_effort: 'auto'
    };

    const save = (/** @type {string} */ runtime) =>
      validateImplPresetSettings({ ...fixed, orchestration_runtime: runtime });

    expect(save('auto')).toEqual({ ok: true });
    expect(save('claude')).toEqual({
      ok: false,
      reason: 'provider_model_mismatch'
    });
  });
  test.each(['general', 'quick_fix'])(
    'rejects Claude fast and accepts Codex fast in the %s preset',
    (applies_to) => {
      const claude = validateImplPresetSettings(
        { orchestration_model: 'opus', orchestration_speed: 'fast' },
        { applies_to }
      );
      const codex = validateImplPresetSettings(
        { orchestration_model: 'sol', orchestration_speed: 'fast' },
        { applies_to }
      );

      expect(claude).toEqual({
        ok: false,
        reason: 'orchestration_speed_unsupported'
      });
      expect(codex).toEqual({ ok: true });
    }
  );

  test.each(['impl_review'])('rejects Claude fast on the %s leg', (prefix) => {
    const result = validateExecSettings({
      [`${prefix}_model`]: 'fable',
      [`${prefix}_speed`]: 'fast'
    });

    expect(result).toEqual({
      ok: false,
      reason: `${prefix}_speed_unsupported`
    });
  });

  test.each([
    [{}, { ok: true }],
    [
      { orchestration_effort: 'ultra', orchestration_speed: 'fast' },
      { ok: true }
    ],
    [{ orchestration_effort: 'auto' }, { ok: true }],
    [
      { orchestration_speed: 'turbo' },
      { ok: false, reason: 'invalid_orchestration_speed' }
    ]
  ])(
    'validates model-less pins %j against the global enums',
    (settings, expected) => {
      const catalog = resolveCatalog({ warn: () => {} });

      const result = validateOrchestrationPin(settings, { catalog });

      expect(result).toEqual(expected);
    }
  );

  test.each(['missing-model', '', null, 42])(
    'rejects unknown catalog model %j',
    (model) => {
      const catalog = resolveCatalog({ warn: () => {} });

      const result = validateOrchestrationPin(
        { orchestration_model: model },
        { catalog }
      );

      expect(result).toEqual({
        ok: false,
        reason: 'invalid_orchestration_model'
      });
    }
  );

  test.each([
    ['astra', 'ultra', { ok: true }],
    ['opus', 'ultra', { ok: false, reason: 'invalid_orchestration_effort' }]
  ])(
    'validates %s orchestration effort %s against the model',
    (model, effort, expected) => {
      const catalog = resolveCatalog({ warn: () => {} });

      const result = validateOrchestrationPin(
        { orchestration_model: model, orchestration_effort: effort },
        { catalog }
      );

      expect(result).toEqual(expected);
    }
  );

  test.each([
    ['astra', { ok: true }],
    ['opus', { ok: false, reason: 'invalid_orchestration_speed' }]
  ])(
    'validates fast speed against the %s runner capability',
    (model, expected) => {
      const catalog = resolveCatalog({ warn: () => {} });

      const result = validateOrchestrationPin(
        { orchestration_model: model, orchestration_speed: 'fast' },
        { catalog }
      );

      expect(result).toEqual(expected);
    }
  );
});

/** The 15 workspace-global-capable exec keys (workflow_mode excluded). */
const EXPECTED_KEYS = [
  'orchestration_runtime',
  'orchestration_model',
  'orchestration_effort',
  'orchestration_speed',
  'impl_review_model',
  'impl_review_effort',
  'impl_review_speed',
  'impl_runtime',
  'impl_model',
  'impl_effort'
];

describe('worker/exec-enums static vocabularies (dotfiles-mqcj)', () => {
  test('orders the 17 issue pin keys with orchestration first', () => {
    expect(BEAD_PIN_KEYS).toEqual([...ORCHESTRATION_KEYS, ...BEAD_APPLY_KEYS]);
    expect(BEAD_PIN_KEYS).toHaveLength(12);
    expect(new Set(BEAD_PIN_KEYS).size).toBe(12);
  });

  test('keeps account pins outside every preset and exec axis', () => {
    expect(ACCOUNT_KEYS).toEqual(['claude_account', 'codex_account']);

    for (const key of ACCOUNT_KEYS) {
      expect(BEAD_APPLY_KEYS).not.toContain(key);
      expect(WORKSPACE_KV_KEYS).not.toContain(key);
      expect(GENERAL_PRESET_KEYS).not.toContain(key);
      expect(QUICK_FIX_PRESET_KEYS).not.toContain(key);
      expect(GENERAL_PRESET_KV_KEYS).not.toContain(key);
      expect(EXEC_SETTING_KEYS).not.toContain(key);
    }
  });

  test('keeps twelve keys in each preset profile', () => {
    expect(GENERAL_PRESET_KEYS).toHaveLength(12);
    expect(QUICK_FIX_PRESET_KEYS).toHaveLength(12);

    expect(GENERAL_PRESET_KEYS).toEqual(
      BEAD_PIN_KEYS.filter(
        (key) =>
          !key.startsWith('spec_review_') && !key.startsWith('plan_review_')
      )
    );
    expect(Object.keys(implPresetEnums('general'))).toEqual(
      GENERAL_PRESET_KEYS
    );
  });

  test('carries orchestration plus the five implementation keys in the quick_fix profile', () => {
    expect(QUICK_FIX_PRESET_KEYS).toHaveLength(12);

    expect(QUICK_FIX_PRESET_KEYS).toEqual([
      ...ORCHESTRATION_KEYS,
      ...QUICK_FIX_IMPL_KEYS,
      'impl_review_model',
      'impl_review_effort',
      'impl_review_speed'
    ]);
    expect(Object.keys(implPresetEnums('quick_fix'))).toEqual(
      QUICK_FIX_PRESET_KEYS
    );
  });

  test('keeps only implementation review keys in each profile', () => {
    const review_keys = BEAD_APPLY_KEYS.filter(
      (key) =>
        key.endsWith('_review_model') ||
        key.endsWith('_review_effort') ||
        key.endsWith('_review_speed')
    );

    expect(review_keys).toHaveLength(3);
    for (const key of review_keys) {
      expect(GENERAL_PRESET_KEYS.includes(key)).toBe(
        key.startsWith('impl_review_')
      );
      expect(QUICK_FIX_PRESET_KEYS.includes(key)).toBe(
        key.startsWith('impl_review_')
      );
    }
  });

  test('names canonical keys only in both profiles', () => {
    const prefixed = [...GENERAL_PRESET_KEYS, ...QUICK_FIX_PRESET_KEYS].filter(
      (key) => key.startsWith('quick_fix_')
    );

    expect(prefixed).toEqual([]);
  });

  test('selects the profile key set from an applies_to value', () => {
    expect(presetKeysFor('general')).toEqual(GENERAL_PRESET_KEYS);
    expect(presetKeysFor('quick_fix')).toEqual(QUICK_FIX_PRESET_KEYS);
    expect(presetKeysFor(undefined)).toEqual(GENERAL_PRESET_KEYS);
    expect(presetKeysFor('lane')).toEqual(GENERAL_PRESET_KEYS);
  });

  test('reads an absent or unknown applies_to as the general profile', () => {
    expect(APPLIES_TO_VALUES).toEqual(['general', 'quick_fix']);

    expect(normalizeAppliesTo('quick_fix')).toBe('quick_fix');
    expect(normalizeAppliesTo('general')).toBe('general');
    expect(normalizeAppliesTo(undefined)).toBe('general');
    expect(normalizeAppliesTo('lane')).toBe('general');
    expect(normalizeAppliesTo(7)).toBe('general');
  });

  test('keeps fourteen execution keys on the per-bead apply list', () => {
    expect(BEAD_APPLY_KEYS).toHaveLength(8);

    expect(BEAD_APPLY_KEYS).toContain('impl_dispatch');
    expect(BEAD_APPLY_KEYS).not.toContain('workflow_mode');
  });

  test('drops impl_dispatch from the workspace kv list', () => {
    expect(WORKSPACE_KV_KEYS).toHaveLength(44);

    expect(WORKSPACE_KV_KEYS).toEqual([
      'workflow_mode',
      'spec_review_model',
      'spec_review_effort',
      'spec_review_speed',
      'plan_review_model',
      'plan_review_effort',
      'plan_review_speed',
      ...SESSION_REVIEW_KEYS,
      'impl_review_model',
      'impl_review_effort',
      'impl_review_speed',
      'impl_runtime',
      'impl_model',
      'impl_effort',
      'impl_speed',
      'quick_fix_impl_dispatch',
      'quick_fix_impl_runtime',
      'quick_fix_impl_model',
      'quick_fix_impl_effort',
      'quick_fix_impl_speed',
      'quick_fix_impl_review_model',
      'quick_fix_impl_review_effort',
      'quick_fix_impl_review_speed',
      'base_sync_accept_local_commits',
      'side_agent',
      'authoring_auto_placement',
      'followup_auto_placement'
    ]);
  });

  test('excludes the obsolete bdui_url key from workspace defaults', () => {
    expect(WORKSPACE_KV_KEYS).not.toContain('bdui_url');
  });

  test('exceeds the per-bead list by the route profile and the kv-only keys', () => {
    const extra = WORKSPACE_KV_KEYS.filter(
      (key) => !BEAD_APPLY_KEYS.includes(key)
    );

    expect(extra).toEqual([
      'workflow_mode',
      ...LEGACY_REVIEW_KEYS,
      ...SESSION_REVIEW_KEYS,
      ...QUICK_FIX_KV_KEYS,
      'base_sync_accept_local_commits',
      'side_agent',
      'authoring_auto_placement',
      'followup_auto_placement'
    ]);
  });

  test('keeps side_agent off every per-bead surface', () => {
    const session_enums = sessionDefaultEnums(
      resolveCatalog({ warn: () => {} })
    );

    expect(BEAD_APPLY_KEYS).not.toContain('side_agent');
    expect(GENERAL_PRESET_KEYS).not.toContain('side_agent');
    expect(EXEC_SETTING_KEYS).not.toContain('side_agent');
    expect(GENERAL_PRESET_KV_KEYS).not.toContain('side_agent');
    expect(Object.keys(session_enums)).not.toContain('side_agent');
  });

  test('mirrors the side_agent values on the client', () => {
    expect(CLIENT_SIDE_AGENTS).toEqual(SIDE_AGENTS);
  });

  test('keeps base_sync_accept_local_commits off every per-bead surface', () => {
    expect(BEAD_APPLY_KEYS).not.toContain('base_sync_accept_local_commits');
    expect(GENERAL_PRESET_KEYS).not.toContain('base_sync_accept_local_commits');
    expect(EXEC_SETTING_KEYS).not.toContain('base_sync_accept_local_commits');
    expect(GENERAL_PRESET_KV_KEYS).not.toContain(
      'base_sync_accept_local_commits'
    );
  });

  test('keeps bdui_url off every per-bead surface (metadata_key forbidden)', () => {
    expect(BEAD_APPLY_KEYS).not.toContain('bdui_url');
    expect(GENERAL_PRESET_KEYS).not.toContain('bdui_url');
    expect(EXEC_SETTING_KEYS).not.toContain('bdui_url');
    expect(
      Object.keys(execSettingEnums(resolveCatalog({ warn: () => {} })))
    ).not.toContain('bdui_url');
  });

  test('excludes the obsolete bdui_url key from session enums', () => {
    const session_enums = sessionDefaultEnums(
      resolveCatalog({ warn: () => {} })
    );

    expect(Object.keys(session_enums)).not.toContain('bdui_url');
  });

  test('gives the bool key no enum entry either, since it is typed bool', () => {
    const session_enums = sessionDefaultEnums(
      resolveCatalog({ warn: () => {} })
    );

    expect(WORKSPACE_KV_KEYS).toContain('base_sync_accept_local_commits');
    expect(Object.keys(session_enums)).not.toContain(
      'base_sync_accept_local_commits'
    );
  });

  test('replaces seven canonical kv keys for a general apply', () => {
    expect(GENERAL_PRESET_KV_KEYS).toHaveLength(7);

    expect(presetKvKeysFor('general')).toEqual(GENERAL_PRESET_KV_KEYS);
    expect(GENERAL_PRESET_KV_KEYS).not.toContain('impl_dispatch');
    expect(GENERAL_PRESET_KV_KEYS).not.toContain('workflow_mode');
    expect(GENERAL_PRESET_KV_KEYS).not.toContain('bdui_url');
    expect(
      GENERAL_PRESET_KV_KEYS.every((key) => GENERAL_PRESET_KEYS.includes(key))
    ).toBe(true);
  });

  test('replaces the eight prefixed kv keys for a quick_fix apply', () => {
    expect(presetKvKeysFor('quick_fix')).toEqual(QUICK_FIX_KV_KEYS);

    for (const key of QUICK_FIX_KV_KEYS) {
      expect(GENERAL_PRESET_KV_KEYS).not.toContain(key);
    }
  });

  test('offers versioned auto alongside catalog model tokens', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const session_enums = sessionDefaultEnums(catalog);

    expect(session_enums.quick_fix_impl_model).toEqual([
      'auto',
      ...Object.keys(catalog.model_index),
      'neon',
      'carbon',
      'argon',
      'hydrogen'
    ]);
    expect(
      normalizeSessionDefaults({ quick_fix_impl_model: 'auto' }).values
    ).toEqual({});
    expect(
      normalizeSessionDefaults({
        assignment_version: 1,
        quick_fix_impl_model: 'auto'
      }).values
    ).toEqual({ quick_fix_impl_model: 'auto' });
  });

  test('mirrors every quick_fix session enum from the contract', () => {
    const session_enums = sessionDefaultEnums(
      resolveCatalog({ warn: () => {} })
    );

    expect(session_enums.quick_fix_impl_dispatch).toEqual([
      'delegated',
      'main'
    ]);
    expect(session_enums.quick_fix_impl_runtime).toEqual([
      'auto',
      'claude',
      'codex',
      'agy'
    ]);
    expect(session_enums.quick_fix_impl_effort).toEqual(
      session_enums.impl_effort
    );
    expect(session_enums.quick_fix_impl_effort).toContain('auto');
    expect(session_enums.quick_fix_impl_speed).toEqual(['default', 'fast']);
  });

  test('retires the merged SESSION_DEFAULT_KEYS surface', () => {
    expect(/** @type {any} */ (enums).SESSION_DEFAULT_KEYS).toBeUndefined();
  });

  test('exposes the step-review model vocabulary', () => {
    expect(REVIEW_STEP_MODELS).toEqual([
      'codex',
      'astra',
      'opus',
      'fable',
      'neon',
      'self',
      'skip'
    ]);
  });

  test('exposes the legacy plan review vocabulary with Opus and skip', () => {
    expect(PLAN_REVIEW_MODELS).toEqual([
      'codex',
      'astra',
      'opus',
      'fable',
      'neon',
      'skip'
    ]);
  });

  test('fixes the review effort vocabulary at four levels', () => {
    expect(REVIEW_EFFORTS).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  test('fixes the review speed vocabulary at two tiers', () => {
    expect(REVIEW_SPEEDS).toEqual(['default', 'fast']);
  });

  test('drops the retired review_model surface entirely', () => {
    expect(/** @type {any} */ (enums).REVIEW_MODELS).toBeUndefined();
    expect(/** @type {any} */ (enums).EXEC_SETTING_ENUMS).toBeUndefined();
    expect(/** @type {any} */ (enums).IMPL_MODELS).toBeUndefined();
    expect(Object.hasOwn(execSettingEnums(), 'review_model')).toBe(false);
  });
});

describe('worker/exec-enums preset profiles', () => {
  test('accepts every quick_fix preset key under its own profile', () => {
    const result = validateImplPresetSettings(
      {
        orchestration_model: 'sol',
        orchestration_effort: 'high',
        orchestration_speed: 'fast',
        impl_dispatch: 'delegated',
        impl_runtime: 'codex',
        impl_model: 'sol',
        impl_effort: 'auto',
        impl_speed: 'fast'
      },
      { applies_to: 'quick_fix' }
    );

    expect(result).toEqual({ ok: true });
  });

  test('rejects a prefixed quick_fix key in the general profile', () => {
    const result = validateImplPresetSettings({
      quick_fix_impl_runtime: 'codex'
    });

    expect(result).toEqual({
      ok: false,
      reason: 'unknown_impl_preset_key:quick_fix_impl_runtime'
    });
  });

  test('rejects a session review key in the quick_fix profile', () => {
    const result = validateImplPresetSettings(
      { spec_review_model: 'fable' },
      { applies_to: 'quick_fix' }
    );

    expect(result).toEqual({
      ok: false,
      reason: 'unknown_impl_preset_key:spec_review_model'
    });
  });

  test('accepts an auto runtime in both profiles', () => {
    const quick_fix = validateImplPresetSettings(
      { impl_runtime: 'auto' },
      { applies_to: 'quick_fix' }
    );
    const general = validateImplPresetSettings({ impl_runtime: 'auto' });

    expect(quick_fix).toEqual({ ok: true });
    expect(general).toEqual({ ok: true });
  });

  test('accepts an auto model in both profiles', () => {
    const quick_fix = validateImplPresetSettings(
      { impl_model: 'auto' },
      { applies_to: 'quick_fix' }
    );
    const general = validateImplPresetSettings({ impl_model: 'auto' });

    expect(quick_fix).toEqual({ ok: true });
    expect(general).toEqual({ ok: true });
  });

  test('keeps the auto effort in the quick_fix profile', () => {
    const result = validateImplPresetSettings(
      { impl_effort: 'auto' },
      { applies_to: 'quick_fix' }
    );

    expect(result).toEqual({ ok: true });
  });

  test('names the mismatch reason canonically in the quick_fix profile', () => {
    const result = validateImplPresetSettings(
      { impl_runtime: 'claude', impl_model: 'astra' },
      { applies_to: 'quick_fix' }
    );

    expect(result).toEqual({ ok: false, reason: 'provider_model_mismatch' });
  });

  test('rejects workflow_mode as an unknown preset key', () => {
    const result = validateImplPresetSettings({
      workflow_mode: 'fast_track'
    });

    expect(result).toEqual({
      ok: false,
      reason: 'unknown_impl_preset_key:workflow_mode'
    });
  });

  test('rejects a fast implementation speed when the resolved runner lacks that tier', () => {
    const result = validateImplPresetSettings(
      { impl_runtime: 'claude', impl_speed: 'fast' },
      { applies_to: 'quick_fix' }
    );

    expect(result).toEqual({ ok: false, reason: 'impl_speed_unsupported' });
  });

  test('accepts a fast implementation speed while no runner is resolvable', () => {
    const result = validateImplPresetSettings(
      { impl_speed: 'fast' },
      { applies_to: 'quick_fix' }
    );

    expect(result).toEqual({ ok: true });
  });

  test('rejects a general fast implementation on Claude', () => {
    const result = validateImplPresetSettings({
      impl_runtime: 'claude',
      impl_speed: 'fast'
    });

    expect(result).toEqual({ ok: false, reason: 'impl_speed_unsupported' });
  });

  test('rejects a fast orchestration speed when the chosen model lacks that tier', () => {
    const result = validateImplPresetSettings(
      {
        orchestration_model: 'opus',
        orchestration_speed: 'fast'
      },
      { applies_to: 'quick_fix' }
    );

    expect(result).toEqual({
      ok: false,
      reason: 'orchestration_speed_unsupported'
    });
  });

  test('rejects a general fast orchestration on Claude', () => {
    const result = validateImplPresetSettings({
      orchestration_model: 'opus',
      orchestration_speed: 'fast'
    });

    expect(result).toEqual({
      ok: false,
      reason: 'orchestration_speed_unsupported'
    });
  });

  test('validates review speed without a missing enum crash', () => {
    const accepted = validateImplPresetSettings({
      impl_review_speed: 'fast'
    });
    const rejected = validateImplPresetSettings({
      impl_review_speed: 'turbo'
    });

    expect(accepted).toEqual({ ok: true });
    expect(rejected).toEqual({
      ok: false,
      reason: 'invalid_impl_review_speed'
    });
  });

  test('reuses the exec-setting orchestration enums in both profiles', () => {
    const catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            nova: {
              id: 'gpt-5.7-nova',
              efforts: ['ultra'],
              speed_tiers: ['default', 'fast']
            }
          }
        }
      },
      warn: () => {}
    });

    const general_enums = implPresetEnums('general', catalog);
    const quick_fix_enums = implPresetEnums('quick_fix', catalog);
    const exec_enums = execSettingEnums(catalog);

    for (const key of ORCHESTRATION_KEYS) {
      expect(general_enums[key]).toEqual(exec_enums[key]);
      expect(quick_fix_enums[key]).toEqual(exec_enums[key]);
    }
  });

  test('mirrors the contract quick_fix implementation vocabulary onto canonical names', () => {
    const catalog = resolveCatalog({ warn: () => {} });
    const session_enums = sessionDefaultEnums(catalog);

    const quick_fix_enums = implPresetEnums('quick_fix', catalog);

    for (const key of QUICK_FIX_IMPL_KEYS) {
      expect(quick_fix_enums[key]).toEqual(
        session_enums[QUICK_FIX_LANE_MAP[key]]
      );
    }
  });

  test('validates orchestration values from the injected catalog', () => {
    const catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            nova: {
              id: 'gpt-5.7-nova',
              efforts: ['ultra'],
              speed_tiers: ['default', 'fast']
            }
          }
        }
      },
      warn: () => {}
    });

    const accepted = validateImplPresetSettings(
      {
        orchestration_model: 'nova',
        orchestration_effort: 'ultra',
        orchestration_speed: 'fast'
      },
      { catalog }
    );
    const rejected = validateImplPresetSettings(
      { orchestration_model: 'removed-model' },
      { catalog }
    );

    expect(accepted).toEqual({ ok: true });
    expect(rejected).toEqual({
      ok: false,
      reason: 'invalid_orchestration_model'
    });
  });

  test('preserves auto literals and the main-dispatch coherence exemption', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const auto = validateImplPresetSettings(
      {
        impl_dispatch: 'delegated',
        impl_runtime: 'auto',
        impl_model: 'auto',
        impl_effort: 'auto'
      },
      { catalog }
    );
    const main = validateImplPresetSettings(
      {
        impl_dispatch: 'main',
        impl_runtime: 'claude',
        impl_model: 'terra'
      },
      { catalog }
    );

    expect(auto).toEqual({ ok: true });
    expect(main).toEqual({ ok: true });
  });
});

describe('worker/exec-enums execSettingEnums (catalog-driven)', () => {
  test('covers the canonical 15 workspace-global exec keys in contract order', () => {
    expect(EXEC_SETTING_KEYS).toEqual(EXPECTED_KEYS);
    expect(Object.keys(execSettingEnums())).toEqual(EXPECTED_KEYS);
  });

  test('takes the model keys from the injected catalog model index', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const table = execSettingEnums(catalog);

    expect(table.orchestration_model).toEqual([
      'auto',
      ...Object.keys(catalog.model_index)
    ]);
    expect(table.impl_model).toEqual([
      ...Object.keys(catalog.model_index),
      'neon',
      'carbon',
      'argon',
      'hydrogen'
    ]);
    expect(table.impl_model).toContain('sol');
    expect(table.impl_model).toContain('opus');
  });

  test('separates outer effort and speed unions from implementation effort', () => {
    const table = execSettingEnums(resolveCatalog({ warn: () => {} }));

    expect(table.orchestration_effort).toEqual([
      'auto',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra'
    ]);
    expect(table.impl_effort).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ]);
    expect(table.orchestration_speed).toEqual(['default', 'fast']);
    // `minimal` is on the codex runner-wide list but every builtin codex model
    // pins its own efforts, so no model actually accepts it.
    expect(table.impl_effort).not.toContain('minimal');
  });

  test('a runner-wide effort reaches the union through a model that pins nothing', () => {
    const catalog = resolveCatalog({
      overrides: { codex: { models: { nova: { id: 'gpt-5.7-nova' } } } },
      warn: () => {}
    });

    expect(execSettingEnums(catalog).impl_effort).toContain('minimal');
  });

  test('a config-added model reaches the model keys through the catalog', () => {
    const catalog = resolveCatalog({
      overrides: {
        codex: { models: { nova: { id: 'gpt-5.7-nova', efforts: ['ultra'] } } }
      },
      warn: () => {}
    });

    const table = execSettingEnums(catalog);

    expect(table.orchestration_model).toContain('nova');
    expect(table.impl_effort).toContain('ultra');
  });

  test('the review keys are catalog-independent contract vocabularies', () => {
    const table = execSettingEnums(resolveCatalog({ active: ['claude'] }));

    expect(table.impl_review_model).toEqual(
      reviewAutoSupport().model
        ? [...REVIEW_STEP_MODELS, 'auto']
        : REVIEW_STEP_MODELS
    );
    expect(table.impl_review_effort).toEqual(
      reviewAutoSupport().effort ? [...REVIEW_EFFORTS, 'auto'] : REVIEW_EFFORTS
    );
    expect(table.impl_review_speed).toEqual(REVIEW_SPEEDS);
  });

  test('exposes the implementation runtime contract enum', () => {
    expect(IMPL_RUNTIMES).toEqual(['auto', 'claude', 'codex', 'agy']);
    expect(execSettingEnums().impl_runtime).toEqual(IMPL_RUNTIMES);
  });

  test('mirrors the client implementation runtime enum exactly', () => {
    expect(IMPL_RUNTIMES).toEqual(CLIENT_IMPL_RUNTIMES);
  });
});

describe('worker/exec-enums reviewer token validation', () => {
  test.each(['codex', 'astra'])(
    'accepts %s across bead review settings',
    (reviewer_model) => {
      const settings = {
        spec_review_model: reviewer_model,
        impl_review_model: reviewer_model,
        plan_review_model: reviewer_model
      };

      const result = validateExecSettings(settings);

      expect(result).toMatchObject({ ok: true });
    }
  );

  test.each(['codex', 'astra'])(
    'accepts %s across execution preset review settings',
    (reviewer_model) => {
      const settings = {
        impl_review_model: reviewer_model
      };

      const result = validateImplPresetSettings(settings);

      expect(result).toEqual({ ok: true });
    }
  );

  test.each(['codex', 'astra', 'opus'])(
    'accepts %s across workspace review settings',
    (reviewer_model) => {
      const settings = {
        spec_review_model: reviewer_model,
        impl_review_model: reviewer_model,
        plan_review_model: reviewer_model
      };

      const result = validateSessionDefaultsPatch(settings);

      expect(result).toEqual({ ok: true, patch: settings });
    }
  );
});

describe('worker/exec-enums implementation target coherence', () => {
  test('marks stale known settings incompatible across all 15 keys', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    expect(
      validateExecSettings(
        { orchestration_model: 'removed-model' },
        { catalog }
      )
    ).toMatchObject({ ok: false, reason: 'invalid_orchestration_model' });
    expect(
      validateExecSettings(
        { impl_review_model: 'removed-reviewer' },
        { catalog }
      )
    ).toMatchObject({ ok: false, reason: 'invalid_impl_review_model' });
    expect(
      validateExecSettings({ impl_review_effort: 'max' }, { catalog })
    ).toMatchObject({ ok: false, reason: 'invalid_impl_review_effort' });
  });

  test('validates review speed without a missing enum crash', () => {
    const accepted = validateExecSettings({ impl_review_speed: 'fast' });
    const rejected = validateExecSettings({ impl_review_speed: 'turbo' });

    expect(accepted).toMatchObject({ ok: true });
    expect(rejected).toEqual({
      ok: false,
      reason: 'invalid_impl_review_speed'
    });
  });

  test('infers a provider only for a known model-only legacy value', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    expect(inferImplRuntime({ impl_model: 'terra' }, catalog)).toBe('codex');
    expect(inferImplRuntime({ impl_model: 'removed-model' }, catalog)).toBe(
      undefined
    );
    expect(
      inferImplRuntime({ impl_runtime: 'auto', impl_model: 'terra' }, catalog)
    ).toBe(undefined);
  });

  test('rejects active model-only writes while accepting the read-only legacy form', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    expect(
      validateImplSettings(
        { impl_model: 'terra', impl_effort: 'high' },
        { catalog, active_writer: false }
      )
    ).toMatchObject({ ok: true, impl_runtime: 'codex', inferred: true });
    expect(
      validateImplSettings(
        { impl_model: 'terra', impl_effort: 'high' },
        { catalog, active_writer: true }
      )
    ).toMatchObject({ ok: false, reason: 'impl_runtime_required' });
  });

  test('requires the selected runtime, model, and effort to share one provider', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    expect(
      validateImplSettings(
        { impl_runtime: 'codex', impl_model: 'terra', impl_effort: 'high' },
        { catalog, active_writer: true }
      )
    ).toMatchObject({ ok: true, impl_runtime: 'codex' });
    expect(
      validateImplSettings(
        { impl_runtime: 'claude', impl_model: 'terra' },
        { catalog, active_writer: true }
      )
    ).toMatchObject({ ok: false, reason: 'provider_model_mismatch' });
    expect(
      validateImplSettings(
        { impl_runtime: 'codex', impl_model: 'terra', impl_effort: 'max' },
        { catalog, active_writer: true }
      )
    ).toMatchObject({ ok: false, reason: 'illegal_impl_effort' });
  });

  test('keeps auto as the runtime when no exact model is chosen', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'auto' },
      { catalog, active_writer: true }
    );

    expect(result).toMatchObject({
      ok: true,
      impl_runtime: 'auto',
      inferred: false
    });
  });

  test('checks the effort of an auto runtime against the exact model', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const accepted = validateImplSettings(
      { impl_runtime: 'auto', impl_model: 'opus', impl_effort: 'xhigh' },
      { catalog, active_writer: true }
    );
    const rejected = validateImplSettings(
      { impl_runtime: 'auto', impl_model: 'opus', impl_effort: 'max' },
      { catalog, active_writer: true }
    );

    expect(accepted).toMatchObject({ ok: true, impl_runtime: 'auto' });
    expect(rejected).toMatchObject({
      ok: false,
      reason: 'illegal_impl_effort'
    });
  });

  test('validates the literal auto model and effort as an unspecified target', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'auto', impl_model: 'auto', impl_effort: 'auto' },
      { catalog, active_writer: false }
    );

    expect(result).toEqual({ ok: true, impl_runtime: 'auto', inferred: false });
  });

  test('accepts a model-less auto effort from the whole catalog union', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'auto', impl_effort: 'max' },
      { catalog, active_writer: true }
    );

    expect(result).toMatchObject({ ok: true, impl_runtime: 'auto' });
  });

  test('ignores the controller provider when the runtime is auto', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      {
        orchestration_model: 'opus',
        impl_runtime: 'auto',
        impl_model: 'sol',
        impl_effort: 'high'
      },
      { catalog, active_writer: true, controller_runtime: 'claude' }
    );

    expect(result).toMatchObject({ ok: true, impl_runtime: 'auto' });
  });

  test('rejects the retired inherit runtime', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'inherit', impl_model: 'terra' },
      { catalog, active_writer: true }
    );

    expect(result).toEqual({ ok: false, reason: 'invalid_impl_runtime' });
  });

  test('never answers with the retired controller_runtime_required reason', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const reasons = [
      { impl_runtime: 'auto', impl_model: 'terra' },
      { impl_runtime: 'auto', impl_model: 'opus' },
      { impl_runtime: 'auto' }
    ].map(
      (settings) =>
        /** @type {{ reason?: string }} */ (
          validateImplSettings(settings, { catalog, active_writer: true })
        ).reason
    );

    expect(reasons).toEqual([undefined, undefined, undefined]);
  });
});

describe('workspace kv mirror across the two runtimes', () => {
  test('matches every quick_fix key list and lane mapping exactly', () => {
    expect(QUICK_FIX_KV_KEYS).toEqual(CLIENT_QUICK_FIX_KV_KEYS);
    expect(QUICK_FIX_ORCHESTRATION_KEYS).toEqual(
      CLIENT_QUICK_FIX_ORCHESTRATION_KEYS
    );
    expect(QUICK_FIX_LANE_MAP).toEqual(CLIENT_QUICK_FIX_LANE_MAP);
  });

  test('judges common Worker URL origins the same way on both sides', () => {
    const cases = [
      'http://100.64.0.1:3000',
      'https://beads.example',
      'http://host:3000/',
      'http://host:3000/api',
      'http://host:3000?a=1',
      'http://host:3000#x',
      'http://user:pw@host:3000',
      'HTTP://HOST:3000',
      '100.64.0.1:3000',
      'ftp://host',
      ''
    ];

    const disagreements = cases
      .map((value) => [
        value,
        isHttpOriginValue(value),
        clientIsHttpOriginValue(value)
      ])
      .filter(
        ([, server_verdict, client_verdict]) =>
          server_verdict !== client_verdict
      );

    expect(disagreements).toEqual([]);
  });
});

test.each(['astra', 'sol'])(
  'accepts %s orchestration with a Codex implementation preset',
  (orchestration_model) => {
    const result = validateImplPresetSettings({
      orchestration_model,
      orchestration_effort: 'high',
      orchestration_speed: 'default',
      impl_dispatch: 'delegated',
      impl_runtime: 'codex',
      impl_model: 'astra',
      impl_effort: 'max',
      impl_speed: 'default',
      impl_review_model: 'fable',
      impl_review_effort: 'xhigh'
    });

    expect(result).toEqual({ ok: true });
  }
);

test('rejects Astra implementation under the Claude runtime', () => {
  const result = validateImplPresetSettings({
    impl_dispatch: 'delegated',
    impl_runtime: 'claude',
    impl_model: 'astra'
  });

  expect(result.ok).toBe(false);
});

describe('worker/exec-enums stored agy values (UI-6o70)', () => {
  test('accepts a stored agy implementation runtime on read', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'agy' },
      { catalog, active_writer: false }
    );

    expect(result).toEqual({ ok: true, impl_runtime: 'agy', inferred: false });
  });

  test('accepts a stored agy runtime with a catalog effort on read', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'agy', impl_effort: 'high' },
      { catalog, active_writer: false }
    );

    expect(result).toMatchObject({ ok: true, impl_runtime: 'agy' });
  });

  test('accepts an agy implementation runtime on write', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'agy' },
      { catalog, active_writer: true }
    );

    expect(result).toEqual({ ok: true, impl_runtime: 'agy', inferred: false });
  });

  test('still rejects a stored gemini implementation runtime on read', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'gemini' },
      { catalog, active_writer: false }
    );

    expect(result).toEqual({ ok: false, reason: 'invalid_impl_runtime' });
  });

  test('reads agy runtimes and neon reviewers from the workspace session defaults', () => {
    const catalog = resolveCatalog({ warn: () => {} });
    const stored = {
      schema: 1,
      impl_runtime: 'agy',
      quick_fix_impl_runtime: 'agy',
      spec_review_model: 'neon',
      plan_review_model: 'neon',
      impl_review_model: 'neon',
      quick_fix_impl_review_model: 'neon'
    };

    const result = normalizeSessionDefaults(stored, { catalog });

    expect(result).toEqual({
      values: {
        impl_runtime: 'agy',
        quick_fix_impl_runtime: 'agy',
        spec_review_model: 'neon',
        plan_review_model: 'neon',
        impl_review_model: 'neon',
        quick_fix_impl_review_model: 'neon'
      },
      warnings: []
    });
  });

  test('still drops gemini values from the workspace session defaults', () => {
    const catalog = resolveCatalog({ warn: () => {} });
    const stored = {
      quick_fix_impl_runtime: 'gemini',
      spec_review_model: 'gemini'
    };

    const result = normalizeSessionDefaults(stored, { catalog });

    expect(result).toEqual({
      values: {},
      warnings: [
        'invalid_value:quick_fix_impl_runtime',
        'invalid_value:spec_review_model'
      ]
    });
  });
});

/**
 * Run `body` with a fake agy model list installed behind the process catalog.
 *
 * @param {string[]} names
 * @param {() => void} body
 */
async function withAgyList(names, body) {
  const { __setAgyModelListForTest } = await import('./agy-model-list.js');
  const { __resetRuntimeCatalogForTest } = await import('./runner/index.js');
  __setAgyModelListForTest(
    /** @type {any} */ ({
      names: () => names,
      revision: () => 1,
      status: () => null,
      stop: () => {}
    })
  );
  __resetRuntimeCatalogForTest();
  try {
    body();
  } finally {
    __setAgyModelListForTest(null);
    __resetRuntimeCatalogForTest();
  }
}

describe('worker/exec-enums agy write paths (UI-ufgo Phase 4)', () => {
  test('offers agy and neon among the write vocabularies', () => {
    const table = sessionDefaultEnums(resolveCatalog({ warn: () => {} }));

    expect(IMPL_RUNTIMES).toContain('agy');
    expect(REVIEW_STEP_MODELS).toContain('neon');
    expect(PLAN_REVIEW_MODELS).toContain('neon');
    expect(table.quick_fix_impl_runtime).toEqual([
      'auto',
      'claude',
      'codex',
      'agy'
    ]);
    expect(table.quick_fix_impl_review_model).toContain('neon');
  });

  test('offers listed agy ids as session models and families as workflow models', async () => {
    await withAgyList(['gemini-4-neon-high', 'gemini-4-carbon-medium'], () => {
      const table = execSettingEnums();

      expect(table.orchestration_model).toContain('gemini-4-neon-high');
      expect(table.impl_model).toEqual(
        expect.arrayContaining(['neon', 'carbon', 'argon', 'hydrogen'])
      );
      expect(table.impl_model).not.toContain('gemini-4-neon-high');
    });
  });

  test('accepts an agy family with an agy effort on write', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'agy', impl_model: 'neon', impl_effort: 'xhigh' },
      { catalog, active_writer: true }
    );

    expect(result).toEqual({ ok: true, impl_runtime: 'agy', inferred: false });
  });

  test('derives the agy runtime from a family under auto', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'auto', impl_model: 'carbon', impl_effort: 'medium' },
      { catalog, active_writer: true }
    );

    expect(result).toEqual({ ok: true, impl_runtime: 'auto', inferred: false });
  });

  test('refuses an agy family under a claude runtime', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'claude', impl_model: 'neon' },
      { catalog, active_writer: true }
    );

    expect(result).toEqual({ ok: false, reason: 'provider_model_mismatch' });
  });

  test('refuses an effort no agy id carries', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const result = validateImplSettings(
      { impl_runtime: 'agy', impl_model: 'neon', impl_effort: 'minimal' },
      { catalog, active_writer: true }
    );

    expect(result).toEqual({ ok: false, reason: 'illegal_impl_effort' });
  });

  test('refuses a raw agy id as a stored workflow model', async () => {
    await withAgyList(['gemini-4-neon-high'], () => {
      const result = validateImplSettings(
        { impl_runtime: 'agy', impl_model: 'gemini-4-neon-high' },
        { active_writer: true }
      );

      expect(result).toEqual({ ok: false, reason: 'unknown_impl_model' });
    });
  });

  test('infers the agy runtime from a legacy family-only setting', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    const runtime = inferImplRuntime({ impl_model: 'hydrogen' }, catalog);

    expect(runtime).toBe('agy');
  });
});

describe('worker/exec-enums splitAgyWorkflowModels (UI-ufgo Phase 4)', () => {
  test('splits an agy id into its family and effort with the agy runtime', () => {
    const settings = { impl_model: 'gemini-4-carbon-medium' };

    const result = enums.splitAgyWorkflowModels(settings);

    expect(result).toEqual({
      ok: true,
      settings: {
        impl_runtime: 'agy',
        impl_model: 'carbon',
        impl_effort: 'medium'
      }
    });
  });

  test('splits the quick_fix model under its own prefix', () => {
    const settings = {
      quick_fix_impl_runtime: 'agy',
      quick_fix_impl_model: 'gemini-4-neon-xhigh'
    };

    const result = enums.splitAgyWorkflowModels(settings);

    expect(result).toEqual({
      ok: true,
      settings: {
        quick_fix_impl_runtime: 'agy',
        quick_fix_impl_model: 'neon',
        quick_fix_impl_effort: 'xhigh'
      }
    });
  });

  test('keeps an auto runtime beside a split agy id', () => {
    const settings = { impl_runtime: 'auto', impl_model: 'gemini-4-neon-low' };

    const result = enums.splitAgyWorkflowModels(settings);

    expect(result).toEqual({
      ok: true,
      settings: { impl_runtime: 'auto', impl_model: 'neon', impl_effort: 'low' }
    });
  });

  test('leaves an omitted runtime unset when the stored runtime is auto', () => {
    const settings = { impl_model: 'gemini-4-neon-high' };

    const result = enums.splitAgyWorkflowModels(settings, {
      impl_runtime: 'auto'
    });

    expect(result).toEqual({
      ok: true,
      settings: { impl_model: 'neon', impl_effort: 'high' }
    });
  });

  test('keeps an explicitly cleared runtime as a clear', () => {
    const settings = { impl_runtime: null, impl_model: 'gemini-4-neon-high' };

    const result = enums.splitAgyWorkflowModels(settings);

    expect(result).toEqual({
      ok: true,
      settings: { impl_runtime: null, impl_model: 'neon', impl_effort: 'high' }
    });
  });

  test('refuses an agy id beside a different effort', () => {
    const settings = {
      impl_model: 'gemini-4-neon-high',
      impl_effort: 'medium'
    };

    const result = enums.splitAgyWorkflowModels(settings);

    expect(result).toEqual({ ok: false, reason: 'agy_effort_conflict' });
  });

  test('refuses an agy id beside another provider runtime', () => {
    const settings = {
      impl_runtime: 'codex',
      impl_model: 'gemini-4-neon-high'
    };

    const result = enums.splitAgyWorkflowModels(settings);

    expect(result).toEqual({ ok: false, reason: 'provider_model_mismatch' });
  });

  test('leaves an id outside the four families for the validator to refuse', () => {
    const settings = { impl_runtime: 'agy', impl_model: 'gemini-4-zinc-high' };

    const result = enums.splitAgyWorkflowModels(settings);

    expect(result).toEqual({ ok: true, settings });
  });
});

test.each(SESSION_REVIEW_KEYS.filter((key) => key.endsWith('_speed')))(
  'validates %s against its nonempty reviewer',
  (speed_key) => {
    const model_key = speed_key.replace(/_speed$/, '_model');
    const settings = { [speed_key]: 'fast' };

    expect(enums.validateExecSpeeds(settings)).toEqual({ ok: true });
    for (const model of ['opus', 'fable', 'neon', 'self', 'skip']) {
      expect(
        enums.validateExecSpeeds({ ...settings, [model_key]: model })
      ).toEqual({ ok: false, reason: speed_key + '_unsupported' });
    }
  }
);
