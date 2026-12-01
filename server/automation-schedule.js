/**
 * One-shot automation schedule timer (UI-c4ic3).
 *
 * At the stored `on_at`/`off_at` time the server turns `auto_advance` on/off
 * for every repo visible at that moment, through the same per-repo
 * `toggleAutoAdvance` (revision CAS) the manual switch uses. Turning off only
 * lowers `auto_advance`: work already running finishes, exactly like the
 * manual switch. `auto_merge` is never touched (ADR UI-ny0h).
 *
 * Restart rule: a turn-on time that passed while the server was down is NOT
 * executed — it becomes `missed_on_at` for the screen to show — while a passed
 * turn-off runs right after start, because a late turn-off is safe and a
 * surprise turn-on is not.
 *
 * Clock and timers are injected so the tests drive a fake clock; the timer
 * always compares against the wall clock when it fires and re-arms when it
 * woke early.
 *
 * @import { AutomationSchedule, AutomationScheduleStore } from './automation-schedule-store.js'
 * @typedef {'changed'|'unchanged'|'failed'} ApplyOutcome
 * @typedef {{ ok: true, schedule: AutomationSchedule } | { ok: false, reason: string, write_failed?: boolean, schedule: AutomationSchedule }} ScheduleSetResult
 * @typedef {Object} AutomationScheduleDeps
 * @property {AutomationScheduleStore} store
 * @property {() => string[]} listWorkspaces - Visible repo roots at call time.
 * @property {(workspace: string, on: boolean) => ApplyOutcome} applyAutoAdvance
 * @property {() => number} [now]
 * @property {(fn: () => void, ms: number) => any} [setTimer]
 * @property {(handle: any) => void} [clearTimer]
 * @property {(format: string, ...args: unknown[]) => void} [log]
 */

/** Longest delay one `setTimeout` can hold; a later time re-arms on wake. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Create the per-repo applier the timer uses: the manual switch's own path
 * (`toggleAutoAdvance` with the snapshot revision, one retry on a CAS
 * conflict), then a queue-changed event so subscribers see the switch move,
 * and on turn-on one dispatch tick.
 *
 * A turn-off also drops the pre-restart `auto_advance` memory: right after a
 * restart every queue loads OFF and the self-deploy restore may switch it back
 * on later, which would quietly undo a turn-off that found the repo already
 * off.
 *
 * @param {{
 *   queueStore: () => {
 *     snapshot: (workspace: string) => { revision: number, auto_advance: boolean },
 *     toggleAutoAdvance: (workspace: string, input: { expected_revision: number, on: boolean }) => { ok: boolean, conflict: boolean },
 *     consumeAutoAdvanceAtShutdown: (workspace: string) => boolean
 *   },
 *   emitChanged: (workspace: string) => void,
 *   tick: (workspace: string) => unknown,
 *   log?: (format: string, ...args: unknown[]) => void
 * }} deps
 * @returns {(workspace: string, on: boolean) => ApplyOutcome}
 */
export function createQueueAutoAdvanceApplier(deps) {
  const log = deps.log ?? (() => {});
  return (workspace, on) => {
    const store = deps.queueStore();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot = store.snapshot(workspace);
      if (snapshot.auto_advance === on) {
        if (!on) {
          store.consumeAutoAdvanceAtShutdown(workspace);
        }
        return 'unchanged';
      }
      const result = store.toggleAutoAdvance(workspace, {
        expected_revision: snapshot.revision,
        on
      });
      if (result.ok) {
        deps.emitChanged(workspace);
        if (on) {
          Promise.resolve()
            .then(() => deps.tick(workspace))
            .catch((err) => {
              log('automation schedule tick failed for %s: %o', workspace, err);
            });
        }
        return 'changed';
      }
      if (!result.conflict) {
        return 'failed';
      }
    }
    return 'failed';
  };
}

/**
 * @param {AutomationScheduleDeps} deps
 */
export function createAutomationSchedule(deps) {
  const store = deps.store;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  const log = deps.log ?? (() => {});

  /** @type {any} */
  let timer = null;

  function disarm() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function arm() {
    disarm();
    const schedule = store.snapshot();
    const times = [schedule.on_at, schedule.off_at].filter(
      (value) => value !== null
    );
    if (times.length === 0) {
      return;
    }
    const delay = Math.min(
      Math.max(0, Math.min(.../** @type {number[]} */ (times)) - now()),
      MAX_TIMER_MS
    );
    timer = setTimer(() => {
      timer = null;
      runDue();
    }, delay);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  /**
   * Turn every visible repo on or off; a failed repo is logged and the others
   * still run.
   *
   * @param {boolean} on
   */
  function applyAll(on) {
    /** @type {string[]} */
    let roots = [];
    try {
      roots = deps.listWorkspaces();
    } catch (err) {
      log('automation schedule: workspace list failed: %o', err);
    }
    for (const root of roots) {
      try {
        const outcome = deps.applyAutoAdvance(root, on);
        if (outcome === 'failed') {
          log('automation schedule: %s failed for %s', on ? 'on' : 'off', root);
        }
      } catch (err) {
        log(
          'automation schedule: %s threw for %s: %o',
          on ? 'on' : 'off',
          root,
          err
        );
      }
    }
  }

  /**
   * Run every due time against the wall clock, turn-on before turn-off, then
   * arm the next one. A turn-on is cleared before the repos are touched, so a
   * crash midway never replays it; a turn-off is cleared after, so a crash
   * midway finishes it on the next start (repos already off are skipped).
   */
  function runDue() {
    const t = now();
    const schedule = store.snapshot();
    if (schedule.on_at !== null && schedule.on_at <= t) {
      store.update({ on_at: null });
      applyAll(true);
    }
    if (schedule.off_at !== null && schedule.off_at <= t) {
      applyAll(false);
      store.update({ off_at: null });
    }
    arm();
  }

  /**
   * A change the person asked for: written durably or refused as it was.
   *
   * @param {() => AutomationSchedule} change
   * @returns {ScheduleSetResult}
   */
  function commitRequested(change) {
    try {
      const schedule = change();
      arm();
      return { ok: true, schedule };
    } catch (err) {
      log('automation schedule: %o', err);
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        write_failed: true,
        schedule: store.snapshot()
      };
    }
  }

  return {
    /**
     * Load the stored schedule after a (re)start: a passed turn-on becomes a
     * missed marker, a passed turn-off runs now, and the timer arms.
     */
    start() {
      const t = now();
      const schedule = store.snapshot();
      if (schedule.on_at !== null && schedule.on_at <= t) {
        store.update({ on_at: null, missed_on_at: schedule.on_at });
        log('automation schedule: missed turn-on at %d', schedule.on_at);
      }
      runDue();
    },

    stop() {
      disarm();
    },

    /** @returns {AutomationSchedule} */
    snapshot() {
      return store.snapshot();
    },

    /**
     * Replace the schedule. At least one time; each in the future; a
     * turn-off after the turn-on. A new schedule also clears a missed marker.
     *
     * @param {{ on_at?: unknown, off_at?: unknown }} input
     * @returns {ScheduleSetResult}
     */
    set(input) {
      const t = now();
      /**
       * @param {unknown} value
       * @returns {number|null|undefined} undefined = malformed
       */
      const timeOf = (value) => {
        if (value === null || value === undefined) {
          return null;
        }
        return typeof value === 'number' && Number.isFinite(value)
          ? value
          : undefined;
      };
      const on_at = timeOf(input.on_at);
      const off_at = timeOf(input.off_at);
      /**
       * @param {string} reason
       * @returns {ScheduleSetResult}
       */
      const refuse = (reason) => ({
        ok: false,
        reason,
        schedule: store.snapshot()
      });
      if (on_at === undefined || off_at === undefined) {
        return refuse('on_at/off_at must be epoch milliseconds or null');
      }
      if (on_at === null && off_at === null) {
        return refuse('at least one of on_at/off_at is required');
      }
      if ((on_at !== null && on_at <= t) || (off_at !== null && off_at <= t)) {
        return refuse('scheduled times must be in the future');
      }
      if (on_at !== null && off_at !== null && off_at <= on_at) {
        return refuse('off_at must be after on_at');
      }
      return commitRequested(() =>
        store.update({ on_at, off_at, missed_on_at: null }, { strict: true })
      );
    },

    /**
     * Cancel every pending time and clear a missed marker.
     *
     * @returns {ScheduleSetResult}
     */
    cancel() {
      return commitRequested(() => store.clear({ strict: true }));
    },

    /**
     * @param {(schedule: AutomationSchedule) => void} listener
     * @returns {() => void}
     */
    onChange(listener) {
      return store.onChange(listener);
    },

    runDue
  };
}

/** @typedef {ReturnType<typeof createAutomationSchedule>} AutomationScheduleController */
