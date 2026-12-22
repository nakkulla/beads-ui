/**
 * The one classification of continuation refusals (2026-10-01
 * transient-outage-stall-reconcile spec D1). The provider auto-resume retry
 * (D2) and the due-retry disposition (D3) both read it, so a refusal means the
 * same thing on either path.
 *
 * `transient` clears once the environment recovers, `wait` once another
 * condition does, `closed` means the bead is already closed, and every other
 * reason — including one this table has never heard of — is `permanent`, so
 * an unknown refusal is never retried forever.
 *
 * The browser bundle imports this module (`app/views/worker/lane-model.js`), so
 * it stays free of Node imports: the caller passes the ladder in effect.
 */

/** @typedef {'transient'|'wait'|'closed'|'permanent'} RefusalClass */

/**
 * Placement lookup failures keep their existing retry policy. A live
 * gh_transient seat instead holds its badge until the scheduled GitHub probe.
 *
 * @type {ReadonlyArray<string>}
 */
export const TRANSIENT_ADMISSION_REASONS = Object.freeze([
  'bd_snapshot_failed',
  'gh_unavailable',
  'gh_auth',
  'gh_missing',
  'gh_unknown',
  'git_error'
]);

/** @type {ReadonlySet<string>} */
const TRANSIENT_REASONS = new Set([
  ...TRANSIENT_ADMISSION_REASONS,
  'gh_transient',
  'receipt_unreachable',
  'shared_spec_unavailable',
  'shared_spec_changed',
  'workspace_accounts_unavailable',
  'default_exec_preset_resolution_unavailable',
  'default_exec_preset_resolution_failed',
  'exec_restore_capture_failed',
  'attempt_prerecord_failed',
  'guard_hook_install_failed',
  // Clears once the next `agy models` read lands after a credential change.
  'agy_model_list_unavailable',
  // Clears when the agy login, switch, or remove running now ends; the
  // prefixed form is the same refusal read again just before the spawn.
  'agy_credential_change',
  'spawn_failed:agy_credential_change'
]);

/** @type {ReadonlySet<string>} */
const WAIT_REASONS = new Set([
  'provider_gate',
  'prerequisite_unmet',
  'shared_spec_prerequisite',
  'grace_period',
  'cpu_wait',
  'serial_lane_not_head',
  'serial_lane_occupied',
  'bead_running',
  'external_wait'
]);

/**
 * Reasons that are `permanent` by meaning, not by falling through the table:
 * `no_progress` is the provider auto-resume cap (UI-87gn §3.3) — two automatic
 * resumes in a row that moved no commit — and retrying it is exactly the loop
 * the cap stops.
 *
 * @type {ReadonlySet<string>}
 */
const PERMANENT_REASONS = new Set(['no_progress']);

/**
 * Default delay before the next automatic resume after the 1st, 2nd and 3rd
 * consecutive refusal; every later refusal waits the last entry (D2). The ladder
 * in effect is the timing setting `auto_resume_retry_delays_seconds` (UI-ny0h),
 * which the scheduler reads and hands to {@link autoResumeRetryDelayMs}; this
 * constant is its default.
 *
 * @type {ReadonlyArray<number>}
 */
export const AUTO_RESUME_RETRY_DELAYS_MS = Object.freeze([
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000
]);

/**
 * Classify one refusal reason; an unlisted `not_ready:<status>` is a `wait`.
 *
 * @param {unknown} reason
 * @returns {RefusalClass}
 */
export function continuationRefusalClass(reason) {
  if (typeof reason !== 'string' || reason.length === 0) {
    return 'permanent';
  }
  if (PERMANENT_REASONS.has(reason)) {
    return 'permanent';
  }
  if (reason === 'not_ready:closed') {
    return 'closed';
  }
  if (reason.startsWith('not_ready:')) {
    return 'wait';
  }
  if (TRANSIENT_REASONS.has(reason)) {
    return 'transient';
  }
  if (WAIT_REASONS.has(reason)) {
    return 'wait';
  }
  return 'permanent';
}

/**
 * Whether a refusal of this class is worth another automatic try.
 *
 * @param {RefusalClass} refusal_class
 * @returns {boolean}
 */
export function isRetryableRefusal(refusal_class) {
  return refusal_class === 'transient' || refusal_class === 'wait';
}

/** @param {unknown} reason */
export function recoveredSharedRefusal(reason) {
  return (
    typeof reason === 'string' &&
    reason.startsWith('shared_spec_') &&
    isRetryableRefusal(continuationRefusalClass(reason))
  );
}

/**
 * The wait after the `count`-th consecutive refusal (count ≥ 1).
 *
 * @param {number} count
 * @param {ReadonlyArray<number>} [ladder_ms] - The ladder in effect, in ms.
 * @returns {number}
 */
export function autoResumeRetryDelayMs(
  count,
  ladder_ms = AUTO_RESUME_RETRY_DELAYS_MS
) {
  const index = Math.min(
    Math.max(0, Math.floor(count) - 1),
    ladder_ms.length - 1
  );
  return ladder_ms[index];
}
