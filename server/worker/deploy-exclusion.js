/**
 * @import {Queue,Attempt,RepoOperation} from './queue-store.js'
 * @typedef {'skip-deploy'|'cancel'} DeployAction
 * @typedef {{ root_dir:string, operation_id:string, attempt_id:string, expected_revision:number, bead_id:string, merged_sha:string, target_base:string, target_sha:string, quickfix_attempt_id?:string }} DeployTarget
 * @typedef {DeployTarget & {confirmed:boolean,request_id:string}} DeployRequest
 * @typedef {DeployRequest & {action:DeployAction, repo_id:string, at:number, source:'explicit_confirmation', hold_reason?:string, revision:number}} DeployReceipt
 * @typedef {{action:DeployAction|null, target:DeployTarget, reason:string, receipt?:DeployReceipt, cleanup?:'pending'|'blocked'|'completed'}} DeployCard
 */
import { isDeepStrictEqual } from 'node:util';
import { isQuickfixDeployWait } from '../../app/utils/quickfix-resume-kind.js';
import { ADMISSION_RECEIPT_RE } from './admission.js';
import { discardOperationActive } from './discard-phase.js';
import { isImplementationSource } from './implementation-attempt.js';

const SHA = /^[0-9a-f]{40}$/;

/** @param {DeployRequest} request
 * @param {DeployAction} action */
export function validDeployRequest(request, action) {
  return (
    request?.confirmed === true &&
    typeof request.request_id === 'string' &&
    /^[a-zA-Z0-9_.:-]{1,160}$/.test(request.request_id) &&
    Number.isSafeInteger(request.expected_revision) &&
    request.expected_revision >= 0 &&
    typeof request.root_dir === 'string' &&
    request.root_dir.length > 0 &&
    [
      request.operation_id,
      request.bead_id,
      request.target_base,
      request.attempt_id
    ].every((key) => typeof key === 'string' && /^\S+$/.test(key)) &&
    typeof request.target_sha === 'string' &&
    SHA.test(request.target_sha) &&
    typeof request.merged_sha === 'string' &&
    SHA.test(request.merged_sha) &&
    ((action === 'cancel' && request.quickfix_attempt_id === undefined) ||
      (typeof request.quickfix_attempt_id === 'string' &&
        /^\S+$/.test(request.quickfix_attempt_id)))
  );
}

/** @param {DeployReceipt} receipt
 * @param {string} id
 * @param {RepoOperation} operation */
export function matchesReceipt(receipt, id, operation) {
  const skip = receipt.action === 'skip-deploy';
  return (
    (skip || receipt.action === 'cancel') &&
    validDeployRequest(receipt, receipt.action) &&
    receipt.source === 'explicit_confirmation' &&
    receipt.operation_id === id &&
    receipt.repo_id === operation.repo_id &&
    receipt.attempt_id === operation.attempt_id &&
    receipt.target_base === operation.target_base &&
    receipt.target_sha === operation.target_sha &&
    receipt.revision === receipt.expected_revision + 1 &&
    Number.isSafeInteger(receipt.at) &&
    receipt.at === operation.finished_at &&
    operation.kind === 'deploy' &&
    operation.state === 'cancelled' &&
    operation.subjects.length === 1 &&
    operation.subjects[0].bead_id === receipt.bead_id &&
    operation.subjects[0].merged_sha === receipt.merged_sha &&
    (skip
      ? operation.cancellation_reason === 'deploy_skipped' &&
        receipt.hold_reason === 'deployment_exit_missing' &&
        operation.target_sha === receipt.merged_sha &&
        !operation.superseded_by &&
        !operation.retry_of &&
        pristineDeployment(operation)
      : operation.cancellation_reason === 'user_request')
  );
}

/** @param {RepoOperation} op */
function pristineDeployment(op) {
  return (
    op.schema === 1 &&
    op.source === 'automatic' &&
    op.manual_run_id === null &&
    op.timeout_mode === 'progress' &&
    Number.isSafeInteger(op.timeout_ms) &&
    Number(op.timeout_ms) > 0 &&
    op.effective_base_sha === op.target_sha &&
    op.script_object_type === 'blob' &&
    op.script_mode === '100755' &&
    SHA.test(op.script_blob_sha) &&
    !!op.script_path &&
    op.started_at === null &&
    op.deploy_launch_requested_at === undefined &&
    op.exit_code === null &&
    op.signal === null &&
    op.process_identity === null &&
    op.log_path === null &&
    op.log_digest === null &&
    op.deploy_worktree === null &&
    op.failure === null &&
    op.retry === null &&
    op.superseded_by === null &&
    !op.retry_of &&
    !op.recovery &&
    !op.fix_wait &&
    !op.auto_proceed &&
    !op.coverage_resumed &&
    !op.failure_notice &&
    !op.wait_notice_at &&
    !op.dismissed &&
    !op.pr_verifications &&
    !op.deploy_evidence_invalid
  );
}

/** A landing can spend this authority only on the exact recorded wait.
 *
 * @param {Attempt} attempt
 * @param {RepoOperation|undefined} operation
 * @param {string} workspace
 * @param {string} repo */
export function hasSkippedDeployment(attempt, operation, workspace, repo) {
  const landing = attempt.quickfix_landing;
  const wait = landing?.deploy_wait;
  const receipt = operation?.deploy_exclusion;
  return !!(
    receipt &&
    operation &&
    wait &&
    receipt.action === 'skip-deploy' &&
    matchesReceipt(receipt, wait.operation_id, operation) &&
    receipt.root_dir === workspace &&
    receipt.repo_id === repo &&
    wait.repo === repo &&
    attempt.repo === repo &&
    receipt.quickfix_attempt_id === attempt.attempt_id &&
    wait.attempt_id === attempt.attempt_id &&
    wait.state === 'queued' &&
    wait.started_at === null &&
    attempt.quickfix_lane === true &&
    receipt.bead_id === attempt.bead_id &&
    wait.bead_id === attempt.bead_id &&
    receipt.target_base === attempt.target_base &&
    wait.target_base === attempt.target_base &&
    receipt.merged_sha === landing.head_sha &&
    wait.merged_sha === landing.head_sha &&
    landing.deploy_skip_request_id === receipt.request_id &&
    [
      'repo_operations',
      'post_merge_jobs',
      'branch_cleanup',
      'parent_close'
    ].includes(landing.cursor ?? '')
  );
}

/** @param {DeployRequest} request
 * @returns {DeployTarget} */
function targetOf(request) {
  return {
    operation_id: request.operation_id,
    root_dir: request.root_dir,
    bead_id: request.bead_id,
    attempt_id: request.attempt_id,
    target_base: request.target_base,
    target_sha: request.target_sha,
    merged_sha: request.merged_sha,
    expected_revision: request.expected_revision,
    ...(request.quickfix_attempt_id
      ? { quickfix_attempt_id: request.quickfix_attempt_id }
      : {})
  };
}

/** @param {Queue} queue
 * @param {DeployReceipt} receipt
 * @returns {DeployCard} */
function exclusionResult(queue, receipt) {
  const attempt = queue.attempts[receipt.quickfix_attempt_id ?? ''];
  const landing = attempt?.quickfix_landing;
  const target = targetOf(receipt);
  if (receipt.action === 'cancel') {
    return {
      action: null,
      target,
      receipt,
      reason:
        '배포 대기를 취소했습니다. 실패 상세에서 확인하고 필요하면 정리 재시도로 다시 요청하세요.'
    };
  }
  const completed =
    attempt?.status === 'done' ||
    !!queue.repo_operations[receipt.operation_id]?.deploy_cleanup_finished_at;
  const blocked = !!landing?.reason || attempt?.status === 'failed';
  return {
    action: null,
    target,
    receipt,
    cleanup: completed ? 'completed' : blocked ? 'blocked' : 'pending',
    reason: completed
      ? '배포 생략 · 정리 완료'
      : blocked
        ? '배포 생략 · 정리 중단 (' +
          (landing?.failed_step ?? landing?.cursor ?? '단계 미확인') +
          ' · ' +
          (landing?.reason ?? '원인 미확인') +
          '). 실패 상세에서 정리를 재개하세요.'
        : '배포 생략 접수 · 정리 진행 중'
  };
}

/** @param {Queue} queue
 * @param {string} bead_id */
export function exclusionHistory(queue, bead_id) {
  return Object.entries(queue.repo_operations).flatMap(([id, operation]) => {
    const receipt = operation.deploy_exclusion;
    if (
      !receipt ||
      receipt.bead_id !== bead_id ||
      !matchesReceipt(receipt, id, operation)
    ) {
      return [];
    }
    return [
      {
        event_id: 'user_action:' + id + ':' + receipt.request_id,
        bead_id,
        at: receipt.at,
        kind: 'user_action',
        summary:
          exclusionResult(queue, receipt).reason +
          ' · ' +
          receipt.target_base +
          ' ' +
          receipt.target_sha.slice(0, 10) +
          ' · ' +
          id
      }
    ];
  });
}

/**
 * @param {Parameters<typeof import('./repo-operation-coordinator.js').createRepoOperationCoordinator>[0]} deps
 * @param {{runner:ReturnType<typeof import('./repo-operation-runner.js').createRepoOperationRunner>, deployLock:typeof import('./deploy-lock.js').acquireDeployLock, canCancel:(id:string,op:RepoOperation)=>boolean, identity:(op:RepoOperation)=>string, contains:(sha:string,tip:string)=>Promise<boolean>, currentTip:(id:string,ops:Queue['repo_operations'])=>string }} helpers
 */
export function createDeployExclusion(deps, helpers) {
  const { workspace, repo, store } = deps;
  const { runner, canCancel } = helpers;

  /** @param {Queue} queue
   * @param {string} id
   * @param {RepoOperation} operation
   * @returns {DeployCard} */
  function cardFor(queue, id, operation) {
    const receipt = operation.deploy_exclusion;
    if (receipt && matchesReceipt(receipt, id, operation)) {
      return exclusionResult(queue, receipt);
    }
    const subject = operation.subjects[0];
    const target = {
      root_dir: workspace,
      operation_id: id,
      attempt_id: operation.attempt_id,
      expected_revision: queue.revision,
      target_base: operation.target_base,
      target_sha: operation.target_sha ?? '',
      ...subject
    };
    /** @param {string} [reason] */
    const refuse = (
      reason = '배포 근거를 확인할 수 없습니다. 목록을 다시 확인하세요.'
    ) => ({ action: null, target, reason });
    if (operation.subjects.length !== 1) {
      return refuse('여러 대상이 연결된 배포입니다. 작업 목록을 확인하세요.');
    }
    if (
      operation.state === 'running' ||
      operation.deploy_launch_requested_at !== undefined ||
      operation.process_identity
    ) {
      // Launch evidence locks cancellation even after the child exits.
      return refuse('');
    }
    if (
      operation.deploy_evidence_invalid ||
      !operation.target_sha ||
      operation.source !== 'automatic' ||
      !['queued', 'retry_pending'].includes(operation.state) ||
      operation.finished_at !== null ||
      !validDeployRequest(
        { ...target, request_id: 'preview', confirmed: true },
        'cancel'
      )
    ) {
      return refuse();
    }
    const attempts = Object.values(queue.attempts);
    const linked = attempts.filter((a) => {
      const origin = a.quickfix_landing?.deploy_wait?.operation_id;
      return (
        origin &&
        (origin === id ||
          helpers.currentTip(origin, queue.repo_operations) === id)
      );
    });
    const attempt = linked[0];
    const landing = attempt?.quickfix_landing;
    const wait = landing?.deploy_wait;
    const pr = queue.pr_wait.filter(
      (row) =>
        row.bead_id === subject.bead_id && row.merge_sha === subject.merged_sha
    );
    if (linked.length + pr.length !== 1) {
      return refuse();
    }
    if (
      attempt &&
      (!isQuickfixDeployWait(attempt) ||
        !wait ||
        landing?.cursor !== 'repo_operations' ||
        landing.reason !== null ||
        landing.deploy_submitting ||
        landing.deploy_skip_request_id ||
        attempt.repo !== repo ||
        wait.repo !== repo ||
        attempt.target_base !== target.target_base ||
        wait.target_base !== target.target_base ||
        wait.attempt_id !== attempt.attempt_id ||
        attempt.bead_id !== target.bead_id ||
        wait.bead_id !== target.bead_id ||
        landing.head_sha !== target.merged_sha ||
        wait.merged_sha !== target.merged_sha ||
        attempt.dismissed_at !== null ||
        !isImplementationSource(attempt) ||
        attempts
          .filter(
            (a) => a.bead_id === subject.bead_id && isImplementationSource(a)
          )
          .at(-1) !== attempt ||
        queue.attempts[attempt.attempt_id] !== attempt)
    ) {
      return refuse();
    }
    const pinned = attempt
      ? { ...target, quickfix_attempt_id: attempt.attempt_id }
      : target;
    if (!operation.execution_hold) {
      return canCancel(id, operation)
        ? { action: 'cancel', target: pinned, reason: '' }
        : refuse();
    }
    if (
      !attempt ||
      !wait ||
      !landing ||
      !deps.readDeployIssue ||
      !deps.resolveBase ||
      operation.execution_hold !== 'deployment_unconfirmed' ||
      operation.hold_reason !== 'deployment_exit_missing' ||
      operation.state !== 'queued' ||
      !pristineDeployment(operation) ||
      helpers.identity(operation) !== id ||
      !operation.attempt_id.startsWith(id + ':') ||
      !/^[0-9]+$/.test(operation.attempt_id.slice(id.length + 1)) ||
      operation.requested_at <= 0 ||
      operation.target_sha !== subject.merged_sha ||
      wait.operation_id !== id ||
      wait.state !== 'queued' ||
      wait.started_at !== null ||
      landing.deploy_operation_id !== undefined ||
      landing.failed_step ||
      landing.incident ||
      attempt.withdrawn ||
      attempt.cleanup_diagnosis ||
      attempt.cause_detail?.recovery ||
      attempt.shared_placement_id ||
      attempt.external_conflict ||
      (attempt.dispatch_route && attempt.dispatch_route !== 'quick_fix') ||
      queue.cleanup_failed?.[subject.bead_id] ||
      queue.attempt_failure_resumes?.[subject.bead_id]?.reservation ||
      queue.pr_wait.some((row) => row.bead_id === subject.bead_id) ||
      Object.values(queue.cleanup_failed ?? {}).some(
        (row) => row.deploy_operation_id === id
      ) ||
      Object.values(queue.repo_operations).some(
        (op) => op.retry_of === id || op.superseded_by === id
      ) ||
      Object.values(queue.discard_operations ?? {}).some(
        (row) =>
          discardOperationActive(row) &&
          (row.attempt_id === attempt.attempt_id ||
            row.bead_id === subject.bead_id)
      ) ||
      Object.values(queue.interactive_sessions).some(
        (row) =>
          (row.bead_id === subject.bead_id ||
            row.bead_id === 'repo-op:' + id) &&
          row.settled_at === null &&
          (row.conversation?.early_diagnosis !== true ||
            !!row.conversation.handoff ||
            !!row.conversation.result)
      ) ||
      queue.done.some((row) => row.bead_id === subject.bead_id) ||
      queue.merge_queue?.some((row) => row.bead_id === subject.bead_id)
    ) {
      return refuse(
        '배포 생략 조건을 확인할 수 없습니다. 진단을 열어 기록을 확인하세요.'
      );
    }
    try {
      if (
        store.humanWaitBlocked(workspace, subject.bead_id) ||
        runner.readLaunchMarker(workspace, id, operation.attempt_id, true) !==
          null ||
        runner.readMarker(workspace, id, operation.attempt_id, true) !== null
      ) {
        return refuse();
      }
    } catch {
      return refuse();
    }
    return { action: 'skip-deploy', target: pinned, reason: '' };
  }

  /** @param {Queue} queue
   * @returns {Record<string,DeployCard>} */
  function deployCards(queue) {
    return Object.fromEntries(
      Object.entries(queue.repo_operations).flatMap(([id, operation]) =>
        operation.kind === 'deploy' &&
        operation.repo_id === repo &&
        (operation.deploy_exclusion ||
          ['queued', 'retry_pending', 'running'].includes(operation.state))
          ? [[id, cardFor(queue, id, operation)]]
          : []
      )
    );
  }

  /** @param {DeployRequest} request */
  async function authorized(request) {
    const base = await deps.resolveBase?.({ force: true });
    if (
      !base?.ok ||
      base.local_only ||
      !base.remote ||
      base.base !== request.target_base ||
      !SHA.test(base.base_oid) ||
      !(await helpers.contains(request.target_sha, base.base_oid))
    ) {
      return false;
    }
    const issue = await deps.readDeployIssue?.(request.bead_id);
    const md = issue?.metadata;
    const review = md?.impl_review;
    return (
      issue?.id === request.bead_id &&
      issue.status === 'resolved' &&
      md?.route === 'quick_fix' &&
      !Object.hasOwn(md, 'shared_spec') &&
      !Object.hasOwn(md, 'shared_result') &&
      !md.foreign_repo &&
      typeof review === 'string' &&
      ADMISSION_RECEIPT_RE.test(review.trim()) &&
      review.trim().split('@')[1] === request.target_sha
    );
  }

  /** @param {DeployAction} action
   * @param {DeployRequest} input
   * @param {()=>boolean} [stillRegistered] */
  async function excludeDeploy(action, input, stillRegistered = () => true) {
    const reject = (reason = 'deployment_changed') => ({
      applied: false,
      reason,
      refresh: true
    });
    if (!validDeployRequest(input, action) || input.root_dir !== workspace) {
      return reject('bad_request');
    }
    const { operation_id: id, request_id } = input;
    /** @param {Queue} queue */
    function matches(queue) {
      const operation = queue.repo_operations[id];
      if (
        !operation ||
        operation.kind !== 'deploy' ||
        operation.repo_id !== repo ||
        queue.revision !== input.expected_revision
      ) {
        return false;
      }
      const card = cardFor(queue, id, operation);
      const expected = { ...card.target, request_id, confirmed: true };
      if (action === 'cancel' && !input.quickfix_attempt_id) {
        delete expected.quickfix_attempt_id;
      }
      return (
        card.action === action &&
        isDeepStrictEqual(input, expected) &&
        stillRegistered()
      );
    }
    const release = await deps.locks.repoOperationLock(repo);
    try {
      const queue = store.snapshot(workspace);
      const prior = Object.values(queue.repo_operations).find(
        (op) => op.deploy_exclusion?.request_id === request_id
      );
      const receipt = prior?.deploy_exclusion;
      if (prior && receipt) {
        const original = { ...targetOf(receipt), request_id, confirmed: true };
        return matchesReceipt(receipt, id, prior) &&
          receipt.action === action &&
          isDeepStrictEqual(input, original)
          ? {
              applied: true,
              replayed: true,
              revision: receipt.revision,
              receipt
            }
          : reject('request_id_conflict');
      }
      if (!matches(queue)) {
        return reject();
      }
      const skip = action === 'skip-deploy';
      const lock = skip
        ? await helpers.deployLock({
            repo,
            nonblocking: true,
            timeout_ms: queue.repo_operations[id].timeout_ms ?? 1000
          })
        : null;
      if (lock && !lock.ok) {
        return reject(lock.code);
      }
      try {
        if (skip && !(await authorized(input))) {
          return reject('landing_unconfirmed');
        }
        const result = store.cancelRepoOperation(workspace, {
          repo_id: repo,
          operation_id: id,
          expected_revision: input.expected_revision,
          exclusion: { ...input, action },
          canCancel: (_op, next) =>
            matches(next) &&
            (!skip ||
              !!(
                lock &&
                lock.child.exitCode === null &&
                lock.child.signalCode === null &&
                !lock.child.killed
              ))
        });
        if (!result.ok) {
          return reject();
        }
        return {
          applied: true,
          revision: result.queue.revision,
          receipt: result.queue.repo_operations[id].deploy_exclusion
        };
      } finally {
        if (lock) {
          await lock
            .release()
            .catch((error) =>
              deps.log?.('deploy lock release failed: %o', error)
            );
        }
      }
    } catch (error) {
      deps.log?.('deploy exclusion failed: %o', error);
      return reject('deployment_exclusion_unavailable');
    } finally {
      release();
    }
  }

  return { deployCards, excludeDeploy };
}
