/**
 * The machine-local exec account catalog (UI-nu43 §4.1).
 *
 * Accounts belong to the server machine, not to a repo: every repo on the same
 * server accepts the same keys. The execution pane and the bulk pane both read
 * the catalog through this module so their selects name accounts the same way.
 */
import { claudeLabel, codexLabel } from '../detail-panel/exec-accounts.js';

export { claudeLabel, codexLabel };

/**
 * @typedef {{ accounts: any[], active: any, switch_supported?: boolean, list_available?: boolean }} AccountProviderCatalog
 * @typedef {{ claude: AccountProviderCatalog|null, codex: AccountProviderCatalog|null, agy: AccountProviderCatalog|null }} AccountCatalog
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * One provider's selectable rows. Same acceptance as the issue detail panel:
 * the server owns the full row contract, this boundary needs only the stable
 * key and the visible email. Any failure reads as `null` (list unavailable).
 *
 * @param {string} endpoint
 * @returns {Promise<AccountProviderCatalog|null>}
 */
export async function fetchAccountProvider(endpoint) {
  try {
    const response = await fetch(endpoint);
    if (!response.ok) {
      return null;
    }
    const payload = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.accounts)) {
      return null;
    }
    const accounts = payload.accounts.filter(
      (/** @type {unknown} */ row) =>
        isRecord(row) &&
        typeof row.key === 'string' &&
        row.key.length > 0 &&
        typeof row.email === 'string' &&
        row.email.length > 0
    );
    return {
      accounts,
      ...(endpoint === '/api/agy-usage' && payload.capabilities
        ? {
            switch_supported: payload.capabilities.switch === true,
            list_available: payload.list_available !== false
          }
        : {}),
      active:
        accounts.find((/** @type {any} */ row) => row.active === true) || null
    };
  } catch {
    return null;
  }
}

/**
 * Read every provider's account list in parallel.
 *
 * @param {(partial: AccountCatalog) => void} [onProvider]
 * @returns {Promise<AccountCatalog>}
 */
export async function loadAccountCatalog(onProvider) {
  /** @type {AccountCatalog} */
  const catalog = { claude: null, codex: null, agy: null };
  const providers = /** @type {const} */ (['claude', 'codex', 'agy']);
  await Promise.all(
    providers.map(async (provider) => {
      catalog[provider] = await fetchAccountProvider(`/api/${provider}-usage`);
      onProvider?.({ ...catalog });
    })
  );
  return catalog;
}

/**
 * @template {{ agy?: { accounts: any[] }|null }} T
 * @param {T} catalog
 */
export function policyAccountCatalog(catalog) {
  const agy = catalog.agy;
  return {
    ...catalog,
    agy: agy
      ? {
          ...agy,
          accounts: agy.accounts
            .filter((row) => typeof row.policy_email === 'string')
            .map((row) => ({
              ...row,
              key: row.policy_email,
              isolated: row.isolated === true
            }))
        }
      : null
  };
}

/**
 * Name one catalog row's usage windows so an account is picked with the same
 * numbers the top usage meter and the switch decision read (UI-e1ta §6.1). A
 * row with no `windows`, or a window whose `pct` is not a number, loses only
 * the percentage — the account line itself stays (fail-quiet).
 *
 * @param {any} row
 * @returns {string}
 */
export function usageWindowSuffix(row) {
  const windows = Array.isArray(row?.windows) ? row.windows : [];
  const parts = windows
    .filter(
      (/** @type {any} */ window) =>
        isRecord(window) &&
        typeof window.key === 'string' &&
        window.key.length > 0 &&
        typeof window.pct === 'number' &&
        Number.isFinite(window.pct)
    )
    .map(
      (/** @type {any} */ window) => `${window.key} ${Math.round(window.pct)}%`
    );
  return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
}

/**
 * The label a catalog row shows in an account select. Both settings windows
 * call this one formatter, so the bulk window and the single-repo window name
 * an account — and its usage — identically (§6.1).
 *
 * An agy slot is named by its signed-in account.
 *
 * @param {'claude'|'codex'|'agy'} provider_key
 * @param {any} row
 * @returns {string}
 */
export function accountRowLabel(provider_key, row) {
  const base =
    provider_key === 'claude'
      ? claudeLabel(row)
      : provider_key === 'agy'
        ? String(row.email)
        : codexLabel(row);
  const readiness =
    provider_key === 'agy' && row.isolated === false ? ' · 재로그인 필요' : '';
  return `${base}${usageWindowSuffix(row)}${readiness}`;
}

/**
 * The "no repo default" option label: what that choice falls through to, which
 * is the machine's current login.
 *
 * @param {AccountProviderCatalog|null} provider
 * @returns {string}
 */
export function accountDefaultLabel(provider) {
  const active = provider ? provider.active : null;
  if (!isRecord(active)) {
    return '비움 — 활성 계정 따름 (지금 확인 불가)';
  }
  return `비움 — 활성 계정 따름 (지금 ${active.email})`;
}
