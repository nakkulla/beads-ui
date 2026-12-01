/**
 * One-shot automation schedule store (UI-c4ic3).
 *
 * Holds the single server-wide schedule that turns every visible repo's
 * `auto_advance` on and/or off at a set time: `on_at` and `off_at` are epoch
 * milliseconds (either may be null), and `missed_on_at` remembers a turn-on
 * time the server was down for — it is shown, never executed.
 *
 * The file is `$XDG_STATE_HOME/bdui/automation-schedule.json`. Reads are
 * fail-quiet: a missing or corrupt file, or a malformed field, reads as no
 * schedule. A write goes through tmp + rename. A `strict` change (a set or a
 * cancel the person asked for) that cannot be written throws and leaves the
 * schedule as it was, so the screen never reports a schedule that a restart
 * would lose or a cancel that a restart would undo. The timer's own clearing
 * of a fired time is not strict: it holds in memory with one warning, and the
 * file the restart reads still errs on the safe side (a passed turn-on only
 * becomes a missed marker, a passed turn-off runs again).
 *
 * Every effective change tells the `onChange` listeners, which is how the WS
 * channel pushes the schedule to every client. A throwing listener is ignored.
 *
 * @typedef {Object} AutomationSchedule
 * @property {number|null} on_at
 * @property {number|null} off_at
 * @property {number|null} missed_on_at
 * @typedef {{
 *   snapshot: () => AutomationSchedule,
 *   update: (patch: Partial<AutomationSchedule>, options?: { strict?: boolean }) => AutomationSchedule,
 *   clear: (options?: { strict?: boolean }) => AutomationSchedule,
 *   onChange: (listener: (schedule: AutomationSchedule) => void) => () => void
 * }} AutomationScheduleStore
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { automationScheduleFilePath } from './worker/state-paths.js';

/** @type {ReadonlyArray<keyof AutomationSchedule>} */
const FIELDS = Object.freeze(['on_at', 'off_at', 'missed_on_at']);

/**
 * @returns {AutomationSchedule}
 */
function emptySchedule() {
  return { on_at: null, off_at: null, missed_on_at: null };
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function timeOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Parse a stored document; anything malformed reads as no schedule.
 *
 * @param {unknown} raw
 * @returns {AutomationSchedule}
 */
export function parseAutomationSchedule(raw) {
  const out = emptySchedule();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  const record = /** @type {Record<string, unknown>} */ (raw);
  for (const field of FIELDS) {
    out[field] = timeOrNull(record[field]);
  }
  if (out.on_at !== null && out.off_at !== null && out.off_at <= out.on_at) {
    return emptySchedule();
  }
  return out;
}

/**
 * @param {AutomationSchedule} a
 * @param {AutomationSchedule} b
 * @returns {boolean}
 */
function sameSchedule(a, b) {
  return FIELDS.every((field) => a[field] === b[field]);
}

/**
 * Create a schedule store. `filePath: null` keeps it in memory only.
 *
 * @param {{
 *   filePath?: (() => string)|null,
 *   fs?: typeof import('node:fs'),
 *   warn?: (message: string) => void
 * }} [options]
 * @returns {AutomationScheduleStore}
 */
export function createAutomationScheduleStore(options = {}) {
  const filePath =
    options.filePath === undefined
      ? automationScheduleFilePath
      : options.filePath;
  const fs = options.fs ?? nodeFs;
  const warn = options.warn ?? console.warn;

  /** @type {AutomationSchedule|null} */
  let cache = null;
  /** @type {Set<(schedule: AutomationSchedule) => void>} */
  const listeners = new Set();

  /**
   * @returns {AutomationSchedule}
   */
  function ensureLoaded() {
    if (cache) {
      return cache;
    }
    cache = emptySchedule();
    if (filePath === null) {
      return cache;
    }
    try {
      cache = parseAutomationSchedule(
        JSON.parse(fs.readFileSync(filePath(), 'utf8'))
      );
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'ENOENT') {
        warn(
          `automation-schedule: ${filePath()} 읽기 실패(${String(err)}): 예약 없음으로 읽습니다.`
        );
      }
    }
    return cache;
  }

  /**
   * @param {AutomationSchedule} schedule
   * @returns {unknown} the write error, or null when written
   */
  function persist(schedule) {
    if (filePath === null) {
      return null;
    }
    try {
      const file = filePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(schedule, null, 2));
      fs.renameSync(tmp, file);
      return null;
    } catch (err) {
      return err;
    }
  }

  /**
   * @param {AutomationSchedule} next
   * @param {boolean} strict - Throw on a failed write and keep the old state.
   * @returns {AutomationSchedule}
   */
  function commit(next, strict) {
    if (sameSchedule(ensureLoaded(), next)) {
      return { ...next };
    }
    const write_error = persist(next);
    if (write_error) {
      if (strict) {
        throw new Error(`schedule write failed: ${String(write_error)}`);
      }
      warn(
        `automation-schedule: 예약 쓰기 실패(${String(write_error)}): 이 프로세스 안에서만 유지합니다.`
      );
    }
    cache = next;
    for (const listener of Array.from(listeners)) {
      try {
        listener({ ...next });
      } catch {
        // One failing listener must not stop the others or the timer.
      }
    }
    return { ...next };
  }

  return {
    snapshot() {
      return { ...ensureLoaded() };
    },
    update(patch, options = {}) {
      /** @type {AutomationSchedule} */
      const next = { ...ensureLoaded() };
      for (const field of FIELDS) {
        if (field in patch) {
          next[field] = timeOrNull(patch[field]);
        }
      }
      return commit(next, options.strict === true);
    },
    clear(options = {}) {
      return commit(emptySchedule(), options.strict === true);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}
