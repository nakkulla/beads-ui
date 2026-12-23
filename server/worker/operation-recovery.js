import { createHash } from 'node:crypto';
import { parsePrNumber } from '../workflow-enrich.js';
import { ENV_ERROR_PATTERNS, SCRIPT_FAILURE_LINE_RE } from './failure-class.js';
import {
  scriptIdentity,
  scriptRetryConsumptionKey
} from './resolution-ladder.js';
import { workRecoveryClassification } from './work-recovery-policy.js';

const OWNERSHIP_FAILURES = new Set([
  'repo_ops_worktree_unowned',
  'repo_ops_ancestry_check_failed',
  'remote_history_not_monotonic',
  'repo_ops_worktree_align_failed',
  'manual_target_missing'
]);

/**
 * Classify terminal evidence without changing the failed operation or retry.
 *
 * @param {{ operation: any, policy_supported: boolean, classify: (key: string) => { classification: string, disposition: string, reason: string|null }|null }} input
 */
export function classifyOperationRecovery({
  operation,
  policy_supported,
  classify
}) {
  if (operation?.state !== 'failed') {
    return null;
  }
  const failure = operation.failure || {};
  const retry = operation.retry;
  const outcome_uncertain =
    failure.interrupted === true ||
    failure.code === 'interrupted_without_terminal_exit' ||
    operation.recovery?.outcome_uncertain === true ||
    operation.recovery?.classification === 'unknown_outcome';
  let key = 'unknown_error';
  /** @type {string|null} */
  let proof_gap = null;
  if (!policy_supported) {
    key = 'unknown_error';
  } else if (outcome_uncertain) {
    key = 'unknown_outcome';
  } else if (OWNERSHIP_FAILURES.has(failure.code)) {
    key = 'ownership_uncertain';
  } else if (failure.fetch_failure || failure.code === 'timeout') {
    key = 'unknown_error';
  } else if (operation.kind === 'deploy' && failure.code === 'condition_wait') {
    // A `[deploy]` exit 75 (dotfiles-rnyd9) is the script's own "the outside
    // condition refused, rerun is safe" — never a reproduced code defect, so it
    // takes the contract's wait entry and no repair handoff. A pin without the
    // entry (schema 2) yields null below and the row stays `unknown_error`.
    key = 'condition_wait';
  } else if (
    ['verify', 'deploy', 'job'].includes(operation.kind) &&
    failure.code === 'script_failed' &&
    failureReproduced(operation) &&
    scriptIdentity(operation) !== null &&
    typeof operation.target_sha === 'string' &&
    /^[0-9a-f]{40}$/.test(operation.target_sha) &&
    Number.isInteger(operation.exit_code)
  ) {
    const summary = typeof failure.summary === 'string' ? failure.summary : '';
    const detail = typeof failure.detail === 'string' ? failure.detail : '';
    const errors = (failure.failed_files ?? []).map(
      (/** @type {{ error: string }} */ { error }) => error
    );
    const env_or_auth = [summary, detail, ...errors].some(
      (text) =>
        ENV_ERROR_PATTERNS.some(({ re }) => re.test(text)) ||
        /not authenticated|login|permission denied|EACCES|401|403|credential|token expired/i.test(
          text
        )
    );
    proof_gap = env_or_auth
      ? 'env_or_auth_pattern'
      : SCRIPT_FAILURE_LINE_RE.test(summary.trim())
        ? null
        : 'no_script_failure_line';
    key = proof_gap === null ? 'local_code_defect' : 'verification_failure';
  } else if (
    failure.code === 'script_failed' &&
    (retry?.outcome === 'not_applicable' ||
      (retriedAlone(operation) && !failureReproduced(operation)) ||
      (retry?.first_failure &&
        (retry.first_failure.fingerprint !== failure.fingerprint ||
          retry.first_failure.evidence_confirmed !== true ||
          failure.evidence_confirmed !== true)))
  ) {
    key = 'verification_failure';
  } else if (failure.code === 'credential_missing') {
    key = 'credential_missing';
  }
  const classification = classify(key) || {
    classification: 'unknown_error',
    disposition: 'wait',
    reason: 'unclassified'
  };
  const code_defect =
    key === 'local_code_defect' && classification.disposition === 'repair';
  return {
    classification: classification.classification,
    disposition: classification.disposition,
    reason: classification.reason,
    code_defect,
    prover: code_defect ? 'deterministic_owned_script_failure' : null,
    proof_gap,
    ...(outcome_uncertain ? { outcome_uncertain: true } : {}),
    handoff_key: code_defect
      ? createHash('sha256')
          .update(
            JSON.stringify({
              repo_id: operation.repo_id,
              kind: operation.kind,
              target_sha: operation.target_sha,
              script_blob_sha: operation.script_blob_sha,
              script_mode: operation.script_mode,
              failure_code: failure.code,
              fingerprint: failure.fingerprint
            })
          )
          .digest('hex')
      : null
  };
}

/**
 * Whether a failed verify is the one a red-base wait may start from (UI-ty6k
 * §4.1 1단계, contract entry `verify_failure_after_same_candidate_retry`): the
 * workspace's own `script_failed`, with the same-candidate retry actually
 * spent. Read from the raw record — a legacy record with no retry state proves
 * nothing about a re-run. A foreign target's failure stays a plain hold
 * (§4.4), which is what the `repo_id` check enforces.
 *
 * @param {any} operation
 * @param {string} repo_id - The workspace's own repo id.
 * @returns {boolean}
 */
export function retriedScriptFailureIn(operation, repo_id) {
  return (
    !!operation &&
    operation.kind === 'verify' &&
    operation.state === 'failed' &&
    operation.repo_id === repo_id &&
    operation.failure?.code === 'script_failed' &&
    operation.retry?.outcome === 'consumed' &&
    !operation.retry.blocked_reason
  );
}

/**
 * A consumed retry without a key was spent on the failed files alone, inside
 * the first run. A whole second run always names its key.
 *
 * @param {any} op
 */
export function retriedAlone(op) {
  return op?.retry?.outcome === 'consumed' && op.retry.consumed_key === null;
}

/**
 * Whether the one retry failed the way the first run did. Forbidding another
 * whole run is no such proof: a retry without a key proves it only with the
 * errors its files left in both runs.
 *
 * @param {any} op
 */
export function failureReproduced(op) {
  const { failure, retry } = op ?? {};
  const first = retry?.first_failure;
  return (
    retry?.outcome === 'consumed' &&
    typeof failure?.fingerprint === 'string' &&
    failure.fingerprint.length > 0 &&
    first?.fingerprint === failure.fingerprint &&
    first.evidence_confirmed === true &&
    failure.evidence_confirmed === true &&
    (!!retry.consumed_key ||
      (!retry.blocked_reason &&
        !!first.failed_files?.length &&
        !!failure.failed_files?.length))
  );
}

/**
 * Omit the candidate SHA only for grouping failures, never for verifying the
 * original handoff key or identifying a run.
 *
 * @param {any} op
 * @param {string} repo
 */
export function confirmedFailureKey(op, repo) {
  if (
    !retriedScriptFailureIn(op, repo) ||
    op.source !== 'automatic' ||
    op.verify_stage !== 'pre_merge' ||
    op.retry_of ||
    op.execution_hold ||
    op.cancel_request ||
    op.dismissed ||
    op.recovery?.outcome_uncertain ||
    op.failure.interrupted ||
    !/^[a-f0-9]{64}$/.test(op.failure.fingerprint) ||
    !failureReproduced(op) ||
    op.retry.first_failure.code !== 'script_failed' ||
    op.retry.first_failure.interrupted ||
    op.retry.first_fingerprint !== op.failure.fingerprint ||
    !Number.isFinite(op.started_at) ||
    !Number.isFinite(op.finished_at) ||
    !Number.isInteger(op.exit_code) ||
    op.exit_code === 0 ||
    op.signal ||
    !op.target_base ||
    !op.script_path ||
    op.script_object_type !== 'blob' ||
    op.script_mode !== '100755' ||
    !/^[0-9a-f]{40}$/.test(op.script_blob_sha) ||
    !/^[0-9a-f]{40}$/.test(op.effective_base_sha) ||
    !/^[0-9a-f]{40}$/.test(op.target_tree) ||
    op.verify_head_sha !== op.target_sha
  ) {
    return null;
  }
  return JSON.stringify([
    repo,
    op.target_base,
    op.effective_base_sha,
    op.script_path,
    op.script_blob_sha,
    op.script_mode,
    op.failure.code,
    op.failure.fingerprint
  ]);
}

/**
 * Check the actual retry and PR binding before sharing a repair. The base
 * diagnostic may be terminal before its recovery classification is saved.
 *
 * @param {import('./queue-store.js').RepoOperation} op
 * @param {string} repo
 * @param {string} [key]
 */
function repairGroup(op, repo, key) {
  const group = confirmedFailureKey(op, repo);
  if (!group || op.superseded_by || op.recovery?.policy_supported === false) {
    return null;
  }
  const retry = scriptRetryConsumptionKey(op);
  if (
    !retry ||
    (!retriedAlone(op) &&
      !retry.every((part, i) => part === op.retry?.consumed_key?.[i]))
  ) {
    return null;
  }
  const result = classifyOperationRecovery({
    operation: op,
    policy_supported: true,
    classify: workRecoveryClassification
  });
  if (!result?.code_defect) {
    return null;
  }
  if (op.target === 'base_only') {
    return !key && op.target_sha === op.effective_base_sha ? group : null;
  }
  const subject = op.subjects[0];
  const binding = op.pr_verifications?.[subject.bead_id];
  return op.recovery?.code_defect &&
    op.recovery.disposition === 'repair' &&
    result.handoff_key === key &&
    binding &&
    binding.pr_number === parsePrNumber(binding.pr_url) &&
    binding.head_sha === op.target_sha &&
    subject.merged_sha === op.target_sha
    ? group
    : null;
}

/**
 * Keep the per-operation key for creation and retry. A failed base check can
 * additionally identify a prior reservation made before that check ran.
 *
 * @param {Record<string, import('./queue-store.js').RepoOperation>} operations
 * @param {import('./queue-store.js').RepoOperation} operation
 * @param {string} key
 */
export function matchingRepairHandoffs(operations, operation, key) {
  const rows = Object.values(operations);
  const repo = operation.repo_id;
  const group = repairGroup(operation, repo, key);
  const reproduced =
    group &&
    rows.some(
      (base) => base.target === 'base_only' && repairGroup(base, repo) === group
    );
  /** @type {import('./queue-store.js').RepairHandoff[]} */
  const exact = [];
  /** @type {import('./queue-store.js').RepairHandoff[]} */
  const shared = [];
  for (const other of rows) {
    const handoff = other.recovery?.handoff;
    if (!handoff) {
      continue;
    }
    if (handoff.key === key) {
      exact.push(handoff);
    } else if (
      reproduced &&
      handoff.state !== 'reused' &&
      repairGroup(other, repo, handoff.key) === group
    ) {
      shared.push(handoff);
    }
  }
  return [...exact, ...shared];
}

/**
 * Build the ordinary workflow handoff; logs remain references, never contents.
 *
 * @param {{ operation_id: string, operation: any }} input
 * @returns {string}
 */
export function repairHandoffDescription({ operation_id, operation }) {
  const failure = operation.failure || {};
  const script_path = operation.script_path || '(스크립트 경로 확인 필요)';
  return [
    '## 출처/배경',
    `- 원본 Bead: ${operation.subjects.map((/** @type {any} */ subject) => subject.bead_id).join(', ')}`,
    `- operation: ${operation_id}`,
    `- 대상: ${operation.target_sha} (base ${operation.target_base}, 정책 ${operation.effective_base_sha})`,
    `- 스크립트: ${script_path} (blob ${operation.script_blob_sha}, mode ${operation.script_mode})`,
    `- 실패: ${failure.code} · exit ${operation.exit_code} · ${failure.summary || '(요약 없음)'}`,
    `- 로그: ${operation.log_path || '(없음)'}`,
    '',
    '## 기대 효과',
    '동일 입력에서 재현된 소유 코드 결함을 수정하고 검증된 PR·배포 뒤 원래 정리를 재시도한다.',
    '',
    '## 영향 surface와 경계',
    '일반 workflow의 승인·검토·PR·배포를 따른다. 원본 실패·로그·부분 효과를 보존하며 공유 배포 worktree에서 수정하지 않는다.',
    '일회성 잡은 explicit replaces와 실제 실행·산출·clean 검증을 거친 뒤 원래 정리를 재시도한다. 수정 PR 생성만으로 원본을 닫지 않는다.',
    '',
    '## scope',
    `- ${script_path}`,
    '',
    '## 검증 bundle',
    `- baseline_red: command=REPO_OPS_TARGET_SHA=${operation.target_sha} REPO_OPS_TARGET_BASE=${operation.target_base} REPO_OPS_REPO_ROOT="$PWD" ${script_path} | base=${operation.target_sha} | exit=${operation.exit_code}`,
    '- 동일 실패 재현 근거와 승인 artifact를 확인하고 원인 수정 뒤 저장소 필수 검증을 실행한다.',
    '- 수정 대상의 실제 종료·산출·clean 및 배포 성공을 확인한 뒤 원본 [정리 재시도]와 닫힘을 확인한다.'
  ].join('\n');
}
