import { showToast } from '../../utils/toast.js';
import { failureSentence } from './failure-labels.js';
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
 * @param {{key:string, merge_pending:Set<string>,cleanup_pending:Set<string>, render:()=>void,send:(type:'worker-merge-queue-add'|'worker-cleanup-retry',payload:Record<string,any>)=>Promise<any>}} options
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
      `PR #${pr} · ${bead_id}\n이 PR의 실패한 ${step}만 건너뛰고 ${pin.stage === 'pre_merge' ? '머지' : '정리'}할까요?\n저장소 설정은 그대로 유지됩니다.`
    )
  ) {
    return null;
  }
  const pre = pin.stage === 'pre_merge';
  const pending = pre ? merge_pending : cleanup_pending;
  pending.add(key);
  render();
  try {
    const response = await send(
      pre ? 'worker-merge-queue-add' : 'worker-cleanup-retry',
      { bead_id, skip_failure: pin, expected_revision: revision }
    );
    if (!pre) {
      showCleanupResult(response, false, action.label);
    } else if (!response?.applied) {
      showToast(
        response
          ? '검증 없이 머지할 수 없습니다. 카드의 현재 상태를 확인하세요.'
          : '머지 요청 결과를 확인할 수 없습니다.',
        'warning'
      );
    }
  } catch {
    showToast(`${action.label} 결과를 확인할 수 없습니다.`, 'warning');
  } finally {
    pending.delete(key);
    render();
  }
}

/** @type {Record<string,string>} */
const REFUSALS = {
  skip_failure_stale:
    '실패한 작업이나 대상이 바뀌었습니다. 카드를 다시 확인하세요.',
  deploy_opted_out: '저장소 설정에서 배포를 제외했습니다.',
  deploy_retry_stale:
    '배포 작업이나 단계가 바뀌었습니다. 카드를 다시 확인하세요.',
  target_moved: '대상 브랜치의 커밋이 바뀌었습니다.',
  action_in_flight: '이미 처리 중입니다.',
  cleanup_failed_missing: '이미 재개된 작업입니다.'
};

/**
 * @param {any} response
 * @param {boolean} deploy
 * @param {string} [skip_label]
 */
export function showCleanupResult(response, deploy, skip_label) {
  const label = skip_label || (deploy ? '배포 재시도' : '정리 재시도');
  const after_deploy =
    deploy &&
    ['post_merge_jobs', 'branch_cleanup', 'parent_close'].includes(
      response?.cleanup_step
    );
  const reason = response?.reason;
  if (response?.conflict) {
    showToast(
      `${label} 거절 · 대기열이 바뀌었습니다. 카드를 다시 확인하세요.`,
      'warning'
    );
  } else if (response?.outcome === 'condition_wait') {
    showToast('배포 조건을 다시 확인했지만 아직 대기 중입니다.');
  } else if (response?.pending) {
    showToast(after_deploy ? '배포 성공 · 정리 진행 중' : `${label} 진행 중`);
  } else if (response?.retried) {
    showToast(
      deploy ? '배포와 정리를 마쳤습니다.' : '정리를 마쳤습니다.',
      'success'
    );
  } else if (!response || response.outcome === 'unknown') {
    showToast(
      `${label} 결과 미확인 · 카드에서 진행 상태를 확인하세요.`,
      'warning'
    );
  } else {
    const status = response.outcome === 'failed' ? '실패' : '거절';
    showToast(
      `${after_deploy ? '배포 성공 · 정리' : label} ${status} · ${REFUSALS[reason] || failureSentence(reason) || reason || '세부 기록을 확인하세요.'}`,
      'error'
    );
  }
}
