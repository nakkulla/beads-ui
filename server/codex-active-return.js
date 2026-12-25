/**
 * Move the global active Codex login off an account at the trigger, and back
 * to the default account once that account has reset (UI-tyc2 §4, UI-32oq
 * §4.2).
 *
 * The active login (`~/.codex`) is what every Codex call without its own
 * account starts on — session codex-runner legs, terminal `codex`, and Worker
 * attempts that pinned no account. A credit-holding account does not fail at
 * 100%, so nothing else moves it; this pass does, within these limits:
 *
 * - Criterion: the runner's server-global active-switch settings alone
 *   (UI-32oq §4.1). `auto_switch` must be on and the target list non-empty;
 *   a repo's own limit policy never moves the global login.
 * - Departure: an active window at its period threshold or exhausted moves
 *   the login to the target list's first window-headroom account (`kind:
 *   'preempt'`, never a credit account). Only the default account or a listed
 *   account is moved; any other active account was chosen on purpose.
 * - Departure record: a successful move off the default writes `{
 *   default_account, to_account, until }` (`active-login-return-store.js`); a
 *   later automatic move from `to_account` updates `to_account` only.
 * - Return: while a record stands, the observed active is its `to_account`,
 *   `until` has passed (or is null), and the default's row is `ok` with every
 *   judged window below the trigger, the login goes back to the default —
 *   also when the active account is below the trigger. While the record
 *   stands this is the only way onto the default: a default that is also in
 *   the target list is never picked as an ordinary departure target. The
 *   record ends when the observed active is the default, or neither the
 *   default nor `to_account` (a person switched), or when the settings turn
 *   the switch off or change the default.
 * - Guards, for a departure and a return alike: a switch already holding the
 *   lock, a running Codex attempt with no account (it reads the active
 *   login's auth file), a target a running attempt uses (skipped), and a held
 *   account (skipped).
 * - Confirm stage: under the manual switch lock, a fresh `--api` read and a
 *   fresh read of every input — settings and record included — decide again
 *   before the shared switch runs or a record is ended on what the list says.
 *
 * The lock, confirm, record, notice and single-flight flow is
 * `createActiveReturn`, shared with the Claude pass (UI-btp3 §4.2); each
 * provider hands in only its own rules (judged windows, candidate choice,
 * running attempt guard, timer mode, notice wording).
 *
 * Every input is injected; the server entry wires the real readers.
 *
 * @typedef {import('./routes/codex-usage.js').UsageAccount} UsageAccount
 * @typedef {import('./routes/codex-usage.js').UsageWindow} UsageWindow
 * @typedef {import('./limit-policy-settings.js').ActiveSwitchSettings} ActiveSwitchSettings
 * @typedef {import('./active-login-return-store.js').DepartureRecord} DepartureRecord
 * @typedef {import('./active-login-return-store.js').DepartureStore} DepartureStore
 * @typedef {{ key: string, pct: number, resetsAt?: string }} ActiveWindow
 * @typedef {{ key: string, number: number, windows?: any[] }} ActiveRow
 * @typedef {{ ok: true, accounts: any[], active_key: string|null }|{ ok: false, error?: string }} AccountListRead
 * @typedef {{ key: string, name: string }} RegisteredWorkspace
 * @typedef {{ key: string, number: number }} ReturnCandidate
 * @typedef {{ kind: 'off' }
 *   | { kind: 'clear', forget: boolean }
 *   | { kind: 'none', reason: string, forget: boolean }
 *   | { kind: 'switch', forget: boolean, returning: boolean, active: ActiveRow, exhausted: ActiveWindow[], candidate: ReturnCandidate, settings: ActiveSwitchSettings, record: DepartureRecord|null }} Assessment
 * `forget`: the observed active ends the standing record (applied only under
 * the lock, on the fresh list). `returning`: the switch goes to the default.
 * @typedef {{ accounts: any[], allowed: string[], current_account: string, held_accounts: Set<string>, excluded_accounts: Set<string>, policy: ActiveSwitchSettings }} CandidateInput
 * @typedef {Object} ActiveReturnRules
 * @property {'codex'|'claude'} provider - Lock key, settings key and log label.
 * @property {string} label - The provider name the notices carry.
 * @property {(window: any) => boolean} countsWindow - Whether a window is
 * judged: it can put the active account at the trigger, and it decides
 * whether the default has room to return.
 * @property {(record: any, accounts: any[]) => { block: string|null, in_use: string|null }} scanRunning
 * - One `running` attempt: a reason that blocks the switch outright, and the
 * account to keep out of the targets.
 * @property {(input: CandidateInput) => ReturnCandidate|null} pickCandidate
 * - The departure target the target list yields, or null.
 * @property {boolean} always_on - True: the timer runs from `start()` until
 * `stop()`; false: it runs only while the active account is at the trigger
 * or a departure record stands.
 * @property {string} effect - The notice line on when the new login applies.
 * @typedef {Object} ActiveReturnDeps
 * @property {(request_id:string)=>boolean} [reserveSwitch]
 * @property {(event:{at:number,reason:string})=>void} [report]
 * @property {() => Promise<AccountListRead>} listAccounts - The cached list
 * the timer re-reads.
 * @property {() => Promise<AccountListRead>} listAccountsFresh - The
 * cache-bypassing read of the confirm stage.
 * @property {(provider: 'codex'|'claude') => ActiveSwitchSettings} settingsOf
 * - The runner's server-global active-switch settings, read at judgment time.
 * @property {DepartureStore} [departures] - The departure records; absent
 * keeps them in memory only (the server entry hands in the file-backed one).
 * @property {() => RegisteredWorkspace[]} listWorkspaces - Registered
 * workspaces; `key` is the resolved path the queue store is keyed by.
 * @property {(workspace: string) => any} queueSnapshot - One workspace queue
 * (`provider_hold`, `attempts`).
 * @property {(provider: 'codex'|'claude') => boolean} acquireLock - The manual
 * switch lock; false when another switch holds it.
 * @property {(provider: 'codex'|'claude') => void} releaseLock
 * @property {(provider: 'codex'|'claude') => boolean} isLocked
 * @property {(account_number: number) => Promise<{ ok: boolean, error?: string }>} switchAccount
 * - The shared switch path (cache drop and switch listeners on success).
 * @property {(message: string, severity: 'info') => void} notify - One `ops` notice.
 * @property {(message: string, ...args: any[]) => void} [log]
 * @property {() => number} [now] - Clock for `until`.
 * @property {number} [exhausted_pct] - The full usage limit.
 * @property {number} [interval_ms] - Timer period.
 * @property {(fn: () => void, ms: number) => any} [setInterval]
 * @property {(handle: any) => void} [clearInterval]
 * @property {() => void} [balanceAfterTick]
 * @property {import('./worker/codex-switch-candidate.js').CreditLedger} [balanceCredit]
 * @typedef {Omit<ActiveReturnDeps, 'acquireLock'|'releaseLock'|'isLocked'> & {
 *   acquireLock: (provider: 'codex') => boolean,
 *   releaseLock: (provider: 'codex') => void,
 *   isLocked: (provider: 'codex') => boolean,
 *   activeAccountOf: (attempt: any) => string|null,
 *   selectCandidate: (input: any) => { decision: 'switch', key: string, number: number|null }|{ decision: 'none', reason: string }
 * }} CodexActiveReturnDeps
 * `activeAccountOf` is the account a run record pinned, or null;
 * `selectCandidate` is `selectCodexSwitchCandidate`.
 */
import { accountDisplayName } from '../app/utils/account-display-name.js';
import { clockOf } from '../app/utils/active-login-return.js';
import { createDepartureStore } from './active-login-return-store.js';
import { accountHash } from './codex-active-limit.js';
import { balanceEnabled } from './worker/balance-account.js';
import {
  selectCodexSwitchCandidate,
  workspaceIdOf
} from './worker/codex-switch-candidate.js';
import { providerTargetScope } from './worker/provider-holds.js';
import { reachesSwitchThreshold } from './worker/usage-switch-policy.js';

// The return-hint wording is shared with the app's status lines (UI-32oq §4.4).
export { clockOf, returnHintOf } from '../app/utils/active-login-return.js';

/** The cached-list re-read period of an active-account return pass. */
export const ACTIVE_RETURN_INTERVAL_MS = 60_000;

const DEFAULT_EXHAUSTED_PCT = 100;

/**
 * Accounts any `provider_hold` target of this queue names.
 *
 * @param {any} queue
 * @param {Set<string>} into
 */
function collectHeldAccounts(queue, into) {
  for (const hold of Object.values(queue?.provider_hold || {})) {
    for (const target of /** @type {any} */ (hold)?.targets || []) {
      if (typeof target?.account === 'string') {
        into.add(target.account);
      }
    }
  }
}

/**
 * @param {any[]} queues
 */
function creditHoldsOf(queues) {
  /** @type {Set<string>} */
  const held_accounts = new Set();
  /** @type {Set<string>} */
  const held_credit_workspaces = new Set();
  for (const queue of queues) {
    collectHeldAccounts(queue, held_accounts);
    for (const target of queue?.provider_hold?.codex?.targets || []) {
      if (
        target?.limit_kind === 'workspace_credits' &&
        providerTargetScope(target) === 'account'
      ) {
        const workspace = workspaceIdOf(target.account);
        if (workspace !== null) {
          held_credit_workspaces.add(workspace);
        }
      }
    }
  }
  return { held_accounts, held_credit_workspaces };
}

/**
 * How a notice names one account row. Every notice of this flow goes through
 * here; the shared display name reads the observed list, and a row the list
 * cannot name keeps its number (fail-quiet).
 *
 * @param {any[]} accounts
 * @param {{ key: string, number: number }} row
 * @returns {string}
 */
function accountLabel(accounts, row) {
  return accountDisplayName(accounts, row.key, `계정 #${row.number}`);
}

/**
 * @template {{key: string, pct: number}} Window
 * @param {Window[]} windows
 * @param {ActiveSwitchSettings} settings
 * @param {number} full_pct
 */
export function activeSwitchTriggerWindows(windows, settings, full_pct) {
  const balancing = balanceEnabled(settings);
  return windows.filter((window) =>
    balancing
      ? window.pct >= full_pct
      : reachesSwitchThreshold(window, settings, full_pct)
  );
}

/**
 * @param {string} label
 * @param {string} from
 * @param {string} to
 * @param {boolean} returning
 */
export function activeSwitchHeadline(label, from, to, returning) {
  return returning
    ? `↩ ${label} 기본 계정으로 복귀 — ${from} → ${to}`
    : `🔁 ${label} 계정 자동 전환 — ${from} → ${to}`;
}

/** @param {Array<{ key: string, pct: number }>} windows */
export function activeSwitchUsageReason(windows) {
  const usage = windows.map(({ key, pct }) => {
    const period = key
      .replace(/^(\d+)d$/, '$1일')
      .replace(/^(\d+)h$/, '$1시간')
      .replace(/^(\d+)m$/, '$1분');
    return `${period} ${Math.round(pct)}%`;
  });
  return `기존 계정의 사용량이 전환 기준에 닿았습니다(${usage.join(', ')}).`;
}

/**
 * Create one provider's active-account return pass. `observe(list)` judges
 * one parsed account list.
 *
 * @param {ActiveReturnRules} rules
 * @param {ActiveReturnDeps} deps
 */
export function createActiveReturn(rules, deps) {
  const provider = rules.provider;
  const exhausted_pct = deps.exhausted_pct ?? DEFAULT_EXHAUSTED_PCT;
  const interval_ms = deps.interval_ms ?? ACTIVE_RETURN_INTERVAL_MS;
  const arm = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const disarm = deps.clearInterval ?? ((handle) => clearInterval(handle));
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => Date.now());
  const departures =
    deps.departures ?? createDepartureStore({ filePath: null });
  /** @type {any} */
  let timer = null;
  let pass_running = false;
  let recovering = 0;
  let watching = false;
  /** @type {Promise<void>} */
  let pending = Promise.resolve();
  /** @type {Set<string>} */
  const reservations = new Set();
  /** @type {{key:string,fetched:string}|null} */
  let rejected_snapshot = null;

  /** @param {string} reason */
  function report(reason) {
    try {
      deps.report?.({ at: now(), reason });
    } catch {
      // Reporting cannot change a confirmed login or stall the next pass.
    }
  }

  /**
   * The settings when they allow an automatic switch at all: `auto_switch`
   * on and a non-empty target list (UI-32oq §4.2 rule 1).
   *
   * @returns {ActiveSwitchSettings|null}
   */
  function switchingSettings() {
    const settings = deps.settingsOf(provider);
    if (
      settings?.auto_switch !== true ||
      !Array.isArray(settings.accounts) ||
      settings.accounts.length === 0
    ) {
      return null;
    }
    return settings;
  }

  /**
   * End a record the settings no longer back: the switch was turned off or
   * the default changed (§4.2 rule 5). Needs no account list, so it runs at
   * the top of every pass — including after a failed read.
   */
  function forgetUnbackedRecord() {
    const record = departures.get(provider);
    if (record === null) {
      return;
    }
    const settings = deps.settingsOf(provider);
    if (
      settings?.auto_switch === true &&
      settings.default_account === record.default_account
    ) {
      return;
    }
    departures.clear(provider);
    log(
      `${provider} active return dropped the departure record: settings changed`
    );
  }

  /**
   * The judged windows of one row that carry a usable percentage.
   *
   * @param {any} row
   * @returns {ActiveWindow[]}
   */
  function judgedWindowsOf(row) {
    return (Array.isArray(row?.windows) ? row.windows : []).filter(
      (/** @type {any} */ window) =>
        rules.countsWindow(window) &&
        typeof window?.pct === 'number' &&
        Number.isFinite(window.pct)
    );
  }

  /**
   * The latest reset among the windows a departure left at the trigger, or
   * null when one of them reports no usable reset time (§4.2 rule 3).
   *
   * @param {ActiveWindow[]} windows
   * @returns {string|null}
   */
  function untilOf(windows) {
    let latest = -Infinity;
    for (const window of windows) {
      const at =
        typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN;
      if (!Number.isFinite(at)) {
        return null;
      }
      latest = Math.max(latest, at);
    }
    return Number.isFinite(latest) ? new Date(latest).toISOString() : null;
  }

  /**
   * Whether the default account may take the login back (§4.2 rule 4): the
   * record's default is the current one, `until` is null or past, and the
   * default's row is `ok` with at least one judged window, all below the
   * trigger. The cached first stage also lets through a window whose reset
   * time already passed — a stale row for an idle account — so the confirm
   * stage reads it fresh; the confirm stage itself applies the rule as is.
   *
   * @param {DepartureRecord} record
   * @param {any[]} accounts
   * @param {ActiveSwitchSettings} settings
   * @param {boolean} cached - The first stage, on the cached list.
   * @returns {boolean}
   */
  function returnDue(record, accounts, settings, cached) {
    if (record.default_account !== settings.default_account) {
      return false;
    }
    const at = now();
    if (record.until !== null && Date.parse(record.until) > at) {
      return false;
    }
    const row = accounts.find(
      (account) => account?.key === record.default_account
    );
    if (!row || row.status !== 'ok' || !Number.isInteger(row.number)) {
      return false;
    }
    // A delayed usage snapshot already contradicted by a rejection is not
    // proof that the default recovered. Wait for a newer usage observation.
    if (
      record.until === null &&
      rejected_snapshot &&
      rejected_snapshot.key === row.key &&
      rejected_snapshot.fetched === row.fetchedAt
    ) {
      return false;
    }
    const windows = judgedWindowsOf(row);
    return (
      windows.length > 0 &&
      windows.every(
        (window) =>
          !reachesSwitchThreshold(window, settings, exhausted_pct) ||
          (cached &&
            typeof window.resetsAt === 'string' &&
            Date.parse(window.resetsAt) <= at)
      )
    );
  }

  /**
   * Snapshot every readable registered queue, in workspace key order.
   *
   * @param {import('./codex-active-limit.js').WorkerOwner} [owner]
   * @param {boolean} [strict]
   * @returns {any[]}
   */
  function readQueues(owner, strict = false) {
    /** @type {{ key: string, queue: any }[]} */
    const queues = [];
    for (const workspace of deps.listWorkspaces()) {
      try {
        let queue = deps.queueSnapshot(workspace.key);
        // Only the verified, idle Worker pane reporting its own refusal is
        // exempt from the running accountless process guard.
        if (owner && workspace.key === owner.workspace) {
          const attempt = queue.attempts[owner.attempt_id];
          if (
            attempt?.status === 'running' &&
            attempt.exec === 'session' &&
            attempt.runner === 'codex' &&
            attempt.transport === 'hub' &&
            !attempt.codex_account &&
            attempt.session_id === owner.session_id &&
            attempt.interactive?.pane_id === owner.pane
          ) {
            const attempts = { ...queue.attempts };
            delete attempts[owner.attempt_id];
            queue = { ...queue, attempts };
          }
        }
        queues.push({ key: workspace.key, queue });
      } catch {
        if (strict) {
          throw new Error('queue_unavailable');
        }
        // An unreadable queue contributes no running or held account.
      }
    }
    queues.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return queues.map((entry) => entry.queue);
  }

  /**
   * The running and held accounts every switch target must avoid, or the
   * running attempt that blocks any switch.
   *
   * @param {any[]} accounts
   * @param {any[]} [queues]
   * @returns {{ block: string|null, in_use: Set<string>, held: Set<string> }}
   */
  function scanQueues(accounts, queues = readQueues()) {
    /** @type {Set<string>} */
    const in_use = new Set();
    /** @type {Set<string>} */
    const held = new Set();
    for (const queue of queues) {
      for (const attempt of Object.values(queue?.attempts || {})) {
        const record = /** @type {any} */ (attempt);
        if (record?.status !== 'running') {
          continue;
        }
        const scanned = rules.scanRunning(record, accounts);
        if (scanned.block !== null) {
          return { block: scanned.block, in_use, held };
        }
        if (scanned.in_use !== null) {
          in_use.add(scanned.in_use);
        }
      }
      collectHeldAccounts(queue, held);
    }
    return { block: null, in_use, held };
  }

  /**
   * Judge one account list against the settings, the departure record and
   * fresh queue snapshots, synchronously: no await may separate these reads
   * from the switch they decide.
   *
   * @param {{ ok: true, accounts: any[] }} list
   * @param {boolean} locked - The confirm stage already holds the lock.
   * @param {{limit:import('./codex-active-limit.js').CodexLimit,queues:any[]}} [rejection]
   * @returns {Assessment}
   */
  function judge(list, locked, rejection) {
    const settings = switchingSettings();
    if (settings === null) {
      return { kind: 'off' };
    }
    const active = list.accounts.find((account) => account?.active === true);
    // A list without an active row says nothing about who switched.
    if (!active) {
      return { kind: 'clear', forget: false };
    }
    const stored = departures.get(provider);
    const backed =
      stored !== null && stored.default_account === settings.default_account
        ? stored
        : null;
    // Back on the default, or on an account the switch did not move to: the
    // departure is over either way (§4.2 rule 5).
    const forget =
      backed !== null &&
      (active.key === settings.default_account ||
        active.key !== backed.to_account);
    const record = forget ? null : backed;
    const balancing = balanceEnabled(settings);
    const triggered = activeSwitchTriggerWindows(
      judgedWindowsOf(active),
      settings,
      exhausted_pct
    );
    /** @type {ReturnType<typeof readQueues> | undefined} */
    let queues = rejection?.queues;
    let credits_remain = false;
    if (
      !rejection &&
      balancing &&
      provider === 'codex' &&
      triggered.length > 0 &&
      deps.balanceCredit
    ) {
      queues = readQueues();
      const { held_accounts, held_credit_workspaces } = creditHoldsOf(queues);
      credits_remain =
        !held_credit_workspaces.has(workspaceIdOf(active.key) ?? '') &&
        selectCodexSwitchCandidate({
          accounts: [active],
          allowed: [active.key],
          current_account: null,
          held_accounts,
          kind: 'balance',
          policy: settings,
          credit: deps.balanceCredit
        }).decision === 'switch';
    }
    const exhausted = credits_remain ? [] : triggered;
    if (rejection?.limit.resets_at !== undefined) {
      exhausted.push({
        key: 'usage_limit',
        pct: exhausted_pct,
        resetsAt: new Date(rejection.limit.resets_at * 1000).toISOString()
      });
    }
    const returning =
      !balancing &&
      record !== null &&
      returnDue(record, list.accounts, settings, !locked);
    if (!rejection && exhausted.length === 0 && !returning) {
      return { kind: 'clear', forget };
    }
    if (!locked && deps.isLocked(provider)) {
      return { kind: 'none', reason: 'switch_in_flight', forget };
    }
    // An account kept active on purpose is neither the default nor listed.
    if (
      active.key !== settings.default_account &&
      !settings.accounts.includes(active.key)
    ) {
      return { kind: 'none', reason: 'active_not_allowed', forget };
    }
    const scan = scanQueues(list.accounts, queues);
    if (scan.block !== null) {
      return { kind: 'none', reason: scan.block, forget };
    }
    if (returning) {
      const target = list.accounts.find(
        (account) => account?.key === settings.default_account
      );
      if (!scan.held.has(target.key) && !scan.in_use.has(target.key)) {
        return {
          kind: 'switch',
          forget,
          returning: true,
          active,
          exhausted,
          candidate: { key: target.key, number: target.number },
          settings,
          record
        };
      }
      if (!rejection && exhausted.length === 0) {
        return { kind: 'none', reason: 'default_unavailable', forget };
      }
    }
    // While a departure stands, the default takes the login back only through
    // the return above (§4.2 rule 4): a listed default is no ordinary target,
    // or a move to it would skip `until` and end the record early.
    const excluded =
      record === null
        ? scan.in_use
        : new Set([...scan.in_use, record.default_account]);
    const candidate = rules.pickCandidate({
      accounts: list.accounts,
      allowed: settings.accounts,
      current_account: active.key,
      held_accounts: scan.held,
      excluded_accounts: excluded,
      policy: settings
    });
    if (candidate === null) {
      return { kind: 'none', reason: 'no_candidate', forget };
    }
    return {
      kind: 'switch',
      forget,
      returning: candidate.key === settings.default_account,
      active,
      exhausted,
      candidate,
      settings,
      record
    };
  }

  function startTimer() {
    if (timer !== null) {
      return;
    }
    timer = arm(tick, interval_ms);
    timer?.unref?.();
  }

  function stopTimer() {
    if (timer === null) {
      return;
    }
    disarm(timer);
    timer = null;
  }

  /**
   * Read the cached list once and judge it.
   *
   * @returns {Promise<void>}
   */
  function evaluateNow() {
    if (watching && !rules.always_on && switchingSettings() === null) {
      syncTimer();
      return Promise.resolve();
    }
    return Promise.resolve()
      .then(() => deps.listAccounts())
      .then((list) => observe(list))
      .catch((err) => {
        report('list_unavailable');
        log(`${provider} active return tick failed: %o`, err);
      });
  }

  function tick() {
    void evaluateNow().then(() => deps.balanceAfterTick?.());
  }

  function syncTimer() {
    forgetUnbackedRecord();
    if (rules.always_on || switchingSettings() !== null) {
      startTimer();
    } else {
      stopTimer();
    }
  }

  /**
   * Apply an assessment's timer effects. A trigger-only timer runs while
   * there is something to watch: an active account at the trigger (a
   * blocked or pending switch) or a standing departure record.
   *
   * @param {Assessment} outcome
   */
  function settle(outcome) {
    if (watching) {
      syncTimer();
      return;
    }
    if (rules.always_on) {
      return;
    }
    if (
      outcome.kind === 'none' ||
      outcome.kind === 'switch' ||
      (outcome.kind === 'clear' && departures.get(provider) !== null)
    ) {
      startTimer();
      return;
    }
    stopTimer();
  }

  /**
   * Whether an assessment acts: a switch, or a record the observed active
   * ends. Both are confirmed on a fresh list under the lock first.
   *
   * @param {Assessment} outcome
   * @returns {boolean}
   */
  function acts(outcome) {
    return (
      outcome.kind === 'switch' || (outcome.kind !== 'off' && outcome.forget)
    );
  }

  /**
   * @param {unknown} list
   * @returns {list is { ok: true, accounts: any[] }}
   */
  function isList(list) {
    const read = /** @type {any} */ (list);
    return read?.ok === true && Array.isArray(read.accounts);
  }

  /**
   * The record a successful switch leaves (§4.2 rule 3): a return ends it, a
   * move off the default starts one, a move off `to_account` follows it.
   *
   * @param {Extract<Assessment, { kind: 'switch' }>} confirmed
   * @returns {DepartureRecord|null}
   */
  function recordAfterSwitch(confirmed) {
    const { settings, active, candidate, record } = confirmed;
    if (confirmed.returning) {
      departures.clear(provider);
      return null;
    }
    if (active.key === settings.default_account) {
      /** @type {DepartureRecord} */
      const created = {
        default_account: active.key,
        to_account: candidate.key,
        until: untilOf(confirmed.exhausted)
      };
      departures.set(provider, created);
      return created;
    }
    if (record !== null && active.key === record.to_account) {
      /** @type {DepartureRecord} */
      const followed = { ...record, to_account: candidate.key };
      departures.set(provider, followed);
      return followed;
    }
    return null;
  }

  /**
   * Run one confirmed switch and settle its record and notice. A failed
   * switch leaves the record as it was; the next cycle judges again.
   *
   * @param {Extract<Assessment, { kind: 'switch' }>} confirmed
   * @param {any[]} accounts - The list the switch was judged on, for names.
   * @returns {Promise<void>}
   */
  async function runSwitch(confirmed, accounts) {
    const from = confirmed.active;
    const to = confirmed.candidate;
    const result = await deps.switchAccount(to.number);
    if (!result?.ok) {
      report('switch_failed');
      log(
        `${provider} active return switch #%d -> #%d failed: %s`,
        from.number,
        to.number,
        result?.error ?? 'switch_failed'
      );
      return;
    }
    const record = recordAfterSwitch(confirmed);
    report(confirmed.returning ? 'returned' : 'switched');
    if (confirmed.returning) {
      log(
        `${provider} active return went back to the default #%d -> #%d`,
        from.number,
        to.number
      );
    } else {
      const windows = confirmed.exhausted
        .map((window) => `${window.key} ${Math.round(window.pct)}%`)
        .join(', ');
      log(
        `${provider} active return switched #%d -> #%d (%s)`,
        from.number,
        to.number,
        windows
      );
    }
    const reason =
      confirmed.returning && confirmed.record !== null
        ? '기본 계정에서 다시 사용할 수 있는 여유를 확인했습니다.'
        : activeSwitchUsageReason(confirmed.exhausted);
    const resume_after =
      record?.until == null ? '' : `${clockOf(record.until)} 이후 `;
    const next =
      record === null || balanceEnabled(confirmed.settings)
        ? '없음'
        : `없음. ${resume_after}기본 계정에서 사용 여유가 확인되면 자동으로 복귀합니다.`;
    deps.notify(
      [
        activeSwitchHeadline(
          rules.label,
          accountLabel(accounts, from),
          accountLabel(accounts, to),
          confirmed.returning
        ),
        `무슨 일 · ${reason}`,
        `영향 · ${rules.effect}`,
        `할 일 · ${next}`
      ].join('\n'),
      'info'
    );
  }

  /**
   * @param {unknown} list
   */
  async function runPass(list) {
    forgetUnbackedRecord();
    // A failed read decides nothing and leaves the timer as it was.
    if (!isList(list)) {
      report('list_unavailable');
      return;
    }
    const first = judge(list, false);
    report(first.kind === 'none' ? first.reason : first.kind);
    settle(first);
    if (
      !acts(first) ||
      (balanceEnabled(deps.settingsOf(provider)) && first.kind !== 'switch')
    ) {
      return;
    }
    if (!deps.acquireLock(provider)) {
      return;
    }
    try {
      const fresh = await deps.listAccountsFresh();
      if (!isList(fresh)) {
        report('confirm_unavailable');
        return;
      }
      // From here to `switchAccount` nothing awaits: the settings, record and
      // queues the judgment reads are the ones the switch acts on.
      const confirmed = judge(fresh, true);
      report(confirmed.kind === 'none' ? confirmed.reason : confirmed.kind);
      if (confirmed.kind !== 'off' && confirmed.forget) {
        departures.clear(provider);
        log(
          `${provider} active return dropped the departure record: the active account moved`
        );
      }
      settle(confirmed);
      if (confirmed.kind !== 'switch') {
        return;
      }
      await runSwitch(confirmed, fresh.accounts);
    } finally {
      deps.releaseLock(provider);
    }
  }

  /**
   * @param {import('./codex-active-limit.js').CodexLimit} limit
   * @param {import('./codex-active-limit.js').WorkerOwner} [owner]
   * @returns {Promise<import('./codex-active-limit.js').LimitResult>}
   */
  async function recoverUnderLock(limit, owner) {
    if (provider !== 'codex' || switchingSettings() === null) {
      return { status: 'blocked', reason: 'switch_disabled' };
    }
    if (!deps.acquireLock(provider)) {
      return { status: 'blocked', reason: 'switch_in_flight' };
    }
    try {
      const fresh = await deps.listAccountsFresh();
      if (!fresh.ok) {
        return { status: 'unknown', reason: 'list_unavailable' };
      }
      const failed = fresh.accounts.filter(
        (row) => accountHash(row.key) === limit.failed_account_id
      );
      if (failed.length !== 1) {
        return { status: 'blocked', reason: 'failed_account_unknown' };
      }
      const from = failed[0].key;
      if (owner && !(await owner.ready())) {
        return { status: 'blocked', reason: 'owner_changed' };
      }
      forgetUnbackedRecord();
      const settings = switchingSettings();
      const policy = owner?.policy();
      if (!settings || (policy && policy.mode !== 'switch')) {
        return { status: 'blocked', reason: 'switch_disabled' };
      }
      const queues = readQueues(owner, true);
      if (
        queues.some((queue) =>
          queue.provider_hold?.codex?.targets?.some(
            (/** @type {any} */ target) =>
              providerTargetScope(target) !== 'account'
          )
        )
      ) {
        return { status: 'blocked', reason: 'provider_hold' };
      }
      const { held_credit_workspaces } = creditHoldsOf(queues);
      if (limit.limit_kind === 'workspace_credits') {
        held_credit_workspaces.add(workspaceIdOf(from) ?? '');
      }
      /** @param {any} row */
      const eligible = (row) =>
        accountHash(row.key) !== null &&
        !held_credit_workspaces.has(workspaceIdOf(row.key) ?? '') &&
        (!policy || policy.accounts.includes(row.key));
      /** @param {any[]} rows */
      const uniqueActive = (rows) =>
        rows.filter((row) => row.active === true).length === 1 &&
        new Set(rows.map((row) => row.key)).size === rows.length &&
        new Set(rows.map((row) => row.number)).size === rows.length;
      if (
        !uniqueActive(fresh.accounts) ||
        !fresh.active_key ||
        !fresh.accounts.some(
          (row) => row.active && row.key === fresh.active_key
        )
      ) {
        return { status: 'blocked', reason: 'login_unconfirmed' };
      }
      /**
       * @param {any} active
       * @param {any[]} latest
       */
      function usable(active, latest) {
        const current = switchingSettings();
        const local = owner?.policy();
        const scan = scanQueues([active], latest);
        const holds = creditHoldsOf(latest);
        return (
          current &&
          eligible(active) &&
          (!local ||
            (local.mode === 'switch' && local.accounts.includes(active.key))) &&
          (current.default_account === active.key ||
            current.accounts.includes(active.key)) &&
          !holds.held_accounts.has(active.key) &&
          !holds.held_credit_workspaces.has(workspaceIdOf(active.key) ?? '') &&
          !latest.some((queue) =>
            queue.provider_hold?.codex?.targets?.some(
              (/** @type {any} */ row) => providerTargetScope(row) !== 'account'
            )
          ) &&
          rules.pickCandidate({
            accounts: [active],
            allowed: [active.key],
            current_account: from,
            held_accounts: holds.held_accounts,
            excluded_accounts: scan.in_use,
            policy: current
          })
        );
      }
      if (fresh.active_key !== from) {
        const active = fresh.accounts.find((row) => row.active);
        const target = accountHash(active.key);
        if (!target || !usable(active, queues)) {
          return { status: 'blocked', reason: 'active_unavailable' };
        }
        return {
          status: 'already_changed',
          reason: 'active_changed',
          target_account_id: target
        };
      }
      if (owner && owner.applied_account_id !== limit.failed_account_id) {
        return { status: 'blocked', reason: 'login_changed' };
      }
      const accounts = fresh.accounts.filter(
        (row) => row.active || eligible(row)
      );
      const confirmed = judge({ ok: true, accounts }, true, { limit, queues });
      if (confirmed.kind !== 'switch') {
        return {
          status: 'blocked',
          reason: confirmed.kind === 'none' ? confirmed.reason : 'no_candidate'
        };
      }
      const { key, number } = confirmed.candidate;
      const target = accountHash(key);
      if (!target || !Number.isSafeInteger(number) || number < 1) {
        return { status: 'blocked', reason: 'invalid_target' };
      }
      if (
        reservations.has(limit.request_id) ||
        (deps.reserveSwitch && !deps.reserveSwitch(limit.request_id))
      ) {
        return { status: 'unknown', reason: 'already_attempted' };
      }
      if (!deps.reserveSwitch) {
        reservations.add(limit.request_id);
      }
      const result = await deps.switchAccount(number);
      if (!result.ok) {
        return { status: 'unknown', reason: 'switch_unconfirmed' };
      }
      const after = await deps.listAccountsFresh();
      if (
        !after.ok ||
        !uniqueActive(after.accounts) ||
        after.active_key !== key ||
        !after.accounts.some(
          (row) => row.active && row.key === key && row.number === number
        )
      ) {
        return { status: 'unknown', reason: 'login_unconfirmed' };
      }
      if (confirmed.forget) {
        departures.clear(provider);
      }
      recordAfterSwitch(confirmed);
      if (from === settings.default_account) {
        const previous = after.accounts.find((row) => row.key === from);
        rejected_snapshot = previous?.fetchedAt
          ? { key: from, fetched: previous.fetchedAt }
          : null;
      }
      forgetUnbackedRecord();
      if (
        !usable(
          after.accounts.find((row) => row.active),
          readQueues(owner, true)
        )
      ) {
        return { status: 'blocked', reason: 'active_unavailable' };
      }
      return {
        status: 'switched',
        reason: limit.limit_kind,
        target_account_id: target
      };
    } finally {
      deps.releaseLock(provider);
    }
  }

  // A fresh read publishes synchronously. Keep the periodic observer out
  // until readback completes and serialize requests across all consumers.
  /**
   * @param {import('./codex-active-limit.js').CodexLimit} limit
   * @param {import('./codex-active-limit.js').WorkerOwner} [owner]
   * @returns {Promise<import('./codex-active-limit.js').LimitResult>}
   */
  function recoverLimit(limit, owner) {
    report('limit_requested');
    recovering++;
    const decision = pending
      .then(() => recoverUnderLock(limit, owner))
      .catch(() => ({
        status: /** @type {const} */ ('unknown'),
        reason: 'recovery_unavailable'
      }));
    pending = decision.then((result) => {
      recovering--;
      report(result.reason);
    });
    return decision;
  }

  /**
   * Judge one parsed account list. An observation arriving while a pass runs
   * is skipped; the pass already decides on newer data.
   *
   * @param {unknown} list
   * @returns {Promise<void>}
   */
  function observe(list) {
    if (pass_running || recovering > 0) {
      return Promise.resolve();
    }
    pass_running = true;
    pending = runPass(list)
      .catch((err) => {
        log(`${provider} active return pass failed: %o`, err);
      })
      .finally(() => {
        pass_running = false;
      });
    return pending;
  }

  return {
    observe,
    recoverLimit,
    syncTimer,
    /**
     * Read the cached list and judge it once now — the server entry calls
     * this after a settings write.
     */
    evaluateNow,
    /**
     * Keep observing an enabled login even if the last window was healthy.
     */
    start() {
      watching = true;
      syncTimer();
    },
    /** Stop the timer for good. */
    stop() {
      watching = false;
      stopTimer();
    },
    /** @returns {boolean} */
    timerRunning() {
      return timer !== null;
    }
  };
}

/**
 * Create the Codex pass. `observe(list)` takes every parsed Codex account
 * list; after start the timer observes the shared cache while enabled.
 *
 * @param {CodexActiveReturnDeps} deps
 */
export function createCodexActiveReturn(deps) {
  /** @type {ActiveReturnRules} */
  const rules = {
    provider: 'codex',
    label: 'Codex',
    countsWindow: () => true,
    scanRunning(record) {
      // Only a Codex run without an account reads the active login; any
      // runner may carry a `codex_account` with its own CODEX_HOME.
      if (record.runner === 'codex' && deps.activeAccountOf(record) === null) {
        return { block: 'accountless_run', in_use: null };
      }
      return {
        block: null,
        in_use:
          typeof record.codex_account === 'string' &&
          record.codex_account.length > 0
            ? record.codex_account
            : null
      };
    },
    pickCandidate(input) {
      const decision = deps.selectCandidate({ ...input, kind: 'preempt' });
      if (decision.decision === 'switch' && Number.isInteger(decision.number)) {
        return {
          key: decision.key,
          number: /** @type {number} */ (decision.number)
        };
      }
      return null;
    },
    always_on: false,
    effect: '새로 시작하는 요청부터 전환된 계정을 사용합니다.'
  };
  return createActiveReturn(
    rules,
    /** @type {ActiveReturnDeps} */ (/** @type {unknown} */ (deps))
  );
}
