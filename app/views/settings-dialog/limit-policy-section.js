/**
 * The settings dialog `활성 계정` tab's active-login auto-switch groups (UI-giog §4.5,
 * UI-32oq §4.1).
 *
 * One group per runner, rows in this order: `자동 전환` (`켬 / 끔`) with its
 * one-line guidance, `default 계정` (the account a departure starts from and a
 * return goes back to; it need not be a target), then `전환 허용 계정` and
 * `선제 전환` drawn by the same editor as the repo `계정` tab, without its
 * mode row. While the switch is off the editor rows are dimmed but stay
 * editable. None of these values reaches a repo's Worker.
 *
 * Values come from the `limit-policy-settings` channel and are written with
 * one `limit-policy-settings-set` per click (revision CAS; a conflict adopts
 * the latest snapshot and re-sends the same patch once, since a patch merges).
 *
 * @typedef {import('lit-html').TemplateResult} TemplateResult
 * @typedef {import('../../data/limit-policy-settings-store.js').LimitPolicySettingsState} LimitPolicySettingsState
 * @typedef {'claude'|'codex'|'agy'} LimitRunner
 * @typedef {{ accounts: any[], switch_supported?:boolean, list_available?:boolean }} Provider
 * @typedef {{claude:Provider|null,codex:Provider|null,agy?:Provider|null}} Catalog
 */
import { html, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import {
  isLimitPolicySnapshot,
  limitPolicyStateOf
} from '../../data/limit-policy-settings-store.js';
import { errorText } from '../../utils/error-text.js';
import { accountRowLabel, loadAccountCatalog } from './account-catalog.js';
import { createLimitPolicyEditor } from './limit-policy-editor.js';

/** The guidance line under each `자동 전환` row. */
export const ACTIVE_SWITCH_GUIDE =
  '켜면 활성 로그인이 기준에 닿을 때 아래 계정으로 옮기고, default 계정에서 떠났으면 default가 리셋된 뒤 돌아옵니다 · 저장소 Worker는 각 저장소의 한도 대응을 따릅니다';

/** Select value for an unset default account. */
const NO_DEFAULT = '';

/** @type {Record<string, string>} */
const BALANCE_REASONS = {
  lower_weekly_usage: '주간 사용률이 낮은 계정을 선택했습니다',
  reuse: '대기시간 안에 직전 계정을 다시 사용했습니다',
  active_usage_unknown: '현재 계정의 주간 사용률 확인을 기다립니다',
  active_not_allowed: '현재 계정이 기본 계정이나 허용 목록에 없습니다',
  occupied:
    '실행 중이거나 시작을 기다리는 세션이 있어 현재 로그인을 유지했습니다',
  held: '실행 보류가 있어 현재 로그인을 유지했습니다',
  cooldown: '재이동 대기시간이 남았습니다',
  small_delta: '후보와의 주간 사용률 차이가 기준에 못 미칩니다',
  no_candidate: '사용 가능한 후보 계정이 없습니다',
  isolation_unavailable: '인증이 분리된 후보를 준비할 수 없습니다',
  switch_failed: '계정 변경에 실패했습니다',
  model_unknown: '같은 모델 계열의 사용량을 확인할 수 없습니다'
};

/** @type {ReadonlyArray<[LimitRunner, string]>} */
const RUNNERS = [
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['agy', 'agy']
];

/**
 * Mount the groups into `host`.
 *
 * @param {HTMLElement} host
 * @param {{
 *   transport: (type: any, payload?: unknown) => Promise<any>,
 *   limitPolicySettingsStore?: { get: () => LimitPolicySettingsState|null, set?: (state: LimitPolicySettingsState|null) => void, subscribe?: (fn: () => void) => () => void },
 *   loadCatalog?: () => Promise<Catalog>,
 *   toast?: (message: string, kind?: string) => void
 * }} options
 * @returns {{ render: () => void, destroy: () => void }}
 */
export function createLimitPolicySection(host, options) {
  let destroyed = false;
  /** @type {Catalog} */
  let catalog = { claude: null, codex: null };
  /** One write at a time, in click order, across both runners. */
  /** @type {Promise<void>} */
  let save_chain = Promise.resolve();
  /** @type {(() => void)|null} */
  let unsubscribe = null;

  if (options.limitPolicySettingsStore?.subscribe) {
    unsubscribe = options.limitPolicySettingsStore.subscribe(() => doRender());
  }

  /** @returns {LimitPolicySettingsState|null} */
  function snapshot() {
    const state = options.limitPolicySettingsStore?.get() ?? null;
    return isLimitPolicySnapshot(state) ? state : null;
  }

  /**
   * Adopt a server snapshot into the shared store.
   *
   * @param {unknown} next
   */
  function adopt(next) {
    if (isLimitPolicySnapshot(next)) {
      options.limitPolicySettingsStore?.set?.(limitPolicyStateOf(next));
    }
  }

  /**
   * Send one runner patch against the current revision, re-sending once on a
   * conflict.
   *
   * @param {LimitRunner} runner
   * @param {Record<string, unknown>} patch
   */
  async function send(runner, patch) {
    for (let round = 0; round < 2; round += 1) {
      const state = snapshot();
      if (!state) {
        return;
      }
      const res = await options.transport('limit-policy-settings-set', {
        expected_revision: state.revision,
        runners: { [runner]: patch }
      });
      adopt(res?.snapshot);
      if (res?.ok !== false) {
        return;
      }
      if (res.code !== 'conflict') {
        options.toast?.(
          `한도 대응 저장 실패: ${res.message ?? res.code}`,
          'error'
        );
        return;
      }
    }
    options.toast?.('한도 대응 저장 실패: 다른 곳과 충돌했습니다', 'error');
  }

  /**
   * Queue one runner patch behind the writes already in flight.
   *
   * @param {LimitRunner} runner
   * @param {Record<string, unknown>} patch
   * @returns {Promise<void>}
   */
  function save(runner, patch) {
    save_chain = save_chain.then(async () => {
      try {
        await send(runner, patch);
      } catch (err) {
        adopt(/** @type {any} */ (err)?.details?.snapshot);
        options.toast?.(`한도 대응 저장 실패: ${errorText(err)}`, 'error');
      }
      doRender();
    });
    return save_chain;
  }

  const editor = createLimitPolicyEditor({
    policyOf: (/** @type {LimitRunner} */ runner) =>
      snapshot()?.runners[runner] ?? null,
    save,
    catalogOf: (runner) =>
      runner === 'agy' && catalog.agy?.list_available === false
        ? null
        : (catalog[runner] ?? null),
    render: () => doRender()
  });

  /**
   * @param {LimitRunner} runner
   * @param {boolean} on
   */
  function onAutoSwitchChange(runner, on) {
    if (snapshot()?.runners[runner]?.auto_switch === on) {
      return;
    }
    void save(runner, { auto_switch: on });
  }

  /**
   * @param {LimitRunner} runner
   * @param {string} value - A catalog key, or `NO_DEFAULT`.
   */
  function onDefaultChange(runner, value) {
    const next = value === NO_DEFAULT ? null : value;
    if ((snapshot()?.runners[runner]?.default_account ?? null) === next) {
      return;
    }
    void save(runner, { default_account: next });
  }

  /**
   * The `default 계정` select: unset, then every catalog account, then a
   * stored default the catalog no longer lists.
   *
   * @param {LimitRunner} runner
   * @param {string} label
   * @param {string|null} current
   * @returns {TemplateResult}
   */
  function defaultSelect(runner, label, current) {
    const rows = catalog[runner]?.accounts ?? [];
    const suffix =
      runner === 'agy' && (!catalog.agy || catalog.agy.list_available === false)
        ? '목록 확인 불가'
        : '목록에 없음';
    const listed = rows.some((/** @type {any} */ row) => row.key === current);
    return html`<select
      class="ui-select ui-select--bare"
      aria-label=${`${label} default 계정`}
      data-limit-default=${runner}
      .value=${live(current ?? NO_DEFAULT)}
      @change=${(/** @type {Event} */ ev) =>
        onDefaultChange(
          runner,
          String(/** @type {HTMLSelectElement} */ (ev.target).value)
        )}
    >
      <option value=${NO_DEFAULT} ?selected=${current === null}>비움</option>
      ${rows.map(
        (/** @type {any} */ row) =>
          html`<option value=${row.key} ?selected=${row.key === current}>
            ${accountRowLabel(runner, row)}
          </option>`
      )}
      ${current !== null && !listed
        ? html`<option value=${current} selected>
            ${`${current} (${suffix})`}
          </option>`
        : ''}
    </select>`;
  }

  /**
   * @param {LimitRunner} runner
   * @param {string} label
   * @param {'balance_min_delta_pct'|'balance_cooldown_minutes'} field
   * @param {number} value
   * @param {number} max
   */
  function balanceNumber(runner, label, field, value, max) {
    return html`<label class="settings-dialog__row">
      <span class="settings-dialog__row-label">${label}</span>
      <span class="settings-dialog__controls">
        <input
          class="ui-input"
          type="number"
          min="0"
          max=${max}
          step="1"
          .value=${live(String(value))}
          @change=${(/** @type {Event} */ ev) => {
            const input = /** @type {HTMLInputElement} */ (ev.target);
            const next = input.valueAsNumber;
            if (!Number.isInteger(next) || !input.checkValidity()) {
              input.value = String(value);
              return;
            }
            if (next !== value) {
              void save(runner, { [field]: next });
            }
          }}
        />
      </span>
    </label>`;
  }

  /**
   * @param {LimitPolicySettingsState} state
   * @param {LimitRunner} runner
   * @param {string} label
   * @returns {TemplateResult}
   */
  function runnerGroup(state, runner, label) {
    const entry = state.runners[runner];
    if (!entry) {
      return html``;
    }
    const agy_error =
      runner !== 'agy'
        ? ''
        : !catalog.agy || catalog.agy.list_available === false
          ? '계정 목록을 불러올 수 없습니다'
          : catalog.agy.switch_supported !== true
            ? '이 agy-auth는 계정 전환을 지원하지 않습니다'
            : '';
    const on = entry.auto_switch === true;
    const balancing = entry.balance_enabled === true;
    const balance_status = state.balance_status?.[runner];
    const last_selection = balance_status?.last_selection;
    const reason = balance_status?.decision?.reason;
    /** @type {Array<[boolean, string]>} */
    const choices = [
      [true, '켬'],
      [false, '끔']
    ];
    const content = html`<section
      class="settings-dialog__group"
      data-limit-global=${runner}
    >
      <div class="settings-dialog__group-title">${label} 활성 로그인</div>
      <div class="settings-dialog__row" data-limit-auto-row=${runner}>
        <span class="settings-dialog__row-label">자동 전환</span>
        <span class="settings-dialog__controls">
          <span
            class="settings-dialog__seg"
            role="group"
            aria-label=${`${label} 활성 계정 자동 전환`}
            data-limit-auto-runner=${runner}
          >
            ${choices.map(
              ([value, text]) =>
                html`<button
                  type="button"
                  class=${on === value ? 'op-btn is-active' : 'op-btn'}
                  data-limit-auto=${value ? 'on' : 'off'}
                  aria-pressed=${String(on === value)}
                  @click=${() => onAutoSwitchChange(runner, value)}
                >
                  ${text}
                </button>`
            )}
          </span>
        </span>
      </div>
      <p class="settings-dialog__hint-block" data-limit-auto-guide=${runner}>
        ${balancing && on
          ? '유휴 상태에서 주간 사용률을 확인해 계정을 고릅니다. 균형 모드가 켜져 있는 동안 기본 계정으로 자동 복귀하지 않습니다.'
          : runner === 'agy'
            ? '후보 계정을 한 번 활성화해 모델 목록을 확인하세요. 요청 모델이 확인된 계정으로만 전환합니다.'
            : ACTIVE_SWITCH_GUIDE}
        ${agy_error}
      </p>
      <div class="settings-dialog__row" data-limit-default-row=${runner}>
        <span class="settings-dialog__row-label">default 계정</span>
        <span class="settings-dialog__controls">
          ${defaultSelect(runner, label, entry.default_account ?? null)}
        </span>
      </div>
      ${editor.template(runner, label, { mode_label: null, dim: !on })}
    </section>`;
    const activation =
      runner === 'agy'
        ? html`<fieldset
            style="display:contents"
            ?disabled=${Boolean(agy_error)}
          >
            ${content}
          </fieldset>`
        : content;
    return html`${activation}
      <section
        class="settings-dialog__block"
        data-limit-balance-settings=${runner}
      >
        <div class="settings-dialog__block-title">${label} 계정 균형</div>
        <label class="settings-dialog__row" data-limit-balance=${runner}>
          <span class="settings-dialog__row-label">균형 모드</span>
          <span class="settings-dialog__controls">
            <input
              type="checkbox"
              .checked=${live(balancing)}
              @change=${(/** @type {Event} */ ev) =>
                save(runner, {
                  balance_enabled: /** @type {HTMLInputElement} */ (ev.target)
                    .checked
                })}
            />
          </span>
        </label>
        ${balanceNumber(
          runner,
          '최소 주간 차이 (%p)',
          'balance_min_delta_pct',
          entry.balance_min_delta_pct ?? 5,
          100
        )}
        ${balanceNumber(
          runner,
          '재이동 대기시간 (분)',
          'balance_cooldown_minutes',
          entry.balance_cooldown_minutes ?? 10,
          1440
        )}
        ${balancing &&
        on &&
        (last_selection || (reason && BALANCE_REASONS[reason]))
          ? html`<p
              class="settings-dialog__hint-block"
              data-limit-balance-status=${runner}
            >
              ${reason ? BALANCE_REASONS[reason] : ''}
              ${last_selection
                ? `마지막 선택 ${last_selection.account} · ${new Date(last_selection.at).toLocaleString()}`
                : ''}
            </p>`
          : ''}
      </section>`;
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
    render(
      html`<div data-group="limit-policy">
        ${RUNNERS.map(([runner, label]) => runnerGroup(state, runner, label))}
      </div>`,
      host
    );
  }

  void (options.loadCatalog ?? loadAccountCatalog)()
    .catch(() => ({ claude: null, codex: null, agy: null }))
    .then((loaded) => {
      if (destroyed) {
        return;
      }
      const agy = loaded.agy;
      catalog = {
        ...loaded,
        agy: agy
          ? {
              ...agy,
              accounts: agy.accounts
                .filter((row) => typeof row.policy_email === 'string')
                .map((row) => ({ ...row, key: row.policy_email }))
            }
          : null
      };
      doRender();
    });

  return {
    render: doRender,
    destroy() {
      destroyed = true;
      unsubscribe?.();
      unsubscribe = null;
    }
  };
}
