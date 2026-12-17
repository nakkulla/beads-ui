/**
 * Which kind of resume one FAILED quick_fix landing row asks for — re-running
 * the same attempt's settlement, or re-running its session (UI-8h1x §3.1).
 *
 * It lives here, with no imports, because FOUR consumers must read the same one
 * copy: the server's `server/worker/scheduler.js` (which branch `resume()`
 * takes) and the client's `app/views/worker/running-grid.js` (button label),
 * `lane-model.js` (`resume_eligible`), and `index.js` (refusal toast). The
 * server may not pull the client modules — those import `lanes.js` and
 * therefore lit-html — so shared judgment goes in a dependency-free leaf. The
 * precedent is `app/utils/failure-sentences.js` and `app/utils/
 * worker-eligibility.js`, both already imported by `server/worker/*`.
 *
 * The failure TOKENS are owned by dotfiles' workflow contract; which of them a
 * settlement re-run can clear is Worker-internal judgment that beads-ui owns
 * (§3.1, same line as `workflow-state.yaml
 * enclosed_foreign_landing.worker_judgment`). This module changes no contract.
 *
 * The enumerated side is `session`, not `settlement`: settlement-family reasons
 * carry `repo-operation-coordinator.js` codes straight through, so that
 * vocabulary is OPEN and a table of it would go stale with every new code.
 * Session-family reasons are the closed few `server/worker/quickfix-landing.js`
 * writes itself.
 */

/**
 * @param {{ status?: string|null, cause?: string|null, quickfix_lane?: boolean }|null|undefined} attempt
 */
export function isQuickfixDeployWait(attempt) {
  return (
    attempt?.quickfix_lane === true &&
    attempt.status === 'waiting' &&
    attempt.cause === 'landing_deploy_wait'
  );
}

/** @param {any} session */
export function isLiveDeploymentDiagnosis(session) {
  return (
    session.state === 'live' &&
    session.settled_at === null &&
    session.conversation?.early_diagnosis === true
  );
}

/** @param {Record<string,any>} operation */
export function deploymentExited(operation) {
  // A consumed script retry retains the previous exit until its own settlement.
  return (
    operation.state === 'running' &&
    (operation.execution_ended === true ||
      Number.isFinite(operation.finished_at) ||
      (((!operation.retry?.consumed_key &&
        operation.retry?.status !== 'consumed') ||
        operation.execution_hold === 'deployment_unconfirmed') &&
        (Number.isInteger(operation.exit_code) || !!operation.signal)))
  );
}

export const DEPLOY_CHECKING = {
  label: '배포 결과 확인 중',
  detail: 'Worker가 서비스에 반영됐는지 자동으로 확인하고 있습니다.'
};

/** @param {Record<string,any>} deployment */
function explicitHoldLabel(deployment) {
  if (deployment.execution_hold === 'cleanup_unconfirmed') {
    return '배포 중단 · 프로세스 종료 확인 대기';
  }
  if (deployment.execution_hold !== 'deployment_unconfirmed') {
    return null;
  }
  if (deployment.hold_reason?.startsWith('timeout:')) {
    return '배포 시간 초과 · 서비스 확인 필요';
  }
  return deployment.hold_reason?.startsWith('interrupted:')
    ? '배포 중단 · 서비스 확인 필요'
    : '배포 결과 확인 필요';
}

/**
 * @param {Record<string,any>} deployment
 * @returns {{label: string, detail?: string}|null}
 */
export function deployHoldNotice(deployment) {
  const label = explicitHoldLabel(deployment);
  if (!label) {
    return deploymentExited(deployment) ? DEPLOY_CHECKING : null;
  }
  return deploymentExited(deployment)
    ? {
        label,
        detail: '배포 실행은 끝났지만 서비스에 반영됐는지 확인되지 않았습니다.'
      }
    : { label };
}

/** @param {Record<string,any>} deployment */
export function deployHoldLabel(deployment) {
  return deployHoldNotice(deployment)?.label ?? null;
}

/**
 * @param {{ status?: string|null, cause?: string|null, quickfix_lane?: boolean, quickfix_landing?: { deploy_wait?: { state: string, started_at: number|null } }|null, quickfix_deploy?: {state: string, started_at: number|null, retry_wait: boolean, execution_hold?:string,hold_reason?:string,diagnosing?:boolean} }|null|undefined} attempt
 * @param {{ card?: boolean }} [options] - History reads the stored wait only.
 */
export function quickfixDeployProgress(attempt, { card = false } = {}) {
  if (!isQuickfixDeployWait(attempt)) {
    return null;
  }
  const wait = attempt?.quickfix_landing?.deploy_wait;
  const deployment = card ? attempt?.quickfix_deploy : null;
  const current = deployment ?? wait;
  const held = deployment && deployHoldNotice(deployment);
  if (held) {
    return { ...held, started_at: null };
  }
  if (current?.state === 'running') {
    if (card && !deployment) {
      return { label: '배포 상태 확인 필요', started_at: null };
    }
    return {
      label: '배포 중',
      started_at: Number.isFinite(current.started_at)
        ? current.started_at
        : null
    };
  }
  if (card && (current?.state === 'retry_pending' || deployment?.retry_wait)) {
    return { label: '배포 재시도 대기', started_at: null };
  }
  if (deployment && current?.state !== 'queued') {
    return { label: deployResultLabel(deployment.state), started_at: null };
  }
  return {
    label: wait?.state === 'succeeded' ? '착지 정리 중' : '배포 대기',
    started_at: null
  };
}

/** @param {string} state */
export function deployResultLabel(state) {
  if (state === 'failed') {
    return '배포 실패 · 로그 확인 필요';
  }
  return state === 'succeeded'
    ? '배포 성공 · 정리 대기'
    : DEPLOY_CHECKING.label;
}

/**
 * Reasons whose remedy is the session, written verbatim by
 * `server/worker/quickfix-landing.js`. `not_resolved` is retired (UI-5ym8 §5)
 * and appears only in historic records, but it is session-natured, so reading
 * it keeps those rows on their current behaviour.
 *
 * @type {ReadonlySet<string>}
 */
const SESSION_REASONS = Object.freeze(
  new Set([
    'push_not_contained',
    'invalid_impl_review',
    'premature_close',
    'head_mismatch',
    'base_moved',
    'foreign_deploy_unsupported',
    'not_resolved'
  ])
);

/**
 * Session-natured reason FAMILIES, matched by prefix: the delivery-evidence
 * bind (`delivery_unproven:push_log_absent` and siblings) was not proven, which
 * only the session can fix.
 *
 * @type {readonly string[]}
 */
const SESSION_REASON_PREFIXES = Object.freeze(['delivery_unproven:']);

/**
 * The resume kind one failed quick_fix landing asks for. Reads the failure
 * reason ONLY — never the cursor, the worktree, or the session id (§3.2).
 *
 * Unknown reasons default to `settlement` because `settle` is idempotent: a row
 * that really did not land simply fails again and rewrites its reason, so the
 * worst cost of a wrong `settlement` verdict is one wasted settlement pass,
 * while a wrong `session` verdict spawns a session with nothing to do and
 * leaves the row with no way to be cleared (§1). The asymmetry sets the default.
 *
 * An ABSENT reason (`null`/`undefined` landing, or a missing/non-string/empty
 * `reason`) answers `session`: settlement never started, so those rows are
 * correctly session re-runs (§1.2), and `scheduler.js` filters them out before
 * it ever asks. That also keeps every ordinary non-quick_fix failure tile —
 * which carries `quickfix_landing: null` — on its existing labels and its
 * existing `resume_eligible` rule, so no consumer needs a separate guard.
 *
 * @param {{ reason?: string|null }|null|undefined} quickfix_landing
 * @returns {'settlement'|'session'}
 */
export function resumeKindOf(quickfix_landing) {
  const reason =
    quickfix_landing && typeof quickfix_landing.reason === 'string'
      ? quickfix_landing.reason
      : '';
  if (reason.length === 0) {
    return 'session';
  }
  if (SESSION_REASONS.has(reason)) {
    return 'session';
  }
  for (const prefix of SESSION_REASON_PREFIXES) {
    if (reason.startsWith(prefix)) {
      return 'session';
    }
  }
  return 'settlement';
}
