/**
 * Client-side holder for the latest server-global limit-policy settings
 * snapshot (UI-giog §4.2, UI-32oq §4.1). Total-state, last-snapshot-wins;
 * `null` means no snapshot received yet (an older server, or before the first
 * push), and every reader then treats both runners' active-login auto switch
 * as off (fail-quiet).
 *
 * The settings decide only the global active-login auto switch per runner;
 * a repo's `한도 대응` rows always edit that repo's own policy.
 *
 * Every snapshot also carries the read-only active-login departure records
 * (UI-32oq §4.4 status lines). They are not settings: no write names them and
 * they move no `revision`. An absent key represents an unreadable record;
 * an explicit null represents an empty one.
 *
 * @typedef {'claude'|'codex'} LimitPolicyRunner
 * @typedef {Object} LimitPolicyEntry
 * @property {boolean} auto_switch
 * @property {string|null} default_account
 * @property {string[]} accounts
 * @property {number|null} [preempt_pct] - Legacy snapshots used one threshold.
 * @property {number|null} [preempt_5h_pct]
 * @property {number|null} [preempt_weekly_pct]
 * @property {'listed'|'weekly'} [candidate_order]
 * @property {boolean} [balance_enabled]
 * @property {number} [balance_min_delta_pct]
 * @property {number} [balance_cooldown_minutes]
 * @typedef {import('../utils/active-login-return.js').DepartureRecord} DepartureRecord
 * @typedef {Record<LimitPolicyRunner, DepartureRecord|null>} DepartureRecords
 * @typedef {Object} LimitPolicySettingsState
 * @property {number} revision
 * @property {Record<LimitPolicyRunner, LimitPolicyEntry> & {agy?: LimitPolicyEntry}} runners
 * @property {Partial<DepartureRecords>} [departures]
 * @property {Partial<Record<LimitPolicyRunner|'agy', { last_selection: {account:string, at:number}|null, decision:{reason:string, account:string|null, credit_mode:boolean, scope:'login'|'launch'}|null }>>} [balance_status]
 */
import { parseDepartureRecord } from '../utils/active-login-return.js';

/**
 * @returns {{ get: () => LimitPolicySettingsState|null, set: (state: LimitPolicySettingsState|null) => void, clear: () => void, subscribe: (listener: () => void) => () => void }}
 */
export function createLimitPolicySettingsStore() {
  /** @type {LimitPolicySettingsState|null} */
  let state = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();

  function emit() {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  return {
    get() {
      return state;
    },
    /** @param {LimitPolicySettingsState|null} next_state */
    set(next_state) {
      state = next_state;
      emit();
    },
    clear() {
      state = null;
      emit();
    },
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}

/**
 * Whether a payload has the snapshot shape this store accepts.
 *
 * @param {any} payload
 * @returns {payload is LimitPolicySettingsState}
 */
export function isLimitPolicySnapshot(payload) {
  return (
    !!payload &&
    typeof payload.revision === 'number' &&
    !!payload.runners &&
    typeof payload.runners === 'object' &&
    !!payload.runners.claude &&
    typeof payload.runners.claude === 'object' &&
    !!payload.runners.codex &&
    typeof payload.runners.codex === 'object'
  );
}

/**
 * Both runners' departure records of a snapshot; an absent or malformed one
 * reads as null.
 *
 * @param {unknown} payload
 * @returns {DepartureRecords}
 */
export function departuresOf(payload) {
  return {
    claude: departureStateOf(payload, 'claude') ?? null,
    codex: departureStateOf(payload, 'codex') ?? null
  };
}

/**
 * @param {unknown} payload
 * @param {LimitPolicyRunner} runner
 * @returns {DepartureRecord|null|undefined}
 */
export function departureStateOf(payload, runner) {
  const records =
    !!payload && typeof payload === 'object'
      ? /** @type {any} */ (payload).departures
      : undefined;
  if (
    !records ||
    typeof records !== 'object' ||
    !Object.hasOwn(records, runner)
  ) {
    return undefined;
  }
  const raw = records[runner];
  return raw === null ? null : (parseDepartureRecord(raw) ?? undefined);
}

/**
 * The state this store holds for one accepted snapshot payload: the settings
 * and the departure records, without the envelope fields.
 *
 * @param {LimitPolicySettingsState} payload
 * @returns {LimitPolicySettingsState}
 */
export function limitPolicyStateOf(payload) {
  const claude = departureStateOf(payload, 'claude');
  const codex = departureStateOf(payload, 'codex');
  return {
    revision: payload.revision,
    ...(payload.balance_status
      ? { balance_status: payload.balance_status }
      : {}),
    runners: {
      ...payload.runners,
      agy: payload.runners.agy ?? {
        auto_switch: false,
        default_account: null,
        accounts: [],
        preempt_5h_pct: null,
        preempt_weekly_pct: null,
        candidate_order: 'listed'
      }
    },
    departures: {
      ...(claude === undefined ? {} : { claude }),
      ...(codex === undefined ? {} : { codex })
    }
  };
}
