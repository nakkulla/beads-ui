/**
 * The settings dialog `프리셋·모델` tab's `프리셋 관리` group: every server-global
 * execution preset, one row each under its profile, with creation, value editing,
 * rename, duplicate, and a two-step delete.
 *
 * The preset bars of the `워커`·`quick fix` tabs save the screen's run values
 * into a preset. Here the editor starts with the preset's own settings and
 * saves under the revision it opened with. The repo selection does not apply.
 *
 * @typedef {import('lit-html').TemplateResult} TemplateResult
 */
import { html, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { chipDisplayName } from '../../utils/chip-preset-binding.js';
import { errorText } from '../../utils/error-text.js';
import {
  IMPL_RUNTIME_OPTION_LABELS,
  REVIEWER_OPTION_LABELS,
  resolveExecutionSettings,
  reviewChoices
} from '../../utils/execution-defaults.js';
import {
  disabledModelsOf,
  visibleChoicesForKey
} from '../../utils/model-visibility.js';
import {
  AGY_WORKFLOW_FAMILIES,
  AUTO_LITERAL,
  CHIP_BINDING_KEYS,
  IMPL_DISPATCHES,
  IMPL_RUNTIMES,
  REVIEW_EFFORTS,
  REVIEW_STEP_MODELS,
  agyWorkflowPair,
  implEffortOptions,
  implModelOptions,
  isDelegationDisabled,
  normalizeAppliesTo,
  orchestrationEffortOptions,
  orchestrationModelOptions,
  orchestrationRuntimeOptions,
  presetKeysFor,
  presetSpeedOptions,
  rowRunner
} from './session-model.js';

/** The two profile blocks, in display order. */
const PROFILES = /** @type {const} */ ([
  { profile: 'general', label: '일반' },
  { profile: 'quick_fix', label: 'quick fix' }
]);

const VALUE_GROUPS = [
  {
    key: 'orchestration',
    label: '오케스트레이션',
    fields: [
      ['orchestration_runtime', '런타임'],
      ['orchestration_model', '모델'],
      ['orchestration_effort', 'effort'],
      ['orchestration_speed', '속도']
    ]
  },
  {
    key: 'impl',
    label: '구현',
    fields: [
      ['impl_dispatch', '실행 방식'],
      ['impl_runtime', '위임 런타임'],
      ['impl_model', '모델'],
      ['impl_effort', 'effort'],
      ['impl_speed', '속도']
    ]
  },
  {
    key: 'review',
    label: '구현 리뷰',
    fields: [
      ['impl_review_runtime', '런타임'],
      ['impl_review_model', '모델'],
      ['impl_review_effort', 'effort'],
      ['impl_review_speed', '속도']
    ]
  }
];

const DELEGATION_KEYS = [
  'impl_runtime',
  'impl_model',
  'impl_effort',
  'impl_speed'
];

/**
 * @param {ValueEdit} edit
 * @param {Record<string, string>} values
 * @param {Record<string, any>|null} catalog
 * @param {Record<string, any>|null} projection
 */
function isMainPreset(edit, values, catalog, projection) {
  if (edit.profile !== 'quick_fix' || values.impl_dispatch) {
    return isDelegationDisabled(values);
  }
  const rows = resolveExecutionSettings({
    pin: null,
    global: {
      quick_fix_impl_model: values.impl_model,
      quick_fix_impl_runtime: values.impl_runtime
    },
    execution_defaults: projection,
    runner_catalog: catalog,
    route: 'quick_fix'
  });
  // Keep an existing model until the execution defaults can resolve its dispatch.
  const dispatch =
    rows.impl_dispatch.value ?? (values.impl_model ? 'delegated' : 'main');
  return dispatch === 'main';
}

/**
 * @param {Record<string, string>} values
 * @param {Record<string, any>|null} projection
 */
function speedTargets(values, projection) {
  const reviewer = values.impl_review_model;
  return {
    orchestration_speed: { model: values.orchestration_model },
    impl_speed: { runtime: values.impl_runtime, model: values.impl_model },
    impl_review_speed: {
      model: reviewModel(reviewer, projection)
    }
  };
}

/**
 * @param {string} token
 * @param {Record<string,any>|null} projection
 */
function reviewModel(token, projection) {
  return (
    projection?.session?.review?.reviewers?.[token]?.model ??
    (token === 'codex' ? 'sol' : token)
  );
}

/**
 * @param {any} catalog
 * @param {string} model
 */
function modelRuntime(catalog, model) {
  return AGY_WORKFLOW_FAMILIES.includes(model)
    ? 'agy'
    : rowRunner(catalog, { model });
}

/**
 * @param {boolean} main
 * @param {Record<string, any>|null} catalog
 * @param {ReturnType<typeof speedTargets>} targets
 */
function hiddenValueKeys(main, catalog, targets) {
  const hidden = main ? [...DELEGATION_KEYS] : [];
  for (const [key, target] of Object.entries(targets)) {
    if (presetSpeedOptions(catalog, target).length < 2) {
      hidden.push(key);
    }
  }
  return hidden;
}

/**
 * @typedef {object} ValueEdit
 * @property {boolean} automatic
 * @property {string|null} id
 * @property {string} name
 * @property {'general'|'quick_fix'} profile
 * @property {number} revision
 * @property {Record<string, string>} settings
 */

/** The rejection a revision race answers with. */
export const CONFLICT_TEXT =
  '다른 곳에서 방금 변경되었습니다 — 다시 시도하세요';

/** The rejection a refused write (`reason: 'invalid'`) answers with. */
export const INVALID_TEXT =
  '이름이 다른 프리셋과 겹치거나 저장된 값이 지금 허용값과 맞지 않습니다';

/** The client-side duplicate-name refusal; nothing is sent. */
export const DUPLICATE_NAME_TEXT = '같은 이름의 프리셋이 이미 있습니다';

/**
 * @param {ValueEdit} edit
 * @param {Record<string, string>} values
 * @param {Record<string, any>|null} catalog
 * @param {Record<string, any>|null} projection
 * @param {ReadonlyArray<string>|null} disabled_models
 * @returns {Record<string, ReadonlyArray<string>>}
 */
function valueChoices(edit, values, catalog, projection, disabled_models) {
  const quick_fix = edit.profile === 'quick_fix';
  const speed_targets = speedTargets(values, projection);
  const impl_runtime =
    values.impl_runtime || modelRuntime(catalog, values.impl_model);
  const impl_models = implModelOptions(
    catalog,
    impl_runtime ?? undefined
  ).filter((model) => edit.automatic || !quick_fix || model !== AUTO_LITERAL);
  const runtimes = orchestrationRuntimeOptions(catalog);
  const orchestration_models = orchestrationModelOptions(
    catalog,
    values.orchestration_runtime
  );
  const agy_ids = visibleChoicesForKey(
    'impl_model',
    orchestrationModelOptions(catalog, 'agy'),
    disabled_models,
    projection
  ).choices;
  /** @param {string} family */
  function familyEfforts(family) {
    return agy_ids.flatMap((id) => {
      const pair = agyWorkflowPair(id);
      return pair && pair.family === family ? [pair.effort] : [];
    });
  }
  /** @param {string[]} models */
  function groupModels(models) {
    return [
      ...new Set(
        models.flatMap((model) => {
          const pair = agyWorkflowPair(model);
          if (!pair) {
            return [model];
          }
          return agy_ids.includes(model) ? [pair.family] : [];
        })
      )
    ];
  }
  const support = projection?.review_auto;
  const review_models = reviewChoices(
    'impl_review_model',
    REVIEW_STEP_MODELS,
    support
  ).filter((token) => {
    if (token === 'auto') {
      return (
        !values.impl_review_runtime || values.impl_review_runtime === 'auto'
      );
    }
    if (!values.impl_review_runtime) {
      return token === 'self' || token === 'skip';
    }
    const model = reviewModel(token, projection);
    return (
      modelRuntime(catalog, model) === values.impl_review_runtime &&
      (!AGY_WORKFLOW_FAMILIES.includes(model) ||
        familyEfforts(model).length > 0)
    );
  });
  const reviewer = reviewModel(values.impl_review_model, projection);
  return {
    orchestration_runtime: edit.automatic ? ['auto', ...runtimes] : runtimes,
    orchestration_model: edit.automatic
      ? ['auto', ...groupModels(orchestration_models)]
      : values.orchestration_runtime
        ? groupModels(orchestration_models)
        : [],
    orchestration_effort: AGY_WORKFLOW_FAMILIES.includes(
      values.orchestration_model
    )
      ? familyEfforts(values.orchestration_model)
      : orchestrationEffortOptions(
          catalog,
          values.orchestration_runtime,
          values.orchestration_model
        ).filter((effort) => edit.automatic || effort !== AUTO_LITERAL),
    orchestration_speed: presetSpeedOptions(
      catalog,
      speed_targets.orchestration_speed
    ),
    impl_dispatch: IMPL_DISPATCHES,
    impl_runtime:
      quick_fix && !edit.automatic
        ? IMPL_RUNTIMES.filter((runtime) => runtime !== AUTO_LITERAL)
        : IMPL_RUNTIMES,
    impl_model: impl_runtime || edit.automatic ? groupModels(impl_models) : [],
    impl_effort: AGY_WORKFLOW_FAMILIES.includes(values.impl_model)
      ? [AUTO_LITERAL, ...familyEfforts(values.impl_model)]
      : implEffortOptions(catalog, values.impl_runtime, values.impl_model),
    impl_speed: presetSpeedOptions(catalog, speed_targets.impl_speed),
    impl_review_runtime: [
      ...(support?.model ? ['auto'] : []),
      ...runtimes.filter((runtime) =>
        REVIEW_STEP_MODELS.some(
          (token) =>
            modelRuntime(catalog, reviewModel(token, projection)) === runtime
        )
      )
    ],
    impl_review_model: review_models,
    impl_review_effort: ['self', 'skip'].includes(reviewer)
      ? []
      : reviewChoices(
          'impl_review_effort',
          AGY_WORKFLOW_FAMILIES.includes(reviewer)
            ? familyEfforts(reviewer)
            : REVIEW_EFFORTS,
          support
        ),
    impl_review_speed: presetSpeedOptions(
      catalog,
      speed_targets.impl_review_speed
    )
  };
}

/**
 * Whether `name` already names a preset other than `except_id`, folded the
 * way the store folds (case-insensitive, across both profiles).
 *
 * @param {any[]} presets
 * @param {string} name
 * @param {string|null} except_id
 * @returns {boolean}
 */
function nameTaken(presets, name, except_id) {
  const folded = name.trim().toLowerCase();
  return presets.some(
    (preset) =>
      preset &&
      preset.id !== except_id &&
      typeof preset.name === 'string' &&
      preset.name.trim().toLowerCase() === folded
  );
}

/**
 * The name a duplicate of `name` takes: `<name> 복사본`, then ` 2`, ` 3`…
 * until no preset holds it.
 *
 * @param {any[]} presets
 * @param {string} name
 * @returns {string}
 */
export function copyName(presets, name) {
  const base = `${name} 복사본`;
  let candidate = base;
  let ordinal = 2;
  while (nameTaken(presets, candidate, null)) {
    candidate = `${base} ${ordinal++}`;
  }
  return candidate;
}

/**
 * Mount the group into `host`.
 *
 * @param {HTMLElement} host - The group's own host element.
 * @param {{
 *   transport: (type: any, payload?: unknown) => Promise<any>,
 *   implPresetStore?: { get: () => any, set?: (state: any) => void, subscribe?: (fn: () => void) => () => void },
 *   modelVisibilityStore?: { get: () => any },
 *   runnerCatalog?: () => Record<string, any>|null,
 *   executionDefaults?: () => Record<string, any>|null
 * }} options
 * @returns {{ render: () => void, destroy: () => void, hasDraft: () => boolean }}
 */
export function createPresetManageSection(host, options) {
  /** @type {string|null} */
  let editing_id = null;
  let name_draft = '';
  /** @type {ValueEdit|null} */
  let value_edit = null;
  /** @type {string|null} */
  let pending_delete_id = null;
  let busy = false;
  let error = '';
  /** @type {(() => void)|null} */
  let unsubscribe = null;
  // The dialog reuses `host` for the next open's instance, so a reply that
  // lands after destroy must not draw over it.
  let destroyed = false;

  if (options.implPresetStore?.subscribe) {
    unsubscribe = options.implPresetStore.subscribe(() => doRender());
  }

  /** @returns {{ revision: number, presets: any[], chip_bindings: Record<string, string|null>, quick_fix_chip_bindings: Record<string, string|null> }|null} */
  function snapshot() {
    const state = options.implPresetStore?.get();
    if (!state || typeof state.revision !== 'number') {
      return null;
    }
    return {
      revision: state.revision,
      presets: Array.isArray(state.presets) ? state.presets : [],
      chip_bindings: state.chip_bindings || {},
      quick_fix_chip_bindings: state.quick_fix_chip_bindings || {}
    };
  }

  /**
   * The display names of the chips bound to `preset` in its own profile map.
   *
   * @param {NonNullable<ReturnType<typeof snapshot>>} state
   * @param {any} preset
   * @returns {string[]}
   */
  function boundChips(state, preset) {
    const bindings =
      normalizeAppliesTo(preset.applies_to) === 'quick_fix'
        ? state.quick_fix_chip_bindings
        : state.chip_bindings;
    return CHIP_BINDING_KEYS.filter((chip) => bindings[chip] === preset.id).map(
      (chip) => chipDisplayName(chip)
    );
  }

  /**
   * Send one mutation and adopt whatever list the server answers with.
   *
   * @param {'impl-preset-update'|'impl-preset-create'|'impl-preset-delete'} type
   * @param {Record<string, unknown>} payload
   * @param {string} failure - The message prefix of a thrown error.
   * @returns {Promise<boolean>} true when the server applied the write.
   */
  async function send(type, payload, failure) {
    const state = snapshot();
    if (!state || busy) {
      return false;
    }
    busy = true;
    error = '';
    doRender();
    let applied = false;
    try {
      const res = await options.transport(type, {
        expected_revision: state.revision,
        ...payload
      });
      if (
        res &&
        typeof res.revision === 'number' &&
        res.revision >= (snapshot()?.revision ?? state.revision) &&
        options.implPresetStore?.set
      ) {
        options.implPresetStore.set({
          revision: res.revision,
          presets: res.presets,
          chip_bindings: res.chip_bindings,
          quick_fix_chip_bindings: res.quick_fix_chip_bindings
        });
      }
      if (res && res.applied === true) {
        applied = true;
      } else if (res && res.conflict === true) {
        error = CONFLICT_TEXT;
      } else {
        error = INVALID_TEXT;
      }
    } catch (err) {
      error = `${failure}: ${errorText(err)}`;
    } finally {
      busy = false;
    }
    return applied;
  }

  /** @param {any} preset */
  function onStartRename(preset) {
    editing_id = preset.id;
    name_draft = preset.name;
    pending_delete_id = null;
    error = '';
    doRender();
    const input = /** @type {HTMLInputElement|null} */ (
      host.querySelector('[data-action="preset-rename-input"]')
    );
    input?.focus();
    input?.select();
  }

  function onCancelRename() {
    editing_id = null;
    name_draft = '';
    error = '';
    doRender();
  }

  /**
   * @param {ValueEdit['profile']} profile
   * @param {any} [preset]
   */
  function onStartValues(profile, preset) {
    const state = snapshot();
    if (!state) {
      return;
    }
    const catalog = options.runnerCatalog?.() ?? null;
    /** @type {Record<string,string>} */
    const settings = { ...preset?.settings };
    const pair = agyWorkflowPair(settings.orchestration_model);
    if (pair) {
      settings.orchestration_model = pair.family;
      settings.orchestration_effort = pair.effort;
    }
    const automatic = options.implPresetStore?.get()?.assignment_version === 1;
    if (!automatic) {
      settings.orchestration_runtime =
        modelRuntime(catalog, settings.orchestration_model) ?? '';
    }
    settings.impl_review_runtime =
      settings.impl_review_model === 'auto'
        ? 'auto'
        : (modelRuntime(
            catalog,
            reviewModel(
              settings.impl_review_model,
              options.executionDefaults?.() ?? null
            )
          ) ?? '');
    value_edit = {
      automatic,
      id: preset?.id ?? null,
      name: preset?.name ?? '',
      profile,
      revision: state.revision,
      settings
    };
    editing_id = null;
    pending_delete_id = null;
    error = '';
    doRender();
  }

  function onCancelValues() {
    value_edit = null;
    error = '';
    doRender();
  }

  /**
   * @param {ValueEdit} edit
   * @param {string} key
   * @param {string} value
   */
  function onValueChange(edit, key, value) {
    const { settings } = edit;
    const catalog = options.runnerCatalog?.() ?? null;

    if (value === '') {
      delete settings[key];
    } else {
      settings[key] = value;
    }

    if (
      (catalog || key.startsWith('impl_review_')) &&
      (key.endsWith('_runtime') || key.endsWith('_model'))
    ) {
      const prefix = key.slice(0, key.lastIndexOf('_'));
      const model_key = prefix + '_model';
      const projection = options.executionDefaults?.() ?? null;
      if (prefix === 'impl_review' && value === 'auto') {
        settings.impl_review_runtime = 'auto';
        settings.impl_review_model = 'auto';
      } else if (prefix === 'impl_review' && key === model_key && !value) {
        delete settings.impl_review_runtime;
      } else if (key.endsWith('_runtime') && settings[model_key]) {
        const model =
          prefix === 'impl_review'
            ? reviewModel(settings[model_key], projection)
            : settings[model_key];
        // A preset can leave delegation runtime implicit and derive it from its model.
        if (
          !(
            edit.automatic &&
            prefix !== 'impl_review' &&
            (!value || value === 'auto' || model === 'auto')
          ) &&
          !(prefix === 'impl' && (!value || value === AUTO_LITERAL)) &&
          modelRuntime(catalog, model) !== value
        ) {
          delete settings[model_key];
        }
      }
      const choices = valueChoices(
        edit,
        settings,
        catalog,
        projection,
        disabledModelsOf(options.modelVisibilityStore)
      );
      for (const suffix of ['_effort', '_speed']) {
        const dependent_key = prefix + suffix;
        if (
          (!settings[model_key] && prefix !== 'impl_review') ||
          !choices[dependent_key].includes(settings[dependent_key])
        ) {
          delete settings[dependent_key];
        }
      }
    }
    error = '';
    doRender();
  }

  /** @param {ValueEdit} edit */
  async function onSaveValues(edit) {
    const state = snapshot();
    if (!state || busy) {
      return;
    }
    if (
      edit.id === null &&
      (!edit.name.trim() || nameTaken(state.presets, edit.name, null))
    ) {
      error = edit.name.trim()
        ? DUPLICATE_NAME_TEXT
        : '프리셋 이름을 입력하세요.';
      doRender();
      return;
    }
    const settings = { ...edit.settings };
    const catalog = options.runnerCatalog?.() ?? null;
    const projection = options.executionDefaults?.() ?? null;
    const hidden_keys = hiddenValueKeys(
      isMainPreset(edit, settings, catalog, projection),
      catalog,
      speedTargets(settings, projection)
    );
    for (const key of hidden_keys) {
      delete settings[key];
    }
    if (!edit.automatic) {
      delete settings.orchestration_runtime;
    }
    if (
      settings.impl_review_runtime &&
      settings.impl_review_runtime !== 'auto' &&
      !settings.impl_review_model
    ) {
      error = '구현 리뷰에서 선택한 도구의 모델을 선택하세요.';
      doRender();
      const control = /** @type {HTMLSelectElement|null} */ (
        host.querySelector('select[data-preset-key="impl_review_model"]')
      );
      control?.focus();
      return;
    }
    delete settings.impl_review_runtime;
    if (AGY_WORKFLOW_FAMILIES.includes(settings.orchestration_model)) {
      if (!settings.orchestration_effort) {
        error = 'Gemini 오케스트레이션의 effort를 선택하세요.';
        doRender();
        return;
      }
      settings.orchestration_model = `gemini-4-${settings.orchestration_model}-${settings.orchestration_effort}`;
      delete settings.orchestration_effort;
    }
    const applied = await send(
      edit.id === null ? 'impl-preset-create' : 'impl-preset-update',
      {
        ...(edit.id === null
          ? { applies_to: edit.profile }
          : { id: edit.id, keep_applied_records: true }),
        name: edit.name.trim(),
        settings,
        ...(edit.automatic ? { assignment_version: 1 } : {}),
        expected_revision: edit.revision
      },
      '프리셋 값 저장 실패'
    );
    if (applied) {
      value_edit = null;
    }
    doRender();
  }

  /** @param {any} preset */
  async function onSaveRename(preset) {
    const state = snapshot();
    const name = name_draft.trim();
    if (!state || name.length === 0) {
      return;
    }
    if (name === preset.name) {
      onCancelRename();
      return;
    }
    if (nameTaken(state.presets, name, preset.id)) {
      error = DUPLICATE_NAME_TEXT;
      doRender();
      return;
    }
    const applied = await send(
      'impl-preset-update',
      { id: preset.id, name, settings: preset.settings || {} },
      '이름 바꾸기 실패'
    );
    if (applied) {
      editing_id = null;
      name_draft = '';
    }
    doRender();
  }

  /** @param {any} preset */
  async function onDuplicate(preset) {
    const state = snapshot();
    if (!state) {
      return;
    }
    editing_id = null;
    pending_delete_id = null;
    await send(
      'impl-preset-create',
      {
        name: copyName(state.presets, preset.name),
        applies_to: normalizeAppliesTo(preset.applies_to),
        settings: preset.settings || {}
      },
      '복제 실패'
    );
    doRender();
  }

  /** @param {any} preset */
  function onAskDelete(preset) {
    pending_delete_id = preset.id;
    editing_id = null;
    error = '';
    doRender();
  }

  function onCancelDelete() {
    pending_delete_id = null;
    doRender();
  }

  /** @param {any} preset */
  async function onConfirmDelete(preset) {
    const applied = await send(
      'impl-preset-delete',
      { id: preset.id },
      '삭제 실패'
    );
    if (applied) {
      pending_delete_id = null;
    }
    doRender();
  }

  /**
   * The rename row's input and its two buttons. Escape cancels without
   * sending and is kept from closing the dialog; Enter saves.
   *
   * @param {any} preset
   * @returns {TemplateResult}
   */
  function renameTemplate(preset) {
    return html`<input
        type="text"
        class="ui-input preset-manage__input"
        data-action="preset-rename-input"
        aria-label=${`${preset.name} 새 이름`}
        .value=${name_draft}
        ?disabled=${busy}
        @input=${(/** @type {Event} */ ev) => {
          name_draft = /** @type {HTMLInputElement} */ (ev.target).value;
        }}
        @keydown=${(/** @type {KeyboardEvent} */ ev) => {
          // The Enter that commits a Hangul IME composition is not a save.
          if (ev.isComposing) {
            return;
          }
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            onCancelRename();
          } else if (ev.key === 'Enter') {
            ev.preventDefault();
            void onSaveRename(preset);
          }
        }}
      />
      <span class="preset-manage__actions">
        <button
          type="button"
          class="op-btn op-btn--primary"
          data-action="preset-rename-save"
          ?disabled=${busy}
          @click=${() => void onSaveRename(preset)}
        >
          저장
        </button>
        <button
          type="button"
          class="op-btn"
          data-action="preset-rename-cancel"
          ?disabled=${busy}
          @click=${onCancelRename}
        >
          취소
        </button>
      </span>`;
  }

  /**
   * The delete confirmation: what the delete releases, then confirm/cancel.
   *
   * @param {any} preset
   * @param {string[]} chips
   * @returns {TemplateResult}
   */
  function confirmTemplate(preset, chips) {
    const warning =
      chips.length > 0
        ? `삭제하면 판정 칩 ${chips.join('·')}의 바인딩이 풀립니다.`
        : '이 프리셋을 삭제합니다.';
    return html`<span class="preset-manage__name">${preset.name}</span>
      <span class="preset-manage__actions">
        <button
          type="button"
          class="op-btn op-btn--danger"
          data-action="preset-delete-confirm"
          ?disabled=${busy}
          @click=${() => void onConfirmDelete(preset)}
        >
          삭제 확인
        </button>
        <button
          type="button"
          class="op-btn"
          data-action="preset-delete-cancel"
          ?disabled=${busy}
          @click=${onCancelDelete}
        >
          취소
        </button>
      </span>
      <span class="preset-manage__warn" data-role="preset-delete-warning"
        >${warning}</span
      >`;
  }

  /**
   * One preset's row: name, bound chips, and its actions.
   *
   * @param {any} preset
   * @param {string[]} chips
   * @returns {TemplateResult}
   */
  function restingTemplate(preset, chips) {
    return html`<span class="preset-manage__name">${preset.name}</span>
      ${chips.length > 0
        ? html`<span class="preset-manage__chips" data-role="preset-chips"
            >칩 ${chips.join('·')}</span
          >`
        : ''}
      <span class="preset-manage__actions">
        <button
          type="button"
          class="op-btn"
          data-action="preset-edit-values"
          aria-expanded=${value_edit?.id === preset.id ? 'true' : 'false'}
          ?disabled=${busy || value_edit !== null}
          @click=${() =>
            onStartValues(normalizeAppliesTo(preset.applies_to), preset)}
        >
          값 편집
        </button>
        <button
          type="button"
          class="op-btn"
          data-action="preset-rename"
          ?disabled=${busy || value_edit !== null}
          @click=${() => onStartRename(preset)}
        >
          이름 바꾸기
        </button>
        <button
          type="button"
          class="op-btn"
          data-action="preset-duplicate"
          ?disabled=${busy || value_edit !== null}
          @click=${() => void onDuplicate(preset)}
        >
          복제
        </button>
        <button
          type="button"
          class="op-btn op-btn--danger"
          data-action="preset-delete"
          ?disabled=${busy || value_edit !== null}
          @click=${() => onAskDelete(preset)}
        >
          삭제
        </button>
      </span>`;
  }

  /** @param {ValueEdit} edit */
  function valueEditor(edit) {
    const catalog = options.runnerCatalog?.() ?? null;
    const projection = options.executionDefaults?.() ?? null;
    const disabled_models = disabledModelsOf(options.modelVisibilityStore);
    const values = edit.settings;
    const choices = valueChoices(
      edit,
      values,
      catalog,
      projection,
      disabled_models
    );
    const keys = presetKeysFor(edit.profile);
    const main = isMainPreset(edit, values, catalog, projection);
    const hidden_keys = hiddenValueKeys(
      main,
      catalog,
      speedTargets(values, projection)
    );
    return html`<div class="preset-manage__editor">
      ${edit.id === null
        ? html`<label class="settings-dialog__row"
            ><span class="settings-dialog__row-label">이름</span
            ><span class="settings-dialog__controls"
              ><input
                type="text"
                class="ui-input preset-manage__input"
                required
                .value=${live(edit.name)}
                ?disabled=${busy}
                @input=${(/** @type {Event} */ ev) => {
                  edit.name = /** @type {HTMLInputElement} */ (ev.target).value;
                }} /></span
          ></label>`
        : ''}
      ${VALUE_GROUPS.map(
        (group) =>
          html`<div class="settings-dialog__group">
            <div class="settings-dialog__group-title">${group.label}</div>
            ${group.fields
              .filter(
                ([key]) =>
                  (keys.includes(key) || key.endsWith('_runtime')) &&
                  !hidden_keys.includes(key)
              )
              .map(([key, label]) => {
                const selected = values[key] ?? '';
                const { choices: visible, hidden_choices } =
                  visibleChoicesForKey(
                    key,
                    choices[key],
                    disabled_models,
                    projection
                  );
                if (selected && !visible.includes(selected)) {
                  visible.unshift(selected);
                }
                return html`<label class="settings-dialog__row">
                  <span class="settings-dialog__row-label">${label}</span>
                  <span class="settings-dialog__controls">
                    <select
                      class="ui-select ui-select--bare"
                      data-preset-key=${key}
                      title=${selected}
                      ?disabled=${busy ||
                      (!selected &&
                        (visible.length === 0 ||
                          (key !== 'impl_review_effort' &&
                            key.endsWith('_effort') &&
                            !values[key.replace(/_effort$/, '_model')])))}
                      .value=${live(selected)}
                      @change=${(/** @type {Event} */ ev) =>
                        onValueChange(
                          edit,
                          key,
                          /** @type {HTMLSelectElement} */ (ev.target).value
                        )}
                    >
                      <option value="" ?selected=${selected === ''}>
                        미지정
                      </option>
                      ${visible.map((choice) => {
                        const labels =
                          key === 'impl_review_model'
                            ? REVIEWER_OPTION_LABELS
                            : key === 'impl_review_runtime'
                              ? /** @type {Record<string,string>} */ ({
                                  auto: REVIEWER_OPTION_LABELS.auto
                                })
                              : key === 'impl_review_effort'
                                ? /** @type {Record<string,string>} */ ({
                                    auto: '자동(auto)'
                                  })
                                : key === 'impl_runtime'
                                  ? IMPL_RUNTIME_OPTION_LABELS
                                  : {};
                        return html`<option
                          value=${choice}
                          ?selected=${choice === selected}
                        >
                          ${key.endsWith('_model') &&
                          AGY_WORKFLOW_FAMILIES.includes(choice)
                            ? choice[0].toUpperCase() + choice.slice(1)
                            : (labels[choice] ??
                              choice)}${hidden_choices.includes(choice)
                            ? ' (비활성)'
                            : ''}
                        </option>`;
                      })}
                    </select>
                  </span>
                </label>`;
              })}
            ${main && group.key === 'impl'
              ? html`<div class="settings-dialog__row">
                  <span class="settings-dialog__row-label"></span>
                  <span class="settings-dialog__controls">
                    <span class="settings-dialog__hint"
                      >메인 세션이 직접 구현합니다</span
                    >
                  </span>
                </div>`
              : ''}
          </div>`
      )}
      ${error
        ? html`<p
            class="settings-chips__error"
            data-role="preset-error"
            role="alert"
          >
            ${error} ${error === CONFLICT_TEXT ? '취소한 뒤 다시 여세요.' : ''}
          </p>`
        : ''}
      <div class="preset-manage__actions">
        <button
          type="button"
          class="op-btn op-btn--primary"
          data-action="preset-values-save"
          ?disabled=${busy}
          @click=${() => void onSaveValues(edit)}
        >
          저장
        </button>
        <button
          type="button"
          class="op-btn"
          data-action="preset-values-cancel"
          ?disabled=${busy}
          @click=${onCancelValues}
        >
          취소
        </button>
      </div>
    </div>`;
  }

  /**
   * @param {NonNullable<ReturnType<typeof snapshot>>} state
   * @param {any} preset
   * @returns {TemplateResult}
   */
  function rowTemplate(state, preset) {
    const chips = boundChips(state, preset);
    let body = restingTemplate(preset, chips);
    if (editing_id === preset.id) {
      body = renameTemplate(preset);
    } else if (pending_delete_id === preset.id) {
      body = confirmTemplate(preset, chips);
    }
    return html`<div class="preset-manage__row" data-preset-id=${preset.id}>
      ${body}
      ${value_edit && value_edit.id === preset.id
        ? valueEditor(value_edit)
        : ''}
    </div>`;
  }

  function doRender() {
    if (destroyed) {
      return;
    }
    const state = snapshot();
    if (!state) {
      render(html``, host);
      return;
    }
    const presets = state.presets.filter(
      (preset) => preset && typeof preset.id === 'string'
    );
    // A row whose preset left the list drops its rename or confirm state.
    if (!presets.some((preset) => preset.id === editing_id)) {
      editing_id = null;
    }
    if (!presets.some((preset) => preset.id === pending_delete_id)) {
      pending_delete_id = null;
    }
    if (
      value_edit &&
      value_edit.id !== null &&
      !presets.some((preset) => preset.id === value_edit?.id)
    ) {
      value_edit = null;
    }
    const blocks = PROFILES.map(({ profile, label }) => ({
      profile,
      label,
      presets: presets.filter(
        (preset) => normalizeAppliesTo(preset.applies_to) === profile
      )
    }));
    render(
      html`<section class="settings-dialog__group" data-group="preset-manage">
        <div class="settings-dialog__group-title">프리셋 관리</div>
        <p class="settings-dialog__hint-block">
          프리셋을 추가하거나 편집해도 저장소의 실행 설정은 바뀌지 않습니다.
        </p>
        ${presets.length === 0
          ? html`<p class="settings-dialog__hint-block">
              저장된 프리셋이 없습니다.
            </p>`
          : ''}
        ${blocks.map(
          (block) =>
            html`<div
              class="preset-manage__profile"
              data-profile=${block.profile}
            >
              <div class="preset-manage__profile-title">
                ${block.label}<button
                  type="button"
                  class="op-btn"
                  data-action="preset-create"
                  aria-expanded=${String(
                    value_edit?.id === null &&
                      value_edit.profile === block.profile
                  )}
                  ?disabled=${busy ||
                  value_edit !== null ||
                  editing_id !== null ||
                  pending_delete_id !== null}
                  @click=${() => onStartValues(block.profile)}
                >
                  + 프리셋 추가
                </button>
              </div>
              ${value_edit?.id === null && value_edit.profile === block.profile
                ? valueEditor(value_edit)
                : ''}
              ${block.presets.map((preset) => rowTemplate(state, preset))}
            </div>`
        )}
        ${error && value_edit === null
          ? html`<p class="settings-chips__error" data-role="preset-error">
              ${error}
            </p>`
          : ''}
      </section>`,
      host
    );
  }

  return {
    render: doRender,
    hasDraft: () => value_edit !== null || editing_id !== null,
    destroy() {
      destroyed = true;
      unsubscribe?.();
      unsubscribe = null;
    }
  };
}
