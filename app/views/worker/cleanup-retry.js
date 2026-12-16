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

/**
 * @typedef {{revision:number, pending:boolean}} SettleAction
 */

/** @type {Record<string,string>} */
const SETTLE_REFUSALS = {
  not_in_pr_wait: 'PR 대기 행이 이미 없습니다.',
  merge_sha_missing: '머지 커밋 기록이 없습니다.',
  merge_sha_changed: '머지 커밋 기록이 바뀌었습니다. 카드를 다시 확인하세요.',
  cleanup_not_stopped: '정리가 멈춘 상태가 아닙니다.',
  attempt_running: '이 Bead의 실행 중이거나 창을 기다리는 시도가 있습니다.',
  repo_operation_active: '이 Bead의 저장소 작업이 대기 중이거나 실행 중입니다.',
  discard_in_progress: '폐기가 진행 중입니다.',
  conversation_open: '이 Bead의 대화·해결 창이 열려 있습니다.',
  pr_unresolved: 'PR을 찾지 못했습니다.',
  foreign_target_invalid: '다른 저장소 PR의 대상 저장소를 확인하지 못했습니다.',
  pr_read_failed: 'GitHub에서 PR 상태를 읽지 못했습니다.',
  pr_not_merged: 'PR이 머지되지 않았습니다.',
  merge_commit_mismatch: 'GitHub의 머지 커밋이 기록과 다릅니다.',
  base_unresolved: '대상 브랜치를 정하지 못했습니다.',
  base_fetch_failed: '원격 대상 브랜치를 가져오지 못했습니다.',
  not_in_base: '머지 커밋이 원격 대상 브랜치에 없습니다.',
  base_check_failed: '대상 브랜치 포함 여부를 확인하지 못했습니다.',
  bd_read_failed: 'Bead 상태를 읽지 못했습니다.',
  bd_close_failed: 'Bead를 닫지 못했습니다.',
  bd_restore_failed:
    '거절 뒤 Bead 상태를 되돌리지 못했습니다. Bead를 확인하세요.',
  action_in_flight: '이미 처리 중입니다.',
  no_attachment: '이 저장소의 Worker가 붙어 있지 않습니다.'
};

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
    if (response?.settled) {
      showToast('완료로 내렸습니다.', 'success');
    } else if (response?.conflict) {
      showToast(
        '완료로 내리기 거절 · 대기열이 바뀌었습니다. 카드를 다시 확인하세요.',
        'warning'
      );
    } else if (!response) {
      showToast('완료로 내리기 결과를 확인할 수 없습니다.', 'warning');
    } else {
      const reason = response.reason;
      showToast(
        `완료로 내리기 거절 · ${SETTLE_REFUSALS[reason] || reason || '세부 기록을 확인하세요.'}`,
        'error'
      );
    }
  } catch {
    showToast('완료로 내리기 결과를 확인할 수 없습니다.', 'warning');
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
