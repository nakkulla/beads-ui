/**
 * The active-login status lines of the settings dialog (UI-32oq §4.4).
 *
 * - `활성 계정` tab: one line per runner naming the current login and, while a
 *   departure record stands, when the default comes back, then the note that
 *   repos without a pinned account run their Workers on this login too.
 * - `계정` tab: the same facts on one line with a link to the `활성 계정` tab,
 *   and per runner the warning a waiting repo needs when its empty pin follows
 *   the active-login auto switch.
 * - The agy line shows the usage catalog's active row, including an unsaved
 *   login. The settings editor separately selects verified saved emails.
 *
 * Every account name goes through `accountDisplayName`. Both summaries share
 * the return wording with the usage meter.
 *
 * @typedef {import('lit-html').TemplateResult} TemplateResult
 * @typedef {'claude'|'codex'} LoginRunner
 * @typedef {{ accounts: any[], active: any }|null} ProviderCatalog
 * @typedef {{ claude: ProviderCatalog, codex: ProviderCatalog, agy?: ProviderCatalog }} LoginCatalog
 * @typedef {import('../../data/limit-policy-settings-store.js').LimitPolicySettingsState} LimitPolicySettingsState
 */
import { html, render } from 'lit-html';
import {
  departureStateOf,
  departuresOf,
  isLimitPolicySnapshot
} from '../../data/limit-policy-settings-store.js';
import { accountDisplayName } from '../../utils/account-display-name.js';
import { activeLoginReturnStatus } from '../../utils/active-login-return.js';
import { accountRowLabel, loadAccountCatalog } from './account-catalog.js';

/** @type {ReadonlyArray<[LoginRunner, string]>} */
export const LOGIN_RUNNERS = [
  ['claude', 'Claude'],
  ['codex', 'Codex']
];

/** The note under the `활성 계정` tab's status lines. */
export const WORKER_LOGIN_NOTE =
  '저장소 default 계정이 없는 저장소의 Worker도 이 로그인을 씁니다.';

/** The `계정` tab warning for a waiting repo with an empty pin. */
export const PINNED_EMPTY_WARNING =
  '자동 전환 끔인데 default가 비어 있어 활성 계정 자동 전환을 따라갑니다. 지키려면 default 계정을 고르세요.';

/** What a line says when the account list cannot name the login. */
const UNKNOWN_LOGIN = '확인 불가';

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The current login's display name, or `확인 불가` when the list is missing
 * or marks no row active.
 *
 * @param {ProviderCatalog} provider
 * @returns {string}
 */
export function activeLoginName(provider) {
  const active = provider ? provider.active : null;
  if (!isRecord(active) || typeof active.key !== 'string') {
    return UNKNOWN_LOGIN;
  }
  return accountDisplayName(provider?.accounts, active.key, active.email);
}

/**
 * @param {ProviderCatalog} provider
 * @param {LimitPolicySettingsState|null} state
 * @param {LoginRunner} runner
 * @returns {string}
 */
function returnStatusText(provider, state, runner) {
  if (!provider || !state) {
    return '';
  }
  const active = provider.accounts.filter((row) => row.active === true);
  const entry = state.runners[runner];
  const default_key = entry?.default_account;
  const status = activeLoginReturnStatus(
    entry ?? null,
    departureStateOf(state, runner),
    active.length === 1 ? active[0].key : null,
    default_key ? accountDisplayName(provider.accounts, default_key) : ''
  );
  return 'text' in status ? status.text : '';
}

/**
 * @param {string} label - The runner's display name (`Claude`, `Codex`).
 * @param {ProviderCatalog} provider
 * @param {LimitPolicySettingsState|null} state
 * @param {LoginRunner} [runner]
 * @returns {string}
 */
export function runnerStatusText(label, provider, state, runner) {
  const head = `${label} 활성 로그인 ${activeLoginName(provider)}`;
  const hint = runner ? returnStatusText(provider, state, runner) : '';
  return hint ? `${head} · ${hint}` : head;
}

/** The agy line's label. */
const AGY_LABEL = 'agy';

/**
 * Whether the catalog carries an agy entry at all (null still counts: the
 * list was asked for and could not be read).
 *
 * @param {LoginCatalog} catalog
 * @returns {catalog is LoginCatalog & { agy: ProviderCatalog }}
 */
function hasAgyEntry(catalog) {
  return catalog.agy !== undefined;
}

/**
 * The `계정` tab's one status line: every runner's current login, each with
 * its return hint in parentheses while a record stands.
 *
 * @param {LoginCatalog} catalog
 * @param {LimitPolicySettingsState|null} state
 * @returns {string}
 */
export function accountTabStatusText(catalog, state) {
  const parts = LOGIN_RUNNERS.map(([runner, label]) => {
    const provider = catalog[runner];
    const hint = returnStatusText(provider, state, runner);
    const name = `${label} ${activeLoginName(provider)}`;
    return hint ? `${name} (${hint})` : name;
  });
  if (hasAgyEntry(catalog)) {
    parts.push(`${AGY_LABEL} ${activeLoginName(catalog.agy)}`);
  }
  return `활성 로그인: ${parts.join(' · ')}`;
}

/**
 * Whether a repo's `계정` tab warns for one runner: the repo waits, its pin
 * for that runner is empty, and that runner's active-login auto switch is
 * on. Nothing is locked either way.
 *
 * @param {{ mode: 'wait'|'switch', pinned: string, auto_switch: boolean }} input
 * @returns {boolean}
 */
export function warnsPinnedEmpty(input) {
  return (
    input.mode === 'wait' &&
    input.pinned.length === 0 &&
    input.auto_switch === true
  );
}

/**
 * A key that changes whenever a departure record does, so a view can re-read
 * the account list once the login it names has moved.
 *
 * @param {unknown} state
 * @returns {string}
 */
export function departureSignature(state) {
  return JSON.stringify(departuresOf(state));
}

/**
 * Mount the `활성 계정` tab's status lines into `host`. The account list is
 * read on mount and again whenever a departure record changes, since a record
 * appearing or ending is exactly when the active login moved.
 *
 * @param {HTMLElement} host
 * @param {{
 *   limitPolicySettingsStore?: { get: () => LimitPolicySettingsState|null, subscribe?: (fn: () => void) => () => void },
 *   credits?: (rows: any[]) => TemplateResult|string,
 *   loadCatalog?: () => Promise<LoginCatalog>
 * }} options
 * @returns {{ render: () => void, destroy: () => void }}
 */
export function createActiveLoginStatus(host, options) {
  let destroyed = false;
  /** @type {LoginCatalog} */
  let catalog = { claude: null, codex: null };
  let catalog_read = false;
  let catalog_loading = false;
  let catalog_generation = 0;
  let last_signature = departureSignature(snapshot());
  /** @type {(() => void)|null} */
  let unsubscribe = null;

  /** @returns {LimitPolicySettingsState|null} */
  function snapshot() {
    const state = options.limitPolicySettingsStore?.get() ?? null;
    return isLimitPolicySnapshot(state) ? state : null;
  }

  function reloadCatalog() {
    const generation = ++catalog_generation;
    catalog_loading = true;
    /** @param {LoginCatalog} loaded */
    const publish = (loaded) => {
      if (destroyed || generation !== catalog_generation) {
        return;
      }
      catalog = loaded;
      catalog_read = true;
      catalog_loading = false;
      doRender();
    };
    const loading = options.loadCatalog
      ? options.loadCatalog()
      : loadAccountCatalog(publish);
    void loading.then(publish);
  }

  function onStoreChange() {
    const signature = departureSignature(snapshot());
    if (signature !== last_signature) {
      last_signature = signature;
      reloadCatalog();
    }
    doRender();
  }

  function doRender() {
    if (destroyed) {
      return;
    }
    if (!catalog_read && snapshot() === null) {
      render(html``, host);
      return;
    }
    const state = catalog_read && !catalog_loading ? snapshot() : null;
    render(
      html`<div data-active-login-status aria-live="polite">
        ${LOGIN_RUNNERS.map(
          ([runner, label]) =>
            html`<p
              class="settings-dialog__hint-block settings-dialog__login-line"
              data-active-login-line=${runner}
            >
              ${runnerStatusText(label, catalog[runner], state, runner)}
            </p>`
        )}
        ${hasAgyEntry(catalog)
          ? html`<p
              class="settings-dialog__hint-block settings-dialog__login-line"
              data-active-login-line=${AGY_LABEL}
            >
              ${runnerStatusText(AGY_LABEL, catalog.agy, null)}
            </p>`
          : ''}
        <p class="settings-dialog__hint-block" data-active-login-note>
          ${WORKER_LOGIN_NOTE}
        </p>
        ${options.credits
          ? html` <section class="settings-dialog__group">
              <div class="settings-dialog__group-title">
                기기 계정 · 사용량과 비용
              </div>
              ${[
                ...LOGIN_RUNNERS,
                /** @type {const} */ (['agy', AGY_LABEL])
              ].map(([runner, label]) =>
                catalog[runner]?.accounts.map(
                  (row) =>
                    html`<p>${label} · ${accountRowLabel(runner, row)}</p>`
                )
              )}
              <p>
                크레딧 사용을 허용하면 모든 저장소의 실행에 추가 비용이 발생할
                수 있습니다.
              </p>
              ${options.credits(catalog.codex?.accounts || [])}
            </section>`
          : ''}
      </div>`,
      host
    );
  }

  if (options.limitPolicySettingsStore?.subscribe) {
    unsubscribe = options.limitPolicySettingsStore.subscribe(onStoreChange);
  }
  reloadCatalog();

  return {
    render: doRender,
    destroy() {
      destroyed = true;
      unsubscribe?.();
      unsubscribe = null;
      render(html``, host);
    }
  };
}
