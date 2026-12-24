/**
 * The review condition a person passed for one commit of one PR
 * (worker-force-api spec §3, review hold `release`). Every place that judges a
 * review receipt for a merge asks here, so a gate computed again — or after a
 * restart — reads the same waiver. The pre-merge verification, the shared
 * design and the execution receipt keep their own conditions.
 *
 * @import { CurrentState } from '../merge-gate.js'
 * @import { ReviewWaiver } from './records.js'
 */

/**
 * The receipt verdicts a waiver stands in for. `shared_spec_*` is another
 * condition: a changed shared design is passed only by forcing the merge.
 *
 * @type {ReadonlySet<string>}
 */
const WAIVABLE_STATES = new Set([
  'missing',
  'stale',
  'invalid',
  'undetermined',
  'spec_id_missing'
]);

/**
 * Every reason a merge hold on the review receipt alone is written with. The
 * exit table offers `release` for exactly these.
 *
 * @type {ReadonlyArray<string>}
 */
export const WAIVABLE_REVIEW_HOLDS = Object.freeze([
  'spec_id_missing',
  ...[...WAIVABLE_STATES].map((state) => `review_receipt_${state}`)
]);

/**
 * Whether a merge hold stands on the review receipt alone.
 *
 * @param {unknown} reason
 */
export function isWaivableReviewHold(reason) {
  return WAIVABLE_REVIEW_HOLDS.includes(String(reason));
}

/**
 * The review verdict after a person's waiver.
 *
 * @template {CurrentState} T
 * @param {ReviewWaiver|null|undefined} waiver
 * @param {{ pr_number?: number|null, head_sha: string }} seen - The PR and
 * commit being judged now.
 * @param {T} state
 * @returns {T|'current'}
 */
export function waivedReviewState(waiver, seen, state) {
  return waiver &&
    WAIVABLE_STATES.has(state) &&
    waiver.head_sha === String(seen.head_sha || '').toLowerCase() &&
    (typeof seen.pr_number !== 'number' || waiver.pr_number === seen.pr_number)
    ? 'current'
    : state;
}

/**
 * Judge a review verdict against the waiver the queue holds right now. Another
 * commit on the PR ends the waiver first, so moving the branch back does not
 * bring it to life again.
 *
 * @param {{ snapshot: (workspace: string) => { review_waivers?: Record<string, ReviewWaiver> }, expireReviewWaiver?: (workspace: string, bead_id: string, head_sha: string) => void }} store
 * @param {string} workspace
 * @param {string} bead_id
 * @param {{ pr_number?: number|null, head_sha: string }} seen
 * @param {CurrentState} state
 * @returns {CurrentState}
 */
export function judgeWaivedReview(store, workspace, bead_id, seen, state) {
  store.expireReviewWaiver?.(workspace, bead_id, seen.head_sha);
  return waivedReviewState(
    store.snapshot(workspace).review_waivers?.[bead_id],
    seen,
    state
  );
}
