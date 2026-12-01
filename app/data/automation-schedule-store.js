/**
 * Client-side holder for the server-global one-shot automation schedule
 * (UI-c4ic3): the pending turn-on/turn-off times and a missed turn-on, each
 * epoch milliseconds or null. Total-state, last-snapshot-wins; `null` means no
 * snapshot yet (an older server, or before the first push), and the deck then
 * draws no schedule button or chip (fail-quiet).
 *
 * @typedef {Object} AutomationScheduleState
 * @property {number|null} on_at
 * @property {number|null} off_at
 * @property {number|null} missed_on_at
 * @typedef {{ get: () => AutomationScheduleState|null, set: (state: AutomationScheduleState|null) => void, clear: () => void, subscribe: (listener: () => void) => () => void }} AutomationScheduleStore
 */

/**
 * @returns {AutomationScheduleStore}
 */
export function createAutomationScheduleStore() {
  /** @type {AutomationScheduleState|null} */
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
    /** @param {AutomationScheduleState|null} next_state */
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
 * @param {unknown} value
 * @returns {boolean}
 */
function isTimeOrNull(value) {
  return (
    value === null || (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Whether a payload has the snapshot shape this store accepts.
 *
 * @param {any} payload
 * @returns {payload is AutomationScheduleState}
 */
export function isAutomationScheduleSnapshot(payload) {
  return (
    !!payload &&
    isTimeOrNull(payload.on_at) &&
    isTimeOrNull(payload.off_at) &&
    isTimeOrNull(payload.missed_on_at)
  );
}
