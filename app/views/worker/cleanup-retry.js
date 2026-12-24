import { showToast } from '../../utils/toast.js';
import { isMergeSha, prWaitFailedOperation } from './pr-wait-progress.js';

/**
 * Capture the displayed failure, including its version, before a later
 * snapshot can turn the same button into another action.
 *
 * @param {any} queue
 * @param {string} bead_id
 * @param {number} expected_revision
 */
export function cleanupRetryView(queue, bead_id, expected_revision) {
  const stop = queue.cleanup_failed[bead_id];
  const row = queue.pr_wait?.find(
    (/** @type {any} */ entry) => entry.bead_id === bead_id
  );
  const merge_sha = row?.merge_sha;
  const operation = prWaitFailedOperation({
    bead_id,
    merge_sha,
    cleanup_failed: stop,
    repo_operations: queue.repo_operations
  });
  if (operation?.kind !== 'deploy') {
    return null;
  }
  const { operation_id, target_base, target_sha } = operation;
  const disabled_reason =
    queue.repo_ops_opt_out?.deploy === true
      ? '배포 제외 설정을 해제해야 다시 배포할 수 있습니다.'
      : !operation_id ||
          !target_base ||
          !isMergeSha(target_sha) ||
          operation_id !== stop.deploy_operation_id ||
          operation.execution_hold
        ? '배포 대상과 실패 기록을 확인할 수 없습니다.'
        : '';
  return {
    disabled_reason,
    expected_revision,
    deploy_retry: {
      step: stop.step,
      operation_id,
      target_base,
      target_sha,
      merge_sha
    }
  };
}

/** @param {HTMLElement} button */
export function deploymentRetryOf(button) {
  return /** @type {HTMLElement & {deploymentRetry?: ReturnType<typeof cleanupRetryView>}} */ (
    button
  ).deploymentRetry;
}

/**
 * @typedef {{pin:import('../../../server/worker/pr-failure-skip.js').FailureSkip, label:string, confirm:boolean, revision:number, pending:boolean}} FailureSkipAction
 */

/**
 * @param {HTMLElement} button
 * @param {string} bead_id
 * @param {number} revision
 * @param {{key:string, merge_pending:Set<string>,cleanup_pending:Set<string>, render:()=>void,send:(type:'worker-cleanup-retry',payload:Record<string,any>)=>Promise<any>}} options
 */
export async function skipFailedOperation(button, bead_id, revision, options) {
  const { key, merge_pending, cleanup_pending, render, send } = options;
  if (merge_pending.has(key) || cleanup_pending.has(key)) {
    return;
  }
  const action = /** @type {HTMLElement & {failureSkip?:FailureSkipAction}} */ (
    button
  ).failureSkip;
  if (
    !action ||
    action.pending ||
    action.pin.bead_id !== bead_id ||
    action.revision !== revision
  ) {
    return null;
  }
  const pin = action.pin;
  const pr = pin.pr_url.split('/').at(-1);
  const step = pin.stage === 'deploy' ? '배포' : '검증';
  if (
    action.confirm &&
    !globalThis.confirm(
      `PR #${pr} · ${bead_id}\n이 PR의 실패하거나 취소된 ${step}만 건너뛰고 정리할까요?\n저장소 설정은 그대로 유지됩니다.`
    )
  ) {
    return null;
  }
  const pending = cleanup_pending;
  pending.add(key);
  render();
  try {
    const response = await send('worker-cleanup-retry', {
      bead_id,
      skip_failure: pin,
      expected_revision: revision
    });
    showUnsettled(response, action.label);
  } catch {
    showUnsettled(null, action.label);
  } finally {
    pending.delete(key);
    render();
  }
}

/**
 * @typedef {{revision:number, pending:boolean}} SettleAction
 */

/**
 * Send one confirmed `[완료로 내리기]` (UI-sdcc) for a merged PR 대기 row whose
 * cleanup stopped. Both tabs call this one function; only `send` differs.
 *
 * @param {HTMLElement} button
 * @param {string} bead_id
 * @param {number} revision
 * @param {{key:string, pending:Set<string>, render:()=>void, send:(type:'worker-pr-wait-settle', payload:Record<string,any>)=>Promise<any>}} options
 */
export async function settleMergedPrWait(button, bead_id, revision, options) {
  const { key, pending, render, send } = options;
  if (pending.has(key)) {
    return;
  }
  const action = /** @type {HTMLElement & {settleAction?:SettleAction}} */ (
    button
  ).settleAction;
  if (!action || action.pending || action.revision !== revision) {
    return;
  }
  if (
    !globalThis.confirm(
      `${bead_id}\n머지된 이 PR 대기 행을 완료로 내릴까요?\n남은 정리는 실행하지 않고, 검증·배포 성공 기록도 남기지 않습니다.\n워크트리와 브랜치는 그대로 남습니다.`
    )
  ) {
    return;
  }
  pending.add(key);
  render();
  try {
    const response = await send('worker-pr-wait-settle', {
      bead_id,
      expected_revision: revision
    });
    showUnsettled(response, '완료로 내리기');
  } catch {
    showUnsettled(null, '완료로 내리기');
  } finally {
    pending.delete(key);
    render();
  }
}

/**
 * Say what a forced click cannot say on its own card. The result line under
 * the button (`app/data/action-feedback.js`) carries every outcome, failures
 * included; this is left for the click that reached no handler, because the
 * row changed first or the answer was lost.
 *
 * @param {any} response
 * @param {string} label
 */
export function showUnsettled(response, label) {
  if (response?.force || response?.guarded) {
    return;
  }
  showToast(
    response?.conflict
      ? `${label} · 대기열이 바뀌었습니다. 카드를 다시 확인하세요.`
      : `${label} 결과 미확인 · 카드에서 진행 상태를 확인하세요.`,
    'warning'
  );
}
