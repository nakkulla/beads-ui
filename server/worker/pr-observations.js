/**
 * In-memory PR observation cache (worker-phase2 §4 / 부록 B.3).
 *
 * What the server has SEEN on GitHub for the beads sitting in `pr_wait`: PR
 * state, mergeability, and head SHA, plus the optional local verification
 * receipt.
 *
 * DELIBERATELY NON-PERSISTENT. None of this goes into `queue.json`: it is an
 * observation of a remote system, not queue placement, and a stale observation
 * replayed from disk after a restart is exactly the "stale green" §5 forbids.
 * Losing the cache on restart is CORRECT — the poller re-observes within one
 * interval, and a missing verify result re-runs verification instead of
 * passing the gate (spec §11.9).
 *
 * Every record is BOUND TO A HEAD SHA. The gate compares that binding against
 * the currently observed head, so a green earned on an older commit cannot
 * satisfy the gate after the branch advances.
 *
 * @import { PrDetail } from './gh.js'
 */
import path from 'node:path';

/**
 * A local `verify_cmd` run result, bound to the head SHA it ran against.
 *
 * @typedef {Object} VerifyObservation
 * @property {string} head_sha - The SHA the detached worktree was pinned to.
 * @property {string} [operation_id]
 * @property {string} [effective_base_sha]
 * @property {string} [candidate_tree_sha]
 * @property {string} [script_object_type]
 * @property {string} [script_mode]
 * @property {string} [script_blob_sha]
 * @property {string} [state]
 * @property {boolean} ok - Whether the command exited 0 in time.
 * @property {string} reason - `ok` or one of the verify-cmd failure reasons.
 * @property {number} at - Epoch ms the run finished.
 * @property {string} [output_tail] - Bounded failure output for repair evidence.
 * @property {string} [log_path] - Full-output log path when one was written.
 */

/**
 * @typedef {Object} ReviewReceiptObservation
 * @property {import('./merge-gate.js').CurrentState} state
 * @property {string} head_sha
 */

/**
 * What a pinned foreign PR's observation adds (UI-k467 §3.3): the target the
 * PR was read in, and the `foreign_handoff` cause this turn judged, if any.
 *
 * @typedef {Object} ForeignObservation
 * @property {string} slug - `owner/repo` (gh's `--repo` spelling).
 * @property {string} repo_name - The repository name alone.
 * @property {string} base - `foreign_base`.
 * @property {string} path - `foreign_path`.
 * @property {string|null} handoff - The `foreign_handoff` cause, or null.
 * @property {string|null} base_sha - The fetched `foreign_base` tip this turn
 * judged against, when it got that far.
 * @property {boolean|null} verify_declared - Whether that tip declares
 * `[verify]`; null when not judged.
 */

/**
 * One bead's observation record.
 *
 * @typedef {Object} PrObservationEntry
 * @property {string} bead_id - The observed bead.
 * @property {number} observed_at - Epoch ms of the last completed observation.
 * @property {string|null} error - Observation failure reason, or null. A
 * non-null value makes the merge gate UNDECIDABLE — it is never read as "no
 * signal" (worker-phase2 §5).
 * @property {PrDetail|null} pr - Last successfully observed PR detail.
 * @property {ReviewReceiptObservation|null} review_receipt - Workflow review
 * state from the same poll pass, bound to the observed head SHA.
 * @property {VerifyObservation|null} verify - Last local verification result.
 * @property {ForeignObservation|null} [foreign] - The pinned foreign target
 * this bead's PR was observed through (UI-k467), or absent.
 * @property {string|null} [session_base_sha] - Observed base tip for a same-repo session PR.
 */

/**
 * Create a PR observation cache. One instance is held process-wide by the
 * worker runtime so the poller (writer) and the ws snapshot decoration
 * (reader) see the same observations.
 *
 * @param {{ now?: () => number }} [options]
 */
export function createPrObservationStore(options = {}) {
  const now = options.now || (() => Date.now());

  /** @type {Map<string, Map<string, PrObservationEntry>>} */
  const by_workspace = new Map();

  /**
   * Beads whose [폐기] transition is IN FLIGHT, keyed `<workspace>\0<bead>`.
   *
   * This is the barrier that makes worker-phase2 §4's "a discard's own close is
   * not the poller's CLOSED case" structural rather than a timing hope. A
   * discard closes the PR first and only then removes the bead from `pr_wait`; a
   * poll pass landing inside that window would otherwise observe `state: CLOSED`
   * and publish "PR closed — 사람 처분 대기" for a bead the server itself just
   * abandoned on purpose. While a bead is marked, {@link record} /
   * {@link recordVerify} are NO-OPS, so no such observation can ever be written,
   * and the mark is taken BEFORE the `gh pr close` and released only after the
   * atomic lane removal (or after a failed discard leaves the bead in place).
   *
   * @type {Set<string>}
   */
  const discarding = new Set();

  /**
   * @param {string} workspace
   * @param {string} bead_id
   * @returns {string}
   */
  function discardKey(workspace, bead_id) {
    return `${path.resolve(String(workspace || ''))}\u0000${bead_id}`;
  }

  /**
   * The "nothing observed" record a SUPPRESSED write reports back. The merge
   * gate reads it as 관측 대기 (disabled) — never as a signal, and never as
   * "PR closed".
   *
   * @param {string} bead_id
   * @returns {PrObservationEntry}
   */
  function emptyEntry(bead_id) {
    return {
      bead_id,
      observed_at: 0,
      error: null,
      pr: null,
      review_receipt: null,
      verify: null
    };
  }

  /**
   * Workspace keys are RESOLVED, exactly like the queue store's, so the poller
   * (which keys on the resolved attachment root) and the ws snapshot
   * decoration (which keys on the connection's workspace root) can never end up
   * writing and reading two different lanes for the same workspace.
   *
   * @param {string} workspace
   * @returns {Map<string, PrObservationEntry>}
   */
  function laneFor(workspace) {
    const key = path.resolve(String(workspace || ''));
    let lane = by_workspace.get(key);
    if (!lane) {
      lane = new Map();
      by_workspace.set(key, lane);
    }
    return lane;
  }

  return {
    /**
     * One bead's record, or null when nothing has been observed yet.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {PrObservationEntry|null}
     */
    get(workspace, bead_id) {
      return laneFor(workspace).get(bead_id) || null;
    },

    /**
     * Record a completed observation pass for one bead. The verify result is
     * PRESERVED across passes: it is bound to a SHA of its own and is not part
     * of what a poll observes, so a fresh poll must not erase it (that would
     * re-run a 10-minute test suite every interval).
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {{ error?: string|null, pr?: PrDetail|null, review_receipt?: ReviewReceiptObservation|null, foreign?: ForeignObservation|null, session_base_sha?: string|null }} input
     * @returns {PrObservationEntry}
     */
    record(workspace, bead_id, input) {
      // Suppressed while a [폐기] transition is in flight — see `discarding`.
      if (discarding.has(discardKey(workspace, bead_id))) {
        return laneFor(workspace).get(bead_id) || emptyEntry(bead_id);
      }
      const lane = laneFor(workspace);
      const prior = lane.get(bead_id) || null;
      /** @type {PrObservationEntry} */
      const next = {
        bead_id,
        observed_at: now(),
        error: input.error ?? null,
        pr: input.pr ?? null,
        review_receipt: input.review_receipt ?? null,
        verify: prior ? prior.verify : null,
        ...(input.foreign ? { foreign: input.foreign } : {}),
        ...(input.session_base_sha !== undefined
          ? { session_base_sha: input.session_base_sha }
          : prior?.pr?.url === input.pr?.url &&
              prior?.pr?.head_sha === input.pr?.head_sha &&
              prior?.pr?.base_ref === input.pr?.base_ref &&
              prior?.session_base_sha !== undefined
            ? { session_base_sha: prior.session_base_sha }
            : {})
      };
      lane.set(bead_id, next);
      return next;
    },

    /**
     * Record a local verification result against the SHA it ran on.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {VerifyObservation} verify
     */
    recordVerify(workspace, bead_id, verify) {
      if (discarding.has(discardKey(workspace, bead_id))) {
        return;
      }
      const lane = laneFor(workspace);
      const prior = lane.get(bead_id) || null;
      lane.set(bead_id, {
        bead_id,
        observed_at: prior ? prior.observed_at : 0,
        error: prior ? prior.error : null,
        pr: prior ? prior.pr : null,
        review_receipt: prior ? prior.review_receipt : null,
        verify,
        ...(prior?.foreign ? { foreign: prior.foreign } : {}),
        ...(prior?.session_base_sha !== undefined
          ? { session_base_sha: prior.session_base_sha }
          : {})
      });
    },

    /**
     * Drop observations for beads no longer in `pr_wait` (a merge, a discard,
     * or a manual queue removal), so the cache cannot outlive the lane it
     * describes.
     *
     * @param {string} workspace
     * @param {string[]} bead_ids - The beads currently in `pr_wait`.
     */
    prune(workspace, bead_ids) {
      const keep = new Set(bead_ids);
      const lane = laneFor(workspace);
      for (const id of Array.from(lane.keys())) {
        if (!keep.has(id)) {
          lane.delete(id);
        }
      }
    },

    /**
     * All observations for a workspace, keyed by bead id. A plain read — no
     * query, no mutation — so the ws snapshot decoration can call it freely.
     *
     * @param {string} workspace
     * @returns {Record<string, PrObservationEntry>}
     */
    snapshot(workspace) {
      /** @type {Record<string, PrObservationEntry>} */
      const out = {};
      for (const [id, entry] of laneFor(workspace)) {
        out[id] = entry;
      }
      return out;
    },

    /**
     * Open the [폐기] barrier for a bead: drop whatever was observed and
     * refuse every further write until {@link clearDiscarding} (worker-phase2
     * §4/§6). Called BEFORE the discard's `gh pr close`, so the CLOSED state
     * that close produces can never be recorded, let alone published as "PR
     * closed — awaiting a human".
     *
     * @param {string} workspace
     * @param {string} bead_id
     */
    markDiscarding(workspace, bead_id) {
      discarding.add(discardKey(workspace, bead_id));
      laneFor(workspace).delete(bead_id);
    },

    /**
     * Close the barrier. Called after the atomic lane removal (the bead is out
     * of `pr_wait`, so the poller no longer observes it at all) — or after a
     * failed discard that left the bead in place, where re-observation is what
     * the human needs to see the real state.
     *
     * @param {string} workspace
     * @param {string} bead_id
     */
    clearDiscarding(workspace, bead_id) {
      discarding.delete(discardKey(workspace, bead_id));
    },

    /**
     * Whether a bead's discard transition is in flight (test/diagnostic read).
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {boolean}
     */
    isDiscarding(workspace, bead_id) {
      return discarding.has(discardKey(workspace, bead_id));
    },

    /**
     * Drop everything (server restart semantics; test hook).
     */
    clear() {
      by_workspace.clear();
      discarding.clear();
    }
  };
}
