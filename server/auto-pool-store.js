/**
 * Server-global auto-pool persistence (UI-1800). Reads preserve the stored
 * representation, including legacy ordered lists and unavailable pins. Only
 * explicit writes check the current delegation policy and replace the file.
 *
 * @typedef {{ min: string, max: string }} AutoPoolEffort
 * @typedef {({models: string[]} | {tiers: Record<string, string>}) & {effort: AutoPoolEffort}} AutoPoolRuntime
 * @typedef {Object} AutoPoolState
 * @property {number} revision
 * @property {Record<string, AutoPoolRuntime>} runtimes
 */
/**
 * @typedef {'conflict'|'invalid_auto_pool'|'unknown_model'|'invalid_effort_range'|'auto_pool_unavailable'} AutoPoolErrorCode
 */
/**
 * @typedef {{ ok: true, snapshot: AutoPoolState }
 *   | { ok: false, code: AutoPoolErrorCode, runtime: string|null, snapshot: AutoPoolState }} AutoPoolSetResult
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import {
  AUTO_POOL_RUNTIMES,
  IMPLEMENTATION_TIERS,
  loadExecutionDefaults,
  projectAutoPool
} from './worker/execution-defaults.js';
import { codexNameFamily } from './worker/runner-catalog.js';
import { autoPoolFilePath } from './worker/state-paths.js';

export {
  AUTO_POOL_RUNTIMES,
  AUTO_POOL_RUNTIMES as AUTO_POOL_SELECTABLE_RUNTIMES
};
export const AUTO_POOL_SCHEMA = 2;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringList(value) {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

/**
 * @returns {AutoPoolState}
 */
function emptyState() {
  return { revision: 0, runtimes: {} };
}

/**
 * Check both wire formats without resolving model names or touching the
 * account catalog. A single entry always uses exactly one representation.
 *
 * @param {unknown} raw
 * @returns {AutoPoolRuntime|null}
 */
function parseStoredEntry(raw) {
  if (
    !isRecord(raw) ||
    Object.keys(raw).length !== 2 ||
    !isRecord(raw.effort) ||
    Object.keys(raw.effort).length !== 2 ||
    typeof raw.effort.min !== 'string' ||
    typeof raw.effort.max !== 'string'
  ) {
    return null;
  }
  const effort = { min: raw.effort.min, max: raw.effort.max };
  if (isStringList(raw.models)) {
    return { models: raw.models.slice(), effort };
  }
  const tiers = raw.tiers;
  if (
    !isRecord(tiers) ||
    Object.keys(tiers).length !== IMPLEMENTATION_TIERS.length ||
    !IMPLEMENTATION_TIERS.every((tier) => typeof tiers[tier] === 'string')
  ) {
    return null;
  }
  return {
    tiers: /** @type {Record<string, string>} */ ({ ...tiers }),
    effort
  };
}

/**
 * Parse the persisted document, or null when it is not one.
 *
 * @param {unknown} raw
 * @returns {AutoPoolState|null}
 */
function parseState(raw) {
  if (
    !isRecord(raw) ||
    typeof raw.revision !== 'number' ||
    !Number.isInteger(raw.revision) ||
    raw.revision < 0 ||
    !isRecord(raw.runtimes)
  ) {
    return null;
  }
  /** @type {Record<string, AutoPoolRuntime>} */
  const runtimes = {};
  for (const [runtime, entry] of Object.entries(raw.runtimes)) {
    const parsed = parseStoredEntry(entry);
    if (!parsed) {
      return null;
    }
    runtimes[runtime] = parsed;
  }
  return { revision: raw.revision, runtimes };
}

/**
 * Validate a whole `runtimes` document against the projection, in the order of
 * the rejection table: shape, then model names, then effort ranges.
 *
 * @param {unknown} raw
 * @param {Record<string, any>|null|undefined} implementation
 * @returns {{ ok: true, runtimes: Record<string, AutoPoolRuntime> }
 *   | { ok: false, code: Exclude<AutoPoolErrorCode, 'conflict'>, runtime: string|null }}
 */
export function validateAutoPoolRuntimes(raw, implementation) {
  const rules = projectAutoPool(implementation);
  if (!rules) {
    return { ok: false, code: 'auto_pool_unavailable', runtime: null };
  }
  if (!isRecord(raw)) {
    return { ok: false, code: 'invalid_auto_pool', runtime: null };
  }
  /** @type {Record<string, AutoPoolRuntime>} */
  const runtimes = {};
  for (const [runtime, entry] of Object.entries(raw)) {
    if (
      !(
        /** @type {ReadonlyArray<string>} */ (AUTO_POOL_RUNTIMES).includes(
          runtime
        )
      )
    ) {
      return { ok: false, code: 'invalid_auto_pool', runtime: null };
    }
    const parsed = parseStoredEntry(entry);
    if (
      !parsed ||
      ('models' in parsed &&
        (parsed.models.length > 2 ||
          new Set(parsed.models).size !== parsed.models.length ||
          parsed.models.includes('')))
    ) {
      return { ok: false, code: 'invalid_auto_pool', runtime };
    }
    runtimes[runtime] = parsed;
  }
  for (const [runtime, entry] of Object.entries(runtimes)) {
    const names = 'models' in entry ? entry.models : Object.values(entry.tiers);
    const allowed = rules[runtime].models;
    if (
      names.some((name) =>
        runtime === 'codex'
          ? codexNameFamily(name, allowed) === null
          : !allowed.includes(name)
      )
    ) {
      return { ok: false, code: 'unknown_model', runtime };
    }
  }
  for (const [runtime, entry] of Object.entries(runtimes)) {
    const efforts = rules[runtime].efforts;
    const min = efforts.indexOf(entry.effort.min);
    const max = efforts.indexOf(entry.effort.max);
    if (min === -1 || max === -1 || min > max) {
      return { ok: false, code: 'invalid_effort_range', runtime };
    }
  }
  return { ok: true, runtimes };
}

/**
 * Create one auto-pool store.
 *
 * @param {{
 *   filePath?: () => string,
 *   fs?: typeof import('node:fs'),
 *   warn?: (message: string) => void,
 *   implementation?: () => Record<string, any>|null
 * }} [options]
 */
export function createAutoPoolStore(options = {}) {
  const filePath = options.filePath ?? autoPoolFilePath;
  const fs = options.fs ?? nodeFs;
  const warn = options.warn ?? console.warn;
  const implementation =
    options.implementation ??
    (() => loadExecutionDefaults().session?.implementation ?? null);

  /** @type {AutoPoolState | null} */
  let cache = null;

  /**
   * @returns {AutoPoolState}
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
      text = null;
      if (/** @type {any} */ (err)?.code !== 'ENOENT') {
        warn(
          `auto-pool: ${filePath()} 읽기 실패(${String(err)}): 미설정으로 읽습니다.`
        );
      }
    }
    if (text === null) {
      cache = emptyState();
      return cache;
    }
    /** @type {AutoPoolState | null} */
    let parsed = null;
    try {
      parsed = parseState(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (!parsed) {
      warn(
        `auto-pool: ${filePath()} 무시: 형식이 잘못되어 미설정으로 읽습니다.`
      );
      parsed = emptyState();
    }
    cache = parsed;
    return cache;
  }

  /**
   * @param {AutoPoolState} state
   */
  function persist(state) {
    const file = filePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  }

  return {
    /**
     * The stored document as read, as a copy.
     *
     * @returns {AutoPoolState}
     */
    snapshot() {
      return structuredClone(ensureLoaded());
    },

    /**
     * Replace the whole document. A rejected write leaves memory and disk
     * unchanged; a persist failure throws and also leaves both unchanged.
     *
     * @param {{ expected_revision: unknown, runtimes: unknown }} input
     * @returns {AutoPoolSetResult}
     */
    set(input) {
      const current = ensureLoaded();
      if (input.expected_revision !== current.revision) {
        return {
          ok: false,
          code: 'conflict',
          runtime: null,
          snapshot: structuredClone(current)
        };
      }
      const checked = validateAutoPoolRuntimes(
        input.runtimes,
        implementation()
      );
      if (!checked.ok) {
        return {
          ok: false,
          code: checked.code,
          runtime: checked.runtime,
          snapshot: structuredClone(current)
        };
      }
      /** @type {AutoPoolState} */
      const next = {
        revision: current.revision + 1,
        runtimes: checked.runtimes
      };
      persist(next);
      cache = next;
      return { ok: true, snapshot: structuredClone(next) };
    }
  };
}

/** @type {ReturnType<typeof createAutoPoolStore> | null} */
let SHARED = null;

/**
 * The one store the WebSocket channel and `GET /api/auto-pool` share, so a
 * write through either surface is what the other reads next.
 *
 * @returns {ReturnType<typeof createAutoPoolStore>}
 */
export function autoPoolStore() {
  if (!SHARED) {
    SHARED = createAutoPoolStore();
  }
  return SHARED;
}

/**
 * Test-only: replace the shared store (`null` recreates it on next use).
 *
 * @param {ReturnType<typeof createAutoPoolStore> | null} store
 */
export function __setAutoPoolStoreForTest(store) {
  SHARED = store;
}
