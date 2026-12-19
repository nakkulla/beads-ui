import { describe, expect, test } from 'vitest';
import { APPLIED_EXEC_PRESET_KEY as SERVER_APPLIED_EXEC_PRESET_KEY } from '../../../server/worker/exec-enums.js';
import { APPLIED_EXEC_PRESET_KEY } from '../settings-dialog/session-model.js';
import {
  EFFECTIVE_GROUPS,
  buildImplPresetApplyPayload,
  buildThreeStatePayload,
  effectiveRows,
  layerSummary,
  presetDeviation,
  presetExpectationForIssue,
  presetPreviewRows,
  resolveLayer
} from './effective-settings.js';

const PROJECTION = {
  supported: true,
  session: {
    workflow_mode_default: 'standard',
    review: {
      default: 'codex',
      reviewers: {
        codex: { model: 'gpt-5.6-sol', effort: 'xhigh' },
        fable: { model: 'fable', effort: 'high' }
      }
    },
    plan_review: {
      standard_recommended: 'codex',
      fast_track_default: 'fable'
    },
    implementation: {
      default: {
        dispatch: 'delegated',
        runtime: 'codex',
        model: 'sol',
        model_id: 'gpt-5.6-sol',
        effort: 'auto',
        speed: 'default'
      },
      route_defaults: { quick_fix: { dispatch: 'main' } },
      model_catalog: { codex: { sol: 'gpt-5.6-sol', terra: 'gpt-5.6-terra' } },
      effort_by_transport: {}
    }
  },
  orchestration: {
    runtime: 'claude',
    model: 'opus',
    model_id: 'opus',
    effort: null,
    speed: 'default'
  }
};

describe('resolveLayer', () => {
  test('reports a bead metadata value as the 핀 layer', () => {
    const layer = resolveLayer(
      'impl_model',
      { impl_model: 'sol' },
      {},
      PROJECTION
    );

    expect(layer).toMatchObject({
      value: 'sol',
      source: 'pin',
      display: '5.6-sol',
      full_value: 'gpt-5.6-sol'
    });
  });

  test('reports a kv value as the 전역 layer when the bead has no pin', () => {
    const layer = resolveLayer(
      'impl_model',
      {},
      { impl_model: 'terra' },
      PROJECTION
    );

    expect(layer).toMatchObject({ value: 'terra', source: 'global' });
  });

  test('lets a bead pin win over the workspace default', () => {
    const layer = resolveLayer(
      'impl_model',
      { impl_model: 'sol' },
      { impl_model: 'terra' },
      PROJECTION
    );

    expect(layer.source).toBe('pin');
    expect(layer.value).toBe('sol');
  });

  test('reports the structured harness value when neither layer carries the key', () => {
    const layer = resolveLayer('impl_model', {}, {}, PROJECTION);

    expect(layer).toMatchObject({
      value: 'sol',
      source: 'base',
      display: '5.6-sol',
      full_value: 'gpt-5.6-sol',
      resolution: 'default'
    });
  });

  test('passes the bead route to the shared resolver', () => {
    const dispatch = resolveLayer(
      'impl_dispatch',
      { route: 'quick_fix' },
      {},
      PROJECTION
    );

    expect(dispatch).toMatchObject({
      value: 'main',
      source: 'base',
      display: '메인'
    });
  });

  test('treats workflow_mode=standard on the bead as a real pin', () => {
    const layer = resolveLayer(
      'workflow_mode',
      { workflow_mode: 'standard' },
      { workflow_mode: 'fast_track' },
      PROJECTION
    );

    expect(layer).toMatchObject({ value: 'standard', source: 'pin' });
  });

  test('ignores an empty metadata string rather than reading it as a pin', () => {
    const layer = resolveLayer(
      'impl_model',
      { impl_model: '' },
      {},
      PROJECTION
    );

    expect(layer.source).toBe('base');
  });
});

describe('effectiveRows', () => {
  test('keeps explicit auto separate from a fixed workspace default', () => {
    const pin = { impl_review_model: 'auto', impl_review_effort: 'auto' };

    const rows = effectiveRows(
      Object.keys(pin),
      pin,
      { impl_review_model: 'fable', impl_review_effort: 'low' },
      PROJECTION
    );

    expect(rows.map((row) => [row.value, row.source, row.display])).toEqual([
      ['auto', 'pin', '자동(auto) · 실행 도구와 모델'],
      ['auto', 'pin', '자동(auto)']
    ]);
  });
  test('reads the quick fix review value first on a quick fix issue', () => {
    const workspace = {
      impl_review_model: 'codex',
      quick_fix_impl_review_model: 'fable',
      quick_fix_impl_review_effort: 'low',
      quick_fix_impl_review_speed: 'fast'
    };

    const rows = effectiveRows(
      ['impl_review_model', 'impl_review_effort', 'impl_review_speed'],
      { route: 'quick_fix' },
      workspace,
      PROJECTION
    );
    const pinned = resolveLayer(
      'impl_review_model',
      { route: 'quick_fix', impl_review_model: 'codex' },
      workspace,
      PROJECTION
    );

    expect(rows.map((entry) => entry.value)).toEqual(['fable', 'low', 'fast']);
    expect(pinned).toMatchObject({ value: 'codex', source: 'pin' });
  });
  test('produces one row per key of the requested group', () => {
    const rows = effectiveRows(
      ['workflow_mode', 'impl_model'],
      { impl_model: 'sol' },
      { workflow_mode: 'fast_track' },
      PROJECTION
    );

    expect(rows).toMatchObject([
      { key: 'workflow_mode', value: 'fast_track', source: 'global' },
      { key: 'impl_model', value: 'sol', source: 'pin' }
    ]);
  });

  test('groups the editor into 워크플로우 · 오케스트레이션 · 워커 구현 · 리뷰', () => {
    expect(EFFECTIVE_GROUPS.map((group) => group.label)).toEqual([
      '워크플로우',
      '오케스트레이션',
      '워커 구현',
      '리뷰'
    ]);
  });

  test('reads the orchestration group before the worker implementation group', () => {
    expect(EFFECTIVE_GROUPS.map((group) => group.id)).toEqual([
      'workflow',
      'orchestration',
      'implementation',
      'review'
    ]);
  });

  test('never places an orchestration key outside the 오케스트레이션 group', () => {
    for (const group of EFFECTIVE_GROUPS) {
      if (group.id === 'orchestration') {
        continue;
      }
      expect(group.keys.some((key) => key.startsWith('orchestration_'))).toBe(
        false
      );
    }
  });
});

describe('layerSummary', () => {
  test('counts the pinned and workspace-sourced keys', () => {
    const summary = layerSummary(
      ['workflow_mode', 'impl_model', 'impl_effort'],
      { impl_model: 'sol' },
      { workflow_mode: 'fast_track' },
      PROJECTION
    );

    expect(summary).toEqual({ pin: 1, global: 1, base: 1 });
  });

  test('derives reviewer effort and dynamic disabled states from the same rows', () => {
    const rows = effectiveRows(
      [
        'impl_review_model',
        'impl_review_effort',
        'impl_dispatch',
        'impl_runtime',
        'impl_model'
      ],
      { impl_dispatch: 'main', impl_runtime: 'inherit' },
      { impl_review_model: 'fable' },
      PROJECTION
    );

    expect(rows).toMatchObject([
      { value: 'fable', source: 'global', display: 'fable' },
      { value: 'high', source: 'base', display: 'high' },
      { value: 'main', source: 'pin', display: '메인' },
      { value: null, resolution: 'not_applicable' },
      { value: null, resolution: 'not_applicable' }
    ]);
  });
});

describe('buildThreeStatePayload', () => {
  test('sends an explicit value as a literal write', () => {
    expect(buildThreeStatePayload('UI-1', 'workflow_mode', 'standard')).toEqual(
      { id: 'UI-1', key: 'workflow_mode', value: 'standard' }
    );
  });

  test('sends an empty value for the (기본) choice, the only deletion', () => {
    expect(buildThreeStatePayload('UI-1', 'workflow_mode', null)).toEqual({
      id: 'UI-1',
      key: 'workflow_mode',
      value: ''
    });
  });
});

describe('buildImplPresetApplyPayload', () => {
  test('addresses one bead with the preset id and the snapshot revision', () => {
    expect(buildImplPresetApplyPayload('UI-1', 'preset-1', 3)).toEqual({
      id: 'UI-1',
      preset_id: 'preset-1',
      expected_revision: 3
    });
  });

  test('returns null without a chosen preset so no request is sent', () => {
    expect(buildImplPresetApplyPayload('UI-1', '', 3)).toBe(null);
  });
});

const RUNNER_CATALOG = {
  runners: {
    claude: { command: 'claude', models: { opus: { id: 'opus' } } },
    codex: { command: 'codex', models: { sol: { id: 'gpt-5.6-sol' } } }
  }
};

describe('APPLIED_EXEC_PRESET_KEY', () => {
  test('mirrors the server vocabulary exactly', () => {
    expect(APPLIED_EXEC_PRESET_KEY).toBe(SERVER_APPLIED_EXEC_PRESET_KEY);
  });
});

describe('presetExpectationForIssue', () => {
  test('copies the canonical values a general preset carries', () => {
    const expectation = presetExpectationForIssue(
      {
        applies_to: 'general',
        settings: { orchestration_model: 'fable', impl_model: 'opus' }
      },
      RUNNER_CATALOG
    );

    expect(expectation).toEqual({
      orchestration_model: 'fable',
      impl_model: 'opus',
      impl_runtime: 'claude'
    });
  });

  test('copies the canonical values a quick fix preset carries', () => {
    const expectation = presetExpectationForIssue(
      {
        applies_to: 'quick_fix',
        settings: {
          orchestration_model: 'fable',
          impl_dispatch: 'delegated',
          impl_runtime: 'codex',
          impl_model: 'sol'
        }
      },
      RUNNER_CATALOG
    );

    expect(expectation).toEqual({
      orchestration_model: 'fable',
      impl_dispatch: 'delegated',
      impl_runtime: 'codex',
      impl_model: 'sol'
    });
  });

  test('leaves a review key out of a quick fix projection', () => {
    const expectation = presetExpectationForIssue(
      {
        applies_to: 'quick_fix',
        settings: { impl_runtime: 'codex', plan_review_model: 'fable' }
      },
      RUNNER_CATALOG
    );

    expect(Object.hasOwn(expectation, 'plan_review_model')).toBe(false);
  });

  test('ignores a prefixed key, which no profile stores in a preset', () => {
    const expectation = presetExpectationForIssue(
      {
        applies_to: 'quick_fix',
        settings: { quick_fix_impl_model: 'sol' }
      },
      RUNNER_CATALOG
    );

    expect(expectation).toEqual({});
  });

  test('derives the runtime from the canonical model of a quick fix preset', () => {
    const expectation = presetExpectationForIssue(
      { applies_to: 'quick_fix', settings: { impl_model: 'sol' } },
      RUNNER_CATALOG
    );

    expect(expectation.impl_runtime).toBe('codex');
  });

  test('takes the explicit runtime over the one the model implies', () => {
    const expectation = presetExpectationForIssue(
      {
        applies_to: 'quick_fix',
        settings: { impl_runtime: 'claude', impl_model: 'sol' }
      },
      RUNNER_CATALOG
    );

    expect(expectation.impl_runtime).toBe('claude');
  });

  test('expects no runtime at all when the preset names neither', () => {
    const expectation = presetExpectationForIssue(
      { applies_to: 'general', settings: { impl_effort: 'high' } },
      RUNNER_CATALOG
    );

    expect(Object.hasOwn(expectation, 'impl_runtime')).toBe(false);
  });

  test('reads a preset with no applies_to field as the general profile', () => {
    const expectation = presetExpectationForIssue(
      { settings: { impl_review_model: 'fable' } },
      RUNNER_CATALOG
    );

    expect(expectation.impl_review_model).toBe('fable');
  });
});

describe('presetDeviation', () => {
  test('counts nothing right after the preset was applied', () => {
    const deviation = presetDeviation(
      { orchestration_model: 'fable', impl_dispatch: 'main' },
      {
        applies_to: 'general',
        settings: { orchestration_model: 'fable', impl_dispatch: 'main' }
      },
      'spec_backed',
      RUNNER_CATALOG
    );

    expect(deviation).toEqual({ count: 0, entries: [] });
  });

  test('counts one key the user edited by hand after applying', () => {
    const deviation = presetDeviation(
      { orchestration_model: 'fable', impl_dispatch: 'delegated' },
      {
        applies_to: 'general',
        settings: { orchestration_model: 'fable', impl_dispatch: 'main' }
      },
      'spec_backed',
      RUNNER_CATALOG
    );

    expect(deviation?.entries).toEqual([
      { key: 'impl_dispatch', actual: 'delegated', expected: 'main' }
    ]);
  });

  test('counts a pin the preset leaves empty, because applying would unset it', () => {
    const deviation = presetDeviation(
      { impl_model: 'sol' },
      { applies_to: 'general', settings: {} },
      'spec_backed',
      RUNNER_CATALOG
    );

    expect(deviation?.entries).toEqual([
      { key: 'impl_model', actual: 'sol', expected: null }
    ]);
  });

  test('counts a preset value the issue does not carry, unlike dispatchPreset', () => {
    const deviation = presetDeviation(
      { impl_runtime: 'codex' },
      {
        applies_to: 'general',
        settings: { impl_runtime: 'codex', impl_model: 'sol' }
      },
      'spec_backed',
      RUNNER_CATALOG
    );

    expect(deviation?.entries).toEqual([
      { key: 'impl_model', actual: null, expected: 'sol' }
    ]);
  });

  test('reads an empty metadata string as absence on both sides', () => {
    const deviation = presetDeviation(
      { impl_model: '' },
      { applies_to: 'general', settings: {} },
      'spec_backed',
      RUNNER_CATALOG
    );

    expect(deviation?.count).toBe(0);
  });

  test('counts nothing when the issue carries the derived runtime', () => {
    const deviation = presetDeviation(
      { impl_runtime: 'codex', impl_model: 'sol', impl_effort: 'high' },
      {
        applies_to: 'quick_fix',
        settings: { impl_model: 'sol', impl_effort: 'high' }
      },
      'quick_fix',
      RUNNER_CATALOG
    );

    expect(deviation).toEqual({ count: 0, entries: [] });
  });

  test('withholds a verdict until the runner catalog can derive the runtime', () => {
    const deviation = presetDeviation(
      { impl_runtime: 'codex', impl_model: 'sol' },
      { applies_to: 'quick_fix', settings: { impl_model: 'sol' } },
      'quick_fix',
      null
    );

    expect(deviation).toBe(null);
  });

  test('judges without a catalog when the preset states the runtime', () => {
    const deviation = presetDeviation(
      { impl_runtime: 'claude' },
      { applies_to: 'quick_fix', settings: { impl_runtime: 'claude' } },
      'quick_fix',
      null
    );

    expect(deviation).toEqual({ count: 0, entries: [] });
  });

  test('leaves the runtime absent when the arrived catalog omits the model', () => {
    const deviation = presetDeviation(
      { impl_model: 'ghost' },
      { applies_to: 'quick_fix', settings: { impl_model: 'ghost' } },
      'quick_fix',
      RUNNER_CATALOG
    );

    expect(deviation).toEqual({ count: 0, entries: [] });
  });

  test('ignores session review pins on a quick_fix issue', () => {
    const deviation = presetDeviation(
      {
        plan_review_model: 'fable',
        plan_review_effort: 'high',
        spec_review_model: 'codex',
        impl_runtime: 'codex'
      },
      { applies_to: 'quick_fix', settings: { impl_runtime: 'codex' } },
      'quick_fix',
      RUNNER_CATALOG
    );

    expect(deviation).toEqual({ count: 0, entries: [] });
  });

  test('counts a review pin the general profile would have unset', () => {
    const deviation = presetDeviation(
      { impl_review_model: 'fable' },
      { applies_to: 'general', settings: {} },
      'spec_backed',
      RUNNER_CATALOG
    );

    expect(deviation?.entries).toEqual([
      { key: 'impl_review_model', actual: 'fable', expected: null }
    ]);
  });
});

describe('presetPreviewRows', () => {
  test('lists the model and effort changes before any other key', () => {
    const preview = presetPreviewRows(
      { impl_dispatch: 'delegated' },
      {
        applies_to: 'general',
        settings: {
          impl_dispatch: 'delegated',
          impl_runtime: 'claude',
          impl_model: 'opus',
          impl_effort: 'high'
        }
      },
      'spec_backed',
      {},
      PROJECTION,
      RUNNER_CATALOG
    );

    expect(preview?.rows.map((row) => row.key)).toEqual([
      'impl_model',
      'impl_effort',
      'impl_runtime'
    ]);
  });

  test('returns no rows when the preset matches the effective values', () => {
    const preview = presetPreviewRows(
      { orchestration_model: 'fable' },
      { applies_to: 'general', settings: { orchestration_model: 'fable' } },
      'spec_backed',
      {},
      PROJECTION,
      RUNNER_CATALOG
    );

    expect(preview).toEqual({ rows: [] });
  });

  test('shows the workspace value a key falls back to once its pin is unset', () => {
    const preview = presetPreviewRows(
      { impl_effort: 'high' },
      { applies_to: 'general', settings: {} },
      'spec_backed',
      { impl_effort: 'low' },
      PROJECTION,
      RUNNER_CATALOG
    );

    expect(preview?.rows).toEqual([
      { key: 'impl_effort', before: 'high', after: 'low' }
    ]);
  });

  test('ignores a key whose layer moves while its value stays', () => {
    const preview = presetPreviewRows(
      { impl_effort: 'high' },
      { applies_to: 'general', settings: {} },
      'spec_backed',
      { impl_effort: 'high' },
      PROJECTION,
      RUNNER_CATALOG
    );

    expect(preview).toEqual({ rows: [] });
  });

  test('leaves a session review pin out of a quick_fix issue preview', () => {
    const preview = presetPreviewRows(
      { route: 'quick_fix', plan_review_model: 'fable' },
      { applies_to: 'quick_fix', settings: {} },
      'quick_fix',
      {},
      PROJECTION,
      RUNNER_CATALOG
    );

    expect(preview).toEqual({ rows: [] });
  });

  test('treats two aliases of one model as no change', () => {
    const projection = {
      ...PROJECTION,
      session: {
        ...PROJECTION.session,
        implementation: {
          ...PROJECTION.session.implementation,
          model_catalog: {
            codex: { sol: 'gpt-5.6-sol', 'sol-5.6': 'gpt-5.6-sol' }
          }
        }
      }
    };
    const catalog = {
      runners: {
        codex: {
          command: 'codex',
          models: {
            sol: { id: 'gpt-5.6-sol' },
            'sol-5.6': { id: 'gpt-5.6-sol' }
          }
        }
      }
    };

    const preview = presetPreviewRows(
      { impl_runtime: 'codex', impl_model: 'sol' },
      {
        applies_to: 'general',
        settings: { impl_runtime: 'codex', impl_model: 'sol-5.6' }
      },
      'spec_backed',
      {},
      projection,
      catalog
    );

    expect(preview).toEqual({ rows: [] });
  });

  test('withholds the preview until the runner catalog can derive the runtime', () => {
    const preview = presetPreviewRows(
      { route: 'quick_fix' },
      { applies_to: 'quick_fix', settings: { impl_model: 'sol' } },
      'quick_fix',
      {},
      PROJECTION,
      null
    );

    expect(preview).toBe(null);
  });
});
