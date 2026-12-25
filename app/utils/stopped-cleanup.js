/**
 * When a stopped cleanup can run again. The card's [배포 재시도] and
 * [정리 재시도] and the server's answer to an action notice (UI-n22x) read the
 * same conditions here, so neither offers what the other refuses.
 */

export const ACTIVE_OPERATION_STATES = new Set([
  'queued',
  'running',
  'retry_pending'
]);
export const TERMINAL_OPERATION_STATES = new Set(['failed', 'succeeded']);

/**
 * The cleanup steps [정리 재시도] runs again. A stop before them is repaired by
 * the observation of the PR, not by a click.
 */
const RETRY_STEPS = new Set([
  'repo_operations',
  'post_merge_jobs',
  'branch_cleanup',
  'parent_close'
]);

/**
 * @param {unknown} merge_sha
 */
export function isMergeSha(merge_sha) {
  return typeof merge_sha === 'string' && /^[0-9a-f]{40}$/.test(merge_sha);
}

/**
 * @param {Record<string, any>} operation
 * @param {string} bead_id
 * @param {string} merge_sha
 */
export function isExactOperation(operation, bead_id, merge_sha) {
  if (
    ![...ACTIVE_OPERATION_STATES, ...TERMINAL_OPERATION_STATES].includes(
      operation.state
    ) ||
    ![null, undefined, ''].includes(operation.superseded_by) ||
    !Array.isArray(operation.subjects)
  ) {
    return false;
  }
  return [
    ...operation.subjects,
    ...(operation.deployment?.subjects || [])
  ].some(
    (subject) =>
      subject &&
      typeof subject === 'object' &&
      subject.bead_id === bead_id &&
      subject.merged_sha === merge_sha
  );
}

/**
 * Find the operation that belongs to this stopped step, including jobs that
 * have no fixed position in the merge gauge.
 *
 * @param {{ bead_id: string, merge_sha?: unknown, repo_operations?: unknown, cleanup_failed: { step: string, reason: string, deploy_operation_id?: string, failure_code?: string, log_path?: string } }} input
 * @returns {Record<string, any>|null}
 */
export function prWaitFailedOperation(input) {
  const { bead_id, merge_sha, repo_operations, cleanup_failed } = input;
  if (!isMergeSha(merge_sha) || !Array.isArray(repo_operations)) {
    return null;
  }
  const kinds =
    cleanup_failed.step === 'repo_operations'
      ? ['verify', 'deploy']
      : cleanup_failed.step === 'post_merge_jobs'
        ? ['job']
        : [];
  const operation_id = cleanup_failed.deploy_operation_id;
  const code = cleanup_failed.failure_code || cleanup_failed.reason;
  const matches = repo_operations.filter(
    (operation) =>
      operation?.state === 'failed' &&
      kinds.includes(operation.kind) &&
      operation.target !== 'base_only' &&
      isExactOperation(operation, bead_id, /** @type {string} */ (merge_sha)) &&
      (operation_id
        ? operation.operation_id === operation_id
        : cleanup_failed.log_path
          ? operation.log_path === cleanup_failed.log_path
          : code && operation.failure?.code === code)
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Whether [정리 재시도] stands for this stop at all. A foreign PR has no
 * cleanup of ours to run (UI-k467 §3.7).
 *
 * @param {{ step: string }|null|undefined} cleanup_failed
 * @param {unknown} foreign_handoff
 */
export function cleanupRetryStands(cleanup_failed, foreign_handoff) {
  return (
    foreign_handoff === null &&
    !!cleanup_failed &&
    RETRY_STEPS.has(cleanup_failed.step)
  );
}

/**
 * Why [배포 재시도] cannot run this failed deployment again, or `''`.
 *
 * @param {Record<string, any>} operation - The failed deployment of the stop.
 * @param {{ deploy_operation_id?: string }} stop
 * @param {boolean} opted_out - This workspace turned deployment off.
 * @returns {string}
 */
export function deployRetryRefusal(operation, stop, opted_out) {
  const { operation_id, target_base, target_sha, execution_hold } = operation;
  if (opted_out) {
    return '배포 제외 설정을 해제해야 다시 배포할 수 있습니다.';
  }
  return !operation_id ||
    !target_base ||
    !isMergeSha(target_sha) ||
    operation_id !== stop.deploy_operation_id ||
    execution_hold
    ? '배포 대상과 실패 기록을 확인할 수 없습니다.'
    : '';
}

/**
 * Whether a conversation still carries a decided outcome (UI-nuwy §3.4-§3.5,
 * UI-18a5 §3.4): a handoff reservation or a takeover, of any kind. It holds
 * while the window closes too — until the reconcile pass settles the record,
 * a reopened conversation or a second Worker exit would race that outcome.
 *
 * @param {any} view
 */
export function conversationHoldsOutcome(view) {
  return (
    view?.settled_by !== 'merged' &&
    view?.settled_by !== 'forced' &&
    !!view?.conversation &&
    (!!view.conversation.handoff ||
      view.conversation.result?.kind === 'takeover')
  );
}
