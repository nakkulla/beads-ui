/**
 * Server-global implementation candidates (UI-1800). Only changed runtimes
 * enter the draft. A new snapshot can therefore update untouched rows without
 * converting legacy lists or overwriting another tab's changes on a retry.
 *
 * @typedef {import('lit-html').TemplateResult} TemplateResult
 * @typedef {import('../../data/auto-pool-store.js').AutoPoolState} AutoPoolState
 * @typedef {import('../../data/auto-pool-store.js').AutoPoolRuntime} AutoPoolRuntime
 * @typedef {import('../../data/auto-pool-store.js').AutoPoolChoice} AutoPoolChoice
 * @typedef {'follow'|'excluded'|'single'|'tiers'} PoolMode
 * @typedef {{mode: PoolMode, tiers: Record<string,string>, model: string, min: string, max: string}} RowDraft
 * @typedef {{base_revision: number, rows: Record<string, RowDraft>}} AutoPoolDraft
 */
import { html, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import {
  AUTO_POOL_SCHEMA,
  isAutoPoolSnapshot
} from '../../data/auto-pool-store.js';
import { errorText } from '../../utils/error-text.js';
import {
  disabledModelsOf,
  visibleModelChoices
} from '../../utils/model-visibility.js';

const RUNTIME_LABELS = /** @type {Record<string, string>} */ ({
  claude: 'Claude',
  codex: 'Codex',
  agy: 'agy'
});

const TIER_LABELS = /** @type {Record<string, string[]>} */ ({
  extract: ['추출', '조건에 맞는 항목 집계'],
  standard: ['일반', '절차가 정해진 수정'],
  deep: ['심층', '여러 모듈의 영향 비교'],
  expert: ['최고난도', '동시 저장 오류 진단']
});

const MODES = [
  { value: 'follow', label: '기본값 따르기' },
  { value: 'excluded', label: '자동 구현 제외' },
  { value: 'single', label: '모델 하나로 고정' },
  { value: 'tiers', label: '등급별 지정' }
];

export const AUTO_POOL_INTRO =
  '모든 저장소의 자동 구현에 적용합니다. 모델과 추론 강도 중 자동(auto)으로 둔 항목만 바뀝니다. 모델을 직접 지정해도 자동 강도는 설정한 범위를 따릅니다. 일반 조사에는 영향을 주지 않습니다.';
export const AUTO_POOL_STALE_LINE = '다른 곳에서 바뀌었습니다';
export const AUTO_POOL_NOT_IN_CATALOG = '계정 목록에 없음';

const REFUSAL_SENTENCES = /** @type {Record<string, string>} */ ({
  conflict:
    '다른 곳에서 먼저 저장했습니다. 변경한 도구의 초안을 확인하고 다시 저장하세요.',
  invalid_auto_pool: '도구별 모델과 등급을 확인하세요.',
  unknown_model: '자동 구현에 쓸 수 없는 모델입니다.',
  invalid_effort_range: '추론 강도 하한과 상한을 확인하세요.',
  auto_pool_unavailable: '공통 등급표를 확인할 수 없어 편집을 중지했습니다.'
});

/** @param {string} code */
function refusalText(code) {
  return `auto 후보 저장 실패 — ${REFUSAL_SENTENCES[code]} (${code})`;
}

/**
 * Expand a legacy list in the same order as the dotfiles reader. The
 * effective defaults seed the controls when enabling an excluded runtime.
 *
 * @param {AutoPoolChoice} choice
 * @param {AutoPoolRuntime} [stored]
 * @returns {RowDraft}
 */
export function rowFromSnapshot(choice, stored) {
  const entry = stored ?? choice.defaults;
  const models = 'models' in entry ? entry.models : null;
  const tiers = { ...choice.defaults.tiers };
  for (const [index, tier] of Object.keys(tiers).entries()) {
    if ('tiers' in entry) {
      tiers[tier] = entry.tiers[tier];
    } else if (entry.models.length) {
      tiers[tier] = entry.models[Math.min(index, entry.models.length - 1)];
    }
  }
  return {
    mode: !stored
      ? 'follow'
      : models?.length === 0
        ? 'excluded'
        : models?.length === 1
          ? 'single'
          : 'tiers',
    tiers,
    model: tiers.standard,
    ...entry.effort
  };
}

/**
 * @param {RowDraft} row
 * @param {RowDraft} saved
 */
function matchesSaved(row, saved) {
  if (
    row.mode !== saved.mode ||
    row.min !== saved.min ||
    row.max !== saved.max
  ) {
    return false;
  }
  if (row.mode === 'single') {
    return row.model === saved.model;
  }
  return (
    row.mode !== 'tiers' ||
    Object.keys(row.tiers).every(
      (tier) => row.tiers[tier] === saved.tiers[tier]
    )
  );
}

/**
 * @param {AutoPoolState} state
 * @param {AutoPoolDraft} current
 */
function documentOf(state, current) {
  const runtimes = { ...state.runtimes };
  for (const [runtime, row] of Object.entries(current.rows)) {
    const effort = { min: row.min, max: row.max };
    if (row.mode === 'follow') {
      delete runtimes[runtime];
    } else if (row.mode === 'tiers') {
      runtimes[runtime] = { tiers: row.tiers, effort };
    } else {
      runtimes[runtime] = {
        models: row.mode === 'single' ? [row.model] : [],
        effort
      };
    }
  }
  return runtimes;
}

/**
 * Show the saved document even if this server could not verify the table.
 *
 * @param {AutoPoolState} state
 */
function unavailableTemplate(state) {
  return html`<p class="settings-dialog__banner">
      ${REFUSAL_SENTENCES.auto_pool_unavailable}
    </p>
    ${Object.entries(state.runtimes).map(([runtime, entry]) => {
      const names =
        'models' in entry
          ? entry.models.join(' → ')
          : Object.entries(entry.tiers)
              .map(([tier, name]) => `${TIER_LABELS[tier][0]} ${name}`)
              .join(' · ');
      return html`<p class="settings-dialog__login-line">
        ${RUNTIME_LABELS[runtime]} · ${names || '자동 구현 제외'} ·
        ${entry.effort.min}~${entry.effort.max}
      </p>`;
    })}`;
}

/**
 * Mount the group into `host`.
 *
 * @param {HTMLElement} host
 * @param {{
 *   transport: (type: any, payload?: unknown) => Promise<any>,
 *   autoPoolStore?: { get: () => AutoPoolState|null, set?: (state: AutoPoolState|null) => void, subscribe?: (fn: () => void) => () => void },
 *   modelVisibilityStore?: { get: () => any, subscribe?: (fn: () => void) => () => void },
 *   notify?: (message: string) => void
 * }} options
 * @returns {{ render: () => void, destroy: () => void, hasDraft: () => boolean }}
 */
export function createAutoPoolSection(host, options) {
  /** @type {AutoPoolDraft|null} */
  let draft = null;
  let busy = false;
  /** Section-level refusal line (`conflict`, or a refusal naming no runtime). */
  let error = '';
  /** @type {Record<string, string>} */
  let row_errors = {};
  /** @type {Array<() => void>} */
  const unsubscribers = [];

  if (options.autoPoolStore?.subscribe) {
    unsubscribers.push(options.autoPoolStore.subscribe(() => doRender()));
  }
  if (options.modelVisibilityStore?.subscribe) {
    unsubscribers.push(
      options.modelVisibilityStore.subscribe(() => doRender())
    );
  }

  /** @returns {AutoPoolState|null} */
  function snapshot() {
    const state = options.autoPoolStore?.get() ?? null;
    return isAutoPoolSnapshot(state) ? state : null;
  }

  /**
   * Adopt a server snapshot into the shared store.
   *
   * @param {unknown} next
   */
  function adopt(next) {
    if (isAutoPoolSnapshot(next)) {
      options.autoPoolStore?.set?.(next);
    }
  }

  /**
   * @param {string} runtime
   * @param {Partial<RowDraft>} patch
   */
  function onChange(runtime, patch) {
    const state = snapshot();
    if (!state || busy) {
      return;
    }
    const choice = state.choices[runtime];
    const saved = rowFromSnapshot(choice, state.runtimes[runtime]);
    const previous = draft?.rows[runtime] ?? saved;
    const row =
      patch.mode === 'follow'
        ? rowFromSnapshot(choice)
        : { ...previous, ...patch };
    if (patch.mode === 'single') {
      row.model = previous.tiers.standard;
    } else if (patch.mode === 'tiers' && previous.mode === 'single') {
      row.tiers = Object.fromEntries(
        Object.keys(previous.tiers).map((tier) => [tier, previous.model])
      );
    }
    draft ??= { base_revision: state.revision, rows: {} };
    if (matchesSaved(row, saved)) {
      delete draft.rows[runtime];
      if (!Object.keys(draft.rows).length) {
        draft = null;
        error = '';
      }
    } else {
      draft.rows[runtime] = row;
    }
    delete row_errors[runtime];
    doRender();
  }

  async function onSave() {
    const current = draft;
    const state = snapshot();
    if (!current || !state || busy || !Object.keys(state.choices).length) {
      return;
    }
    busy = true;
    error = '';
    row_errors = {};
    doRender();
    try {
      const res = await options.transport('auto-pool-set', {
        schema: AUTO_POOL_SCHEMA,
        expected_revision: current.base_revision,
        runtimes: documentOf(state, current)
      });
      draft = null;
      adopt(res?.snapshot);
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      const received = /** @type {any} */ (err)?.details?.snapshot;
      if (code === 'conflict' && isAutoPoolSnapshot(received)) {
        current.base_revision = received.revision;
        error = refusalText(code);
      } else if (typeof code === 'string' && REFUSAL_SENTENCES[code]) {
        const runtime = /** @type {any} */ (err)?.details?.runtime;
        if (
          typeof runtime === 'string' &&
          Object.hasOwn(RUNTIME_LABELS, runtime)
        ) {
          row_errors[runtime] = refusalText(code);
        } else {
          error = refusalText(code);
        }
      } else {
        options.notify?.(`auto 후보 저장 실패: ${errorText(err)}`);
      }
      adopt(received);
    } finally {
      busy = false;
      doRender();
    }
  }

  function onCancel() {
    if (busy) {
      return;
    }
    draft = null;
    error = '';
    row_errors = {};
    doRender();
  }

  /**
   * @param {string} runtime
   * @param {string} field
   * @param {string} label
   * @param {string} value
   * @param {Array<{ value: string, label: string, disabled?: boolean }>} entries
   * @param {(value: string) => void} onPick
   */
  function selectField(runtime, field, label, value, entries, onPick) {
    return html`<select
      class="ui-select ui-select--bare"
      data-auto-pool-field=${field}
      data-runtime=${runtime}
      aria-label=${`${RUNTIME_LABELS[runtime]} ${label}`}
      .value=${live(value)}
      ?disabled=${busy}
      @change=${(/** @type {Event} */ ev) =>
        onPick(/** @type {HTMLSelectElement} */ (ev.target).value)}
    >
      ${entries.map(
        (entry) =>
          html`<option
            value=${entry.value}
            ?selected=${entry.value === value}
            ?disabled=${entry.disabled === true}
          >
            ${entry.label}
          </option>`
      )}
    </select>`;
  }

  /**
   * @param {AutoPoolState} state
   * @param {string} runtime
   * @returns {TemplateResult}
   */
  function runtimeTemplate(state, runtime) {
    const choice = state.choices[runtime];
    const { defaults, roles, efforts, catalog_models } = choice;
    const stored = state.runtimes[runtime];
    const row = draft?.rows[runtime] ?? rowFromSnapshot(choice, stored);
    const stored_names = !stored
      ? []
      : 'models' in stored
        ? stored.models
        : Object.values(stored.tiers);
    const selected =
      row.mode === 'single'
        ? [row.model]
        : row.mode === 'tiers'
          ? Object.values(row.tiers)
          : [];
    const visible = visibleModelChoices(
      choice.models,
      disabledModelsOf(options.modelVisibilityStore)
    );
    const names = [...new Set([...visible, ...stored_names, ...selected])];
    /** @param {string} name */
    const missing = (name) =>
      catalog_models !== null && !catalog_models.includes(name);
    const model_entries = names.map((name) => ({
      value: name,
      label: missing(name) ? `${name} · ${AUTO_POOL_NOT_IN_CATALOG}` : name
    }));
    const absent = [...new Set(selected.filter(missing))];
    const effort_entries = [...new Set([...efforts, row.min, row.max])].map(
      (value) => ({
        value,
        label: efforts.includes(value) ? value : `${value} · 선택 불가`,
        disabled: !efforts.includes(value)
      })
    );
    return html`<div
      class="settings-dialog__model-runner"
      data-auto-pool-runtime=${runtime}
    >
      <div class="settings-dialog__row">
        <strong class="settings-dialog__row-label"
          >${RUNTIME_LABELS[runtime]}</strong
        >
        <div class="settings-dialog__controls">
          ${selectField(
            runtime,
            'mode',
            '자동 구현',
            row.mode,
            MODES,
            (value) =>
              onChange(runtime, { mode: /** @type {PoolMode} */ (value) })
          )}
          ${row.mode === 'single'
            ? selectField(
                runtime,
                'model',
                '고정 모델',
                row.model,
                model_entries,
                (model) => onChange(runtime, { model })
              )
            : ''}
          ${!choice.auto_runtime
            ? html`<span class="settings-timing__default"
                >도구를 직접 지정할 때만 적용</span
              >`
            : ''}
        </div>
      </div>
      ${Object.keys(roles).map((tier) => {
        const [label, example] = TIER_LABELS[tier];
        const model = defaults.tiers[tier];
        return html`<div
          class="settings-dialog__row"
          data-auto-pool-tier=${tier}
        >
          <div class="settings-dialog__row-label">
            ${label}
            <div class="settings-dialog__hint">${example}</div>
          </div>
          <div class="settings-dialog__controls">
            ${!model
              ? html`${roles[tier]}
                  <span class="settings-timing__default">조사 전용</span>`
              : html`${row.mode === 'tiers'
                    ? selectField(
                        runtime,
                        tier,
                        label,
                        row.tiers[tier],
                        model_entries,
                        (value) =>
                          onChange(runtime, {
                            tiers: { ...row.tiers, [tier]: value }
                          })
                      )
                    : row.mode === 'excluded'
                      ? '제외'
                      : row.mode === 'single'
                        ? row.model
                        : model}
                  <span class="settings-timing__default">
                    ${row.mode === 'follow' ? '기본값' : `기본 ${model}`}
                    ${roles[tier] !== model
                      ? ` · ${roles[tier]}은 직접 지정 전용`
                      : ''}
                  </span>`}
          </div>
        </div>`;
      })}
      <div class="settings-dialog__row">
        <div class="settings-dialog__row-label">자동 추론 강도</div>
        <div class="settings-dialog__controls">
          ${row.mode === 'follow'
            ? html`${row.min}~${row.max}`
            : html`
                <span class="settings-timing__unit">하한</span>
                ${selectField(
                  runtime,
                  'min',
                  '강도 하한',
                  row.min,
                  effort_entries,
                  (min) => onChange(runtime, { min })
                )}
                <span class="settings-timing__unit">상한</span>
                ${selectField(
                  runtime,
                  'max',
                  '강도 상한',
                  row.max,
                  effort_entries,
                  (max) => onChange(runtime, { max })
                )}
                <span class="settings-timing__default"
                  >기본 ${defaults.effort.min}~${defaults.effort.max}</span
                >
              `}
        </div>
      </div>
      ${absent.length
        ? html`<p class="settings-dialog__banner settings-dialog__login-line">
            ${absent.join(', ')} · ${AUTO_POOL_NOT_IN_CATALOG}. 실행할 때
            계정에서 지원하는지 확인합니다.
          </p>`
        : ''}
      ${choice.invalid_setting
        ? html`<p class="settings-dialog__banner">
            저장값을 사용할 수 없어 실행 시 이 도구는 기본값을 따릅니다.
            (${choice.invalid_setting})
          </p>`
        : ''}
      ${row_errors[runtime]
        ? html`<p class="settings-chips__error" data-auto-pool-error=${runtime}>
            ${row_errors[runtime]}
          </p>`
        : ''}
    </div>`;
  }

  function doRender() {
    const state = snapshot();
    if (!state) {
      render(
        options.autoPoolStore?.get()
          ? html`<section class="settings-dialog__group" data-group="auto-pool">
              <div class="settings-dialog__group-title">auto 후보</div>
              <p class="settings-dialog__banner">
                설정 형식이 다릅니다. 페이지를 새로고침하세요.
              </p>
            </section>`
          : html``,
        host
      );
      return;
    }
    const runtimes = Object.keys(state.choices);
    const stale = draft !== null && state.revision !== draft.base_revision;
    render(
      html`<section class="settings-dialog__group" data-group="auto-pool">
        <div class="settings-dialog__group-title">auto 후보</div>
        <p class="settings-dialog__hint">${AUTO_POOL_INTRO}</p>
        ${runtimes.length
          ? runtimes.map((runtime) => runtimeTemplate(state, runtime))
          : unavailableTemplate(state)}
        ${stale
          ? html`<p class="settings-dialog__hint" data-auto-pool-stale>
              ${AUTO_POOL_STALE_LINE}
            </p>`
          : ''}
        <div class="settings-timing__foot">
          <button
            type="button"
            class="op-btn op-btn--primary"
            data-auto-pool-save
            ?disabled=${!draft || busy || !runtimes.length}
            @click=${() => void onSave()}
          >
            저장
          </button>
          <button
            type="button"
            class="op-btn"
            data-auto-pool-cancel
            ?disabled=${!draft || busy}
            @click=${onCancel}
          >
            취소
          </button>
        </div>
        ${error
          ? html`<p class="settings-chips__error" data-auto-pool-error>
              ${error}
            </p>`
          : ''}
      </section>`,
      host
    );
  }

  return {
    render: doRender,
    hasDraft: () => draft !== null,
    destroy() {
      for (const unsubscribe of unsubscribers.splice(0)) {
        unsubscribe();
      }
    }
  };
}
