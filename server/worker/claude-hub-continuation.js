import { windowsHaveRoom } from './codex-switch-candidate.js';
import { isOrdinaryImplementationAttempt } from './instructions-restart.js';
import { providerTargetScope } from './provider-holds.js';

export const EARLY_PROVIDER_WAIT = 'early_provider_wait';
export const HUB_ACCOUNT_HANDOFF = 'hub_account_handoff';
export const STORED_LOGIN_REFUSED = 'stored_login_refused';

/** @param {unknown} detail */
export function isProviderUsageLimitDetail(detail) {
  return detail === 'usage_limit' || detail === EARLY_PROVIDER_WAIT;
}

/** @param {unknown} cause */
export function isProviderUsageLimitCause(cause) {
  const prefix = 'provider_outage:';
  return (
    typeof cause === 'string' &&
    cause.startsWith(prefix) &&
    isProviderUsageLimitDetail(cause.slice(prefix.length))
  );
}

/**
 * @typedef {NonNullable<ReturnType<typeof import('./runner/provider-outage.js').hubProviderLimit>>} HubProviderLimit
 * @typedef {{ kind: 'provider', limit: HubProviderLimit|null, account: string|null }} ProviderContinuation
 * @typedef {{ kind: 'manual', account: string, instructions?: string }} ManualContinuation
 * @typedef {{ kind: 'account_refusal', at: number }} AccountRefusalContinuation
 * @typedef {ProviderContinuation|ManualContinuation|AccountRefusalContinuation} HubContinuation
 */

/** @param {any} attempt */
export function automaticImplementationHub(attempt) {
  return (
    attempt?.transport === 'hub' &&
    attempt.exec !== 'session' &&
    !attempt.verify_repair &&
    isOrdinaryImplementationAttempt(attempt)
  );
}

/** @param {any} attempt */
export function canChooseClaudeHubAccount(attempt) {
  return (
    automaticImplementationHub(attempt) &&
    attempt.runner === 'claude' &&
    attempt.status === 'running' &&
    attempt.hub_phase === 'live' &&
    typeof attempt.session_id === 'string' &&
    !!attempt.session_id &&
    typeof attempt.result_unconfirmed_since === 'number' &&
    !attempt.withdrawn &&
    !attempt.control &&
    !attempt.hub_close_intent
  );
}

/**
 * Judge manual targets against the same account window and hold evidence as
 * the reactive switch. The person's choice does not depend on switch mode.
 *
 * @param {any} attempt
 * @param {any[]} accounts
 * @param {{targets?: {kind:string, detail?:string, account:string|null}[]}} [hold]
 */
export function claudeHubHandoffAccounts(attempt, accounts, hold) {
  const held = new Set(hold?.targets?.map((target) => target.account));
  if (
    hold?.targets?.some((target) => providerTargetScope(target) !== 'account')
  ) {
    return [];
  }
  return accounts
    .filter(
      (account) =>
        typeof account.email === 'string' &&
        account.email !== attempt.claude_account &&
        account.status === 'ok' &&
        !held.has(account.email) &&
        windowsHaveRoom(account)
    )
    .map((account) => account.email);
}
