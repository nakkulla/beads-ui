/**
 * The summary header's 복잡 chip as a rendered element (UI-8x90 §5.1).
 *
 * The panel wiring — which store the click reaches and what it does NOT send —
 * is asserted in `effective-card.test.js` over the whole panel. This file owns
 * the template's own contract: a judgement chip that opens a 사유 팝업 and
 * writes nothing.
 */
import { render } from 'lit-html';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  effectiveSettingsCardTemplate,
  summaryHeaderTemplate
} from './effective-settings-view.js';

const COMPLEX_META = {
  complex_reason: 'hard_diagnosis+invariant_reasoning'
};

/**
 * @param {Record<string, unknown>} metadata
 * @param {any} [handlers]
 * @param {string[]} [labels]
 * @returns {HTMLElement}
 */
function renderHeader(metadata, handlers = {}, labels = ['complex']) {
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  render(
    summaryHeaderTemplate(
      { id: 'UI-1', status: 'open', metadata, labels },
      /** @type {any} */ (handlers)
    ),
    mount
  );
  return mount;
}

/**
 * @param {HTMLElement} mount
 * @returns {HTMLButtonElement|null}
 */
function complexChip(mount) {
  return /** @type {HTMLButtonElement|null} */ (
    mount.querySelector('.detail-summary__chip--complex')
  );
}

beforeEach(() => {
  document.body.innerHTML = '<div id="m"></div>';
});

describe('detail header 복잡 chip (UI-8x90 §5.1, UI-7nhi §4)', () => {
  test('draws the chip as a judgement chip button', () => {
    const mount = renderHeader(COMPLEX_META);

    const chip = /** @type {HTMLButtonElement} */ (complexChip(mount));

    expect(chip.tagName).toBe('BUTTON');
    expect(chip.classList.contains('judgement-chip')).toBe(true);
    expect(chip.dataset.chipKey).toBe('complex');
  });

  test('leaves the chip enabled and carries no state attribute', () => {
    const mount = renderHeader(COMPLEX_META);

    const chip = /** @type {HTMLButtonElement} */ (complexChip(mount));

    expect(chip.dataset.state).toBeUndefined();
    expect(chip.disabled).toBe(false);
  });

  test('names the 복잡 판정 in the chip tooltip without a 상태 line', () => {
    const mount = renderHeader(COMPLEX_META);

    const chip = /** @type {HTMLButtonElement} */ (complexChip(mount));

    expect(chip.title).toBe(
      '복잡한 작업으로 판정됨\n사유: 원인이 불명확하거나 재현이 불안정해 가설-검증 루프가 필요하다 · 정합성이 상태기계·동시성·불변식 추론에 달려 있다'
    );
  });

  test('asks the view to toggle the complex popup on click', () => {
    const onChipToggle = vi.fn();
    const mount = renderHeader(COMPLEX_META, { onChipToggle });

    /** @type {HTMLButtonElement} */ (complexChip(mount)).click();

    expect(onChipToggle).toHaveBeenCalledWith('complex');
  });

  test('opens the 사유 팝업 under the chips line while the chip is open', () => {
    const mount = renderHeader(COMPLEX_META, {
      isChipOpen: (/** @type {string} */ key) => key === 'complex'
    });

    const popover = /** @type {HTMLElement} */ (
      mount.querySelector('.chip-popover')
    );

    expect(popover.textContent).toContain('복잡한 작업으로 판정됨');
    expect(popover.textContent).toContain(
      '원인이 불명확하거나 재현이 불안정해 가설-검증 루프가 필요하다'
    );
    expect(popover.textContent).toContain(
      '칩에 프리셋을 매려면 모니터 탭 ⚙ → 칩'
    );
  });

  test('marks the open chip with aria-expanded', () => {
    const mount = renderHeader(COMPLEX_META, {
      isChipOpen: (/** @type {string} */ key) => key === 'complex'
    });

    expect(complexChip(mount)?.getAttribute('aria-expanded')).toBe('true');
  });

  test('draws no popup while no chip is open', () => {
    const mount = renderHeader(COMPLEX_META);

    expect(mount.querySelector('.chip-popover')).toBe(null);
    expect(complexChip(mount)?.getAttribute('aria-expanded')).toBe('false');
  });

  test('omits the chip for a bead carrying the reason without the label', () => {
    const mount = renderHeader(COMPLEX_META, {}, []);

    expect(complexChip(mount)).toBe(null);
  });

  test('omits the chip for a bead carrying the label without a reason', () => {
    const mount = renderHeader({});

    expect(complexChip(mount)).toBe(null);
  });

  test('omits the chip for an issue record with no labels field', () => {
    const mount = renderHeader(COMPLEX_META, {}, /** @type {any} */ (null));

    expect(complexChip(mount)).toBe(null);
  });
});

/**
 * @param {Partial<Parameters<typeof effectiveSettingsCardTemplate>[0]>} [model_overrides]
 * @param {Partial<Parameters<typeof effectiveSettingsCardTemplate>[1]>} [handler_overrides]
 * @returns {HTMLElement}
 */
function renderCard(model_overrides = {}, handler_overrides = {}) {
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  render(
    effectiveSettingsCardTemplate(
      /** @type {any} */ ({
        metadata: {},
        workspace_values: {},
        catalog: null,
        execution_defaults: null,
        controller_runtime: null,
        expanded: true,
        presets: [{ id: 'p1', name: '메인 구현', compatible: true }],
        presets_loaded: true,
        preset_id: '',
        preset_busy: false,
        ...model_overrides
      }),
      /** @type {any} */ ({
        onToggle: vi.fn(),
        onEdit: vi.fn(),
        onPresetSelect: vi.fn(),
        onPresetApply: vi.fn(),
        ...handler_overrides
      })
    ),
    mount
  );
  return mount;
}

describe('effective-settings card route visibility', () => {
  test.each([
    ['quick_fix', ['impl']],
    ['spec_backed', ['impl']],
    ['full_plan', ['impl']],
    [undefined, ['impl']],
    ['unknown', ['impl']]
  ])('shows only applicable review settings for %s', (route, reviews) => {
    const mount = renderCard({ metadata: { route } });

    const keys = Array.from(
      mount.querySelectorAll('.detail-effective__row[data-key]'),
      (row) => row.getAttribute('data-key')
    );

    expect(keys.filter((key) => key?.includes('_review_'))).toEqual(
      /** @type {string[]} */ (reviews).flatMap((step) =>
        ['model', 'effort', 'speed'].map((axis) => `${step}_review_${axis}`)
      )
    );
    expect(keys).toContain('impl_model');
    expect(keys).toContain('orchestration_model');
  });

  test('excludes hidden pins and global values from collapsed counts', () => {
    const mount = renderCard({
      expanded: false,
      metadata: { route: 'quick_fix', spec_review_model: 'opus' },
      workspace_values: { plan_review_model: 'fable' }
    });

    const counts = mount.querySelector('.detail-effective__counts');

    expect(counts?.textContent).toContain('핀 0');
    expect(counts?.textContent).toContain('전역 0');
    expect(counts?.textContent).toContain('기본 11');
  });

  test('shows only the known runtime repository default after a route change', () => {
    const metadata = { spec_review_model: 'opus', plan_review_model: 'fable' };
    const onEdit = vi.fn();
    renderCard({ metadata, route: 'quick_fix' }, { onEdit });

    const mount = renderCard(
      {
        metadata,
        route: 'full_plan',
        controller_runtime: 'codex',
        workspace_values: { codex_plan_review_model: 'self' }
      },
      { onEdit }
    );

    expect(
      mount.querySelector('[data-edit-key="plan_review_model"]')
    ).toBeNull();
    expect(
      mount.querySelector('[data-edit-key="spec_review_model"]')
    ).toBeNull();
    expect(mount.textContent).toContain(
      '저장소 기본값 (codex) · 계획 리뷰 · self'
    );
    expect(onEdit).not.toHaveBeenCalled();
    expect(metadata).toEqual({
      spec_review_model: 'opus',
      plan_review_model: 'fable'
    });
  });
});

describe('effective-settings card preset head (UI-7yh2 §3.7-3.9)', () => {
  test('places the preset select inside the card head', () => {
    const mount = renderCard();

    const head = mount.querySelector('.detail-effective__head');

    expect(head?.querySelector('[data-impl-preset-select]')).not.toBe(null);
  });

  test('places the preset apply button inside the card head', () => {
    const mount = renderCard();

    const head = mount.querySelector('.detail-effective__head');

    expect(head?.querySelector('[data-apply-impl-preset]')).not.toBe(null);
  });

  test('renders no foot element', () => {
    const mount = renderCard();

    expect(mount.querySelector('.detail-effective__foot')).toBe(null);
  });

  test('describes all 17 pin keys in the select title', () => {
    const mount = renderCard();

    const select = mount.querySelector('[data-impl-preset-select]');

    expect(select?.getAttribute('title')).toBe(
      '오케스트레이션 3키와 세션 14키를 핀으로 기록'
    );
  });

  test('does not toggle the details when the preset select changes', () => {
    const onToggle = vi.fn();
    const mount = renderCard({}, { onToggle });

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-impl-preset-select]')
    );
    select.value = 'p1';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(onToggle).not.toHaveBeenCalled();
  });

  test('does not toggle the details when the apply button is clicked', () => {
    const onToggle = vi.fn();
    const mount = renderCard({ preset_id: 'p1' }, { onToggle });

    const button = /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-apply-impl-preset]')
    );
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onToggle).not.toHaveBeenCalled();
  });
});

describe('effective-settings preset dropdown profile (design §6.3)', () => {
  const PROFILE_PRESETS = [
    { id: 'g1', name: '일반 하나', compatible: true, applies_to: 'general' },
    {
      id: 'q1',
      name: 'quick fix 기본',
      compatible: true,
      applies_to: 'quick_fix'
    },
    { id: 'legacy', name: '계열 없는 옛 항목', compatible: true }
  ];

  /**
   * @param {HTMLElement} mount
   * @returns {string[]}
   */
  function optionValues(mount) {
    return Array.from(
      mount.querySelectorAll('[data-impl-preset-select] option'),
      (option) => /** @type {HTMLOptionElement} */ (option).value
    );
  }

  test('lists only the general presets for an issue outside quick_fix', () => {
    const mount = renderCard({
      metadata: { route: 'spec_backed' },
      presets: PROFILE_PRESETS
    });

    expect(optionValues(mount)).toEqual(['', 'g1', 'legacy']);
  });

  test('lists only the quick fix presets for a quick_fix issue', () => {
    const mount = renderCard({
      metadata: { route: 'quick_fix' },
      presets: PROFILE_PRESETS
    });

    expect(optionValues(mount)).toEqual(['', 'q1']);
  });

  test('lists the general presets for an issue whose route is not pinned yet', () => {
    const mount = renderCard({ metadata: {}, presets: PROFILE_PRESETS });

    expect(optionValues(mount)).toEqual(['', 'g1', 'legacy']);
  });

  test('disables the select when this issue profile has no preset', () => {
    const mount = renderCard({
      metadata: { route: 'quick_fix' },
      presets: [PROFILE_PRESETS[0]]
    });

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-impl-preset-select]')
    );

    expect(select.disabled).toBe(true);
  });

  test('says which issue has no preset to use in the empty profile', () => {
    const mount = renderCard({
      metadata: { route: 'quick_fix' },
      presets: [PROFILE_PRESETS[0]]
    });

    const select = mount.querySelector('[data-impl-preset-select]');

    expect(select?.textContent?.trim()).toBe('이 이슈에 쓸 프리셋이 없습니다');
  });

  test('stays silent about an empty profile while the list has not arrived', () => {
    const mount = renderCard({
      metadata: { route: 'quick_fix' },
      presets: [],
      presets_loaded: false
    });

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-impl-preset-select]')
    );

    expect(select.disabled).toBe(false);
    expect(select.textContent?.trim()).toBe('실행 프리셋…');
  });

  test('names the quick fix key count in the select title', () => {
    const mount = renderCard({
      metadata: { route: 'quick_fix' },
      presets: PROFILE_PRESETS
    });

    const select = mount.querySelector('[data-impl-preset-select]');

    expect(select?.getAttribute('title')).toBe(
      '오케스트레이션 3키와 구현 5키를 핀으로 기록'
    );
  });
});

const CATALOG = {
  runners: {
    claude: {
      command: 'claude',
      models: { opus: { id: 'opus', efforts: ['high'] } }
    },
    codex: {
      command: 'codex',
      models: {
        sol: {
          id: 'gpt-5.6-sol',
          efforts: ['medium'],
          speed_tiers: ['default', 'fast']
        }
      }
    }
  },
  model_index: { opus: 'claude', sol: 'codex' }
};

const EXECUTION_DEFAULTS = {
  supported: true,
  schema_version: 1,
  session: {
    workflow_mode_default: 'standard',
    review: {
      default: 'codex',
      reviewers: {
        codex: { model: 'gpt-5.6-sol', effort: 'xhigh' },
        fable: { model: 'fable', effort: 'high' }
      }
    },
    plan_review: { standard_recommended: 'codex', fast_track_default: 'fable' },
    implementation: {
      default: {
        dispatch: 'delegated',
        runtime: 'codex',
        model: 'sol',
        model_id: 'gpt-5.6-sol',
        effort: 'medium',
        speed: 'default'
      },
      route_defaults: {},
      model_catalog: { codex: { sol: 'gpt-5.6-sol' } },
      effort_by_transport: {}
    }
  },
  orchestration: {
    runtime: 'claude',
    model: 'opus',
    model_id: 'opus',
    effort: 'high',
    speed: 'default'
  }
};

/**
 * @param {Partial<Parameters<typeof effectiveSettingsCardTemplate>[0]>} [model_overrides]
 * @returns {HTMLElement}
 */
function renderResolvedCard(model_overrides = {}) {
  return renderCard({
    catalog: CATALOG,
    execution_defaults: EXECUTION_DEFAULTS,
    expanded: false,
    ...model_overrides
  });
}

/**
 * @param {HTMLElement} mount
 * @returns {string[]}
 */
function groupTexts(mount) {
  return Array.from(mount.querySelectorAll('.detail-effective__grp'), (group) =>
    (group.textContent || '').replace(/\s+/g, ' ').trim()
  );
}

describe('effective-settings collapsed value line (UI-xq3h §3.2-3.3)', () => {
  test('renames the card title to 이 이슈 실행 설정', () => {
    const mount = renderResolvedCard();

    expect(mount.querySelector('.detail-effective__t')?.textContent).toBe(
      '이 이슈 실행 설정'
    );
  });

  test('splits the value line into an 오케 group and a 워커 group', () => {
    const mount = renderResolvedCard();

    expect(
      Array.from(
        mount.querySelectorAll('.detail-effective__role'),
        (role) => role.textContent
      )
    ).toEqual(['오케', '워커']);
  });

  test('puts the orchestration model and effort in the 오케 group', () => {
    const mount = renderResolvedCard({
      metadata: { orchestration_effort: 'high' }
    });

    expect(groupTexts(mount)[0]).toBe('오케 opus · high');
  });

  test('puts the delegation target, model and effort in the 워커 group', () => {
    const mount = renderResolvedCard();

    expect(groupTexts(mount)[1]).toBe('워커 위임 codex · 5.6-sol · medium');
  });

  test('gives the value line its own row of the card head', () => {
    const mount = renderResolvedCard();

    const line = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-effective__summary')
    );

    expect(line.previousElementSibling?.className).toBe(
      'detail-effective__chev'
    );
    expect(line.nextElementSibling?.className).toBe('detail-effective__preset');
  });

  test('keeps the full model ids reachable in the value line title', () => {
    const mount = renderResolvedCard();

    expect(
      mount.querySelector('.detail-effective__summary')?.getAttribute('title')
    ).toContain('gpt-5.6-sol');
  });

  test('omits a speed token that resolved to default', () => {
    const mount = renderResolvedCard();

    expect(groupTexts(mount).join(' ')).not.toContain('default');
  });

  test('keeps a speed token the issue pinned to fast', () => {
    const mount = renderResolvedCard({
      metadata: { orchestration_effort: 'high', orchestration_speed: 'fast' }
    });

    expect(groupTexts(mount)[0]).toBe('오케 opus · high · fast');
  });

  test('collapses the 워커 group to 메인 when the issue runs on the controller', () => {
    const mount = renderResolvedCard({ metadata: { impl_dispatch: 'main' } });

    expect(groupTexts(mount)[1]).toBe('워커 메인');
  });

  test('draws only the 워커 group when no orchestration key resolves', () => {
    const mount = renderResolvedCard({
      execution_defaults: { ...EXECUTION_DEFAULTS, orchestration: null }
    });

    expect(
      Array.from(
        mount.querySelectorAll('.detail-effective__role'),
        (role) => role.textContent
      )
    ).toEqual(['워커']);
  });

  test('draws no value line at all when neither role resolves', () => {
    const mount = renderCard({ expanded: false });

    expect(mount.querySelector('.detail-effective__summary')).toBe(null);
  });
});

describe('effective-settings mode token (UI-xq3h §3.3)', () => {
  test('omits the mode token when the issue pins fast_track itself', () => {
    const mount = renderResolvedCard({
      metadata: { workflow_mode: 'fast_track' }
    });

    expect(mount.querySelector('.detail-effective__mode')).toBe(null);
  });

  test('ends the value line with the mode inherited from the workspace', () => {
    const mount = renderResolvedCard({
      workspace_values: { workflow_mode: 'fast_track' }
    });

    expect(mount.querySelector('.detail-effective__mode')?.textContent).toBe(
      'fast_track'
    );
  });

  test('never puts standard on the value line, pinned or inherited', () => {
    const pinned = renderResolvedCard({
      metadata: { workflow_mode: 'standard' }
    });
    const inherited = renderResolvedCard({
      workspace_values: { workflow_mode: 'standard' }
    });

    expect(pinned.querySelector('.detail-effective__mode')).toBe(null);
    expect(inherited.querySelector('.detail-effective__mode')).toBe(null);
  });
});

describe('effective-settings applied preset token (UI-xq3h §3.4)', () => {
  const PRESET = {
    id: 'p1',
    name: '페이블 기본',
    compatible: true,
    applies_to: 'general',
    settings: {
      orchestration_model: 'opus',
      impl_runtime: 'codex',
      impl_model: 'sol'
    }
  };

  test('draws no token for an issue that records no preset', () => {
    const mount = renderResolvedCard({ presets: [PRESET] });

    expect(mount.querySelector('.detail-effective__applied')).toBe(null);
  });

  test('draws no token while the preset list has not arrived', () => {
    const mount = renderResolvedCard({
      metadata: { applied_exec_preset: 'p1' },
      presets: [],
      presets_loaded: false
    });

    expect(mount.querySelector('.detail-effective__applied')).toBe(null);
  });

  const QUICK_FIX_PRESET = {
    id: 'p1',
    name: '페이블 기본',
    compatible: true,
    applies_to: 'quick_fix',
    settings: { impl_model: 'sol' }
  };

  const QUICK_FIX_METADATA = {
    route: 'quick_fix',
    applied_exec_preset: 'p1',
    impl_runtime: 'codex',
    impl_model: 'sol'
  };

  test('draws no token while the runner catalog has not arrived', () => {
    const mount = renderResolvedCard({
      catalog: null,
      metadata: QUICK_FIX_METADATA,
      presets: [QUICK_FIX_PRESET]
    });

    expect(mount.querySelector('.detail-effective__applied')).toBe(null);
  });

  test('reports no drift once the catalog can derive the runtime', () => {
    const mount = renderResolvedCard({
      metadata: QUICK_FIX_METADATA,
      presets: [QUICK_FIX_PRESET]
    });

    expect(mount.querySelector('.detail-effective__applied')?.textContent).toBe(
      '프리셋 페이블 기본'
    );
  });

  test('counts implementation review pins absent from the applied quick fix preset', () => {
    const mount = renderResolvedCard({
      metadata: {
        ...QUICK_FIX_METADATA,
        impl_review_model: 'fable',
        impl_review_effort: 'high'
      },
      presets: [QUICK_FIX_PRESET]
    });

    expect(mount.querySelector('.detail-effective__applied')?.textContent).toBe(
      '프리셋 페이블 기본 · 2개 변경'
    );
  });

  test('names the preset when the issue still matches it', () => {
    const mount = renderResolvedCard({
      metadata: {
        applied_exec_preset: 'p1',
        orchestration_model: 'opus',
        impl_runtime: 'codex',
        impl_model: 'sol'
      },
      presets: [PRESET]
    });

    expect(mount.querySelector('.detail-effective__applied')?.textContent).toBe(
      '프리셋 페이블 기본'
    );
  });

  test('counts the keys that drifted away from the preset', () => {
    const mount = renderResolvedCard({
      metadata: {
        applied_exec_preset: 'p1',
        orchestration_model: 'fable',
        impl_runtime: 'codex',
        impl_model: 'sol'
      },
      presets: [PRESET]
    });

    expect(
      mount
        .querySelector('.detail-effective__applied')
        ?.textContent?.replace(/\s+/g, ' ')
    ).toBe('프리셋 페이블 기본 · 1개 변경');
  });

  test('lists each drifted key with both values in the token title', () => {
    const mount = renderResolvedCard({
      metadata: {
        applied_exec_preset: 'p1',
        impl_runtime: 'codex',
        impl_model: 'sol'
      },
      presets: [PRESET]
    });

    expect(
      mount.querySelector('.detail-effective__applied')?.getAttribute('title')
    ).toBe('오케스트레이션 모델: 없음 (프리셋 opus)');
  });

  test('names the preset side as 비움 when only the issue carries the key', () => {
    const mount = renderResolvedCard({
      metadata: { applied_exec_preset: 'p1', impl_effort: 'high' },
      presets: [{ ...PRESET, settings: {} }]
    });

    expect(
      mount.querySelector('.detail-effective__applied')?.getAttribute('title')
    ).toBe('effort: high (프리셋 비움)');
  });

  test('reports a preset that is gone from the arrived list as deleted', () => {
    const mount = renderResolvedCard({
      metadata: { applied_exec_preset: 'gone' },
      presets: [PRESET]
    });

    const token = mount.querySelector('.detail-effective__applied');

    expect(token?.textContent).toBe('프리셋 삭제됨');
    expect(token?.getAttribute('title')).toBe(null);
  });

  test('places the token between the title and the layer counts', () => {
    const mount = renderResolvedCard({
      metadata: { applied_exec_preset: 'p1' },
      presets: [PRESET]
    });

    const token = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-effective__applied')
    );

    expect(token.previousElementSibling?.className).toBe('detail-effective__t');
    expect(token.nextElementSibling?.className).toBe(
      'detail-effective__counts'
    );
  });
});

describe('effective-settings expanded group headings (UI-xq3h §4)', () => {
  test('titles the groups in role order', () => {
    const mount = renderCard({
      metadata: { route: 'full_plan' },
      catalog: CATALOG,
      execution_defaults: EXECUTION_DEFAULTS
    });

    expect(
      Array.from(
        mount.querySelectorAll('.detail-effective__subhead'),
        (head) => head.textContent
      )
    ).toEqual(['워크플로우', '오케스트레이션', '워커 구현', '리뷰']);
  });
});

describe('detail header 바인딩 칩 (UI-wg68 §5)', () => {
  const PRESET = {
    id: 'p1',
    name: '오퍼스 → 클로드',
    applies_to: 'general',
    settings: { impl_runtime: 'claude' }
  };
  const CHIP_PRESETS = {
    bindings: { complex: 'p1', frontend: null, backend: null },
    presets: [PRESET],
    revision: 3
  };

  /**
   * @param {Record<string, unknown>} metadata
   * @param {any} [handlers]
   * @param {string[]} [labels]
   * @returns {HTMLElement}
   */
  function renderBound(metadata, handlers = {}, labels = ['complex']) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    render(
      summaryHeaderTemplate(
        { id: 'UI-1', status: 'open', metadata, labels },
        /** @type {any} */ ({ chipPresets: CHIP_PRESETS, ...handlers })
      ),
      mount
    );
    return mount;
  }

  test('marks the bound chip applied when its preset stands', () => {
    const mount = renderBound({
      ...COMPLEX_META,
      chip_preset_source: 'complex',
      applied_exec_preset: 'p1',
      impl_runtime: 'claude'
    });

    const chip = /** @type {HTMLElement} */ (
      mount.querySelector('.judgement-chip--bound')
    );

    expect(chip.dataset.state).toBe('applied');
  });

  test('calls the preset toggle instead of the popup on click', () => {
    const onChipPresetToggle = vi.fn();
    const onChipToggle = vi.fn();
    const mount = renderBound(COMPLEX_META, {
      onChipPresetToggle,
      onChipToggle
    });

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.judgement-chip--bound')
    ).click();

    expect(onChipPresetToggle).toHaveBeenCalledWith('complex');
    expect(onChipToggle).not.toHaveBeenCalled();
  });

  test('keeps a quick fix issue on the popup chip', () => {
    const onChipToggle = vi.fn();
    const mount = renderBound(
      { ...COMPLEX_META, route: 'quick_fix' },
      { onChipToggle }
    );

    expect(mount.querySelector('.judgement-chip--bound')).toBeNull();
  });

  test('opens the area chip popup from the detail header', () => {
    const mount = renderBound(
      { route: 'spec_backed' },
      { isChipOpen: (/** @type {string} */ key) => key === 'frontend' },
      ['frontend']
    );

    const popover = /** @type {HTMLElement} */ (
      mount.querySelector('.chip-popover')
    );

    expect(popover.textContent).toContain(
      'frontend: 렌더된 화면으로 acceptance를 판정하는 작업'
    );
  });

  test('asks the view to toggle an unbound area chip popup on click', () => {
    const onChipToggle = vi.fn();
    const mount = renderBound({ route: 'quick_fix' }, { onChipToggle }, [
      'frontend'
    ]);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-chip-key="frontend"]')
    ).click();

    expect(onChipToggle).toHaveBeenCalledWith('frontend');
  });

  test('marks the open area chip with aria-expanded', () => {
    const mount = renderBound(
      { route: 'spec_backed' },
      { isChipOpen: (/** @type {string} */ key) => key === 'frontend' },
      ['frontend']
    );

    expect(
      mount
        .querySelector('[data-chip-key="frontend"]')
        ?.getAttribute('aria-expanded')
    ).toBe('true');
  });

  test('draws the area chips beside 복잡', () => {
    const mount = renderBound(COMPLEX_META, {}, ['complex', 'frontend']);

    const keys = Array.from(mount.querySelectorAll('.judgement-chip')).map(
      (chip) => chip.getAttribute('data-chip-key')
    );

    expect(keys).toEqual(['complex', 'frontend']);
  });
});

describe('effective-settings preset preview (UI-1lee)', () => {
  const PREVIEW_PRESET = {
    id: 'p1',
    name: '클로드 구현',
    compatible: true,
    applies_to: 'general',
    settings: {
      impl_dispatch: 'delegated',
      impl_runtime: 'claude',
      impl_model: 'opus',
      impl_effort: 'high'
    }
  };

  test('draws no preview while no preset is selected', () => {
    const mount = renderResolvedCard({ presets: [PREVIEW_PRESET] });

    expect(mount.querySelector('[data-preset-preview]')).toBe(null);
  });

  test('draws the model and effort change of the selected preset on the collapsed card', () => {
    const mount = renderResolvedCard({
      presets: [PREVIEW_PRESET],
      preset_id: 'p1'
    });

    const keys = Array.from(
      mount.querySelectorAll('[data-preview-key]'),
      (row) => row.getAttribute('data-preview-key')
    );

    expect(
      mount.querySelector('.detail-effective__head [data-preset-preview]')
    ).not.toBe(null);
    expect(keys.slice(0, 2)).toEqual(['impl_model', 'impl_effort']);
  });

  test('says 변경 없음 when the selected preset changes nothing', () => {
    const mount = renderResolvedCard({
      metadata: {
        impl_dispatch: 'delegated',
        impl_runtime: 'claude',
        impl_model: 'opus',
        impl_effort: 'high'
      },
      presets: [PREVIEW_PRESET],
      preset_id: 'p1'
    });

    expect(
      mount.querySelector('[data-preset-preview]')?.textContent?.trim()
    ).toBe('변경 없음');
  });

  test('selecting a preset reports the choice without applying it', () => {
    const onPresetSelect = vi.fn();
    const onPresetApply = vi.fn();
    const mount = renderCard(
      {
        catalog: CATALOG,
        execution_defaults: EXECUTION_DEFAULTS,
        presets: [PREVIEW_PRESET]
      },
      { onPresetSelect, onPresetApply }
    );
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-impl-preset-select]')
    );

    select.value = 'p1';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(onPresetSelect).toHaveBeenCalledWith('p1');
    expect(onPresetApply).not.toHaveBeenCalled();
  });

  test('keeps a click inside the preview from toggling the card', () => {
    const onToggle = vi.fn();
    const mount = renderCard(
      {
        catalog: CATALOG,
        execution_defaults: EXECUTION_DEFAULTS,
        expanded: false,
        presets: [PREVIEW_PRESET],
        preset_id: 'p1'
      },
      { onToggle }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('[data-preset-preview]')
    ).click();

    expect(onToggle).not.toHaveBeenCalled();
    expect(
      /** @type {HTMLDetailsElement} */ (
        mount.querySelector('details.detail-effective')
      ).open
    ).toBe(false);
  });

  test('lists a review model change ahead of a speed change', () => {
    const mount = renderResolvedCard({
      metadata: { orchestration_speed: 'fast', impl_review_model: 'fable' },
      presets: [{ ...PREVIEW_PRESET, settings: {} }],
      preset_id: 'p1'
    });

    const keys = Array.from(
      mount.querySelectorAll('[data-preview-key]'),
      (row) => row.getAttribute('data-preview-key')
    );

    expect(keys.indexOf('impl_review_model')).toBeLessThan(
      keys.indexOf('orchestration_speed')
    );
  });
});

describe('effective-settings card agy workflow model (UI-ufgo)', () => {
  test('selects a pinned agy family and effort as its agy id', () => {
    const catalog = {
      runners: {
        claude: {
          command: 'claude',
          models: { opus: { id: 'opus' } },
          efforts: ['low', 'medium', 'high', 'xhigh']
        },
        agy: {
          command: 'agy',
          efforts: [],
          models: {
            'gemini-4-neon-high': { id: 'gemini-4-neon-high' },
            'gemini-4-neon-xhigh': { id: 'gemini-4-neon-xhigh' }
          }
        }
      }
    };

    const mount = renderCard({
      catalog,
      metadata: { impl_runtime: 'agy', impl_model: 'neon', impl_effort: 'high' }
    });

    expect(mount.querySelector('[data-edit-key="impl_model"]')).toHaveProperty(
      'value',
      'gemini-4-neon-high'
    );
    expect(mount.querySelector('[data-edit-key="impl_effort"]')).toHaveProperty(
      'value',
      'high'
    );
  });
});
