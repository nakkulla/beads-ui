/**
 * @import {Attempt, Queue, VerifyRepairReservation} from './queue-store.js'
 */
import { discardOperationActive } from './discard-phase.js';
import { hubWindowPending } from './hub-attempt.js';
import { resolutionLineage } from './merge-queue.js';
import { conflictConversationOwns } from './queue-store.js';

/**
 * A candidate here only wakes the gate. The operation coordinator still
 * materializes the candidate and verifies tree and script identity.
 *
 * @param {Queue} queue
 * @param {VerifyRepairReservation} request
 * @param {string} bead_id
 * @param {{url:string,head_sha:string,base_ref:string,base_sha?:string}} pr
 */
export function hasCurrentVerification(queue, request, bead_id, pr) {
  const matches = Object.values(queue.repo_operations).filter((op) => {
    const binding = op.pr_verifications?.[bead_id];
    return (
      op.kind === 'verify' &&
      op.target !== 'base_only' &&
      !op.superseded_by &&
      op.verify_stage !== 'post_merge' &&
      op.repo_id === request.repo &&
      op.target_base === pr.base_ref &&
      op.effective_base_sha === pr.base_sha &&
      op.verify_head_shas.includes(pr.head_sha) &&
      (binding
        ? binding.pr_url === pr.url && binding.head_sha === pr.head_sha
        : op.subjects.some((item) => item.bead_id === bead_id))
    );
  });
  return (
    matches.length === 1 &&
    ['succeeded', 'running', 'queued', 'retry_pending'].includes(
      matches[0].state
    )
  );
}

/**
 * The retry origin can be a child of the first resolver. Follow handoffs in
 * both directions, accepting a paused parent only after its confirmed exit.
 *
 * @param {Queue} queue
 * @param {Attempt} leaf
 */
export function resolverHistory(queue, leaf) {
  const attempts = Object.values(queue.attempts);
  const seen = new Set([leaf.attempt_id]);
  let first = leaf;
  let history = 0;
  while (
    first.resumed_from ||
    (first.retry?.origin_attempt_id &&
      first.retry.origin_attempt_id !== first.attempt_id)
  ) {
    const previous = first.resumed_from || first.retry?.origin_attempt_id;
    const parent = previous && queue.attempts[previous];
    if (!parent) {
      return null;
    }
    if (!parent.conflict_resolution) {
      break;
    }
    if (
      seen.has(parent.attempt_id) ||
      parent.bead_id !== leaf.bead_id ||
      parent.repo !== leaf.repo ||
      parent.target_base !== leaf.target_base ||
      (parent.pr_url && leaf.pr_url && parent.pr_url !== leaf.pr_url) ||
      parent.withdrawn ||
      hubWindowPending(parent) ||
      (parent.control && parent.control.phase !== 'done') ||
      (parent.status === 'paused'
        ? !parent.finished_at
        : !['superseded', 'failed', 'done'].includes(parent.status || '')) ||
      (first.resumed_from &&
        attempts.filter((a) => a.resumed_from === parent.attempt_id).length !==
          1)
    ) {
      return null;
    }
    seen.add(parent.attempt_id);
    if (parent.status === 'paused') {
      history++;
    }
    first = parent;
  }
  // A pause another attempt already resumed is not a live attempt; adding it
  // to `seen` lets callers that skip `seen` pauses agree with this check.
  for (const a of attempts) {
    if (
      a.bead_id === leaf.bead_id &&
      a.status === 'paused' &&
      attempts.some((b) => b.resumed_from === a.attempt_id)
    ) {
      seen.add(a.attempt_id);
    }
  }
  if (
    attempts.some(
      (a) =>
        a.bead_id === leaf.bead_id &&
        a !== leaf &&
        (a.status === 'running' ||
          a.status === 'retry_wait' ||
          hubWindowPending(a) ||
          (a.status === 'paused' && !seen.has(a.attempt_id)) ||
          a.resumed_from === leaf.attempt_id)
    )
  ) {
    return null;
  }
  return { first, history, seen };
}

/**
 * A legacy wait may have been bound to the *successor*. Recover its origin
 * only when exactly one failed verification ties that checkout to this PR.
 *
 * @param {Queue} queue
 * @param {Attempt} first
 * @param {string} url
 * @param {string} head_ref
 * @returns {VerifyRepairReservation|null}
 */
export function originalRepair(queue, first, url, head_ref) {
  const repair = queue.verify_repairs?.[url];
  const head_sha = first.head_oid;
  const base_sha = first.base_oid;
  if (
    !first.verify_repair ||
    !head_sha ||
    !base_sha ||
    (first.pr_url && first.pr_url !== url) ||
    repair?.bead_id !== first.bead_id ||
    repair.count < 1
  ) {
    return null;
  }
  const saved = repair.reservation || repair.last_request;
  if (saved) {
    return saved.origin_attempt_id === first.attempt_id &&
      saved.head_sha === head_sha &&
      saved.head_ref === head_ref &&
      saved.hold.base_sha === base_sha &&
      (!saved.repo || saved.repo === first.repo) &&
      (!saved.target_base || saved.target_base === first.target_base)
      ? saved
      : null;
  }
  const matches = Object.entries(queue.repo_operations).filter(
    ([, op]) =>
      op.kind === 'verify' &&
      op.verify_stage !== 'post_merge' &&
      op.repo_id === first.repo &&
      op.target_base === first.target_base &&
      op.state === 'failed' &&
      op.failure?.code === 'script_failed' &&
      op.retry?.outcome === 'consumed' &&
      !op.retry.blocked_reason &&
      op.effective_base_sha === base_sha &&
      op.verify_head_shas.includes(head_sha) &&
      op.subjects.some((s) => s.bead_id === first.bead_id)
  );
  if (matches.length !== 1) {
    return null;
  }
  const [operation_id, op] = matches[0];
  return {
    attempt_id: first.attempt_id,
    origin_attempt_id: first.attempt_id,
    repo: first.repo,
    target_base: first.target_base,
    head_sha,
    head_ref,
    launched: true,
    hold: {
      class: 'pre_merge_hold',
      cause: 'verify_failure',
      reason: 'script_failed',
      head_sha,
      base_sha,
      operation_id,
      summary: op.failure?.summary ?? null,
      log_path: op.log_path,
      at: op.finished_at ?? 0,
      comment_at: null
    }
  };
}

/**
 * Only an existing seat can offer an immediate retry. The click still has to
 * pass the fresh remote observation and the scheduler's live owner checks.
 *
 * @param {string} workspace
 * @param {Queue} queue
 * @param {string} root
 */
export function resolutionStatus(workspace, queue, root) {
  const entry = queue.merge_queue?.find((item) => item.bead_id === root);
  const wait = entry?.resolution;
  const id = wait && wait.state !== 'invalid' ? wait.subject_bead_id : root;
  const attempts = Object.values(queue.attempts || {});
  const pending = attempts.filter(
    (a) =>
      a.bead_id === id &&
      a.conflict_resolution &&
      (a.status === 'running' ||
        a.status === 'paused' ||
        a.status === 'retry_wait' ||
        hubWindowPending(a))
  );
  const reserved = Object.values(queue.verify_repairs || {}).find(
    (r) => r.bead_id === id
  )?.reservation;
  if (!pending.length && !reserved && !wait) {
    return null;
  }
  const current = pending.filter(
    (a) => !attempts.some((b) => b.resumed_from === a.attempt_id)
  );
  if (
    !current.length &&
    !reserved &&
    !wait &&
    !pending.some(
      (a) => a.status !== 'paused' || !a.finished_at || hubWindowPending(a)
    )
  ) {
    return null;
  }
  const leaf = current.length === 1 ? current[0] : null;
  const trace = leaf && resolverHistory(queue, leaf);
  const history = trace?.history ?? 0;
  const status = {
    history,
    live: false,
    allowed: false,
    next_at: /** @type {number|null} */ (null)
  };
  if (leaf?.status === 'running') {
    const live = !!leaf.pid || leaf.hub_phase === 'live';
    return {
      ...status,
      state: live ? 'running' : 'waiting',
      live,
      reason: live
        ? leaf.verify_repair
          ? '검증 수리 중'
          : '충돌 자동 해결 중'
        : '실행 확인 대기'
    };
  }
  if (leaf?.status === 'paused') {
    return {
      ...status,
      state: 'paused',
      reason: leaf.cause?.startsWith('provider_outage:')
        ? '공급자 복구 대기'
        : leaf.cause?.startsWith('account_preempt:')
          ? '계정 교체 대기'
          : '충돌 해결 일시정지'
    };
  }
  if (!leaf && wait?.state === 'ready') {
    return null;
  }
  if (reserved) {
    return {
      ...status,
      state: 'waiting',
      reason: !queue.auto_merge
        ? '자동 머지 꺼짐'
        : reserved.launched
          ? '수리 결과 확인 대기'
          : '검증 수리 시작 대기'
    };
  }
  const lineage = entry && resolutionLineage(queue, entry);
  if (
    !leaf ||
    !trace ||
    !wait ||
    wait.state === 'invalid' ||
    lineage?.state !== 'retry' ||
    lineage.leaf !== leaf ||
    !leaf.retry
  ) {
    return { ...status, state: 'unknown', reason: '충돌 해소 기록 확인 필요' };
  }
  const next_at =
    queue.lineages?.find((row) => row.bead_id === id)?.next_at ??
    leaf.retry.next_at;
  const url = queue.completion_intents?.[root]?.subject.pr_url || leaf.pr_url;
  const request_missing =
    trace.first.verify_repair &&
    (!url || !originalRepair(queue, trace.first, url, wait.head_ref));
  const blocked =
    request_missing ||
    Object.values(queue.discard_operations || {}).some(
      (item) =>
        (item.bead_id === id || item.bead_id === root) &&
        discardOperationActive(item)
    ) ||
    !url ||
    !wait.head_ref ||
    !wait.base_ref ||
    !wait.dispatch_head_sha ||
    entry?.authority?.source === 'auto_reverify' ||
    (leaf.conflict_queue_bead_id && leaf.conflict_queue_bead_id !== root) ||
    (leaf.pr_url && leaf.pr_url !== url) ||
    leaf.target_base !== wait.base_ref ||
    (queue.completion_intents?.[root] &&
      queue.completion_intents[root].phase !== 'merging') ||
    entry?.hold ||
    queue.merge_shelved?.[id] ||
    queue.auto_merge_skips?.[id] ||
    (!queue.auto_merge && entry?.authority?.source !== 'manual') ||
    hubWindowPending(leaf) ||
    queue.attempt_failure_resumes?.[id]?.reservation ||
    conflictConversationOwns(
      workspace,
      queue,
      id,
      root,
      wait.dispatch_head_sha,
      url
    );
  return {
    ...status,
    state: 'retry_wait',
    next_at,
    allowed: !blocked,
    reason: request_missing
      ? '최초 수리 대상 확인 필요'
      : !queue.auto_merge && entry?.authority?.source !== 'manual'
        ? '자동 머지 꺼짐'
        : blocked
          ? '머지 권한 또는 해소 세션 확인 필요'
          : '충돌 해소 재시도 대기'
  };
}
