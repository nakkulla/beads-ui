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
 * It never calls `merge()`. The driver remains the single caller (UI-5v7d),
 * so every automatically enrolled item is re-gated at its turn.
 * Automatic enrollment also accepts review holds that have a completion seed.
 * Bulk clicks use the ordinary merge candidates.
 *
 * @import { Queue } from './queue-store.js'
 */
import { foreignHandoffCleared } from './foreign-handoff.js';
import {
  completionIntentSeed,
  isSessionPrWaitRow,
  mergeQueueCandidates,
  observedAtOf,
  observedBaseRef,
  observedHeadSha,
  overlaidPrWait
} from './merge-candidates.js';
import {
  ATTEMPT_BASE_MISSING,
  REVIEW_HOLD_CANCELLED,
  SESSION_BASE_UNREADABLE
} from './queue-store.js';
import { getWorkerRuntime } from './runtime.js';

/**
 * @param {import('./gh.js').PrDetail|null|undefined} pr
 */
function conflicting(pr) {
  return (
    pr?.state === 'OPEN' &&
    (pr.mergeable === 'CONFLICTING' || pr.merge_state_status === 'DIRTY')
  );
}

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
 *   sessionPrLeftWait?: (bead_id: string, cancelled_at: number) => boolean,
 *   candidates?: typeof mergeQueueCandidates,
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

  function notify() {
    if (typeof deps.notifyChanged === 'function') {
      try {
        deps.notifyChanged(workspace);
      } catch {
        // A broken fanout must never break enrollment.
      }
    }
  }

  function wake() {
    notify();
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
   * @param {Queue} queue
   * @param {Array<{ bead_id: string }>} rows
   */
  function reviewCancelObservations(queue, rows) {
    const present = new Set(rows.map((row) => row.bead_id));
    /** @type {NonNullable<Parameters<typeof deps.store.enqueueMergeAuto>[1]['review_cancel_observations']>} */
    const observed = {};
    for (const [bead_id, skip] of Object.entries(queue.auto_merge_skips)) {
      if (skip.reason !== REVIEW_HOLD_CANCELLED) {
        continue;
      }
      if (present.has(bead_id)) {
        observed[bead_id] = {
          head_sha: headSha(bead_id),
          observed_at: observedAt(bead_id)
        };
      } else if (
        !queue.completion_intents[bead_id]?.session_pr ||
        deps.sessionPrLeftWait?.(bead_id, skip.at)
      ) {
        observed[bead_id] = null;
      }
    }
    return observed;
  }

  /**
   * Why a row that passed the merge gate has nothing to build its completion
   * root from (UI-o4po). Null while the row is not one a merge waits on, or
   * while the next observation may still supply the missing part.
   *
   * @param {ReturnType<typeof mergeQueueCandidates>[number]} candidate
   * @param {boolean} session
   * @param {import('./pr-observations.js').PrObservationEntry|null} observed
   * @returns {string|null}
   */
  function missingGround(candidate, session, observed) {
    if (
      candidate.review_hold ||
      candidate.repairable ||
      observed?.pr?.state !== 'OPEN' ||
      conflicting(observed.pr)
    ) {
      return null;
    }
    if (!session) {
      return ATTEMPT_BASE_MISSING;
    }
    return observed.session_base_sha === null ? SESSION_BASE_UNREADABLE : null;
  }

  /**
   * Leave the reason on the card of each row that could not be enrolled. The
   * record ends with the head it names or with the enrollment itself, and it
   * never touches a row somebody already queued.
   *
   * @param {Array<{ bead_id: string, head_sha: string, reason: string }>} rows
   * @returns {boolean} Whether a reason was written.
   */
  function recordMissingGrounds(rows) {
    let recorded = false;
    for (const row of rows) {
      const queue = deps.store.snapshot(workspace);
      if (
        queue.auto_merge !== true ||
        queue.completion_intents[row.bead_id] ||
        queue.auto_merge_skips[row.bead_id]?.head_sha === row.head_sha ||
        queue.merge_queue.some((entry) => entry.bead_id === row.bead_id)
      ) {
        continue;
      }
      recorded = deps.store.recordMergeSkip(workspace, row).ok || recorded;
    }
    if (recorded) {
      notify();
    }
    return recorded;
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
   * @param {{ expected_revision?: number|null, targets?:string[] }} [input]
   * @returns {{ applied: boolean, conflict: boolean, queued: number, queue: Queue }}
   */
  function enroll(input = {}) {
    const snapshot = deps.store.snapshot(workspace);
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
    /** @type {Parameters<typeof deps.store.enqueueMergeAuto>[1]['entries']} */
    const entries = [];
    /** @type {Parameters<typeof recordMissingGrounds>[0]} */
    const ungrounded = [];
    const include_review_holds =
      snapshot.auto_merge === true &&
      typeof input.expected_revision !== 'number';
    for (const c of candidates(workspace, overlaid, verify_policy, {
      include_review_holds
    })) {
      if (input.targets && !input.targets.includes(c.bead_id)) {
        continue;
      }
      const head_sha = headSha(c.bead_id);
      if (!head_sha) {
        // Fail closed, the merge gate's own first rule: an unreadable head
        // cannot be compared against an exclusion, so the row waits for an
        // observation instead of being queued on a guess.
        continue;
      }
      if (snapshot.auto_merge === true) {
        const observed = getWorkerRuntime().prObservations.get(
          workspace,
          c.bead_id
        );
        const session = c.external || isSessionPrWaitRow(snapshot, c.bead_id);
        if (session && conflicting(observed?.pr)) {
          // A session PR's conflict waits for a person, placed or not.
          continue;
        }
        const completion = completionSeed(
          workspace,
          snapshot,
          c.bead_id,
          c.external
        );
        if (completion) {
          // The origin lookup and verification can straddle a base update.
          const intent = snapshot.completion_intents[c.bead_id];
          if (
            session &&
            intent?.session_pr &&
            intent.phase === 'holding' &&
            completion.subject.merged_sha === null &&
            verify_policy.declaration_state === 'present' &&
            completion.subject.base_sha !== verify_policy.base_sha
          ) {
            continue;
          }
          const target_base = c.review_hold ? baseRef(c.bead_id) : null;
          const observed_at = c.review_hold ? observedAt(c.bead_id) : null;
          if (
            c.review_hold &&
            (!include_review_holds ||
              target_base !== completion.target_base ||
              head_sha !== completion.subject.head_sha)
          ) {
            continue;
          }
          entries.push({
            ...c,
            external: session,
            head_sha,
            completion,
            ...(target_base === null ? {} : { target_base }),
            ...(observed_at === null ? {} : { observed_at }),
            ...(foreignCleared(c.bead_id) ? { foreign_rearm: true } : {})
          });
          continue;
        }
        if (c.review_hold || !session || !observed?.foreign) {
          const reason = missingGround(c, session, observed);
          if (reason !== null) {
            ungrounded.push({ bead_id: c.bead_id, head_sha, reason });
          }
          continue;
        }
      }
      if (c.review_hold) {
        continue;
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
      present_ids: rows.map((r) => r.bead_id),
      review_cancel_observations: reviewCancelObservations(snapshot, rows)
    });
    const after =
      result.ok && Array.isArray(result.queue.merge_queue)
        ? result.queue.merge_queue.length
        : before;
    if (result.ok) {
      wake();
    }
    const recorded = !result.conflict && recordMissingGrounds(ungrounded);
    return {
      applied: result.ok,
      conflict: result.conflict,
      queued: Math.max(0, after - before),
      queue: recorded ? deps.store.snapshot(workspace) : result.queue
    };
  }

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
        const q = deps.store.snapshot(workspace);
        if (q.auto_merge !== true) {
          if (
            Object.values(q.auto_merge_skips).some(
              (skip) => skip.reason === REVIEW_HOLD_CANCELLED
            )
          ) {
            const result = deps.store.enqueueMergeAuto(workspace, {
              entries: [],
              review_cancel_observations: reviewCancelObservations(
                q,
                lane(workspace, q)
              )
            });
            if (result.ok) {
              notify();
            }
          }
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
