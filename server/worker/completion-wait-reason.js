/**
 * Which reason a `waiting_metadata` completion root is waiting on right now.
 * Pure and dependency-free: the merge driver, the completion coordinator and
 * the Worker tab all read this one rule.
 */

export const AUTO_REVIEW_HOLD_REASONS = new Set([
  'review_receipt_missing',
  'review_receipt_stale',
  'review_receipt_invalid'
]);
export const REVIEW_HOLD_REASONS = new Set([
  ...AUTO_REVIEW_HOLD_REASONS,
  'shared_spec_unavailable',
  'shared_spec_changed',
  'review_receipt_undetermined'
]);

/**
 * @typedef {{ phase?: unknown, auto_resolution?: { class?: unknown, origin_reason?: unknown, last_error?: unknown }|null }} MetadataWaitIntent
 */

/**
 * A `last_error` is the current verdict only when it is itself a metadata
 * wait. A failed read keeps the reason the root was last proven to wait on.
 *
 * @param {unknown} reason
 * @returns {reason is string}
 */
export function isMetadataWaitVerdict(reason) {
  return (
    typeof reason === 'string' &&
    (REVIEW_HOLD_REASONS.has(reason) ||
      reason === 'spec_id_missing' ||
      reason.startsWith('receipt_unbacked:'))
  );
}

/**
 * @param {MetadataWaitIntent|null|undefined} intent
 * @returns {string|null}
 */
export function completionMetadataWaitReason(intent) {
  const resolution = intent?.auto_resolution;
  if (
    intent?.phase !== 'waiting_metadata' ||
    resolution?.class !== 'metadata_watch'
  ) {
    return null;
  }
  if (isMetadataWaitVerdict(resolution.last_error)) {
    return resolution.last_error;
  }
  return typeof resolution.origin_reason === 'string'
    ? resolution.origin_reason
    : null;
}

/**
 * @param {MetadataWaitIntent|null|undefined} intent
 * @returns {string|null}
 */
export function completionReviewWaitReason(intent) {
  const reason = completionMetadataWaitReason(intent);
  return reason !== null && REVIEW_HOLD_REASONS.has(reason) ? reason : null;
}
