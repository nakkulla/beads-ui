/**
 * The intentionally small RepoOperation entry point. It owns durable
 * prerecording, launch serialization, and restart reconciliation; callers
 * never spawn directly. The repo-operation lock is held across the whole
 * launch path (bind → resolve → prerecord → align → spawn → record), and
 * durable running-state serializes across restarts where the in-process lock
 * cannot.
 */
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  FAILURE_SENTENCES,
  SEAT_WAIT_EXPIRED,
  failureSummaryWords,
  recoveryWords,
  reportedFailureSummary
} from '../../app/utils/failure-sentences.js';
import { GITHUB_UNREACHABLE } from '../../app/utils/github-wait.js';
import { debug } from '../logging.js';
import { duplicateStillUntouched } from './completion-intent.js';
import { queryDeployEffect } from './deploy-effect.js';
import { createDeployExclusion } from './deploy-exclusion.js';
import { acquireDeployLock } from './deploy-lock.js';
import { SUMMARY_MAX_CHARS, scriptSummary } from './failure-class.js';
import { repoOperationFacts } from './failure-incident-lines.js';
import {
  borrowsPatchedSuccess,
  forcedLinkOf,
  forcedPast,
  provenSuccess
} from './force/forced-links.js';
import { createForcedOperations } from './forced-operations.js';
import {
  FOREIGN_CANDIDATE_OWNER_SUFFIX,
  foreignCandidateCommonDir,
  foreignCandidateOwnerPath,
  foreignCandidateRoot,
  readForeignCandidateOwner,
  writeForeignCandidateOwner
} from './foreign-target.js';
import {
  classifyGithubFailure,
  createGh,
  isTransientGithubFailure
} from './gh.js';
import { createManualDeployNotifications } from './manual-deploy-notifications.js';
import {
  classifyOperationRecovery,
  matchingRepairHandoffs,
  repairHandoffDescription
} from './operation-recovery.js';
import { describePrVerification } from './pr-verification-display.js';
import { DEFAULT_START_TOLERANCE_MS } from './process-controller.js';
import {
  activeFollowupRecheck,
  heldForSeat,
  heldWithoutBead,
  linkedQuickfixDeploy,
  nextExplicitManualRun,
  normalizeDeployRestart,
  reverifyAuthority,
  validSubjectDelivery
} from './queue-store.js';
import { judgeQuickFixHandoff } from './quick-fix-handoff.js';
import { lastAttemptOutput } from './repo-operation-log.js';
import {
  conditionWaitPolicy,
  failureSelfRepairEnabled,
  repoOperationPolicySupported
} from './repo-operation-policy.js';
import { createRepoOperationRunner } from './repo-operation-runner.js';
import { createRepoOperationTransitionLauncher } from './repo-operation-transition.js';
import {
  beginRepoOpsDisplayResolution,
  recordRepoOpsResolution,
  refreshRepoOpsDisplay,
  repoOpsDisplayFor
} from './repo-ops-display.js';
import {
  DEFAULT_REPO_OPS_TIMEOUT_MS,
  resolveEffectiveRepoOps,
  resolveRepoOps
} from './repo-ops-resolver.js';
import {
  conditionWaitSchedule,
  conditionWaitState,
  manualVerifyOperationId,
  normalizeScriptRetry,
  resolutionAccess,
  scriptRetryApplicable,
  scriptRetryConsumptionKey
} from './resolution-ladder.js';
import { saveManualVerification } from './verification-operations.js';
import { progressGrant } from './verification-progress.js';
import { createVerificationQueue, digest } from './verification-queue.js';
import {
  WAIT_LIMIT_MS,
  checkNotRun,
  readPressure,
  sinceSeatWait,
  supportsPressure,
  workspaceName
} from './verification-records.js';
import {
  LandingIssue,
  checkAwaitsPerson,
  checkNotStarted,
  operationContext,
  operationTurn
} from './verification-turns.js';
import { conditionWaitRelease } from './wait-judgment.js';
import {
  workRecoveryClassification,
  workRecoveryReady
} from './work-recovery-policy.js';
import { createRepoOpsDeployWorktreeManager } from './worktree.js';

/**
 * @typedef {{ createIssue: (input: { title: string, description: string, type: string, priority: number, metadata: Record<string, string> }) => Promise<string>, addDependency: (from_id: string, to_id: string, type: string) => Promise<void>, issueStatus: (bead_id: string) => Promise<string|null>, readIssue: (bead_id: string) => Promise<{ issue_type: string, description: string, metadata: Record<string, any>, status: string }>, pinQuickFix: (bead_id: string, receipt: string) => Promise<void> }} RepairHandoffAdapter
 */

/**
 * @typedef {import('./queue-store.js').RepoOperation} RepoOperation
 * @typedef {import('./verification-rerun.js').RunFailure} RunFailure
 * @typedef {{ expected_revision: number, state:string, execution_hold:string|null, hold_reason:string|null }} RemovalObservation
 * @typedef {{ repo_id: string, operation_id: string, attempt_id: string, target_sha: string, confirmed: boolean, service_checked?:boolean } & Partial<RemovalObservation>} DeploymentConfirmation
 * @typedef {{ repo_id:string, operation_id:string, attempt_id?:string|null, target_sha:string|null, action:'stop_condition'|'recheck'|'cancel_wait', confirmed?:boolean, bead_ids?:string[] } & RemovalObservation} RemovalRequest
 * @typedef {{ok:boolean, applied?:boolean, code?:string, bead_ids?:string[]}} RemovalResult
 */

const default_log = debug('worker:repo-ops');

const RECONCILE_GRACE_MS = 5000;
const EFFECT_QUERY_INTERVAL_MS = 10 * 60_000;

/**
 * Shared verifies can acquire PR bindings after their subjects freeze. A
 * successor still serves the issues attached to each earlier attempt.
 *
 * @param {Record<string,RepoOperation>} operations
 * @param {RepoOperation} operation
 */
export function operationImpact(operations, operation) {
  const chain = new Set([operation]);
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {Map<string,{bead_id:string,pr_number:number}>} */
  const prs = new Map();
  for (const record of chain) {
    for (const { bead_id } of record.subjects || []) {
      ids.add(bead_id);
    }
    for (const [bead_id, { pr_number }] of Object.entries(
      record.pr_verifications ?? {}
    )) {
      ids.add(bead_id);
      prs.set(bead_id + '#' + pr_number, { bead_id, pr_number });
    }
    const prior = record.retry_of && operations[record.retry_of];
    if (
      prior &&
      prior.repo_id === operation.repo_id &&
      prior.kind === operation.kind
    ) {
      chain.add(prior);
    }
  }
  if (operation.source === 'manual') {
    ids.delete('manual');
  }
  return { bead_ids: [...ids], prs: [...prs.values()] };
}

/**
 * Stable failure identity per master spec §5: a digest over the failure class
 * and the terminal evidence, so identical failures can be recognized later.
 *
 * @param {{ code: string, exit_code?: number|null, signal?: string|null, log_digest?: string|null }} input
 */
export function failureFingerprint(input) {
  return crypto
    .createHash('sha256')
    .update(
      [
        input.code,
        String(input.exit_code ?? ''),
        String(input.signal ?? ''),
        String(input.log_digest ?? '')
      ].join('\n')
    )
    .digest('hex');
}

/**
 * Name the files that failed in one run of a judged check. Equal fingerprints
 * then mean the same files failed the same way.
 *
 * @param {RunFailure} run
 */
function runFailureFields({ digest, files }) {
  return {
    fingerprint: digest,
    summary: `FAIL ${files[0].file}: ${files[0].error}`.slice(
      0,
      SUMMARY_MAX_CHARS
    ),
    failed_files: files
  };
}

/**
 * Whether a failed or cancelled verify settled before a person's `[머지]` authority
 * was granted (UI-6i6ws). Only such a failure is one the person could have
 * seen, so only it is re-run; the failure of that very re-run settles after
 * the grant and is adopted. A record with no settle time is never re-run.
 *
 * @param {{ finished_at?: unknown, requested_at?: unknown }} operation
 * @param {unknown} requested_at - The authority's click arrival (`clicked_at`,
 * else `granted_at`), in ms.
 * @returns {boolean}
 */
export function failedBeforeRequest(operation, requested_at) {
  if (typeof requested_at !== 'number' || !Number.isFinite(requested_at)) {
    return false;
  }
  const settled = Number.isFinite(operation.finished_at)
    ? Number(operation.finished_at)
    : Number.isFinite(operation.requested_at)
      ? Number(operation.requested_at)
      : null;
  return settled !== null && settled < requested_at;
}

/**
 * What a person's retry of a held verify answers to the common runner. It
 * names the hold and the click alone, so a restart or another pass over the
 * same click answers the same and opens nothing twice. A retry without a click
 * time runs its one successor in the chain, so the hold alone names it.
 *
 * @param {string} operation_id - The held verify.
 * @param {number|undefined} requested_at - The click, as for
 * {@link failedBeforeRequest}.
 */
function seatAnswer(operation_id, requested_at) {
  return digest(['seat-resubmit', operation_id, requested_at ?? null]);
}

/**
 * The answer of a click to the hold that this PR head ended in on an earlier
 * base. A moved base gives the verify another identity, so no retry chain leads
 * to that hold. Any later verify that is not of this same click has already
 * replaced it.
 *
 * @param {Record<string, RepoOperation>} operations
 * @param {{ bead_id: string, head_sha: string, retry_requested_at?: number }} candidate
 * @returns {string|undefined}
 */
function movedSeatAnswer(operations, candidate) {
  const { bead_id, retry_requested_at } = candidate;
  const verifies = Object.entries(operations).filter(
    ([, operation]) =>
      operation.verify_stage === 'pre_merge' &&
      operation.verify_head_sha === candidate.head_sha.toLowerCase() &&
      operation.subjects.some((subject) => subject.bead_id === bead_id)
  );
  const [held_id, held] =
    verifies
      .filter(([, operation]) => heldForSeat(operation))
      .sort(([, a], [, b]) => Number(b.finished_at) - Number(a.finished_at))
      .at(0) ?? [];
  if (!held_id || !held || !failedBeforeRequest(held, retry_requested_at)) {
    return undefined;
  }
  const answer = seatAnswer(held_id, retry_requested_at);
  return verifies.every(
    ([id, operation]) =>
      id === held_id ||
      operation.requested_at < Number(held.finished_at) ||
      operation.resubmit_id === answer
  )
    ? answer
    : undefined;
}

/**
 * The record that re-runs `operation_id` on a person's cleanup retry, if one
 * was recorded (UI-btsr §3.2). One is recorded per failed tip under the
 * repo-operation lock; should two ever exist, the earliest wins so every
 * reader agrees.
 *
 * @param {Record<string, any>} operations
 * @param {string} operation_id
 * @returns {string|null}
 */
function retrySuccessorOf(operations, operation_id) {
  /** @type {string|null} */
  let found_id = null;
  /** @type {any} */
  let found = null;
  for (const [candidate_id, candidate] of Object.entries(operations)) {
    if (candidate?.retry_of !== operation_id) {
      continue;
    }
    const earlier =
      found === null ||
      candidate.requested_at < found.requested_at ||
      (candidate.requested_at === found.requested_at &&
        candidate_id.localeCompare(String(found_id)) < 0);
    if (earlier) {
      found_id = candidate_id;
      found = candidate;
    }
  }
  return found_id;
}

/**
 * Follow `retry_of` successors to the end of the chain (UI-btsr §3.2). A
 * terminal record never reopens — a retry records a successor naming it —
 * so the CURRENT state of one identity is the chain's tip. A record without
 * a successor is its own tip, which leaves every chain-free read unchanged.
 *
 * @param {Record<string, any>} operations
 * @param {string} operation_id
 * @returns {string}
 */
export function retryTipOf(operations, operation_id) {
  const seen = new Set([operation_id]);
  let tip = operation_id;
  while (true) {
    const successor = retrySuccessorOf(operations, tip);
    if (successor === null || seen.has(successor) || !operations[successor]) {
      return tip;
    }
    seen.add(successor);
    tip = successor;
  }
}

/**
 * Resolve from a single snapshot before retention. Only the original request
 * must name the subject. A successor can be shared by other beads deploying
 * the same pinned target.
 *
 * @param {Record<string, import('./queue-store.js').RepoOperation>} operations
 * @param {import('./queue-store.js').Attempt} attempt
 * @param {string|null} repo
 */
export function quickfixDeployDisplay(operations, attempt, repo) {
  const landing = attempt.quickfix_landing;
  const wait = landing?.deploy_wait;
  if (
    !repo ||
    !wait ||
    !['running', 'queued', 'retry_pending'].includes(wait.state) ||
    wait.repo !== repo ||
    (attempt.repo && attempt.repo !== repo) ||
    wait.attempt_id !== attempt.attempt_id ||
    wait.bead_id !== attempt.bead_id ||
    ![wait.attempt_id, wait.bead_id, wait.operation_id, wait.target_base].every(
      (value) => typeof value === 'string' && /^\S+$/.test(value)
    ) ||
    (attempt.target_base && attempt.target_base !== wait.target_base) ||
    typeof wait.merged_sha !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(wait.merged_sha) ||
    wait.merged_sha !== landing.head_sha ||
    (landing.deploy_operation_id !== undefined &&
      landing.deploy_operation_id !== wait.operation_id)
  ) {
    return null;
  }
  const request = operations[wait.operation_id];
  if (
    !Array.isArray(request?.subjects) ||
    !request.subjects.some(
      (subject) =>
        subject?.bead_id === wait.bead_id &&
        subject.merged_sha === wait.merged_sha.toLowerCase()
    )
  ) {
    return null;
  }
  const id = retryTipOf(operations, wait.operation_id);
  const current = operations[id];
  if (
    ![request, current].every(
      (record) =>
        record.schema === 1 &&
        record.repo_id === repo &&
        record.kind === 'deploy' &&
        record.source !== 'manual' &&
        record.target_base === wait.target_base
    ) ||
    !/^\S+$/.test(id) ||
    typeof current.attempt_id !== 'string' ||
    !/^\S+$/.test(current.attempt_id) ||
    (id !== wait.operation_id &&
      current.target_sha !== request.target_sha &&
      current.target_sha !== wait.merged_sha.toLowerCase())
  ) {
    return null;
  }
  const retried = !!current.retry?.consumed_key;
  // The first launch time survives automatic retry. The landing marker is
  // usable for the original request only, and must postdate any first failure.
  const first_failure = current.retry?.first_failed_at;
  const marker =
    id === wait.operation_id && wait.state === 'running'
      ? wait.started_at
      : null;
  const started_at = [marker, current.started_at].find(
    (time) =>
      typeof time === 'number' &&
      Number.isFinite(time) &&
      (!retried || (typeof first_failure === 'number' && time > first_failure))
  );
  return {
    id,
    invocation: JSON.stringify([wait.attempt_id, current.attempt_id, retried]),
    attempt_id: current.attempt_id,
    first_failed_at:
      retried && Number.isFinite(first_failure) ? Number(first_failure) : null,
    state: current.state,
    ...(current.execution_hold
      ? {
          execution_hold: current.execution_hold,
          hold_reason: current.hold_reason
        }
      : {}),
    retried,
    retry_wait:
      current.state === 'queued' && (retried || id !== wait.operation_id),
    started_at: started_at ?? null,
    path: current.log_path || null
  };
}

/**
 * @param {{ workspace: string, repo: string, gh?: {prDetail:(repo:string,number:number,include_head_repository:boolean)=>Promise<any>}, readPressure?:()=>Promise<any>, schedulePressure?:(at:number)=>void, readDeployIssue?: (bead_id:string)=>Promise<Record<string,any>>, store: ReturnType<typeof import('./queue-store.js').createQueueStore>, locks: ReturnType<typeof import('./locks.js').createLockManager>, manualOperationAllowed?: () => boolean, resolveBase?: (options?: { force?: boolean }) => Promise<import('./target-base.js').TargetBaseResult>, gitRun: (args: string[], options: { cwd?: string, timeout_ms?: number }) => Promise<{ code: number, stdout: string, stderr: string }>, fs?: typeof import('node:fs'), timeline?: { append: (input: any) => unknown }, runner?: ReturnType<typeof createRepoOperationRunner>, deployWorktree?: ReturnType<typeof createRepoOpsDeployWorktreeManager>, deployLock?: typeof acquireDeployLock, runDeployEffect?: Parameters<typeof queryDeployEffect>[0]['run'], transition?: ReturnType<typeof createRepoOperationTransitionLauncher>, verifyCheckout?: { materialize: (input: any) => Promise<any>, verify: (input: any) => Promise<{ ok: boolean }>, cleanup: (input: any) => Promise<void>, relocate?: (input: { repo: string, from: string, to: string, owner?: string }) => Promise<{ ok: boolean, path?: string }> }, runtime_identity?: {source_repo?:unknown,source_sha?:unknown,instance_id?:unknown}|null, repairHandoff?: RepairHandoffAdapter, policySupported?: () => boolean, conditionWaitPolicy?: () => import('./resolution-ladder.js').ConditionWaitPolicy|null, notify?: { enabled?:()=>boolean, manualDeploy?: import('./manual-deploy-notifications.js').SendNotice, needsHuman: (input: any) => Promise<void>, conditionWaitEntered?: (input: { bead_id: string, summary?: string|null, release: string, repo?: string|null }) => Promise<void> }|null, comment?: (bead_id: string, text: string) => Promise<void>, failureSelfRepairEnabled?: () => boolean, failureConversation?: { autoLaunchEnabled?: () => boolean, launchForBead?: (input: { workspace: string, repo: string, bead_id: string, early_diagnosis?: string }) => Promise<any>, launchForRepoOperation: (input: { workspace: string, repo: string, operation_id: string, early_diagnosis?: boolean }) => Promise<any> }|null, log?: (...args: any[]) => void, now?: () => number, sleep?: (ms: number) => Promise<void> }} deps
 */
export function createRepoOperationCoordinator(deps) {
  const fs = deps.fs || nodeFs;
  const runner = deps.runner || createRepoOperationRunner();
  const transition = deps.transition || createRepoOperationTransitionLauncher();
  const deploy_worktree =
    deps.deployWorktree ||
    createRepoOpsDeployWorktreeManager({ locks: deps.locks, run: deps.gitRun });
  const deployLock = deps.deployLock || acquireDeployLock;
  const verify_checkout =
    deps.verifyCheckout || createVerifyCheckout({ fs, gitRun: deps.gitRun });
  const policySupported = deps.policySupported || repoOperationPolicySupported;
  // The `[deploy]` exit-75 condition wait (dotfiles-rnyd9). Null under a pin
  // that predates it, which keeps 75 an ordinary `script_failed` and lets no
  // automatic recheck through.
  const conditionWait =
    deps.conditionWaitPolicy || (() => conditionWaitPolicy());
  const log = deps.log || default_log;
  // The outward push (UI-jw27). Optional so every existing construction site
  // (and test) keeps working with no notifier at all — a missing one is
  // silence, never a settlement failure.
  const notify = deps.notify || null;
  // The automatic failure conversation (UI-jbl1 §3.1). Optional on the same
  // rule as the notifier: without it the failure is only announced.
  const failure_conversation = deps.failureConversation || null;
  // The Bead comment writer the one wait comment of a `[deploy]` condition
  // wait chain goes through (dotfiles-rnyd9). Optional like the notifier.
  const comment = deps.comment || null;
  const now = deps.now || (() => Date.now());
  /** @type {Set<string>} */
  const launching_conversations = new Set();
  const refreshNotices = createManualDeployNotifications({
    launching_conversations,
    repo: deps.repo,
    workspace: deps.workspace,
    store: deps.store,
    now,
    operationWaits,
    log,
    notify
  });
  const has_pressure =
    Boolean(deps.readPressure) || supportsPressure(deps.repo);
  const sleep =
    deps.sleep ||
    ((/** @type {number} */ ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)));
  /**
   * Workspaces whose stored failed verify rows were already checked against
   * existing successes. Settlement-time sweeps keep the rows covered from then
   * on, so one pass per coordinator lifetime is enough and later reconciles
   * spend no git calls on it.
   *
   * @type {Set<string>}
   */
  const verify_coverage_swept = new Set();
  /**
   * When each ended deployment run was last asked for its effect, so polls of
   * a held deployment do not fetch and query on every pass.
   *
   * @type {Map<string, number>}
   */
  const effect_queried_at = new Map();

  /**
   * Resolve an operation's historical/effective policy without publishing it
   * as the current target-base gate authority.
   *
   * @param {{ repo: string, previous_sha?: string|null, target_sha: string, kind?: 'verify'|'deploy', gitRun: any }} input
   */
  async function resolveEffective(input) {
    return resolveEffectiveRepoOps(input);
  }

  /**
   * The attach-time fill (UI-q0uy §4.6-1 (a)): one resolve at the base tip the
   * attachment already resolved, so a workspace shows its declaration before any
   * operation has run.
   *
   * @param {{ base: string|null, sha: string|null }} input
   */
  async function refreshDisplay(input) {
    return refreshRepoOpsDisplay({
      workspace: deps.workspace,
      repo: deps.repo,
      base: input.base,
      sha: input.sha,
      gitRun: deps.gitRun
    });
  }

  /**
   * Deploy operation identity per master spec §5: repo, kind, base, fetched
   * target, and pinned effective policy — never the subject set, so uncovered
   * subjects on the same target coalesce while a later fetched target queues a
   * successor instead of attaching itself to an older running operation.
   *
   * A MANUAL run additionally hashes its issued `manual_run_id` (UI-s582 §3.5):
   * without it a second 배포 실행 on the same tip resolves to the SAME id and
   * adopts the first run's terminal record instead of running again. The key is
   * added only for a manual run, so every automatic identity is byte-identical
   * to what it hashed before.
   *
   * A person's cleanup retry hashes `retry_of` — the failed record it re-runs
   * (UI-btsr §3.2) — on the same rule: added only when present, so every id
   * without it stays byte-identical.
   *
   * @param {{ effective_base_sha: string, target_base: string, target_sha: string, script_mode: string, script_blob_sha: string, manual_run_id?: number|null, retry_of?: string|null }} input
   */
  function operationId(input) {
    return crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          repo: deps.repo,
          kind: 'deploy',
          target_base: input.target_base,
          target_sha: input.target_sha,
          effective_base_sha: input.effective_base_sha,
          script_mode: input.script_mode,
          script_blob_sha: input.script_blob_sha,
          ...(Number.isInteger(input.manual_run_id)
            ? { manual_run_id: input.manual_run_id }
            : {}),
          ...(typeof input.retry_of === 'string' && input.retry_of.length > 0
            ? { retry_of: input.retry_of }
            : {})
        })
      )
      .digest('hex')
      .slice(0, 24);
  }

  /**
   * A foreign target's verify id names the TARGET repository (UI-k467 §3.5),
   * so it can never coincide with a workspace operation, and its PR head: the
   * result is bound to (PR head, base tip), so a head that moved with the same
   * tree (an amend) is a new verification, never an append to the old one.
   *
   * A cleanup retry's successor adds `retry_of` exactly as
   * {@link operationId} does (UI-btsr §3.2).
   *
   * A base-only verify adds `target: 'base_only'` on the same rule (UI-ty6k §3
   * 결정 2): the pinned base alone has the same tree as the cleanup verify of
   * the merge that produced it, and adopting that record would bind the wait to
   * another PR's run.
   *
   * @param {{ effective_base_sha: string, target_base: string, target_tree: string, script_object_type: string, script_mode: string, script_blob_sha: string, foreign_repo?: string|null, foreign_head_sha?: string|null, retry_of?: string|null, base_only?: boolean, worker_stage?:string }} input
   */
  function verifyOperationId(input) {
    return crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          repo: deps.repo,
          ...(input.foreign_repo ? { foreign_repo: input.foreign_repo } : {}),
          ...(input.foreign_head_sha
            ? { foreign_head_sha: input.foreign_head_sha.toLowerCase() }
            : {}),
          kind: 'verify',
          ...(input.worker_stage ? { worker_stage: input.worker_stage } : {}),
          target_base: input.target_base,
          effective_base_sha: input.effective_base_sha,
          target_tree: input.target_tree,
          script_object_type: input.script_object_type,
          script_mode: input.script_mode,
          script_blob_sha: input.script_blob_sha,
          ...(typeof input.retry_of === 'string' && input.retry_of.length > 0
            ? { retry_of: input.retry_of }
            : {}),
          ...(input.base_only === true ? { target: 'base_only' } : {})
        })
      )
      .digest('hex')
      .slice(0, 24);
  }

  /**
   * The newest automatic deploy of these subjects that failed under the
   * previous-base rule (before UI-ymcx). Its identity hashed that base, so the
   * target-policy identity cannot find it, and without this link a merge that
   * failed before the upgrade would run again unauthorized, and a person's retry
   * would leave the exact lookup on the old failure. A record that failed before
   * binding has no target and still counts: it died on the way to these subjects.
   *
   * @param {Record<string, any>} operations
   * @param {string} target_base
   * @param {string} target_sha
   * @param {{ bead_id: string, merged_sha: string }[]} subjects
   * @returns {string|null}
   */
  function oldRuleFailedDeployOf(
    operations,
    target_base,
    target_sha,
    subjects
  ) {
    /** @type {string|null} */
    let newest_id = null;
    for (const [operation_id, operation] of Object.entries(operations)) {
      if (
        operation.repo_id === deps.repo &&
        operation.kind === 'deploy' &&
        operation.state === 'failed' &&
        operation.source !== 'manual' &&
        operation.target_base === target_base &&
        operation.effective_base_sha !== target_sha &&
        (operation.target_sha === null ||
          operation.target_sha === target_sha) &&
        operation.subjects.some((/** @type {any} */ recorded) =>
          subjects.some(
            (entry) =>
              entry.bead_id === recorded.bead_id &&
              entry.merged_sha.toLowerCase() === recorded.merged_sha
          )
        ) &&
        (newest_id === null ||
          operation.requested_at > operations[newest_id].requested_at)
      ) {
        newest_id = operation_id;
      }
    }
    return newest_id;
  }

  /**
   * Where a subject's exact lookup starts: the newest record that is itself a
   * retry successor when the subject has one — the run a person's retry last
   * recorded — otherwise the oldest record, as before (UI-btsr §3.3).
   *
   * @param {[string, any][]} candidates - Sorted oldest first.
   * @returns {string}
   */
  function lookupStartOf(candidates) {
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const [candidate_id, candidate] = candidates[index];
      if (typeof candidate.retry_of === 'string') {
        return candidate_id;
      }
    }
    return candidates[0][0];
  }

  /**
   * The success-path `log_digest`. Same input as {@link logEvidence}'s digest —
   * the LAST attempt's script bytes, without the runner's boundary lines
   * (UI-ff7r §3.1) — so the one record field means one thing whichever way the
   * run settled.
   *
   * @param {string} file
   * @param {number} [started_at] - The settled run's marker `started_at`.
   */
  function fileSha256(file, started_at) {
    try {
      return crypto
        .createHash('sha256')
        .update(lastAttemptOutput(fs.readFileSync(file), started_at).bytes)
        .digest('hex');
    } catch {
      return null;
    }
  }

  /**
   * The two things a settled operation keeps from its run log: the digest that
   * gives the failure its identity, and the one line that says why the script
   * failed (2026-08-28 worker-record-timeline spec §6 row 2). Both come out of
   * ONE read — the log is already read whole for the digest, so a second pass
   * over the same bytes is the only cost.
   *
   * The summary search sees the WHOLE output, not a tail window. §6 asks for
   * the FIRST line that announces a failure, and a script that fails early and
   * then keeps printing — a `npm ci` that died before a long deploy log — puts
   * that line outside any tail. Scanning from the front is also what makes the
   * "last non-empty line" fallback mean what it says.
   *
   * Both are computed over the SCRIPT'S bytes of the LAST attempt only
   * (UI-ff7r §3.1): the runner's attempt boundary lines are stripped and so are
   * the preamble and earlier attempts, so a retry's evidence is its own output,
   * and an end line never takes the "last non-empty line" fallback. A log with
   * no boundary lines is digested whole, as before those lines existed.
   *
   * `confirmed` says that slice is the run being settled (its start line matches
   * `started_at`); the values are computed either way, only the reproduction
   * proof reads the flag.
   *
   * @param {string} file
   * @param {number} [started_at] - The settled run's marker `started_at`.
   * @param {string} [code] - The failure code being settled; `condition_wait`
   * takes the script's last line as the summary (dotfiles-rnyd9).
   * @returns {{ digest: string|null, summary: string|null, confirmed: boolean }}
   */
  function logEvidence(file, started_at, code) {
    /** @type {{ bytes: Buffer, confirmed: boolean }} */
    let last;
    try {
      last = lastAttemptOutput(fs.readFileSync(file), started_at);
    } catch {
      return { digest: null, summary: null, confirmed: false };
    }
    const digest = crypto.createHash('sha256').update(last.bytes).digest('hex');
    return {
      digest,
      summary: scriptSummary(last.bytes.toString('utf8'), { code }),
      confirmed: last.confirmed
    };
  }

  /**
   * A shared verify can acquire another PR binding after launch, when
   * subjects no longer grow. Only defer unstarted work if every PR is shelved.
   *
   * @param {import('./queue-store.js').Queue} queue
   * @param {import('./queue-store.js').RepoOperation} operation
   */
  function shelvedVerify(queue, operation) {
    if (
      operation.kind !== 'verify' ||
      operation.source === 'manual' ||
      (operation.state !== 'retry_pending' &&
        !(
          operation.state === 'queued' &&
          operation.verify_wait_timeout_ms !== undefined
        )) ||
      operation.target === 'base_only' ||
      operation.verify_stage === 'post_merge' ||
      operation.target_sha !== operation.verify_head_sha
    ) {
      return false;
    }
    const ids = Object.keys(operation.pr_verifications ?? {});
    return (
      ids.length > 0 &&
      ids.every((id) => Object.hasOwn(queue.merge_shelved, id))
    );
  }

  /** @param {import('./queue-store.js').Queue} queue */
  function pendingRequests(queue) {
    return queue.manual_deploy_requests.filter(
      (row) =>
        row.repo_id === deps.repo &&
        !row.execution_id &&
        !row.failure &&
        row.cancelled_at === undefined
    );
  }

  /**
   * Front insertions are a stack. A retry keeps its priority within the
   * ordinary lane, whose remaining entries share the queue's insertion clock.
   * An automatic deployment blocked by a previous hold cannot own a turn.
   *
   * @param {import('./queue-store.js').Queue} queue
   */
  function deployTurns(queue) {
    const requests = pendingRequests(queue);
    const operations = Object.entries(queue.repo_operations).filter(
      ([, row]) => row.kind === 'deploy' && row.repo_id === deps.repo
    );
    const held = operations.find(([, row]) => row.execution_hold)?.[1]
      .execution_hold;
    /** @type {{id:string,priority:number,order:number}[]} */
    const ready = [];
    for (const request of requests) {
      const front = request.placement === 'front';
      ready.push({
        id: request.operation_id,
        priority: front ? 0 : 2,
        order: front ? -request.order : request.order
      });
    }
    for (const [id, row] of operations) {
      if (
        (row.state !== 'queued' && row.state !== 'retry_pending') ||
        row.execution_hold ||
        row.superseded_by ||
        (has_pressure &&
          !row.manual_request &&
          queue.repo_ops_opt_out?.deploy) ||
        row.deploy_launch_requested_at !== undefined ||
        row.retry?.consumed_key ||
        (row.state === 'queued' &&
          runner.readLaunchMarker(deps.workspace, id, row.attempt_id)) ||
        (held && !row.manual_request && !row.force_request)
      ) {
        continue;
      }
      const reservation =
        row.manual_request && row.state === 'queued'
          ? queue.manual_deploy_requests.find(
              (request) => request.operation_id === row.manual_request
            )
          : null;
      const front = reservation?.placement === 'front';
      const order = reservation?.order ?? row.deploy_order ?? 0;
      ready.push({
        id,
        priority: front ? 0 : row.state === 'retry_pending' ? 1 : 2,
        order: front ? -order : order
      });
    }
    return {
      ready: ready.sort((a, b) => a.priority - b.priority || a.order - b.order),
      held
    };
  }

  /** @param {import('./queue-store.js').Queue} queue */
  function nextDeploy(queue) {
    return deployTurns(queue).ready[0]?.id ?? null;
  }

  /**
   * @param {import('./queue-store.js').Queue} queue
   * @param {string} left
   * @param {string} right
   */
  function verifyArrival(queue, left, right) {
    const a = queue.repo_operations[left];
    const b = queue.repo_operations[right];
    return (
      a.requested_at - b.requested_at ||
      (left === right ? 0 : left < right ? -1 : 1)
    );
  }

  /** @param {import('./queue-store.js').Queue} queue */
  function operationWaits(queue) {
    /** @type {Map<string, {position: number|null, reason: string} & Partial<import('../../types/worker-resources.js').ResourceWait>>} */
    const waits = new Map();
    /** @type {string[]} */
    const verifies = [];
    const { ready, held } = deployTurns(queue);
    const deploys = ready.map(({ id }) => id);
    const ranked = new Set(deploys);
    for (const [id, row] of Object.entries(queue.repo_operations)) {
      if (
        row.repo_id !== deps.repo ||
        row.kind === 'job' ||
        row.superseded_by
      ) {
        continue;
      }
      if (row.execution_hold) {
        waits.set(id, {
          position: null,
          reason: row.hold_reason || row.execution_hold
        });
        continue;
      }
      if (!['queued', 'retry_pending'].includes(row.state)) {
        continue;
      }
      if (row.kind === 'deploy') {
        if (!ranked.has(id)) {
          waits.set(id, {
            position: null,
            reason:
              has_pressure &&
              !row.manual_request &&
              queue.repo_ops_opt_out?.deploy
                ? 'deploy_opted_out'
                : held && !row.manual_request
                  ? held
                  : 'launch_pending'
          });
        }
        continue;
      }
      if (shelvedVerify(queue, row)) {
        waits.set(id, { position: null, reason: 'shelved' });
      } else if (
        row.state === 'queued' &&
        (row.verify_wait_timeout_ms === undefined ||
          row.retry?.consumed_key ||
          runner.readLaunchMarker(deps.workspace, id, row.attempt_id))
      ) {
        waits.set(id, { position: null, reason: 'launch_pending' });
      } else {
        verifies.push(id);
      }
    }
    /** @param {string[]} ids
     * @param {string} previous */
    function rank(ids, previous) {
      for (const [index, id] of ids.entries()) {
        const reason = index
          ? previous
          : (operationBlockReason(queue, id) ?? 'ready');
        const pressure =
          reason === 'ready' &&
          (queue.repo_operations[id]?.resource_wait ??
            queue.manual_deploy_requests.find((row) => row.operation_id === id)
              ?.resource_wait);
        waits.set(id, {
          position: index + 1,
          reason: pressure ? 'resource_wait' : reason,
          ...(pressure || {})
        });
      }
    }
    verifies.sort(
      (a, b) =>
        Number(queue.repo_operations[b].state === 'retry_pending') -
          Number(queue.repo_operations[a].state === 'retry_pending') ||
        verifyArrival(queue, a, b)
    );
    rank(verifies, 'previous_verify');
    rank(deploys, 'previous_deploy');
    return waits;
  }

  /**
   * Missing or malformed process evidence must not let a new click through.
   *
   * @param {string} id
   * @param {import('./queue-store.js').RepoOperation} operation
   */
  function endedHold(id, operation) {
    if (
      operation.kind !== 'deploy' ||
      operation.execution_hold !== 'deployment_unconfirmed' ||
      operation.deploy_launch_requested_at !== undefined
    ) {
      return false;
    }
    try {
      return deploymentEnded(
        operation,
        runner.readLaunchMarker(deps.workspace, id, operation.attempt_id, true),
        runner.readMarker(deps.workspace, id, operation.attempt_id, true)
      );
    } catch {
      return false;
    }
  }

  /**
   * @param {import('./queue-store.js').Queue} queue
   * @param {string|null} except_operation_id
   * @param {string} [new_verify_repo] - Target before the initial prerecord.
   * @param {boolean} [forced_run]
   */
  function operationBlocked(
    queue,
    except_operation_id,
    new_verify_repo,
    forced_run
  ) {
    return (
      operationBlockReason(
        queue,
        except_operation_id,
        new_verify_repo,
        forced_run
      ) !== null
    );
  }

  /**
   * The run a forced request already created, so sending it again finds that
   * run instead of starting another (worker-force-api §1).
   *
   * @param {import('./queue-store.js').Queue} queue
   * @param {string|undefined} force_request
   * @param {'verify'|'deploy'|'job'} kind
   * @returns {string|null}
   */
  function forcedRunOf(queue, force_request, kind) {
    return (
      (force_request &&
        Object.entries(queue.repo_operations).find(
          ([, operation]) =>
            operation.kind === kind && operation.force_request === force_request
        )?.[0]) ||
      null
    );
  }

  /**
   * What is known about a script of this operation right now. `live`: it runs,
   * or may start any moment. `ended`: nothing of it runs. `unknown`: a held
   * record whose own evidence says neither, so nothing may be started on the
   * assumption that it is over.
   *
   * A held record says only that nobody confirmed an end, so there the recorded
   * processes decide; a record without a hold is running until its exit is
   * read.
   *
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation|null} [operation]
   * @returns {'live'|'ended'|'unknown'}
   */
  function executionState(operation_id, operation = observe(operation_id)) {
    if (
      !operation ||
      !['queued', 'retry_pending', 'running'].includes(operation.state)
    ) {
      return 'ended';
    }
    const { attempt_id, execution_hold } = operation;
    const launch = runner.readLaunchMarker(
      deps.workspace,
      operation_id,
      attempt_id
    );
    const probes = [
      operation.process_identity ?? launch,
      launch?.script_identity
    ]
      .filter((identity) => !!identity)
      .map((identity) => runner.processController.probe(identity));
    const gone = probes.every(
      (probe) => probe.state === 'gone' || probe.state === 'recycled'
    );
    if (execution_hold) {
      // The exit this very launch wrote says its script group is over, also
      // while the supervisor still drains a service's output.
      const marker = runner.readMarker(
        deps.workspace,
        operation_id,
        attempt_id
      );
      if (
        endedHold(operation_id, operation) ||
        (gone && scriptGone(launch)) ||
        (marker &&
          !marker.cleanup_unconfirmed &&
          marker.started_at === launch?.started_at)
      ) {
        return 'ended';
      }
    }
    if (
      probes.some(
        (probe) =>
          // The group outlives its leader while a child of it still works.
          probe.state === 'owned' || probe.reason === 'leader_gone_group_alive'
      )
    ) {
      return 'live';
    }
    if (execution_hold) {
      return 'unknown';
    }
    if (operation.state === 'running') {
      return probes.length === 0 || !gone ? 'live' : 'ended';
    }
    if (
      operation.deploy_launch_requested_at !== undefined &&
      now() - operation.deploy_launch_requested_at < RECONCILE_GRACE_MS
    ) {
      // Claimed, and the process has not written its own record yet.
      return 'live';
    }
    return gone ? 'ended' : 'unknown';
  }

  /**
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation|null} [operation]
   */
  function executionLive(operation_id, operation) {
    return executionState(operation_id, operation) === 'live';
  }

  /**
   * @param {import('./queue-store.js').Queue} queue
   * @param {string|null} except_operation_id
   * @param {string} [new_verify_repo]
   * @param {boolean} [forced_run] - A forced run with no record of its own yet.
   */
  function operationBlockReason(
    queue,
    except_operation_id,
    new_verify_repo,
    forced_run = false
  ) {
    const operations = queue.repo_operations;
    const candidate =
      except_operation_id === null ? null : operations[except_operation_id];
    const repo = new_verify_repo ?? candidate?.repo_id ?? deps.repo;
    // A run a person forced stands behind a script that may be alive, never
    // behind a record alone: a hold or a reserved retry nothing runs for
    // (worker-force-api §3 `run`).
    const forced =
      forced_run ||
      Boolean(candidate?.force_request) ||
      queue.manual_deploy_requests.some(
        (request) =>
          request.forced === true &&
          request.operation_id ===
            (candidate?.manual_request ?? except_operation_id)
      );
    const explicit =
      Boolean(candidate?.manual_request) ||
      (!candidate &&
        except_operation_id !== null &&
        pendingRequests(queue).some(
          (request) => request.operation_id === except_operation_id
        ));
    const deploy = explicit || candidate?.kind === 'deploy';
    if (deploy && nextDeploy(queue) !== except_operation_id) {
      return 'previous_deploy';
    }
    if (candidate && shelvedVerify(queue, candidate)) {
      return 'shelved';
    }
    for (const [operation_id, operation] of Object.entries(operations)) {
      if (operation_id === except_operation_id || operation.repo_id !== repo) {
        continue;
      }
      const run =
        forced || explicit ? executionState(operation_id, operation) : null;
      if (forced && run === 'ended') {
        continue;
      }
      // A deployment a person asked for goes past an earlier one whose end
      // nobody can say (ADR UI-lwxx-3). It launches only once it held the
      // deploy lock every deploy script takes, so the two never overlap. That
      // lock says nothing about a verification or a job.
      if (
        explicit &&
        run !== 'live' &&
        operation.kind === 'deploy' &&
        (forced || operation.execution_hold === 'deployment_unconfirmed')
      ) {
        continue;
      }
      if (
        operation.execution_hold === 'deployment_unconfirmed' &&
        (new_verify_repo || candidate?.kind === 'verify') &&
        !(forced && run === 'live')
      ) {
        continue;
      }
      if (operation.execution_hold) {
        return operation.execution_hold;
      }
      if (
        operation.state === 'running' ||
        operation.deploy_launch_requested_at !== undefined ||
        (operation.state === 'queued' && operation.retry?.consumed_key) ||
        (operation.state === 'queued' &&
          runner.readLaunchMarker(
            deps.workspace,
            operation_id,
            operation.attempt_id
          ))
      ) {
        return operation.state === 'running'
          ? operation.kind + '_running'
          : 'launch_pending';
      }
      if (shelvedVerify(queue, operation)) {
        continue;
      }
      if (
        operation.state === 'queued' &&
        operation.verify_wait_timeout_ms !== undefined
      ) {
        if (
          new_verify_repo ||
          (candidate?.verify_wait_timeout_ms !== undefined &&
            except_operation_id !== null &&
            verifyArrival(queue, operation_id, except_operation_id) < 0)
        ) {
          return 'previous_verify';
        }
        continue;
      }
      if (
        operation.state !== 'retry_pending' ||
        (deploy && operation.kind === 'deploy')
      ) {
        continue;
      }
      // A waiting verify reserves priority over new work, but yields to
      // deploy/job retries and to earlier verifies under the same repo lock.
      if (
        operation.kind === 'verify' &&
        candidate?.state === 'retry_pending' &&
        except_operation_id !== null &&
        (candidate.kind !== 'verify' ||
          verifyArrival(queue, except_operation_id, operation_id) < 0)
      ) {
        continue;
      }
      return operation.kind + '_retry';
    }
    return null;
  }

  /**
   * Test whether one commit is contained by another without letting an
   * unavailable ref or git error block terminal settlement.
   *
   * @param {string} ancestor_ref
   * @param {string} descendant_sha
   */
  async function isCoveredByDescendant(ancestor_ref, descendant_sha) {
    try {
      const result = await deps.gitRun(
        ['merge-base', '--is-ancestor', ancestor_ref, descendant_sha],
        { cwd: deps.repo }
      );
      return result.code === 0;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} ancestor_ref
   * @param {string} descendant_sha
   * @returns {Promise<'ancestor'|'not_ancestor'|'unknown'>}
   */
  async function ancestryStatus(ancestor_ref, descendant_sha) {
    try {
      const result = await deps.gitRun(
        ['merge-base', '--is-ancestor', ancestor_ref, descendant_sha],
        { cwd: deps.repo }
      );
      if (result.code === 0) {
        return 'ancestor';
      }
      return result.code === 1 ? 'not_ancestor' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /**
   * What a later success must contain to cover a failed deploy record: the
   * target and all coalesced commits. A pre-bind failure has only the
   * commits it was created to deploy.
   *
   * `effective_base_sha` is deliberately NOT a fallback. On a verify record or
   * a deploy record written before UI-ymcx it names the commit deployed BEFORE
   * this record, so a record that failed pre-bind would be covered by the very
   * success that preceded it, and the merge it existed to deploy would be marked
   * delivered while its cleanup still reports the failure — a row that can never
   * converge.
   *
   * @param {any} operation
   * @returns {string[]} Refs that must all be contained, empty when unprovable.
   */
  function coverageRefsOf(operation) {
    /** @type {any[]} */
    const subjects = Array.isArray(operation.subjects)
      ? operation.subjects
      : [];
    /** @type {string[]} */
    const merged = subjects
      .map((subject) => subject?.merged_sha)
      .filter(
        (merged_sha) => typeof merged_sha === 'string' && merged_sha.length > 0
      );
    if (typeof operation.target_sha === 'string' && operation.target_sha) {
      return subjects.length > 1
        ? merged.length === subjects.length
          ? [...new Set([operation.target_sha, ...merged])]
          : []
        : [operation.target_sha];
    }
    return merged.length > 0 && merged.length === subjects.length ? merged : [];
  }

  /**
   * @param {string[]} refs
   * @param {string} descendant_sha
   */
  async function coversEvery(refs, descendant_sha) {
    if (refs.length === 0) {
      return false;
    }
    for (const ref of refs) {
      if (!(await isCoveredByDescendant(ref, descendant_sha))) {
        return false;
      }
    }
    return true;
  }

  /**
   * The PR heads one verify record stands for. `verify_head_shas` collects
   * every head that adopted the record; the original `verify_head_sha` is the
   * fallback for a row written before the list existed.
   *
   * @param {any} operation
   * @returns {string[]}
   */
  function verifyHeadsOf(operation) {
    /** @type {string[]} */
    const heads = Array.isArray(operation.verify_head_shas)
      ? operation.verify_head_shas.filter(
          (/** @type {unknown} */ sha) => typeof sha === 'string' && sha
        )
      : [];
    if (
      heads.length === 0 &&
      typeof operation.verify_head_sha === 'string' &&
      operation.verify_head_sha
    ) {
      heads.push(operation.verify_head_sha);
    }
    return heads;
  }

  /**
   * A later verify success covers a failed verify row when one of the success
   * heads descends from one of the failed row's heads: the same PR line moved
   * past the failing commit and the candidate built on it passed. Rows keyed
   * by candidate tree never collide, so without this the failed row would
   * outlive the merge it blocked and keep asking for resolution.
   *
   * @param {any} failed
   * @param {any} succeeded
   */
  async function verifyCovers(failed, succeeded) {
    if (failed.source === 'manual' || succeeded.source === 'manual') {
      return false;
    }
    const failed_heads = verifyHeadsOf(failed);
    const succeeded_heads = verifyHeadsOf(succeeded);
    for (const failed_head of failed_heads) {
      for (const succeeded_head of succeeded_heads) {
        if (
          failed_head === succeeded_head ||
          (await isCoveredByDescendant(failed_head, succeeded_head))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Durably cover failed verify rows when a same-repo verify success on a
   * descendant head exists, regardless of which row settled last. Mirrors the
   * deploy branch of {@link sweepDescendantCoverage} with head ancestry in
   * place of target containment.
   *
   * @param {string} workspace
   * @param {string} operation_id
   * @param {any} settled
   */
  async function sweepVerifyCoverage(workspace, operation_id, settled) {
    const queue = deps.store.snapshot(workspace);
    if (settled.state === 'succeeded') {
      for (const [failed_id, failed] of Object.entries(queue.repo_operations)) {
        if (
          failed.kind !== 'verify' ||
          failed.repo_id !== settled.repo_id ||
          failed.state !== 'failed' ||
          failed.superseded_by ||
          !(await verifyCovers(failed, settled))
        ) {
          continue;
        }
        try {
          deps.store.supersedeRepoOperation(workspace, {
            operation_id: failed_id,
            successor_id: operation_id
          });
        } catch {
          continue;
        }
      }
      return;
    }
    if (settled.superseded_by) {
      return;
    }
    for (const [succeeded_id, succeeded] of Object.entries(
      queue.repo_operations
    )) {
      if (
        succeeded.kind !== 'verify' ||
        succeeded.repo_id !== settled.repo_id ||
        !provenSuccess(succeeded) ||
        !(await verifyCovers(settled, succeeded))
      ) {
        continue;
      }
      try {
        deps.store.supersedeRepoOperation(workspace, {
          operation_id,
          successor_id: succeeded_id
        });
      } catch {
        return;
      }
      return;
    }
  }

  /**
   * Cover the failed verify rows a workspace already holds — rows settled
   * before the verify coverage sweep existed, or while the server was down —
   * against the successes stored next to them.
   *
   * @param {string} workspace
   */
  async function sweepStoredVerifyCoverage(workspace) {
    try {
      const queue = deps.store.snapshot(workspace);
      for (const [operation_id, operation] of Object.entries(
        queue.repo_operations
      )) {
        if (
          operation.kind !== 'verify' ||
          operation.state !== 'failed' ||
          operation.superseded_by
        ) {
          continue;
        }
        await sweepVerifyCoverage(workspace, operation_id, operation);
      }
    } catch {
      return;
    }
  }

  /**
   * Durably cover failed deploy and verify rows when terminal settlement
   * proves a successful descendant, regardless of which row settled last.
   *
   * @param {string} workspace
   * @param {string} operation_id
   */
  async function sweepDescendantCoverage(workspace, operation_id) {
    try {
      const queue = deps.store.snapshot(workspace);
      const settled = queue.repo_operations[operation_id];
      if (!settled || (!provenSuccess(settled) && settled.state !== 'failed')) {
        return;
      }
      if (settled.kind === 'verify') {
        await sweepVerifyCoverage(workspace, operation_id, settled);
        return;
      }
      // Descendant coverage is a DEPLOY adoption: a newer HEAD containing the
      // target proves the delivery is on disk. A post-merge job is an ACTION,
      // not a state — a newer tree containing its target says nothing about
      // whether the script ever ran (UI-i60a §2), so a job record is never
      // covered by, and never covers, another operation.
      if (settled.kind !== 'deploy') {
        return;
      }
      if (settled.state === 'succeeded') {
        if (typeof settled.target_sha !== 'string') {
          return;
        }
        await coverOutstanding(workspace, operation_id, settled);
        for (const [failed_id, failed] of Object.entries(
          queue.repo_operations
        )) {
          if (
            failed.kind !== 'deploy' ||
            failed.repo_id !== settled.repo_id ||
            failed.target_base !== settled.target_base ||
            failed.state !== 'failed' ||
            failed.superseded_by
          ) {
            continue;
          }
          if (
            !(await coversFailedDeploy(
              workspace,
              failed_id,
              failed,
              operation_id,
              settled
            ))
          ) {
            continue;
          }
          try {
            deps.store.supersedeRepoOperation(workspace, {
              operation_id: failed_id,
              successor_id: operation_id
            });
          } catch {
            continue;
          }
        }
        return;
      }
      if (settled.superseded_by || settled.manual_request) {
        return;
      }
      for (const [succeeded_id, succeeded] of Object.entries(
        queue.repo_operations
      )) {
        if (
          succeeded.kind !== 'deploy' ||
          succeeded.repo_id !== settled.repo_id ||
          succeeded.target_base !== settled.target_base ||
          succeeded.covered_by ||
          !provenSuccess(succeeded) ||
          typeof succeeded.target_sha !== 'string'
        ) {
          continue;
        }
        if (
          !(await coversFailedDeploy(
            workspace,
            operation_id,
            settled,
            succeeded_id,
            succeeded
          ))
        ) {
          continue;
        }
        try {
          deps.store.supersedeRepoOperation(workspace, {
            operation_id,
            successor_id: succeeded_id
          });
        } catch {
          return;
        }
        return;
      }
    } catch {
      return;
    }
  }

  /**
   * Put one settled operation failure on the timeline of every bead the
   * operation was carrying (record-timeline-retention §5).
   *
   * A deploy can coalesce several merges onto one target, so the operation has
   * a LIST of subjects and each of those beads needs the failure in its own
   * history — a bead whose deploy failed must not have to know which other
   * beads shared the run to find that out.
   *
   * The summary is `logEvidence`'s already-extracted line (spec §6 row 2), the
   * same string the durable failure record carries, after the code said in
   * dictionary words (UI-lx9o §4.3) — dropped when it is only the code or a
   * sentence made from one, so the line never says the code twice. The raw
   * code, the operation id as the failure's incident and the operation facts
   * the failed card's cause line reads ({@link repoOperationFacts}, the same
   * builder the snapshot uses on the stored record) ride along as fields. The
   * append result is ignored: a settled failure is settled whether or not its
   * history line survived.
   *
   * @param {any} operation - The operation as it stands at settlement, before
   * this failure was written (its `retry` is the consumed retry, if any).
   * @param {string} operation_id
   * @param {{ code: string, exit_code?: number|null }} failure
   * @param {{ code: string, summary?: string, fingerprint?: string|null, evidence_confirmed?: boolean }} failure_record
   * - The durable failure record this settlement wrote.
   */
  function recordOperationFailure(
    operation,
    operation_id,
    failure,
    failure_record
  ) {
    if (!deps.timeline) {
      return;
    }
    const condition_wait = failure.code === 'condition_wait';
    // A recheck that met the same condition again is the same wait, not a new
    // fact (dotfiles-rnyd9 `repeated_exit_75_in_chain`): only the chain's
    // first exit 75 goes on the history.
    if (condition_wait && conditionWaitRepeated(operation_id)) {
      return;
    }
    const kind_label =
      operation?.kind === 'verify'
        ? '검증 실패'
        : operation?.kind === 'job'
          ? '잡 실패'
          : condition_wait
            ? '배포 조건 대기'
            : '배포 실패';
    const exit_code = failure.exit_code ?? null;
    const summary = reportedFailureSummary(
      failure_record.summary,
      failure.code
    );
    const line = [
      failureSummaryWords(failure.code),
      ...(typeof exit_code === 'number' ? [`exit ${exit_code}`] : []),
      ...(summary.length > 0 ? [summary] : [])
    ].join(' · ');
    const facts = repoOperationFacts(operation, failure_record, exit_code);
    for (const subject of Array.isArray(operation?.subjects)
      ? operation.subjects
      : []) {
      const bead_id = subject?.bead_id;
      if (typeof bead_id !== 'string' || bead_id.length === 0) {
        continue;
      }
      deps.timeline.append({
        bead_id,
        kind: 'operation_failed',
        // The OPERATION id, which §5 names as the alternative to a sequence: an
        // operation fails once, and a settlement replayed after a restart
        // re-appends the same id for the same run.
        seq: operation_id,
        summary: `${kind_label} — ${line}`,
        code: failure.code,
        incident: operation_id,
        ...(facts === null ? {} : { operation: facts }),
        ...(typeof operation?.log_path === 'string' &&
        operation.log_path.length > 0
          ? { log_path: operation.log_path }
          : {})
      });
    }
  }

  /**
   * Leave the one wait notification and the one wait comment of a `[deploy]`
   * condition-wait chain (dotfiles-rnyd9 `first_exit_75_notification:
   * wait_notification_once`): on the chain's first exit 75 only, claimed on
   * the head record before either is sent, so a repeat 75, a re-settlement
   * and a restart leave nothing again. Both the quick_fix landing and the PR
   * cleanup deploy settle here, so both get the same records. A wait, not a
   * failure: what the script said and when the Worker looks again. A
   * Bead-less manual run, which nothing rechecks, has no schedule and is
   * announced as the failure it is.
   *
   * @param {string} workspace
   * @param {string} operation_id
   */
  function announceConditionWait(workspace, operation_id) {
    const operations = deps.store.snapshot(workspace).repo_operations;
    const schedule = conditionWaitSchedule(
      operations,
      operation_id,
      conditionWait()
    );
    const operation = operations[operation_id];
    const bead_id = operation?.subjects?.find(
      (/** @type {any} */ subject) => typeof subject?.bead_id === 'string'
    )?.bead_id;
    const announce =
      typeof notify?.conditionWaitEntered === 'function'
        ? notify.conditionWaitEntered
        : null;
    if (
      schedule === null ||
      schedule.head_id !== operation_id ||
      typeof bead_id !== 'string' ||
      (announce === null && comment === null) ||
      typeof deps.store.claimRepoOperationWaitNotice !== 'function' ||
      !deps.store.claimRepoOperationWaitNotice(workspace, { operation_id }).ok
    ) {
      return;
    }
    const summary =
      typeof operation.failure?.summary === 'string'
        ? operation.failure.summary
        : null;
    const release = conditionWaitRelease(schedule, false);
    if (announce !== null) {
      const run = async () => {
        await announce({ bead_id, summary, release, repo: deps.repo });
      };
      run().catch((err) => {
        log('condition wait notify failed: %o', err);
      });
    }
    if (comment !== null) {
      const text = [
        `배포 조건 대기${summary === null ? '' : ` · ${summary}`}`,
        release,
        '수정 Bead 없이 Worker가 정해진 간격으로 배포를 다시 확인합니다.',
        ...(typeof operation.log_path === 'string' &&
        operation.log_path.length > 0
          ? [`로그: ${operation.log_path}`]
          : [])
      ].join('\n');
      const post = async () => {
        await comment(bead_id, text);
      };
      post().catch((err) => {
        log('condition wait comment failed for %s: %o', bead_id, err);
      });
    }
  }

  /**
   * Claim one early diagnosis independently of the deadline conversation.
   *
   * @param {string} workspace
   * @param {string} operation_id
   */
  async function diagnoseConditionWait(workspace, operation_id) {
    const launcher = failure_conversation;
    if (
      !(deps.failureSelfRepairEnabled || failureSelfRepairEnabled)() ||
      !launcher?.autoLaunchEnabled?.() ||
      !launcher.launchForBead
    ) {
      return;
    }
    const launchForBead = launcher.launchForBead;
    const queue = deps.store.snapshot(workspace);
    const schedule = conditionWaitSchedule(
      queue.repo_operations,
      operation_id,
      conditionWait()
    );
    if (!schedule || schedule.head_id === operation_id) {
      return;
    }
    const bead_id = queue.repo_operations[operation_id].subjects.find(
      (subject) => subject.bead_id !== 'manual'
    )?.bead_id;
    if (
      !bead_id ||
      Object.values(queue.interactive_sessions).some(
        (row) =>
          row.bead_id === bead_id &&
          row.settled_at === null &&
          ['live', 'exiting'].includes(row.state)
      ) ||
      !deps.store.claimEarlyDiagnosis(workspace, schedule.head_id).ok ||
      queue.repo_ops_auto_resolve !== true
    ) {
      return;
    }
    try {
      const run = async () => {
        const conversation = await launchForBead({
          workspace,
          repo: deps.repo,
          bead_id,
          early_diagnosis: operation_id
        });
        if (
          conversation?.startup?.state === 'unconfirmed' &&
          !queue.completion_intents?.[bead_id]?.worker_decision
        ) {
          await notify?.needsHuman({
            bead_id,
            failure_class: '배포 조기 진단',
            reason: '시작 확인 못함',
            next_action: '[세션에서 해결]',
            conversation,
            repo: deps.repo
          });
        }
      };
      run().catch((err) => log('early diagnosis launch failed: %o', err));
    } catch (err) {
      log('early diagnosis launch failed: %o', err);
    }
  }

  /**
   * Whether this settled record repeats an earlier condition in the chain.
   *
   * @param {string} operation_id
   * @returns {boolean}
   */
  function conditionWaitRepeated(operation_id) {
    const schedule = conditionWaitSchedule(
      deps.store.snapshot(deps.workspace).repo_operations,
      operation_id,
      conditionWait()
    );
    return schedule !== null && schedule.head_id !== operation_id;
  }

  /**
   * Whether a record is a manual verify or deploy — the one origin whose
   * terminal failure this coordinator announces. An automatic deploy's wall
   * is announced by `completion-intent.js terminalize()`, which owns that
   * class; announcing it here as well would send it twice under two names.
   *
   * @param {any} operation
   * @returns {boolean}
   */
  function isManualRun(operation) {
    return (
      operation?.source === 'manual' &&
      (Number.isInteger(operation.manual_run_id) ||
        (operation.kind === 'verify' && operation.target === 'base_only'))
    );
  }

  /**
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   */
  function tracksManualDeploy(operation_id, operation) {
    return Boolean(
      notify?.manualDeploy &&
      operation.kind === 'deploy' &&
      operation.source === 'manual' &&
      operation.manual_request &&
      deps.store
        .snapshot(deps.workspace)
        .manual_deploy_requests.some(
          (row) =>
            row.repo_id === deps.repo &&
            row.operation_id === operation.manual_request &&
            row.execution_id === operation_id &&
            row.notices
        )
    );
  }

  /**
   * Announce a manual operation's NEW terminal failure once (UI-jw27 §2,
   * UI-jbl1 §3.1), from the common terminal entry {@link recoverAfterLadder}.
   * The conversation mark is written by the same store write that made the
   * record `failed` — {@link settleFailure} and {@link settleConsumedRetry}
   * alike, so a consumed retry's wall is covered too — and consumed HERE
   * before anything is sent or launched. A reconcile or restart pass finds it
   * consumed and stays silent; a record failed before the mark existed has
   * none and stays silent as well.
   *
   * Fire-and-forget and guarded: the launch and the notifier are no-throw by
   * contract, and this guard keeps that true for injected fakes.
   *
   * @param {string} workspace
   * @param {string} operation_id
   */
  function announceManualFailure(workspace, operation_id) {
    const operation =
      deps.store.snapshot(workspace).repo_operations[operation_id];
    if (
      !isManualRun(operation) ||
      !operation.failure_notice ||
      operation.failure_notice.consumed_at !== null ||
      (!notify && !failure_conversation)
    ) {
      return;
    }
    if (
      !deps.store.consumeRepoOperationFailureNotice(workspace, {
        operation_id
      }).ok
    ) {
      return;
    }
    /** @type {{ code: string, summary?: string, detail?: string }} */
    const failure = operation.failure || { code: 'unknown_error' };
    const tracked = tracksManualDeploy(operation_id, operation);
    const run = async () => {
      if (tracked) {
        launching_conversations.add(operation_id);
      }
      let conversation = null;
      try {
        if (failure_conversation) {
          conversation = await failure_conversation.launchForRepoOperation({
            workspace,
            repo: deps.repo,
            operation_id
          });
        }
      } finally {
        if (tracked) {
          launching_conversations.delete(operation_id);
          refreshNotices({ operation_id, conversation });
        }
      }
      if (tracked) {
        return;
      }
      await notify?.needsHuman({
        bead_id: 'manual',
        incident: operation_id,
        title: null,
        failure_class:
          operation.kind === 'verify' ? '수동 검증 실패' : '수동 배포 실패',
        reason: failure.code,
        reason_detail: failure.summary ?? failure.detail ?? null,
        // The body keeps its `다음:` line (UI-jbl1 §3.2); the drawer row's
        // `[세션에서 이어가기]` is named by the conversation line below.
        next_action:
          operation.kind === 'verify'
            ? '[검증 실행] 재클릭'
            : '[배포 실행] 재클릭',
        conversation,
        repo: deps.repo
      });
    };
    run().catch((err) => {
      log('manual operation failure announce failed: %o', err);
    });
  }

  /**
   * Hold a verify that ended only because its check never got a seat of the
   * common runner. Nothing ran, so this is no failure: it takes no script
   * retry and no repair, and a person's retry submits it again. An exit 124
   * without that evidence, or under a runner that does not offer the hold, is
   * still a timeout.
   *
   * @param {string} workspace
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {string} operation_id
   * @param {{ exit_code: number|null, raw_exit_code?: number|null, signal: string|null, timed_out?: boolean, started_at: number, finished_at: number }} marker
   * @returns {Promise<boolean>} Whether the verify is held now.
   */
  async function holdForSeat(workspace, operation, operation_id, marker) {
    // The script's own exit counts. A silence limit writes 124 over it.
    const exit = marker.raw_exit_code ?? marker.exit_code;
    if (
      operation.kind !== 'verify' ||
      exit !== 124 ||
      marker.signal ||
      (marker.timed_out && marker.raw_exit_code == null) ||
      !(await createVerificationQueue()
        .supports('seat_wait')
        .catch(() => false))
    ) {
      return false;
    }
    const retried = !!operation.retry?.consumed_key;
    const not_run =
      checkNotRun({
        workspace: workspaceName(operation.repo_id),
        run_id: operation.attempt_id + (retried ? '/retry' : ''),
        target_sha: operation.target_sha,
        since_ms: marker.started_at
      }) || (await checkAwaitsPerson(operation_id, retried).catch(() => false));
    if (
      !not_run ||
      !deps.store.holdRepoOperationForSeat(workspace, {
        operation_id,
        attempt_id: operation.attempt_id,
        log_digest: operation.log_path
          ? fileSha256(operation.log_path, marker.started_at)
          : null,
        finished_at: marker.finished_at ?? now()
      }).ok
    ) {
      return false;
    }
    for (const { bead_id } of operation.subjects) {
      if (bead_id !== 'manual') {
        deps.timeline?.append({
          bead_id,
          kind: 'merge_step',
          seq: `seat:${operation_id}`,
          summary: `검증 보류 — ${FAILURE_SENTENCES[SEAT_WAIT_EXPIRED]}`
        });
      }
    }
    announceSeatHold(workspace, operation_id);
    transition.reclaim(workspace, operation_id);
    return true;
  }

  /**
   * Tell a person once that a held verify waits for them. The claim is stored
   * before the message goes out, so neither a restart nor a later pass repeats
   * it, and a pass after a crash sends the one that was never claimed.
   *
   * @param {string} workspace
   * @param {string} operation_id
   */
  function announceSeatHold(workspace, operation_id) {
    const operation = observe(operation_id);
    if (
      !notify?.needsHuman ||
      !operation ||
      !heldForSeat(operation) ||
      operation.superseded_by ||
      !deps.store.claimRepoOperationWaitNotice(workspace, { operation_id }).ok
    ) {
      return;
    }
    const { bead_id } =
      operation.subjects.find((subject) => subject.bead_id !== 'manual') ??
      operation.subjects[0];
    const run = async () => {
      await notify.needsHuman({
        bead_id,
        failure_class: '검증 보류',
        // The channel posts one failure of an issue once. The operation keeps
        // a later hold of the same issue apart.
        reason: `${SEAT_WAIT_EXPIRED}:${operation_id}`,
        next_action:
          bead_id === 'manual'
            ? '[검증 실행] 재클릭'
            : operation.verify_stage === 'post_merge'
              ? '[정리 재시도]'
              : // `[머지]` goes past a verify that did not pass.
                '⋯ 강제 조작의 [지금 다시 실행]',
        conversation: { session: 'not_due' },
        pr_url: operation.pr_verifications?.[bead_id]?.pr_url ?? null,
        repo: operation.repo_id
      });
    };
    run().catch((err) => {
      log('seat hold notify failed for %s: %o', operation_id, err);
    });
  }

  /**
   * Durable failure settlement with the master §5 fingerprint identity.
   *
   * @param {string} workspace
   * @param {any} operation
   * @param {string} operation_id
   * @param {{ code: string, detail?: string, interrupted?: boolean, exit_code?: number|null, signal?: string|null, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number, readback_instance?: string, final_failure?: boolean, run_failures?: { full: RunFailure, alone: RunFailure }|null, started_at?: number, finished_at?: number }} failure
   * `finished_at` is the runner marker's script exit time; the record keeps it
   * instead of the settlement time, so a settlement read late still schedules
   * a `condition_wait` recheck and deadline from the exit (dotfiles-rnyd9
   * `interval_from: tip_exit`).
   * @param {boolean} [observe_only] - A settings readback never starts repair work.
   */
  async function settleFailure(
    workspace,
    operation,
    operation_id,
    failure,
    observe_only = false
  ) {
    const current =
      deps.store.snapshot(workspace).repo_operations[operation_id] || operation;
    const unstarted =
      current.verify_turn_required &&
      current.state === 'running' &&
      !current.cancel_request &&
      !current.retry &&
      !failure.interrupted &&
      (await checkNotStarted(operation_id).catch(() => false));
    if (unstarted) {
      failure = { ...failure, code: 'landing_read_failed' };
    }
    const evidence = current.log_path
      ? logEvidence(current.log_path, failure.started_at, failure.code)
      : { digest: null, summary: null, confirmed: false };
    // A `[deploy]` exit 75 takes no `script_retry` (contract
    // `not_applicable_when: deploy_exit_75`): a rerun seconds later cannot
    // change the outside condition. The skip is recorded through the ladder's
    // existing skip evidence, `retry.outcome: 'not_applicable'`.
    // A run a person asked to cancel ends as that cancel: an exit 75 opens no
    // condition wait to announce, diagnose, or recheck (UI-v474).
    const condition_wait =
      failure.code === 'condition_wait' && !current.cancel_request;
    const log_digest = evidence.digest;
    // The log of one check holds the full run and the isolated runs, so its
    // digest and its first failure line cannot tell which failure repeated.
    const runs = (failure.final_failure && failure.run_failures) || null;
    const alone = runs && runFailureFields(runs.alone);
    const failure_record = {
      code: failure.code,
      ...(failure.readback_instance
        ? { readback_instance: failure.readback_instance }
        : {}),
      fingerprint: failureFingerprint({
        code: failure.code,
        exit_code: failure.exit_code ?? null,
        signal: failure.signal ?? null,
        log_digest
      }),
      detail: failure.detail ?? '',
      interrupted: failure.interrupted === true,
      ...(evidence.summary === null ? {} : { summary: evidence.summary }),
      ...alone,
      ...(evidence.confirmed ? { evidence_confirmed: true } : {}),
      ...(failure.fetch_failure === 'timeout' ||
      failure.fetch_failure === 'nonzero'
        ? { fetch_failure: failure.fetch_failure }
        : {}),
      ...(Number.isFinite(failure.elapsed_ms) && Number(failure.elapsed_ms) >= 0
        ? { elapsed_ms: Number(failure.elapsed_ms) }
        : {})
    };
    const access = resolutionAccess({
      policy_supported: policySupported(),
      subject: current
    });
    const owners = deps.store.snapshot(workspace);
    const negotiated =
      current.kind === 'verify' &&
      current.source === 'automatic' &&
      !current.target &&
      current.subjects.some(
        (subject) =>
          !!owners.completion_intents[subject.bead_id]?.worker_decision
      );
    const retry_due =
      !observe_only &&
      !unstarted &&
      !negotiated &&
      !condition_wait &&
      !current.cancel_request &&
      current.state === 'running' &&
      current.retry === null &&
      access.script_retry &&
      scriptRetryApplicable(current);
    // Running the failed files alone already was this failure's one retry. The
    // record then says so without a second whole run to name.
    const retried_alone = retry_due && failure.final_failure === true;
    if (retry_due && !retried_alone) {
      deps.store.deferRepoOperationRetry(workspace, {
        operation_id,
        attempt_id: current.attempt_id,
        exit_code: failure.exit_code ?? null,
        signal: failure.signal ?? null,
        log_digest,
        failure: failure_record
      });
      return 'retry_pending';
    }
    const blocked_reason = observe_only
      ? 'removal_recheck'
      : current.state === 'running' && current.retry === null
        ? current.cancel_request
          ? 'user_cancel'
          : !policySupported()
            ? 'schema_unsupported'
            : condition_wait
              ? 'deploy_exit_75'
              : null
        : null;
    // A record that is ALREADY terminal is a no-op for the store, so the
    // conversation mark below is bound to the same fact: this pass is what
    // wrote the failure. A reconcile that re-settles the same run therefore
    // earns no announcement (UI-jw27 §2, UI-jbl1 §3.1).
    deps.store.settleRepoOperation(workspace, {
      operation_id,
      attempt_id: current.attempt_id,
      exit_code: failure.exit_code ?? null,
      signal: failure.signal ?? null,
      log_digest,
      failure: failure_record,
      ...(Number.isFinite(failure.finished_at)
        ? { finished_at: Number(failure.finished_at) }
        : {}),
      ...(retried_alone && runs
        ? {
            first_failure: { ...failure_record, ...runFailureFields(runs.full) }
          }
        : {}),
      retry_outcome: retried_alone
        ? 'consumed'
        : current.retry === null &&
            (negotiated ||
              blocked_reason !== null ||
              !scriptRetryApplicable(current))
          ? 'not_applicable'
          : undefined,
      retry_blocked_reason:
        negotiated && !blocked_reason
          ? 'worker_progress_required'
          : blocked_reason,
      // An automatic condition wait is not terminal before its deadline
      // (dotfiles-rnyd9 `condition_wait_chain`), so its once-per-chain
      // announcement waits: the same durable mark a manual failure carries is
      // left unconsumed here, and the chain head's mark is the one spent when
      // the deadline passes. Every automatic `[deploy]` terminal failure
      // carries the mark too (UI-1fss §4.1): a quick_fix landing spends it
      // once, before its one notification and automatic conversation.
      conversation_target:
        !observe_only &&
        (isManualRun(current) || condition_wait || current.kind === 'deploy')
    });
    if (condition_wait && !observe_only) {
      announceConditionWait(workspace, operation_id);
      await diagnoseConditionWait(workspace, operation_id);
    }
    recordOperationFailure(current, operation_id, failure, failure_record);
    await sweepDescendantCoverage(workspace, operation_id);
    transition.reclaim(workspace, operation_id);
    if (
      !observe_only &&
      !unstarted &&
      failure.code !== 'landing_read_failed' &&
      failure.code !== 'landing_base_moved'
    ) {
      await recoverAfterLadder(workspace, operation_id);
    }
    return 'failed';
  }

  /**
   * Missing retry terminal evidence must never prove deterministic reproduction.
   * The ladder's preserved first failure remains byte-identical in the ledger.
   *
   * @param {string} workspace
   * @param {{ operation_id: string, blocked_reason?: string }} input
   */
  async function settleConsumedRetry(workspace, input) {
    const operation =
      deps.store.snapshot(workspace).repo_operations[input.operation_id];
    const classification = classifyOperationRecovery({
      operation: {
        ...operation,
        state: 'failed',
        failure: input.blocked_reason
          ? { ...operation?.failure, code: input.blocked_reason }
          : { ...operation?.failure, interrupted: true }
      },
      policy_supported: policySupported() && workRecoveryReady(),
      classify: workRecoveryClassification
    });
    const result = deps.store.settleConsumedRepoOperationRetry(workspace, {
      ...input,
      conversation_target:
        isManualRun(operation) || operation?.kind === 'deploy',
      ...(classification
        ? {
            recovery: {
              ...classification,
              policy_supported: policySupported() && workRecoveryReady(),
              prover: null,
              handoff: null
            }
          }
        : {})
    });
    if (result.ok) {
      await recoverAfterLadder(workspace, input.operation_id);
    }
    return result;
  }

  /**
   * Replayed history uses the same bead/kind/seq identity as terminal events.
   *
   * @param {any} operation
   * @param {string} kind
   * @param {string} seq
   * @param {string} summary
   * @param {{ code?: string, incident?: string }} [fields] - The raw value
   * and the failure incident a recovery line carries (UI-lx9o §4.3).
   */
  function recordRecoveryEvent(operation, kind, seq, summary, fields = {}) {
    if (!deps.timeline) {
      return;
    }
    for (const subject of operation.subjects) {
      deps.timeline.append({
        bead_id: subject.bead_id,
        kind,
        seq,
        summary,
        ...fields
      });
    }
  }

  /**
   * Whether the stored recovery classification differs from the one a
   * previous pass left, i.e. whether the timeline owes a new line.
   *
   * @param {{ classification?: string, disposition?: string, reason?: string|null, policy_supported?: boolean }|null} previous
   * @param {{ classification?: string, disposition?: string, reason?: string|null, policy_supported?: boolean }} current
   */
  function recoveryClassificationChanged(previous, current) {
    return (
      previous === null ||
      previous.classification !== current.classification ||
      previous.disposition !== current.disposition ||
      previous.reason !== current.reason ||
      previous.policy_supported !== current.policy_supported
    );
  }

  /**
   * Classify a raw failure and reserve ordinary workflow handoff under the
   * existing repository lock. The repair adapter adopts by metadata before
   * creating, including when an earlier create lost its response.
   *
   * @param {string} workspace
   * @param {string} operation_id
   */
  async function recoverAfterLadder(workspace, operation_id) {
    // The same failed row is visited on every restart. A settings observation
    // never authorizes a repair or a new conversation on those later passes.
    const settled = observe(operation_id);
    if (
      settled?.retry?.blocked_reason === 'removal_recheck' ||
      // A person fixed this result; no repair, conversation or notice of the
      // Worker's own follows it (worker-force-api §8).
      settled?.forced
    ) {
      return;
    }
    announceManualFailure(workspace, operation_id);
    let operation =
      deps.store.snapshot(workspace).repo_operations[operation_id];
    // A foreign target's verify failure is that PR's pre-merge hold (UI-k467
    // §3.5); this workspace has no repair lane for another repository's script.
    if (operation && operation.repo_id !== deps.repo) {
      return;
    }
    const supported = policySupported() && workRecoveryReady();
    const result = classifyOperationRecovery({
      operation,
      policy_supported: supported,
      classify: workRecoveryClassification
    });
    if (!result || !operation) {
      return;
    }
    const previous = operation.recovery ?? null;
    if (!previous || previous.policy_supported === false || !supported) {
      const recorded = deps.store.recordRepoOperationRecovery(workspace, {
        operation_id,
        recovery: {
          classification: result.classification,
          disposition: result.disposition,
          reason: result.reason,
          code_defect: result.code_defect,
          prover: result.prover,
          proof_gap: result.proof_gap,
          ...(result.outcome_uncertain ? { outcome_uncertain: true } : {}),
          policy_supported: supported,
          handoff: null
        }
      });
      if (!recorded.ok) {
        return;
      }
      operation = deps.store.snapshot(workspace).repo_operations[operation_id];
    }
    const recovery = operation.recovery;
    if (!recovery) {
      return;
    }
    // Reconcile re-enters here for every failed operation on every pass and
    // the timeline file is append-only (the reader dedupes by event_id, the
    // file does not), so a line is written only when the classification moved.
    if (
      recoveryClassificationChanged(previous, recovery) &&
      !(
        operation.failure?.code === 'condition_wait' &&
        conditionWaitRepeated(operation_id)
      )
    ) {
      recordRecoveryEvent(
        operation,
        'operation_recovery',
        operation_id,
        `복구 분류 — ${recoveryWords(recovery.disposition, recovery.reason)} · ${failureSummaryWords(operation.failure?.code)}`,
        {
          code: `${recovery.disposition}:${recovery.reason || recovery.disposition} · ${operation.failure?.code || 'unknown_error'}`,
          incident: operation_id
        }
      );
    }
    const placed_before = !!recovery.handoff?.placement;
    const adapter = deps.repairHandoff;
    const key = result.handoff_key;
    if (
      !supported ||
      !adapter ||
      !key ||
      !recovery.code_defect ||
      recovery.disposition !== 'repair' ||
      operation.dismissed ||
      operation.superseded_by ||
      !operation.script_path ||
      operation.subjects[0]?.bead_id === 'manual' ||
      // A base-only verify is the red-base wait's diagnostic (UI-ty6k §4.1):
      // the follow-up it waits on is the linked Bead, never a new repair.
      operation.target === 'base_only'
    ) {
      return;
    }
    let handoff_bead_id = recovery.handoff?.handoff_bead_id || null;
    let state =
      recovery.handoff?.state === 'reused'
        ? /** @type {const} */ ('reused')
        : /** @type {const} */ ('bead_recorded');
    try {
      if (!handoff_bead_id) {
        const subject_statuses = await Promise.all(
          operation.subjects.map((subject) =>
            adapter.issueStatus(subject.bead_id)
          )
        );
        if (
          subject_statuses.some((status) => status === null) ||
          subject_statuses.every((status) => status === 'closed')
        ) {
          return;
        }
        /** @type {string[]} */
        const closed_handoff_bead_ids = [];
        for (const handoff of matchingRepairHandoffs(
          deps.store.snapshot(workspace).repo_operations,
          operation,
          key
        )) {
          if (!handoff.handoff_bead_id) {
            continue;
          }
          const status = await adapter.issueStatus(handoff.handoff_bead_id);
          if (status === null) {
            return;
          }
          if (status === 'closed') {
            closed_handoff_bead_ids.push(handoff.handoff_bead_id);
          } else if (handoff.key !== key && !handoff.placement) {
            // The creator still owns the dependency, review and placement.
            return;
          } else {
            handoff_bead_id = handoff.handoff_bead_id;
            state = 'reused';
            break;
          }
        }
        if (!handoff_bead_id) {
          const reserved = deps.store.reserveRepairHandoff(workspace, {
            operation_id,
            key,
            closed_handoff_bead_ids
          });
          if (!reserved.ok) {
            return;
          }
          const kind_label =
            operation.kind === 'verify'
              ? '검증'
              : operation.kind === 'job'
                ? '잡'
                : '배포';
          handoff_bead_id = await adapter.createIssue({
            title: `머지 후 ${kind_label} 스크립트 결함 수정 — ${path.basename(operation.repo_id)} @ ${operation.target_sha?.slice(0, 7)}`,
            description: repairHandoffDescription({ operation_id, operation }),
            type: 'bug',
            priority: 1,
            metadata: {
              worker_created_from: operation.subjects[0].bead_id,
              repair_of: operation_id,
              repair_key: key
            }
          });
        }
        // Persist the returned id before another fallible bd effect. Reconcile
        // rechecks the idempotent edge even after a crash at this boundary.
        const recorded = deps.store.recordRepairHandoffBead(workspace, {
          operation_id,
          key,
          handoff_bead_id,
          state
        });
        if (!recorded.ok) {
          throw new Error('repair_handoff_record_failed');
        }
      }
      if (state === 'bead_recorded' && !recovery.handoff?.placement) {
        await adapter.addDependency(
          handoff_bead_id,
          operation.subjects[0].bead_id,
          'discovered-from'
        );
      }
      const linked = deps.store.recordRepairHandoffBead(workspace, {
        operation_id,
        key,
        handoff_bead_id,
        state
      });
      if (!linked.ok) {
        throw new Error('repair_handoff_record_failed');
      }
      if (
        !linked.queue.repo_operations[operation_id].recovery?.handoff?.placement
      ) {
        let issue = await adapter.readIssue(handoff_bead_id);
        const judgment = judgeQuickFixHandoff({
          ...issue,
          metadata: {
            route: 'quick_fix',
            quick_fix_review: issue.metadata.quick_fix_review
          }
        });
        if (
          !judgment ||
          judgment.missing.length > 0 ||
          judgment.digest === null
        ) {
          throw new Error(
            `handoff_unreviewed:${judgment?.missing.join(',') || ''}`
          );
        }
        let receipt = issue.metadata.quick_fix_review;
        if (
          issue.metadata.route !== 'quick_fix' ||
          judgment.state !== 'reviewed'
        ) {
          receipt = `worker@${judgment.digest}`;
          await adapter.pinQuickFix(handoff_bead_id, receipt);
          issue = await adapter.readIssue(handoff_bead_id);
        }
        const readback = judgeQuickFixHandoff(issue);
        if (
          issue.metadata.route !== 'quick_fix' ||
          readback?.state !== 'reviewed' ||
          readback.missing.length > 0
        ) {
          throw new Error('handoff_readback_unreviewed');
        }
        receipt = issue.metadata.quick_fix_review;
        const snapshot = deps.store.snapshot(workspace);
        const placed =
          [
            ...snapshot.queue,
            ...snapshot.serial_lanes.flatMap((lane) => lane.entries),
            ...snapshot.pr_wait,
            ...snapshot.done
          ].some((entry) => entry.bead_id === handoff_bead_id) ||
          Object.values(snapshot.attempts).some(
            (attempt) =>
              attempt.bead_id === handoff_bead_id &&
              (attempt.status === 'running' || attempt.status === 'pending')
          );
        if (!placed) {
          const placement = deps.store.place(workspace, {
            expected_revision: snapshot.revision,
            bead_id: handoff_bead_id,
            lane: 'parallel'
          });
          if (!placement.ok) {
            throw new Error('handoff_placement_failed');
          }
        }
        const recorded = deps.store.recordRepairHandoffPlacement(workspace, {
          operation_id,
          key,
          placement: {
            route: 'quick_fix',
            receipt,
            lane: 'parallel',
            placed_at: now()
          }
        });
        if (!recorded.ok) {
          throw new Error('handoff_placement_record_failed');
        }
      }
      if (!placed_before) {
        recordRecoveryEvent(
          operation,
          'repair_handoff',
          key,
          `수정 인계 — ${handoff_bead_id} (${state === 'reused' ? 'reused' : 'created'}) · 배치 parallel`
        );
      }
    } catch (error) {
      deps.store.recordRepairHandoffError(workspace, {
        operation_id,
        key,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  /**
   * Whether a terminal marker is the `[deploy]` script's exit 75 — "an
   * outside condition refused this run, and rerunning it is safe"
   * (`EX_TEMPFAIL`, dotfiles-rnyd9). `[verify]` and job 75 stay ordinary
   * failures, and so does every 75 under a pin that predates the wait.
   *
   * @param {any} operation
   * @param {{ exit_code: number|null, signal: string|null }} marker
   * @returns {boolean}
   */
  function conditionWaitExit(operation, marker) {
    return (
      operation.kind === 'deploy' &&
      marker.exit_code === 75 &&
      !marker.signal &&
      conditionWait() !== null
    );
  }

  /**
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {NonNullable<import('./queue-store.js').RepoOperation['execution_hold']>} hold
   * @param {string} reason
   * @param {{exit_code:number|null, signal:string|null}} [marker]
   */
  function holdExecution(operation_id, operation, hold, reason, marker) {
    if (operation.execution_hold !== hold || operation.hold_reason !== reason) {
      deps.store.holdRepoOperation(deps.workspace, {
        operation_id,
        attempt_id: operation.attempt_id,
        hold,
        reason,
        exit_code: marker?.exit_code,
        signal: marker?.signal
      });
    }
  }

  /**
   * @param {ReturnType<typeof runner.readLaunchMarker>} launch
   */
  function scriptGone(launch) {
    if (!launch?.script_identity) {
      return false;
    }
    const probe = runner.processController.probe(launch.script_identity);
    return probe.state === 'gone' || probe.state === 'recycled';
  }

  /**
   * A lost supervisor does not prove that its deploy script ended. Hold a
   * fixed-limit deployment whose recorded script group is not known to be
   * gone; a launch without that record keeps its existing handling.
   *
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {ReturnType<typeof runner.readLaunchMarker>} launch
   */
  function holdLostDeploy(operation_id, operation, launch) {
    if (
      operation.kind !== 'deploy' ||
      !launch?.script_identity ||
      scriptGone(launch)
    ) {
      return false;
    }
    holdExecution(
      operation_id,
      operation,
      'cleanup_unconfirmed',
      'supervisor_lost'
    );
    return true;
  }

  /** @param {string|null} target_sha */
  async function progressTargetAligned(target_sha) {
    if (target_sha) {
      try {
        return await deploy_worktree.verifyAligned({
          repo: deps.repo,
          target_sha
        });
      } catch {
        // Unavailable readback cannot make an ambiguous script safe to retry.
      }
    }
    return { ok: false };
  }

  /**
   * A checkout is aligned before the script runs. It can corroborate a
   * normal exit but never establish a deployment on its own.
   *
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {string} reason
   * @param {{exit_code:number|null, signal:string|null}} [marker]
   */
  async function holdDeployment(operation_id, operation, reason, marker) {
    if (operation.execution_hold === 'deployment_unconfirmed') {
      return;
    }
    const aligned = await progressTargetAligned(operation.target_sha);
    holdExecution(
      operation_id,
      operation,
      'deployment_unconfirmed',
      reason + (aligned.ok ? ':aligned' : ':alignment_unconfirmed'),
      marker
    );
  }

  /**
   * A durable cancel request outlives a Worker restart or a signal sent
   * before the script started; repeat it while the same supervisor runs.
   * The supervisor ignores a repeat.
   *
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {ReturnType<typeof runner.readLaunchMarker>} launch
   */
  function redeliverCancel(operation, launch) {
    const request = operation.cancel_request;
    const identity = operation.process_identity;
    if (
      operation.state === 'running' &&
      request &&
      identity &&
      request.pid === identity.pid &&
      request.started_at === identity.started_at &&
      launch?.cancel === true &&
      launch.pid === identity.pid
    ) {
      runner.cancel(identity);
    }
  }

  /**
   * @param {string} workspace
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {ReturnType<typeof runner.readLaunchMarker>} launch
   * @param {boolean} [leave_failure] - As in {@link settleFromMarker}.
   */
  async function observeProgressRun(
    workspace,
    operation_id,
    operation,
    launch,
    leave_failure = false
  ) {
    if (!launch && operation.hold_reason === 'deployment_exit_missing') {
      return;
    }
    const recorded = operation.process_identity;
    const identity = recorded ?? launch;
    const consumed = operation.retry?.consumed_key;
    const automatic_deploy =
      operation.kind === 'deploy' &&
      operation.source === 'automatic' &&
      !operation.manual_request;
    let marker = runner.readMarker(
      workspace,
      operation_id,
      operation.attempt_id
    );
    // A readback hold already has a confirmed exit. Missing or conflicting
    // files cannot replace it with another failure or spend a retry.
    if (
      automatic_deploy &&
      operation.hold_reason === 'deployment_readback_failed' &&
      (!marker ||
        marker.timed_out ||
        marker.cleanup_unconfirmed ||
        !deploymentEnded(operation, launch, marker))
    ) {
      return;
    }
    if (
      launch &&
      (launch.target_sha !== operation.target_sha ||
        (recorded && launch.pid !== recorded.pid) ||
        (consumed &&
          (!Number.isFinite(operation.retry?.first_failed_at) ||
            launch.started_at < Number(operation.retry?.first_failed_at))))
    ) {
      holdExecution(
        operation_id,
        operation,
        'cleanup_unconfirmed',
        'launch_identity_mismatch'
      );
      return;
    }
    if (!marker) {
      const probe = identity ? runner.processController.probe(identity) : null;
      if (probe?.state === 'owned') {
        redeliverCancel(operation, launch);
        if (operation.state === 'queued' && launch?.log_path) {
          deps.store.startRepoOperation(workspace, {
            operation_id,
            attempt_id: operation.attempt_id,
            process_identity: launch,
            log_path: launch.log_path,
            started_at: launch.started_at
          });
        }
        return;
      }
      // The supervisor may have atomically published and exited between the
      // first read and the liveness probe.
      marker = runner.readMarker(workspace, operation_id, operation.attempt_id);
      if (!marker && (probe?.state === 'unknown' || !scriptGone(launch))) {
        holdExecution(
          operation_id,
          operation,
          'cleanup_unconfirmed',
          'supervisor_lost'
        );
        return;
      }
    }
    if (
      marker &&
      (!launch ||
        marker.started_at !== launch.started_at ||
        marker.finished_at < marker.started_at ||
        marker.target_sha !== operation.target_sha)
    ) {
      holdExecution(
        operation_id,
        operation,
        'cleanup_unconfirmed',
        'marker_identity_mismatch'
      );
      return;
    }
    if (operation.state === 'queued') {
      if (
        !launch?.log_path ||
        !deps.store.startRepoOperation(workspace, {
          operation_id,
          attempt_id: operation.attempt_id,
          process_identity: launch,
          log_path: launch.log_path,
          started_at: launch.started_at
        }).ok
      ) {
        holdExecution(
          operation_id,
          operation,
          'cleanup_unconfirmed',
          'launch_identity_missing'
        );
        return;
      }
      operation = deps.store.snapshot(workspace).repo_operations[operation_id];
    }
    if (marker?.cleanup_unconfirmed && !scriptGone(launch)) {
      holdExecution(
        operation_id,
        operation,
        'cleanup_unconfirmed',
        'group_exit_unconfirmed',
        marker
      );
      return;
    }
    if (
      marker?.exit_code === 0 &&
      !marker.signal &&
      !marker.timed_out &&
      !(marker.cancelled && operation.cancel_request) &&
      automatic_deploy
    ) {
      if (
        await settleAutomaticDeploy(operation_id, operation, launch, marker)
      ) {
        await sweepDescendantCoverage(workspace, operation_id);
        transition.reclaim(workspace, operation_id);
      }
    } else if (marker) {
      await settleFromMarker(
        workspace,
        operation,
        operation_id,
        marker,
        undefined,
        leave_failure
      );
    } else if (operation.kind === 'deploy') {
      await holdDeployment(operation_id, operation, 'marker_missing');
    } else if (!leave_failure) {
      const disposition = await settleFailure(
        workspace,
        operation,
        operation_id,
        {
          code: 'interrupted',
          detail: 'marker_missing',
          interrupted: true
        }
      );
      if (disposition !== 'retry_pending') {
        await verify_checkout.cleanup({
          repo: operation.repo_id,
          path: operation.deploy_worktree
        });
      }
    }
  }

  /**
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {number} finished_at
   */
  function laterRestart(operation, finished_at) {
    const runtime = deps.runtime_identity;
    const worktree = operation.deploy_worktree;
    if (
      !worktree ||
      worktree !== path.resolve(deps.repo, '.worktrees', '.repo-ops-deploy') ||
      runtime?.source_repo !== worktree ||
      operation.script_path !== 'repo-ops/script/deploy'
    ) {
      return null;
    }
    try {
      const restart = normalizeDeployRestart(
        JSON.parse(
          fs.readFileSync(
            path.join(path.dirname(worktree), '.repo-ops-deploy.restart.json'),
            'utf8'
          )
        )
      );
      if (
        restart &&
        restart.target_base === operation.target_base &&
        restart.target_sha !== operation.target_sha &&
        restart.target_sha === runtime.source_sha &&
        restart.instance_id === runtime.instance_id &&
        restart.started_at > finished_at &&
        restart.finished_at <= now()
      ) {
        return restart;
      }
    } catch {
      // An in-flight or unreadable restart leaves the original exit pending.
    }
    return null;
  }

  /**
   * The script releases its lock before the Worker observes the exit. Check
   * the deployment under that same lock, including the final queue write.
   *
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {ReturnType<typeof runner.readLaunchMarker>} launch
   * @param {NonNullable<ReturnType<typeof runner.readMarker>>} marker
   * @param {()=>boolean} [stillSelected] - Settings already holds the deploy lock and can only adopt proven success here.
   */
  async function settleAutomaticDeploy(
    operation_id,
    operation,
    launch,
    marker,
    stillSelected
  ) {
    const { workspace } = deps;
    const { attempt_id, target_sha } = operation;
    if (
      operation.repo_id !== deps.repo ||
      operation.state !== 'running' ||
      operation.superseded_by ||
      (!stillSelected &&
        operation.execution_hold === 'deployment_unconfirmed' &&
        (operation.hold_reason !== 'deployment_readback_failed' ||
          operation.exit_code !== 0 ||
          operation.signal !== null))
    ) {
      return false;
    }
    if (
      operation.deploy_evidence_invalid ||
      !target_sha ||
      !launch ||
      launch.pid !== operation.process_identity?.pid ||
      launch.pgid !== operation.process_identity.pgid ||
      !launch.log_path ||
      launch.log_path !== operation.log_path ||
      marker.cleanup_unconfirmed ||
      marker.signal !== null ||
      (marker.raw_exit_code != null && marker.raw_exit_code !== 0) ||
      !Number.isSafeInteger(marker.started_at) ||
      marker.started_at <= 0 ||
      !Number.isSafeInteger(marker.finished_at)
    ) {
      if (stillSelected) {
        return false;
      }
      holdExecution(
        operation_id,
        operation,
        'deployment_unconfirmed',
        'deployment_readback_failed',
        marker
      );
      return false;
    }
    const lock = stillSelected
      ? null
      : await deployLock({
          repo: deps.repo,
          nonblocking: true,
          timeout_ms: operation.timeout_ms ?? DEFAULT_REPO_OPS_TIMEOUT_MS
        });
    try {
      const locked = lock === null || lock.ok;
      const exact = locked && (await progressTargetAligned(target_sha)).ok;
      if (!exact && operation.execution_hold === 'cleanup_unconfirmed') {
        return false;
      }
      const restart =
        locked && !exact ? laterRestart(operation, marker.finished_at) : null;
      const covered =
        restart &&
        (await containsDelivery(operation, restart.target_sha)) &&
        (await progressTargetAligned(restart.target_sha)).ok &&
        isDeepStrictEqual(restart, laterRestart(operation, marker.finished_at));
      if (
        stillSelected?.() === false ||
        !isDeepStrictEqual(operation, observe(operation_id)) ||
        !isDeepStrictEqual(
          launch,
          runner.readLaunchMarker(workspace, operation_id, attempt_id)
        ) ||
        !isDeepStrictEqual(
          marker,
          runner.readMarker(workspace, operation_id, attempt_id)
        )
      ) {
        return false;
      }
      if (!exact && !covered) {
        if (stillSelected) {
          return false;
        }
        holdExecution(
          operation_id,
          operation,
          'deployment_unconfirmed',
          'deployment_readback_failed',
          marker
        );
        return false;
      }
      return deps.store.settleRepoOperation(workspace, {
        operation_id,
        attempt_id,
        exit_code: 0,
        signal: null,
        finished_at: marker.finished_at,
        log_digest: fileSha256(launch.log_path, marker.started_at),
        ...(restart ? { restart_evidence: restart } : {})
      }).ok;
    } finally {
      if (lock?.ok) {
        await lock.release();
      }
    }
  }

  /**
   * Only this server can attest to its own running instance. The adapter
   * checks the same checkpoint under its lock before resuming the audit.
   *
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {{started_at:number,finished_at:number}} marker
   */
  async function pendingReadback(operation, marker) {
    const runtime = deps.runtime_identity;
    const worktree = operation.deploy_worktree;
    if (
      !worktree ||
      !runtime ||
      runtime.source_repo !== worktree ||
      !operation.target_sha ||
      operation.target_sha !== runtime.source_sha ||
      typeof runtime.instance_id !== 'string' ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(runtime.instance_id) ||
      operation.script_path !== 'repo-ops/script/deploy'
    ) {
      return null;
    }
    try {
      const checkpoint = JSON.parse(
        fs.readFileSync(
          path.join(path.dirname(worktree), '.repo-ops-deploy.restart.json'),
          'utf8'
        )
      );
      if (
        checkpoint.schema === 1 &&
        checkpoint.target_sha === runtime.source_sha &&
        checkpoint.target_base === operation.target_base &&
        checkpoint.result === 'failed' &&
        checkpoint.review_evidence_instance === runtime.instance_id &&
        Number.isFinite(checkpoint.started_at) &&
        Number.isFinite(checkpoint.finished_at) &&
        checkpoint.started_at >= marker.started_at &&
        checkpoint.finished_at >= checkpoint.started_at &&
        checkpoint.finished_at <= marker.finished_at &&
        (await progressTargetAligned(operation.target_sha)).ok
      ) {
        return runtime.instance_id;
      }
    } catch {
      // Missing or stale evidence leaves the deployment blocked.
    }
    return null;
  }

  /**
   * Complete a deployment whose own run ended without reporting success when
   * the service already runs its target, or a newer base commit containing it.
   * Every doubt returns false and leaves the caller's existing judgment.
   *
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {{ selected?: () => boolean, lock_held?: boolean, force?: boolean }} [options] - `force` skips the spacing of automatic queries for a person's recheck and for a retry about to run.
   */
  async function settleFromEffect(operation_id, operation, options = {}) {
    const { workspace, repo } = deps;
    const { attempt_id, target_sha } = operation;
    const running = operation.state === 'running';
    const held_before_run =
      operation.execution_hold === 'deployment_unconfirmed' &&
      (operation.state === 'queued' || operation.state === 'retry_pending');
    const retry_reserved =
      operation.state === 'retry_pending' && !operation.execution_hold;
    if (
      operation.kind !== 'deploy' ||
      operation.repo_id !== repo ||
      (!running && !held_before_run && !retry_reserved) ||
      !target_sha ||
      operation.superseded_by ||
      operation.covered_by ||
      operation.deploy_evidence_invalid ||
      operation.cancel_request ||
      operation.hold_reason?.startsWith('cancelled:')
    ) {
      return false;
    }
    /** @type {Awaited<ReturnType<typeof deployLock>>|null} */
    let lock = null;
    /** @type {import('./deploy-effect.js').DeployEffectWarning[]} */
    let warnings = [];
    try {
      const evidence = invocationEvidence(operation_id, operation);
      const { launch, marker, problem } = evidence;
      if (problem || marker?.cancelled) {
        return false;
      }
      // Alignment can hold a deployment before any script starts, so a waiting
      // record needs proof that nothing runs instead of a launch.
      if (
        held_before_run
          ? !deploymentEnded(operation, launch, marker)
          : !launch?.log_path
      ) {
        return false;
      }
      // A running retry still carries the exit of the first run.
      const exit = marker ?? (running ? null : operation);
      const timed_out = marker?.timed_out || exit?.exit_code === 124;
      // The script itself reported this failure, so the service cannot
      // overrule it.
      if (exit?.exit_code && !timed_out && !exit.signal) {
        return false;
      }
      if (launch && !marker) {
        const supervisor = runner.processController.probe(
          operation.process_identity ?? launch
        ).state;
        if (supervisor !== 'gone' && supervisor !== 'recycled') {
          return false;
        }
      }
      // Only an exit the script reported as its own success ends its work. An
      // exit it was forced into says nothing about the rest of its group.
      const finished =
        marker?.exit_code === 0 && !marker.signal && !marker.timed_out;
      if (launch && !finished && !scriptGone(launch)) {
        return false;
      }
      const run_key = `${operation_id}:${launch?.started_at ?? attempt_id}`;
      const queried_at = effect_queried_at.get(run_key);
      if (
        !options.force &&
        queried_at !== undefined &&
        now() - queried_at < EFFECT_QUERY_INTERVAL_MS
      ) {
        return false;
      }
      if (!options.lock_held) {
        lock = await deployLock({
          repo,
          nonblocking: true,
          timeout_ms: operation.timeout_ms ?? DEFAULT_REPO_OPS_TIMEOUT_MS
        });
        if (!lock.ok) {
          return false;
        }
      }
      effect_queried_at.set(run_key, now());
      const checkout =
        typeof deploy_worktree.verifyCovered === 'function'
          ? await deploy_worktree.verifyCovered({ repo, target_sha })
          : await deploy_worktree.verifyAligned({ repo, target_sha });
      if (!checkout.ok) {
        return false;
      }
      const base = await manualTarget(true);
      if (
        !base?.declaration ||
        base.target_base !== operation.target_base ||
        !(await containsCommit(target_sha, base.target_sha))
      ) {
        return false;
      }
      const effect = await queryDeployEffect({
        repo,
        tip_sha: base.target_sha,
        script_path: base.declaration.script,
        gitRun: deps.gitRun,
        run: deps.runDeployEffect
      });
      if (
        !effect ||
        (effect.commit !== target_sha &&
          (!(await containsDelivery(operation, effect.commit)) ||
            !(await containsCommit(effect.commit, base.target_sha))))
      ) {
        return false;
      }
      if (
        options.selected?.() === false ||
        !isDeepStrictEqual(operation, observe(operation_id)) ||
        !isDeepStrictEqual(
          evidence,
          invocationEvidence(operation_id, operation)
        )
      ) {
        // The answer was good but the record moved; let the next pass ask again.
        effect_queried_at.delete(run_key);
        return false;
      }
      let cause = operation.hold_reason;
      if (!cause && !timed_out && marker?.exit_code === 0) {
        cause = 'deployment_readback_failed';
      } else if (!cause) {
        cause = timed_out ? 'timeout' : 'interrupted';
      }
      warnings = [
        { step: 'deploy-run', state: 'unconfirmed', detail: cause },
        ...effect.warnings
      ];
      const settled = deps.store.settleRepoOperation(workspace, {
        operation_id,
        attempt_id,
        exit_code: 0,
        signal: null,
        finished_at: marker?.finished_at ?? now(),
        log_digest: launch?.log_path
          ? fileSha256(launch.log_path, launch.started_at)
          : null,
        effect_evidence: {
          effect_confirmed: true,
          effect_commit: effect.commit,
          source: effect.source,
          exit_code: marker?.exit_code ?? null,
          signal: marker?.signal ?? null,
          warnings
        }
      });
      if (!settled.ok) {
        return false;
      }
      effect_queried_at.delete(run_key);
    } catch (error) {
      log('deploy effect query failed for %s: %o', operation_id, error);
      return false;
    } finally {
      if (lock?.ok) {
        await lock.release();
      }
    }
    log('deployment %s completed by its effect: %o', operation_id, warnings);
    recordRecoveryEvent(
      operation,
      'operation_recovery',
      `${operation_id}:effect`,
      `배포 효과 확인 — 실행 중인 서비스 커밋으로 완료 · 경고 ${warnings
        .map((warning) => warning.step)
        .join(', ')}`.slice(0, 200),
      { code: 'effect_confirmed' }
    );
    await sweepDescendantCoverage(workspace, operation_id);
    transition.reclaim(workspace, operation_id);
    return true;
  }

  /**
   * The supervisor confirmed a requested cancel ended the script. A verify
   * becomes `cancelled`; a deploy may already have changed the service, so
   * it waits in the existing deployment check as a `cancelled:` hold. A group
   * whose end is unconfirmed stays in the cleanup hold. No path retries.
   *
   * @param {string} workspace
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {string} operation_id
   * @param {{ exit_code: number|null, signal: string|null, started_at: number, finished_at: number, cleanup_unconfirmed?: boolean }} marker
   * @param {string} [observed_cleanup] - A settings check verified the exact launch and cancellation marker.
   */
  async function settleUserCancel(
    workspace,
    operation,
    operation_id,
    marker,
    observed_cleanup
  ) {
    if (
      marker.cleanup_unconfirmed &&
      !scriptGone(
        runner.readLaunchMarker(workspace, operation_id, operation.attempt_id)
      )
    ) {
      holdExecution(
        operation_id,
        operation,
        'cleanup_unconfirmed',
        'group_exit_unconfirmed',
        marker
      );
      return;
    }
    if (operation.kind === 'deploy') {
      await holdDeployment(operation_id, operation, 'cancelled', marker);
      return;
    }
    const applied = deps.store.settleRepoOperationCancelled(workspace, {
      operation_id,
      attempt_id: operation.attempt_id,
      hold_reason: observed_cleanup,
      exit_code: marker.exit_code,
      signal: marker.signal,
      log_digest: operation.log_path
        ? fileSha256(operation.log_path, marker.started_at)
        : null,
      finished_at: marker.finished_at
    });
    if (!applied.ok) {
      return;
    }
    try {
      transition.reclaim(workspace, operation_id);
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: operation.deploy_worktree,
        cancelled: true
      });
    } catch (error) {
      log('cancelled verify cleanup failed for %s: %o', operation_id, error);
    }
  }

  /**
   * Terminal settlement from a runner marker, including the master §6.3 step 7
   * post-run readback: a deploy succeeds only when the owned worktree is still
   * at the bound target and clean.
   *
   * @param {string} workspace
   * @param {any} operation
   * @param {string} operation_id
   * @param {{ exit_code: number|null, raw_exit_code?:number|null, signal: string|null, started_at: number, finished_at: number, timed_out?: boolean, cancelled?: boolean, cleanup_unconfirmed?: boolean, final_failure?: boolean, run_failures?: { full: RunFailure, alone: RunFailure }|null }} marker
   * @param {()=>boolean} [stillSelected] - Only used to adopt an observed success. A failed readback grants no automatic retry.
   * @param {boolean} [leave_failure] - Write nothing for a failure: the caller
   * ends the record itself, and it earns no retry and no repair.
   */
  async function settleFromMarker(
    workspace,
    operation,
    operation_id,
    marker,
    stillSelected,
    leave_failure = false
  ) {
    /** @param {Parameters<typeof settleFailure>[3]} failure */
    const fail = async (failure) =>
      leave_failure
        ? 'left'
        : settleFailure(workspace, operation, operation_id, failure);
    if (marker.cancelled && operation.cancel_request) {
      await settleUserCancel(workspace, operation, operation_id, marker);
      return;
    }
    const progress_deploy =
      operation.kind === 'deploy' && operation.timeout_mode === 'progress';
    const ended_early =
      marker.timed_out ||
      marker.exit_code === 124 ||
      marker.exit_code === null ||
      marker.signal;
    // Neither the service's answer nor a retry is safe while part of the
    // script may still be deploying.
    if (
      operation.kind === 'deploy' &&
      ended_early &&
      marker.cleanup_unconfirmed &&
      !scriptGone(
        runner.readLaunchMarker(workspace, operation_id, operation.attempt_id)
      )
    ) {
      holdExecution(
        operation_id,
        operation,
        'cleanup_unconfirmed',
        'group_exit_unconfirmed',
        marker
      );
      return;
    }
    if (ended_early && (await settleFromEffect(operation_id, operation))) {
      return;
    }
    if (
      progress_deploy &&
      marker.exit_code === 124 &&
      !marker.signal &&
      marker.raw_exit_code === 124
    ) {
      const instance =
        operation.retry?.first_failure?.readback_instance ??
        (await pendingReadback(operation, marker));
      if (instance) {
        await fail({
          code: 'timeout',
          exit_code: 124,
          readback_instance: instance,
          started_at: marker.started_at,
          finished_at: marker.finished_at
        });
        return;
      }
    }
    if ((progress_deploy || operation.manual_request) && ended_early) {
      await holdDeployment(
        operation_id,
        operation,
        marker.timed_out || marker.exit_code === 124
          ? 'timeout'
          : 'interrupted',
        marker
      );
      return;
    }
    if (marker.exit_code === 0 && !marker.signal) {
      const aligned =
        operation.kind === 'verify'
          ? await verify_checkout.verify({
              repo: deps.repo,
              path: operation.deploy_worktree,
              target_tree: operation.target_tree
            })
          : typeof operation.target_sha !== 'string'
            ? { ok: false }
            : // A job's readback is EXACT, never covered: the run is only
              // evidence for the tree it was aligned to, so a worktree that
              // moved on during the script invalidates it (UI-i60a §2).
              progress_deploy || operation.manual_request
              ? await progressTargetAligned(operation.target_sha)
              : operation.kind === 'job'
                ? await deploy_worktree.verifyAligned({
                    repo: deps.repo,
                    target_sha: operation.target_sha
                  })
                : typeof deploy_worktree.verifyCovered === 'function'
                  ? await deploy_worktree.verifyCovered({
                      repo: deps.repo,
                      target_sha: operation.target_sha
                    })
                  : await deploy_worktree.verifyAligned({
                      repo: deps.repo,
                      target_sha: operation.target_sha
                    });
      if (stillSelected && (!aligned.ok || !stillSelected())) {
        return;
      }
      if (!aligned.ok) {
        if (progress_deploy || operation.manual_request) {
          holdExecution(
            operation_id,
            operation,
            'deployment_unconfirmed',
            'deployment_readback_failed',
            marker
          );
          return;
        }
        const deploy_code =
          'code' in aligned && aligned.code === 'repo_ops_worktree_unowned'
            ? aligned.code
            : 'deploy_worktree_residue';
        await fail({
          code:
            operation.kind === 'verify'
              ? 'verify_candidate_mismatch'
              : deploy_code,
          exit_code: marker.exit_code,
          signal: marker.signal,
          started_at: marker.started_at,
          finished_at: marker.finished_at
        });
        return;
      }
      const log_digest = operation.log_path
        ? fileSha256(operation.log_path, marker.started_at)
        : null;
      deps.store.settleRepoOperation(workspace, {
        operation_id,
        attempt_id: operation.attempt_id,
        exit_code: marker.exit_code,
        signal: marker.signal,
        log_digest,
        ...(Number.isFinite(marker.finished_at)
          ? { finished_at: Number(marker.finished_at) }
          : {})
      });
      await sweepDescendantCoverage(workspace, operation_id);
      transition.reclaim(workspace, operation_id);
      if (operation.kind === 'verify') {
        await verify_checkout.cleanup({
          repo: deps.repo,
          path: operation.deploy_worktree
        });
      }
      return;
    }
    if (
      !leave_failure &&
      (await holdForSeat(workspace, operation, operation_id, marker))
    ) {
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: operation.deploy_worktree
      });
      return;
    }
    const disposition = await fail({
      code:
        marker.exit_code === 124
          ? 'timeout'
          : conditionWaitExit(operation, marker)
            ? 'condition_wait'
            : 'script_failed',
      exit_code: marker.exit_code,
      signal: marker.signal,
      final_failure: marker.final_failure,
      run_failures: marker.run_failures,
      started_at: marker.started_at,
      finished_at: marker.finished_at
    });
    if (operation.kind === 'verify' && disposition === 'failed') {
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: operation.deploy_worktree
      });
    }
  }

  /**
   * This workspace's per-kind opt-out from the declared repository operations
   * (UI-lsti §2). Read fresh on every decision — the setting is a durable queue
   * field a user can flip between two operations.
   *
   * @returns {{ verify: boolean, deploy: boolean }}
   */
  function optOutOf() {
    const stored = deps.store.snapshot(deps.workspace).repo_ops_opt_out;
    return {
      verify: stored?.verify === true,
      deploy: stored?.deploy === true
    };
  }

  /**
   * @param {any} candidate
   */
  function verifyCandidateMatches(candidate) {
    let candidate_repo = '';
    let coordinator_repo = '';
    const foreign = candidate.foreign || null;
    try {
      candidate_repo = fs.realpathSync(path.resolve(candidate.repo));
      // A pinned foreign PR's candidate is built in ITS checkout from the
      // remote bound to `foreign_repo` (UI-k467 §3.5); a workspace candidate
      // stays bound to this coordinator's repo and `origin`.
      coordinator_repo = fs.realpathSync(
        path.resolve(foreign ? foreign.path : deps.repo)
      );
    } catch {
      return false;
    }
    // A base-only verify (UI-ty6k §3 결정 2) is the pinned base checked out
    // alone: the `final_sha` candidate path with no PR head squashed in.
    const base_only =
      candidate.base_only !== true ||
      (!foreign &&
        typeof candidate.base_sha === 'string' &&
        typeof candidate.head_sha === 'string' &&
        typeof candidate.final_sha === 'string' &&
        candidate.head_sha.toLowerCase() === candidate.base_sha.toLowerCase() &&
        candidate.final_sha.toLowerCase() === candidate.base_sha.toLowerCase());
    return (
      base_only &&
      candidate_repo === coordinator_repo &&
      (foreign
        ? typeof foreign.remote === 'string' &&
          foreign.remote.length > 0 &&
          candidate.origin === foreign.remote &&
          typeof foreign.slug === 'string' &&
          foreign.slug.length > 0
        : candidate.origin === 'origin') &&
      typeof candidate.target_base === 'string' &&
      candidate.target_base.length > 0 &&
      /^[0-9a-f]{40}$/i.test(candidate.base_sha) &&
      /^[0-9a-f]{40}$/i.test(candidate.head_sha) &&
      (candidate.script_path === null ||
        typeof candidate.script_path === 'string') &&
      (candidate.final_sha === undefined ||
        /^[0-9a-f]{40}$/i.test(candidate.final_sha)) &&
      typeof candidate.bead_id === 'string' &&
      candidate.bead_id.length > 0 &&
      (candidate.final_sha !== undefined ||
        Number.isInteger(candidate.pr_number))
    );
  }

  /**
   * @param {any} candidate
   */
  async function ensureVerify(candidate) {
    if (candidate.turn && !(await candidate.turn.current())) {
      return { ok: false, code: 'verify_candidate_mismatch' };
    }
    if (candidate.final_sha === null) {
      candidate = { ...candidate, final_sha: undefined };
    }
    if (!verifyCandidateMatches(candidate)) {
      return { ok: false, code: 'verify_candidate_mismatch' };
    }
    const display_requested_at = now();
    const wait =
      candidate.final_sha === undefined
        ? deps.store.snapshot(deps.workspace).completion_intents[
            candidate.bead_id
          ]?.followup_wait
        : null;
    if (wait?.recheck) {
      const active = activeFollowupRecheck(
        deps.store.snapshot(deps.workspace),
        candidate.bead_id,
        display_requested_at
      );
      if (
        !active ||
        // Only gateNow carries this row's grant. The background PR poller
        // cannot spend a return before the queue has selected its base.
        (active.claim.operation_id === null &&
          candidate.retry_requested_at !== active.authority.granted_at) ||
        candidate.foreign ||
        candidate.pr_url !== active.authority.reverify.pr_url ||
        candidate.pr_number !== active.claim.pr_number ||
        active.claim.repo_id !== deps.repo ||
        candidate.head_sha !== active.authority.requested_head_sha ||
        candidate.base_sha !== active.authority.reverify_base_sha ||
        candidate.target_base !== active.authority.target_base ||
        candidate.script_path !== active.authority.reverify.script_path
      ) {
        return { ok: false, code: 'followup_recheck_stopped' };
      }
      // A return can adopt its own operation, never a human retry successor.
      candidate = {
        ...candidate,
        followup_authority_id: active.authority.id,
        retry_requested_at: undefined,
        retry_chain: false,
        receipt_operation_id: undefined
      };
    }
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      return await ensureVerifyLocked({ ...candidate, display_requested_at });
    } finally {
      release();
    }
  }

  /**
   * Bind a click to one isolated base checkout. Replays keep the first
   * binding even if the remote tip has since moved.
   *
   * @param {string} request_id
   * @param {string} [force_request] - The forced request it answers.
   * @returns {Promise<{ok:boolean,operation_id?:string,reason?:string}>}
   */
  async function requestManualVerify(request_id, force_request) {
    if (
      typeof request_id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(request_id)
    ) {
      return { ok: false, reason: 'invalid_verify_request' };
    }
    const operation_id = manualVerifyOperationId(deps.repo, request_id);
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      const existing = () =>
        deps.store.snapshot(deps.workspace).repo_operations[operation_id];
      if (existing()) {
        return { ok: true, operation_id };
      }
      const resolved = await deps.resolveBase?.({ force: true });
      if (
        !resolved?.ok ||
        !resolved.base ||
        !/^[0-9a-f]{40}$/i.test(resolved.base_oid) ||
        deps.manualOperationAllowed?.() === false
      ) {
        return { ok: false, reason: 'target_unresolved' };
      }
      const sha = resolved.base_oid.toLowerCase();
      const result = await ensureVerifyLocked(
        {
          repo: deps.repo,
          origin: resolved.remote,
          target_base: resolved.base,
          base_sha: sha,
          head_sha: sha,
          final_sha: sha,
          base_only: true,
          bead_id: 'manual',
          force_request
        },
        operation_id
      );
      return existing()
        ? { ok: true, operation_id }
        : { ok: false, reason: result.code || 'verify_not_declared' };
    } finally {
      release();
    }
  }

  /**
   * @param {any} candidate
   * @param {string} [manual_id] - Only a server-resolved settings request supplies this.
   */
  async function ensureVerifyLocked(candidate, manual_id) {
    const foreign = candidate.foreign || null;
    // The repository the candidate, its policy and its script blob come from:
    // the pinned target for a foreign PR, this workspace's repo otherwise.
    const op_repo = foreign ? candidate.repo : deps.repo;
    /** @type {any} */
    const policy = await resolveEffective({
      repo: op_repo,
      previous_sha: candidate.base_sha,
      target_sha: candidate.final_sha || candidate.head_sha,
      kind: 'verify',
      gitRun: deps.gitRun
    });
    if (!policy.policy || !policy.target) {
      return policy;
    }
    // The workspace opt-out speaks for this workspace's own `[verify]`; a
    // foreign target's declaration is the target's (UI-k467 §3.5). It stops
    // what starts by itself, not a run a person asked for.
    const asked_for = !!manual_id || !!candidate.forced_run;
    if (!asked_for && !foreign && optOutOf().verify) {
      return { ok: true, inert: true, opted_out: true };
    }
    const declaration = policy.policy.verify;
    if (!declaration) {
      return { ok: true, inert: true };
    }
    if (
      declaration.identity_invalid ||
      declaration.object_type !== 'blob' ||
      (!manual_id && candidate.script_path !== declaration.script) ||
      policy.policy.base !== candidate.target_base
    ) {
      return { ok: false, code: 'verify_candidate_mismatch' };
    }
    /** @type {string|null} */
    let candidate_root = null;
    if (foreign) {
      candidate_root = await foreignCandidateRoot(op_repo, deps.gitRun);
      if (candidate_root === null) {
        return { ok: false, code: 'verify_candidate_materialize_failed' };
      }
      // Restart recovery: a candidate a crash left under the Worker-owned
      // directory, with no live operation behind it, goes first.
      await sweepForeignCandidatesLocked(op_repo);
    }
    const materialized = await verify_checkout.materialize({
      repo: op_repo,
      origin: candidate.origin,
      target_base: candidate.target_base,
      base_sha: candidate.base_sha,
      head_sha: candidate.head_sha,
      pr_number: candidate.pr_number,
      final_sha: candidate.final_sha,
      ...(candidate_root !== null
        ? { candidate_root, owner: deps.workspace }
        : {})
    });
    if (
      !materialized.ok ||
      typeof materialized.path !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(materialized.tree_sha)
    ) {
      return {
        ok: false,
        code: materialized.code || 'verify_candidate_mismatch',
        ...(materialized.failure_class
          ? { failure_class: materialized.failure_class }
          : {})
      };
    }
    // materialize는 await다 — 그 사이 사용자가 opt-out을 켰다면 작업을 사전기록
    // 하기 전에 멈춘다. opt-out은 "새 작업을 만들지 않는다"는 뜻이므로 판정은
    // 진입 시점이 아니라 생성 직전 값이 소유한다. 이미 만든 checkout은 되돌린다.
    const queue = deps.store.snapshot(deps.workspace);
    const stopped =
      !candidate.forced_run &&
      candidate.final_sha === undefined &&
      ((candidate.followup_authority_id &&
        activeFollowupRecheck(queue, candidate.bead_id, now())?.authority.id !==
          candidate.followup_authority_id) ||
        queue.completion_intents[candidate.bead_id]?.followup_wait?.recheck
          ?.authority_id !== candidate.followup_authority_id);
    if (
      stopped ||
      (manual_id
        ? deps.manualOperationAllowed?.() === false
        : !asked_for && !foreign && optOutOf().verify)
    ) {
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: materialized.path
      });
      return stopped
        ? { ok: false, code: 'followup_recheck_stopped' }
        : manual_id
          ? { ok: false, code: 'target_unresolved' }
          : { ok: true, inert: true, opted_out: true };
    }
    const verify_identity = {
      ...(!manual_id &&
      !foreign &&
      !candidate.base_only &&
      queue.completion_intents[candidate.bead_id]?.worker_decision
        ? { worker_stage: candidate.final_sha ? 'post_merge' : 'pre_merge' }
        : {}),
      effective_base_sha: candidate.base_sha,
      target_base: candidate.target_base,
      target_tree: materialized.tree_sha,
      script_object_type: declaration.object_type,
      script_mode: declaration.mode,
      script_blob_sha: declaration.blob_sha,
      foreign_repo: foreign ? foreign.slug : null,
      foreign_head_sha: foreign ? candidate.head_sha : null,
      base_only: candidate.base_only === true
    };
    let operation_id = manual_id ?? verifyOperationId(verify_identity);
    const forced_run = candidate.forced_run ?? null;
    const force_request = forced_run?.request_id ?? candidate.force_request;
    const forced_id = forcedRunOf(queue, force_request, 'verify');
    if (forced_id) {
      await verify_checkout.cleanup({
        repo: op_repo,
        path: materialized.path
      });
      return {
        ok: true,
        operation_id: forced_id,
        adopted: true,
        timeout_ms: declaration.timeout_ms
      };
    }
    // A verify identity is pinned by base, tree and script, so a failed record
    // would be adopted forever. Its current state is the end of the retry
    // chain. Real failures require the original retry authority. A rejected
    // admission may resume only after a new fence on the same request.
    /** @type {string|null} */
    let retry_of = null;
    if (forced_run) {
      // A person asked for one more run of this candidate, whatever the last
      // one said.
      retry_of = currentTipOf(forced_run.from_operation_id);
      operation_id = verifyOperationId({ ...verify_identity, retry_of });
    } else if ((!foreign || candidate.turn) && !manual_id) {
      const operations =
        deps.store.snapshot(deps.workspace).repo_operations || {};
      const original = operations[operation_id];
      if (
        original?.state === 'failed' ||
        original?.state === 'cancelled' ||
        borrowsPatchedSuccess(original, candidate.bead_id)
      ) {
        const tip_id = retryTipOf(operations, operation_id);
        const tip = operations[tip_id];
        const stage = candidate.final_sha ? 'post_merge' : 'pre_merge';
        const reserved =
          progressGrant(queue, candidate.bead_id, tip_id, stage) &&
          tip.target_sha === (candidate.final_sha || candidate.head_sha) &&
          (candidate.final_sha
            ? candidate.retry_chain === true
            : queue.merge_queue.find(
                (entry) => entry.bead_id === candidate.bead_id
              )?.authority?.granted_at === candidate.retry_requested_at);
        const progress_basis = queue.merge_queue.find(
          (entry) => entry.bead_id === candidate.bead_id
        )?.authority?.reverify?.related_sha256;
        if (
          borrowsPatchedSuccess(tip, candidate.bead_id) ||
          (!forcedPast(tip, candidate.bead_id, candidate.final_sha) &&
            (tip.state === 'failed' ||
              (tip.state === 'cancelled' &&
                candidate.automatic_retry !== true)) &&
            ((tip.state === 'failed' &&
              tip.failure?.code === 'landing_read_failed' &&
              tip.verify_turn_required &&
              !tip.cancel_request &&
              candidate.turn?.canResume(tip_id)) ||
              (!foreign &&
                ((candidate.retry_chain === true &&
                  (candidate.retry_authorized === true ||
                    (candidate.direct_merge === true &&
                      !!candidate.final_sha &&
                      tip.verify_stage === 'pre_merge' &&
                      tip.verify_head_shas.includes(candidate.head_sha) &&
                      tip.subjects.some(
                        (subject) =>
                          subject.bead_id === candidate.bead_id &&
                          subject.merged_sha === candidate.head_sha
                      )))) ||
                  reserved ||
                  (!progress_basis &&
                    !(
                      heldForSeat(tip) &&
                      reverifyAuthority(queue, candidate.bead_id)
                    ) &&
                    failedBeforeRequest(tip, candidate.retry_requested_at))))))
        ) {
          retry_of = tip_id;
          operation_id = verifyOperationId({
            ...verify_identity,
            retry_of: tip_id
          });
        } else {
          operation_id = tip_id;
        }
      }
    }
    const { repo_operations } = deps.store.snapshot(deps.workspace);
    // A held check opens only for the person whose retry this is. Until that
    // retry has run, a rerun the host asked for still acts on it.
    /** @type {string|undefined} */
    let resubmit_id;
    if (retry_of !== null) {
      const retried = repo_operations[retry_of];
      resubmit_id = heldForSeat(retried)
        ? seatAnswer(retry_of, candidate.retry_requested_at)
        : retried?.resubmit_id;
    } else if (
      !manual_id &&
      !foreign &&
      candidate.final_sha === undefined &&
      candidate.base_only !== true &&
      candidate.automatic_retry !== true &&
      !reverifyAuthority(queue, candidate.bead_id)
    ) {
      resubmit_id = movedSeatAnswer(repo_operations, candidate);
    }
    const existing_before = repo_operations[operation_id] || null;
    const pr_verification =
      existing_before?.target_sha &&
      existing_before.target_sha !== existing_before.verify_head_sha
        ? null
        : describePrVerification(
            deps.store.snapshot(deps.workspace).repo_operations,
            candidate,
            operation_id,
            {
              tree_sha: materialized.tree_sha,
              script_blob_sha: declaration.blob_sha,
              script_mode: declaration.mode
            },
            retry_of !== null
          );
    if (foreign && candidate_root !== null && !existing_before) {
      // The candidate settles at `<common git dir>/bdui-verify/<operation-id>`
      // (contract `verify.worktree`); the id needs the candidate tree, so the
      // worktree is moved there once the id is known.
      const placed =
        typeof verify_checkout.relocate === 'function'
          ? await verify_checkout.relocate({
              repo: op_repo,
              from: materialized.path,
              to: path.join(candidate_root, operation_id),
              owner: deps.workspace
            })
          : { ok: false };
      if (!placed.ok) {
        await verify_checkout.cleanup({
          repo: op_repo,
          path: materialized.path
        });
        return { ok: false, code: 'verify_candidate_materialize_failed' };
      }
      materialized.path = placed.path;
    }
    const inherited = candidate.receipt_operation_id
      ? deps.store.snapshot(deps.workspace).repo_operations[
          candidate.receipt_operation_id
        ]
      : null;
    if (
      inherited &&
      !queue.completion_intents[candidate.bead_id]?.worker_decision &&
      inherited.kind === 'verify' &&
      inherited.source !== 'manual' &&
      provenSuccess(inherited) &&
      inherited.effective_base_sha === candidate.base_sha.toLowerCase() &&
      inherited.verify_head_shas.includes(candidate.head_sha.toLowerCase()) &&
      inherited.target_tree === materialized.tree_sha.toLowerCase() &&
      inherited.script_object_type === declaration.object_type &&
      inherited.script_mode === declaration.mode &&
      inherited.script_blob_sha === declaration.blob_sha
    ) {
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: materialized.path
      });
      return {
        ok: true,
        operation_id: candidate.receipt_operation_id,
        adopted: true,
        inherited: true
      };
    }
    const waiting =
      !existing_before &&
      operationBlocked(
        deps.store.snapshot(deps.workspace),
        null,
        op_repo,
        force_request !== undefined
      );
    const pre_merge =
      candidate.final_sha === undefined || candidate.base_only === true;
    const unstarted =
      existing_before?.verify_turn_required &&
      existing_before.state === 'queued' &&
      existing_before.verify_wait_attempt_id === existing_before.attempt_id;
    if (candidate.turn && (!existing_before || unstarted)) {
      const { token } = candidate.turn;
      const previous = unstarted ? operationTurn(operation_id).record : null;
      if (
        !token ||
        (unstarted &&
          (!previous ||
            previous.token.owner !== token.owner ||
            previous.token.request_id !== token.request_id ||
            previous.token.candidate !== token.candidate ||
            previous.token.fence > token.fence ||
            previous.tree !== materialized.tree_sha ||
            previous.checkout !== existing_before?.deploy_worktree)) ||
        token.base_sha !== candidate.base_sha ||
        token.head_sha !== candidate.head_sha ||
        token.branch !== candidate.target_base ||
        token.worktree !== op_repo ||
        token.bead_id !== candidate.bead_id
      ) {
        await verify_checkout.cleanup({
          repo: op_repo,
          path: materialized.path
        });
        return { ok: false, code: 'verify_candidate_mismatch' };
      }
      operationTurn(operation_id, {
        token,
        ...(candidate.turn.priority ? { priority_required: true } : {}),
        tree: materialized.tree_sha,
        checkout: previous?.checkout ?? materialized.path
      });
    }
    const prerecord = deps.store.ensureRepoOperation(deps.workspace, {
      operation_id,
      // A foreign verify is recorded under the TARGET checkout, so the
      // workspace's deploy serialization never waits on it and its retry
      // re-reads the target's policy (UI-k467 §3.5).
      repo_id: op_repo,
      kind: 'verify',
      ...(manual_id ? { source: /** @type {const} */ ('manual') } : {}),
      subjects: [
        {
          bead_id: candidate.bead_id,
          merged_sha: candidate.final_sha || candidate.head_sha
        }
      ],
      effective_base_sha: candidate.base_sha,
      target_base: candidate.target_base,
      target_sha: candidate.final_sha || candidate.head_sha,
      timeout_ms: declaration.timeout_ms,
      verify_stage: pre_merge ? 'pre_merge' : 'post_merge',
      ...(candidate.turn ? { verify_turn_required: true } : {}),
      timeout_mode: declaration.timeout_mode,
      // Keep the initial launch claimable if the PR is shelved while the
      // script is being prepared, even when the repository was idle.
      ...(waiting || pr_verification
        ? { verify_wait_timeout_ms: declaration.timeout_ms }
        : {}),
      target_tree: materialized.tree_sha,
      verify_head_sha: candidate.head_sha,
      deploy_worktree: materialized.path,
      script_object_type: declaration.object_type,
      script_path: declaration.script,
      script_mode: declaration.mode,
      script_blob_sha: declaration.blob_sha,
      ...(pr_verification
        ? {
            pr_verification: {
              bead_id: candidate.bead_id,
              binding: pr_verification
            }
          }
        : {}),
      ...(retry_of !== null ? { retry_of } : {}),
      ...(resubmit_id ? { resubmit_id } : {}),
      ...(force_request ? { force_request } : {}),
      ...(candidate.base_only === true
        ? { target: /** @type {const} */ ('base_only') }
        : {})
    });
    if (!prerecord.ok) {
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: materialized.path
      });
      return { ok: false, code: 'repo_operation_prerecord_failed' };
    }
    const operation = prerecord.queue.repo_operations[operation_id];
    if (existing_before) {
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: materialized.path
      });
      return { ok: true, operation_id, adopted: true };
    }
    if (operation.state !== 'queued') {
      await verify_checkout.cleanup({
        repo: deps.repo,
        path: materialized.path
      });
      return { ok: true, operation_id, adopted: true };
    }
    if (retry_of !== null) {
      recordRetrySuccessor(retry_of, operation_id, candidate.on_retry_recorded);
    }
    if (waiting) {
      return {
        ok: true,
        queued: true,
        operation_id,
        timeout_ms: declaration.timeout_ms
      };
    }
    return launchInitialVerify(
      operation_id,
      operation,
      declaration.timeout_ms,
      false
    );
  }

  /**
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {number} timeout_ms
   * @param {boolean} [recheck_checkout]
   */
  async function launchInitialVerify(
    operation_id,
    operation,
    timeout_ms,
    recheck_checkout = true
  ) {
    const { workspace } = deps;
    const {
      repo_id: repo,
      deploy_worktree: cwd,
      target_sha,
      target_tree
    } = operation;
    const waiting = operation.verify_wait_timeout_ms !== undefined;
    if (
      !cwd ||
      !target_sha ||
      !target_tree ||
      (recheck_checkout &&
        !(
          await verify_checkout.verify({
            repo,
            path: cwd,
            target_tree
          })
        ).ok)
    ) {
      await settleFailure(workspace, operation, operation_id, {
        code: 'verify_candidate_mismatch'
      });
      return { ok: false, code: 'verify_candidate_mismatch', operation_id };
    }
    const script = await transition.materialize({
      workspace,
      repo,
      operation_id,
      blob_sha: operation.script_blob_sha,
      mode: operation.script_mode
    });
    if (!script.ok || typeof script.path !== 'string') {
      await settleFailure(workspace, operation, operation_id, {
        code: 'verify_script_materialize_failed'
      });
      await verify_checkout.cleanup({ repo, path: cwd });
      return {
        ok: false,
        code: 'verify_script_materialize_failed',
        operation_id
      };
    }
    if (
      (waiting &&
        operationBlocked(deps.store.snapshot(workspace), operation_id)) ||
      !deps.store.claimRepoOperationLaunch(workspace, {
        operation_id,
        attempt_id: operation.attempt_id
      }).ok
    ) {
      return { ok: true, queued: true, operation_id, timeout_ms };
    }
    const result = await spawnRecorded(workspace, operation_id, operation, {
      script_path: script.path,
      cwd,
      target_sha,
      target_tree,
      deploy_worktree: cwd,
      timeout_ms
    });
    if (
      !result.ok &&
      result.code !== 'repo_operation_start_record_failed' &&
      result.code !== 'cleanup_unconfirmed'
    ) {
      await verify_checkout.cleanup({ repo, path: cwd });
    }
    return result;
  }

  /**
   * Mark the failed tip a person's cleanup retry replaced, then tell the
   * caller — synchronously, before anything launches — that the successor is
   * durable (UI-btsr §3.3). The caller drops the row's stop record there, so a
   * restart from this point on (beads-ui deploys itself by restarting) finds
   * an in-progress row that boot resume continues, never a stale stop that
   * hides a run already under way.
   *
   * The drawer and the card read a superseded failure as no longer the
   * current one; a tip a covering success already superseded keeps that link,
   * and the chain is still followed by `retry_of`.
   *
   * @param {string} retry_of
   * @param {string} successor_id
   * @param {unknown} onRecorded
   */
  function recordRetrySuccessor(retry_of, successor_id, onRecorded) {
    deps.store.supersedeRepoOperation(deps.workspace, {
      operation_id: retry_of,
      successor_id
    });
    if (typeof onRecorded === 'function') {
      onRecorded();
    }
  }

  /**
   * Re-read both remote inputs after preparation, including a queued launch
   * or script retry recovered by another Worker process.
   *
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   */
  async function followupLaunchAllowed(operation_id, operation) {
    const id = operation.subjects[0]?.bead_id;
    const current = () =>
      activeFollowupRecheck(deps.store.snapshot(deps.workspace), id, now());
    const active = current();
    if (
      !active ||
      active.claim.operation_id !== operation_id ||
      active.authority.id !== operation.followup_authority_id ||
      operation.repo_id !== deps.repo ||
      operation.repo_id !== active.claim.repo_id ||
      operation.target_sha !== active.authority.requested_head_sha ||
      operation.effective_base_sha !== active.authority.reverify_base_sha ||
      operation.target_base !== active.authority.target_base ||
      operation.script_blob_sha !== active.authority.reverify.script_blob_sha ||
      operation.script_path !== active.authority.reverify.script_path ||
      operation.script_mode !== '100755' ||
      operation.script_object_type !== 'blob'
    ) {
      return false;
    }
    try {
      const gh = deps.gh ?? createGh({ git_run: deps.gitRun });
      const [base, pr] = await Promise.all([
        deps.resolveBase?.({ force: true }),
        gh.prDetail(deps.repo, active.claim.pr_number, true)
      ]);
      const duplicate = active.claim.duplicate;
      if (
        duplicate &&
        !(await duplicateStillUntouched(
          deps.readDeployIssue,
          deps.store.snapshot(deps.workspace),
          id,
          duplicate,
          active.authority.reverify.operation_id,
          deps.repo
        ))
      ) {
        return false;
      }
      const latest = deps.store.snapshot(deps.workspace).repo_operations[
        operation_id
      ];
      return (
        latest?.attempt_id === operation.attempt_id &&
        latest.state === operation.state &&
        !latest.cancel_request &&
        !latest.execution_hold &&
        !deps.store.followupBlocked(deps.workspace, id, duplicate) &&
        base?.ok === true &&
        base.base === operation.target_base &&
        base.base_oid === operation.effective_base_sha &&
        pr.state === 'ok' &&
        pr.data.state === 'OPEN' &&
        pr.data.url === active.authority.reverify.pr_url &&
        pr.data.is_cross_repository === false &&
        pr.data.number === active.claim.pr_number &&
        pr.data.head_sha === operation.target_sha &&
        pr.data.base_ref === operation.target_base &&
        current()?.authority.id === active.authority.id
      );
    } catch {
      return false;
    }
  }

  /**
   * The script acquires the same lock. Release after the durable claim, before
   * spawn, or from the caller's finally when preparation stops earlier.
   *
   * @param {{release:()=>Promise<void>}} lock
   */
  function deployRelease(lock) {
    let released = false;
    return async () => {
      if (!released) {
        released = true;
        await lock.release();
      }
    };
  }

  /**
   * Consume retry eligibility immediately before the runner spawn, then bind
   * the new process to the same operation attempt. A spawn refusal settles the
   * preserved first failure because the durable key is already consumed.
   *
   * @param {string} workspace
   * @param {string} operation_id
   * @param {any} operation
   * @param {{ script_path: string, cwd: string, target_sha: string, timeout_ms: number, target_tree?: string, deploy_worktree?: string, retry?: boolean, releaseDeploy?:()=>Promise<void> }} input
   */
  async function spawnRecorded(workspace, operation_id, operation, input) {
    let verification_turn;
    if (operation.kind === 'verify' && operation.retry_of) {
      const queue = deps.store.snapshot(workspace);
      const id = operation.subjects[0]?.bead_id;
      const grant = queue.completion_intents[id]?.verification_progress?.find(
        (row) => row.operation_id === operation.retry_of
      );
      if (
        grant &&
        !progressGrant(queue, id, operation.retry_of, operation.verify_stage)
      ) {
        await settleFailure(workspace, operation, operation_id, {
          code: 'worker_progress_unconfirmed'
        });
        return { ok: false, code: 'worker_progress_unconfirmed', operation_id };
      }
    }
    if (operation.kind === 'verify' && operation.verify_stage === 'pre_merge') {
      try {
        verification_turn = await operationContext(operation_id, {
          ...operation,
          deploy_worktree: input.cwd,
          target_sha: input.target_sha
        });
      } catch (error) {
        const code =
          error instanceof LandingIssue
            ? error.code
            : 'landing_turn_unconfirmed';
        if (input.retry) {
          await settleConsumedRetry(workspace, {
            operation_id,
            blocked_reason: code
          });
        } else {
          await settleFailure(workspace, operation, operation_id, { code });
        }
        return { ok: false, code, operation_id };
      }
    }
    if (
      operation.followup_authority_id &&
      !(await followupLaunchAllowed(operation_id, operation))
    ) {
      const code = 'followup_recheck_stopped';
      if (input.retry) {
        await settleConsumedRetry(workspace, {
          operation_id,
          blocked_reason: code
        });
      } else {
        await settleFailure(workspace, operation, operation_id, { code });
      }
      return { ok: false, code, operation_id };
    }
    const readback_retry =
      input.retry &&
      operation.kind === 'deploy' &&
      operation.timeout_mode === 'progress' &&
      operation.retry?.first_failure?.code === 'timeout';
    const instance =
      readback_retry && operation.retry.first_failure.readback_instance;
    if (
      readback_retry &&
      (!instance || instance !== deps.runtime_identity?.instance_id)
    ) {
      await settleConsumedRetry(workspace, {
        operation_id,
        blocked_reason: 'readback_instance_changed'
      });
      return { ok: false, code: 'readback_instance_changed', operation_id };
    }
    if (input.retry === true) {
      const consumed_key = scriptRetryConsumptionKey(operation);
      if (!consumed_key) {
        await settleConsumedRetry(workspace, {
          operation_id,
          blocked_reason: 'retry_identity_missing'
        });
        return { ok: false, code: 'repo_operation_retry_identity_missing' };
      }
      const consumed = deps.store.consumeRepoOperationRetry(workspace, {
        operation_id,
        attempt_id: operation.attempt_id,
        consumed_key
      });
      if (!consumed.ok) {
        return { ok: false, code: 'repo_operation_retry_consume_failed' };
      }
    }
    if (input.releaseDeploy) {
      await input.releaseDeploy();
    }
    const deploy_request_id =
      operation.kind === 'deploy' && has_pressure
        ? operation.manual_request
          ? deps.store
              .snapshot(workspace)
              .manual_deploy_requests.find(
                (request) => request.operation_id === operation.manual_request
              )?.request_id
          : operation_id
        : undefined;
    /** @type {any} */
    let started;
    try {
      if (
        operation.kind === 'verify' &&
        operation.source === 'manual' &&
        !verification_turn &&
        !input.retry
      ) {
        try {
          saveManualVerification(
            os.homedir(),
            operation_id,
            operation,
            deps.store.snapshot(workspace).repo_operations
          );
        } catch {
          // Evidence can raise priority only. The host still checks ownership.
          console.warn(
            'verification-resources: manual priority evidence unavailable'
          );
        }
      }
      started = await runner.start({
        workspace,
        operation_id,
        ...(operation.kind === 'verify'
          ? { effective_base_sha: operation.effective_base_sha }
          : {}),
        ...(verification_turn ? { verification_turn } : {}),
        ...(deploy_request_id ? { deploy_request_id } : {}),
        attempt_id: operation.attempt_id,
        ...(operation.subjects?.length === 1 &&
        operation.subjects[0].bead_id !== 'manual'
          ? { bead_id: operation.subjects[0].bead_id }
          : {}),
        retry: input.retry === true,
        script_path: input.script_path,
        ...(instance ? { readback_instance: instance } : {}),
        cwd: input.cwd,
        target_sha: input.target_sha,
        target_base: operation.target_base,
        repo: operation.repo_id,
        kind: operation.kind,
        timeout_mode: operation.timeout_mode ?? 'total',
        timeout_ms: operation.timeout_ms ?? input.timeout_ms
      });
    } catch {
      if (input.retry === true) {
        await settleConsumedRetry(workspace, {
          operation_id
        });
      }
      throw new Error('repo_operation_spawn_failed');
    }
    if (!started.ok || !started.process_identity) {
      if (
        operation.timeout_mode === 'progress' &&
        started.code === 'repo_operation_identity_failed'
      ) {
        holdExecution(
          operation_id,
          operation,
          'cleanup_unconfirmed',
          started.code
        );
        return { ok: false, code: 'cleanup_unconfirmed', operation_id };
      }
      if (input.retry === true) {
        await settleConsumedRetry(workspace, {
          operation_id
        });
      } else {
        await settleFailure(workspace, operation, operation_id, {
          code: started.code || 'repo_operation_spawn_failed'
        });
      }
      return { ok: false, code: started.code, operation_id };
    }
    const running = deps.store.startRepoOperation(workspace, {
      operation_id,
      attempt_id: operation.attempt_id,
      process_identity: started.process_identity,
      log_path: started.log_path,
      target_sha: input.target_sha,
      ...(typeof input.target_tree === 'string'
        ? { target_tree: input.target_tree }
        : {}),
      ...(typeof input.deploy_worktree === 'string'
        ? { deploy_worktree: input.deploy_worktree }
        : {})
    });
    return running.ok
      ? { ok: true, operation_id, timeout_ms: input.timeout_ms }
      : { ok: false, code: 'repo_operation_start_record_failed', operation_id };
  }

  /**
   * A wake only re-enters reconciliation. It never owns the turn or the
   * script. Sleeping here would keep both cancellation and fresh work out.
   *
   * @param {import('./queue-store.js').RepoOperation | import('./queue-store.js').ManualDeployRequest} row
   */
  function beforePressureCheck(row) {
    const wait = row.resource_wait;
    if (
      has_pressure &&
      wait &&
      wait.wait_started_ms <= now() &&
      now() < wait.next_check_ms
    ) {
      deps.schedulePressure?.(wait.next_check_ms);
      return true;
    }
    return false;
  }

  /**
   * @param {string} id
   * @param {import('./queue-store.js').RepoOperation | import('./queue-store.js').ManualDeployRequest} row
   * @param {string} [cover_target] - An automatic delivery can already be on disk.
   */
  async function deferDeployment(id, row, cover_target) {
    if (!has_pressure || row.pressure_wait_ms !== undefined) {
      return false;
    }
    if (beforePressureCheck(row)) {
      return true;
    }
    const { store, workspace } = deps;
    const prior = row.resource_wait;
    let reason = 'pressure_unavailable';
    try {
      // A prior deployment may already cover this request. This unlocked
      // read only skips the delay. The locked check still owns the outcome.
      if (cover_target && (!prior || prior.wait_deadline_ms > now())) {
        const state = await deploy_worktree.readState({ repo: deps.repo });
        if (
          state.ok &&
          state.clean &&
          state.head &&
          (state.head === cover_target ||
            (await isCoveredByDescendant(cover_target, state.head)))
        ) {
          return false;
        }
      }
      const remaining = prior ? prior.wait_deadline_ms - now() : WAIT_LIMIT_MS;
      if (remaining <= 0) {
        reason = 'limit';
      }
      const result =
        remaining > 0 && remaining <= WAIT_LIMIT_MS
          ? await (deps.readPressure?.() ??
              readPressure(undefined, Math.min(1000, remaining)))
          : null;
      if (result?.state === 'unknown') {
        log('deployment pressure evidence unavailable');
      }
      if (result?.state === 'recovered' || result?.state === 'inactive') {
        reason = result.reason;
      }
      if (
        result?.state === 'overloaded' ||
        (prior && result?.state === 'intermediate')
      ) {
        const at = now();
        const wait_started_ms = prior?.wait_started_ms ?? at;
        const wait_deadline_ms = wait_started_ms + WAIT_LIMIT_MS;
        if (operationBlocked(store.snapshot(workspace), id)) {
          return true;
        }
        if (at < wait_deadline_ms) {
          const next_check_ms = Math.min(at + 5000, wait_deadline_ms);
          const saved = store.setDeployPressureWait(workspace, id, {
            wait_started_ms,
            wait_deadline_ms,
            next_check_ms,
            wait_reason: result.reason
          });
          if (saved.ok) {
            deps.schedulePressure?.(next_check_ms);
            return true;
          }
          log('deployment pressure wait was not saved');
        }
      }
    } catch {
      log('deployment pressure check unavailable');
    }
    if (prior) {
      try {
        store.setDeployPressureWait(workspace, id, null, now(), reason);
      } catch {
        log('deployment pressure release was not saved');
      }
    }
    return false;
  }

  /**
   * Bind, check monotonic deploy evidence, and align while holding the shared
   * cross-process lock. The caller already holds the in-process repo-operation
   * lock, so the only nesting direction is in-process then cross-process.
   *
   * @param {string} workspace
   * @param {string} operation_id
   * @param {{ declaration: any, target_sha: string, retry?: boolean, manual?: boolean, retry_successor?: boolean }} plan
   */
  async function launchRecorded(workspace, operation_id, plan) {
    const operation =
      deps.store.snapshot(workspace).repo_operations[operation_id];
    if (
      !operation ||
      (operation.state !== 'queued' && operation.state !== 'retry_pending')
    ) {
      return { ok: true, operation_id, adopted: true };
    }
    if (has_pressure) {
      const eligible = () =>
        !operationBlocked(deps.store.snapshot(workspace), operation_id) &&
        (operation.manual_request || !optOutOf().deploy);
      if (
        !eligible() ||
        (!plan.retry &&
          (await deferDeployment(
            operation_id,
            operation,
            plan.manual || plan.retry_successor ? undefined : plan.target_sha
          ))) ||
        !eligible()
      ) {
        return { ok: true, queued: true, operation_id };
      }
      if (
        operation.auto_proceed &&
        !plan.retry &&
        (operation.resource_wait || operation.pressure_wait_ms !== undefined)
      ) {
        const refusal = await autoProceedLaunchRefusal(
          plan.target_sha,
          plan.target_sha,
          operation_id
        );
        if (refusal === 'repo_operation_busy') {
          return { ok: true, queued: true, operation_id };
        }
        if (refusal) {
          await settleFailure(workspace, operation, operation_id, {
            code: refusal
          });
          return { ok: false, code: refusal, operation_id };
        }
      }
    }
    const acquired = await deployLock({
      repo: deps.repo,
      timeout_ms: plan.declaration.timeout_ms,
      nonblocking: true
    });
    if (!acquired.ok) {
      if (acquired.code === 'deploy_lock_busy') {
        return { ok: true, queued: true, operation_id };
      }
      await settleFailure(workspace, operation, operation_id, {
        code: acquired.code
      });
      return { ok: false, code: acquired.code, operation_id };
    }
    const releaseDeploy = deployRelease(acquired);
    try {
      if (operationBlocked(deps.store.snapshot(workspace), operation_id)) {
        return { ok: true, queued: true, operation_id };
      }
      // The pass that reserved this retry may have found the lock busy or the
      // query failing. Ask once more under this lock before running again.
      if (
        plan.retry === true &&
        (await settleFromEffect(operation_id, operation, {
          lock_held: true,
          force: true
        }))
      ) {
        return { ok: true, operation_id, terminal: true };
      }
      // A retry re-binds for real: the contract lets a target that moved while
      // the first attempt failed supersede this record (§3.2), and that verdict
      // needs the remote. A FIRST attempt is different — its caller pinned the
      // target from a fetch that already happened, everything below runs on
      // `plan.target_sha` rather than on what a rebind resolves, and re-fetching
      // it only lets a transient network failure kill a deploy whose target is
      // already in this repository. Monotonicity is judged below against the
      // deploy worktree HEAD, never against the store's last success. A target
      // this repository cannot resolve still needs the remote.
      const present =
        plan.retry === true
          ? { code: 1, stdout: '', stderr: '' }
          : await deps.gitRun(
              [
                'rev-parse',
                '--verify',
                '--quiet',
                `${plan.target_sha}^{commit}`
              ],
              { cwd: deps.repo }
            );
      /** @type {{ ok: boolean, code?: string, target_sha?: string, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number }} */
      const rebound =
        present.code === 0
          ? bindPinnedTarget(plan.target_sha)
          : await deploy_worktree.bindTarget({
              repo: deps.repo,
              base: operation.target_base
            });
      if (!rebound.ok || typeof rebound.target_sha !== 'string') {
        const code = rebound.code || 'repo_ops_target_unresolved';
        if (plan.retry === true) {
          await settleConsumedRetry(workspace, {
            operation_id,
            blocked_reason: code
          });
        } else {
          await settleFailure(workspace, operation, operation_id, {
            code,
            fetch_failure: rebound.fetch_failure,
            elapsed_ms: rebound.elapsed_ms
          });
        }
        return {
          ok: false,
          code,
          operation_id,
          ...(rebound.fetch_failure
            ? {
                fetch_failure: rebound.fetch_failure
              }
            : {}),
          ...(Number.isFinite(rebound.elapsed_ms)
            ? { elapsed_ms: rebound.elapsed_ms }
            : {})
        };
      }

      const state =
        typeof deploy_worktree.readState === 'function'
          ? await deploy_worktree.readState({ repo: deps.repo })
          : { ok: true, head: null, clean: true };
      if (
        !state.ok &&
        'code' in state &&
        state.code === 'repo_ops_worktree_unowned'
      ) {
        const code = 'repo_ops_worktree_unowned';
        if (plan.retry === true) {
          await settleConsumedRetry(workspace, {
            operation_id,
            blocked_reason: code
          });
        } else {
          await settleFailure(workspace, operation, operation_id, { code });
        }
        return { ok: false, code, operation_id };
      }
      if (state.ok && state.clean === true && typeof state.head === 'string') {
        const target_status =
          state.head === plan.target_sha
            ? 'ancestor'
            : await ancestryStatus(plan.target_sha, state.head);
        // A worktree HEAD that already contains the target ends an AUTOMATIC
        // record: the delivery it exists for is provably on disk. A MANUAL run
        // means the opposite — the person asked for this exact tip to be
        // deployed AGAIN — so it aligns and runs instead of settling as
        // covered/superseded (UI-s582 §3.4). A retry at the same HEAD must
        // also run: alignment can precede a script failure (UI-dn7c). A
        // person's cleanup retry successor sits in the manual run's slot for
        // the same reason (UI-btsr §3.2): it exists to run the script that
        // failed after this very alignment.
        if (
          target_status === 'ancestor' &&
          plan.manual !== true &&
          plan.retry_successor !== true &&
          !(plan.retry === true && state.head === plan.target_sha)
        ) {
          if (
            operation.timeout_mode === 'progress' &&
            !Object.values(deps.store.snapshot(workspace).repo_operations).some(
              (prior) =>
                prior.kind === 'deploy' &&
                prior.repo_id === operation.repo_id &&
                prior.target_base === operation.target_base &&
                prior.target_sha === state.head &&
                provenSuccess(prior) &&
                !prior.covered_by &&
                prior.exit_code === 0 &&
                !prior.signal &&
                prior.started_at !== null &&
                prior.log_path
            )
          ) {
            holdExecution(
              operation_id,
              operation,
              'deployment_unconfirmed',
              'deployment_exit_missing'
            );
            return { ok: false, code: 'deployment_unconfirmed', operation_id };
          }
          // The record must name the SHA that is actually on disk: the
          // coverage sweep below and `deploymentEvidence` both skip a success
          // without `target_sha`, which left every session-predeployed target
          // unable to cover the failed deploy it repaired (UI-j2f0).
          deps.store.settleRepoOperation(workspace, {
            operation_id,
            attempt_id: operation.attempt_id,
            exit_code: 0,
            signal: null,
            target_sha: state.head,
            ...(typeof state.path === 'string' && state.path
              ? { deploy_worktree: state.path }
              : {})
          });
          await sweepDescendantCoverage(workspace, operation_id);
          transition.reclaim(workspace, operation_id);
          return {
            ok: true,
            operation_id,
            terminal: true,
            covered: state.head === plan.target_sha,
            superseded: state.head !== plan.target_sha
          };
        }
        if (target_status !== 'ancestor') {
          const head_status = await ancestryStatus(state.head, plan.target_sha);
          if (head_status !== 'ancestor') {
            const code =
              target_status === 'not_ancestor' && head_status === 'not_ancestor'
                ? 'remote_history_not_monotonic'
                : 'repo_ops_ancestry_check_failed';
            if (plan.retry === true) {
              await settleConsumedRetry(workspace, {
                operation_id,
                blocked_reason: code
              });
            } else {
              await settleFailure(workspace, operation, operation_id, { code });
            }
            return { ok: false, code, operation_id };
          }
        }
      }

      if (has_pressure && !operation.manual_request && optOutOf().deploy) {
        return { ok: true, queued: true, operation_id };
      }
      const aligned = await deploy_worktree.ensureAligned({
        repo: deps.repo,
        workspace,
        target_sha: plan.target_sha
      });
      if (!aligned.ok || typeof aligned.path !== 'string') {
        const code = aligned.code || 'repo_ops_worktree_align_failed';
        if (plan.retry === true) {
          await settleConsumedRetry(workspace, {
            operation_id,
            blocked_reason: code
          });
        } else {
          await settleFailure(workspace, operation, operation_id, { code });
        }
        return { ok: false, code, operation_id };
      }
      if (
        operationBlocked(deps.store.snapshot(workspace), operation_id) ||
        (has_pressure && !operation.manual_request && optOutOf().deploy)
      ) {
        return { ok: true, queued: true, operation_id };
      }
      if (
        operation.manual_request &&
        deps.manualOperationAllowed?.() === false
      ) {
        const code = 'target_unresolved';
        if (plan.retry) {
          await settleConsumedRetry(workspace, {
            operation_id,
            blocked_reason: code
          });
        } else {
          await settleFailure(workspace, operation, operation_id, { code });
        }
        return { ok: false, code, operation_id };
      }
      return await startAlignedDeploy(
        workspace,
        operation_id,
        operation,
        aligned.path,
        plan,
        releaseDeploy
      );
    } finally {
      await releaseDeploy();
    }
  }

  /**
   * @param {string} workspace
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {string} directory
   * @param {{declaration:any,target_sha:string,retry?:boolean}} plan
   * @param {()=>Promise<void>} releaseDeploy
   */
  async function startAlignedDeploy(
    workspace,
    operation_id,
    operation,
    directory,
    plan,
    releaseDeploy
  ) {
    if (
      !plan.retry &&
      !deps.store.claimRepoOperationLaunch(workspace, {
        operation_id,
        attempt_id: operation.attempt_id
      }).ok
    ) {
      return {
        ok: false,
        code: 'repo_operation_launch_claim_failed',
        operation_id
      };
    }
    return spawnRecorded(workspace, operation_id, operation, {
      script_path: path.join(directory, plan.declaration.script),
      cwd: directory,
      target_sha: plan.target_sha,
      timeout_ms: plan.declaration.timeout_ms,
      deploy_worktree: directory,
      releaseDeploy,
      retry: plan.retry === true
    });
  }

  /**
   * The last check of a `자동 진행` deploy rerun (UI-19sj §3.2, 수락 기준 6),
   * made under the repo-operation lock right before the record is written and
   * launched: the remote base tip is fetched again and must still be the
   * pinned commit, and no other operation may be running — a queued record
   * would launch later, past this check. Null lets the run go on.
   *
   * @param {string} expected_target_sha
   * @param {string} target_sha - The commit this run binds.
   * @param {string} operation_id - The record this run would write.
   * @returns {Promise<'target_moved'|'repo_operation_busy'|'repo_ops_target_unresolved'|null>}
   */
  async function autoProceedLaunchRefusal(
    expected_target_sha,
    target_sha,
    operation_id
  ) {
    const expected = expected_target_sha.toLowerCase();
    if (target_sha.toLowerCase() !== expected) {
      return 'target_moved';
    }
    if (typeof deps.resolveBase !== 'function') {
      return 'repo_ops_target_unresolved';
    }
    /** @type {any} */
    let resolved = null;
    try {
      resolved = await deps.resolveBase({ force: true });
    } catch {
      resolved = null;
    }
    if (
      resolved?.ok !== true ||
      typeof resolved.base_oid !== 'string' ||
      resolved.base_oid.length === 0
    ) {
      return 'repo_ops_target_unresolved';
    }
    if (resolved.base_oid.toLowerCase() !== expected) {
      return 'target_moved';
    }
    if (operationBlocked(deps.store.snapshot(deps.workspace), operation_id)) {
      return 'repo_operation_busy';
    }
    return null;
  }

  /**
   * @param {any} subject
   */
  async function ensureDeploy(subject) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      return await ensureDeployLocked(subject);
    } finally {
      release();
    }
  }

  /**
   * Pin a target SHA the caller already resolved, without touching the remote:
   * the fetch that produced it has already happened, so re-resolving it here
   * would only replace a decided target with the remote's CURRENT tip.
   *
   * Monotonicity is NOT judged here. The contract measures it against the
   * deploy worktree HEAD (the durable SHA), and that judgment runs right after
   * binding: a target the HEAD already descends from settles as `superseded`,
   * only a target unrelated to it is `remote_history_not_monotonic`. Comparing
   * against the store's last successful record instead refused a zero-commit
   * landing whose head merely sat behind a newer deploy (UI-avs8 follow-up).
   *
   * @param {unknown} pinned_sha
   * @returns {{ ok: boolean, code?: string, target_sha?: string }}
   */
  function bindPinnedTarget(pinned_sha) {
    if (typeof pinned_sha !== 'string' || !/^[0-9a-f]{40}$/i.test(pinned_sha)) {
      return { ok: false, code: 'repo_ops_target_unresolved' };
    }
    return { ok: true, target_sha: pinned_sha.toLowerCase() };
  }

  /**
   * @param {any} subject
   */
  async function ensureDeployLocked(subject) {
    const workspace = deps.workspace;
    /** @type {{ ok: boolean, code?: string, target_sha?: string, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number }} */
    let bound;
    if (subject.target_sha === undefined) {
      bound = await deploy_worktree.bindTarget({
        repo: deps.repo,
        base: subject.target_base
      });
    } else {
      bound = bindPinnedTarget(subject.target_sha);
    }
    if (!bound.ok || typeof bound.target_sha !== 'string') {
      return {
        ok: false,
        code: bound.code || 'repo_ops_target_unresolved',
        ...(bound.fetch_failure ? { fetch_failure: bound.fetch_failure } : {}),
        ...(Number.isFinite(bound.elapsed_ms)
          ? { elapsed_ms: bound.elapsed_ms }
          : {})
      };
    }
    const target_sha = bound.target_sha;
    const manual = subject.source === 'manual';
    /** @type {any} */
    const policy = await resolveEffective({
      repo: deps.repo,
      target_sha,
      kind: 'deploy',
      gitRun: deps.gitRun
    });
    if (!policy.policy) {
      return policy;
    }
    if (optOutOf().deploy) {
      return { ok: true, inert: true, opted_out: true };
    }
    /** @type {any} */
    const declaration = policy.policy.deploy;
    if (!declaration) {
      return { ok: true, inert: true };
    }
    const forced_id = forcedRunOf(
      deps.store.snapshot(workspace),
      subject.force_request,
      'deploy'
    );
    if (forced_id) {
      return {
        ok: true,
        operation_id: forced_id,
        adopted: true,
        timeout_ms: declaration.timeout_ms
      };
    }
    const subjects = subject.subjects;
    for (const entry of subjects) {
      const contained = await deps.gitRun(
        ['merge-base', '--is-ancestor', entry.merged_sha, target_sha],
        { cwd: deps.repo }
      );
      if (contained.code !== 0) {
        return { ok: false, code: 'repo_operation_subject_not_contained' };
      }
    }
    // containment 검사는 await다 — verify와 같은 이유로, 사전기록 직전 값이 판정을
    // 소유한다.
    if (optOutOf().deploy) {
      return { ok: true, inert: true, opted_out: true };
    }
    // The one SHA every later reader takes this record's declaration from, so a
    // merge that changed the script or its timeout is found again after restart.
    const effective_base_sha = target_sha;
    const identity = {
      effective_base_sha,
      target_base: subject.target_base,
      target_sha,
      script_mode: declaration.mode,
      script_blob_sha: declaration.blob_sha
    };
    let operation_id = operationId({
      ...identity,
      ...(manual && Number.isInteger(subject.manual_run_id)
        ? { manual_run_id: subject.manual_run_id }
        : {})
    });
    const existing =
      deps.store.snapshot(workspace).repo_operations[operation_id];
    /** @type {string|null} */
    let retry_of = null;
    const old_rule_failure =
      !existing && !manual
        ? oldRuleFailedDeployOf(
            deps.store.snapshot(workspace).repo_operations,
            subject.target_base,
            target_sha,
            subjects
          )
        : null;
    if (
      (!manual &&
        (existing?.state === 'failed' ||
          existing?.state === 'cancelled' ||
          borrowsPatchedSuccess(existing, subjects[0].bead_id))) ||
      old_rule_failure
    ) {
      // A failed automatic identity is never reopened (UI-btsr §3.2): its
      // current state is the end of its retry chain. A person's cleanup retry
      // records one successor for a failed tip; every other caller adopts the
      // tip, failure included, exactly as it adopted the record before.
      const operations = deps.store.snapshot(workspace).repo_operations;
      const tip_id = retryTipOf(operations, old_rule_failure ?? operation_id);
      // The one automatic exception (dotfiles-rnyd9
      // `condition_wait_deploy_recheck`): a `condition_wait` tip whose recheck
      // time came inside its chain's deadline records the same successor a
      // person's retry does. It is judged here, under the repo-operation lock,
      // from durable records alone, so a tick, a restart and a click that
      // overlap still find one failed tip and record one successor.
      const schedule = conditionWaitSchedule(
        operations,
        tip_id,
        conditionWait()
      );
      const recheck_due =
        schedule !== null && conditionWaitState(schedule, now()) === 'due';
      const tip = operations[tip_id];
      // Repair and auto-proceed share the normal cleanup retry path. Neither
      // can grant a new run after a person cancelled the previous one.
      if (
        borrowsPatchedSuccess(tip, subjects[0].bead_id) ||
        (!forcedPast(tip, subjects[0].bead_id, subjects[0].merged_sha) &&
          ((tip.state === 'failed' &&
            (subject.retry_authorized === true || recheck_due)) ||
            (tip.state === 'cancelled' &&
              tip.cancellation_reason !== 'deploy_skipped' &&
              subject.retry_authorized === true &&
              subject.automatic_retry !== true)))
      ) {
        retry_of = tip_id;
        operation_id = operationId({ ...identity, retry_of: tip_id });
      } else if (old_rule_failure) {
        // The prerecord below refuses a record under another policy SHA.
        return {
          ok: true,
          operation_id: tip_id,
          adopted: true,
          timeout_ms: declaration.timeout_ms
        };
      } else {
        operation_id = tip_id;
      }
    }
    if (typeof subject.expected_target_sha === 'string') {
      const pinned_refusal = await autoProceedLaunchRefusal(
        subject.expected_target_sha,
        target_sha,
        operation_id
      );
      if (pinned_refusal !== null) {
        return { ok: false, code: pinned_refusal };
      }
    }
    if (manual && pendingRequests(deps.store.snapshot(workspace)).length) {
      return { ok: false, code: 'deploy_in_flight' };
    }
    const prerecord = deps.store.ensureRepoOperation(workspace, {
      operation_id,
      repo_id: deps.repo,
      kind: 'deploy',
      subjects,
      timeout_mode: declaration.timeout_mode,
      timeout_ms: declaration.timeout_ms,
      effective_base_sha,
      target_base: subject.target_base,
      script_path: declaration.script,
      script_mode: declaration.mode,
      script_blob_sha: declaration.blob_sha,
      // The target is durable from the prerecord on, because the recorded
      // declaration belongs to this commit: a record that waits behind another
      // operation must launch here, not at whatever the remote has moved to
      // (UI-s582 §3.5).
      target_sha,
      ...(manual
        ? {
            source: /** @type {const} */ ('manual'),
            ...(Number.isInteger(subject.manual_run_id)
              ? { manual_run_id: subject.manual_run_id }
              : {})
          }
        : {}),
      ...(retry_of !== null ? { retry_of } : {}),
      ...(subject.force_request
        ? { force_request: subject.force_request }
        : {}),
      ...(typeof subject.expected_target_sha === 'string'
        ? { auto_proceed: true }
        : {})
    });
    if (!prerecord.ok)
      return { ok: false, code: 'repo_operation_prerecord_failed' };
    const operations = prerecord.queue.repo_operations;
    if (operations[operation_id].state !== 'queued')
      return {
        ok: true,
        operation_id,
        adopted: true,
        timeout_ms: declaration.timeout_ms
      };
    if (retry_of !== null) {
      recordRetrySuccessor(retry_of, operation_id, subject.on_retry_recorded);
    }
    const retry_successor =
      typeof operations[operation_id].retry_of === 'string';
    // Durable per-repo serialization: while another operation runs, the queued
    // record waits for a later reconcile instead of racing the worktree.
    if (
      operations[operation_id].execution_hold ||
      subject.enqueue_only === true ||
      operations[operation_id].deploy_launch_requested_at !== undefined ||
      operationBlocked(prerecord.queue, operation_id) ||
      runner.readLaunchMarker(
        workspace,
        operation_id,
        operations[operation_id].attempt_id
      )
    ) {
      return {
        ok: true,
        operation_id,
        queued: true,
        timeout_ms: declaration.timeout_ms
      };
    }
    const launched = await launchRecorded(workspace, operation_id, {
      declaration,
      target_sha,
      ...(manual ? { manual: true } : {}),
      ...(retry_successor ? { retry_successor: true } : {})
    });
    return launched.ok
      ? { ...launched, timeout_ms: declaration.timeout_ms }
      : launched;
  }

  // -------------------------------------------------------------------------
  // The post-merge job lane (UI-i60a §2): kind `job` rides the deploy envelope
  // — durable prerecord, the shared `.repo-ops-deploy` worktree, the
  // cross-process deploy lock, the deploy timeout, the runner's log directory,
  // and the tracked-clean readback — with ONE deliberate divergence. Deploy
  // adopts a newer containing HEAD as success without running; a job may not,
  // because "the tree is on disk" is not "the script ran".
  // -------------------------------------------------------------------------

  /**
   * Identity of one post-merge job RUN. Deploy hashes what it delivers so two
   * requests for the same delivery coalesce; a job hashes its ATTEMPT instead,
   * because a terminal RepoOperation never reopens and the retry reconcile
   * (§3 branch ③) has to be able to record a genuinely new run of the same
   * file at the same target. The ledger, not this id, is what keeps the file
   * to one application.
   *
   * @param {{ target_sha: string, script_path: string, script_blob_sha: string, attempt: number }} input
   */
  function jobOperationId(input) {
    return crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          repo: deps.repo,
          kind: 'job',
          target_sha: input.target_sha,
          script_path: input.script_path,
          script_blob_sha: input.script_blob_sha,
          attempt: input.attempt
        })
      )
      .digest('hex')
      .slice(0, 24);
  }

  /**
   * How many runs of this exact job file at this exact target already have a
   * record. Reading it inside the lock is what makes the next id fresh without
   * a clock or a counter.
   *
   * @param {Record<string, any>} operations
   * @param {{ target_sha: string, script_path: string, script_blob_sha: string }} input
   */
  function jobAttemptCount(operations, input) {
    let count = 0;
    for (const operation of Object.values(operations || {})) {
      if (
        operation &&
        operation.kind === 'job' &&
        operation.repo_id === deps.repo &&
        operation.target_sha === input.target_sha &&
        operation.script_path === input.script_path &&
        operation.script_blob_sha === input.script_blob_sha
      ) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * The `[deploy]` declaration's timeout at the job's own target, or the
   * default when the repository declares none. Identical resolution to deploy's
   * (§2), so a repository tunes both with one number.
   *
   * @param {string} target_sha
   * @returns {Promise<{ ok: boolean, code?: string, timeout_ms?: number }>}
   */
  async function jobTimeoutFor(target_sha) {
    /** @type {any} */
    const resolved = await resolveRepoOps({
      repo: deps.repo,
      sha: target_sha,
      gitRun: deps.gitRun
    });
    if (resolved.ok === false) {
      return { ok: false, code: resolved.code || 'repo_ops_config_invalid' };
    }
    const declared = resolved.deploy?.timeout_ms;
    return {
      ok: true,
      timeout_ms:
        Number.isInteger(declared) && Number(declared) > 0
          ? Number(declared)
          : DEFAULT_REPO_OPS_TIMEOUT_MS
    };
  }

  /**
   * Align the shared runtime worktree to the job's exact target under the
   * cross-process deploy lock, refusing every outcome that is not "HEAD is the
   * merge commit this job was discovered in".
   *
   * A HEAD that already CONTAINS the target is the monotonicity refusal §2
   * names: rewinding the shared runtime source to run a job would deploy an
   * older tree as a side effect, and the newer tree is not evidence the job
   * ran. Unreadable ancestry fails the same way rather than guessing.
   *
   * `onAligned` runs INSIDE the lock, right after the exact-HEAD read and
   * before the release. §2 conditions the spawn on "the aligned worktree HEAD
   * is `merge_sha`", and a caller that spawned after the release would only
   * have proved that it WAS, since another executor holding the same lock can
   * realign the shared worktree in the gap. The callback holds the lock for the
   * spawn alone, never for the run: the script's own window is covered by the
   * post-exit exact `verifyAligned` readback, which fails the operation — and
   * so writes no `applied` — if the worktree moved underneath it.
   *
   * @param {string} target_sha
   * @param {number} timeout_ms
   * @param {(path: string) => Promise<void>} [onAligned]
   * @returns {Promise<{ ok: boolean, code?: string, path?: string }>}
   */
  async function alignJobWorktree(target_sha, timeout_ms, onAligned) {
    const acquired = await deployLock({ repo: deps.repo, timeout_ms });
    if (!acquired.ok) {
      return { ok: false, code: acquired.code };
    }
    try {
      const state =
        typeof deploy_worktree.readState === 'function'
          ? await deploy_worktree.readState({ repo: deps.repo })
          : { ok: true, head: null, clean: true };
      if (!state.ok) {
        return {
          ok: false,
          code:
            'code' in state && typeof state.code === 'string'
              ? state.code
              : 'repo_ops_worktree_unreadable'
        };
      }
      if (typeof state.head === 'string' && state.head !== target_sha) {
        const head_contains_target = await ancestryStatus(
          target_sha,
          state.head
        );
        const target_contains_head = await ancestryStatus(
          state.head,
          target_sha
        );
        if (
          head_contains_target !== 'not_ancestor' ||
          target_contains_head !== 'ancestor'
        ) {
          return { ok: false, code: 'post_merge_job_target_moved' };
        }
      }
      const aligned = await deploy_worktree.ensureAligned({
        repo: deps.repo,
        workspace: deps.workspace,
        target_sha
      });
      if (!aligned.ok || typeof aligned.path !== 'string') {
        return {
          ok: false,
          code: aligned.code || 'repo_ops_worktree_align_failed'
        };
      }
      // §2's spawn-time condition, asserted as its own read: the worktree HEAD
      // IS the merge commit, not merely something that contains it.
      const exact = await deploy_worktree.verifyAligned({
        repo: deps.repo,
        target_sha
      });
      if (!exact.ok) {
        return { ok: false, code: 'post_merge_job_target_moved' };
      }
      if (typeof onAligned === 'function') {
        await onAligned(aligned.path);
      }
      return { ok: true, path: aligned.path };
    } finally {
      await acquired.release();
    }
  }

  /**
   * The deploy worktree HEAD a post-merge job landed at `merge_sha` resolves
   * its name in (UI-1eag §3.2), or null to keep the landed commit as the target.
   *
   * Only a HEAD that strictly descends from the landed commit AND is contained
   * in the freshly fetched target base qualifies. Every other relation — no
   * worktree yet, the landed commit itself, an older HEAD, an unrelated one, a
   * HEAD the base does not hold, or a probe that cannot decide — answers null,
   * which leaves {@link alignJobWorktree} to align forward or refuse exactly as
   * it did before. The answer is an observation for judgment only: the exact
   * HEAD read inside the deploy lock at prepare and at launch stays the
   * authority, so a HEAD that moves after this read is refused there, and
   * nothing here ever moves the worktree.
   *
   * @param {{ target_base: string, merge_sha: string }} input
   * @returns {Promise<string|null>}
   */
  async function eligibleJobHead(input) {
    if (
      typeof deploy_worktree.readState !== 'function' ||
      typeof deploy_worktree.bindTarget !== 'function' ||
      typeof input.target_base !== 'string' ||
      input.target_base.length === 0 ||
      typeof input.merge_sha !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(input.merge_sha)
    ) {
      return null;
    }
    const merge_sha = input.merge_sha.toLowerCase();
    /** @type {any} */
    let state;
    try {
      state = await deploy_worktree.readState({ repo: deps.repo });
    } catch {
      return null;
    }
    if (
      !state ||
      state.ok !== true ||
      typeof state.head !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(state.head)
    ) {
      return null;
    }
    const head = state.head.toLowerCase();
    if (
      head === merge_sha ||
      (await ancestryStatus(merge_sha, head)) !== 'ancestor'
    ) {
      return null;
    }
    /** @type {any} */
    let bound;
    try {
      bound = await deploy_worktree.bindTarget({
        repo: deps.repo,
        base: input.target_base
      });
    } catch {
      return null;
    }
    if (
      !bound ||
      bound.ok !== true ||
      typeof bound.target_sha !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(bound.target_sha)
    ) {
      return null;
    }
    const tip = bound.target_sha.toLowerCase();
    if (tip !== head && (await ancestryStatus(head, tip)) !== 'ancestor') {
      return null;
    }
    return head;
  }

  /**
   * Phase 1 of a job run: prove the target is runnable and write the durable
   * record, WITHOUT spawning. The caller writes the ledger `intent` naming the
   * returned operation before calling {@link launchJob}, which is what makes a
   * refusal here (a moved target above all) leave the ledger untouched — a
   * later merge then finds the same content-addressed key still pending.
   *
   * @param {{ target_base: string, target_sha: string, bead_id: string, script_path: string, script_mode: string, script_blob_sha: string, before_effect?: () => Promise<boolean> }} input
   */
  async function prepareJob(input) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      return await prepareJobLocked(input);
    } finally {
      release();
    }
  }

  /**
   * @param {{ target_base: string, target_sha: string, bead_id: string, script_path: string, script_mode: string, script_blob_sha: string, force_request?: string, before_effect?: () => Promise<boolean> }} input
   */
  async function prepareJobLocked(input) {
    const workspace = deps.workspace;
    const target_sha =
      typeof input.target_sha === 'string' &&
      /^[0-9a-f]{40}$/i.test(input.target_sha)
        ? input.target_sha.toLowerCase()
        : null;
    const script_blob_sha =
      typeof input.script_blob_sha === 'string' &&
      /^[0-9a-f]{40}$/i.test(input.script_blob_sha)
        ? input.script_blob_sha.toLowerCase()
        : null;
    if (
      target_sha === null ||
      script_blob_sha === null ||
      typeof input.script_path !== 'string' ||
      input.script_path.length === 0 ||
      typeof input.script_mode !== 'string' ||
      input.script_mode.length === 0 ||
      typeof input.bead_id !== 'string' ||
      input.bead_id.length === 0
    ) {
      return { ok: false, code: 'post_merge_job_input_invalid' };
    }
    const timeout = await jobTimeoutFor(target_sha);
    if (!timeout.ok || !Number.isInteger(timeout.timeout_ms)) {
      return { ok: false, code: timeout.code || 'repo_ops_config_invalid' };
    }
    const timeout_ms = Number(timeout.timeout_ms);
    const queue = deps.store.snapshot(workspace);
    const operations = queue.repo_operations;
    // Durable per-repo serialization, refused BEFORE any record exists: a job
    // that queued behind another operation would have nothing to launch it,
    // because a queued job is never auto-launched (see the reconcile).
    if (
      operationBlocked(
        queue,
        null,
        undefined,
        input.force_request !== undefined
      )
    ) {
      return { ok: false, code: 'repo_operation_busy' };
    }
    if (input.before_effect && !(await input.before_effect())) {
      return { ok: false, code: 'repo_operation_busy' };
    }
    const aligned = await alignJobWorktree(target_sha, timeout_ms);
    if (!aligned.ok || typeof aligned.path !== 'string') {
      return {
        ok: false,
        code: aligned.code || 'repo_ops_worktree_align_failed'
      };
    }
    if (input.before_effect && !(await input.before_effect())) {
      return { ok: false, code: 'repo_operation_busy' };
    }
    const operation_id = jobOperationId({
      target_sha,
      script_path: input.script_path,
      script_blob_sha,
      attempt: jobAttemptCount(operations, {
        target_sha,
        script_path: input.script_path,
        script_blob_sha
      })
    });
    const prerecord = deps.store.ensureRepoOperation(workspace, {
      operation_id,
      repo_id: deps.repo,
      kind: 'job',
      subjects: [{ bead_id: input.bead_id, merged_sha: target_sha }],
      effective_base_sha: target_sha,
      target_base: input.target_base,
      target_sha,
      deploy_worktree: aligned.path,
      script_path: input.script_path,
      script_mode: input.script_mode,
      script_blob_sha,
      ...(input.force_request ? { force_request: input.force_request } : {})
    });
    if (!prerecord.ok) {
      return { ok: false, code: 'repo_operation_prerecord_failed' };
    }
    return { ok: true, operation_id, timeout_ms, path: aligned.path };
  }

  /**
   * Phase 2 of a job run: re-align and spawn the record {@link prepareJob}
   * wrote and the caller's ledger now names.
   *
   * @param {{ operation_id: string, before_effect?: () => Promise<boolean> }} input
   */
  async function launchJob(input) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      const workspace = deps.workspace;
      const operation =
        deps.store.snapshot(workspace).repo_operations[input.operation_id];
      if (!operation || operation.kind !== 'job') {
        return { ok: false, code: 'repo_operation_missing' };
      }
      if (operation.state !== 'queued' && operation.state !== 'retry_pending') {
        return { ok: true, operation_id: input.operation_id, adopted: true };
      }
      return await launchRecordedJob(workspace, input.operation_id, operation, {
        before_effect: input.before_effect,
        retry: operation.state === 'retry_pending'
      });
    } finally {
      release();
    }
  }

  /**
   * Align and spawn one already-prerecorded job. Shared by the first launch and
   * by the reconcile's `script_retry` relaunch, so the retry re-proves the
   * exact-target condition instead of trusting the first attempt's alignment.
   *
   * @param {string} workspace
   * @param {string} operation_id
   * @param {any} operation
   * @param {{ retry?: boolean, before_effect?: () => Promise<boolean> }} plan
   */
  async function launchRecordedJob(workspace, operation_id, operation, plan) {
    const target_sha = operation.target_sha;
    /**
     * @param {string} code
     */
    async function refuse(code) {
      if (plan.retry === true) {
        await settleConsumedRetry(workspace, {
          operation_id,
          blocked_reason: code
        });
      } else {
        await settleFailure(workspace, operation, operation_id, { code });
      }
      return { ok: false, code, operation_id };
    }
    if (
      typeof target_sha !== 'string' ||
      typeof operation.script_path !== 'string' ||
      operation.script_path.length === 0
    ) {
      return await refuse('post_merge_job_identity_missing');
    }
    const timeout = await jobTimeoutFor(target_sha);
    if (!timeout.ok || !Number.isInteger(timeout.timeout_ms)) {
      return await refuse(timeout.code || 'repo_ops_config_invalid');
    }
    const timeout_ms = Number(timeout.timeout_ms);
    // The spawn happens inside the align lock (§2): between the exact-HEAD read
    // and a spawn made after the release, another executor can realign the
    // shared worktree, and the job would then run against a tree that is not
    // the merge commit it was discovered in.
    /** @type {any} */
    let spawned = null;
    const aligned = await alignJobWorktree(
      target_sha,
      timeout_ms,
      async (aligned_path) => {
        if (plan.before_effect && !(await plan.before_effect())) {
          spawned = await refuse('repo_operation_busy');
          return;
        }
        spawned = await spawnRecorded(workspace, operation_id, operation, {
          script_path: path.join(aligned_path, operation.script_path),
          cwd: aligned_path,
          target_sha,
          timeout_ms,
          deploy_worktree: aligned_path,
          retry: plan.retry === true
        });
      }
    );
    if (!aligned.ok || typeof aligned.path !== 'string') {
      return await refuse(aligned.code || 'repo_ops_worktree_align_failed');
    }
    return spawned;
  }

  /**
   * The terminal evidence of one job record, with no coverage adoption of any
   * kind. `unknown` is a record that is not there (or not a job) — which the
   * ledger reads as an interruption, never as a run that succeeded.
   *
   * `started` is the durable invocation trace `startRepoOperation` writes, the
   * same marker `resolution-ladder.scriptIdentity` reads as "a runner was
   * actually invoked". The ledger needs it because a record that failed BEFORE
   * any spawn (a refused re-alignment above all) did not leave an unknown
   * effect behind — it left none — so its key is still plainly pending.
   *
   * @param {string} operation_id
   */
  function jobEvidence(operation_id) {
    const operation = observe(operation_id);
    if (!operation || operation.kind !== 'job') {
      return {
        state: /** @type {const} */ ('unknown'),
        operation_id,
        started: false
      };
    }
    // A job a person ended or called failed is never the "nothing ran" case
    // that starts again by itself (worker-force-api §3).
    const settled_by_hand =
      operation.state === 'cancelled' || operation.forced?.action === 'fail';
    const started = typeof operation.started_at === 'number' || settled_by_hand;
    if (operation.state === 'succeeded' && !provenSuccess(operation)) {
      // A `patch` wrote this success. What the script did is not known, and
      // the ledger closes the key for every Bead, so it may not count on it.
      return {
        state: /** @type {const} */ ('unknown'),
        operation_id,
        started,
        code: 'repo_operation_patched'
      };
    }
    if (operation.state === 'succeeded') {
      return {
        state: /** @type {const} */ ('succeeded'),
        operation_id,
        started
      };
    }
    if (operation.state === 'failed' || operation.state === 'cancelled') {
      return {
        state: /** @type {const} */ ('failed'),
        operation_id,
        started,
        code:
          operation.failure?.code ||
          (operation.state === 'cancelled'
            ? 'repo_operation_cancelled'
            : 'repo_operation_failed'),
        ...(typeof operation.log_path === 'string' && operation.log_path
          ? { log_path: operation.log_path }
          : {})
      };
    }
    return { state: /** @type {const} */ ('running'), operation_id, started };
  }

  /**
   * Settle whatever the record the ledger names has become, then report it.
   * This is the re-judgement §3's retry reconcile runs before it decides
   * between waiting, re-adopting, and re-recording.
   *
   * @param {string} operation_id
   */
  async function reconcileJob(operation_id) {
    await reconcile(deps.workspace);
    return jobEvidence(operation_id);
  }

  /**
   * @param {string} operation_id
   * @param {{ timeout_ms?: number, poll_ms?: number }} [input]
   */
  async function waitForJobTerminal(operation_id, input = {}) {
    const timeout_ms =
      Number.isFinite(input.timeout_ms) && Number(input.timeout_ms) >= 0
        ? Number(input.timeout_ms)
        : DEFAULT_REPO_OPS_TIMEOUT_MS;
    const poll_ms =
      Number.isFinite(input.poll_ms) && Number(input.poll_ms) > 0
        ? Number(input.poll_ms)
        : 100;
    const deadline = now() + timeout_ms + RECONCILE_GRACE_MS;
    while (true) {
      await reconcile(deps.workspace);
      const evidence = jobEvidence(operation_id);
      if (evidence.state !== 'running') {
        return evidence;
      }
      const remaining_ms = deadline - now();
      if (remaining_ms <= 0) {
        return evidence;
      }
      await sleep(Math.min(poll_ms, remaining_ms));
    }
  }

  /**
   * Reasons the 배포 실행 click can be refused (UI-s582 §3). Every one of them
   * is a REFUSAL: no record is written, nothing is queued, and the client says
   * exactly which precondition failed.
   *
   * `target_moved` and `repo_operation_busy` refuse only a run pinned to an
   * expected target (UI-19sj §3.2): the fetched tip is no longer the failure
   * record's commit, or another operation runs, so the record would wait in
   * the queue and launch later without its tip checked again.
   *
   * @typedef {'deploy_not_declared'|'deploy_opted_out'|'deploy_in_flight'|'target_unresolved'|'remote_history_not_monotonic'|'target_moved'|'repo_operation_busy'} ManualDeployRefusal
   */

  /**
   * Read a declaration for admission without pinning a target. The mandatory
   * fresh resolution happens under the deploy lock only on the selected turn.
   *
   * @param {boolean} force
   */
  async function manualTarget(force) {
    try {
      const resolved = await deps.resolveBase?.({ force });
      if (
        resolved?.ok &&
        resolved.base &&
        /^[0-9a-f]{40}$/i.test(resolved.base_oid)
      ) {
        const target_sha = resolved.base_oid.toLowerCase();
        const policy = await resolveRepoOps({
          repo: deps.repo,
          sha: target_sha,
          gitRun: deps.gitRun
        });
        if (policy.ok !== false) {
          return {
            target_sha,
            target_base: resolved.base,
            declaration: policy.deploy
          };
        }
      }
    } catch {
      // A read failure is inconclusive even when an earlier declaration exists.
    }
    return null;
  }

  /**
   * Explicit settings confirmations only. The queue store is a synchronous
   * writer, so the final duplicate check and the durable insert need no lock.
   *
   * @param {{placement?:'front'|'normal',request_id?:string,forced?:boolean,failed_target_sha?:string}} [input]
   * - `forced` goes past an unconfirmed predecessor (worker-force-api §3), and
   * `failed_target_sha` is the commit that one tried to deploy.
   * @returns {Promise<{ok:boolean, operation_id?:string, reason?:string}>}
   */
  async function requestManualDeploy(input = {}) {
    const { placement = 'normal', request_id = crypto.randomUUID() } = input;
    if (
      (input.placement !== undefined && input.request_id === undefined) ||
      (placement !== 'front' && placement !== 'normal') ||
      typeof request_id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(request_id)
    ) {
      return { ok: false, reason: 'invalid_deploy_request' };
    }
    const { workspace, repo } = deps;
    const prior = () => {
      const request = deps.store
        .snapshot(workspace)
        .manual_deploy_requests.find(
          (row) => row.repo_id === repo && row.request_id === request_id
        );
      if (!request) {
        return null;
      }
      return request.placement === placement
        ? { ok: true, operation_id: request.operation_id }
        : { ok: false, reason: 'deploy_request_conflict' };
    };
    const existing = prior();
    if (existing) {
      return existing;
    }
    const display = repoOpsDisplayFor(workspace);
    const target =
      display.status === 'resolved' || display.status === 'absent'
        ? { declaration: display.deploy }
        : await manualTarget(false);
    const concurrent = prior();
    if (concurrent) {
      return concurrent;
    }
    if (!target || deps.manualOperationAllowed?.() === false) {
      return { ok: false, reason: 'target_unresolved' };
    }
    if (!target.declaration) {
      return { ok: false, reason: 'deploy_not_declared' };
    }
    // An explicit settings request is independent of automatic deployment.
    const operation_id = 'manual-' + crypto.randomUUID();
    try {
      if (
        deps.store.admitManualDeploy(workspace, {
          repo_id: repo,
          operation_id,
          request_id,
          placement,
          ...(input.forced ? { forced: /** @type {const} */ (true) } : {}),
          ...(input.failed_target_sha
            ? { failed_target_sha: input.failed_target_sha }
            : {})
        }).ok
      ) {
        refreshNotices();
        return { ok: true, operation_id };
      }
    } catch (err) {
      log('manual deploy admission failed for %s: %o', workspace, err);
    }
    return { ok: false, reason: 'deploy_request_save_failed' };
  }

  /**
   * Called with the repository lock held. Do not pin a SHA while waiting
   * for another process. The last selection, reservation and launch claim
   * run synchronously, so an arriving front request cannot split them.
   *
   * @param {import('./queue-store.js').ManualDeployRequest} request
   */
  async function launchManualRequest(request) {
    const { workspace, repo, store } = deps;
    const id = request.operation_id;
    const fail = (/** @type {string} */ reason) => {
      store.failManualDeployRequest(workspace, id, reason);
    };
    if (
      has_pressure &&
      !request.forced &&
      deps.manualOperationAllowed?.() !== false &&
      ((await deferDeployment(id, request)) ||
        operationBlocked(store.snapshot(workspace), id))
    ) {
      return;
    }
    const lock = await deployLock({
      repo,
      timeout_ms: DEFAULT_REPO_OPS_TIMEOUT_MS,
      nonblocking: true
    });
    if (!lock.ok) {
      if (lock.code !== 'deploy_lock_busy') {
        fail(lock.code);
      }
      return;
    }
    const releaseDeploy = deployRelease(lock);
    try {
      if (operationBlocked(store.snapshot(workspace), id)) {
        return;
      }
      const target = await manualTarget(true);
      if (!target || deps.manualOperationAllowed?.() === false) {
        return fail('target_unresolved');
      }
      const { target_sha, target_base, declaration } = target;
      if (!declaration) {
        return fail('deploy_not_declared');
      }
      if (!declaration.mode || !declaration.blob_sha) {
        return fail('target_unresolved');
      }
      const ancestry = await manualAncestryVerdict(target_sha);
      if (ancestry !== 'allowed') {
        return fail(ancestry);
      }
      if (request.failed_target_sha) {
        // A base taken back, or replaced by another line, no longer contains
        // the commit whose deployment is run again.
        const covers = await ancestryStatus(
          request.failed_target_sha,
          target_sha
        );
        if (covers !== 'ancestor') {
          return fail(
            covers === 'unknown'
              ? 'target_unresolved'
              : 'deployment_target_not_covering_failed'
          );
        }
      }
      if (operationBlocked(store.snapshot(workspace), id)) {
        return;
      }
      const aligned = await deploy_worktree.ensureAligned({
        repo,
        workspace,
        target_sha
      });
      if (!aligned.ok || !aligned.path) {
        return fail(aligned.code || 'repo_ops_worktree_align_failed');
      }
      const queue = store.snapshot(workspace);
      if (operationBlocked(queue, id)) {
        return;
      }
      if (deps.manualOperationAllowed?.() === false) {
        return fail('target_unresolved');
      }
      if (
        lock.child &&
        (lock.child.exitCode !== null || lock.child.signalCode !== null)
      ) {
        return fail('deploy_lock_unavailable');
      }
      const identity = {
        target_sha,
        target_base,
        effective_base_sha: target_sha,
        script_blob_sha: declaration.blob_sha,
        script_mode: declaration.mode,
        manual_run_id: nextExplicitManualRun(queue)
      };
      const operation_id = operationId(identity);
      const previous = previousDeployFor(queue.repo_operations, identity);
      const saved = store.ensureRepoOperation(workspace, {
        ...identity,
        operation_id,
        repo_id: repo,
        kind: 'deploy',
        source: 'manual',
        manual_request: id,
        script_path: declaration.script,
        timeout_mode: declaration.timeout_mode,
        timeout_ms: declaration.timeout_ms,
        subjects: [{ bead_id: 'manual', merged_sha: target_sha }]
      });
      if (!saved.ok) {
        return fail('repo_operation_prerecord_failed');
      }
      const operation = saved.queue.repo_operations[operation_id];
      if (previous) {
        store.supersedeRepoOperation(workspace, {
          operation_id: previous,
          successor_id: operation_id
        });
      }
      await startAlignedDeploy(
        workspace,
        operation_id,
        operation,
        aligned.path,
        { declaration, target_sha },
        releaseDeploy
      );
    } catch (err) {
      // A reservation already linked to a runner is recovered by its markers.
      log('manual deployment preparation failed for %s: %o', workspace, err);
      fail('target_unresolved');
    } finally {
      await releaseDeploy();
    }
  }

  /**
   * Whether any deploy operation for this repo is still in flight.
   *
   * @param {Record<string, any>} operations
   * @returns {boolean}
   */
  function deployInFlight(operations) {
    if (pendingRequests(deps.store.snapshot(deps.workspace)).length > 0) {
      return true;
    }
    for (const operation of Object.values(operations || {})) {
      if (
        operation &&
        operation.repo_id === deps.repo &&
        operation.kind === 'deploy' &&
        (operation.state === 'queued' ||
          operation.state === 'running' ||
          operation.state === 'retry_pending')
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * The newest deploy record that already stood for THIS exact target, so a new
   * manual run can link it as its predecessor. Same repo, same base and same
   * pinned SHA — a record for another target is not what this run replaces.
   *
   * @param {Record<string, any>} operations
   * @param {{ target_base: string, target_sha: string }} target
   * @returns {string|null}
   */
  function previousDeployFor(operations, target) {
    /** @type {string|null} */
    let latest_id = null;
    /** @type {number} */
    let latest_at = -1;
    for (const [operation_id, operation] of Object.entries(operations || {})) {
      if (
        !operation ||
        operation.repo_id !== deps.repo ||
        operation.kind !== 'deploy' ||
        operation.target_base !== target.target_base ||
        operation.target_sha !== target.target_sha ||
        operation.execution_hold ||
        operation.failure?.code === 'condition_wait' ||
        !['succeeded', 'failed'].includes(operation.state) ||
        operation.superseded_by
      ) {
        continue;
      }
      const at =
        typeof operation.requested_at === 'number' ? operation.requested_at : 0;
      if (at >= latest_at) {
        latest_at = at;
        latest_id = operation_id;
      }
    }
    return latest_id;
  }

  /**
   * The 배포 실행 click (UI-s582 §3): run the declared deploy script once, now,
   * at the remote tip — the only entry a person has into the deploy lane.
   *
   * The target is NOT an input. It comes from the attachment's one base
   * resolver, which pins remote, base and the fetched tip together, so nothing
   * here assumes `origin` and a client cannot name a commit of its own.
   * `expected_target_sha` only narrows that: a `자동 진행` rerun (UI-19sj
   * §3.2) runs only while the fetched tip is still the failure record's
   * commit, and is refused `target_moved` otherwise.
   *
   * @param {{ expected_target_sha?: string }} [options]
   * @returns {Promise<{ ok: true, operation_id: string }|{ ok: false, reason: ManualDeployRefusal }>}
   */
  async function runManualDeploy(options = {}) {
    if (typeof deps.resolveBase !== 'function') {
      return { ok: false, reason: 'target_unresolved' };
    }
    /** @type {any} */
    let resolved;
    try {
      resolved = await deps.resolveBase({ force: true });
    } catch {
      return { ok: false, reason: 'target_unresolved' };
    }
    if (
      !resolved ||
      resolved.ok !== true ||
      typeof resolved.base !== 'string' ||
      resolved.base.length === 0 ||
      typeof resolved.base_oid !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(resolved.base_oid)
    ) {
      return { ok: false, reason: 'target_unresolved' };
    }
    if (
      options.expected_target_sha !== undefined &&
      resolved.base_oid.toLowerCase() !==
        String(options.expected_target_sha).toLowerCase()
    ) {
      return { ok: false, reason: 'target_moved' };
    }
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      return await runManualDeployLocked({
        target_base: resolved.base,
        target_sha: resolved.base_oid.toLowerCase(),
        ...(options.expected_target_sha !== undefined
          ? {
              expected_target_sha: String(
                options.expected_target_sha
              ).toLowerCase()
            }
          : {})
      });
    } finally {
      release();
    }
  }

  /**
   * Guards, ancestry and enqueue for one manual run. Held under the SAME lock
   * acquisition as the enqueue below it, so the in-flight guard and the record
   * it protects cannot interleave with a second click.
   *
   * @param {{ target_base: string, target_sha: string, expected_target_sha?: string }} pinned
   * @returns {Promise<{ ok: true, operation_id: string }|{ ok: false, reason: ManualDeployRefusal }>}
   */
  async function runManualDeployLocked(pinned) {
    /** @type {any} */
    const policy = await resolveEffective({
      repo: deps.repo,
      target_sha: pinned.target_sha,
      kind: 'deploy',
      gitRun: deps.gitRun
    });
    // An unreadable declaration is not the same fact as an absent one, and the
    // refusal vocabulary has no word for it. Fail closed on the target: what
    // could not be read is a target this run cannot stand on.
    if (!policy || !policy.policy) {
      return { ok: false, reason: 'target_unresolved' };
    }
    if (!policy.policy.deploy) {
      return { ok: false, reason: 'deploy_not_declared' };
    }
    if (optOutOf().deploy) {
      return { ok: false, reason: 'deploy_opted_out' };
    }
    if (deployInFlight(deps.store.snapshot(deps.workspace).repo_operations)) {
      return { ok: false, reason: 'deploy_in_flight' };
    }
    const ancestry = await manualAncestryVerdict(pinned.target_sha);
    if (ancestry !== 'allowed') {
      return { ok: false, reason: ancestry };
    }
    if (pendingRequests(deps.store.snapshot(deps.workspace)).length) {
      return { ok: false, reason: 'deploy_in_flight' };
    }
    const issued = deps.store.issueManualDeployRun(deps.workspace);
    const manual_run_id = issued.ok
      ? deps.store.snapshot(deps.workspace).manual_deploy_seq
      : 0;
    if (!Number.isInteger(manual_run_id) || manual_run_id <= 0) {
      return { ok: false, reason: 'target_unresolved' };
    }
    const predecessor = previousDeployFor(
      deps.store.snapshot(deps.workspace).repo_operations,
      pinned
    );
    /** @type {any} */
    const ensured = await ensureDeployLocked({
      source: 'manual',
      manual_run_id,
      target_base: pinned.target_base,
      target_sha: pinned.target_sha,
      subjects: [{ bead_id: 'manual', merged_sha: pinned.target_sha }],
      ...(typeof pinned.expected_target_sha === 'string'
        ? { expected_target_sha: pinned.expected_target_sha }
        : {})
    });
    // A record that exists is the answer, whatever the run then did with it:
    // the script's own failure belongs on its card, not on the click.
    if (typeof ensured.operation_id === 'string' && ensured.operation_id) {
      if (predecessor && predecessor !== ensured.operation_id) {
        deps.store.supersedeRepoOperation(deps.workspace, {
          operation_id: predecessor,
          successor_id: ensured.operation_id
        });
      }
      return { ok: true, operation_id: ensured.operation_id };
    }
    // The opt-out is re-read after the async policy and containment checks, so
    // a workspace that turned it on mid-flight lands here as an INERT result.
    // It is a different fact from an undeclared lane and must keep its own
    // word, so it is mapped before the generic inert reason.
    if (ensured.opted_out === true) {
      return { ok: false, reason: 'deploy_opted_out' };
    }
    if (
      ensured.code === 'target_moved' ||
      ensured.code === 'deploy_in_flight' ||
      ensured.code === 'repo_operation_busy'
    ) {
      return { ok: false, reason: ensured.code };
    }
    return {
      ok: false,
      reason:
        ensured.code === 'remote_history_not_monotonic'
          ? 'remote_history_not_monotonic'
          : ensured.inert === true
            ? 'deploy_not_declared'
            : 'target_unresolved'
    };
  }

  /**
   * Compare the deploy worktree HEAD with the pinned tip (UI-s582 §3.4). All
   * three monotonic relations are ALLOWED — equal, HEAD already ahead, HEAD
   * behind — because a manual run means redeploy, not "deliver if missing".
   * Only genuinely divergent histories are refused, and a probe that cannot
   * decide fails closed on the target.
   *
   * @param {string} target_sha
   * @returns {Promise<'allowed'|'remote_history_not_monotonic'|'target_unresolved'>}
   */
  async function manualAncestryVerdict(target_sha) {
    if (typeof deploy_worktree.readState !== 'function') {
      return 'allowed';
    }
    /** @type {any} */
    let state;
    try {
      state = await deploy_worktree.readState({ repo: deps.repo });
    } catch {
      return 'target_unresolved';
    }
    if (!state || state.ok !== true) {
      return 'target_unresolved';
    }
    // No worktree yet (the pre-bootstrap state) — there is no HEAD to diverge
    // from, so alignment creates it at the tip.
    if (typeof state.head !== 'string' || state.head.length === 0) {
      return 'allowed';
    }
    if (state.head === target_sha) {
      return 'allowed';
    }
    const target_is_ancestor = await ancestryStatus(target_sha, state.head);
    if (target_is_ancestor === 'unknown') {
      return 'target_unresolved';
    }
    if (target_is_ancestor === 'ancestor') {
      return 'allowed';
    }
    const head_is_ancestor = await ancestryStatus(state.head, target_sha);
    if (head_is_ancestor === 'unknown') {
      return 'target_unresolved';
    }
    return head_is_ancestor === 'ancestor'
      ? 'allowed'
      : 'remote_history_not_monotonic';
  }

  /**
   * Only the saved quick_fix admission may run early. Leave retries and
   * recovery of partial launches to the periodic pass.
   *
   * @param {string} operation_id
   */
  async function wakeDeploy(operation_id) {
    const { workspace } = deps;
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      const queue = deps.store.snapshot(workspace);
      const operation = queue.repo_operations[operation_id];
      if (
        !operation ||
        operation.state !== 'queued' ||
        nextDeploy(queue) !== operation_id
      ) {
        return;
      }
      if (
        operation.source === 'manual' ||
        !operation.target_sha ||
        operation.execution_hold ||
        operation.retry?.consumed_key ||
        operation.deploy_launch_requested_at !== undefined ||
        operationBlocked(queue, operation_id) ||
        runner.readLaunchMarker(workspace, operation_id, operation.attempt_id)
      ) {
        return;
      }
      await launchQueued(workspace, operation_id, operation);
    } finally {
      release();
    }
  }

  /**
   * Relaunch one queued record from its own pinned identity (restart path).
   * Caller holds the repo-operation lock.
   *
   * @param {string} workspace
   * @param {string} operation_id
   * @param {any} operation
   */
  async function launchQueued(workspace, operation_id, operation) {
    if (beforePressureCheck(operation)) {
      return;
    }
    const retry = operation.state === 'retry_pending';
    const manual = operation.source === 'manual';
    // A retry re-runs the SAME command at the SAME target the first attempt
    // failed at (contract §3.2). Re-binding would resolve the remote's CURRENT
    // tip, so a base that moved between the two runs would leave the consumed
    // key pinned to the old SHA while the script executed against a new one —
    // a different command wearing the first one's retry budget. A MANUAL record
    // pins for the same reason one step earlier: the person authorized THIS
    // tip, and a record queued behind another operation must not silently
    // become a deploy of whatever landed since. The pinned SHA is authority in
    // both cases; its absence fails closed rather than falling back to a fresh
    // bind.
    // A cleanup retry successor (UI-btsr §3.2) keeps the tip its retry pinned
    // and, like a manual run, runs even where the worktree HEAD already holds
    // it. Every deploy record written since UI-ymcx pins its target, which is
    // its policy SHA; only an automatic record written before that has no pin
    // and binds here, and its recorded script is checked against that tip below.
    const retry_successor = typeof operation.retry_of === 'string';
    const pinned_target =
      typeof operation.target_sha === 'string' && operation.target_sha
        ? operation.target_sha
        : null;
    /** @type {{ ok: boolean, code?: string, target_sha?: string }} */
    const bound =
      pinned_target !== null
        ? { ok: true, target_sha: pinned_target }
        : retry || manual
          ? {
              ok: false,
              code: retry
                ? 'repo_ops_retry_target_missing'
                : 'manual_target_missing'
            }
          : await deploy_worktree.bindTarget({
              repo: deps.repo,
              base: operation.target_base
            });
    if (!bound.ok || typeof bound.target_sha !== 'string') {
      if (retry) {
        await settleConsumedRetry(workspace, {
          operation_id,
          blocked_reason: bound.code || 'repo_ops_target_unresolved'
        });
      } else {
        await settleFailure(workspace, operation, operation_id, {
          code: bound.code || 'repo_ops_target_unresolved'
        });
      }
      return;
    }
    /** @type {any} */
    const policy = await resolveEffective({
      repo: deps.repo,
      target_sha: bound.target_sha,
      kind: 'deploy',
      gitRun: deps.gitRun
    });
    // A record written before UI-ymcx names its previous base's script. Its
    // target declares another one, so it ends here instead of re-running that
    // old script.
    /** @type {any} */
    const declaration = policy.policy?.deploy || null;
    if (
      !declaration ||
      declaration.mode !== operation.script_mode ||
      declaration.blob_sha !== operation.script_blob_sha
    ) {
      if (retry) {
        await settleConsumedRetry(workspace, {
          operation_id,
          blocked_reason: 'repo_ops_policy_drift'
        });
      } else {
        await settleFailure(workspace, operation, operation_id, {
          code: 'repo_ops_policy_drift'
        });
      }
      return;
    }
    await launchRecorded(workspace, operation_id, {
      declaration,
      target_sha: bound.target_sha,
      retry,
      ...(manual ? { manual: true } : {}),
      ...(retry_successor ? { retry_successor: true } : {})
    });
  }

  /**
   * Recreate the pinned verify script and respawn it in the still-owned candidate
   * checkout. The retry key is consumed only after policy/materialization checks
   * succeed and immediately before the runner invocation.
   *
   * @param {string} workspace
   * @param {string} operation_id
   * @param {any} operation
   */
  async function launchVerifyRetry(workspace, operation_id, operation) {
    const policy_target = operation.verify_head_sha || operation.target_sha;
    if (
      typeof policy_target !== 'string' ||
      typeof operation.target_sha !== 'string' ||
      typeof operation.deploy_worktree !== 'string'
    ) {
      await settleConsumedRetry(workspace, {
        operation_id,
        blocked_reason: 'verify_retry_input_missing'
      });
      return;
    }
    // A foreign verify is recorded under its target checkout (UI-k467 §3.5);
    // every workspace record carries this coordinator's repo here.
    const op_repo =
      typeof operation.repo_id === 'string' && operation.repo_id.length > 0
        ? operation.repo_id
        : deps.repo;
    /** @type {any} */
    const policy = await resolveEffective({
      repo: op_repo,
      previous_sha: operation.effective_base_sha,
      target_sha: policy_target,
      kind: 'verify',
      gitRun: deps.gitRun
    });
    const declaration = policy.policy?.verify || null;
    if (
      !declaration ||
      declaration.identity_invalid ||
      declaration.mode !== operation.script_mode ||
      declaration.blob_sha !== operation.script_blob_sha
    ) {
      await settleConsumedRetry(workspace, {
        operation_id,
        blocked_reason: 'repo_ops_policy_drift'
      });
      return;
    }
    const script = await transition.materialize({
      workspace,
      repo: op_repo,
      operation_id,
      blob_sha: declaration.blob_sha,
      mode: declaration.mode
    });
    if (!script.ok || typeof script.path !== 'string') {
      await settleConsumedRetry(workspace, {
        operation_id,
        blocked_reason: 'verify_script_materialize_failed'
      });
      return;
    }
    // Shelving can change while policy and script materialization await.
    if (operationBlocked(deps.store.snapshot(workspace), operation_id)) {
      return;
    }
    await spawnRecorded(workspace, operation_id, operation, {
      script_path: script.path,
      cwd: operation.deploy_worktree,
      target_sha: operation.target_sha,
      target_tree: operation.target_tree,
      deploy_worktree: operation.deploy_worktree,
      timeout_ms: declaration.timeout_ms,
      retry: true
    });
  }

  /**
   * @param {string} operation_id
   */
  function observe(operation_id) {
    return (
      deps.store.snapshot(deps.workspace).repo_operations[operation_id] || null
    );
  }

  /**
   * A captured start comes from ps (seconds), while the handshake is written
   * by the supervisor in milliseconds. The exit must match the latter exactly.
   *
   * @param {RepoOperation} op
   * @param {NonNullable<ReturnType<typeof runner.readLaunchMarker>>} launch
   */
  function matchesLaunch(op, launch) {
    const identity = op.process_identity;
    return (
      !!op.target_sha &&
      launch.target_sha === op.target_sha &&
      !!launch.log_path &&
      (!op.log_path || launch.log_path === op.log_path) &&
      launch.pid > 1 &&
      launch.pgid === launch.pid &&
      Number.isSafeInteger(launch.started_at) &&
      launch.started_at > 0 &&
      (!identity ||
        (launch.pid === identity.pid &&
          launch.pgid === identity.pgid &&
          Math.abs(launch.started_at - identity.started_at) <=
            DEFAULT_START_TOLERANCE_MS)) &&
      (!op.retry?.consumed_key ||
        (typeof op.retry.first_failed_at === 'number' &&
          launch.started_at >= op.retry.first_failed_at))
    );
  }

  /**
   * @param {RemovalObservation} input
   * @param {RepoOperation} op
   */
  function sameSelection(input, op) {
    return (
      input.expected_revision ===
        deps.store.snapshot(deps.workspace).revision &&
      input.state === op.state &&
      input.execution_hold === (op.execution_hold ?? null) &&
      input.hold_reason === (op.hold_reason ?? null) &&
      deps.manualOperationAllowed?.() !== false
    );
  }

  /**
   * Read both paths strictly. A malformed file is not an absent handshake.
   *
   * @param {string} id
   * @param {RepoOperation} op
   */
  function invocationEvidence(id, op) {
    const launch = runner.readLaunchMarker(
      deps.workspace,
      id,
      op.attempt_id,
      true
    );
    const marker = runner.readMarker(deps.workspace, id, op.attempt_id, true);
    let problem = null;
    if (launch && !matchesLaunch(op, launch)) {
      problem = 'launch_identity_mismatch';
    } else if (
      marker &&
      (!launch ||
        marker.target_sha !== op.target_sha ||
        marker.started_at !== launch.started_at ||
        !Number.isSafeInteger(marker.finished_at) ||
        marker.finished_at < marker.started_at ||
        ((op.exit_code !== null || op.signal !== null) &&
          (op.execution_hold || !op.retry?.consumed_key) &&
          (op.exit_code !== marker.exit_code || op.signal !== marker.signal)))
    ) {
      problem = 'marker_identity_mismatch';
    } else if (marker?.cleanup_unconfirmed && !scriptGone(launch)) {
      problem = 'group_exit_unconfirmed';
    }
    return { launch, marker, problem };
  }

  /**
   * The old, timeout-less verify shape is also the shape just after a launch
   * claim. Only an unconsumed registration distinguishes those two states.
   *
   * @param {RepoOperation} op
   * @param {ReturnType<typeof invocationEvidence>} evidence
   */
  function individualWaitRefusal(op, { launch, marker }) {
    const retry = op.retry;
    if (
      op.execution_hold ||
      op.process_identity ||
      (op.started_at !== null && op.state === 'queued') ||
      op.finished_at !== null ||
      op.deploy_launch_requested_at !== undefined ||
      op.cancel_request ||
      op.recovery?.outcome_uncertain ||
      retry?.absorbed ||
      retry?.consumed_key ||
      retry?.outcome === 'consumed' ||
      retry?.outcome === 'absorbed'
    ) {
      return 'launch_unconfirmed';
    }
    if (op.state === 'queued') {
      const registered =
        op.kind === 'verify'
          ? op.verify_wait_attempt_id === op.attempt_id &&
            op.verify_head_sha &&
            op.target_tree &&
            op.deploy_worktree
          : op.deploy_order && op.deploy_order > 0;
      return registered &&
        !launch &&
        !marker &&
        !op.log_path &&
        !op.log_digest &&
        !op.failure &&
        op.exit_code === null &&
        op.signal === null &&
        (!retry ||
          (!retry.first_failure &&
            retry.first_failed_at === null &&
            !retry.first_fingerprint &&
            retry.consumed_key === null))
        ? null
        : 'launch_unconfirmed';
    }
    return op.state === 'retry_pending' &&
      retry?.outcome === 'pending' &&
      retry.first_failure &&
      retry.first_failure.fingerprint === retry.first_fingerprint &&
      (retry.first_failure.interrupted ||
        retry.first_failure.code === 'timeout') &&
      retry.consumed_key === null &&
      launch &&
      marker &&
      !marker.cancelled &&
      op.log_path === launch.log_path &&
      typeof retry.first_failed_at === 'number' &&
      marker.finished_at <= retry.first_failed_at &&
      marker.exit_code === op.exit_code &&
      marker.signal === op.signal &&
      (marker.signal || (marker.exit_code !== null && marker.exit_code !== 0))
      ? null
      : 'previous_exit_unconfirmed';
  }

  /**
   * Inspect exactly one invocation without entering reconcile, which may
   * launch new work, send a signal again or start a repair conversation.
   *
   * @param {RemovalRequest} input
   * @param {()=>boolean} [attached]
   * @returns {Promise<RemovalResult>}
   */
  async function removeOperation(input, attached = () => true) {
    const { workspace, repo, store } = deps;
    const id = input.operation_id;
    const stale = { ok: false, code: 'selection_changed' };
    const release = await deps.locks.repoOperationLock(repo);
    try {
      const queue = store.snapshot(workspace);
      let op = queue.repo_operations[id];
      if (!op) {
        const receipt = queue.manual_deploy_requests.find(
          (row) => row.operation_id === id && row.repo_id === repo
        );
        return {
          ok: false,
          code: receipt?.execution_id
            ? 'execution_unconfirmed'
            : 'repo_operation_missing'
        };
      }
      /** @type {RemovalObservation} */
      let observed = input;
      const current = () => attached() && sameSelection(observed, op);
      if (!input.attempt_id || !op.attempt_id) {
        return { ok: false, code: 'launch_identity_missing' };
      }
      if (
        !current() ||
        input.repo_id !== repo ||
        op.repo_id !== repo ||
        !['verify', 'deploy'].includes(op.kind) ||
        op.superseded_by ||
        op.covered_by ||
        retrySuccessorOf(queue.repo_operations, id) ||
        op.target_sha !== input.target_sha ||
        op.attempt_id !== input.attempt_id ||
        (op.manual_request &&
          !queue.manual_deploy_requests.some(
            (receipt) =>
              receipt.operation_id === op.manual_request &&
              receipt.execution_id === id &&
              receipt.repo_id === repo &&
              !receipt.failure &&
              receipt.cancelled_at === undefined
          ))
      ) {
        return stale;
      }
      if (input.action === 'stop_condition') {
        const schedule = conditionWaitSchedule(
          queue.repo_operations,
          id,
          conditionWait()
        );
        if (
          input.confirmed !== true ||
          !schedule ||
          op.execution_hold ||
          conditionWaitState(schedule, now()) === 'expired'
        ) {
          return stale;
        }
        return store.dismissRepoOperation(workspace, {
          operation_id: id,
          by: 'user'
        }).ok
          ? { ok: true, applied: true }
          : stale;
      }
      const deployment_held = op.execution_hold === 'deployment_unconfirmed';
      if (
        !['queued', 'running', 'retry_pending'].includes(op.state) ||
        (deployment_held && input.action !== 'recheck') ||
        !['recheck', 'cancel_wait'].includes(input.action)
      ) {
        return stale;
      }
      if (!op.target_sha || op.deploy_evidence_invalid) {
        return { ok: false, code: 'target_unresolved' };
      }
      if (deployment_held) {
        if (
          await settleFromEffect(id, op, { selected: current, force: true })
        ) {
          return { ok: true, applied: true };
        }
        return op.hold_reason
          ? stale
          : { ok: false, code: 'execution_unconfirmed' };
      }
      if (
        op.retry?.absorbed ||
        op.retry?.outcome === 'absorbed' ||
        (op.retry?.outcome === 'consumed' && !op.retry.consumed_key)
      ) {
        return { ok: false, code: 'launch_unconfirmed' };
      }
      const lock =
        op.kind === 'deploy'
          ? await deployLock({
              repo,
              nonblocking: true,
              timeout_ms: op.timeout_ms ?? DEFAULT_REPO_OPS_TIMEOUT_MS
            })
          : null;
      if (lock && !lock.ok) {
        return { ok: false, code: lock.code };
      }
      try {
        if (!current()) {
          return stale;
        }
        let evidence;
        let live = null;
        try {
          evidence = invocationEvidence(id, op);
          if (
            input.action === 'recheck' &&
            op.state !== 'retry_pending' &&
            !evidence.problem &&
            evidence.launch &&
            !evidence.marker
          ) {
            live = runner.processController.probe(
              op.process_identity ?? evidence.launch
            ).state;
            if (live !== 'owned') {
              // The supervisor publishes the exit atomically before dying.
              // Re-read both files while the same selection is locked.
              const latest = invocationEvidence(id, op);
              if (!isDeepStrictEqual(latest.launch, evidence.launch)) {
                return { ok: false, code: 'launch_identity_mismatch' };
              }
              evidence = latest;
            }
          }
        } catch {
          return { ok: false, code: 'execution_unconfirmed' };
        }
        const { launch, marker, problem } = evidence;
        if (problem) {
          return { ok: false, code: problem };
        }
        if (marker?.cancelled && !op.cancel_request) {
          return { ok: false, code: 'marker_identity_mismatch' };
        }
        if (
          op.state === 'retry_pending' ||
          (op.state === 'queued' && !launch)
        ) {
          if (canCancel(id, op, evidence)) {
            return input.action === 'recheck'
              ? { ok: true, applied: false }
              : stale;
          }
          const refusal = individualWaitRefusal(op, evidence);
          if (refusal) {
            return { ok: false, code: refusal };
          }
          if (op.state === 'retry_pending' && op.kind === 'deploy') {
            if (input.action !== 'recheck') {
              return stale;
            }
            holdExecution(
              id,
              op,
              'deployment_unconfirmed',
              op.retry?.first_failure?.code === 'timeout'
                ? 'timeout:retry_pending'
                : 'interrupted:retry_pending',
              marker ?? undefined
            );
            return { ok: true, applied: true };
          }
          const { bead_ids } = operationImpact(queue.repo_operations, op);
          if (input.action === 'recheck') {
            return { ok: true, applied: false, bead_ids };
          }
          if (
            input.confirmed !== true ||
            !isDeepStrictEqual(input.bead_ids, bead_ids)
          ) {
            return stale;
          }
          const result = await cancelLocked(id, queue.revision, undefined, op);
          return result.ok ? { ok: true, applied: true } : stale;
        }
        if (input.action !== 'recheck') {
          return stale;
        }
        if (
          !launch ||
          !launch.log_path ||
          (op.state === 'running' && (!op.process_identity || !op.log_path))
        ) {
          return { ok: false, code: 'launch_identity_missing' };
        }
        if (!marker && live !== 'owned') {
          if (live === 'unknown' || !scriptGone(launch)) {
            return { ok: false, code: 'group_exit_unconfirmed' };
          }
          if (op.kind !== 'deploy' || op.state !== 'running') {
            return { ok: false, code: 'marker_missing' };
          }
          holdExecution(id, op, 'deployment_unconfirmed', 'marker_missing');
          return { ok: true, applied: true };
        }
        if (op.state === 'queued' || (!marker && op.execution_hold)) {
          const adopted = store.startRepoOperation(workspace, {
            operation_id: id,
            attempt_id: op.attempt_id,
            process_identity: op.process_identity ?? launch,
            log_path: launch.log_path,
            started_at: op.started_at ?? launch.started_at,
            observed_cleanup: op.hold_reason
          });
          if (!adopted.ok) {
            return stale;
          }
          if (!marker) {
            return { ok: true, applied: true };
          }
          // A crash can leave both files next to a still-queued record.
          // Finish this observation on exactly the invocation we just adopted.
          op = adopted.queue.repo_operations[id];
          observed = {
            expected_revision: adopted.queue.revision,
            state: op.state,
            execution_hold: op.execution_hold ?? null,
            hold_reason: op.hold_reason ?? null
          };
        }
        if (!marker) {
          return { ok: true, applied: false };
        }
        const unchanged = () =>
          current() && isDeepStrictEqual(evidence, invocationEvidence(id, op));
        if (marker.cancelled && op.cancel_request) {
          if (
            op.cancel_request.pid !== launch.pid ||
            op.cancel_request.started_at !== op.process_identity?.started_at
          ) {
            return stale;
          }
          if (op.kind === 'deploy') {
            const aligned = await progressTargetAligned(op.target_sha);
            if (!unchanged()) {
              return stale;
            }
            holdExecution(
              id,
              op,
              'deployment_unconfirmed',
              aligned.ok
                ? 'cancelled:aligned'
                : 'cancelled:alignment_unconfirmed',
              marker
            );
          } else {
            await settleUserCancel(workspace, op, id, marker, op.hold_reason);
          }
        } else if (
          marker.exit_code === 0 &&
          !marker.signal &&
          !marker.timed_out &&
          !marker.cancelled &&
          (marker.raw_exit_code == null || marker.raw_exit_code === 0)
        ) {
          if (op.kind === 'deploy' && op.source === 'automatic') {
            if (
              await settleAutomaticDeploy(id, op, launch, marker, unchanged)
            ) {
              await sweepDescendantCoverage(workspace, id);
              transition.reclaim(workspace, id);
            }
          } else {
            await settleFromMarker(workspace, op, id, marker, unchanged);
          }
        } else if (
          op.kind === 'verify' &&
          !marker.cancelled &&
          (marker.signal ||
            (marker.exit_code !== null && marker.exit_code !== 0))
        ) {
          if (!(await holdForSeat(workspace, op, id, marker))) {
            await settleFailure(
              workspace,
              op,
              id,
              {
                code: marker.exit_code === 124 ? 'timeout' : 'script_failed',
                exit_code: marker.exit_code,
                signal: marker.signal,
                started_at: marker.started_at,
                finished_at: marker.finished_at
              },
              true
            );
          }
          await verify_checkout.cleanup({
            repo,
            path: op.deploy_worktree,
            cancelled: true
          });
        }
        if (
          op.kind === 'deploy' &&
          unchanged() &&
          !(await settleFromEffect(id, op, {
            selected: unchanged,
            lock_held: true,
            force: true
          })) &&
          unchanged()
        ) {
          holdExecution(
            id,
            op,
            'deployment_unconfirmed',
            marker.timed_out || marker.exit_code === 124
              ? 'timeout:ended'
              : marker.exit_code === 0
                ? 'deployment_readback_failed'
                : 'interrupted:ended',
            marker
          );
        }
        const result = observe(id);
        return result &&
          (result.execution_hold === 'deployment_unconfirmed' ||
            ['succeeded', 'cancelled', 'failed'].includes(result.state))
          ? { ok: true, applied: true }
          : { ok: false, code: 'execution_unconfirmed' };
      } finally {
        await lock?.release();
      }
    } finally {
      release();
    }
  }

  /**
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {ReturnType<typeof invocationEvidence>} [evidence]
   */
  function canCancel(operation_id, operation, evidence) {
    if (
      operation.repo_id !== deps.repo ||
      (operation.kind !== 'verify' && operation.kind !== 'deploy') ||
      operation.execution_hold ||
      operation.process_identity ||
      operation.finished_at !== null ||
      operation.superseded_by ||
      operation.recovery?.outcome_uncertain
    ) {
      return false;
    }
    if (operation.state === 'queued') {
      if (
        operation.retry ||
        operation.started_at !== null ||
        operation.deploy_launch_requested_at !== undefined ||
        (operation.kind === 'verify' &&
          operation.verify_wait_timeout_ms === undefined)
      ) {
        return false;
      }
    } else if (
      operation.state !== 'retry_pending' ||
      operation.retry?.outcome !== 'pending' ||
      !operation.retry.first_failure ||
      operation.retry.first_failure.interrupted ||
      operation.retry.first_failure.code === 'timeout' ||
      (operation.exit_code === null && operation.signal === null) ||
      operation.retry.absorbed ||
      operation.retry.consumed_key !== null ||
      operation.retry.first_failed_at === null
    ) {
      return false;
    }
    const { workspace } = deps;
    let launch;
    let marker;
    try {
      launch = evidence
        ? evidence.launch
        : runner.readLaunchMarker(
            workspace,
            operation_id,
            operation.attempt_id,
            true
          );
      marker = evidence
        ? evidence.marker
        : runner.readMarker(
            workspace,
            operation_id,
            operation.attempt_id,
            true
          );
    } catch {
      return false;
    }
    if (!launch && !marker) {
      return true;
    }
    // An automatic retry reuses both marker paths. Only a matching, completed
    // first invocation can still have its handshake while waiting for retry.
    return (
      operation.state === 'retry_pending' &&
      !!launch &&
      !!marker &&
      launch.started_at === marker.started_at &&
      launch.target_sha === operation.target_sha &&
      launch.log_path === operation.log_path &&
      marker.finished_at >= marker.started_at &&
      marker.finished_at <= (operation.retry?.first_failed_at ?? 0) &&
      marker.exit_code === operation.exit_code &&
      marker.signal === operation.signal
    );
  }

  /**
   * Shared verification can gain PR bindings after its initial subjects freeze.
   * A retry also serves waiters that still name its predecessor.
   *
   * @param {import('./queue-store.js').Queue} queue
   */
  function cancellationTargets(queue) {
    const targets = Object.entries(queue.repo_operations).flatMap(
      ([operation_id, operation]) => {
        if (!canCancel(operation_id, operation)) {
          return [];
        }
        const { bead_ids } = operationImpact(queue.repo_operations, operation);
        return [
          {
            operation_id,
            kind: operation.kind,
            state: operation.state,
            bead_ids
          }
        ];
      }
    );
    for (const row of pendingRequests(queue)) {
      targets.push({
        operation_id: row.operation_id,
        kind: 'deploy',
        state: 'queued',
        bead_ids: []
      });
    }
    return targets;
  }

  /**
   * A successful verification on another base retires the old retry only.
   * It never supplies a success receipt for the original candidate.
   *
   * @param {import('./queue-store.js').Queue} queue
   * @param {import('./queue-store.js').RepoOperation} op
   */
  function retryReplaced(queue, op) {
    const bindings = Object.entries(op.pr_verifications ?? {});
    if (
      op.kind !== 'verify' ||
      op.source !== 'automatic' ||
      op.target === 'base_only' ||
      op.verify_stage === 'post_merge' ||
      !op.verify_head_sha ||
      op.target_sha !== op.verify_head_sha ||
      !bindings.length ||
      !op.subjects.every((s) =>
        bindings.some(
          ([id, b]) => id === s.bead_id && b.head_sha === s.merged_sha
        )
      ) ||
      !op.verify_head_shas.every((head) =>
        bindings.some(([, b]) => b.head_sha === head)
      )
    ) {
      return false;
    }
    const successes = Object.values(queue.repo_operations).filter(
      (next) =>
        next.kind === 'verify' &&
        next.source === 'automatic' &&
        provenSuccess(next) &&
        !next.execution_hold &&
        !next.superseded_by &&
        next.target !== 'base_only' &&
        next.verify_stage !== 'post_merge' &&
        next.verify_head_sha &&
        next.target_sha === next.verify_head_sha &&
        next.repo_id === op.repo_id &&
        next.target_base === op.target_base &&
        next.effective_base_sha !== op.effective_base_sha &&
        next.requested_at > op.requested_at
    );
    return bindings.every(([id, prior]) =>
      successes.some((next) => {
        const current = next.pr_verifications?.[id];
        return (
          current &&
          current.pr_number === prior.pr_number &&
          current.pr_url === prior.pr_url &&
          current.head_sha === prior.head_sha &&
          current.at > prior.at
        );
      })
    );
  }

  /**
   * @param {string} operation_id
   * @param {number} expected_revision
   * @param {'newer_verify'} [reason]
   * @param {RepoOperation} [verified] - Exact row checked by the individual removal immediately before this write.
   */
  async function cancelLocked(
    operation_id,
    expected_revision,
    reason,
    verified
  ) {
    const result = deps.store.cancelRepoOperation(deps.workspace, {
      operation_id,
      expected_revision,
      reason,
      repo_id: deps.repo,
      canCancel: (operation) =>
        verified
          ? isDeepStrictEqual(operation, verified)
          : canCancel(operation_id, operation)
    });
    const operation = result.queue.repo_operations[operation_id];
    if (result.ok && operation?.kind === 'verify') {
      try {
        transition.reclaim(deps.workspace, operation_id);
        await verify_checkout.cleanup({
          repo: deps.repo,
          path: operation.deploy_worktree,
          cancelled: true
        });
      } catch (error) {
        log('cancelled verify cleanup failed for %s: %o', operation_id, error);
      }
    }
    return result;
  }

  /**
   * @param {string} operation_id
   * @param {number} expected_revision
   */
  async function cancel(operation_id, expected_revision) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      if (deps.manualOperationAllowed?.() === false) {
        return {
          ok: false,
          conflict: false,
          reason: 'no_attachment',
          queue: deps.store.snapshot(deps.workspace)
        };
      }
      return await cancelLocked(operation_id, expected_revision);
    } finally {
      release();
      refreshNotices();
    }
  }

  /**
   * Stop one running verify or deploy at a person's confirmed request. The
   * request names the repository, operation, attempt and the invocation's
   * start (`started_at`) and supervisor `pid`; a retry reuses the attempt id
   * and may start in the same second, so the pair keeps an old screen from
   * stopping a newer run. Only the durable request and the
   * signal happen here — settlement waits for the supervisor's marker, so the
   * record says `cancelled` only after the script group is gone.
   *
   * @param {{ operation_id: string, attempt_id: string, repo_id: string, started_at?: number, pid?: number, confirmed?: boolean, expected_revision?:number, target_sha?:string|null }} input
   * @returns {Promise<{ ok: true, operation_id: string, already_requested?: true } | { ok: false, code: string }>}
   */
  async function cancelRunning(input) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      if (input.confirmed !== true) {
        return { ok: false, code: 'repo_operation_cancel_unconfirmed' };
      }
      const operation = observe(input.operation_id);
      if (
        !operation ||
        input.repo_id !== deps.repo ||
        operation.repo_id !== input.repo_id ||
        (operation.kind !== 'verify' && operation.kind !== 'deploy')
      ) {
        return { ok: false, code: 'repo_operation_missing' };
      }
      if (
        operation.attempt_id !== input.attempt_id ||
        deps.manualOperationAllowed?.() === false ||
        (input.expected_revision !== undefined &&
          (deps.store.snapshot(deps.workspace).revision !==
            input.expected_revision ||
            operation.target_sha !== input.target_sha)) ||
        operation.superseded_by
      ) {
        return { ok: false, code: 'repo_operation_cancel_stale' };
      }
      if (operation.state !== 'running') {
        return {
          ok: false,
          code:
            operation.state === 'queued' || operation.state === 'retry_pending'
              ? 'repo_operation_not_running'
              : 'repo_operation_finished'
        };
      }
      if (operation.execution_hold) {
        return { ok: false, code: 'repo_operation_held' };
      }
      const identity = operation.process_identity;
      if (
        !identity ||
        (input.started_at !== undefined &&
          identity.started_at !== input.started_at) ||
        (input.pid !== undefined && identity.pid !== input.pid)
      ) {
        return { ok: false, code: 'repo_operation_cancel_stale' };
      }
      const request = operation.cancel_request;
      if (request) {
        if (
          request.pid !== identity.pid ||
          request.started_at !== identity.started_at
        ) {
          return { ok: false, code: 'repo_operation_cancel_stale' };
        }
        return {
          ok: true,
          operation_id: input.operation_id,
          already_requested: true
        };
      }
      // The script already exited and only settlement is pending: the
      // completion wins and is recorded as it ended.
      if (
        runner.readMarker(
          deps.workspace,
          input.operation_id,
          operation.attempt_id,
          input.expected_revision !== undefined
        )
      ) {
        return { ok: false, code: 'repo_operation_finishing' };
      }
      const launch = runner.readLaunchMarker(
        deps.workspace,
        input.operation_id,
        operation.attempt_id,
        input.expected_revision !== undefined
      );
      if (!launch?.cancel || launch.pid !== identity.pid) {
        return { ok: false, code: 'repo_operation_cancel_unsupported' };
      }
      if (
        input.expected_revision !== undefined &&
        !matchesLaunch(operation, launch)
      ) {
        return { ok: false, code: 'launch_identity_mismatch' };
      }
      if (runner.processController.probe(identity).state !== 'owned') {
        return { ok: false, code: 'repo_operation_finishing' };
      }
      const recorded = deps.store.requestRepoOperationCancel(deps.workspace, {
        operation_id: input.operation_id,
        attempt_id: operation.attempt_id,
        repo_id: operation.repo_id,
        pid: identity.pid,
        started_at: identity.started_at
      });
      if (!recorded.ok) {
        return { ok: false, code: 'repo_operation_cancel_stale' };
      }
      // A lost signal is repeated by reconciliation from the durable request.
      runner.cancel(identity);
      return { ok: true, operation_id: input.operation_id };
    } finally {
      release();
    }
  }

  /**
   * The record a result read stands for: the end of the retry chain the given
   * id starts (UI-btsr §3.3), so a wait handed a failure a person's retry
   * already replaced reads the run in flight. Identity for every record
   * without a successor — the pre-merge gate, a foreign target, and every
   * automatic record nobody retried.
   *
   * @param {string} operation_id
   * @returns {string}
   */
  function currentTipOf(operation_id) {
    return retryTipOf(
      deps.store.snapshot(deps.workspace).repo_operations || {},
      operation_id
    );
  }

  /**
   * @param {string} requested_id - Resolved to its retry chain's tip; the
   * receipt names the record it actually read.
   * @param {string} head_sha
   * @param {string} [bead_id] - Whose receipt it is. A result a person forced
   * for this Bead answers here (worker-force-api §3); nobody else reads it.
   * @param {string|null} [merged_sha] - The merge of the row that asks, if
   * there is one: a result forced for another merge does not answer it.
   */
  function verifyReceipt(requested_id, head_sha, bead_id, merged_sha) {
    const operation_id = currentTipOf(requested_id);
    const operation = observe(operation_id);
    const forced = forcedLinkOf(
      deps.store.snapshot(deps.workspace).repo_operations,
      [requested_id, operation_id],
      bead_id,
      merged_sha
    );
    const bound_head_sha =
      typeof head_sha === 'string' && /^[0-9a-f]{40}$/i.test(head_sha)
        ? head_sha.toLowerCase()
        : null;
    if (
      !operation ||
      operation.kind !== 'verify' ||
      operation.source === 'manual' ||
      bound_head_sha === null ||
      !operation.verify_head_shas.includes(bound_head_sha)
    ) {
      return null;
    }
    return {
      operation_id,
      effective_base_sha: operation.effective_base_sha,
      head_sha: bound_head_sha,
      candidate_tree_sha: operation.target_tree,
      script_object_type: operation.script_object_type,
      script_mode: operation.script_mode,
      script_blob_sha: operation.script_blob_sha,
      ok: operation.state === 'succeeded',
      reason:
        operation.state === 'cancelled'
          ? heldForSeat(operation)
            ? SEAT_WAIT_EXPIRED
            : 'repo_operation_cancelled'
          : operation.state === 'failed'
            ? operation.failure?.code || 'verify_failed'
            : operation.state,
      at:
        operation.finished_at || operation.started_at || operation.requested_at,
      state: operation.state === 'cancelled' ? 'failed' : operation.state,
      ...(typeof operation.log_path === 'string'
        ? { log_path: operation.log_path }
        : {}),
      ...(forced
        ? {
            ok: forced.action !== 'fail',
            state: forced.action === 'fail' ? 'failed' : 'succeeded',
            reason: `forced_${forced.action}`,
            forced: /** @type {const} */ (true)
          }
        : {})
    };
  }

  /**
   * A run without a progress channel gives no other sign of life, so a waiter
   * counts its growing output. The first look only sets the starting point.
   *
   * @returns {(operation: any) => boolean} Whether the log grew since the last
   * look.
   */
  function outputWatch() {
    /** @type {{ path: string, size: number }|null} */
    let seen = null;
    return (operation) => {
      const log_path = operation?.log_path;
      if (typeof log_path !== 'string' || log_path.length === 0) {
        return false;
      }
      let size = 0;
      try {
        size = fs.statSync(log_path).size;
      } catch {
        return false;
      }
      const grew =
        seen !== null && size > (seen.path === log_path ? seen.size : 0);
      seen = { path: log_path, size };
      return grew;
    };
  }

  /**
   * Move an observer limit past a wait for a host seat. The supervisor of the
   * run looks at the end of the silence limit, before the grace this budget
   * adds, so look from there on. A later look can miss a wait that has ended.
   *
   * @param {import('./queue-store.js').RepoOperation|null|undefined} operation
   * @param {number} deadline
   * @param {number} budget
   */
  function afterSeatWait(operation, deadline, budget) {
    if (now() < deadline - RECONCILE_GRACE_MS || !operation?.attempt_id) {
      return deadline;
    }
    const waited = sinceSeatWait({
      workspace: workspaceName(operation.repo_id),
      run_id:
        operation.attempt_id +
        (operation.retry?.outcome === 'consumed' ? '/retry' : ''),
      target_sha: operation.target_sha ?? null,
      clock: now
    });
    return waited === null
      ? deadline
      : Math.max(deadline, now() - waited + budget);
  }

  /**
   * @param {string} operation_id
   * @param {{ head_sha?: string, timeout_ms?: number, poll_ms?: number, gate_bead_id?:string, bead_id?: string, merged_sha?: string|null }} [options]
   * - `bead_id` is whose result the caller waits for and `merged_sha` its merge,
   * as in {@link verifyReceipt}.
   */
  async function waitForTerminal(operation_id, options = {}) {
    const head_sha = options.head_sha;
    if (typeof head_sha !== 'string') {
      return null;
    }
    const bead_id = options.bead_id ?? options.gate_bead_id;
    const { merged_sha } = options;
    const initial = verifyReceipt(operation_id, head_sha, bead_id, merged_sha);
    if (initial === null || initial.forced) {
      return initial;
    }
    const pending = observe(initial.operation_id);
    const progress = pending?.timeout_mode === 'progress';
    const budget =
      (options.timeout_ms ??
        pending?.timeout_ms ??
        pending?.verify_wait_timeout_ms ??
        DEFAULT_REPO_OPS_TIMEOUT_MS) + RECONCILE_GRACE_MS;
    let deadline =
      !progress && pending?.verify_wait_timeout_ms === undefined
        ? now() + budget
        : null;
    const poll_ms = options.poll_ms ?? 100;
    const outputGrew = outputWatch();
    while (deadline === null || now() <= deadline) {
      await reconcile(deps.workspace);
      const receipt = verifyReceipt(
        operation_id,
        head_sha,
        bead_id,
        merged_sha
      );
      if (receipt?.forced) {
        return receipt;
      }
      const queue = deps.store.snapshot(deps.workspace);
      // Release the old gate waiter without cancelling the shared execution.
      if (
        options.gate_bead_id &&
        queue.merge_queue.some(
          (entry) =>
            entry.bead_id === options.gate_bead_id && entry.authority?.direct
        )
      ) {
        return null;
      }
      const operation = receipt && queue.repo_operations[receipt.operation_id];
      if (
        !receipt ||
        !operation ||
        !queue.repo_operations[operation_id] ||
        operation.execution_hold ||
        ((operation.state === 'queued' ||
          operation.state === 'retry_pending') &&
          Object.values(queue.repo_operations).some(
            (other) =>
              other.repo_id === operation.repo_id &&
              other.execution_hold === 'cleanup_unconfirmed'
          )) ||
        receipt.script_mode !== initial.script_mode ||
        receipt.script_object_type !== initial.script_object_type ||
        receipt.effective_base_sha !== initial.effective_base_sha ||
        receipt.candidate_tree_sha !== initial.candidate_tree_sha ||
        receipt.script_blob_sha !== initial.script_blob_sha ||
        operation.repo_id !== pending?.repo_id ||
        operation.target_sha !== pending?.target_sha ||
        operation.target_base !== pending?.target_base ||
        shelvedVerify(queue, operation)
      ) {
        return null;
      }
      if (
        operation.state === 'succeeded' ||
        operation.state === 'failed' ||
        operation.state === 'cancelled'
      ) {
        return receipt;
      }
      const grew = outputGrew(operation);
      if (
        !progress &&
        (deadline === null
          ? operation.verify_wait_timeout_ms === undefined
          : grew)
      ) {
        deadline = now() + budget;
      }
      await sleep(poll_ms);
      if (deadline !== null) {
        deadline = afterSeatWait(operation, deadline, budget);
      }
    }
    return null;
  }

  /**
   * Remove this workspace's verify candidates under a foreign target's
   * `<common git dir>/bdui-verify/` that no live operation stands on — the
   * restart recovery of a crash between materialize and prerecord, and the
   * post-merge residue sweep (UI-k467 §3.5–§3.6). Only directories directly
   * under that root are touched; nothing else in the target is.
   *
   * The directory is shared by every rig workspace verifying this target, and
   * only this workspace's records prove an operation finished, so a candidate
   * whose owner marker names another workspace — or names none — is left
   * alone.
   *
   * @param {string} target_repo
   * @returns {Promise<string[]>} The candidate paths removed.
   */
  async function sweepForeignCandidatesLocked(target_repo) {
    const root = await foreignCandidateRoot(target_repo, deps.gitRun);
    if (root === null) {
      return [];
    }
    /** @type {string[]} */
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      return [];
    }
    // Every state but a terminal one may still stand on its candidate.
    const live = new Set(
      Object.values(deps.store.snapshot(deps.workspace).repo_operations || {})
        .filter(
          (/** @type {any} */ operation) =>
            operation &&
            operation.kind === 'verify' &&
            operation.state !== 'succeeded' &&
            operation.state !== 'failed' &&
            typeof operation.deploy_worktree === 'string'
        )
        .map((/** @type {any} */ operation) =>
          path.resolve(operation.deploy_worktree)
        )
    );
    /** @type {string[]} */
    const removed = [];
    for (const name of names) {
      if (name.endsWith(FOREIGN_CANDIDATE_OWNER_SUFFIX)) {
        const orphan = path.join(
          root,
          name.slice(0, -FOREIGN_CANDIDATE_OWNER_SUFFIX.length)
        );
        // A marker whose candidate is already gone (a cleanup interrupted
        // between the two removals) is dropped by its owner only.
        if (
          !fs.existsSync(orphan) &&
          readForeignCandidateOwner(fs, orphan) === deps.workspace
        ) {
          fs.rmSync(foreignCandidateOwnerPath(orphan), { force: true });
        }
        continue;
      }
      const candidate = path.join(root, name);
      if (readForeignCandidateOwner(fs, candidate) !== deps.workspace) {
        continue;
      }
      if (live.has(path.resolve(candidate))) {
        continue;
      }
      await verify_checkout.cleanup({ repo: target_repo, path: candidate });
      removed.push(candidate);
    }
    return removed;
  }

  /**
   * Run the candidate sweep under the repo-operation lock
   * ({@link sweepForeignCandidatesLocked}).
   *
   * @param {{ path: string }} target
   * @returns {Promise<string[]>}
   */
  async function sweepForeignCandidates(target) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      return await sweepForeignCandidatesLocked(target.path);
    } finally {
      release();
    }
  }

  /**
   * @param {string} sha
   * @param {{ current_target_base?: boolean }} [options]
   */
  async function hasConfig(sha, options = {}) {
    const display_generation = options.current_target_base
      ? beginRepoOpsDisplayResolution(deps.workspace)
      : null;
    const resolved = await resolveRepoOps({
      repo: deps.repo,
      sha,
      gitRun: deps.gitRun
    });
    if (display_generation !== null) {
      recordRepoOpsResolution({
        workspace: deps.workspace,
        resolution: resolved,
        base_sha: sha,
        generation: display_generation
      });
    }
    if (resolved.ok === false) {
      return resolved;
    }
    const opt_out = optOutOf();
    // `present`는 선언 사실이므로 opt-out과 무관하게 불변이다. verify를
    // 건너뛰는 workspace는 script를 null로 받아, 호출부가 이미 가진 "verify
    // 선언 없음" 분기를 그대로 탄다 — 새 분기를 만들지 않는다.
    return {
      ok: true,
      present: resolved.config_blob_sha !== null,
      verify_script_path: opt_out.verify
        ? null
        : (resolved.verify?.script ?? null),
      verify_timeout_ms: opt_out.verify
        ? null
        : (resolved.verify?.timeout_ms ?? null),
      verify_opted_out: opt_out.verify,
      deploy_opted_out: opt_out.deploy
    };
  }

  /**
   * @param {{ target_base: string, bead_id: string, merged_sha: string }} subject
   * @param {boolean} [automatic_only]
   */
  function findDeployForSubject(subject, automatic_only = false) {
    if (
      typeof subject.target_base !== 'string' ||
      typeof subject.bead_id !== 'string' ||
      typeof subject.merged_sha !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(subject.merged_sha)
    ) {
      return null;
    }
    const merged_sha = subject.merged_sha.toLowerCase();
    const operations = deps.store.snapshot(deps.workspace).repo_operations;
    const candidates = Object.entries(operations)
      .filter(
        ([, operation]) =>
          operation.repo_id === deps.repo &&
          operation.kind === 'deploy' &&
          (!automatic_only || operation.source !== 'manual') &&
          operation.target_base === subject.target_base &&
          operation.subjects.some(
            (entry) =>
              entry.bead_id === subject.bead_id &&
              entry.merged_sha === merged_sha
          )
      )
      .sort(([left_id, left], [right_id, right]) => {
        const requested_delta = left.requested_at - right.requested_at;
        return requested_delta !== 0
          ? requested_delta
          : left_id.localeCompare(right_id);
      });
    if (candidates.length === 0) {
      return null;
    }
    const request_id = lookupStartOf(candidates);
    return automatic_only ? request_id : retryTipOf(operations, request_id);
  }

  /**
   * The deployments linked to a Bead by the merge commit `from` whose target
   * holds `to` as well. Correcting the Bead's commit keeps them its own: they
   * deliver the change under either name. One that does not hold it, or that
   * nobody can say it of, delivered something else.
   *
   * @param {{ bead_id: string, from: string, to: string }} input
   * @returns {Promise<string[]>}
   */
  async function deploysHolding({ bead_id, from, to }) {
    /** @type {string[]} */
    const held = [];
    for (const [operation_id, operation] of Object.entries(
      deps.store.snapshot(deps.workspace).repo_operations
    )) {
      if (
        operation.repo_id === deps.repo &&
        operation.kind === 'deploy' &&
        operation.target_sha &&
        operation.subjects.some(
          (entry) => entry.bead_id === bead_id && entry.merged_sha === from
        ) &&
        (await ancestryStatus(to, operation.target_sha)) === 'ancestor'
      ) {
        held.push(operation_id);
      }
    }
    return held;
  }

  /**
   * @param {{ target_base: string, bead_id: string, merged_sha: string }} subject
   */
  async function findExactDeployOperation(subject) {
    const operation_id = findDeployForSubject(subject);
    if (operation_id === null) {
      return null;
    }
    // The chain's tip, never a failure a person's retry already replaced
    // (UI-btsr §3.3): a boot resume must wait on the run in flight.
    const operation = deps.store.snapshot(deps.workspace).repo_operations[
      operation_id
    ];
    if (operation.timeout_mode === 'progress' && operation.timeout_ms) {
      return { operation_id, timeout_ms: operation.timeout_ms };
    }
    const resolved = await resolveRepoOps({
      repo: deps.repo,
      sha: operation.effective_base_sha,
      gitRun: deps.gitRun
    });
    const declaration = resolved.ok === false ? null : resolved.deploy;
    if (
      !declaration ||
      declaration.script !== operation.script_path ||
      declaration.mode !== operation.script_mode ||
      declaration.blob_sha !== operation.script_blob_sha ||
      !Number.isInteger(declaration.timeout_ms) ||
      !Number.isFinite(declaration.timeout_ms) ||
      declaration.timeout_ms <= 0
    ) {
      return { operation_id, code: 'repo_operation_timeout_unresolved' };
    }
    return { operation_id, timeout_ms: declaration.timeout_ms };
  }

  /**
   * The post-merge cleanup's verify record for one merged subject, at the end
   * of its retry chain (UI-btsr §3.3). The cleanup verify binds the merge SHA
   * as its subject SHA — the pre-merge gate binds the PR head — so the subject
   * alone tells the two apart. Its stored `verify_head_sha` is the PR head a
   * retry or a restart re-reads when the observation cache has none, and
   * `timeout_ms` is that run's declared timeout, read from its effective base
   * the way {@link findExactDeployOperation} reads a deploy's — null when the
   * declaration there no longer names the recorded script.
   *
   * @param {{ target_base: string, bead_id: string, merged_sha: string }} subject
   * @returns {Promise<{ operation_id: string, head_sha: string|null, state: string, timeout_ms: number|null }|null>}
   */
  async function findCleanupVerifyOperation(subject) {
    if (
      typeof subject.target_base !== 'string' ||
      typeof subject.bead_id !== 'string' ||
      typeof subject.merged_sha !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(subject.merged_sha)
    ) {
      return null;
    }
    const merged_sha = subject.merged_sha.toLowerCase();
    const operations = deps.store.snapshot(deps.workspace).repo_operations;
    const candidates = Object.entries(operations)
      .filter(
        ([, operation]) =>
          operation.repo_id === deps.repo &&
          operation.kind === 'verify' &&
          operation.target_base === subject.target_base &&
          operation.subjects.some(
            (entry) =>
              entry.bead_id === subject.bead_id &&
              entry.merged_sha === merged_sha
          )
      )
      .sort(([left_id, left], [right_id, right]) => {
        const requested_delta = left.requested_at - right.requested_at;
        return requested_delta !== 0
          ? requested_delta
          : left_id.localeCompare(right_id);
      });
    if (candidates.length === 0) {
      return null;
    }
    const operation_id = retryTipOf(operations, lookupStartOf(candidates));
    const operation = operations[operation_id];
    const resolved = await resolveRepoOps({
      repo: deps.repo,
      sha: operation.effective_base_sha,
      gitRun: deps.gitRun
    });
    const declaration = resolved.ok === false ? null : resolved.verify;
    const timeout_ms =
      declaration &&
      declaration.script === operation.script_path &&
      declaration.mode === operation.script_mode &&
      declaration.blob_sha === operation.script_blob_sha &&
      Number.isInteger(declaration.timeout_ms) &&
      declaration.timeout_ms > 0
        ? declaration.timeout_ms
        : null;
    return {
      operation_id,
      head_sha:
        typeof operation.verify_head_sha === 'string'
          ? operation.verify_head_sha
          : null,
      state: operation.state,
      timeout_ms
    };
  }

  /**
   * @param {string} requested_id - Resolved to its retry chain's tip
   * (UI-btsr §3.3); the evidence names the record it actually read.
   * @param {{ target_base: string, merged_sha: string, bead_id?: string, link_bead_id?: string, proven_only?: boolean, covering_operation_id?: string }} subject
   * - `link_bead_id` names whose cleanup asks where `bead_id` would also bind
   * the subject. `proven_only` reads real runs alone, past a result a person
   * forced for this Bead (worker-force-api §3).
   */
  async function deploymentEvidence(requested_id, subject) {
    const operations = deps.store.snapshot(deps.workspace).repo_operations;
    if (subject.covering_operation_id !== undefined) {
      const binding = {
        repo: deps.repo,
        bead_id: subject.bead_id ?? '',
        target_base: subject.target_base,
        merged_sha: subject.merged_sha.toLowerCase()
      };
      const link = linkedQuickfixDeploy(operations, requested_id, binding);
      if (
        !link ||
        link.success_id !== subject.covering_operation_id ||
        !link.success.target_sha
      ) {
        return { state: 'failed', code: 'repo_operation_link_changed' };
      }
      const mismatch = {
        state: 'failed',
        code: 'repo_operation_subject_not_contained'
      };
      const refs = new Set([binding.merged_sha]);
      for (const record of link.chain.values()) {
        if (record.target_sha && record.target_sha !== binding.merged_sha) {
          const contained = await ancestryStatus(
            binding.merged_sha,
            record.target_sha
          );
          if (contained === 'unknown') {
            throw new Error('repo_operation_ancestry_unobservable');
          }
          if (contained !== 'ancestor') {
            return mismatch;
          }
        }
        for (const ref of coverageRefsOf(record)) {
          refs.add(ref);
        }
      }
      for (const ref of refs) {
        if (ref === link.success.target_sha) {
          continue;
        }
        const contained = await ancestryStatus(ref, link.success.target_sha);
        if (contained === 'unknown') {
          throw new Error('repo_operation_ancestry_unobservable');
        }
        if (contained !== 'ancestor') {
          return mismatch;
        }
      }
      const tip = operations[link.tip_id];
      if (tip.covered_by && !(await deliveredBy(tip, link.success))) {
        return { state: 'unknown', code: 'deployment_unconfirmed' };
      }
      if (
        !isDeepStrictEqual(
          link,
          linkedQuickfixDeploy(
            deps.store.snapshot(deps.workspace).repo_operations,
            requested_id,
            binding
          )
        )
      ) {
        return { state: 'unknown', code: 'repo_operation_link_changed' };
      }
      return {
        state: 'succeeded',
        operation_id: link.success_id,
        covered_operation_id: link.tip_id
      };
    }
    const operation_id = retryTipOf(operations, requested_id);
    const operation = operations[operation_id];
    const request = operations[requested_id];
    if (!operation || (subject.bead_id !== undefined && !request)) {
      return { state: 'failed', code: 'repo_operation_missing' };
    }
    const forced = subject.proven_only
      ? null
      : forcedLinkOf(
          operations,
          [requested_id, operation_id],
          subject.bead_id ?? subject.link_bead_id,
          subject.merged_sha
        );
    if (forced) {
      return forced.action === 'fail'
        ? { state: 'failed', operation_id, code: 'forced_fail' }
        : { state: 'succeeded', operation_id, forced: true };
    }
    const cancelled = {
      state: 'failed',
      operation_id,
      code: 'repo_operation_cancelled'
    };
    if (operation.state === 'cancelled') {
      return cancelled;
    }
    if (operation.manual_request) {
      return { state: 'failed', code: 'repo_operation_subject_not_contained' };
    }
    if (subject.bead_id !== undefined) {
      for (const record of new Set([request, operation])) {
        if (
          record.repo_id !== deps.repo ||
          record.kind !== 'deploy' ||
          record.source === 'manual' ||
          record.target_base !== subject.target_base ||
          (record === request &&
            !record.subjects.some(
              (entry) =>
                entry.bead_id === subject.bead_id &&
                entry.merged_sha === subject.merged_sha.toLowerCase()
            ))
        ) {
          return {
            state: 'failed',
            code: 'repo_operation_subject_not_contained'
          };
        }
        if (
          record.target_sha !== null &&
          record.target_sha !== subject.merged_sha.toLowerCase()
        ) {
          const ancestry = await ancestryStatus(
            subject.merged_sha,
            record.target_sha
          );
          if (ancestry === 'unknown') {
            throw new Error('repo_operation_ancestry_unobservable');
          }
          if (ancestry === 'not_ancestor') {
            return {
              state: 'failed',
              code: 'repo_operation_subject_not_contained'
            };
          }
        } else if (record.target_sha === null && record.state === 'succeeded') {
          return {
            state: 'failed',
            code: 'repo_operation_subject_not_contained'
          };
        }
      }
    }
    if (operation.covered_by) {
      const success = operations[operation.covered_by];
      if (
        success &&
        operation.superseded_by === operation.covered_by &&
        operation.target_base === subject.target_base &&
        request.subjects.some(
          (entry) => entry.merged_sha === subject.merged_sha.toLowerCase()
        ) &&
        (await deliveredBy(operation, success))
      ) {
        return {
          state: 'succeeded',
          operation_id: operation.covered_by,
          covered_operation_id: operation_id
        };
      }
      return { state: 'unknown', code: 'deployment_unconfirmed', operation_id };
    }
    if (operation.execution_hold) {
      return {
        state: 'unknown',
        code: operation.execution_hold,
        operation_id,
        target_sha: operation.target_sha
      };
    }
    // A patched success finishes the Bead it was written for, no other work.
    const asks_for = subject.bead_id ?? subject.link_bead_id;
    if (
      provenSuccess(operation) ||
      (operation.state === 'succeeded' &&
        !subject.proven_only &&
        asks_for !== undefined &&
        !borrowsPatchedSuccess(operation, asks_for))
    ) {
      return { state: 'succeeded', operation_id };
    }
    if (
      operation.timeout_mode === 'progress' &&
      operation.state !== 'failed' &&
      !operation.patched
    ) {
      return {
        state: operation.state,
        operation_id,
        ...(subject.bead_id === undefined
          ? {}
          : deployExecutionOf(operation_id, operation))
      };
    }
    const failure = operation.failure;
    for (const [candidate_id, candidate] of Object.entries(operations)) {
      if (
        candidate.kind !== 'deploy' ||
        candidate.repo_id !== deps.repo ||
        candidate.target_base !== subject.target_base ||
        candidate.covered_by ||
        (candidate.manual_request &&
          (operation.state !== 'failed' ||
            request?.source === 'manual' ||
            request?.repo_id !== deps.repo ||
            request.target_base !== subject.target_base ||
            !request.subjects.some(
              (entry) => entry.merged_sha === subject.merged_sha.toLowerCase()
            ))) ||
        !provenSuccess(candidate) ||
        typeof candidate.target_sha !== 'string'
      ) {
        continue;
      }
      const covered = await deps.gitRun(
        [
          'merge-base',
          '--is-ancestor',
          subject.merged_sha,
          candidate.target_sha
        ],
        { cwd: deps.repo }
      );
      if (covered.code === 0) {
        if (observe(operation_id)?.state === 'cancelled') {
          return cancelled;
        }
        return {
          state: 'succeeded',
          operation_id: candidate_id,
          covered_operation_id: operation_id
        };
      }
      if (subject.bead_id !== undefined && covered.code !== 1) {
        throw new Error('repo_operation_ancestry_unobservable');
      }
    }
    return operation.state === 'failed' || operation.state === 'succeeded'
      ? {
          state: 'failed',
          operation_id,
          code:
            failure?.code ||
            (operation.patched
              ? 'repo_operation_patched'
              : 'repo_operation_failed'),
          ...(failure?.fetch_failure
            ? { fetch_failure: failure.fetch_failure }
            : {}),
          ...(Number.isFinite(failure?.elapsed_ms)
            ? { elapsed_ms: failure?.elapsed_ms }
            : {}),
          ...(typeof operation.log_path === 'string'
            ? { log_path: operation.log_path }
            : {})
        }
      : {
          state: operation.state,
          operation_id,
          ...(subject.bead_id === undefined
            ? {}
            : deployExecutionOf(operation_id, operation))
        };
  }

  /**
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   */
  function deployExecutionOf(operation_id, operation) {
    if (operation.state !== 'queued' && operation.state !== 'running') {
      return { started_at: null };
    }
    const marker = runner.readLaunchMarker(
      deps.workspace,
      operation_id,
      operation.attempt_id
    );
    const started_at =
      marker &&
      marker.target_sha === operation.target_sha &&
      marker.target_sha !== null &&
      Number.isFinite(marker.started_at) &&
      (operation.state === 'queued' ||
        operation.process_identity?.pid === marker.pid)
        ? marker.started_at
        : null;
    return {
      state: started_at === null ? operation.state : 'running',
      started_at
    };
  }

  /**
   * @param {string} operation_id
   * @param {{ target_base: string, merged_sha: string, timeout_ms: number, poll_ms?: number, link_bead_id?: string }} input
   */
  async function waitForDeployTerminal(operation_id, input) {
    const initial = observe(currentTipOf(operation_id));
    const progress = initial?.timeout_mode === 'progress';
    if (
      (!progress &&
        (!Number.isFinite(input.timeout_ms) || input.timeout_ms < 0)) ||
      typeof input.target_base !== 'string' ||
      typeof input.merged_sha !== 'string'
    ) {
      return {
        state: 'failed',
        operation_id,
        code: 'repo_operation_timeout_unresolved'
      };
    }
    const poll_ms =
      Number.isFinite(input.poll_ms) && Number(input.poll_ms) > 0
        ? Number(input.poll_ms)
        : 100;
    const budget = input.timeout_ms + RECONCILE_GRACE_MS;
    let deadline = progress ? null : now() + budget;
    const outputGrew = outputWatch();
    /** @type {any} */
    let evidence = null;
    while (true) {
      await reconcile(deps.workspace);
      if (progress) {
        const current = observe(currentTipOf(operation_id));
        if (
          !current ||
          current.kind !== 'deploy' ||
          current.repo_id !== deps.repo ||
          current.target_base !== input.target_base ||
          current.target_sha !== initial?.target_sha ||
          !current.target_sha ||
          (current.target_sha !== input.merged_sha &&
            !current.subjects.some(
              (subject) => subject.merged_sha === input.merged_sha.toLowerCase()
            ) &&
            (await ancestryStatus(input.merged_sha, current.target_sha)) !==
              'ancestor')
        ) {
          return {
            state: 'failed',
            operation_id,
            code: 'repo_operation_subject_not_contained'
          };
        }
      }
      evidence = await deploymentEvidence(operation_id, input);
      if (
        evidence.state === 'succeeded' ||
        evidence.state === 'failed' ||
        evidence.state === 'unknown'
      ) {
        return evidence;
      }
      if (
        progress &&
        (evidence.state === 'queued' || evidence.state === 'retry_pending') &&
        Object.values(deps.store.snapshot(deps.workspace).repo_operations).some(
          (operation) =>
            operation.repo_id === deps.repo && operation.execution_hold
        )
      ) {
        return evidence;
      }
      if (
        deadline !== null &&
        outputGrew(observe(currentTipOf(operation_id)))
      ) {
        deadline = now() + budget;
      }
      if (deadline !== null) {
        deadline = afterSeatWait(
          observe(currentTipOf(operation_id)),
          deadline,
          budget
        );
      }
      const remaining_ms = deadline === null ? poll_ms : deadline - now();
      if (remaining_ms <= 0) {
        return evidence;
      }
      await sleep(Math.min(poll_ms, remaining_ms));
    }
  }

  /**
   * @param {string} workspace
   */
  async function reconcile(workspace) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      await reconcileLocked(workspace);
    } finally {
      release();
      refreshNotices();
    }
    // A hold can predate this Worker. Claim before opening the inquiry so
    // restarting during launch cannot open a second session for this run.
    for (const [id, operation] of Object.entries(
      deps.store.snapshot(workspace).repo_operations
    )) {
      if (
        operation.execution_hold === 'deployment_unconfirmed' &&
        operation.kind === 'deploy' &&
        operation.repo_id === deps.repo &&
        !operation.superseded_by &&
        operation.early_diagnosis_at === undefined
      ) {
        diagnoseHeldDeploy(workspace, id, operation).catch((err) => {
          log('deployment diagnosis failed for %s: %o', id, err);
        });
      }
    }
  }

  /**
   * A terminal failure can release individual PRs without retiring the
   * delivery. An outstanding request still needs the full proof below.
   *
   * @param {string} workspace
   * @param {string} failed_id
   * @param {import('./queue-store.js').RepoOperation} failed
   * @param {string} success_id
   * @param {import('./queue-store.js').RepoOperation} success
   */
  async function coversFailedDeploy(
    workspace,
    failed_id,
    failed,
    success_id,
    success
  ) {
    const target = success.target_sha;
    if (!target) {
      return false;
    }
    if (
      !success.manual_request ||
      failed.source === 'manual' ||
      failed.subjects.length < 2 ||
      !failed.target_sha
    ) {
      return coversEvery(coverageRefsOf(failed), target);
    }
    if (
      failed.repo_id !== deps.repo ||
      !validSubjectDelivery(failed, success)
    ) {
      return false;
    }
    /** @type {import('./queue-store.js').RepoOperation['subjects']} */
    const included = [];
    for (const subject of failed.subjects) {
      if (
        !failed.pr_skips?.[subject.bead_id] &&
        (await containsCommit(subject.merged_sha, target))
      ) {
        included.push(subject);
      }
    }
    if (
      included.length === failed.subjects.length &&
      (await containsCommit(failed.target_sha, target))
    ) {
      return true;
    }
    if (included.length) {
      deps.store.recordSubjectCoverage(
        workspace,
        failed_id,
        success_id,
        included
      );
    }
    return false;
  }

  /**
   * @param {string} ref
   * @param {string} target_sha
   */
  async function containsCommit(ref, target_sha) {
    return (
      /^[a-f0-9]{40}$/.test(ref) &&
      (ref === target_sha || (await isCoveredByDescendant(ref, target_sha)))
    );
  }

  /**
   * An outstanding delivery needs its own target AND every attached commit.
   * Neither an aligned checkout nor a partial match is an execution receipt.
   *
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {import('./queue-store.js').RepoOperation} success
   */
  async function deliveredBy(operation, success) {
    if (
      operation.kind !== 'deploy' ||
      operation.source === 'manual' ||
      !operation.target_sha ||
      operation.repo_id !== deps.repo ||
      operation.repo_id !== success.repo_id ||
      operation.target_base !== success.target_base ||
      !operation.subjects.length ||
      success.kind !== 'deploy' ||
      !provenSuccess(success) ||
      success.covered_by ||
      success.execution_hold ||
      !success.target_sha ||
      success.exit_code !== 0 ||
      success.signal ||
      !success.log_path ||
      success.started_at === null ||
      success.finished_at === null ||
      !success.manual_request ||
      !success.deploy_order ||
      (operation.deploy_order ?? 0) >= success.deploy_order
    ) {
      return false;
    }
    return containsDelivery(operation, success.target_sha);
  }

  /**
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {string} target_sha
   */
  async function containsDelivery(operation, target_sha) {
    if (!operation.target_sha || !operation.subjects.length) {
      return false;
    }
    const refs = new Set([
      operation.target_sha,
      ...operation.subjects.map((entry) => entry.merged_sha)
    ]);
    for (const ref of refs) {
      if (!(await containsCommit(ref, target_sha))) {
        return false;
      }
    }
    return true;
  }

  /**
   * Resume a sweep interrupted after the successful exit was saved. Re-read
   * each candidate under the repository lock before retiring its delivery.
   *
   * @param {string} workspace
   * @param {string} id
   * @param {import('./queue-store.js').RepoOperation} success
   */
  async function coverOutstanding(workspace, id, success) {
    if (!success.manual_request || success.state !== 'succeeded') {
      return;
    }
    const { repo_operations: operations, manual_deploy_requests } =
      deps.store.snapshot(workspace);
    // A deployment a person asked for took the deploy lock while the earlier
    // end was unknown, which is the proof that nothing of it still deploys. One
    // asked for in the settings goes past the deployment hold alone.
    const forced = manual_deploy_requests.some(
      (request) => request.forced === true && request.execution_id === id
    );
    for (const [prior_id, prior] of Object.entries(operations)) {
      if (
        prior.kind !== 'deploy' ||
        prior.source === 'manual' ||
        prior.superseded_by ||
        prior.deploy_launch_requested_at !== undefined ||
        !['queued', 'retry_pending', 'running'].includes(prior.state) ||
        (prior.execution_hold
          ? !endedHold(prior_id, prior) &&
            !(
              (forced || prior.execution_hold === 'deployment_unconfirmed') &&
              !executionLive(prior_id, prior)
            )
          : prior.state === 'running' ||
            prior.retry?.consumed_key ||
            prior.process_identity ||
            (prior.state === 'queued' &&
              runner.readLaunchMarker(
                workspace,
                prior_id,
                prior.attempt_id
              ))) ||
        !(await deliveredBy(prior, success))
      ) {
        continue;
      }
      deps.store.coverPendingDeploy(workspace, prior_id, id, forced);
    }
  }

  /**
   * Whether the retry a queued record already spent left no launch of its own:
   * what lies there belongs to the first run.
   *
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {ReturnType<typeof runner.readLaunchMarker>} launch
   */
  function retryNeverLaunched(operation, launch) {
    return (
      !!operation.retry?.consumed_key &&
      ((operation.kind !== 'deploy' && operation.kind !== 'verify') ||
        !launch ||
        !Number.isFinite(operation.retry.first_failed_at) ||
        launch.started_at < Number(operation.retry.first_failed_at) ||
        launch.target_sha === null ||
        launch.target_sha !== operation.target_sha)
    );
  }

  /**
   * Take over a run that started and ended before its Worker could write that
   * to the still queued record.
   *
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {NonNullable<ReturnType<typeof runner.readLaunchMarker>>} launch
   * @param {NonNullable<ReturnType<typeof runner.readMarker>>} marker
   * @returns {import('./queue-store.js').RepoOperation|null} The record as it
   * runs now, or null when the files are not proof of this very run.
   */
  function adoptEndedLaunch(operation_id, operation, launch, marker) {
    const launch_target =
      typeof launch.target_sha === 'string' &&
      /^[0-9a-f]{40}$/.test(launch.target_sha)
        ? launch.target_sha
        : null;
    const target_matches =
      launch_target !== null &&
      (launch_target === operation.target_sha ||
        (operation.kind === 'deploy' && operation.target_sha === null));
    if (
      typeof launch.log_path !== 'string' ||
      launch.log_path.length === 0 ||
      !target_matches ||
      !Number.isFinite(marker.started_at) ||
      !Number.isFinite(marker.finished_at) ||
      marker.started_at !== launch.started_at ||
      marker.finished_at < marker.started_at
    ) {
      return null;
    }
    const adopted = deps.store.startRepoOperation(deps.workspace, {
      operation_id,
      attempt_id: operation.attempt_id,
      process_identity: launch,
      log_path: launch.log_path,
      target_sha: launch_target,
      started_at: marker.started_at
    });
    return adopted.ok ? observe(operation_id) : null;
  }

  /**
   * Judge the exit the script of an operation reported and nobody read yet, for
   * a person who takes the last Bead off it (worker-force-api §2). The same
   * judgment as the next pass would make: a success and a hold over what nobody
   * can confirm are recorded. A failure is left to the caller, who ends the
   * record, so it earns no retry. The caller holds the repository lock.
   *
   * @param {string} operation_id
   */
  async function judgeUnreadExit(operation_id) {
    const { workspace } = deps;
    const operation = observe(operation_id);
    if (!operation || !['queued', 'running'].includes(operation.state)) {
      return;
    }
    const { attempt_id } = operation;
    const launch = runner.readLaunchMarker(workspace, operation_id, attempt_id);
    const marker = runner.readMarker(workspace, operation_id, attempt_id);
    if (
      !marker ||
      // The hold came from this very exit.
      (operation.execution_hold &&
        operation.exit_code === marker.exit_code &&
        operation.signal === marker.signal)
    ) {
      return;
    }
    if (operation.timeout_mode === 'progress' || operation.manual_request) {
      await observeProgressRun(
        workspace,
        operation_id,
        operation,
        launch,
        true
      );
    } else if (operation.execution_hold !== 'deployment_unconfirmed') {
      const running =
        operation.state === 'running'
          ? operation
          : launch && !retryNeverLaunched(operation, launch)
            ? adoptEndedLaunch(operation_id, operation, launch, marker)
            : null;
      if (running) {
        await settleFromMarker(
          workspace,
          running,
          operation_id,
          marker,
          undefined,
          true
        );
      }
    }
    const held = observe(operation_id);
    if (held?.execution_hold === 'deployment_unconfirmed') {
      await settleFromEffect(operation_id, held);
    }
  }

  /**
   * @param {string} workspace
   */
  async function reconcileLocked(workspace) {
    if (!verify_coverage_swept.has(workspace)) {
      verify_coverage_swept.add(workspace);
      await sweepStoredVerifyCoverage(workspace);
      const before = deps.store.snapshot(workspace);
      for (const row of before.manual_deploy_requests) {
        if (row.repo_id === deps.repo && row.execution_id) {
          const run = before.repo_operations[row.execution_id];
          if (
            run?.state === 'succeeded' &&
            run.manual_request === row.operation_id
          ) {
            await sweepDescendantCoverage(workspace, row.execution_id);
          }
        }
      }
    }
    const queue = deps.store.snapshot(workspace);
    /** @type {Set<string>} */
    const dispatched = new Set();
    for (const operation_id of Object.keys(queue.repo_operations)) {
      const operation = observe(operation_id);
      if (!operation || operation.covered_by) {
        continue;
      }
      if (operation.state === 'failed') {
        await recoverAfterLadder(workspace, operation_id);
        continue;
      }
      if (heldForSeat(operation)) {
        announceSeatHold(workspace, operation_id);
        continue;
      }
      if (heldWithoutBead(operation)) {
        // Nobody waits for its result, so nothing here settles or retries it.
        // It only holds back what comes next until its end is known.
        await forced_operations.endDetached(operation_id, operation);
        continue;
      }
      if (operation.state === 'retry_pending') {
        // Alignment stopped before this retry launched. Any retained marker
        // belongs to the first failure and cannot settle the missing deploy;
        // only the service itself can show that the target already runs.
        if (operation.execution_hold) {
          await settleFromEffect(operation_id, operation);
          continue;
        }
        const current_queue = deps.store.snapshot(workspace);
        if (
          retryReplaced(current_queue, operation) &&
          canCancel(operation_id, operation)
        ) {
          await cancelLocked(
            operation_id,
            current_queue.revision,
            'newer_verify'
          );
          continue;
        }
        const access = resolutionAccess({
          policy_supported: policySupported(),
          subject: operation
        });
        if (!access.script_retry) {
          await settleConsumedRetry(workspace, {
            operation_id,
            ...(policySupported()
              ? {}
              : { blocked_reason: 'schema_unsupported' })
          });
          continue;
        }
        if (normalizeScriptRetry(operation).status !== 'unconsumed') {
          await settleConsumedRetry(workspace, {
            operation_id
          });
          continue;
        }
        if (!operationBlocked(current_queue, operation_id)) {
          if (operation.kind === 'verify') {
            await launchVerifyRetry(workspace, operation_id, operation);
          } else if (operation.kind === 'job') {
            await launchRecordedJob(workspace, operation_id, operation, {
              retry: true
            });
          } else {
            dispatched.add(operation_id);
            await launchQueued(workspace, operation_id, operation);
          }
        }
        continue;
      }
      // A fixed-timeout deployment may now be waiting for a person after a
      // settings recheck. A later poll must not retry that same held script.
      if (
        operation.execution_hold === 'deployment_unconfirmed' &&
        operation.timeout_mode !== 'progress' &&
        !operation.manual_request
      ) {
        await settleFromEffect(operation_id, operation);
        continue;
      }
      if (
        (operation.timeout_mode === 'progress' || operation.manual_request) &&
        (operation.state === 'queued' || operation.state === 'running')
      ) {
        /** @type {ReturnType<typeof runner.readLaunchMarker>} */
        let launch;
        try {
          launch = runner.readLaunchMarker(
            workspace,
            operation_id,
            operation.attempt_id,
            Boolean(operation.manual_request)
          );
          if (
            operation.manual_request &&
            !launch &&
            operation.state === 'queued' &&
            runner.readMarker(
              workspace,
              operation_id,
              operation.attempt_id,
              true
            )
          ) {
            holdExecution(
              operation_id,
              operation,
              'cleanup_unconfirmed',
              'launch_identity_missing'
            );
            continue;
          }
        } catch {
          holdExecution(
            operation_id,
            operation,
            'cleanup_unconfirmed',
            'launch_identity_missing'
          );
          continue;
        }
        if (
          operation.state === 'running' ||
          launch ||
          operation.retry?.consumed_key ||
          operation.execution_hold
        ) {
          await observeProgressRun(workspace, operation_id, operation, launch);
          const held = observe(operation_id);
          if (held?.execution_hold === 'deployment_unconfirmed') {
            await settleFromEffect(operation_id, held);
          }
          continue;
        }
      }
      if (operation.state === 'running') {
        const marker = runner.readMarker(
          workspace,
          operation_id,
          operation.attempt_id
        );
        if (marker) {
          await settleFromMarker(workspace, operation, operation_id, marker);
          continue;
        }
        const state = operation.process_identity
          ? runner.processController.probe(operation.process_identity)
          : { state: 'gone' };
        if (state.state === 'owned') {
          redeliverCancel(
            operation,
            runner.readLaunchMarker(
              workspace,
              operation_id,
              operation.attempt_id
            )
          );
        }
        if (state.state === 'gone' || state.state === 'recycled') {
          // The verifier publishes its exit before terminating. A first
          // read can race that publication while the process probe runs.
          if (operation.kind === 'verify') {
            const settled = runner.readMarker(
              workspace,
              operation_id,
              operation.attempt_id
            );
            if (settled) {
              await settleFromMarker(
                workspace,
                operation,
                operation_id,
                settled
              );
              continue;
            }
          }
          if (
            holdLostDeploy(
              operation_id,
              operation,
              runner.readLaunchMarker(
                workspace,
                operation_id,
                operation.attempt_id
              )
            )
          ) {
            continue;
          }
          if (operation.retry?.consumed_key) {
            await settleConsumedRetry(workspace, {
              operation_id
            });
            transition.reclaim(workspace, operation_id);
          } else {
            const disposition = await settleFailure(
              workspace,
              operation,
              operation_id,
              {
                code: 'interrupted',
                detail: 'marker_missing',
                interrupted: true
              }
            );
            if (
              operation.kind === 'verify' &&
              disposition !== 'retry_pending'
            ) {
              await verify_checkout.cleanup({
                repo: deps.repo,
                path: operation.deploy_worktree
              });
            }
          }
          if (operation.kind === 'verify' && operation.retry?.consumed_key) {
            await verify_checkout.cleanup({
              repo: deps.repo,
              path: operation.deploy_worktree
            });
          }
        }
        continue;
      }
      if (operation.state !== 'queued') continue;
      // A queued record with a launch handshake belongs to a process spawned
      // by a Worker that died before its queue write: adopt, never respawn.
      const launch = runner.readLaunchMarker(
        workspace,
        operation_id,
        operation.attempt_id
      );
      const consumed_retry = operation.retry?.consumed_key;
      if (retryNeverLaunched(operation, launch)) {
        await settleConsumedRetry(workspace, { operation_id });
        continue;
      }
      if (launch) {
        const marker = runner.readMarker(
          workspace,
          operation_id,
          operation.attempt_id
        );
        if (marker) {
          const adopted = adoptEndedLaunch(
            operation_id,
            operation,
            launch,
            marker
          );
          if (adopted) {
            await settleFromMarker(workspace, adopted, operation_id, marker);
          }
          continue;
        }
        const probe = runner.processController.probe(launch);
        if (probe.state === 'owned') {
          // Restore the invocation identity the handshake recorded. Without the
          // log path and the pinned target this adopted record could not prove a
          // script ever ran, and its failure would skip the script retry the
          // contract grants a real invocation (§3.2).
          deps.store.startRepoOperation(workspace, {
            operation_id,
            attempt_id: operation.attempt_id,
            process_identity: launch,
            log_path: operation.log_path || launch.log_path || '',
            started_at: launch.started_at,
            ...(operation.target_sha || !launch.target_sha
              ? {}
              : { target_sha: launch.target_sha })
          });
        } else if (probe.state === 'gone' || probe.state === 'recycled') {
          if (holdLostDeploy(operation_id, operation, launch)) {
            continue;
          }
          if (consumed_retry) {
            await settleConsumedRetry(workspace, { operation_id });
          } else {
            await settleFailure(workspace, operation, operation_id, {
              code: 'interrupted',
              detail: 'launch_lost',
              interrupted: true
            });
          }
        }
        continue;
      }
      if (operation.deploy_launch_requested_at !== undefined) {
        if (
          operation.manual_request ||
          operation.execution_hold ||
          pendingRequests(deps.store.snapshot(workspace)).length > 0
        ) {
          holdExecution(
            operation_id,
            operation,
            'cleanup_unconfirmed',
            'deploy_launch_missing'
          );
          continue;
        }
        if (
          now() - operation.deploy_launch_requested_at >=
          RECONCILE_GRACE_MS
        ) {
          await settleFailure(workspace, operation, operation_id, {
            code: 'interrupted',
            detail: 'deploy_launch_missing',
            interrupted: true
          });
        }
        continue;
      }
      if (operation.kind === 'verify') {
        if (operation.verify_wait_timeout_ms !== undefined) {
          if (!operationBlocked(deps.store.snapshot(workspace), operation_id)) {
            await launchInitialVerify(
              operation_id,
              operation,
              operation.verify_wait_timeout_ms
            );
          }
          continue;
        }
        await settleFailure(workspace, operation, operation_id, {
          code: 'interrupted',
          detail: 'verify_launch_missing',
          interrupted: true
        });
        await verify_checkout.cleanup({
          repo: deps.repo,
          path: operation.deploy_worktree
        });
        continue;
      }
      // A queued job is NEVER launched from here. Its ledger `intent` is
      // written between the prerecord and the spawn, so a queued job record
      // may be one whose intent was never written — running it would apply a
      // file the ledger cannot account for. Terminalizing instead is what lets
      // the cleanup's own re-judgement decide (UI-i60a §3).
      if (operation.kind === 'job') {
        await settleFailure(workspace, operation, operation_id, {
          code: 'interrupted',
          detail: 'post_merge_job_launch_missing',
          interrupted: true
        });
        continue;
      }
      if (!operationBlocked(deps.store.snapshot(workspace), operation_id)) {
        dispatched.add(operation_id);
        await launchQueued(workspace, operation_id, operation);
      }
    }
    // A completed predecessor may have been observed later in the pass.
    // Never spin on contention or spend a retry twice in the same pass.
    let manual_preparation_failed = false;
    while (true) {
      const current = deps.store.snapshot(workspace);
      const requests = pendingRequests(current);
      if (!requests.length && !manual_preparation_failed) {
        break;
      }
      const id = nextDeploy(current);
      if (!id || dispatched.has(id) || operationBlocked(current, id)) {
        break;
      }
      dispatched.add(id);
      const request = requests.find((row) => row.operation_id === id);
      if (request) {
        await launchManualRequest(request);
        // Only a recorded refusal frees this turn. A partial launch must
        // wait for marker recovery, even if the request is no longer pending.
        manual_preparation_failed = deps.store
          .snapshot(workspace)
          .manual_deploy_requests.some(
            (row) => row.operation_id === id && row.failure
          );
      } else {
        manual_preparation_failed = false;
        const operation = current.repo_operations[id];
        if (
          operation.state === 'retry_pending' &&
          queue.repo_operations[id]?.state !== 'retry_pending'
        ) {
          break;
        }
        await launchQueued(workspace, id, operation);
      }
    }
  }

  /**
   * A launch may have produced a terminal marker while its supervisor is
   * still draining output from a service. Without that marker both process
   * groups must be known to have exited.
   *
   * @param {import('./queue-store.js').RepoOperation} operation
   * @param {ReturnType<typeof runner.readLaunchMarker>} launch
   * @param {ReturnType<typeof runner.readMarker>} marker
   */
  function deploymentEnded(operation, launch, marker) {
    if (
      operation.state === 'retry_pending' &&
      operation.hold_reason?.endsWith(':retry_pending')
    ) {
      return (
        !!launch &&
        !!marker &&
        !!operation.retry?.first_failure &&
        operation.retry.outcome === 'pending' &&
        operation.retry.consumed_key === null &&
        !operation.retry.absorbed &&
        !operation.process_identity &&
        matchesLaunch(operation, launch) &&
        marker.started_at === launch.started_at &&
        marker.finished_at >= marker.started_at &&
        marker.finished_at <= (operation.retry.first_failed_at ?? 0) &&
        marker.target_sha === operation.target_sha &&
        marker.exit_code === operation.exit_code &&
        marker.signal === operation.signal &&
        (!marker.cleanup_unconfirmed || scriptGone(launch))
      );
    }
    if (operation.hold_reason === 'deployment_exit_missing') {
      // Alignment stopped before spawn. A pending retry can retain the first
      // failed invocation's files, but no new launch or consumption.
      if (operation.process_identity || operation.retry?.consumed_key) {
        return false;
      }
      if (operation.state === 'queued') {
        return !launch && !marker && operation.started_at === null;
      }
      const failed_at = operation.retry?.first_failed_at;
      return (
        operation.state === 'retry_pending' &&
        operation.retry?.outcome === 'pending' &&
        !!operation.retry.first_failure &&
        typeof failed_at === 'number' &&
        (!launch ||
          (launch.target_sha === operation.target_sha &&
            launch.started_at <= failed_at)) &&
        (!marker ||
          (marker.target_sha === operation.target_sha &&
            marker.finished_at <= failed_at &&
            marker.exit_code === operation.exit_code &&
            (!marker.cleanup_unconfirmed || scriptGone(launch))))
      );
    }
    if (
      operation.state !== 'running' ||
      !launch ||
      launch.pid !== operation.process_identity?.pid ||
      launch.target_sha !== operation.target_sha ||
      (operation.retry?.consumed_key &&
        (!Number.isFinite(operation.retry.first_failed_at) ||
          launch.started_at < Number(operation.retry.first_failed_at)))
    ) {
      return false;
    }
    if (!marker) {
      const supervisor = runner.processController.probe(launch);
      return (
        (supervisor.state === 'gone' || supervisor.state === 'recycled') &&
        scriptGone(launch)
      );
    }
    return (
      marker.started_at === launch.started_at &&
      marker.finished_at >= marker.started_at &&
      marker.target_sha === operation.target_sha &&
      marker.exit_code === operation.exit_code &&
      marker.signal === operation.signal &&
      (!marker.cleanup_unconfirmed || scriptGone(launch))
    );
  }

  /**
   * @param {string} workspace
   * @param {string} operation_id
   * @param {import('./queue-store.js').RepoOperation} operation
   */
  async function diagnoseHeldDeploy(workspace, operation_id, operation) {
    const launcher = failure_conversation;
    // A person stopped this deploy and the row already asks them to check
    // it; no diagnosis conversation or notification follows a cancel.
    if (operation.hold_reason?.startsWith('cancelled:')) {
      return;
    }
    if (
      !launcher?.autoLaunchEnabled?.() ||
      !(deps.failureSelfRepairEnabled || failureSelfRepairEnabled)() ||
      !operation.target_sha ||
      !deploymentEnded(
        operation,
        runner.readLaunchMarker(
          workspace,
          operation_id,
          operation.attempt_id,
          true
        ),
        runner.readMarker(workspace, operation_id, operation.attempt_id, true)
      ) ||
      !deps.store.claimEarlyDiagnosis(workspace, operation_id).ok
    ) {
      return;
    }
    let conversation;
    try {
      // Consume the one-time check even when opted out. A later settings
      // change must not reopen a past hold on the next reconciliation.
      conversation = deps.store.snapshot(workspace).repo_ops_auto_resolve
        ? await launcher.launchForRepoOperation({
            workspace,
            repo: deps.repo,
            operation_id,
            early_diagnosis: true
          })
        : { session: 'not_launched', reason: 'disabled' };
    } catch (err) {
      log(
        'deployment diagnosis launch unconfirmed for %s: %o',
        operation_id,
        err
      );
    }
    if (tracksManualDeploy(operation_id, operation)) {
      return;
    }
    if (
      operation.source === 'automatic' &&
      operation.subjects.some(
        (subject) =>
          deps.store.snapshot(workspace).completion_intents[subject.bead_id]
            ?.worker_decision
      )
    ) {
      return;
    }
    if (
      !conversation ||
      conversation.session === 'not_launched' ||
      conversation.startup?.state === 'unconfirmed'
    ) {
      await notify?.needsHuman({
        bead_id: operation.subjects[0]?.bead_id || 'manual',
        incident: operation_id,
        failure_class: '배포 결과 미확인',
        reason: operation.hold_reason,
        next_action: '저장소 작업 타임라인에서 배포 기록과 서비스 상태 확인',
        conversation,
        repo: deps.repo
      });
    }
  }

  /**
   * A human check closes a hold as failure or cancellation. Only the usual
   * independent exit and deployment evidence can establish success.
   *
   * @param {DeploymentConfirmation} input
   */
  async function confirmDeployment(input) {
    const { operation_id, attempt_id, repo_id, target_sha } = input;
    const settings =
      input.expected_revision !== undefined ||
      input.service_checked !== undefined;
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      const operation = observe(operation_id);
      const selected = () =>
        deps.manualOperationAllowed?.() !== false &&
        (!settings ||
          (input.service_checked === true &&
            !!operation &&
            sameSelection(
              /** @type {RemovalObservation} */ (input),
              operation
            )));
      if (
        input.confirmed !== true ||
        !selected() ||
        repo_id !== deps.repo ||
        !/^[a-f0-9]{40}$/.test(target_sha) ||
        !operation ||
        operation.kind !== 'deploy' ||
        operation.repo_id !== repo_id ||
        operation.attempt_id !== attempt_id ||
        operation.target_sha !== target_sha ||
        operation.superseded_by ||
        (operation.timeout_mode !== 'progress' &&
          !operation.manual_request &&
          !operation.hold_reason?.startsWith('cancelled:') &&
          !(settings && operation.source === 'automatic')) ||
        operation.execution_hold !== 'deployment_unconfirmed' ||
        !operation.hold_reason
      ) {
        return { ok: false, code: 'deployment_confirmation_stale' };
      }
      const acquired = await deployLock({
        repo: deps.repo,
        nonblocking: true,
        timeout_ms: operation.timeout_ms ?? DEFAULT_REPO_OPS_TIMEOUT_MS
      });
      if (!acquired.ok) {
        return { ok: false, code: acquired.code };
      }
      try {
        if (!selected()) {
          return { ok: false, code: 'deployment_confirmation_stale' };
        }
        if (
          settings &&
          (operation.deploy_evidence_invalid ||
            operation.deploy_launch_requested_at !== undefined ||
            retrySuccessorOf(
              deps.store.snapshot(deps.workspace).repo_operations,
              operation_id
            ))
        ) {
          return { ok: false, code: 'deployment_confirmation_stale' };
        }
        const launch = runner.readLaunchMarker(
          deps.workspace,
          operation_id,
          attempt_id,
          settings
        );
        const marker = runner.readMarker(
          deps.workspace,
          operation_id,
          attempt_id,
          settings
        );
        if (settings) {
          if (launch && !matchesLaunch(operation, launch)) {
            return { ok: false, code: 'launch_identity_mismatch' };
          }
          if (marker?.cleanup_unconfirmed && !scriptGone(launch)) {
            return { ok: false, code: 'group_exit_unconfirmed' };
          }
          if (
            operation.source === 'automatic' &&
            marker?.exit_code === 0 &&
            (marker.signal ||
              marker.timed_out ||
              (marker.raw_exit_code != null && marker.raw_exit_code !== 0) ||
              (marker.cancelled
                ? !operation.hold_reason.startsWith('cancelled:')
                : !(
                    operation.hold_reason === 'deployment_readback_failed' ||
                    operation.hold_reason.split(':')[0] === 'marker_missing'
                  )))
          ) {
            return { ok: false, code: 'marker_identity_mismatch' };
          }
          if (
            marker &&
            (!launch ||
              marker.started_at !== launch.started_at ||
              !Number.isSafeInteger(marker.finished_at) ||
              marker.finished_at < marker.started_at ||
              marker.target_sha !== operation.target_sha ||
              ((operation.exit_code !== null || operation.signal !== null) &&
                (operation.exit_code !== marker.exit_code ||
                  operation.signal !== marker.signal)))
          ) {
            return { ok: false, code: 'marker_identity_mismatch' };
          }
          if (
            operation.state === 'running' &&
            (!operation.process_identity || !operation.log_path || !launch)
          ) {
            return { ok: false, code: 'launch_identity_missing' };
          }
          if (
            operation.state === 'queued' &&
            operation.timeout_mode !== 'progress' &&
            (!operation.deploy_order ||
              operation.retry ||
              operation.log_path ||
              operation.recovery?.outcome_uncertain)
          ) {
            return { ok: false, code: 'launch_unconfirmed' };
          }
          if (
            operation.hold_reason.startsWith('cancelled:') &&
            (!operation.cancel_request ||
              operation.cancel_request.pid !==
                operation.process_identity?.pid ||
              operation.cancel_request.started_at !==
                operation.process_identity.started_at)
          ) {
            return { ok: false, code: 'deployment_confirmation_stale' };
          }
        }
        if (
          settings &&
          operation.source === 'automatic' &&
          operation.state === 'running' &&
          marker?.exit_code === 0 &&
          !marker.signal &&
          !marker.timed_out &&
          !marker.cancelled &&
          launch &&
          !operation.hold_reason.startsWith('cancelled:')
        ) {
          if (
            await settleAutomaticDeploy(
              operation_id,
              operation,
              launch,
              marker,
              selected
            )
          ) {
            await sweepDescendantCoverage(deps.workspace, operation_id);
            transition.reclaim(deps.workspace, operation_id);
            return { ok: true, operation_id };
          }
          if (
            !selected() ||
            !isDeepStrictEqual(
              launch,
              runner.readLaunchMarker(
                deps.workspace,
                operation_id,
                attempt_id,
                true
              )
            ) ||
            !isDeepStrictEqual(
              marker,
              runner.readMarker(deps.workspace, operation_id, attempt_id, true)
            )
          ) {
            return { ok: false, code: 'deployment_confirmation_stale' };
          }
        }
        if (!deploymentEnded(operation, launch, marker)) {
          return { ok: false, code: 'cleanup_unconfirmed' };
        }
        const reason = operation.hold_reason;
        if (reason.startsWith('cancelled:')) {
          // The person checked the service after their own cancel: the
          // record ends as that cancel, never as a failure to retry.
          const cancelled = deps.store.settleRepoOperationCancelled(
            deps.workspace,
            {
              operation_id,
              attempt_id,
              exit_code: operation.exit_code,
              signal: operation.signal,
              hold_reason: reason,
              log_digest:
                operation.log_path && marker
                  ? fileSha256(operation.log_path, marker.started_at)
                  : operation.log_digest,
              finished_at: marker?.finished_at
            }
          );
          return cancelled.ok
            ? { ok: true, operation_id }
            : { ok: false, code: 'deployment_confirmation_stale' };
        }
        const prior =
          operation.state === 'retry_pending'
            ? operation.retry?.first_failure
            : null;
        const code =
          prior?.code ??
          (reason.startsWith('timeout:')
            ? 'timeout'
            : reason === 'deployment_readback_failed'
              ? 'deploy_worktree_residue'
              : 'interrupted');
        const evidence =
          operation.log_path && !prior
            ? logEvidence(operation.log_path, marker?.started_at, code)
            : null;
        const log_digest = evidence?.digest ?? operation.log_digest;
        const detail = [
          prior?.detail,
          reason,
          'checked_by_user',
          Number.isInteger(marker?.raw_exit_code)
            ? `raw_exit_code=${marker?.raw_exit_code}`
            : null
        ]
          .filter(Boolean)
          .join(' · ');
        const applied = deps.store.confirmDeploymentFailure(deps.workspace, {
          operation_id,
          attempt_id,
          repo_id,
          target_sha,
          hold_reason: reason,
          log_digest,
          finished_at: marker?.finished_at,
          failure: prior
            ? { ...prior, detail }
            : {
                code,
                detail,
                interrupted: code === 'interrupted',
                fingerprint: failureFingerprint({
                  code,
                  exit_code: operation.exit_code,
                  signal: operation.signal,
                  log_digest
                }),
                ...(evidence?.summary ? { summary: evidence.summary } : {}),
                ...(evidence?.confirmed ? { evidence_confirmed: true } : {})
              }
        });
        return applied.ok
          ? { ok: true, operation_id }
          : { ok: false, code: 'deployment_confirmation_stale' };
      } finally {
        await acquired.release();
      }
    } finally {
      release();
      refreshNotices();
    }
  }

  /**
   * Acknowledge one failed row (UI-q0uy §4.6-2). Not a transition: the record
   * keeps its state and its whole evidence trail. Under the repo-operation lock
   * like every other write here, so it cannot race a launch that is about to
   * move the same row.
   *
   * @param {string} operation_id
   */
  async function dismiss(operation_id) {
    const release = await deps.locks.repoOperationLock(deps.repo);
    try {
      const operation = observe(operation_id);
      if (!operation) {
        return { ok: false, code: 'repo_operation_missing' };
      }
      if (operation.state !== 'failed') {
        return { ok: false, code: 'repo_operation_not_failed' };
      }
      const applied = deps.store.dismissRepoOperation(deps.workspace, {
        operation_id,
        by: 'user'
      });
      if (!applied || applied.ok !== true) {
        return { ok: false, code: 'repo_operation_dismiss_refused' };
      }
      return { ok: true, operation_id };
    } finally {
      release();
    }
  }

  const forced_operations = createForcedOperations(deps, {
    runner,
    deployLock,
    transition,
    verifyCheckout: verify_checkout,
    log,
    now,
    sleep,
    observe,
    executionState,
    judgeUnreadExit,
    currentTip: currentTipOf,
    logDigest: fileSha256,
    manualTarget,
    requestManualDeploy,
    requestManualVerify,
    ensureVerifyLocked,
    eligibleJobHead,
    prepareJobLocked,
    launchRecordedJob,
    reconcile,
    refreshNotices
  });

  return {
    ...createDeployExclusion(deps, {
      runner,
      deployLock,
      canCancel,
      identity: (operation) =>
        operationId({ ...operation, target_sha: operation.target_sha ?? '' }),
      currentTip: (id, operations) => retryTipOf(operations, id),
      contains: async (sha, tip) =>
        sha === tip || (await ancestryStatus(sha, tip)) === 'ancestor'
    }),
    ...forced_operations,
    ensureDeploy,
    operationWaits,
    refreshNotices,
    wakeDeploy,
    requestManualDeploy,
    requestManualVerify,
    runManualDeploy,
    ensureVerify,
    canCancel,
    cancellationTargets,
    removeOperation,
    cancel,
    cancelRunning,
    observe,
    verifyReceipt,
    waitForTerminal,
    hasConfig,
    deploysHolding,
    findExactDeployOperation,
    findDeployForSubject,
    findCleanupVerifyOperation,
    deploymentEvidence,
    waitForDeployTerminal,
    eligibleJobHead,
    prepareJob,
    launchJob,
    reconcileJob,
    waitForJobTerminal,
    reconcile,
    confirmDeployment,
    dismiss,
    refreshDisplay,
    sweepForeignCandidates
  };
}

/**
 * @param {{ fs: typeof import('node:fs'), gitRun: (args: string[], options: { cwd?: string, timeout_ms?: number }) => Promise<{ code: number, stdout: string, stderr: string }> }} deps
 */
function createVerifyCheckout(deps) {
  return {
    /**
     * `candidate_root` places the detached candidate under a foreign target's
     * `<common git dir>/bdui-verify/` instead of `os.tmpdir()` (UI-k467 §3.5);
     * a workspace candidate keeps the temporary directory. `owner` is the
     * workspace whose marker is written next to a foreign candidate before
     * its worktree exists.
     *
     * @param {{ repo: string, origin: string, target_base: string, base_sha: string, head_sha: string, pr_number: number, final_sha?: string, candidate_root?: string, owner?: string }} input
     */
    async materialize(input) {
      /** @param {string} prefix */
      const makeCheckoutPath = (prefix) => {
        if (typeof input.candidate_root === 'string') {
          deps.fs.mkdirSync(input.candidate_root, { recursive: true });
          const made = deps.fs.mkdtempSync(
            path.join(input.candidate_root, prefix)
          );
          if (typeof input.owner === 'string') {
            writeForeignCandidateOwner(deps.fs, made, input.owner);
          }
          return made;
        }
        return deps.fs.mkdtempSync(
          path.join(os.tmpdir(), `bdui-verify-${prefix}`)
        );
      };
      if (input.final_sha) {
        const checkout_path = makeCheckoutPath('final-');
        deps.fs.rmdirSync(checkout_path);
        const added = await deps.gitRun(
          ['worktree', 'add', '--detach', checkout_path, input.final_sha],
          { cwd: input.repo }
        );
        const tree =
          added.code === 0
            ? await deps.gitRun(['rev-parse', `${input.final_sha}^{tree}`], {
                cwd: input.repo
              })
            : { code: 1, stdout: '', stderr: added.stderr };
        if (tree.code !== 0 || !/^[0-9a-f]{40}$/i.test(tree.stdout.trim())) {
          await this.cleanup({ repo: input.repo, path: checkout_path });
          return { ok: false, code: 'verify_candidate_mismatch' };
        }
        return { ok: true, path: checkout_path, tree_sha: tree.stdout.trim() };
      }
      const commit = `${input.head_sha}^{commit}`;
      let head = await deps.gitRun(['cat-file', '-e', commit], {
        cwd: input.repo
      });
      if (head.code !== 0) {
        const fetched = await deps.gitRun(
          ['fetch', input.origin, `pull/${input.pr_number}/head`],
          { cwd: input.repo, timeout_ms: 120_000 }
        );
        if (fetched.code !== 0) {
          // A transient GitHub failure is the merge queue's connection wait,
          // not a candidate that differs from what the gate saw (UI-aui8 §3.1).
          const failure_class = classifyGithubFailure(
            fetched.stderr,
            fetched.code
          );
          return isTransientGithubFailure(failure_class)
            ? { ok: false, code: GITHUB_UNREACHABLE, failure_class }
            : { ok: false, code: 'verify_candidate_mismatch' };
        }
        head = await deps.gitRun(['cat-file', '-e', commit], {
          cwd: input.repo
        });
      }
      // Other gate/poller fetches can overwrite FETCH_HEAD. The observed commit
      // is immutable; the merge path separately rechecks current head and base.
      if (head.code !== 0) {
        return { ok: false, code: 'verify_candidate_mismatch' };
      }
      const remote = await deps.gitRun(
        [
          'rev-parse',
          `refs/remotes/${input.origin}/${input.target_base}^{commit}`
        ],
        { cwd: input.repo }
      );
      if (
        remote.code !== 0 ||
        remote.stdout.trim().toLowerCase() !== input.base_sha.toLowerCase()
      ) {
        return { ok: false, code: 'verify_candidate_mismatch' };
      }
      const checkout_path = makeCheckoutPath('candidate-');
      deps.fs.rmdirSync(checkout_path);
      const added = await deps.gitRun(
        ['worktree', 'add', '--detach', checkout_path, input.base_sha],
        { cwd: input.repo }
      );
      if (added.code !== 0) {
        deps.fs.rmSync(checkout_path, { recursive: true, force: true });
        deps.fs.rmSync(foreignCandidateOwnerPath(checkout_path), {
          force: true
        });
        return { ok: false, code: 'verify_candidate_materialize_failed' };
      }
      const merged = await deps.gitRun(
        ['merge', '--squash', '--no-commit', input.head_sha],
        { cwd: checkout_path }
      );
      const tree =
        merged.code === 0
          ? await deps.gitRun(['write-tree'], { cwd: checkout_path })
          : { code: 1, stdout: '', stderr: merged.stderr };
      if (tree.code !== 0 || !/^[0-9a-f]{40}$/i.test(tree.stdout.trim())) {
        await this.cleanup({ repo: input.repo, path: checkout_path });
        return { ok: false, code: 'verify_candidate_materialize_failed' };
      }
      return { ok: true, path: checkout_path, tree_sha: tree.stdout.trim() };
    },

    /**
     * @param {{ repo: string, path: string|null, target_tree: string|null }} input
     */
    async verify(input) {
      if (!input.path || !input.target_tree) {
        return { ok: false };
      }
      const tree = await deps.gitRun(['write-tree'], { cwd: input.path });
      return {
        ok:
          tree.code === 0 &&
          tree.stdout.trim().toLowerCase() === input.target_tree.toLowerCase()
      };
    },

    /**
     * Move a materialized candidate to its final place (a foreign target's
     * `bdui-verify/<operation-id>`).
     *
     * The owner marker moves with it: written at the destination before the
     * move, dropped at the source after it.
     *
     * @param {{ repo: string, from: string, to: string, owner?: string }} input
     * @returns {Promise<{ ok: true, path: string }|{ ok: false }>}
     */
    async relocate(input) {
      if (deps.fs.existsSync(input.to)) {
        await this.cleanup({ repo: input.repo, path: input.to });
      }
      if (typeof input.owner === 'string') {
        writeForeignCandidateOwner(deps.fs, input.to, input.owner);
      }
      const moved = await deps.gitRun(
        ['worktree', 'move', input.from, input.to],
        { cwd: input.repo }
      );
      if (moved.code !== 0) {
        deps.fs.rmSync(foreignCandidateOwnerPath(input.to), { force: true });
        return { ok: /** @type {const} */ (false) };
      }
      deps.fs.rmSync(foreignCandidateOwnerPath(input.from), { force: true });
      return { ok: true, path: input.to };
    },

    /**
     * Remove one candidate. A foreign target's candidate is removed through
     * the common git dir it sits under (`worktree remove --force`, then
     * `worktree prune`), so the call needs no repo of its own and can never
     * reach a path outside `bdui-verify/` (UI-k467 §3.5).
     *
     * @param {{ repo: string, path: string|null, cancelled?: boolean }} input
     */
    async cleanup(input) {
      if (!input.path) {
        return;
      }
      // A cancellation only has a persisted path. Require a local candidate
      // and let Git refuse one this repository no longer owns.
      if (
        input.cancelled &&
        (path.dirname(input.path) !== path.resolve(os.tmpdir()) ||
          !/^bdui-verify-(candidate|final)-[A-Za-z0-9]{6}$/.test(
            path.basename(input.path)
          ))
      ) {
        return;
      }
      const common = foreignCandidateCommonDir(input.path);
      if (common !== null) {
        await deps.gitRun(
          ['--git-dir', common, 'worktree', 'remove', '--force', input.path],
          { cwd: common }
        );
        deps.fs.rmSync(input.path, { recursive: true, force: true });
        deps.fs.rmSync(foreignCandidateOwnerPath(input.path), { force: true });
        await deps.gitRun(['--git-dir', common, 'worktree', 'prune'], {
          cwd: common
        });
        return;
      }
      const removed = await deps.gitRun(
        ['worktree', 'remove', '--force', input.path],
        {
          cwd: input.repo
        }
      );
      if (input.cancelled && removed.code !== 0) {
        throw new Error('verify_checkout_remove_failed');
      }
      deps.fs.rmSync(input.path, { recursive: true, force: true });
    }
  };
}
