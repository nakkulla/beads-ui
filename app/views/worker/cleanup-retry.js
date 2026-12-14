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

/** @type {Record<string,string>} */
const REFUSALS = {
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
 */
export function showCleanupResult(response, deploy) {
  const label = deploy ? '배포 재시도' : '정리 재시도';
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
