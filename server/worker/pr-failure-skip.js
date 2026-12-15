/**
 * @typedef {{stage:'deploy'|'post_merge'|'pre_merge', bead_id:string, pr_url:string, operation_id:string, target_base:string, target_sha:string, merge_sha:string|null, base_sha:string, head_sha:string}} FailureSkip
 * @import { Queue, RepoOperation } from './queue-store.js'
 */

/** @param {unknown} value */
function sha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

/**
 * @param {any} pin
 * @returns {pin is FailureSkip}
 */
export function isFailureSkip(pin) {
  return (
    !!pin &&
    ['pre_merge', 'post_merge', 'deploy'].includes(pin.stage) &&
    [pin.bead_id, pin.pr_url, pin.operation_id, pin.target_base].every(
      (value) => typeof value === 'string' && value.length > 0
    ) &&
    [pin.base_sha, pin.head_sha, pin.target_sha].every(sha) &&
    (pin.stage === 'pre_merge' ? pin.merge_sha === null : sha(pin.merge_sha))
  );
}

/**
 * @param {RepoOperation} op
 */
function stopped(op) {
  return (
    op.state === 'failed' &&
    op.failure &&
    !op.failure.interrupted &&
    op.retry?.outcome !== 'pending' &&
    !op.execution_hold &&
    !op.recovery?.outcome_uncertain &&
    !op.deploy_evidence_invalid &&
    !op.covered_by &&
    !op.superseded_by &&
    op.source !== 'manual' &&
    Number.isFinite(op.finished_at) &&
    !/timeout|timed_out|unknown|unconfirmed|interrupted|condition_wait/.test(
      op.failure.code
    )
  );
}

/**
 * Bind a cleanup stop to the untrimmed ledger before projecting or accepting it.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {string} repo
 * @returns {FailureSkip|null}
 */
export function cleanupSkip(queue, bead_id, repo) {
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  const stop = queue.cleanup_failed?.[bead_id];
  if (
    !row?.pr_url ||
    row.cleanup_cursor !== 'repo_operations' ||
    stop?.step !== 'repo_operations' ||
    !row.merge_sha ||
    !row.cleanup_target_sha ||
    !row.cleanup_head_sha ||
    (stop.deploy_operation_id && stop.verify_operation_id) ||
    queue.merge_queue?.some((entry) => entry.bead_id === bead_id) ||
    queue.completion_intents?.[bead_id]?.active_op ||
    Object.values(queue.interactive_sessions || {}).some(
      (session) =>
        session.bead_id === bead_id &&
        session.settled_at === null &&
        (session.conversation?.handoff ||
          session.conversation?.result?.kind === 'takeover')
    )
  ) {
    return null;
  }
  const operations = Object.entries(queue.repo_operations);
  const matches = operations.filter(
    ([id, op]) =>
      op.repo_id === repo &&
      op.subjects?.some(
        (subject) =>
          subject.bead_id === bead_id && subject.merged_sha === row.merge_sha
      ) &&
      (stop.deploy_operation_id
        ? op.kind === 'deploy' && id === stop.deploy_operation_id
        : op.kind === 'verify' &&
          op.target !== 'base_only' &&
          op.verify_stage !== 'pre_merge' &&
          op.verify_head_shas?.includes(row.cleanup_head_sha || '') &&
          (stop.verify_operation_id
            ? stop.verify_operation_id === id
            : !!stop.log_path && op.log_path === stop.log_path) &&
          !op.superseded_by &&
          !operations.some(([, other]) => other.retry_of === id))
  );
  if (matches.length !== 1) {
    return null;
  }
  const [operation_id, op] = matches[0];
  if (
    !stopped(op) ||
    op.pr_skips?.[bead_id] ||
    op.target_sha !==
      (op.kind === 'deploy' ? row.cleanup_target_sha : row.merge_sha) ||
    operations.some(
      ([other_id, other]) =>
        other.retry_of === operation_id ||
        (other.repo_id === repo &&
          other.kind === op.kind &&
          other.target_base === op.target_base &&
          other.subjects?.some(
            (subject) =>
              subject.bead_id === bead_id &&
              subject.merged_sha === row.merge_sha
          ) &&
          other !== op &&
          other.requested_at >= op.requested_at &&
          !other.superseded_by &&
          op.retry_of !== other_id)
    )
  ) {
    return null;
  }
  const pin = {
    stage: op.kind === 'deploy' ? 'deploy' : 'post_merge',
    bead_id,
    pr_url: row.pr_url,
    operation_id,
    target_base: op.target_base,
    target_sha: row.cleanup_target_sha,
    merge_sha: row.merge_sha,
    base_sha: op.effective_base_sha,
    head_sha: row.cleanup_head_sha
  };
  return isFailureSkip(pin) ? pin : null;
}

/**
 * Each PR sharing a candidate tree has its own verified head and URL.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {string} repo
 * @param {any} pr
 * @param {string} base_sha
 * @returns {FailureSkip|null}
 */
export function mergeSkip(queue, bead_id, repo, pr, base_sha) {
  if (
    pr?.state !== 'OPEN' ||
    queue.cleanup_failed?.[bead_id] ||
    queue.pr_wait.some(
      (row) =>
        row.bead_id === bead_id &&
        (row.merge_sha || (row.pr_url && row.pr_url !== pr.url))
    )
  ) {
    return null;
  }
  const matches = Object.entries(queue.repo_operations).filter(([, op]) => {
    const binding = op.pr_verifications?.[bead_id];
    return (
      op.repo_id === repo &&
      op.kind === 'verify' &&
      op.verify_stage === 'pre_merge' &&
      op.target !== 'base_only' &&
      op.target_base === pr.base_ref &&
      op.effective_base_sha === base_sha &&
      binding &&
      binding.pr_url === pr.url &&
      binding.pr_number === pr.number &&
      binding.head_sha === pr.head_sha &&
      op.verify_head_shas?.includes(pr.head_sha) &&
      op.subjects?.some(
        (s) => s.bead_id === bead_id && s.merged_sha === pr.head_sha
      ) &&
      !op.superseded_by
    );
  });
  const tips = matches.filter(
    ([id]) =>
      !Object.values(queue.repo_operations).some((op) => op.retry_of === id)
  );
  if (tips.length !== 1) {
    return null;
  }
  const [operation_id, op] = tips[0];
  const prior = op.pr_skips?.[bead_id];
  if (!stopped(op) || (prior && !prior.merge_rejected)) {
    return null;
  }
  const pin = {
    stage: 'pre_merge',
    bead_id,
    operation_id,
    pr_url: pr.url,
    head_sha: pr.head_sha,
    base_sha,
    target_base: pr.base_ref,
    target_sha: pr.head_sha,
    merge_sha: null
  };
  return isFailureSkip(pin) ? pin : null;
}
