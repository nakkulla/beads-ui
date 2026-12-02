/**
 * The automatic merge-queue enroller (UI-yk55 §4).
 *
 * `[일괄 머지]` used to be a one-shot: it queued whatever was eligible AT THE
 * MOMENT OF THE CLICK, and every PR that turned green afterwards needed a human
 * watching the screen. This module turns that into a durable mode — while
 * `auto_merge` is on, every observation that changes the queue re-runs the same
 * eligibility judgment and keeps feeding the sequential driver.
 *
 * It rides `queue-changed` rather than a timer of its own: the PR poller already
 * emits that event on every observation pass, so the enroller reacts at the
 * exact moment the state it depends on changed, and an idle workspace runs
 * nothing.
 *
 * Two things it deliberately does NOT do:
 *
 * - It never calls `merge()`. The driver remains the single caller (UI-5v7d),
 *   so every safety property of the sequential queue — one at a time, re-gate at
 *   the turn, the 2-round resolution cap, the 30-minute waits — applies to an
 *   automatically enrolled item exactly as to a clicked one.
 * - It never widens eligibility. {@link mergeQueueCandidates} is the same
 *   judgment the click uses; the only thing this adds is the exclusion filter,
 *   which can only make the set SMALLER.
 *
 * Since UI-jaua §5.4 the same pass carries a SECOND, toggle-independent step:
 * a cross lane that the user started (`▶ 진행`) has to roll through merge, and
 * this module is already the code that observes PR-wait entry. It registers
 * those armed rows through `enqueueMergeManual` — item-level authority, which
 * the global `auto_merge` toggle has never owned (UI-58w8 §1) — rather than
 * growing a driver, an authority source, or a startup signal of its own. It
 * still never calls `merge()`, and it still widens no eligibility: the gate
 * re-judges every registered item at its turn exactly as before.
 *
 * @import { Queue } from './queue-store.js'
 */
import { foreignHandoffCleared } from './foreign-handoff.js';
import {
  completionIntentSeed,
  mergeQueueCandidates,
  observedAtOf,
  observedBaseRef,
  observedHeadSha,
  overlaidPrWait
} from './merge-candidates.js';
import { getWorkerRuntime } from './runtime.js';

/**
 * Build a workspace's auto-merge enroller.
 *
 * @param {{
 *   workspace: string,
 *   store: ReturnType<typeof import('./queue-store.js').createQueueStore>,
 *   verifyState: () => { declaration_state: 'present'|'absent'|'invalid', base_sha: string|null },
 *   headSha?: (bead_id: string) => string|null,
 *   baseRef?: (bead_id: string) => string|null,
 *   observedAt?: (bead_id: string) => number|null,
 *   candidates?: (workspace: string, queue: Record<string, unknown>, verify_policy: { declaration_state: 'present'|'absent'|'invalid', base_sha: string|null }) => Array<{ bead_id: string, external: boolean, repairable?: boolean }>,
 *   lane?: (workspace: string, queue: Record<string, unknown>) => Array<{ bead_id: string, external: boolean }>,
 *   completionSeed?: typeof completionIntentSeed,
 *   foreignCleared?: (bead_id: string) => boolean,
 *   notifyChanged?: (workspace: string) => void,
 *   kick?: () => unknown,
 *   subscribeQueueChanged?: (fn: (workspace: string) => void) => (() => void),
 *   log?: (...args: any[]) => void
 * }} deps
 */
export function createAutoMerge(deps) {
  const workspace = deps.workspace;
  const log = deps.log || (() => {});
  const headSha =
    deps.headSha ||
    ((/** @type {string} */ bead_id) => observedHeadSha(workspace, bead_id));
  // The observed base of the SAME cache entry the head came from: an
  // automatic authority names one observation's head AND base (UI-58w8 §1).
  const baseRef =
    deps.baseRef ||
    ((/** @type {string} */ bead_id) => observedBaseRef(workspace, bead_id));
  // When that same cache entry was observed: an exclusion recorded after it
  // was decided on a newer read than this head (UI-aui8 §3.4).
  const observedAt =
    deps.observedAt ||
    ((/** @type {string} */ bead_id) => observedAtOf(workspace, bead_id));
  const candidates = deps.candidates || mergeQueueCandidates;
  const lane = deps.lane || overlaidPrWait;
  const completionSeed = deps.completionSeed || completionIntentSeed;
  // Whether the row's latest observation proves its foreign handoff is gone
  // (UI-gsba §3.3); any unreadable observation answers false (fail closed).
  const foreignCleared =
    deps.foreignCleared ||
    ((/** @type {string} */ bead_id) => {
      try {
        return foreignHandoffCleared(
          getWorkerRuntime().prObservations.get(workspace, bead_id)
        );
      } catch {
        return false;
      }
    });

  let stopped = false;
  /** Guards §4.3's recursion: the enroll below emits the event it listens to. */
  let scanning = false;
  /** An event that arrived mid-scan asks for exactly one more pass. */
  let rescan = false;
  /** @type {(() => void)|null} */
  let unsubscribe = null;

  /**
   * Fan the mutation out and wake the sequential driver — the two steps a bare
   * store write does NOT do. Both enrolment paths use it, so a lane's
   * registration reaches the driver by exactly the signal automatic enrolment
   * already uses (UI-jaua §5.4 step 4: no new startup signal).
   */
  function wake() {
    if (typeof deps.notifyChanged === 'function') {
      try {
        deps.notifyChanged(workspace);
      } catch {
        // A broken fanout must never break enrollment.
      }
    }
    if (typeof deps.kick === 'function') {
      try {
        Promise.resolve(deps.kick()).catch((err) => {
          log('auto-merge kick failed for %s: %o', workspace, err);
        });
      } catch (err) {
        log('auto-merge kick threw for %s: %o', workspace, err);
      }
    }
  }

  /**
   * Queue every eligible row that is not excluded, prune dead exclusions, fan
   * the result out, and wake the driver — the four steps a bare
   * `enqueueMerge()` does NOT do (UI-yk55 §4.2).
   *
   * `enqueueMerge` only persists. An enroller that called it alone would leave
   * items sitting in a durable queue nobody is draining, which reads as "the
   * automation is broken" and is the exact regression this shape exists to
   * prevent.
   *
   * @param {{ expected_revision?: number|null }} [input]
   * @returns {{ applied: boolean, conflict: boolean, queued: number, queue: Queue }}
   */
  function enroll(input = {}) {
    const snapshot = /** @type {any} */ (deps.store.snapshot(workspace));
    const rows = lane(workspace, snapshot);
    const overlaid = {
      ...snapshot,
      pr_wait: rows,
      verify_repairs: snapshot.verify_repairs
    };
    /** @type {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null, error?: string }} */
    let verify_policy = { declaration_state: 'invalid', base_sha: null };
    try {
      verify_policy = deps.verifyState();
    } catch (err) {
      // The thrown message is the only account of why the declaration is
      // unreadable; dropping it made one live refusal unexplainable (spec §6.2).
      verify_policy = {
        declaration_state: 'invalid',
        base_sha: null,
        error: err instanceof Error ? err.message : String(err)
      };
    }
    /** @type {Array<{ bead_id: string, external: boolean, head_sha: string, observed_at?: number, target_base?: string, foreign_rearm?: boolean, completion?: NonNullable<ReturnType<typeof completionIntentSeed>> }>} */
    const entries = [];
    for (const c of candidates(workspace, overlaid, verify_policy)) {
      const head_sha = headSha(c.bead_id);
      if (!head_sha) {
        // Fail closed, the merge gate's own first rule: an unreadable head
        // cannot be compared against an exclusion, so the row waits for an
        // observation instead of being queued on a guess.
        continue;
      }
      if (snapshot.auto_merge === true) {
        const completion = completionSeed(
          workspace,
          snapshot,
          c.bead_id,
          c.external
        );
        if (completion) {
          entries.push({
            ...c,
            head_sha,
            completion,
            ...(foreignCleared(c.bead_id) ? { foreign_rearm: true } : {})
          });
          continue;
        }
        if (
          !c.external ||
          !getWorkerRuntime().prObservations.get(workspace, c.bead_id)?.foreign
        ) {
          continue;
        }
      }
      const target_base = baseRef(c.bead_id);
      const observed_at = observedAt(c.bead_id);
      entries.push({
        ...c,
        head_sha,
        ...(observed_at === null ? {} : { observed_at }),
        ...(target_base === null ? {} : { target_base })
      });
    }
    const before = Array.isArray(snapshot.merge_queue)
      ? snapshot.merge_queue.length
      : 0;
    const result = deps.store.enqueueMergeAuto(workspace, {
      expected_revision:
        typeof input.expected_revision === 'number'
          ? input.expected_revision
          : null,
      entries,
      present_ids: rows.map((r) => r.bead_id)
    });
    const after =
      result.ok && Array.isArray(result.queue.merge_queue)
        ? result.queue.merge_queue.length
        : before;
    if (result.ok) {
      wake();
    }
    return {
      applied: result.ok,
      conflict: result.conflict,
      queued: Math.max(0, after - before),
      queue: result.queue
    };
  }

  /**
   * Register the armed cross-lane members that have reached PR wait
   * (UI-jaua §5.4). Runs on every pass REGARDLESS of `auto_merge`, because the
   * authority it grants is item-level and the global toggle owns automatic
   * enrolment only (UI-58w8 §1) — the same asymmetry the merge queue already
   * relies on.
   *
   * The lane overlay is deliberately not used here. `overlaidPrWait` projects
   * rows down to `{ bead_id, external }` and mixes in registry rows that have
   * no durable entry at all; the arm lives on the DURABLE `pr_wait` row, which
   * is also the only kind of row a lane can ever have armed.
   *
   * @returns {{ applied: boolean, conflict: boolean, queued: number, queue: Queue }}
   */
  /**
   * One coalesced automatic pass. A `queue-changed` that arrives while a scan
   * runs — including the one the scan itself emits — marks a single re-run
   * rather than nesting.
   */
  function scan() {
    if (scanning) {
      rescan = true;
      return;
    }
    scanning = true;
    try {
      do {
        rescan = false;
        /** @type {any} */
        const q = deps.store.snapshot(workspace);
        if (q.auto_merge !== true) {
          return;
        }
        const result = enroll();
        // Nothing enrolled and nothing pruned means no mutation and no emit, so
        // the loop that fed this one is over — that is what actually terminates
        // the recursion (§4.3).
        if (!result.applied) {
          return;
        }
      } while (rescan && !stopped);
    } catch (err) {
      // A broken enroller must leave the manual [머지] path alone.
      log('auto-merge scan failed for %s: %o', workspace, err);
    } finally {
      scanning = false;
    }
  }

  return {
    enroll,
    scan,

    start() {
      stopped = false;
      if (unsubscribe || typeof deps.subscribeQueueChanged !== 'function') {
        return;
      }
      unsubscribe = deps.subscribeQueueChanged((ws_key) => {
        if (ws_key !== workspace || stopped) {
          return;
        }
        scan();
      });
    },

    stop() {
      stopped = true;
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {
          // ignore
        }
        unsubscribe = null;
      }
    }
  };
}
