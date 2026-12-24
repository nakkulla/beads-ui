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
import { prHoldOf } from './merge-gate.js';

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
 * @property {import('./gh.js').GithubFailureClass} [failure_class]
 * @property {PrDetail|null} pr - Last successfully observed PR detail.
 * @property {string} [implementation_review]
 * @property {string|null} [shared_review]
 * @property {ReviewReceiptObservation|null} review_receipt - Workflow review
 * state from the same poll pass, bound to the observed head SHA.
 * @property {VerifyObservation|null} verify - Last local verification result.
 * @property {ForeignObservation|null} [foreign] - The pinned foreign target
 * this bead's PR was observed through (UI-k467), or absent.
 * @property {string|null} [session_base_sha] - Observed base tip for a same-repo session PR.
 * @property {string|null} [verification_base_sha]
 * @property {boolean} [verification_deferred]
 * @property {{ pr_number: number, head_sha: string, reason: string }} [review_action]
 * @property {import('./merge-gate.js').MergeDecision} [merge_decision] - Whether
 * the user still has to decide the merge (UI-yvny §3), judged from the issue
 * this pass read. Absent when it read none, and then nothing is enrolled from
 * the record.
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
  /** @type {Map<string, { entry: PrObservationEntry, pr_order: number, verify_order: number }>} */
  const display = new Map();
  /** @type {WeakMap<PrDetail, number>} */
  const read_order = new WeakMap();
  let sequence = 0;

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
     * Stamp the read before awaiting GitHub, since a later metadata lookup can
     * keep an old PR observation in flight after another reader has advanced.
     */
    beginPrRead() {
      const order = ++sequence;
      return Object.assign(
        (/** @type {PrDetail} */ pr) => read_order.set(pr, order),
        { order }
      );
    },

    beginVerifyRead() {
      return ++sequence;
    },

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
     * @param {{ error?: string|null, failure_class?: import('./gh.js').GithubFailureClass, pr?: PrDetail|null, implementation_review?:string, review_receipt?: ReviewReceiptObservation|null, foreign?: ForeignObservation|null, session_base_sha?: string|null, verification_base_sha?: string|null, review_observed?: boolean, presentation_only?: boolean, read_order?: number, merge_decision?: import('./merge-gate.js').MergeDecision|null }} input
     * @returns {PrObservationEntry}
     */
    record(workspace, bead_id, input) {
      // Suppressed while a [폐기] transition is in flight — see `discarding`.
      if (discarding.has(discardKey(workspace, bead_id))) {
        return laneFor(workspace).get(bead_id) || emptyEntry(bead_id);
      }
      const lane = laneFor(workspace);
      const prior = lane.get(bead_id) || null;
      const key = discardKey(workspace, bead_id);
      const current = display.get(key);
      const shown = current?.entry;
      const pr = input.pr;
      const order =
        input.read_order ?? (pr ? read_order.get(pr) : undefined) ?? ++sequence;
      if (pr && !read_order.has(pr)) {
        read_order.set(pr, order);
      }
      const same_pr =
        pr?.state === 'OPEN' &&
        !!shown?.pr &&
        shown.pr.url === pr.url &&
        shown.pr.head_sha === pr.head_sha &&
        shown.pr.base_ref === pr.base_ref;
      const review = input.review_receipt;
      const review_observed =
        input.review_observed !== false &&
        review &&
        review.head_sha === pr?.head_sha &&
        review.state !== 'undetermined';
      const review_action =
        pr?.state !== 'OPEN' ||
        prHoldOf(pr, input.merge_decision) ||
        pr.merge_state_status !== 'CLEAN' ||
        pr.mergeable !== 'MERGEABLE'
          ? null
          : review_observed
            ? !input.error &&
              pr.number !== null &&
              ['missing', 'invalid', 'stale'].includes(review.state)
              ? {
                  pr_number: pr.number,
                  head_sha: pr.head_sha,
                  reason: `review_receipt_${review.state}`
                }
              : null
            : same_pr
              ? shown?.review_action
              : null;
      /** @type {PrObservationEntry} */
      const next = {
        bead_id,
        observed_at: now(),
        error: input.error ?? null,
        ...(input.failure_class ? { failure_class: input.failure_class } : {}),
        pr: input.pr ?? null,
        review_receipt: input.review_receipt ?? null,
        implementation_review:
          input.implementation_review ??
          (same_pr ? shown?.implementation_review : undefined),
        shared_review: review_observed
          ? review.state.startsWith('shared_spec_')
            ? review.state
            : null
          : same_pr
            ? shown?.shared_review
            : null,
        verify: prior ? prior.verify : null,
        ...(same_pr &&
        prior?.verification_deferred &&
        prior.pr?.url === pr.url &&
        prior.pr?.head_sha === pr.head_sha &&
        prior.pr?.base_ref === pr.base_ref &&
        (input.verification_base_sha === undefined ||
          input.verification_base_sha === prior.verification_base_sha)
          ? { verification_deferred: true }
          : {}),
        ...(review_action ? { review_action } : {}),
        ...(input.verification_base_sha !== undefined
          ? { verification_base_sha: input.verification_base_sha }
          : same_pr && shown?.verification_base_sha !== undefined
            ? { verification_base_sha: shown.verification_base_sha }
            : {}),
        ...(input.merge_decision
          ? { merge_decision: input.merge_decision }
          : {}),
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
      if (!current || order >= current.pr_order) {
        if (!input.presentation_only) {
          lane.set(bead_id, next);
        }
        display.set(key, {
          entry: { ...next, verify: shown ? shown.verify : next.verify },
          pr_order: order,
          verify_order: current?.verify_order ?? 0
        });
      }
      return next;
    },

    /**
     * Record a local verification result against the SHA it ran on.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {VerifyObservation} verify
     * @param {number} [order]
     */
    recordVerify(workspace, bead_id, verify, order = ++sequence) {
      const key = discardKey(workspace, bead_id);
      const current = display.get(key);
      if (discarding.has(key) || (current && order < current.verify_order)) {
        return;
      }
      const lane = laneFor(workspace);
      const prior = lane.get(bead_id) || null;
      lane.set(bead_id, {
        ...(prior || emptyEntry(bead_id)),
        verify
      });
      const shown = current?.entry;
      if (
        current &&
        shown &&
        shown.pr?.head_sha === verify.head_sha &&
        (!shown.verification_base_sha ||
          shown.verification_base_sha === verify.effective_base_sha) &&
        (!shown.foreign?.base_sha ||
          shown.foreign.base_sha === verify.effective_base_sha) &&
        (!shown.verify ||
          shown.verify.operation_id !== verify.operation_id ||
          shown.verify.at <= verify.at ||
          shown.verify.head_sha !== verify.head_sha)
      ) {
        current.entry = { ...shown, verify };
        current.verify_order = order;
      }
    },

    /**
     * @param {string} workspace
     * @param {string} bead_id
     * @param {PrDetail} pr
     * @param {string} sha
     * @param {boolean} [deferred]
     */
    recordVerifyTarget(workspace, bead_id, pr, sha, deferred = false) {
      const record = laneFor(workspace).get(bead_id);
      if (
        record?.pr === pr &&
        !discarding.has(discardKey(workspace, bead_id))
      ) {
        laneFor(workspace).set(bead_id, {
          ...record,
          ...(deferred ? { verification_deferred: true } : {}),
          verification_base_sha: sha
        });
      }
      const key = discardKey(workspace, bead_id);
      const current = display.get(key);
      const shown = current?.entry;
      if (current && shown?.pr === pr) {
        current.entry = { ...shown, verification_base_sha: sha };
      }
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
          display.delete(discardKey(workspace, id));
        }
      }
    },

    /**
     * All observations for a workspace, keyed by bead id. A plain read — no
     * query, no mutation — so the ws snapshot decoration can call it freely.
     *
     * @param {string} workspace
     * @param {boolean} [presentation]
     * @returns {Record<string, PrObservationEntry>}
     */
    snapshot(workspace, presentation = false) {
      /** @type {Record<string, PrObservationEntry>} */
      const out = {};
      for (const [id, entry] of laneFor(workspace)) {
        out[id] = presentation
          ? display.get(discardKey(workspace, id))?.entry || entry
          : entry;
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
      display.delete(discardKey(workspace, bead_id));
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
      display.clear();
      discarding.clear();
    }
  };
}
