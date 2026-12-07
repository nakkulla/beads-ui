/**
 * @import { ActiveRunner, ActiveSwitchSettings, BalanceSelection } from '../limit-policy-settings.js'
 * @import { Account } from './account-catalog.js'
 * @import { CreditLedger } from './codex-switch-candidate.js'
 * @typedef {Account & { sessionLoginOwn?: boolean }} BalanceAccount
 * @typedef {{ key: string, number: number|null, credit_mode: boolean, reused: boolean }} BalanceCandidate
 * @typedef {'off'|'active_usage_unknown'|'active_not_allowed'|'cooldown'|'no_candidate'|'small_delta'|'lower_weekly_usage'|'reuse'|'occupied'|'held'|'switch_failed'|'isolation_unavailable'|'model_unknown'} BalanceReason
 */
import {
  selectCodexSwitchCandidate,
  windowsHaveRoom,
  workspaceIdOf
} from './codex-switch-candidate.js';

export const BALANCE_MIN_DELTA_PCT = 5;
export const BALANCE_COOLDOWN_MINUTES = 10;

/** @param {ActiveSwitchSettings} settings */
export function balanceEnabled(settings) {
  return settings.auto_switch === true && settings.balance_enabled === true;
}

/**
 * @param {BalanceAccount|undefined} account
 * @param {number} now
 */
function weeklyWindow(account, now) {
  return account?.windows?.find((window) => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    return (
      window.key === '7d' &&
      Number.isFinite(window.pct) &&
      (!Number.isFinite(reset) || reset > now)
    );
  });
}

/**
 * Agy callers supply the requested model family's windows under the common
 * 5h/7d keys and include only slots compatible with that model.
 *
 * @param {{runner:ActiveRunner, settings:ActiveSwitchSettings, current:string|null,
 * accounts:BalanceAccount[], now:number, last:BalanceSelection|null, launch:boolean,
 * held?:Iterable<string>, excluded?:Iterable<string>, held_credit_workspaces?:Iterable<string>,
 * credit?:CreditLedger|null}} input
 * @returns {{ reason: BalanceReason, candidates: BalanceCandidate[] }}
 */
export function chooseBalanceAccounts(input) {
  const { settings, current, accounts, runner, last, now, launch } = input;
  if (!balanceEnabled(settings)) {
    return { reason: 'off', candidates: [] };
  }
  const current_weekly = weeklyWindow(
    accounts.find((row) => row.key === current),
    now
  );
  if (!current_weekly) {
    return { reason: 'active_usage_unknown', candidates: [] };
  }
  if (
    !launch &&
    current !== settings.default_account &&
    !settings.accounts.includes(/** @type {string} */ (current))
  ) {
    return { reason: 'active_not_allowed', candidates: [] };
  }
  const cooling =
    last !== null &&
    now - last.at <
      (settings.balance_cooldown_minutes ?? BALANCE_COOLDOWN_MINUTES) * 60_000;
  if (cooling && !launch) {
    return { reason: 'cooldown', candidates: [] };
  }
  const held = new Set(input.held);
  const excluded = new Set(input.excluded);
  const held_credit_workspaces = new Set(input.held_credit_workspaces);
  const ranked = settings.accounts.flatMap((key, index) => {
    const [account, duplicate] = accounts.filter((row) => row.key === key);
    const weekly = weeklyWindow(account, now);
    const reused = cooling && last?.account === key;
    if (
      !account ||
      duplicate ||
      !weekly ||
      account.status !== 'ok' ||
      held.has(key) ||
      excluded.has(key) ||
      (key === current && !reused)
    ) {
      return [];
    }
    if (runner === 'claude' && launch && account.sessionLoginOwn !== true) {
      return [];
    }
    let credit_mode = false;
    if (runner === 'codex') {
      const decision = selectCodexSwitchCandidate({
        accounts,
        allowed: [key],
        current_account: key === current ? null : current,
        held_accounts: held,
        excluded_accounts: excluded,
        policy: settings,
        kind: 'balance',
        credit: input.credit
      });
      if (
        decision.decision !== 'switch' ||
        (decision.credit_mode &&
          held_credit_workspaces.has(workspaceIdOf(key) ?? ''))
      ) {
        return [];
      }
      credit_mode = decision.credit_mode;
    } else if (
      !windowsHaveRoom(
        runner === 'claude'
          ? {
              ...account,
              windows: account.windows?.filter(
                (window) => window.key === '5h' || window.key === '7d'
              )
            }
          : account,
        settings
      )
    ) {
      return [];
    }
    return [
      {
        key,
        number: account.number ?? null,
        credit_mode,
        reused,
        index,
        pct: weekly.pct,
        reset: (weekly.resetsAt && Date.parse(weekly.resetsAt)) || Infinity
      }
    ];
  });
  ranked.sort(
    (a, b) =>
      Number(b.reused) - Number(a.reused) ||
      a.pct - b.pct ||
      a.reset - b.reset ||
      a.index - b.index
  );
  const min_delta = settings.balance_min_delta_pct ?? BALANCE_MIN_DELTA_PCT;
  const candidates = ranked
    .filter(
      ({ reused, pct }) =>
        reused ||
        (pct < current_weekly.pct && current_weekly.pct - pct >= min_delta)
    )
    .map(({ key, number, credit_mode, reused }) => ({
      key,
      number,
      credit_mode,
      reused
    }));
  const first = candidates[0];
  return {
    reason: first
      ? first.reused
        ? 'reuse'
        : 'lower_weekly_usage'
      : ranked.length
        ? 'small_delta'
        : 'no_candidate',
    candidates
  };
}
