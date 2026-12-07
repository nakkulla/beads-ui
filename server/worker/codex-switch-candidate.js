/**
 * The Codex automatic-switch candidate rule (UI-9y1k §4.2).
 *
 * One pure function decides which allowed Codex account a usage-limited run
 * moves to, so the Worker's reactive switch and the session-facing
 * `POST /api/codex/switch-candidate` can never disagree:
 *
 * 1. Keep allowed, usable accounts that are neither held nor excluded.
 *    Within each tier, use the configured list or weekly usage order.
 * 2. Window pass: the first account whose every reported window is under
 *    its window limit (and for a preemptive move, its period threshold) →
 *    `credit_mode: false`. Free headroom is always used before paid credits.
 * 3. Credit pass, reactive selection only: the first account in the same order
 *    whose OWN credit permission is on, that has credits (`unlimited` or a
 *    positive balance), and whose consumption today is under its daily cap
 *    (no cap for `unlimited`) → `credit_mode: true`. A preemptive move happens
 *    before any limit, so it never lands on a credit account.
 *
 * The cap only stops the NEXT selection; a run already on that account keeps
 * going (§4.7).
 *
 * @typedef {import('./account-catalog.js').Account} Account
 * @typedef {import('../limit-policy-settings.js').SwitchPreferences} SwitchPreferences
 * @typedef {{ allow_credits: boolean, daily_cap: number }} CreditSetting
 * @typedef {{ settingsOf: (key: string) => CreditSetting, consumedToday: (key: string) => number }} CreditLedger
 * @typedef {'no_candidate'|'credit_cap_reached'|'credits_disabled'|'catalog_unavailable'} NoCandidateReason
 * @typedef {{ decision: 'switch', key: string, number: number|null, credit_mode: boolean, reason: 'window'|'credits' }
 *   | { decision: 'none', reason: NoCandidateReason }} CodexSwitchDecision
 */
import {
  orderSwitchCandidates,
  reachesSwitchThreshold
} from './usage-switch-policy.js';

/**
 * A window at or above this percentage has hit its limit, so an account
 * showing it cannot receive a switch (UI-d9c1).
 */
export const WINDOW_LIMIT_PCT = 100;

/**
 * Whether every reported window has headroom. An account with no window has
 * no evidence of headroom.
 *
 * @param {Account} account
 * @param {Partial<SwitchPreferences>} [policy]
 * @returns {boolean}
 */
export function windowsHaveRoom(account, policy) {
  const windows = Array.isArray(account.windows) ? account.windows : [];
  if (windows.length === 0) {
    return false;
  }
  return windows.every((window) => {
    if (typeof window?.pct !== 'number') {
      return false;
    }
    return (
      Number.isFinite(window.pct) &&
      !reachesSwitchThreshold(window, policy, WINDOW_LIMIT_PCT)
    );
  });
}

/**
 * The workspace half of a `<user>::<workspace>` account key, or null.
 *
 * @param {string|null|undefined} key
 * @returns {string|null}
 */
export function workspaceIdOf(key) {
  if (typeof key !== 'string') {
    return null;
  }
  const at = key.indexOf('::');
  if (at < 0) {
    return null;
  }
  const workspace = key.slice(at + 2);
  return workspace.length > 0 ? workspace : null;
}

/**
 * Whether an account still holds credits it could spend.
 *
 * @param {Account} account
 * @returns {boolean}
 */
function hasSpendableCredits(account) {
  const credits = account.credits;
  if (!credits || credits.has_credits !== true) {
    return false;
  }
  return (
    credits.unlimited === true ||
    (typeof credits.balance === 'number' && credits.balance > 0)
  );
}

/**
 * Choose the Codex account a usage-limited run moves to.
 *
 * @param {Object} input
 * @param {Account[]} input.accounts - Catalog rows (status, windows, credits).
 * @param {string[]} input.allowed - The policy allow list, in the user's order.
 * @param {string|null} input.current_account - The account being left.
 * @param {Iterable<string>} [input.held_accounts] - Accounts under a usage hold.
 * @param {Iterable<string>} [input.excluded_accounts] - Accounts already tried.
 * @param {boolean} [input.exclude_same_workspace] - On a workspace-wide credit
 * limit, drop accounts sharing the current account's workspace id from the
 * credit pass only: windows are per account, the credit balance is shared.
 * @param {Partial<SwitchPreferences>} [input.policy] - Candidate order and preemptive thresholds.
 * @param {'reactive'|'preempt'|'balance'} [input.kind] - `preempt` never uses credits.
 * @param {CreditLedger|null} [input.credit] - Credit settings and today's
 * consumption; absent means every account's credits are off.
 * @returns {CodexSwitchDecision}
 */
export function selectCodexSwitchCandidate(input) {
  const allowed = Array.isArray(input.allowed) ? input.allowed : [];
  const held = new Set(input.held_accounts || []);
  const excluded = new Set(input.excluded_accounts || []);
  const current_workspace = input.exclude_same_workspace
    ? workspaceIdOf(input.current_account)
    : null;
  /** @type {Map<string, Account>} */
  const by_key = new Map();
  for (const account of Array.isArray(input.accounts) ? input.accounts : []) {
    if (
      account &&
      typeof account.key === 'string' &&
      !by_key.has(account.key)
    ) {
      by_key.set(account.key, account);
    }
  }
  /** @type {Account[]} */
  const eligible = [];
  for (const key of allowed) {
    const account = by_key.get(key);
    if (
      !account ||
      account.status !== 'ok' ||
      key === input.current_account ||
      held.has(key) ||
      excluded.has(key) ||
      eligible.includes(account)
    ) {
      continue;
    }
    eligible.push(account);
  }
  const ordered = orderSwitchCandidates(
    eligible,
    allowed,
    input.policy?.candidate_order,
    (account) => account.key,
    (account) => account.windows
  );
  const windowed = ordered.find((account) =>
    windowsHaveRoom(
      account,
      input.kind === 'preempt' || input.kind === 'balance'
        ? input.policy
        : undefined
    )
  );
  if (windowed) {
    return {
      decision: 'switch',
      key: windowed.key,
      number: typeof windowed.number === 'number' ? windowed.number : null,
      credit_mode: false,
      reason: 'window'
    };
  }
  if (input.kind === 'preempt') {
    return { decision: 'none', reason: 'no_candidate' };
  }
  let capped = false;
  let disabled = false;
  for (const account of ordered) {
    if (
      (current_workspace !== null &&
        workspaceIdOf(account.key) === current_workspace) ||
      !hasSpendableCredits(account)
    ) {
      continue;
    }
    const setting = input.credit?.settingsOf(account.key) ?? null;
    if (!setting || setting.allow_credits !== true) {
      disabled = true;
      continue;
    }
    const unlimited = account.credits?.unlimited === true;
    if (
      !unlimited &&
      /** @type {CreditLedger} */ (input.credit).consumedToday(account.key) >=
        setting.daily_cap
    ) {
      capped = true;
      continue;
    }
    return {
      decision: 'switch',
      key: account.key,
      number: typeof account.number === 'number' ? account.number : null,
      credit_mode: true,
      reason: 'credits'
    };
  }
  if (capped) {
    return { decision: 'none', reason: 'credit_cap_reached' };
  }
  if (disabled) {
    return { decision: 'none', reason: 'credits_disabled' };
  }
  return { decision: 'none', reason: 'no_candidate' };
}
