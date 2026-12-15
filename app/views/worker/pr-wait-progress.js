import {
  DEPLOY_EXIT_DETAIL,
  deployHoldLabel,
  deploymentExited
} from '../../utils/quickfix-resume-kind.js';
import { providerClock } from './gate-labels.js';
import { MERGE_STEPS, mergeCardStepView } from './merge-steps.js';

/**
 * @typedef {{ state: string, id: string|null, started_at: number|null, requested_at: number|null, path: string|null, retried: boolean }} MergeOperation
 * @typedef {{ step: string, label: string, index: number, total: number, percent: number, active: boolean, failed: boolean, condition_wait?: boolean, cleanup_pending?: boolean, held_deploy?:Record<string,any>, deploy_detail?:string, operation?: MergeOperation }} PrWaitProgress
 */

const ACTIVE_OPERATION_STATES = new Set(['queued', 'running', 'retry_pending']);
const TERMINAL_OPERATION_STATES = new Set(['failed', 'succeeded']);
export const DEPLOYED_CLEANUP_WAIT = '배포 성공 · 정리 대기';

/** @type {Record<string, string>} */
const OPERATION_STATE_LABELS = {
  queued: '대기',
  running: '중',
  retry_pending: '재시도 대기',
  failed: '실패',
  succeeded: '완료'
};

/** @type {Record<string, { step: string, label: string }>} */
const CURSOR_STEPS = {
  base_containment: { step: 'base', label: '대상 브랜치 반영 확인 중' },
  branch_cleanup: { step: 'branch', label: '브랜치 정리 중' },
  parent_close: { step: 'close', label: '이슈 닫는 중' }
};

/** @type {Record<string, { step: string, label: string }>} */
const TRANSIENT_STEPS = {
  merge_request: { step: 'merge', label: '머지 요청 중' },
  merge_confirmation: { step: 'merge', label: 'GitHub 머지 확인 대기' },
  base_containment: CURSOR_STEPS.base_containment,
  branch_cleanup: CURSOR_STEPS.branch_cleanup,
  parent_close: CURSOR_STEPS.parent_close
};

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
function isExactOperation(operation, bead_id, merge_sha) {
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
 * Later fixed positions win first. Within one kind, live/failure evidence wins
 * over completion, then the public-card sort keys break ties.
 *
 * @param {Record<string, any>} left
 * @param {Record<string, any>} right
 */
function compareOperations(left, right) {
  const kind_difference =
    (right.kind === 'deploy' ? 2 : 1) - (left.kind === 'deploy' ? 2 : 1);
  if (kind_difference !== 0) {
    return kind_difference;
  }
  /** @param {Record<string, any>} operation */
  const stateRank = (operation) => (operation.state === 'succeeded' ? 1 : 2);
  const state_difference = stateRank(right) - stateRank(left);
  if (state_difference !== 0) {
    return state_difference;
  }
  const left_requested_at =
    typeof left.requested_at === 'number' ? left.requested_at : 0;
  const right_requested_at =
    typeof right.requested_at === 'number' ? right.requested_at : 0;
  if (left_requested_at !== right_requested_at) {
    return right_requested_at - left_requested_at;
  }
  const left_id =
    typeof left.operation_id === 'string' ? left.operation_id : '';
  const right_id =
    typeof right.operation_id === 'string' ? right.operation_id : '';
  return left_id.localeCompare(right_id);
}

/**
 * @param {Record<string, any>} operation
 * @param {boolean} [force_failure]
 * @returns {PrWaitProgress|null}
 */
function operationProgress(operation, force_failure = false) {
  const step = operation.kind;
  const name = step === 'verify' ? '머지 후 검증' : '배포';
  const state = force_failure ? 'failed' : operation.state;
  const held =
    step === 'deploy' && !force_failure && deployHoldLabel(operation);
  if (held) {
    const view = mergeCardStepView(step, held);
    return view
      ? {
          ...view,
          active: true,
          failed: false,
          held_deploy: operation,
          ...(deploymentExited(operation)
            ? { deploy_detail: DEPLOY_EXIT_DETAIL }
            : {})
        }
      : null;
  }
  const suffix = OPERATION_STATE_LABELS[state];
  if (!suffix) {
    return null;
  }
  const label =
    operation.deployment?.retry && ACTIVE_OPERATION_STATES.has(state)
      ? state === 'running'
        ? '재배포 중'
        : '재배포 대기'
      : step === 'deploy' && operation.condition_wait
        ? '배포 조건 대기'
        : state === 'running' && operation.retry?.status === 'consumed'
          ? `${name} 재시도 중`
          : `${name} ${suffix}`;
  const projected = mergeCardStepView(step, label);
  const active =
    ACTIVE_OPERATION_STATES.has(state) || !!operation.condition_wait;
  const retry_at =
    state === 'retry_pending' || operation.condition_wait
      ? providerClock(operation.next_retry_at)
      : '';
  return projected
    ? {
        ...projected,
        label: retry_at
          ? `${projected.label} · 다음 ${retry_at}`
          : projected.label,
        active,
        failed: state === 'failed' && !operation.condition_wait,
        ...(operation.condition_wait ? { condition_wait: true } : {}),
        ...(active && !operation.condition_wait
          ? { operation: liveOperation(operation, state) }
          : {})
      }
    : null;
}

/**
 * @param {Record<string, any>} operation
 * @param {string} state
 * @returns {MergeOperation}
 */
function liveOperation(operation, state) {
  const retried = operation.retry?.status === 'consumed';
  return {
    state,
    id:
      typeof operation.operation_id === 'string'
        ? operation.operation_id
        : null,
    started_at: Number.isFinite(operation.started_at)
      ? operation.started_at
      : null,
    requested_at: Number.isFinite(operation.requested_at)
      ? operation.requested_at
      : null,
    path: typeof operation.log_path === 'string' ? operation.log_path : null,
    retried,
    ...(operation.deployment?.invocation ??
      (operation.kind === 'deploy' && operation.attempt_id
        ? {
            invocation: JSON.stringify([operation.attempt_id, retried]),
            attempt_id: operation.attempt_id,
            first_failed_at: null
          }
        : {}))
  };
}

/**
 * The pre-merge candidate verify of an unmerged PR row (UI-wl8x), drawn in the
 * same live slot as a post-merge verify/deploy. It holds no position in the
 * six post-merge steps, so the counter is off (`index` 0). Null when no live
 * verify operation for this bead is in the snapshot (fail-quiet).
 *
 * @param {{ bead_id: string, verification?: Record<string, any>|null, pr?: Record<string, any>|null, repo_operations?: unknown }} input
 * @returns {PrWaitProgress|null}
 */
export function prWaitVerifyProgress(input) {
  const { verification, pr } = input;
  if (
    !verification?.operation_id ||
    !pr ||
    pr.state !== 'OPEN' ||
    pr.number !== verification.pr_number ||
    pr.head_sha !== verification.head_sha ||
    pr.base_ref !== verification.target_base ||
    !Array.isArray(input.repo_operations)
  ) {
    return null;
  }
  const operation = input.repo_operations.find(
    (candidate) =>
      candidate?.operation_id === verification.operation_id &&
      candidate.kind === 'verify' &&
      candidate.repo_id === verification.repo_id &&
      candidate.target_base === verification.target_base &&
      candidate.effective_base_sha === verification.base_sha &&
      candidate.target !== 'base_only' &&
      candidate.verify_stage !== 'post_merge' &&
      (ACTIVE_OPERATION_STATES.has(candidate.state) ||
        candidate.state === 'failed') &&
      !candidate.superseded_by
  );
  if (!operation) {
    return null;
  }
  const retry =
    verification.reason === 'retry' || operation.retry?.status === 'consumed';
  const label =
    operation.state === 'failed'
      ? '검증 실패'
      : operation.state === 'queued'
        ? '검증 대기'
        : operation.state === 'retry_pending'
          ? '검증 재시도 대기'
          : retry
            ? '검증 재시도 중'
            : verification.reason === 'base_changed'
              ? `${verification.target_base} 변경으로 재검증 중`
              : verification.reason === 'head_changed'
                ? 'PR 수정으로 재검증 중'
                : verification.reason === 'changed'
                  ? '재검증 중'
                  : '검증 중';
  return {
    step: 'verify',
    label,
    index: 0,
    total: MERGE_STEPS.length,
    percent: 0,
    active: operation.state !== 'failed',
    failed: operation.state === 'failed',
    operation: liveOperation(operation, operation.state),
    ...(verification.reason === 'head_changed' && verification.base_changed
      ? { detail: `${verification.target_base} 브랜치도 변경되었습니다` }
      : {})
  };
}

/**
 * @param {{ bead_id: string, wait?: Record<string, any>|null, repo_operations?: unknown }} input
 * @returns {PrWaitProgress|null}
 */
export function prWaitBaseVerifyProgress({ bead_id, wait, repo_operations }) {
  if (
    wait?.stage !== 'base_verifying' ||
    !wait.operation_id ||
    !isMergeSha(wait.base_sha) ||
    !Array.isArray(repo_operations)
  ) {
    return null;
  }
  const matches = repo_operations.filter(
    (operation) =>
      operation?.operation_id === wait.operation_id &&
      operation?.target === 'base_only' &&
      operation.kind === 'verify' &&
      operation.state === 'running' &&
      !operation.superseded_by &&
      operation.effective_base_sha === wait.base_sha &&
      operation.target_sha === wait.base_sha &&
      isExactOperation(operation, bead_id, wait.base_sha)
  );
  return matches.length === 1
    ? {
        step: 'verify',
        label: '대상 브랜치만 검증 중',
        index: 0,
        total: MERGE_STEPS.length,
        percent: 0,
        active: true,
        failed: false,
        operation: liveOperation(matches[0], 'running')
      }
    : null;
}

/**
 * @param {unknown} merge_progress
 */
function transientStep(merge_progress) {
  if (!merge_progress || typeof merge_progress !== 'object') {
    return null;
  }
  const record = /** @type {Record<string, any>} */ (merge_progress);
  const step = TRANSIENT_STEPS[record.step];
  return step || null;
}

/**
 * Project the current post-merge card state from exact public snapshot facts.
 *
 * @param {{ bead_id?: unknown, merge_sha?: unknown, cleanup_cursor?: unknown, merge_progress?: unknown, cleanup_failed?: unknown, repo_operations?: unknown }} input
 * @returns {PrWaitProgress|null}
 */
export function prWaitProgress(input) {
  if (!input || typeof input.bead_id !== 'string') {
    return null;
  }

  const bead_id = input.bead_id;
  const transient_progress =
    input.merge_progress && typeof input.merge_progress === 'object'
      ? /** @type {Record<string, any>} */ (input.merge_progress)
      : {};
  const merge_progress = transientStep(transient_progress);
  const cleanup_failed =
    input.cleanup_failed && typeof input.cleanup_failed === 'object'
      ? /** @type {Record<string, any>} */ (input.cleanup_failed)
      : null;
  // Every cursor step the server runs AFTER `repo_operations` (UI-i60a §1 put
  // `post_merge_jobs` at the head of that closure). Past this line the
  // verify/deploy stage is over, so its operation cards are history rather than
  // current progress.
  const closure_steps = ['post_merge_jobs', 'branch_cleanup', 'parent_close'];
  const cursor_after_repo_operations =
    closure_steps.includes(
      typeof input.cleanup_cursor === 'string' ? input.cleanup_cursor : ''
    ) ||
    (!cleanup_failed && closure_steps.includes(transient_progress.step));
  // 현재 단계 양립성은 cursor와 일시 활동만 증명한다. 남아 있는 실패 기록은
  // 실패 이름을 구체화하는 보조 근거일 뿐이어서, 그것으로 후보 풀을 열면 이미
  // 지나간 operation이 현재 진행으로 읽힌다.
  const repo_operations_stage =
    !cursor_after_repo_operations &&
    (input.cleanup_cursor === 'repo_operations' ||
      transient_progress.step === 'repo_operations');
  const merge_sha = isMergeSha(input.merge_sha)
    ? /** @type {string} */ (input.merge_sha)
    : null;

  if (
    (input.cleanup_cursor === 'post_merge_jobs' ||
      transient_progress.step === 'post_merge_jobs') &&
    merge_sha &&
    Array.isArray(input.repo_operations)
  ) {
    const job = input.repo_operations.find(
      (operation) =>
        operation?.kind === 'job' &&
        operation.state === 'running' &&
        isExactOperation(operation, bead_id, merge_sha)
    );
    if (job) {
      return {
        step: 'job',
        label: '머지 후 작업 실행 중',
        index: 0,
        total: MERGE_STEPS.length,
        percent: 0,
        active: true,
        failed: false,
        operation: liveOperation(job, job.state)
      };
    }
  }

  /** @type {Record<string, any>[]} */
  const bound_operations =
    !cursor_after_repo_operations &&
    merge_sha &&
    Array.isArray(input.repo_operations)
      ? input.repo_operations
          .filter(
            (operation) =>
              operation &&
              typeof operation === 'object' &&
              ['verify', 'deploy'].includes(operation.kind) &&
              operation.target !== 'base_only' &&
              isExactOperation(operation, bead_id, merge_sha)
          )
          .sort(compareOperations)
      : [];
  /** @type {Record<string, any>[]} */
  const exact_operations = repo_operations_stage ? bound_operations : [];

  const current = bound_operations.find((operation) =>
    operation.deployment?.subjects.some(
      (/** @type {any} */ subject) =>
        subject.bead_id === bead_id && subject.merged_sha === merge_sha
    )
  );
  if (
    current &&
    (!cleanup_failed ||
      cleanup_failed.deploy_operation_id === current.operation_id)
  ) {
    const progress = operationProgress(current);
    return progress &&
      current.state === 'succeeded' &&
      cleanup_failed?.step === 'repo_operations'
      ? { ...progress, label: DEPLOYED_CLEANUP_WAIT, cleanup_pending: true }
      : progress;
  }
  if (cleanup_failed?.deploy_operation_id) {
    const stopped = bound_operations.find(
      (operation) =>
        operation.operation_id === cleanup_failed.deploy_operation_id &&
        operation.state === 'failed'
    );
    return stopped ? operationProgress(stopped) : null;
  }

  const active_operation = exact_operations.find((operation) =>
    ACTIVE_OPERATION_STATES.has(operation.state)
  );
  if (
    active_operation &&
    (!cleanup_failed || cleanup_failed.step === 'repo_operations')
  ) {
    return operationProgress(active_operation);
  }

  if (cleanup_failed) {
    if (cleanup_failed.step === 'repo_operations' && bound_operations[0]) {
      return operationProgress(bound_operations[0], true);
    }
    const next_clock =
      (cleanup_failed.step === 'branch_cleanup' ||
        cleanup_failed.step === 'base_containment') &&
      cleanup_failed.retryable === true
        ? providerClock(cleanup_failed.next_retry_at)
        : '';
    const failed_step = CURSOR_STEPS[cleanup_failed.step];
    if (failed_step && next_clock) {
      const running_retry = transient_progress.step === cleanup_failed.step;
      const projected = mergeCardStepView(
        failed_step.step,
        `${failed_step.label.replace(/ 중$/, '')} ${running_retry ? '재시도 중' : '재시도 대기'}`
      );
      return projected
        ? {
            ...projected,
            active: running_retry,
            failed: false,
            ...(running_retry ? {} : { detail: `다음 재시도 ${next_clock}` })
          }
        : null;
    }
    return null;
  }

  const terminal_operation = exact_operations.find((operation) => {
    if (!TERMINAL_OPERATION_STATES.has(operation.state)) {
      return false;
    }
    return (
      operation.state !== 'succeeded' ||
      input.cleanup_cursor === 'repo_operations'
    );
  });
  if (terminal_operation) {
    return operationProgress(terminal_operation);
  }

  const job_running = transient_progress.step === 'post_merge_jobs';
  const job_waiting =
    !merge_progress &&
    input.cleanup_cursor === 'post_merge_jobs' &&
    merge_sha &&
    Array.isArray(input.repo_operations) &&
    input.repo_operations.some(
      (operation) =>
        operation?.deployment &&
        operation.state === 'succeeded' &&
        isExactOperation(operation, bead_id, merge_sha)
    );
  if (job_running || job_waiting) {
    return {
      step: 'job',
      label: job_running ? '머지 후 작업 실행 중' : '머지 후 작업 대기',
      index: 0,
      total: MERGE_STEPS.length,
      percent: 0,
      active: job_running,
      failed: false
    };
  }

  if (merge_progress) {
    const projected = mergeCardStepView(
      merge_progress.step,
      merge_progress.label
    );
    return projected ? { ...projected, active: true, failed: false } : null;
  }

  const cursor =
    typeof input.cleanup_cursor === 'string'
      ? CURSOR_STEPS[input.cleanup_cursor]
      : null;
  if (!cursor) {
    return null;
  }
  const label =
    cursor.step === 'close'
      ? '이슈 닫기 대기'
      : cursor.label.replace(/ 중$/, ' 대기');
  const projected = mergeCardStepView(cursor.step, label);
  return projected ? { ...projected, active: false, failed: false } : null;
}

/**
 * Keep the script's counter and log when the badge already names its state.
 * The original step still owns action locks and retry decisions.
 *
 * @param {PrWaitProgress|null} progress
 * @param {string|undefined} badge
 */
export function prWaitProgressDetail(progress, badge) {
  if (progress && progress.label === badge) {
    if (progress.step === 'deploy') {
      return { ...progress, label: '배포 단계', deploy_badge: true };
    }
    if (progress.step === 'verify') {
      return { ...progress, label: '머지 후 검증 단계' };
    }
  }
  return progress;
}

/**
 * Whether the projected state still owns post-merge cleanup and must block a
 * conflicting discard.
 *
 * @param {ReturnType<typeof prWaitProgress>} progress
 */
export function isPrWaitCleanupActive(progress) {
  return !!progress && progress.step !== 'merge' && progress.failed !== true;
}
