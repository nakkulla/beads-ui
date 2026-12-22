import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  CONFLICT_TEXT,
  DUPLICATE_NAME_TEXT,
  INVALID_TEXT,
  copyName,
  createPresetManageSection
} from './preset-manage-section.js';

/**
 * @param {string} action
 * @param {string} [profile]
 */
function button(action, profile = 'general') {
  return /** @type {HTMLButtonElement} */ (
    host.querySelector(`[data-profile="${profile}"] [data-action="${action}"]`)
  );
}

/** @param {string} name */
function enterName(name) {
  const input = /** @type {HTMLInputElement} */ (
    host.querySelector('.preset-manage__editor input')
  );
  input.value = name;
  input.dispatchEvent(new Event('input'));
  return input;
}

describe('프리셋 추가', () => {
  test('keeps one draft through a conflict until cancellation', async () => {
    const { transport } = mount(SNAPSHOT, {
      ...SNAPSHOT,
      revision: 6,
      applied: false,
      conflict: true
    });
    button('preset-create').click();
    enterName('보존');
    button('preset-create', 'quick_fix').click();

    button('preset-values-save').click();
    await settle();

    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      CONFLICT_TEXT
    );
    expect(host.querySelector('input')?.value).toBe('보존');
    button('preset-values-cancel').click();
    expect(host.querySelector('input')).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  test.each(['   ', ' 가벼운 수정 ', ' test '])(
    'rejects the name "%s" locally',
    async (name) => {
      const { transport } = mount({
        ...SNAPSHOT,
        presets: [...SNAPSHOT.presets, { id: 'x', name: 'Test' }]
      });
      button('preset-create').click();
      enterName(name);

      button('preset-values-save').click();
      await settle();

      expect(transport).not.toHaveBeenCalled();
      expect(host.querySelector('[role="alert"]')).toBeTruthy();
    }
  );

  test('waits for a delegation runtime before offering models', () => {
    mount(SNAPSHOT);

    button('preset-create').click();

    expect(select('impl_model').disabled).toBe(true);
  });
  test.each(['general', 'quick_fix'])(
    'creates one %s preset from an empty list',
    async (profile) => {
      const preset = {
        id: 'new',
        name: '새 설정',
        applies_to: profile,
        settings: { impl_dispatch: 'main' }
      };
      const { transport } = mount(
        { ...SNAPSHOT, presets: [] },
        { ...SNAPSHOT, revision: 6, applied: true, presets: [preset] }
      );

      button('preset-create', profile).click();
      expect(
        Array.from(
          host.querySelectorAll('select,input'),
          (field) => /** @type {HTMLInputElement} */ (field).value
        ).every((value) => !value)
      ).toBe(true);
      enterName(' 새 설정 ');
      choose('impl_dispatch', 'main');
      const save = button('preset-values-save', profile);
      save.click();
      save.click();
      await settle();

      expect(transport.mock.calls).toEqual([
        [
          'impl-preset-create',
          {
            expected_revision: 5,
            name: preset.name,
            applies_to: profile,
            settings: preset.settings
          }
        ]
      ]);
      expect(
        host.querySelector(`[data-profile="${profile}"] [data-preset-id="new"]`)
      ).toBeTruthy();
      expect(host.querySelector('.preset-manage__editor')).toBeNull();
    }
  );
});
/** @type {HTMLElement} */
let host;

const SNAPSHOT = {
  revision: 5,
  presets: [
    {
      id: 'g1',
      name: '위임',
      applies_to: 'general',
      settings: { impl_model: 'opus' }
    },
    {
      id: 'q1',
      name: '가벼운 수정',
      applies_to: 'quick_fix',
      settings: { quick_fix_impl_model: 'sonnet' }
    }
  ],
  chip_bindings: { complex: 'g1', frontend: 'g1', backend: null },
  quick_fix_chip_bindings: { complex: null, frontend: null, backend: null }
};

const CATALOG = {
  runners: {
    claude: {
      models: {
        opus: { efforts: ['high', 'xhigh'] },
        sonnet: { efforts: ['medium', 'high'] }
      }
    },
    codex: {
      models: {
        sol: { efforts: ['medium', 'high'], speed_tiers: ['default', 'fast'] },
        astra: { efforts: ['high'], speed_tiers: ['default'] }
      }
    },
    agy: {
      models: {
        'gemini-4-neon-low': {},
        'gemini-4-neon-medium': {},
        'gemini-4-neon-high': {}
      }
    }
  }
};

/**
 * @param {any} state
 * @param {any} [response]
 * @returns {{ transport: any, store: any, section: any }}
 */
function mount(state, response = { ...SNAPSHOT, applied: true, revision: 6 }) {
  let current = state;
  const store = {
    get: () => current,
    set: (/** @type {any} */ next) => {
      current = next;
    }
  };
  const transport = vi.fn().mockResolvedValue(response);
  const section = createPresetManageSection(host, {
    transport,
    implPresetStore: store,
    runnerCatalog: () => CATALOG,
    modelVisibilityStore: {
      get: () => ({ disabled_models: ['astra', 'gemini-4-neon-low'] })
    },
    executionDefaults: () => ({
      review_auto: { model: true, effort: true },
      supported: true,
      session: {
        implementation: { route_defaults: { quick_fix: { dispatch: 'main' } } },
        review: { reviewers: { astra: { model: 'astra' } } }
      }
    })
  });
  section.render();
  return { transport, store, section };
}

/**
 * @param {string} id
 * @param {string} action
 * @returns {HTMLElement}
 */
function control(id, action) {
  return /** @type {HTMLElement} */ (
    host.querySelector(`[data-preset-id="${id}"] [data-action="${action}"]`)
  );
}

/**
 * @param {string} id
 * @param {string} value
 */
function typeName(id, value) {
  const input = /** @type {HTMLInputElement} */ (
    control(id, 'preset-rename-input')
  );
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

/** @param {string} key */
function select(key) {
  return /** @type {HTMLSelectElement} */ (
    host.querySelector(`[data-preset-key="${key}"]`)
  );
}

/**
 * @param {string} key
 * @param {string} value
 */
function choose(key, value) {
  const field = select(key);
  field.value = value;
  field.dispatchEvent(new Event('change'));
}

/** Let the click's transport promise settle. */
async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.replaceChildren(host);
});

describe('프리셋 관리 묶음 (UI-u3po)', () => {
  test('draws one row per preset under its profile block', () => {
    mount(SNAPSHOT);

    const blocks = Array.from(host.querySelectorAll('[data-profile]')).map(
      (block) => [
        block.getAttribute('data-profile'),
        Array.from(block.querySelectorAll('[data-preset-id]')).map((row) =>
          row.getAttribute('data-preset-id')
        )
      ]
    );

    expect(blocks).toEqual([
      ['general', ['g1']],
      ['quick_fix', ['q1']]
    ]);
  });

  test('names the chips bound to a preset on its row', () => {
    mount(SNAPSHOT);

    const chips = host
      .querySelector('[data-preset-id="g1"] [data-role="preset-chips"]')
      ?.textContent?.trim();

    expect(chips).toBe('칩 복잡·frontend');
  });

  test('sends the stored settings with the new name on rename', async () => {
    const { transport } = mount(SNAPSHOT);
    control('g1', 'preset-rename').click();
    typeName('g1', '위임 고정');

    control('g1', 'preset-rename-save').click();
    await settle();

    expect(transport).toHaveBeenCalledWith('impl-preset-update', {
      expected_revision: 5,
      id: 'g1',
      name: '위임 고정',
      settings: { impl_model: 'opus' }
    });
  });

  test('cancels the rename on Escape without sending', async () => {
    const { transport } = mount(SNAPSHOT);
    control('g1', 'preset-rename').click();
    typeName('g1', '다른 이름');

    control('g1', 'preset-rename-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );
    await settle();

    expect([
      transport.mock.calls.length,
      control('g1', 'preset-rename-input'),
      control('g1', 'preset-rename') !== null
    ]).toEqual([0, null, true]);
  });

  test('keeps the IME composition Enter from saving the rename', async () => {
    const { transport } = mount(SNAPSHOT);
    control('g1', 'preset-rename').click();
    typeName('g1', '위임 고정');

    control('g1', 'preset-rename-input').dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true
      })
    );
    await settle();

    expect([
      transport.mock.calls.length,
      control('g1', 'preset-rename-input') !== null
    ]).toEqual([0, true]);
  });

  test('blocks a rename onto another preset name ignoring case', async () => {
    const snapshot = {
      ...SNAPSHOT,
      presets: [
        ...SNAPSHOT.presets,
        { id: 'g2', name: 'Sonnet', applies_to: 'general', settings: {} }
      ]
    };
    const { transport } = mount(snapshot);
    control('g1', 'preset-rename').click();
    typeName('g1', 'sonnet');

    control('g1', 'preset-rename-save').click();
    await settle();

    expect([
      transport.mock.calls.length,
      host.querySelector('[data-role="preset-error"]')?.textContent?.trim()
    ]).toEqual([0, DUPLICATE_NAME_TEXT]);
  });

  test('numbers the duplicate name past every taken copy', () => {
    const presets = [
      { id: 'a', name: '위임' },
      { id: 'b', name: '위임 복사본' },
      { id: 'c', name: '위임 복사본 2' }
    ];

    const name = copyName(presets, '위임');

    expect(name).toBe('위임 복사본 3');
  });

  test('creates the duplicate in the original profile with its settings', async () => {
    const { transport } = mount(SNAPSHOT);

    control('q1', 'preset-duplicate').click();
    await settle();

    expect(transport).toHaveBeenCalledWith('impl-preset-create', {
      expected_revision: 5,
      name: '가벼운 수정 복사본',
      applies_to: 'quick_fix',
      settings: { quick_fix_impl_model: 'sonnet' }
    });
  });

  test('shows the chip release warning on the first delete click without sending', async () => {
    const { transport } = mount(SNAPSHOT);

    control('g1', 'preset-delete').click();
    await settle();

    expect([
      transport.mock.calls.length,
      host
        .querySelector('[data-role="preset-delete-warning"]')
        ?.textContent?.trim()
    ]).toEqual([0, '삭제하면 판정 칩 복잡·frontend의 바인딩이 풀립니다.']);
  });

  test('sends the delete on the confirm click', async () => {
    const { transport } = mount(SNAPSHOT);
    control('g1', 'preset-delete').click();

    control('g1', 'preset-delete-confirm').click();
    await settle();

    expect(transport).toHaveBeenCalledWith('impl-preset-delete', {
      expected_revision: 5,
      id: 'g1'
    });
  });

  test('reports a revision race with the conflict text', async () => {
    mount(SNAPSHOT, { ...SNAPSHOT, applied: false, conflict: true });

    control('q1', 'preset-duplicate').click();
    await settle();

    expect(
      host.querySelector('[data-role="preset-error"]')?.textContent?.trim()
    ).toBe(CONFLICT_TEXT);
  });

  test('reports a refused write with the invalid text', async () => {
    mount(SNAPSHOT, {
      ...SNAPSHOT,
      applied: false,
      conflict: false,
      reason: 'invalid'
    });

    control('q1', 'preset-duplicate').click();
    await settle();

    expect(
      host.querySelector('[data-role="preset-error"]')?.textContent?.trim()
    ).toBe(INVALID_TEXT);
  });

  test('adopts the answered preset list into the store', async () => {
    const answered = {
      applied: true,
      conflict: false,
      revision: 6,
      presets: [SNAPSHOT.presets[1]],
      chip_bindings: { complex: null, frontend: null, backend: null },
      quick_fix_chip_bindings: SNAPSHOT.quick_fix_chip_bindings
    };
    const { store } = mount(SNAPSHOT, answered);
    control('g1', 'preset-delete').click();

    control('g1', 'preset-delete-confirm').click();
    await settle();

    expect([
      store.get().revision,
      host.querySelector('[data-preset-id="g1"]')
    ]).toEqual([6, null]);
  });

  test('leaves the host alone when a reply lands after destroy', async () => {
    /** @type {(value: any) => void} */
    let answer = () => {};
    const { transport, section } = mount(SNAPSHOT);
    transport.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    control('q1', 'preset-duplicate').click();
    section.destroy();
    host.replaceChildren(document.createElement('p'));

    answer({ ...SNAPSHOT, applied: false, conflict: true });
    await settle();

    expect(host.innerHTML).toBe('<p></p>');
  });

  test('draws nothing before the preset snapshot arrives', () => {
    mount(null);

    expect(host.querySelector('[data-group="preset-manage"]')).toBeNull();
  });
});

describe('프리셋 값 편집 (UI-c6hsz)', () => {
  test.each([
    [
      'general',
      { impl_dispatch: 'main', impl_runtime: 'codex', impl_model: 'sol' }
    ],
    ['quick_fix', {}]
  ])('hides delegation fields for a %s main preset', (applies_to, settings) => {
    mount({
      ...SNAPSHOT,
      presets: [
        {
          ...SNAPSHOT.presets[0],
          applies_to,
          settings
        }
      ]
    });

    control('g1', 'preset-edit-values').click();

    expect(
      host.querySelectorAll(
        '[data-preset-key="impl_runtime"], [data-preset-key="impl_model"], [data-preset-key="impl_effort"], [data-preset-key="impl_speed"]'
      )
    ).toHaveLength(0);
  });

  test.each([
    ['opus', 'opus', 0],
    ['sol', 'astra', 2],
    ['sol', 'codex', 3]
  ])(
    'shows speed fields according to the %s runner',
    (model, reviewer, visible) => {
      mount({
        ...SNAPSHOT,
        presets: [
          {
            ...SNAPSHOT.presets[0],
            settings: {
              orchestration_model: model,
              impl_model: model,
              impl_review_model: reviewer
            }
          }
        ]
      });

      control('g1', 'preset-edit-values').click();

      expect(host.querySelectorAll('[data-preset-key$="_speed"]')).toHaveLength(
        visible
      );
    }
  );

  test('names the reviewer runtime without a model', () => {
    mount(SNAPSHOT);

    button('preset-create').click();

    const labels = Array.from(
      select('impl_review_runtime').options,
      (option) => [option.value, option.textContent?.trim()]
    );
    expect(labels).toContainEqual(['codex', 'codex']);
    expect(labels).toContainEqual(['auto', '자동(auto) · 실행 도구와 모델']);
  });

  test('links automatic reviewer to its filter without persisting a runtime', async () => {
    const { transport } = mount(SNAPSHOT);
    button('preset-create').click();
    enterName('모두 자동');

    choose('impl_review_runtime', 'auto');
    expect(select('impl_review_model').value).toBe('auto');
    choose('impl_review_runtime', 'agy');
    expect(select('impl_review_model').value).toBe('');
    choose('impl_review_runtime', 'auto');
    choose('impl_review_effort', 'auto');
    button('preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].settings).toEqual({
      impl_review_model: 'auto',
      impl_review_effort: 'auto'
    });
  });

  test('saves an explicit controller runtime with both open axes', async () => {
    const { transport } = mount({ ...SNAPSHOT, assignment_version: 1 });
    button('preset-create').click();
    enterName('자동');
    choose('orchestration_runtime', 'claude');
    choose('orchestration_model', 'auto');
    choose('orchestration_effort', 'auto');

    button('preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].settings).toMatchObject({
      orchestration_runtime: 'claude',
      orchestration_model: 'auto',
      orchestration_effort: 'auto'
    });
  });

  test('saves a Gemini orchestration id and reviewer token without UI filters', async () => {
    const { transport } = mount(SNAPSHOT);
    button('preset-create').click();
    enterName('Gemini');

    for (const prefix of ['orchestration', 'impl_review']) {
      choose(prefix + '_runtime', 'agy');
      expect(
        Array.from(select(prefix + '_model').options, (option) => option.value)
      ).toEqual(['', 'neon']);
      choose(prefix + '_model', 'neon');
      choose(prefix + '_effort', 'medium');
    }
    button('preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].settings).toEqual({
      orchestration_model: 'gemini-4-neon-medium',
      impl_review_model: 'neon',
      impl_review_effort: 'medium'
    });
  });

  test('omits delegation values when saving a switch to main', async () => {
    const { transport } = mount({
      ...SNAPSHOT,
      presets: [
        {
          ...SNAPSHOT.presets[0],
          settings: {
            impl_runtime: 'codex',
            impl_model: 'sol',
            impl_effort: 'high',
            impl_speed: 'fast',
            orchestration_model: 'sol',
            orchestration_speed: 'fast'
          }
        }
      ]
    });
    control('g1', 'preset-edit-values').click();
    choose('impl_dispatch', 'main');

    control('g1', 'preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].settings).toEqual({
      impl_dispatch: 'main',
      orchestration_model: 'sol',
      orchestration_speed: 'fast'
    });
  });

  test('omits stored speeds for hidden rows on save', async () => {
    const { transport } = mount({
      ...SNAPSHOT,
      presets: [
        {
          ...SNAPSHOT.presets[0],
          settings: {
            orchestration_model: 'opus',
            orchestration_speed: 'default',
            impl_model: 'opus',
            impl_speed: 'default',
            impl_review_model: 'opus',
            impl_review_speed: 'default'
          }
        }
      ]
    });
    control('g1', 'preset-edit-values').click();

    control('g1', 'preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].settings).toEqual({
      orchestration_model: 'opus',
      impl_model: 'opus',
      impl_review_model: 'opus'
    });
  });

  test.each(['general', 'quick_fix'])(
    'opens the %s editor with its stored values',
    (applies_to) => {
      mount({
        ...SNAPSHOT,
        presets: [
          {
            ...SNAPSHOT.presets[0],
            applies_to,
            settings: { impl_model: 'opus', impl_effort: 'high' }
          }
        ]
      });

      control('g1', 'preset-edit-values').click();

      expect([select('impl_model').value, select('impl_effort').value]).toEqual(
        ['opus', 'high']
      );
    }
  );

  test('keeps the quick fix model and speed when the model implies delegation', async () => {
    const settings = { impl_model: 'sol', impl_speed: 'fast' };
    const { transport } = mount({
      ...SNAPSHOT,
      presets: [{ ...SNAPSHOT.presets[0], applies_to: 'quick_fix', settings }]
    });
    control('g1', 'preset-edit-values').click();

    control('g1', 'preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].settings).toEqual(settings);
  });

  test('saves the edited values through only the preset update', async () => {
    const { transport } = mount(SNAPSHOT);
    control('g1', 'preset-edit-values').click();
    choose('impl_model', 'sonnet');

    control('g1', 'preset-values-save').click();
    await settle();

    expect(transport.mock.calls).toEqual([
      [
        'impl-preset-update',
        {
          expected_revision: 5,
          id: 'g1',
          name: '위임',
          settings: { impl_model: 'sonnet' },
          keep_applied_records: true
        }
      ]
    ]);
  });

  test('keeps the edit-start revision when a newer snapshot arrives', async () => {
    const { transport, store, section } = mount(SNAPSHOT, {
      ...SNAPSHOT,
      revision: 6,
      applied: false,
      conflict: true
    });
    control('g1', 'preset-edit-values').click();
    choose('impl_model', 'sonnet');
    store.set({ ...SNAPSHOT, revision: 6 });
    section.render();

    control('g1', 'preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].expected_revision).toBe(5);
  });

  test('shows the conflict in the editor when a save races', async () => {
    mount(SNAPSHOT, { ...SNAPSHOT, applied: false, conflict: true });
    control('g1', 'preset-edit-values').click();

    control('g1', 'preset-values-save').click();
    await settle();

    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      CONFLICT_TEXT
    );
  });

  test('shows the invalid response in the editor', async () => {
    mount(SNAPSHOT, { ...SNAPSHOT, applied: false, reason: 'invalid' });
    control('g1', 'preset-edit-values').click();

    control('g1', 'preset-values-save').click();
    await settle();

    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      INVALID_TEXT
    );
  });

  test('drops a model effort the replacement model cannot run', () => {
    mount({
      ...SNAPSHOT,
      presets: [
        {
          ...SNAPSHOT.presets[0],
          settings: { impl_model: 'opus', impl_effort: 'xhigh' }
        }
      ]
    });
    control('g1', 'preset-edit-values').click();

    choose('impl_model', 'sonnet');

    expect(select('impl_effort').value).toBe('');
  });

  test.each(['impl_model', 'orchestration_model', 'impl_review_model'])(
    'filters disabled options out of %s',
    (key) => {
      mount(SNAPSHOT);

      control('g1', 'preset-edit-values').click();

      expect(select(key).querySelector('option[value="astra"]')).toBeNull();
    }
  );

  test('stores a chosen agy model and its effort in the canonical keys', async () => {
    const { transport } = mount(SNAPSHOT);
    control('g1', 'preset-edit-values').click();
    expect(document.activeElement?.tagName).not.toBe('SELECT');
    choose('impl_runtime', 'agy');
    expect(select('impl_model').value).toBe('');
    choose('impl_model', 'neon');
    choose('impl_effort', 'high');

    control('g1', 'preset-values-save').click();
    await settle();

    expect(transport.mock.calls[0][1].settings).toEqual({
      impl_runtime: 'agy',
      impl_model: 'neon',
      impl_effort: 'high'
    });
  });

  test.each([
    ['high', ['', 'auto', 'medium', 'high']],
    [undefined, ['', 'auto', 'medium', 'high']]
  ])(
    'offers catalog efforts for an agy family with effort %s',
    (effort, expected) => {
      mount({
        ...SNAPSHOT,
        presets: [
          {
            ...SNAPSHOT.presets[0],
            settings: effort
              ? { impl_model: 'neon', impl_effort: effort }
              : { impl_model: 'neon' }
          }
        ]
      });

      control('g1', 'preset-edit-values').click();

      expect(
        Array.from(select('impl_effort').options, (option) => option.value)
      ).toEqual(expected);
    }
  );
});
