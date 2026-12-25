/**
 * The worker-queue wire shape of the placement judgment (UI-izba §4.5), and
 * the pair key both sides build it with.
 *
 * Import-free on purpose: the browser's placement computation reads the same
 * key function and the same typedefs, so no `node:` module may enter here.
 *
 * Orientation is SMALL-ID: of the two ids of a pair, `a` is the one that sorts
 * first by UTF-16 code unit (`<`, never `localeCompare`, whose result depends
 * on the locale) and `b` the other. A relation is read from that orientation:
 * `a_first` means a must land before b, whichever of the two is the candidate.
 */

/**
 * @typedef {'aggressive'|'conservative'} PlacementStrategy
 */

/**
 * A relation in small-id orientation. `unknown` is a jev answer below the
 * adoption confidence.
 *
 * @typedef {'independent'|'a_first'|'b_first'|'conflict'|'merge_only'|'unknown'} PlacementRelationKind
 */

/**
 * jev's first choice, in the same orientation.
 *
 * @typedef {'independent'|'a_first'|'b_first'|'conflict'|'merge_only'} PlacementJevChoice
 */

/**
 * jev's answer to the preference question, in the same orientation.
 *
 * @typedef {'a_better_first'|'b_better_first'|'no_preference'} PlacementPreferChoice
 */

/**
 * One pair relation of `placement_relations`.
 *
 * Fixed relations are unfinished blocks edges, direct or through other beads
 * and repositories, or a serial fallback for shared files without an answer.
 * A jev relation carries the original choice, confidence and overlap evidence
 * alongside the projected relation for the saved strategy. Both previews can
 * re-project the same evidence locally.
 *
 * `prefer` (UI-unf5 §3.3) names the side better landed first — `a` or `b`, the
 * same orientation as `a_first` — when jev's preference answer is
 * `a_better_first`/`b_better_first` at {@link PREFER_CONFIDENCE} or above;
 * `prefer_confidence` is that answer's confidence. Both are absent otherwise.
 * A blocks relation never carries a preference. A
 * preference only orders; it never bundles, lanes or moves an insert index.
 *
 * @typedef {Object} PlacementRelation
 * @property {string} a - The smaller id.
 * @property {string} b - The larger id.
 * @property {PlacementRelationKind} relation
 * @property {'fixed'|'jev'} source
 * @property {'blocks'|'file'} [basis] - Fixed relations only.
 * @property {string[]} [overlap] - The shared files of a `file` relation, or
 * the overlap prefixes of a jev relation whose declared scopes overlap.
 * @property {string[]} [shared_files] - Exact file matches, distinct from folder prefixes.
 * @property {string} [file_fallback] - judging, material_missing or the failure reason.
 * @property {true} [overlap_guard] - A jev relation on an overlapping pair
 * that became `conflict` because the answer fell short of its threshold.
 * @property {true} [in_lane] - In-lane `blocks` edges only.
 * @property {number|null} confidence
 * @property {PlacementJevChoice|null} jev_choice
 * @property {number|null} judged_at
 * @property {'a'|'b'} [prefer] - The side better landed first.
 * @property {number} [prefer_confidence]
 */

/**
 * The state of one placeable candidate's recommendation.
 *
 * @typedef {'ready'|'pending'|'unavailable'|'fixed_only'|'no_counterpart'} PlacementState
 */

/**
 * One candidate entry of `placement_status`.
 *
 * - `ready`: every pair that needs jev has an answer (any confidence).
 * - `pending`: some such pair has no answer yet; `reason` is
 *   `material_missing` when a pair waits on issue material, else `judging`.
 * - `unavailable`: some such pair failed; `reason` is `key_missing`,
 *   `http_<status>`, `timeout`, `connection_failed` or `schema_mismatch`.
 * - `fixed_only`: every pair is decided by a fixed condition (`blocks` or a
 *   shared file).
 * - `no_counterpart`: nothing to compare against.
 *
 * `done`/`total` count the pairs that need jev (answered / all) and are present
 * whenever `total` > 0, so the browser can say "3쌍 중 1쌍 완료".
 *
 * When only same-file pairs are pending the conservative preview can use
 * their fixed serial fallback. The underlying counts remain available.
 *
 * @typedef {Object} PlacementStatus
 * @property {PlacementState} state
 * @property {true} [only_files_pending]
 * @property {string} [reason]
 * @property {number} [done]
 * @property {number} [total]
 */

/**
 * The workspace's jev judgment progress: `total` counts the distinct pairs that
 * need jev (a pair two candidates share counts once), `done` those already
 * settled — answered, failed or waiting on a missing key. `done < total` means
 * some pair is still being judged or waits on its material.
 *
 * @typedef {Object} PlacementProgress
 * @property {number} done
 * @property {number} total
 */

/**
 * The worker-queue snapshot fields. All are absent on a server without the
 * feature (or with it uninstalled), which the browser reads as "draw no
 * [추천 배치]". A placeable candidate with no `placement_status` entry is 모름
 * and draws no [추천 배치] either.
 *
 * @typedef {Object} PlacementWire
 * @property {Record<string, PlacementRelation>} placement_relations - Keyed by
 * {@link placementPairKey}.
 * @property {Record<string, PlacementStatus>} placement_status - Keyed by
 * candidate bead id.
 * @property {Record<string,number>} [placement_priority]
 * @property {string[]} [placement_foundation]
 * @property {Record<string, PlacementStatus>} [placement_waiting_status]
 * @property {PlacementProgress} placement_progress
 */

/**
 * A jev answer is adopted at this confidence or above, matching the workflow
 * judge policy's `providers.jev.thresholds.bind_authoritative`.
 *
 * @type {number}
 */
export const ADOPT_CONFIDENCE = 0.8;

/**
 * On a conservative folder overlap, `independent` is adopted only at this
 * confidence or above (UI-lsr4 §3.2); a shorter answer is a guarded conflict.
 *
 * @type {number}
 */
export const OVERLAP_INDEPENDENT_CONFIDENCE = 0.9;

/**
 * An unadopted non-`independent` first choice at this confidence or above is
 * shown as a 참고 line (never used for placement). The browser applies it; the
 * value rides here so both sides read one number.
 *
 * @type {number}
 */
export const REFERENCE_CONFIDENCE = 0.5;

/**
 * A preference answer (`a_better_first`/`b_better_first`) is adopted as a
 * relation's `prefer` at this confidence or above (UI-unf5 §3.1). Lower than
 * {@link ADOPT_CONFIDENCE} on purpose: a preference only orders what nothing
 * else orders, while an adopted order answer serializes the pair.
 *
 * @type {number}
 */
export const PREFER_CONFIDENCE = 0.7;

/** @param {unknown} value
 * @returns {value is PlacementStrategy}
 */
export function isPlacementStrategy(value) {
  return value === 'aggressive' || value === 'conservative';
}

/** @param {unknown} value
 * @returns {PlacementStrategy}
 */
export function placementStrategy(value) {
  return isPlacementStrategy(value) ? value : 'aggressive';
}

/**
 * Keep the evidence intact when switching the strategy in a preview.
 *
 * @param {PlacementRelation} raw
 * @param {PlacementStrategy} strategy
 * @returns {PlacementRelation}
 */
export function projectRelation(raw, strategy) {
  if (raw.source !== 'jev' || !raw.jev_choice || raw.confidence === null) {
    return raw;
  }
  const evidence = { ...raw };
  delete evidence.overlap_guard;
  const { jev_choice: choice, confidence } = raw;
  const file = !!raw.shared_files?.length;
  const guarded = strategy === 'conservative' && !!raw.overlap?.length;
  const threshold =
    guarded && !file && choice === 'independent'
      ? OVERLAP_INDEPENDENT_CONFIDENCE
      : ADOPT_CONFIDENCE;
  if (confidence < threshold) {
    return file || guarded
      ? { ...evidence, relation: 'conflict', overlap_guard: true }
      : { ...evidence, relation: 'unknown' };
  }
  const serialize =
    strategy === 'conservative' &&
    (choice === 'merge_only' || (file && choice === 'independent'));
  return { ...evidence, relation: serialize ? 'conflict' : choice };
}

/**
 * @param {PlacementStatus} status
 * @param {PlacementStrategy} strategy
 * @returns {PlacementStatus}
 */
export function projectStatus(status, strategy) {
  if (!status.only_files_pending) {
    return status;
  }
  const { done, total, only_files_pending } = status;
  return strategy === 'aggressive'
    ? { state: 'pending', reason: 'judging', done, total, only_files_pending }
    : { state: done ? 'ready' : 'fixed_only', done, total, only_files_pending };
}

/**
 * @param {Record<string, PlacementStatus>|undefined} statuses
 * @param {PlacementStrategy} strategy
 * @returns {Record<string, PlacementStatus>}
 */
export function projectStatuses(statuses, strategy) {
  return Object.fromEntries(
    Object.entries(statuses || {}).map(([id, status]) => [
      id,
      projectStatus(status, strategy)
    ])
  );
}

/** @type {string} Separator of a pair key; never part of a bead id. */
export const PAIR_KEY_SEPARATOR = '|';

/**
 * The two ids of a pair in small-id orientation.
 *
 * @param {string} x
 * @param {string} y
 * @returns {[string, string]}
 */
export function orientPair(x, y) {
  return x < y ? [x, y] : [y, x];
}

/**
 * The `placement_relations` key of a pair: `<a>|<b>` with a < b, so either
 * argument order yields the same key.
 *
 * @param {string} x
 * @param {string} y
 * @returns {string}
 */
export function placementPairKey(x, y) {
  const [a, b] = orientPair(x, y);
  return `${a}${PAIR_KEY_SEPARATOR}${b}`;
}
