/**
 * Server-global active-login auto-switch settings, per runner (UI-32oq §4.1).
 *
 * Each runner (`claude`, `codex`, `agy`) carries `{ auto_switch, default_account,
 * accounts, preempt_5h_pct, preempt_weekly_pct, candidate_order }`: whether bdui moves that runner's global active
 * login on its own, the default account it leaves from and returns to (it
 * need not be in `accounts`), the accounts it may move TO (for Codex the
 * order is the switch order), and the trigger (null means the provider's
 * exhausted level). Nothing here reaches a repo's Worker: every repo decision
 * reads that repo's own stored `provider_limit_policy` through
 * `normalizeProviderLimitPolicyEntry` — there is no global override.
 *
 * The file is `$XDG_STATE_HOME/bdui/limit-policy-settings.json`
 * (`{ revision, runners: { claude, codex, agy }, rebind_pending }`). Reads are
 * fail-quiet and read-only: a missing or corrupt file reads as both runners
 * off, one bad runner falls back alone with one log line, and a file still in
 * the UI-giog shape (an entry with `scope`) reads converted in memory. Only
 * `migrate()` — which the server entry calls once at start — writes the
 * converted shape back, with one revision CAS, together with
 * `rebind_pending`: the runners whose scope was `global`, whose standing hold
 * verdicts were bound to the global policy and must be re-bound to each
 * repo's own. User writes are strict: a revision CAS, and a rejected request
 * writes nothing (`conflict`, `invalid_value`). Consumers read the current
 * value at decision time through the synchronous getters.
 *
 * This module also owns the repo policy's normalizer and strict patch check,
 * so the queue store, the scheduler, the candidate route and the WS handlers
 * share one rule set.
 *
 * @typedef {'claude'|'codex'} LimitPolicyRunner
 * @typedef {LimitPolicyRunner|'agy'} ActiveRunner
 * @typedef {'listed'|'weekly'} CandidateOrder
 * @typedef {{ preempt_5h_pct: number|null, preempt_weekly_pct: number|null, candidate_order: CandidateOrder }} SwitchPreferences
 * @typedef {SwitchPreferences & { mode: 'wait'|'switch', accounts: string[] }} ProviderLimitPolicy
 * @typedef {Partial<ProviderLimitPolicy> & { preempt_pct?: number|null }} ProviderLimitPolicyPatch
 * @typedef {Object} ActiveSwitchSettings
 * @property {boolean} auto_switch - Whether the global active login moves on
 * its own.
 * @property {string|null} default_account - The account a departure starts
 * from and a return goes back to, or null while unset.
 * @property {string[]} accounts - Catalog keys the active login may move TO.
 * @property {number|null} preempt_5h_pct - Five-hour trigger, or null.
 * @property {number|null} preempt_weekly_pct - Weekly trigger, or null.
 * @property {CandidateOrder} candidate_order - Ranking within the eligible candidates.
 * @property {boolean} [balance_enabled]
 * @property {number} [balance_min_delta_pct]
 * @property {number} [balance_cooldown_minutes]
 * @typedef {{ account: string, at: number }} BalanceSelection
 * @typedef {Partial<Record<ActiveRunner, BalanceSelection>>} BalanceSelections
 * @typedef {Object} LimitPolicySnapshot
 * @property {number} revision
 * @property {Record<ActiveRunner, ActiveSwitchSettings>} runners
 * @typedef {'conflict'|'invalid_value'} LimitPolicyErrorCode
 * @typedef {{ ok: true, snapshot: LimitPolicySnapshot }
 *   | { ok: false, code: LimitPolicyErrorCode, runner?: string, message: string, snapshot: LimitPolicySnapshot }} LimitPolicySetResult
 * @typedef {{ revision: number, runners: Record<ActiveRunner, ActiveSwitchSettings>, rebind_pending: LimitPolicyRunner[], balance_selections?: BalanceSelections, legacy: boolean }} LimitPolicyState
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { limitPolicySettingsFilePath } from './worker/state-paths.js';

/** @type {ReadonlyArray<ActiveRunner>} */
export const LIMIT_POLICY_RUNNERS = Object.freeze(['claude', 'codex', 'agy']);
/** @type {ReadonlyArray<ActiveRunner>} */
const ACTIVE_RUNNERS = LIMIT_POLICY_RUNNERS;

const ACTIVE_FIELDS = ['auto_switch', 'default_account', 'accounts'];
const BALANCE_NUMERIC_FIELDS = /** @type {const} */ ([
  ['balance_min_delta_pct', 100],
  ['balance_cooldown_minutes', 1440]
]);
const THRESHOLD_FIELDS = /** @type {const} */ ([
  'preempt_5h_pct',
  'preempt_weekly_pct'
]);
const SWITCH_SETTINGS_FIELDS = [
  ...ACTIVE_FIELDS,
  ...THRESHOLD_FIELDS,
  'balance_enabled',
  ...BALANCE_NUMERIC_FIELDS.map(([field]) => field),
  'candidate_order',
  'preempt_pct'
];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} runner
 * @returns {runner is LimitPolicyRunner}
 */
function isRunner(runner) {
  return runner === 'claude' || runner === 'codex';
}

/**
 * Whether a value can name a catalog account: a non-empty key of at most 256
 * characters without whitespace.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
function isAccountKey(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !/\s/.test(value)
  );
}

/** @param {unknown} value */
export function isAgyPolicyEmail(value) {
  return isAccountKey(value) && /^[^@]+@[^@]+$/.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isPreemptPct(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 99
  );
}

/**
 * Normalize saved preferences, filling any absent period from the old scalar.
 * An explicit null always overrides the legacy value.
 *
 * @param {Record<string, unknown>} value
 * @returns {SwitchPreferences}
 */
function normalizeSwitchPreferences(value) {
  const legacy = isPreemptPct(value.preempt_pct) ? value.preempt_pct : null;
  /** @param {typeof THRESHOLD_FIELDS[number]} field */
  function threshold(field) {
    return Object.hasOwn(value, field)
      ? isPreemptPct(value[field])
        ? value[field]
        : null
      : legacy;
  }
  return {
    preempt_5h_pct: threshold('preempt_5h_pct'),
    preempt_weekly_pct: threshold('preempt_weekly_pct'),
    candidate_order: value.candidate_order === 'weekly' ? 'weekly' : 'listed'
  };
}

/**
 * Apply an older writer's scalar to both periods before merging the patch.
 *
 * @param {Record<string, unknown>} current
 * @param {Record<string, unknown>} patch
 */
export function mergeSwitchPolicyPatch(current, patch) {
  const preferences = normalizeSwitchPreferences(current);
  if (Object.hasOwn(patch, 'preempt_pct')) {
    const scalar = normalizeSwitchPreferences({
      preempt_pct: patch.preempt_pct
    });
    preferences.preempt_5h_pct = scalar.preempt_5h_pct;
    preferences.preempt_weekly_pct = scalar.preempt_weekly_pct;
  }
  return { ...current, ...preferences, ...patch };
}

/**
 * Account keys in their given order, without duplicates or illegal entries.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeAccountKeys(value) {
  /** @type {string[]} */
  const accounts = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (isAccountKey(entry) && !accounts.includes(entry)) {
        accounts.push(entry);
      }
    }
  }
  return accounts;
}

/**
 * Build the per-runner default: switching is on, but the allowed set is empty,
 * so nothing switches until the user picks accounts (UI-13o1 §3.1 decision 1).
 *
 * @returns {ProviderLimitPolicy}
 */
export function defaultProviderLimitPolicy() {
  return { mode: 'switch', accounts: [], ...normalizeSwitchPreferences({}) };
}

/**
 * Normalize one runner's stored repo policy, dropping values outside the
 * contract. Every repo decision reads its policy through here.
 *
 * @param {unknown} value
 * @param {string} [runner]
 * @returns {ProviderLimitPolicy}
 */
export function normalizeProviderLimitPolicyEntry(value, runner) {
  if (!isRecord(value)) {
    return defaultProviderLimitPolicy();
  }
  return {
    mode: value.mode === 'wait' ? 'wait' : 'switch',
    accounts:
      runner === 'agy'
        ? [
            ...new Set(
              normalizeAccountKeys(value.accounts)
                .filter(isAgyPolicyEmail)
                .map((key) => key.toLowerCase())
            )
          ]
        : normalizeAccountKeys(value.accounts),
    ...normalizeSwitchPreferences(value)
  };
}

/**
 * Strictly check one repo policy patch: every field present must be legal.
 * The stored set decides which paid account the Worker spends next, so a
 * malformed patch is refused rather than silently normalized.
 *
 * @param {unknown} patch
 * @param {string} [runner]
 * @returns {string|null} Why the patch is refused, or null when it is legal.
 */
export function providerLimitPolicyPatchError(patch, runner) {
  if (!isRecord(patch)) {
    return 'payload requires { patch: object }';
  }
  if ('mode' in patch && patch.mode !== 'wait' && patch.mode !== 'switch') {
    return "mode must be 'wait' or 'switch'";
  }
  if ('accounts' in patch) {
    if (!Array.isArray(patch.accounts) || !patch.accounts.every(isAccountKey)) {
      return 'accounts must be an array of account keys';
    }
    if (runner === 'agy' && !patch.accounts.every(isAgyPolicyEmail)) {
      return 'agy accounts must be email addresses';
    }
  }
  for (const field of [...THRESHOLD_FIELDS, 'preempt_pct']) {
    if (
      field in patch &&
      patch[field] !== null &&
      !isPreemptPct(patch[field])
    ) {
      return `${field} must be null or an integer 1-99`;
    }
  }
  if (
    'candidate_order' in patch &&
    patch.candidate_order !== 'listed' &&
    patch.candidate_order !== 'weekly'
  ) {
    return "candidate_order must be 'listed' or 'weekly'";
  }
  return null;
}

/**
 * Strictly check one active-switch settings patch: only the four known
 * fields, each legal. An unknown field (an old client's `scope`/`mode`) is
 * refused so the writer learns the shape changed.
 *
 * @param {unknown} patch
 * @param {boolean} [agy]
 * @returns {string|null} Why the patch is refused, or null when it is legal.
 */
function switchSettingsPatchError(patch, agy = false) {
  if (!isRecord(patch)) {
    return 'runner patch must be an object';
  }
  for (const field of Object.keys(patch)) {
    if (!SWITCH_SETTINGS_FIELDS.includes(field)) {
      return `unknown field: ${field}`;
    }
  }
  if ('auto_switch' in patch && typeof patch.auto_switch !== 'boolean') {
    return 'auto_switch must be a boolean';
  }
  if (
    'balance_enabled' in patch &&
    typeof patch.balance_enabled !== 'boolean'
  ) {
    return 'balance_enabled must be a boolean';
  }
  for (const [field, max] of BALANCE_NUMERIC_FIELDS) {
    const value = patch[field];
    if (
      field in patch &&
      (typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > max)
    ) {
      return `${field} must be an integer between 0 and ${max}`;
    }
  }
  if (
    'default_account' in patch &&
    patch.default_account !== null &&
    !isAccountKey(patch.default_account)
  ) {
    return 'default_account must be null or an account key';
  }
  if (agy) {
    const keys = [
      ...(Array.isArray(patch.accounts) ? patch.accounts : []),
      ...(patch.default_account ? [patch.default_account] : [])
    ];
    if (!keys.every(isAgyPolicyEmail)) {
      return 'agy accounts must be email addresses';
    }
  }
  return providerLimitPolicyPatchError(patch);
}

/**
 * The settings a missing or broken entry reads as: auto switch off, no
 * default, no target accounts (UI-32oq §4.7).
 *
 * @returns {ActiveSwitchSettings}
 */
export function defaultActiveSwitchSettings() {
  return {
    auto_switch: false,
    default_account: null,
    accounts: [],
    ...normalizeSwitchPreferences({})
  };
}

/**
 * @returns {Record<ActiveRunner, ActiveSwitchSettings>}
 */
function defaultRunners() {
  return {
    claude: defaultActiveSwitchSettings(),
    codex: defaultActiveSwitchSettings(),
    agy: defaultActiveSwitchSettings()
  };
}

/**
 * @param {ActiveSwitchSettings} entry
 * @returns {ActiveSwitchSettings}
 */
function cloneEntry(entry) {
  return { ...entry, accounts: [...entry.accounts] };
}

/**
 * @param {Record<ActiveRunner, ActiveSwitchSettings>} runners
 * @returns {Record<ActiveRunner, ActiveSwitchSettings>}
 */
function cloneRunners(runners) {
  return {
    claude: cloneEntry(runners.claude),
    codex: cloneEntry(runners.codex),
    agy: cloneEntry(runners.agy)
  };
}

/**
 * Normalize one legal settings record (stored entry or merged patch).
 *
 * @param {Record<string, unknown>} value
 * @param {boolean} [agy]
 * @returns {ActiveSwitchSettings}
 */
function normalizeSwitchSettings(value, agy = false) {
  const keys = normalizeAccountKeys(value.accounts);
  return {
    auto_switch: value.auto_switch === true,
    ...(typeof value.balance_enabled === 'boolean'
      ? { balance_enabled: value.balance_enabled }
      : {}),
    ...(typeof value.balance_min_delta_pct === 'number'
      ? { balance_min_delta_pct: value.balance_min_delta_pct }
      : {}),
    ...(typeof value.balance_cooldown_minutes === 'number'
      ? { balance_cooldown_minutes: value.balance_cooldown_minutes }
      : {}),
    default_account: isAccountKey(value.default_account)
      ? agy
        ? value.default_account.toLowerCase()
        : value.default_account
      : null,
    accounts: agy ? [...new Set(keys.map((key) => key.toLowerCase()))] : keys,
    ...normalizeSwitchPreferences(value)
  };
}

/**
 * @param {unknown} value
 * @returns {BalanceSelections|undefined}
 */
function normalizeBalanceSelections(value) {
  if (!isRecord(value)) {
    return undefined;
  }
  /** @type {BalanceSelections} */
  const selections = {};
  for (const runner of ACTIVE_RUNNERS) {
    const entry = value[runner];
    if (
      isRecord(entry) &&
      isAccountKey(entry.account) &&
      typeof entry.at === 'number' &&
      Number.isSafeInteger(entry.at) &&
      entry.at >= 0
    ) {
      selections[runner] = { account: entry.account, at: entry.at };
    }
  }
  return selections;
}

/**
 * Why one persisted entry in the current shape is not usable, or null.
 *
 * @param {unknown} raw
 * @param {boolean} agy
 * @returns {string|null}
 */
function storedEntryError(raw, agy) {
  if (!isRecord(raw)) {
    return '객체가 아닙니다';
  }
  // A persisted entry is a whole value, not a patch: a missing field must not
  // fall back to a default and silently turn a switch on or off.
  for (const field of ACTIVE_FIELDS) {
    if (!(field in raw)) {
      return `${field} 필드가 없습니다`;
    }
  }
  if (
    !('preempt_pct' in raw) &&
    !THRESHOLD_FIELDS.every((field) => field in raw)
  ) {
    return 'preempt_pct 또는 기간별 기준 필드가 없습니다';
  }
  return switchSettingsPatchError(raw, agy);
}

/**
 * Convert one UI-giog entry (`{ scope, mode, accounts, preempt_pct }`) to the
 * current shape (§4.1 migration): the auto switch is on only where the old
 * entry switched the global login — scope `global`, mode `switch`, a
 * non-empty allow list — and the default is left for the user to pick. An
 * entry the old reader would have refused read as `repo` there, so it
 * converts to the default and was never `global`.
 *
 * @param {Record<string, unknown>} raw
 * @returns {{ entry: ActiveSwitchSettings, global: boolean, error: string|null }}
 */
function convertLegacyEntry(raw) {
  /** @type {string|null} */
  let error = null;
  if (raw.scope !== 'repo' && raw.scope !== 'global') {
    error = "scope는 'repo' 또는 'global'이어야 합니다";
  } else {
    for (const field of ['mode', 'accounts', 'preempt_pct']) {
      if (!(field in raw)) {
        error = `${field} 필드가 없습니다`;
        break;
      }
    }
  }
  error = error ?? providerLimitPolicyPatchError(raw);
  if (error !== null) {
    return { entry: defaultActiveSwitchSettings(), global: false, error };
  }
  const policy = normalizeProviderLimitPolicyEntry(raw);
  const global = raw.scope === 'global';
  return {
    entry: {
      auto_switch:
        global && policy.mode === 'switch' && policy.accounts.length > 0,
      default_account: null,
      accounts: policy.accounts,
      ...normalizeSwitchPreferences(raw)
    },
    global,
    error: null
  };
}

/**
 * Runner names of a stored `rebind_pending`, unknown or repeated ones dropped.
 *
 * @param {unknown} value
 * @returns {LimitPolicyRunner[]}
 */
function normalizeRebindPending(value) {
  /** @type {LimitPolicyRunner[]} */
  const pending = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (isRunner(entry) && !pending.includes(entry)) {
        pending.push(entry);
      }
    }
  }
  return pending;
}

/**
 * Create a limit-policy settings store. The server shares one instance (see
 * `limitPolicySettingsStore()`) so the revision CAS is authoritative
 * in-process.
 *
 * @param {{
 *   filePath?: () => string,
 *   fs?: typeof import('node:fs'),
 *   warn?: (message: string) => void
 * }} [options]
 */
export function createLimitPolicySettingsStore(options = {}) {
  const filePath = options.filePath ?? limitPolicySettingsFilePath;
  const fs = options.fs ?? nodeFs;
  const warn = options.warn ?? console.warn;

  /** @type {LimitPolicyState | null} */
  let cache = null;
  /** @type {Set<(snapshot: LimitPolicySnapshot, previous: LimitPolicySnapshot) => void>} */
  const listeners = new Set();

  /**
   * @returns {LimitPolicyState}
   */
  function defaultState() {
    return {
      revision: 0,
      runners: defaultRunners(),
      rebind_pending: [],
      legacy: false
    };
  }

  /**
   * Read the file once. Never writes: an old-shape file is converted in
   * memory and stays old on disk until `migrate()`.
   *
   * @returns {LimitPolicyState}
   */
  function ensureLoaded() {
    if (cache) {
      return cache;
    }
    /** @type {string | null} */
    let text = null;
    try {
      text = fs.readFileSync(filePath(), 'utf8');
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'ENOENT') {
        warn(
          `limit-policy-settings: ${filePath()} 읽기 실패(${String(err)}): 자동 전환 끔으로 읽습니다.`
        );
      }
    }
    if (text === null) {
      cache = defaultState();
      return cache;
    }
    /** @type {unknown} */
    let raw = null;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }
    if (
      !isRecord(raw) ||
      typeof raw.revision !== 'number' ||
      !Number.isInteger(raw.revision) ||
      raw.revision < 0 ||
      !isRecord(raw.runners)
    ) {
      warn(
        `limit-policy-settings: ${filePath()} 무시: 형식이 잘못되어 자동 전환 끔으로 읽습니다.`
      );
      cache = defaultState();
      return cache;
    }
    const runners = defaultRunners();
    let legacy = false;
    /** @type {LimitPolicyRunner[]} */
    const legacy_global = [];
    for (const runner of ACTIVE_RUNNERS) {
      const entry = raw.runners[runner];
      if (entry === undefined) {
        continue;
      }
      if (runner !== 'agy' && isRecord(entry) && 'scope' in entry) {
        legacy = true;
        const converted = convertLegacyEntry(entry);
        if (converted.error !== null) {
          warn(
            `limit-policy-settings: ${runner} 옛 값 무시(${converted.error}): 자동 전환 끔으로 읽습니다.`
          );
        }
        runners[runner] = converted.entry;
        if (converted.global) {
          legacy_global.push(runner);
        }
        continue;
      }
      const reason = storedEntryError(entry, runner === 'agy');
      if (reason) {
        warn(
          `limit-policy-settings: ${runner} 무시(${reason}): 자동 전환 끔으로 읽습니다.`
        );
        continue;
      }
      runners[runner] = normalizeSwitchSettings(
        /** @type {Record<string, unknown>} */ (entry),
        runner === 'agy'
      );
    }
    cache = {
      revision: raw.revision,
      runners,
      balance_selections: normalizeBalanceSelections(raw.balance_selections),
      rebind_pending: legacy
        ? legacy_global
        : normalizeRebindPending(raw.rebind_pending),
      legacy
    };
    return cache;
  }

  /**
   * @returns {LimitPolicySnapshot}
   */
  function snapshot() {
    const state = ensureLoaded();
    return { revision: state.revision, runners: cloneRunners(state.runners) };
  }

  /**
   * Write the whole file atomically. Every write carries `rebind_pending`, so
   * a user write never drops a re-binding the migration left pending.
   *
   * @param {Omit<LimitPolicyState, 'legacy'>} state
   */
  function persist(state) {
    const file = filePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          revision: state.revision,
          runners: state.runners,
          balance_selections: state.balance_selections,
          rebind_pending: state.rebind_pending
        },
        null,
        2
      )
    );
    fs.renameSync(tmp, file);
  }

  /**
   * @param {LimitPolicySnapshot} result
   * @param {LimitPolicySnapshot} previous
   */
  function emit(result, previous) {
    for (const listener of [...listeners]) {
      try {
        listener(result, previous);
      } catch (err) {
        warn(`limit-policy-settings: 변경 알림 처리 실패(${String(err)})`);
      }
    }
  }

  return {
    snapshot,

    /** @param {ActiveRunner} runner */
    balanceSelection(runner) {
      const selection = ensureLoaded().balance_selections?.[runner];
      return selection ? { ...selection } : null;
    },

    /**
     * @param {ActiveRunner} runner
     * @param {BalanceSelection} selection
     */
    recordBalanceSelection(runner, selection) {
      const state = ensureLoaded();
      const next = {
        ...state,
        balance_selections: {
          ...state.balance_selections,
          [runner]: { ...selection }
        },
        legacy: false
      };
      try {
        persist(next);
      } catch (err) {
        warn(
          `limit-policy-settings: balance selection persistence failed (${String(err)})`
        );
      }
      cache = next;
    },

    /**
     * One runner's current settings (a copy).
     *
     * @param {ActiveRunner} runner
     * @returns {ActiveSwitchSettings}
     */
    runner(runner) {
      return cloneEntry(ensureLoaded().runners[runner]);
    },

    /**
     * Rewrite a UI-giog-shape file in the current shape, once, with the
     * converted `rebind_pending` (§4.1). A file already current is left
     * alone. A failed write is logged and the converted value keeps serving
     * from memory; the next start reads the old file and tries again.
     *
     * @returns {{ migrated: boolean, rebind_pending: LimitPolicyRunner[] }}
     */
    migrate() {
      const state = ensureLoaded();
      if (!state.legacy) {
        return { migrated: false, rebind_pending: [...state.rebind_pending] };
      }
      const revision = state.revision + 1;
      try {
        persist({ ...state, revision });
      } catch (err) {
        warn(
          `limit-policy-settings: 새 모양 이전 쓰기 실패(${String(err)}): 다음 시작에 다시 합니다.`
        );
        return { migrated: false, rebind_pending: [...state.rebind_pending] };
      }
      cache = { ...state, revision, legacy: false };
      return { migrated: true, rebind_pending: [...state.rebind_pending] };
    },

    /**
     * The runners whose hold verdicts still wait to be re-bound (a copy).
     *
     * @returns {LimitPolicyRunner[]}
     */
    rebindPending() {
      return [...ensureLoaded().rebind_pending];
    },

    /**
     * Drop one runner from `rebind_pending` once every repo re-bound it. The
     * read-modify-write runs synchronously on the one in-process state, so a
     * concurrent user write can neither lose this removal nor be lost to it.
     * The revision does not move: `rebind_pending` is not part of the
     * snapshot a client compares against. False when the write failed (the
     * runner stays pending, in memory and on disk, for the next start).
     *
     * @param {LimitPolicyRunner} runner
     * @returns {boolean}
     */
    completeRebind(runner) {
      const state = ensureLoaded();
      if (!state.rebind_pending.includes(runner)) {
        return true;
      }
      const rebind_pending = state.rebind_pending.filter(
        (entry) => entry !== runner
      );
      try {
        persist({ ...state, rebind_pending });
      } catch (err) {
        warn(
          `limit-policy-settings: ${runner} 재결속 완료 쓰기 실패(${String(err)}): 다음 시작에 다시 합니다.`
        );
        return false;
      }
      cache = { ...state, rebind_pending, legacy: false };
      return true;
    },

    /**
     * Apply one request: per-runner patches merged over the current entries.
     * CAS-guarded and all-or-nothing: any invalid runner or field writes
     * nothing. A persist failure throws and leaves memory unchanged.
     *
     * @param {{ expected_revision: unknown, runners: unknown }} input
     * @returns {LimitPolicySetResult}
     */
    set(input) {
      const state = ensureLoaded();
      if (input.expected_revision !== state.revision) {
        return {
          ok: false,
          code: 'conflict',
          message: 'limit-policy-settings-set: conflict',
          snapshot: snapshot()
        };
      }
      if (!isRecord(input.runners)) {
        return {
          ok: false,
          code: 'invalid_value',
          message: 'runners는 러너별 patch 객체여야 합니다',
          snapshot: snapshot()
        };
      }
      const next = cloneRunners(state.runners);
      for (const [runner, patch] of Object.entries(input.runners)) {
        if (!isRunner(runner) && runner !== 'agy') {
          return {
            ok: false,
            code: 'invalid_value',
            runner,
            message: '알 수 없는 러너입니다',
            snapshot: snapshot()
          };
        }
        const reason = switchSettingsPatchError(patch, runner === 'agy');
        if (reason) {
          return {
            ok: false,
            code: 'invalid_value',
            runner,
            message: reason,
            snapshot: snapshot()
          };
        }
        next[runner] = normalizeSwitchSettings(
          mergeSwitchPolicyPatch(
            next[runner],
            /** @type {Record<string, unknown>} */ (patch)
          ),
          runner === 'agy'
        );
      }
      const previous = snapshot();
      const revision = state.revision + 1;
      persist({
        ...state,
        revision,
        runners: next,
        rebind_pending: state.rebind_pending
      });
      cache = {
        ...state,
        revision,
        runners: next,
        rebind_pending: state.rebind_pending,
        legacy: false
      };
      const result = snapshot();
      emit(result, previous);
      return { ok: true, snapshot: result };
    },

    /**
     * Subscribe to successful writes.
     *
     * @param {(snapshot: LimitPolicySnapshot, previous: LimitPolicySnapshot) => void} listener
     * @returns {() => void} Unsubscribe.
     */
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Test hook: replace runner entries in memory (no disk) and notify.
     *
     * @param {Partial<Record<ActiveRunner, Partial<ActiveSwitchSettings> & { preempt_pct?: number|null }>>} runners
     */
    __setRunnersForTest(runners) {
      const state = ensureLoaded();
      const previous = snapshot();
      const next = cloneRunners(state.runners);
      for (const runner of ACTIVE_RUNNERS) {
        const patch = runners[runner];
        if (patch) {
          next[runner] = normalizeSwitchSettings(
            mergeSwitchPolicyPatch(next[runner], patch),
            runner === 'agy'
          );
        }
      }
      cache = { ...state, revision: state.revision + 1, runners: next };
      emit(snapshot(), previous);
    },

    /** Drop the in-memory cache (test hook). */
    __clearCacheForTest() {
      cache = null;
    }
  };
}

/** @type {ReturnType<typeof createLimitPolicySettingsStore> | null} */
let STORE = null;

/**
 * The process-wide store every consumer and the WS channel share.
 *
 * @returns {ReturnType<typeof createLimitPolicySettingsStore>}
 */
export function limitPolicySettingsStore() {
  if (!STORE) {
    STORE = createLimitPolicySettingsStore();
  }
  return STORE;
}

/**
 * One runner's active-switch settings at this moment. Read at decision time;
 * never cache across judgments.
 *
 * @param {ActiveRunner} runner
 * @returns {ActiveSwitchSettings}
 */
export function activeSwitchSettingsOf(runner) {
  return limitPolicySettingsStore().runner(runner);
}

/**
 * Subscribe to successful limit-policy settings writes.
 *
 * @param {(snapshot: LimitPolicySnapshot, previous: LimitPolicySnapshot) => void} listener
 * @returns {() => void} Unsubscribe.
 */
export function onLimitPolicySettingsChanged(listener) {
  return limitPolicySettingsStore().onChange(listener);
}

/**
 * Test-only: drop the shared store so the next read starts from the file.
 */
export function __resetLimitPolicySettingsForTest() {
  STORE = null;
}

/**
 * Test-only: pin runner entries of the shared store in memory and notify.
 *
 * @param {Partial<Record<ActiveRunner, Partial<ActiveSwitchSettings> & { preempt_pct?: number|null }>>} runners
 */
export function __setLimitPolicySettingsForTest(runners) {
  limitPolicySettingsStore().__setRunnersForTest(runners);
}
