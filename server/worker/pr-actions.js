/**
 * The PR-wait ACTIONS (worker-phase2 §6): the authoritative [머지] click, the
 * ONE post-merge cleanup, the conflict-resolution dispatch, and [폐기]
 * (`2026-07-27-worker-discard-button.md`).
 *
 * Everything Phase 4 built is ADVISORY — a poller writing badges into a
 * non-persistent cache. This module is where a human decision turns into an
 * irreversible act, so its whole design is about not trusting what the human
 * saw:
 *
 *   1. THE CLICK RE-QUERIES. The badge was rendered up to a poll interval ago
 *      and the base can move in between (the same TOCTOU the admission
 *      validator answers with a tick-scan check plus a pinned-base re-check at
 *      dispatch). The display is advisory; the click-time `gh` read decides.
 *   2. A NEW HEAD SHA RE-OPENS THE GATE. Every verification verdict is bound to
 *      the commit it was taken on, so if the re-read head differs from what the
 *      cache holds, the gate is re-evaluated against the NEW sha — running the
 *      local verification if that tier needs it. A restart (empty cache) lands
 *      in exactly this path and therefore VERIFIES rather than passing.
 *   3. THREE OUTCOMES, ONLY ONE OF WHICH MERGES.
 *        CLEAN → squash merge.
 *        DIRTY → do NOT merge; dispatch a conflict-resolution session and stop.
 *        BEHIND / UNKNOWN / otherwise unclean → refuse without an effect.
 *      Automatic conflict resolution is fine; automatic merging is not. Nothing
 *      here merges after a resolution or on any timer — the
 *      only merge triggers are this click and a merge a human performed on
 *      github.com (which the poller observes and routes into the SAME cleanup).
 *
 * CLEANUP ORDER IS THE `pr-finish` SKILL CONTRACT'S, not this module's:
 *
 *   base 동기화(base_containment) → repo-declared verify/deploy RepoOperation
 *   (repo_operations) → post-merge jobs → 워크트리·원격/로컬 브랜치 정리 →
 *   parent bd close → bead `done(merged)`
 *
 * It is deliberately NOT an unconditional immediate `bd close`. A step that
 * fails STOPS the sequence, leaves the bead `resolved` in `pr_wait`, records a
 * DURABLE `merged_cleanup_failed` (queue.json — see the queue store). The
 * completion coordinator retries transient branch/base observations with a
 * bounded budget; deterministic failures need a human to remove the cause.
 *
 * A MERGE IS NOT A DELIVERY: closure waits for the repo-declared RepoOperation
 * lane to reach a terminal success on the exact merged SHA.
 *
 * @import { Queue, DirectMergePin, MergeAuthority } from './queue-store.js'
 * @import { GithubFailureClass, PrDetail } from './gh.js'
 * @import { GithubWaitPoint } from '../../app/utils/github-wait.js'
 * @import { BaseSyncOutcome } from './base-sync.js'
 * @typedef {{ expected_target_sha?: string, automatic_retry?: boolean }} CleanupRetryOptions
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isImplementationAttempt } from '../../app/utils/active-attempts.js';
import { FOREIGN_HANDOFF_SENTENCES } from '../../app/utils/failure-sentences.js';
import {
  GITHUB_UNREACHABLE,
  VERIFY_CANDIDATE_MOVED
} from '../../app/utils/github-wait.js';
import { debug } from '../logging.js';
import { parsePrNumber } from '../workflow-enrich.js';
import { createBaseSync } from './base-sync.js';
import { closeAfterLanding } from './bd-metadata.js';
import { beadDeferLockKey } from './bead-defer.js';
import { discardOperationActive } from './discard-phase.js';
import { loadExecutionDefaults } from './execution-defaults.js';
import { failureTokenSummary, scriptSummary } from './failure-class.js';
import {
  forcedPast,
  forcedPastStep,
  provenSuccess
} from './force/forced-links.js';
import { judgeWaivedReview } from './force/review-waiver.js';
import { foreignHandoffReason } from './foreign-handoff.js';
import {
  bindForeignTarget,
  cleanupForeignResidue,
  fetchForeignBaseTip,
  foreignPrRefOf,
  judgeForeignPostMerge,
  judgeForeignPreMerge,
  judgeForeignTargetMetadata,
  readForeignTarget
} from './foreign-target.js';
import {
  GH_CALL_TIMEOUT_MS,
  classifyGithubFailure,
  isTransientGithubFailure
} from './gh.js';
import { sessionCompletionSeed } from './merge-candidates.js';
import {
  NO_DECISION_PENDING,
  createAncestryProbe,
  evaluateMergeGate,
  isPrHoldReason,
  mergeDecisionOf,
  prHoldOf,
  prHoldVerdict,
  reviewReceiptState,
  unreadIssueVerdict
} from './merge-gate.js';
import {
  endGithubHold,
  queuedGithubHold,
  unconfirmedWaitSettingMs
} from './merge-queue.js';
import { createPostMergeJobRunner } from './post-merge-job.js';
import { stopped } from './pr-failure-skip.js';
import {
  observedOriginBase,
  prMatchesOrigin,
  resolvePrRef
} from './pr-poller.js';
import { observeProcessIdentity } from './process-controller.js';
import {
  AUTO_REVERIFY_CANCELLED,
  deployCoversRow,
  exhaustedMergeRetry,
  heldForSeat,
  reverifyAuthority
} from './queue-store.js';
import {
  checkReceipts,
  receiptDefaultsFrom,
  receiptGateState,
  receiptLineageForAttempt
} from './receipt-check.js';
import { conditionWaitPolicy } from './repo-operation-policy.js';
import { resolveRepoOps as defaultResolveRepoOps } from './repo-ops-resolver.js';
import {
  cleanupFailureRetryClass,
  conditionWaitState,
  conditionWaitTipFor
} from './resolution-ladder.js';
import { sharedMarked } from './shared-design.js';
import {
  completedSharedEvidence,
  finishSharedSpec,
  sharedLandingEvidence
} from './shared-finish.js';
import { progressGrant } from './verification-progress.js';
import { digest } from './verification-queue.js';
import { LandingIssue, createSendConfirmation } from './verification-turns.js';
import { branchForBead } from './worktree.js';

const log = debug('worker:pr-actions');

/**
 * Shared acceptance failures one more try can clear: a lock or write another
 * process held up, and a Bead or repository read that did not answer.
 *
 * @type {ReadonlySet<string>}
 */
const SHARED_RESULT_RETRY_REASONS = new Set([
  'shared_spec_write',
  'shared_spec_unavailable'
]);
const SHARED_RESULT_RETRY_MS = 5000;
const SHARED_RESULT_DETAIL_MAX_CHARS = 2000;
/** @type {Set<string>} */
const active_landings = new Set();

/**
 * How long to wait before re-reading a `mergeable: UNKNOWN` at click time.
 * GitHub computes mergeability lazily and the first read only TRIGGERS the
 * computation, so acting on the first UNKNOWN would mean branching on a
 * non-answer. Same rationale (and same order of magnitude) as the poller's.
 *
 * @type {number}
 */
export const DEFAULT_CLICK_REQUERY_DELAY_MS = 2000;

/**
 * How long a forced operation lets the merge or cleanup that holds the Bead's
 * action slot run on, and how often it looks. A cleanup that waits for a
 * script does not hold the slot this long; the caller stood behind that script
 * already.
 */
const ACTION_SLOT_WAIT_MS = 30_000;
const ACTION_SLOT_POLL_MS = 100;

/**
 * Gate errors whose permanent GitHub failure names its class as the reason's
 * tail (UI-aui8 §3.6, §3.9): the PR read, the workspace base fetch, and the
 * foreign base fetch. `app/utils/github-wait.js` reads the same prefixes.
 *
 * @type {ReadonlySet<string>}
 */
const CLASS_TAILED_GATE_ERRORS = new Set([
  'gh_failed',
  'base_unresolved:fetch',
  'base_fetch_failed'
]);

/**
 * The post-merge cleanup steps, IN THE ORDER the pr-finish contract fixes them
 * (worker-phase2 §6, worker-deploy-hook §2). Exported so the failure record,
 * the banner, and the tests all name the same sequence rather than three
 * private copies of it.
 *
 * Parent close still comes after branch and worktree cleanup.
 *
 * @type {string[]}
 */
export const CLEANUP_STEPS = [
  'base_containment',
  'repo_operations',
  'post_merge_jobs',
  'branch_cleanup',
  'parent_close'
];

/**
 * The closure half, derived from {@link CLEANUP_STEPS} rather than listed
 * again. Every caller that asks "does this record resume through
 * {@link closeCoveredRow} alone?" reads this, so inserting a step at the front
 * of the half moves all of them together instead of leaving one behind naming
 * the old first step.
 *
 * @type {string[]}
 */
const CLOSURE_STEPS = CLEANUP_STEPS.slice(
  CLEANUP_STEPS.indexOf('post_merge_jobs')
);

/**
 * @typedef {Object} MergeClickResult
 * @property {boolean} ok - Whether the click accomplished what it set out to.
 * @property {'merged'|'updated_and_merged'|'already_merged'|'cleanup_pending'|'merge_unconfirmed'|'conflict_resolution'|'verify_blocked'|'refused'} action
 * What the click actually DID — never just "succeeded": a dispatched conflict
 * resolution is a legitimate outcome that merged nothing, and
 * `cleanup_pending` is a landed merge whose RepoOperation has not reached a
 * terminal state yet;
 * `merge_unconfirmed` is a merge COMMAND that succeeded without the PR being
 * observed merged (a merge queue accepted it, or the re-read failed).
 * @property {string|null} reason - Machine-readable cause for a refusal (or a
 * cleanup failure) — null on a clean success.
 * @property {string|null} [cleanup_step] - Which cleanup step stopped, if one did.
 * @property {string} [verify_operation_id] - Actual terminal check before releasing its turn.
 * @property {BaseSyncOutcome|null} [base_sync] - What the cleanup's base sync
 * did to the local checkout, when a cleanup ran.
 * @property {string|null} [attempt_id] - The resolution attempt, when dispatched.
 * @property {string|null} [head_sha] - The sha the decision was taken on.
 * @property {string|null} [base_ref] - The base the decision was taken on,
 * when the refusal came from a mergeability probe that observed one.
 * @property {string|null} [head_ref] - The PR head ref the probe observed.
 * @property {Record<string, unknown>|null} [continuation_mismatch]
 * @property {GithubFailureClass} [failure_class] - The GitHub failure class
 * when a GitHub call decided the outcome (UI-aui8 §3.1).
 * @property {GithubWaitPoint} [wait_point] - Where a `github_unreachable`
 * refusal failed (UI-aui8 §3.2) — additional information, never the reason.
 * @property {boolean} [head_unread] - The gate's first PR read failed, so no
 * head could be pinned (UI-aui8 §3.6).
 * @property {boolean} [prior_cleanup_failure] - The `already_merged` failure
 * was already recorded and needs a person rather than another cleanup.
 * @property {number} [confirm_deadline_at] - Set while a sent merge command has
 * no known outcome (UI-yvny §4): the deadline its send record stored.
 */

/**
 * The merge driver's ownership of one dispatched resolution, plus the dispatch
 * identity the queue records with it (UI-p49g §3.1). The identity fields are
 * optional on the wire because a human click dispatches without a queue turn.
 *
 * @typedef {Object} ResolutionWaitInput
 * @property {string} queue_bead_id
 * @property {number} wait_ms
 * @property {boolean} [manual_authority]
 * @property {string} [dispatch_head_sha]
 * @property {string} [base_ref]
 * @property {string} [head_ref]
 */

/**
 * @typedef {Object} MergeabilityProbe
 * @property {boolean} ok
 * @property {'merged'|'closed'|'dirty'|'behind'|'clean'|'blocked'} kind
 * @property {string|null} reason
 * @property {string|null} head_sha
 * @property {string|null} base_ref
 * @property {string|null} [head_ref]
 * @property {boolean} external
 * @property {'verify'} [continuation]
 * @property {GithubFailureClass} [failure_class] - The GitHub failure class
 * of a gate read that failed (UI-aui8 §3.1).
 * @property {GithubWaitPoint} [wait_point] - Where a `github_unreachable`
 * probe failed.
 * @property {boolean} [head_unread] - The gate's first PR read failed.
 */

/**
 * @typedef {Object} CompletionGateRefusal
 * @property {false} ok
 * @property {string} reason
 * @property {GithubFailureClass} [failure_class] - The GitHub failure class
 * of a gate read that failed (UI-aui8 §3.7).
 * @property {GithubWaitPoint} [wait_point] - Where a `github_unreachable`
 * completion gate failed.
 * @property {boolean} [head_unread] - The gate's first PR read failed.
 */

/**
 * @typedef {Object} DiscardResult
 * @property {boolean} ok
 * @property {string|null} reason
 */

/**
 * Whether the re-read PR is in genuine conflict. Both spellings GitHub uses are
 * accepted: `mergeable: CONFLICTING` is the computed verdict, `DIRTY` is the
 * merge-state status that accompanies it.
 *
 * @param {PrDetail} pr
 * @returns {boolean}
 */
function isConflicting(pr) {
  return pr.mergeable === 'CONFLICTING' || pr.merge_state_status === 'DIRTY';
}

/**
 * One comparable commit id, or null when the value is not one.
 *
 * @param {unknown} sha
 * @returns {string|null}
 */
function normalizeSha(sha) {
  return typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha)
    ? sha.toLowerCase()
    : null;
}

/**
 * Bind a manual click to the same approved PR head. Automatic enrollment
 * and a lane move do not establish a new write after a rejection.
 *
 * @param {MergeAuthority|undefined} authority
 * @param {string} head
 * @param {string} branch
 */
function manualLandingKey(authority, head, branch) {
  return authority?.source === 'manual' &&
    !authority.via &&
    authority.requested_head_sha === head &&
    authority.target_base === branch &&
    authority.id
    ? JSON.stringify([
        authority.id,
        authority.clicked_at ?? authority.granted_at
      ])
    : null;
}

/**
 * @param {PrDetail|Record<string, any>|null|undefined} pr
 * @returns {string|null}
 */
function authoritativeMergeSha(pr) {
  const sha = pr?.merge_sha || pr?.merged_sha;
  return typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha)
    ? sha.toLowerCase()
    : null;
}

/**
 * Create the PR actions for ONE workspace.
 *
 * @param {{
 *   workspace: string,
 *   repo: string,
 *   resolveShared?: typeof import('./shared-spec.js').resolveSharedSpec,
 *   reviewSharedCompletion?:(bead_id:string,landing:string,review_key:string)=>Promise<{ok:boolean,reason?:string}>,
 *   store: any,
 *   gh: any,
 *   observations: ReturnType<typeof import('./pr-observations.js').createPrObservationStore>,
 *   landingTurns?: import('./verification-turns.js').LandingTurns,
 *   activity?: ReturnType<typeof import('./activity-store.js').createActivityStore>,
 *   bd: {
 *     setStatus: (bead_id: string, status: string) => Promise<void>,
 *     listDeps?: import('./bd-metadata.js').LandingCloser['listDeps'],
 *     closeForced?: import('./bd-metadata.js').LandingCloser['closeForced'],
 *     readStatus: (bead_id: string) => Promise<string|null>,
 *     unsetMetadata: (bead_id: string, key: string) => Promise<void>,
 *     readMetadata: (bead_id: string, key: string) => Promise<string|null>,
 *     readIssue?: (bead_id: string) => Promise<Record<string, any>>,
 *     updateFields?: (bead_id: string, input: { set?: Record<string, string>, append_notes?: string }) => Promise<void>,
 *   },
 *   external?: {
 *     get: (workspace: string, bead_id: string) => import('./external-pr.js').ExternalPrRow|null,
 *     drop?: (workspace: string, bead_id: string) => boolean
 *   },
 *   worktree: {
 *     remove: (input: { repo: string, bead_id: string }) => Promise<unknown>,
 *     removeByBranch: (input: { repo: string, branch: string }) => Promise<{ ok: boolean, removed: boolean, reason: string|null }>,
 *     removeCompleted: (input: { repo: string, branch: string, expected_path: string, expected_head: string, delivered_sha: string }) => Promise<{ ok: boolean, removed: boolean, reason: string|null, worktree_removed?: boolean, branch_removed?: boolean, backup?: { path: string, manifest_sha256: string, file_count: number }|null }>,
 *     pathFor: (repo: string, bead_id: string) => string,
 *     exists?: (repo: string, bead_id: string) => boolean,
 *     removeIfDiscardable?: (input: { repo: string, bead_id: string, base: string }) => Promise<{ ok: boolean, removed: boolean, reason: string|null }>,
 *     withTopologyLock: <T>(repo: string, fn: () => Promise<T>) => Promise<T>
 *   },
 *   gitRun: (args: string[], options: { cwd?: string, timeout_ms?: number }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   runBaseSync?: (file: string, args: string[], options: { cwd: string, encoding: 'utf8' }) => Promise<{ stdout: string }>,
 *   homeDir?: string,
 *   scheduler: { resolveConflict: (workspace: string, bead_id: string, resolution_wait?: ResolutionWaitInput|null, continuation?: { continuation?: 'auto'|'prior_session'|'fresh_current', decision_token?: any }, head_ref?: string|null) => Promise<{ ok: boolean, reason?: string, attempt_id?: string, continuation_mismatch?: any }>, dispatchExternalConflict: (workspace: string, bead_id: string, target_base?: string, resolution_wait?: ResolutionWaitInput|null, continuation?: { continuation?: 'auto'|'prior_session'|'fresh_current', decision_token?: any }, head_ref?: string|null) => Promise<{ ok: boolean, reason?: string, attempt_id?: string, continuation_mismatch?: any }>, tick: (workspace: string) => Promise<void>, reconcileInteractiveSessions?: (workspace: string) => Promise<void>, onConditionRecheck?: (listener: (workspace: string) => Promise<unknown>) => () => void },
 *   conditionWaitPolicy?: () => import('./resolution-ladder.js').ConditionWaitPolicy|null,
 *   resolveBase?: (options?: { force?: boolean }) => Promise<import('./target-base.js').TargetBaseResult>,
 *   resolveVerify?: (pin?: { sha?: string|null, force?: boolean }) => Promise<any>,
 *   runVerify?: (input: any) => Promise<{ ok: boolean, reason: string, exit: number|null, attempts?: { reason: string, log_path?: string }[] }>,
 *   repoOperations?: { ensureVerify: (candidate: any) => Promise<any>, ensureDeploy: (subject: any) => Promise<any>, waitForTerminal: (operation_id: string, options?: any) => Promise<any>, waitForDeployTerminal: (operation_id: string, input: any) => Promise<any>, verifyReceipt: (operation_id: string, head_sha: string, bead_id?: string, merged_sha?: string|null) => any, hasConfig: (sha: string, options?: { current_target_base?: boolean }) => Promise<any>, findExactDeployOperation: (subject: any) => Promise<any>, findCleanupVerifyOperation?: (subject: { target_base: string, bead_id: string, merged_sha: string }) => Promise<{ operation_id: string, head_sha: string|null, state: string, timeout_ms: number|null }|null>, deploymentEvidence: (operation_id: string, subject: any) => Promise<any>, eligibleJobHead?: (input: { target_base: string, merge_sha: string }) => Promise<string|null>, prepareJob?: (input: any) => Promise<any>, launchJob?: (input: { operation_id: string }) => Promise<any>, reconcileJob?: (operation_id: string) => Promise<any>, waitForJobTerminal?: (operation_id: string, input?: any) => Promise<any> },
 *   notifyChanged?: (workspace: string) => void,
 *   notify?: { mergeCompleted: (input: { bead_id: string, pr_url?: string|null, repo?: string|null }) => Promise<void>, needsHuman?: (input: any) => Promise<void> },
 *   requeryDelayMs?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   timeline?: { append: (input: any) => unknown },
 *   announceForeignHandoff?: (input: { bead_id: string, cause: string, identity: string, pr_url?: string|null, foreign_path?: string|null }) => unknown,
 *   announceCleanupInterruption?: (bead_id: string) => unknown,
 *   resolveRepoOps?: (input: { repo: string, sha: string, gitRun: any }) => Promise<any>,
 *   locks?: { acquire: (key: string) => Promise<() => void> }
 * }} deps
 * `timeline` is the workspace's bead-history writer; without it a cleanup
 * that backed up leftover content records nothing and behaves identically.
 * `locks` is the worker runtime's lock manager: the observed-merge cleanup
 * holds the Bead's defer lock (UI-0d9i §3.4); without it nothing is held.
 * `announceForeignHandoff` pushes a `foreign_handoff` once (UI-k467 §3.7);
 * `announceCleanupInterruption` pushes and opens a cleanup stop no completion
 * intent drives once per record (UI-gske §3.5);
 * `resolveRepoOps` reads a pinned foreign target's declaration (tests inject).
 * `conditionWaitPolicy` is the pinned `[deploy]` exit-75 condition wait
 * (dotfiles-rnyd9); it defaults to the pinned repo-operation policy, and the
 * row scan that rechecks it hangs on `scheduler.onConditionRecheck`.
 */
export function createPrActions(deps) {
  const workspace = deps.workspace;
  const repo = deps.repo;
  const base_sync_runner = createBaseSync({
    repo,
    gitRun: deps.gitRun,
    worktree: deps.worktree,
    runBaseSync: deps.runBaseSync,
    homeDir: deps.homeDir
  });
  const probeAncestry = createAncestryProbe({ gitRun: deps.gitRun, repo });
  const sleep =
    deps.sleep ||
    ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
  const requery_delay_ms =
    typeof deps.requeryDelayMs === 'number'
      ? deps.requeryDelayMs
      : DEFAULT_CLICK_REQUERY_DELAY_MS;
  const notifyChanged = deps.notifyChanged || (() => {});
  const resolveVerify =
    deps.resolveVerify ||
    (() =>
      Promise.resolve(
        /** @type {any} */ ({
          state: 'absent'
        })
      ));
  const runVerify =
    deps.runVerify ||
    (() =>
      Promise.resolve({
        ok: false,
        reason: 'verify_cmd_spawn_error',
        exit: null
      }));
  const repo_operations = deps.repoOperations || null;
  const turns = deps.landingTurns;
  const now = deps.now || Date.now;
  const sends = createSendConfirmation({
    workspace,
    repo,
    store: deps.store,
    turns,
    now,
    waitMs: unconfirmedWaitSettingMs
  });
  const resolveRepoOps = deps.resolveRepoOps || defaultResolveRepoOps;
  const conditionWait =
    deps.conditionWaitPolicy || (() => conditionWaitPolicy());
  // The `post_merge_jobs` step is the shared runner every landing settlement
  // uses (UI-1eag §3.1); this module only supplies the PR row's merge SHA,
  // its retry authority and its failure record.
  const post_merge_jobs = createPostMergeJobRunner({
    workspace,
    repo,
    store: deps.store,
    gitRun: deps.gitRun,
    repoOperations: repo_operations
  });

  /**
   * The gh adapter one PR is read and changed through: a pinned foreign PR
   * goes through its pinned slug, never the workspace origin (UI-k467 §3.1).
   *
   * @param {import('./foreign-target.js').ForeignPrTarget|null} target
   * @returns {any}
   */
  function ghFor(target) {
    return target && typeof deps.gh.forSlug === 'function'
      ? deps.gh.forSlug(target.slug)
      : deps.gh;
  }

  /**
   * Re-read this Bead's foreign pins at the start of a state-changing action
   * (UI-k467 §3.1): a pin a person just corrected decides this action. A
   * `pr_url` the caller already read in the same instant is reused.
   *
   * @param {string} bead_id
   * @param {string|null} [pr_url]
   * @param {Record<string, any>|null} [metadata] - The Bead's metadata from a
   * read this action already made at the same instant (an external row's
   * lane-membership `bd show`); judged without a second read.
   * @returns {Promise<{ state: 'none' }|{ state: 'invalid', reason: string }|{ state: 'ok', target: import('./foreign-target.js').ForeignPrTarget }>}
   */
  async function foreignTargetFor(bead_id, pr_url = null, metadata = null) {
    if (metadata) {
      return judgeForeignTargetMetadata(
        { gitRun: deps.gitRun, cwd: repo, log },
        metadata,
        bead_id,
        pr_url
      );
    }
    if (typeof deps.bd.readMetadata !== 'function') {
      return { state: 'none' };
    }
    return readForeignTarget(
      {
        readMetadata: deps.bd.readMetadata,
        // One `bd show` serves the three pins and `pr_url` together.
        ...(typeof deps.bd.readIssue === 'function'
          ? { readIssue: deps.bd.readIssue }
          : {}),
        gitRun: deps.gitRun,
        cwd: repo,
        log
      },
      bead_id,
      pr_url
    );
  }

  /**
   * The PR number one action reads or changes. A pinned foreign PR's number
   * comes from the same `pr_url` parse as its slug and must agree with the
   * Worker's durable reference, else the action is refused before any gh call
   * (UI-k467 §4-3); a workspace PR keeps the durable reference's number.
   *
   * @param {import('./foreign-target.js').ForeignPrTarget|null} target
   * @param {{ number: number, url?: string|null }|null} ref
   * @returns {{ ok: true, number: number }|{ ok: false, reason: string }}
   */
  function prNumberFor(target, ref) {
    if (target) {
      return foreignPrRefOf(target, ref);
    }
    return ref
      ? { ok: true, number: ref.number }
      : { ok: false, reason: 'pr_ref_unknown' };
  }

  /**
   * The observation's `foreign` field for one target (the card's label and
   * handoff badge read it).
   *
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @param {{ handoff?: string|null, base_sha?: string|null, verify_declared?: boolean|null }} [extra]
   * @returns {import('./pr-observations.js').ForeignObservation}
   */
  function foreignObservation(target, extra = {}) {
    return {
      slug: target.slug,
      repo_name: target.repo_name,
      base: target.base,
      path: target.path,
      handoff: extra.handoff ?? null,
      base_sha: extra.base_sha ?? null,
      verify_declared: extra.verify_declared ?? null
    };
  }

  /**
   * Push one `foreign_handoff` (the announcer owns the once-record).
   *
   * @param {string} bead_id
   * @param {string} cause
   * @param {string} identity
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @param {string|null} pr_url
   */
  function announceHandoff(bead_id, cause, identity, target, pr_url) {
    if (typeof deps.announceForeignHandoff !== 'function') {
      return;
    }
    try {
      deps.announceForeignHandoff({
        bead_id,
        cause,
        identity,
        pr_url,
        foreign_path: target.path
      });
    } catch (err) {
      log('foreign handoff announce failed for %s: %o', bead_id, err);
    }
  }

  /**
   * Beads with an action in flight. A merge and its cleanup can take minutes
   * (a post-merge suite runs inside it), and both a double click and the
   * poller's externally-observed MERGED can arrive during that window — this
   * makes the second one a no-op instead of a second cleanup racing the first.
   *
   * @type {Set<string>}
   */
  const in_flight = new Set();
  /** @type {Set<string>} */
  const mutating = new Set();
  /** @type {Set<string>} */
  const shared_subjects = new Set();

  const activity = deps.activity || null;
  const external = deps.external || null;

  /** Request a dispatch pass after a durable PR-wait member leaves its lane. */
  function requestQueueTick() {
    try {
      Promise.resolve(deps.scheduler.tick(workspace)).catch((err) => {
        log('worker tick after pr_wait exit failed for %s: %o', workspace, err);
      });
    } catch (err) {
      log('worker tick after pr_wait exit failed for %s: %o', workspace, err);
    }
  }
  // Optional so every existing construction site (and test) keeps working with
  // no notifier at all — a missing one is silence, never a cleanup failure.
  const notify = deps.notify || null;

  /**
   * Append one bounded-verify flake absorption note without making it part of
   * the action's success condition. The verify runner owns the retry lifecycle;
   * this helper only records the two attempt log paths when the final result is
   * green.
   *
   * @param {string} bead_id
   * @param {'post_merge_verify'|'merge_gate'} lane
   * @param {{ reason: string, log_path?: string }[]} attempts
   */
  async function appendVerifyFlakeNote(bead_id, lane, attempts) {
    if (
      typeof deps.bd.updateFields !== 'function' ||
      attempts.length !== 2 ||
      attempts[0].reason !== 'verify_cmd_failed'
    ) {
      return;
    }
    const first_log = attempts[0].log_path || '없음';
    const retry_log = attempts[1].log_path || '없음';
    const append_notes = `verify flake 흡수 (${lane}): 1차 verify_cmd_failed (${first_log}) → 재시도 green (${retry_log})`;
    try {
      await deps.bd.updateFields(bead_id, { append_notes });
    } catch (err) {
      log(
        'verify flake note append failed for %s (%s): %o',
        bead_id,
        lane,
        err
      );
    }
  }

  /**
   * Publish the merge's current step (UI-raqh §4). The click runs for minutes
   * and the client has no other way to see where it is; the fanout is what
   * makes the step visible to every subscriber, including one that reloaded
   * mid-merge.
   *
   * @param {string} bead_id
   * @param {string} step
   */
  function markStep(bead_id, step) {
    if (['merge_request', 'merge_confirmation', 'base_update'].includes(step)) {
      mutating.add(bead_id);
    }
    if (!activity) {
      return;
    }
    activity.setMergeProgress(workspace, bead_id, step);
    notifyChanged(workspace);
  }

  /**
   * Release the merge progress — on success, on failure, and before handing a
   * conflicting PR to a resolution session (which merges nothing, so leaving
   * the row "merging" would be a lie).
   *
   * @param {string} bead_id
   */
  function clearStep(bead_id) {
    mutating.delete(bead_id);
    if (!activity) {
      return;
    }
    activity.clearMergeProgress(workspace, bead_id);
    notifyChanged(workspace);
  }

  /**
   * @template T
   * @param {string} bead_id
   * @param {string} stage
   * @param {() => Promise<T>} run
   * @param {'final'|null} [context]
   */
  async function duringStage(bead_id, stage, run, context = null) {
    const finish = activity?.beginStage(workspace, bead_id, stage, context);
    if (finish) {
      notifyChanged(workspace);
    }
    try {
      return await run();
    } finally {
      if (finish) {
        finish();
        notifyChanged(workspace);
      }
    }
  }

  /**
   * @param {string} reason
   * @returns {MergeClickResult}
   */
  function refuse(reason) {
    return { ok: false, action: 'refused', reason };
  }

  /**
   * The refusal of a gate that could not be read (UI-aui8 §3.2, §3.6). A
   * transient GitHub failure is the connection wait wherever the gate failed;
   * a permanent `gh` or base-fetch failure names its class in the reason (the
   * exclusion badge reads the class from it, §3.9), and a failed first PR read
   * says no head could be pinned. Every other gate error keeps its reason
   * unchanged.
   *
   * @param {{ error: string, failure_class?: GithubFailureClass, head_unread?: boolean, pr?: { head_sha?: string } }} failed
   * @returns {{ reason: string, failure_class?: GithubFailureClass, wait_point?: GithubWaitPoint, head_unread?: boolean }}
   */
  function gateFailure(failed) {
    const failure_class = failed.failure_class;
    if (failure_class && isTransientGithubFailure(failure_class)) {
      return {
        reason: GITHUB_UNREACHABLE,
        failure_class,
        wait_point: 'gate_read'
      };
    }
    const reason =
      CLASS_TAILED_GATE_ERRORS.has(failed.error) && failure_class
        ? `${failed.error}:${failure_class}`
        : failed.error;
    return {
      reason,
      ...(failure_class ? { failure_class } : {}),
      ...(failed.head_unread === true && !failed.pr
        ? { head_unread: true }
        : {})
    };
  }

  /**
   * A failed base comparison as a {@link gateFailure} input: the PR it read is
   * the identity already observed, so a GitHub failure of the extra base fetch
   * never reads as an unread head (UI-aui8 §3.2).
   *
   * @param {any} failed - The `baseGate` refusal.
   * @param {{ head_sha?: string }} pr - The PR the gate already read.
   */
  function baseGateFailure(failed, pr) {
    return {
      error: String(failed.reason),
      ...(failed.failure_class ? { failure_class: failed.failure_class } : {}),
      pr
    };
  }

  /**
   * @param {Queue} q
   * @param {string} bead_id
   * @returns {boolean}
   */
  function inPrWait(q, bead_id) {
    const lane = Array.isArray(q.pr_wait) ? q.pr_wait : [];
    return lane.some((e) => e && e.bead_id === bead_id);
  }

  /**
   * Whether the sequential merge queue currently holds an item for this bead.
   *
   * @param {Queue} q
   * @param {string} bead_id
   */
  function inMergeQueue(q, bead_id) {
    const items = Array.isArray(q.merge_queue) ? q.merge_queue : [];
    return items.some((e) => e && e.bead_id === bead_id);
  }

  /**
   * @param {Queue} q
   * @param {string} bead_id
   */
  function discardActive(q, bead_id) {
    return Object.values(q.discard_operations || {}).some(
      (operation) =>
        /** @type {any} */ (operation).bead_id === bead_id &&
        discardOperationActive(/** @type {any} */ (operation))
    );
  }

  /**
   * Decide whether a clicked bead is a legitimate lane member, and which KIND
   * (UI-7agi §4).
   *
   * A durable `pr_wait` entry is a WORKER row and passes as before. Anything
   * else may still be an EXTERNAL row — a PR a normal session delivered — but
   * only when bd CONFIRMS it right now: `status=resolved` AND a `metadata.pr_url`
   * still present. That re-read is not a convenience: an external row is not a
   * queue-revision CAS target, so this is the only thing standing between the
   * click and a bead that was closed, discarded, or re-opened since the snapshot
   * the user clicked on was rendered.
   *
   * It reads ONE `bd show` through `readIssue`, not a status read plus a
   * metadata read (implementation review 2026-07-28). The guard's whole claim is
   * that both facts hold at the SAME instant; a bead closing between two queries
   * keeps its `pr_url`, so the pair would report `resolved` + a live url for a
   * bead that is already closed. Fail-closed — an unreadable bd throws and the
   * click is refused, and an adapter that cannot answer atomically is refused
   * rather than downgraded.
   *
   * @param {Queue} q
   * @param {string} bead_id
   * @param {boolean} [closed_cleanup]
   * @returns {Promise<{ ok: true, external: false }|{ ok: true, external: true, pr_url: string, metadata: Record<string, any> }|{ ok: false, reason: string }>}
   */
  async function laneMembership(q, bead_id, closed_cleanup = false) {
    const intent = q.completion_intents?.[bead_id];
    if (inPrWait(q, bead_id) && !intent?.session_pr) {
      return { ok: true, external: false };
    }
    // The registry drops a bead for as long as ANY non-terminal attempt of its
    // own runs (`externalProtectedBeadIds`, UI-b8n8) — and the queue's own
    // resolution and review-session attempts are attempts too. Right after
    // one of them ends, the queue re-observes the head before the next scan
    // has refilled the registry, so the row it is driving read as
    // `not_in_pr_wait` (`repair_head_unobservable`, UI-w25i). The queue item
    // is the evidence that survives that window; bd still confirms the row
    // below exactly as for a registry hit, so nothing is admitted on the
    // queue's word alone.
    const in_registry = !!external && !!external.get(workspace, bead_id);
    if (!in_registry && !inMergeQueue(q, bead_id) && !intent?.session_pr) {
      return { ok: false, reason: 'not_in_pr_wait' };
    }
    if (typeof deps.bd.readIssue !== 'function') {
      return { ok: false, reason: 'bd_read_unsupported' };
    }
    /** @type {Record<string, any>} */
    let issue;
    try {
      issue = await deps.bd.readIssue(bead_id);
    } catch (err) {
      log('external lane re-read failed for %s: %o', bead_id, err);
      return { ok: false, reason: 'bd_read_failed' };
    }
    if (
      issue.status !== 'resolved' &&
      !(closed_cleanup && issue.status === 'closed')
    ) {
      return { ok: false, reason: 'not_resolved' };
    }
    const md = issue.metadata;
    const pr_url =
      md && typeof md === 'object'
        ? /** @type {Record<string, unknown>} */ (md).pr_url
        : null;
    if (typeof pr_url !== 'string' || pr_url.length === 0) {
      return { ok: false, reason: 'pr_url_missing' };
    }
    return {
      ok: true,
      external: true,
      pr_url,
      metadata: /** @type {Record<string, any>} */ (md)
    };
  }

  /**
   * @param {string} bead_id
   * @param {string} pr_url
   * @param {Record<string, any>|null} [metadata]
   */
  async function sameRepositoryPr(bead_id, pr_url, metadata = null) {
    const foreign = await foreignTargetFor(bead_id, pr_url, metadata);
    return (
      foreign.state === 'none' &&
      (await prMatchesOrigin(deps.gh, repo, pr_url)) === true
    );
  }

  /** @param {string} bead_id */
  async function legacySessionSeed(bead_id) {
    const member = await laneMembership(
      deps.store.snapshot(workspace),
      bead_id
    );
    if (
      !member.ok ||
      !member.external ||
      !(await sameRepositoryPr(bead_id, member.pr_url, member.metadata))
    ) {
      return null;
    }
    const pr = deps.observations.get(workspace, bead_id)?.pr;
    if (!pr || pr.url !== member.pr_url || !pr.base_ref) {
      return null;
    }
    return sessionCompletionSeed(
      bead_id,
      pr,
      await observedOriginBase(deps.gitRun, repo, pr.base_ref)
    );
  }

  /**
   * Read only the remote facts. completionGate may start verification, so
   * it is only safe once the queue has durably accepted the new input.
   *
   * An open PR whose issue could not be read answers null like one GitHub did
   * not answer for (UI-yvny §1): nothing is recovered on it.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   * @param {string} dispatch_head
   */
  async function observeConflict(bead_id, pr_url, dispatch_head) {
    const { pr } = await readRepairTarget(bead_id, pr_url, dispatch_head);
    return pr?.state === 'OPEN' && !pr.merge_decision ? null : pr;
  }

  /**
   * @param {string} bead_id
   * @param {string} pr_url
   * @param {string} dispatch_head
   */
  async function readRepairTarget(bead_id, pr_url, dispatch_head) {
    const { pr, reason } = await readVerifyRepairPr(bead_id, pr_url, true);
    if (!pr || pr.state === 'CLOSED') {
      return { pr, reason };
    }
    if (
      pr.is_cross_repository !== false ||
      !pr.base_ref ||
      !normalizeSha(pr.head_sha)
    ) {
      return {
        pr: null,
        reason: pr.is_cross_repository
          ? 'pr_repo_foreign_or_changed'
          : 'pr_observation_unavailable'
      };
    }
    const base_sha = await observedOriginBase(deps.gitRun, repo, pr.base_ref);
    if (!base_sha) {
      return { pr: null, reason: 'pr_observation_unavailable' };
    }
    const ancestry =
      dispatch_head === pr.head_sha
        ? 'equal'
        : await probeAncestry(dispatch_head, pr.head_sha);
    const merge_decision =
      pr.state === 'OPEN'
        ? mergeDecisionFor(bead_id, await readGateIssue(bead_id), pr.url)
        : null;
    return { pr: { ...pr, base_sha, ancestry, merge_decision }, reason: null };
  }

  /**
   * @param {string} bead_id
   * @param {string} pr_url
   * @param {boolean} [include_head_repository]
   */
  async function readVerifyRepairPr(
    bead_id,
    pr_url,
    include_head_repository = false
  ) {
    const member = await laneMembership(
      deps.store.snapshot(workspace),
      bead_id
    );
    if (!member.ok) {
      return { pr: null, reason: member.reason };
    }
    if (
      (member.external && member.pr_url !== pr_url) ||
      (!member.external &&
        resolvePrRef(deps.store.snapshot(workspace), bead_id)?.url !==
          pr_url) ||
      !(await sameRepositoryPr(
        bead_id,
        pr_url,
        member.external ? member.metadata : null
      ))
    ) {
      return { pr: null, reason: 'pr_repo_foreign_or_changed' };
    }
    const number = parsePrNumber(pr_url);
    if (number === null) {
      return { pr: null, reason: 'pr_ref_unknown' };
    }
    const detail = include_head_repository
      ? await deps.gh.prDetail(repo, number, true)
      : await deps.gh.prDetail(repo, number);
    return detail.state === 'ok' && detail.data.url === pr_url
      ? { pr: detail.data, reason: null }
      : { pr: null, reason: 'pr_observation_unavailable' };
  }

  /**
   * @param {string} bead_id
   * @param {import('./queue-store.js').ReverifyBasis} basis
   */
  async function enqueueAutoReverify(bead_id, basis) {
    const { pr, reason } = await readVerifyRepairPr(bead_id, basis.pr_url);
    if (
      !pr ||
      pr.state !== 'OPEN' ||
      pr.head_sha !== basis.head_sha ||
      !pr.base_ref
    ) {
      return { ok: false, reason: reason ?? 'reverify_pr_or_head_changed' };
    }
    return deps.store.enqueueAutoReverify(
      workspace,
      bead_id,
      basis,
      pr.base_ref
    );
  }

  /**
   * @param {string} bead_id
   * @param {PrDetail} pr
   */
  function promoteCompletionSessionPr(bead_id, pr) {
    const sha = authoritativeMergeSha(pr);
    const q = deps.store.snapshot(workspace);
    const row = q.pr_wait.find(
      (
        /** @type {{ bead_id: string, external?: boolean, pr_url?: string }} */ entry
      ) => entry.bead_id === bead_id
    );
    if (
      sha &&
      row?.external &&
      row.pr_url === pr.url &&
      q.completion_intents[bead_id]?.subject.merged_sha === sha
    ) {
      return true;
    }
    return (
      sha !== null &&
      deps.store.promoteMergedExternal(workspace, {
        bead_id,
        merge_sha: sha,
        head_ref: pr.head_ref,
        pr_url: pr.url,
        link_completion: true
      }).ok
    );
  }

  /**
   * The bead's EXPECTED merge target base (worker-base-scope-alignment §5).
   *
   * The two operands of the pre-merge comparison must come from different
   * sides, so this function has exactly TWO sources and neither is an
   * observation:
   *
   *   1. a valid worker attempt's `target_base` — the base the branch was
   *      actually cut from, and
   *   2. `resolveTargetBase(repo)` — the repo's own declaration.
   *
   * What was REMOVED is as load-bearing as what stayed. The old chain continued
   * into `hint` and then the observation cache's `base_ref`, but `hint` IS an
   * observation (its own doc said `base_ref as the click-time gate observed it`)
   * — so an external PR, which has no attempt, fell through to comparing the
   * observed base against itself. The hardcoded `'main'` terminus is gone too:
   * resolution failure is fail-closed, not a fallback.
   *
   * An external CONFLICT-RESOLUTION attempt is still skipped (UI-w0hi §1): it
   * records the base the resolution CLICK observed, not the base the PR was
   * opened against, so it is an observation wearing an attempt's clothes.
   *
   * @param {Queue} q
   * @param {string} bead_id
   * @param {import('./target-base.js').TargetBaseResult} [declaration]
   * @returns {Promise<{ ok: true, base: string, source: 'attempt'|'declaration' }|{ ok: false, reason: string, failure_class?: GithubFailureClass }>}
   */
  async function expectedBaseFor(q, bead_id, declaration = undefined) {
    const attempts = q && q.attempts ? Object.values(q.attempts) : [];
    /** @type {{ base: string, at: number }|null} */
    let best = null;
    for (const a of attempts) {
      if (!a || a.bead_id !== bead_id || typeof a.target_base !== 'string') {
        continue;
      }
      if (
        a.external_conflict === true ||
        a.verify_repair === true ||
        !isImplementationAttempt(a)
      ) {
        continue;
      }
      const at = typeof a.finished_at === 'number' ? a.finished_at : 0;
      if (!best || at >= best.at) {
        best = { base: a.target_base, at };
      }
    }
    if (best && best.base.length > 0) {
      return { ok: true, base: best.base, source: 'attempt' };
    }
    if (typeof deps.resolveBase !== 'function') {
      return { ok: false, reason: 'base_unresolved:no_resolver' };
    }
    /** @type {import('./target-base.js').TargetBaseResult|undefined} */
    let resolved = declaration;
    if (!resolved) {
      try {
        // `force`: the merge is IRREVERSIBLE, so its expected base may not come
        // from the scan path's short-lived memo. A declaration that changed since
        // the last scan would otherwise be compared against a stale expectation
        // (implementation review 2026-07-30).
        resolved = await deps.resolveBase({ force: true });
      } catch {
        return { ok: false, reason: 'base_unresolved:git_error' };
      }
    }
    if (!resolved.ok) {
      // The fetch's GitHub class travels with the refusal, so a transient
      // failure of this extra base read is the connection wait like the gate's
      // own read (UI-aui8 §3.2).
      return {
        ok: false,
        reason: `base_unresolved:${resolved.step}`,
        ...(resolved.failure_class
          ? { failure_class: resolved.failure_class }
          : {})
      };
    }
    return { ok: true, base: resolved.base, source: 'declaration' };
  }

  /**
   * The pre-merge base comparison (worker-base-scope-alignment §5): the PR's
   * OBSERVED `baseRefName` against the EXPECTED base above. A mismatch is
   * fail-closed and NEVER auto-retargeted — changing a PR's base changes its
   * diff and what was reviewed, so it is a human decision.
   *
   * Applied to external PRs too, and deliberately BEFORE every other branch of
   * the click (already-merged cleanup, conflict dispatch, merge): an external PR
   * opened with no `--base` is precisely where the wrong base comes from, and
   * syncing/verifying/deploying the expected base for a PR that landed somewhere
   * else would hide the landing rather than report it.
   *
   * @param {Queue} q
   * @param {string} bead_id
   * @param {string|null|undefined} observed_base_ref
   * @param {{ ok: true, base: string, source: 'attempt'|'declaration' }} [expected_input]
   * @returns {Promise<{ ok: true, base: string }|{ ok: false, reason: string, failure_class?: GithubFailureClass }>}
   */
  async function baseGate(
    q,
    bead_id,
    observed_base_ref,
    expected_input = undefined
  ) {
    const expected = expected_input || (await expectedBaseFor(q, bead_id));
    if (!expected.ok) {
      return expected;
    }
    const observed =
      typeof observed_base_ref === 'string' ? observed_base_ref.trim() : '';
    if (observed.length === 0) {
      return { ok: false, reason: 'base_ref_unobserved' };
    }
    if (observed !== expected.base) {
      return {
        ok: false,
        reason: `base_mismatch:${expected.base}!=${observed}`
      };
    }
    return { ok: true, base: expected.base };
  }

  /**
   * The branch the PR was opened FROM. Convention makes it the bead id, and a
   * worker attempt guarantees it — an external PR does not, so GitHub's own
   * `headRefName` wins when it says something else (UI-7agi §3). Deleting the
   * wrong branch is not a risk here: an unknown branch is a no-op, and the one
   * that just merged is the one gh names.
   *
   * @param {string} bead_id
   * @param {string|null} hint
   * @returns {string}
   */
  function headBranchFor(bead_id, hint) {
    if (typeof hint === 'string' && hint.length > 0) {
      return hint;
    }
    const observed = deps.observations.get(workspace, bead_id);
    const head_ref = observed && observed.pr ? observed.pr.head_ref : '';
    return typeof head_ref === 'string' && head_ref.length > 0
      ? head_ref
      : branchForBead(bead_id);
  }

  /**
   * The Worker attempt this bead's receipt is judged against — the LATEST one,
   * whether or not it carries a baseline. External conflict attempts are
   * skipped for the same reason {@link expectedBaseFor} skips them: they
   * observe a PR they did not produce.
   *
   * Deliberately NOT "the latest attempt that has a baseline": an older
   * attempt's snapshot describes a different dispatch, so reusing it would read
   * this attempt's ordinary metadata as an appeared-or-changed key and hold a
   * good PR. A latest attempt without a baseline correctly yields `null`, which
   * skips the baseline-dependent checks instead of guessing.
   *
   * @param {string} bead_id
   * @returns {any|null}
   */
  function receiptAttemptFor(bead_id) {
    /** @type {any[]} */
    let attempts;
    try {
      attempts = Object.values(deps.store.snapshot(workspace).attempts || {});
    } catch {
      return null;
    }
    /** @type {{ attempt: any, at: number }|null} */
    let best = null;
    for (const attempt of attempts) {
      if (
        !attempt ||
        attempt.bead_id !== bead_id ||
        attempt.external_conflict === true ||
        // Verify repairs and review sessions do not record a receipt baseline.
        attempt.verify_repair === true ||
        !isImplementationAttempt(attempt)
      ) {
        continue;
      }
      const at =
        typeof attempt.finished_at === 'number'
          ? attempt.finished_at
          : typeof attempt.started_at === 'number'
            ? attempt.started_at
            : 0;
      if (!best || at >= best.at) {
        best = { attempt, at };
      }
    }
    return best ? best.attempt : null;
  }

  /**
   * RE-OBSERVE the execution receipt at action time (UI-bu6d §4).
   *
   * The attempt's own recorded `receipt_check` is deliberately NOT read back:
   * metadata may have been forged further OR repaired since the session ended,
   * and only the current state may decide. That is what makes a user's fix lift
   * the hold on the next click, and a later forgery catch it.
   *
   * Every failure to observe is `probe_error`, which the gate holds on — the
   * same fail-closed side the ancestry probe takes.
   *
   * @param {Record<string, any>|null} metadata
   * @param {string} bead_id
   * @param {string} head_sha
   * @param {import('./merge-gate.js').AncestryProbe} [probe] - A pinned
   * foreign PR's head is judged in its target checkout (UI-k467 §3.3).
   * @returns {Promise<import('./merge-gate.js').ReceiptGateState>}
   */
  async function receiptGateStateOf(
    metadata,
    bead_id,
    head_sha,
    probe = probeAncestry
  ) {
    if (!metadata) {
      return { state: 'probe_error', codes: [], details: [] };
    }
    const attempt = receiptAttemptFor(bead_id);
    try {
      return receiptGateState(
        await checkReceipts({
          metadata,
          baseline: attempt?.receipt_baseline ?? null,
          lineage: receiptLineageForAttempt(attempt),
          defaults: receiptDefaultsFrom(loadExecutionDefaults()),
          head: head_sha,
          probeAncestry: probe
        })
      );
    } catch (err) {
      log('receipt check threw for %s: %o', bead_id, err);
      return { state: 'probe_error', codes: [], details: [] };
    }
  }

  /**
   * One Bead read of a gate, or that bd could not be read. The two are told
   * apart because only the second leaves every verdict undecided.
   *
   * @typedef {{ ok: true, issue: Record<string, any> }|{ ok: false }} IssueRead
   */

  /**
   * @param {string} bead_id
   * @returns {Promise<IssueRead>}
   */
  async function readGateIssue(bead_id) {
    if (typeof deps.bd.readIssue !== 'function') {
      return { ok: false };
    }
    try {
      return { ok: true, issue: await deps.bd.readIssue(bead_id) };
    } catch (err) {
      log('gate issue read failed for %s: %o', bead_id, err);
      return { ok: false };
    }
  }

  /**
   * Whether the user still has to decide the merge of `pr_url` (UI-yvny §3).
   *
   * @param {string} bead_id
   * @param {IssueRead} read
   * @param {string} pr_url
   * @returns {import('./merge-gate.js').MergeDecision|null} Null when the issue
   * could not be read.
   */
  function mergeDecisionFor(bead_id, read, pr_url) {
    return read.ok
      ? mergeDecisionOf(
          read.issue,
          pr_url,
          deps.store.snapshot(workspace).merge_released?.[bead_id]
        )
      : null;
  }

  /**
   * Read both workflow authorities at action time from ONE Bead observation.
   *
   * Quick fixes intentionally carry no formal review receipts. Spec-backed
   * routes require a reviewed spec and an implementation receipt that is the
   * observed PR head or one of its ancestors (UI-vzyh §2). The receipt backing
   * (UI-bu6d §4) is judged from the SAME read, so the two verdicts can never
   * describe different moments of the bead.
   *
   * A bd read that could not happen at all is reported APART from the verdict
   * it produces (UI-hk74 §10 / review F6). The verdict stays exactly what it
   * was — `invalid` holds the gate, which is the fail-closed side every other
   * caller already depends on — but `authority_unreadable` lets the automatic
   * metadata watch tell "the record says no" from "the record could not be
   * read", and wait for the next event instead of stopping for a human.
   *
   * `fetch_failure_class` is the GitHub class of the first object fetch the
   * ancestry probe could not complete (UI-aui8 §3.1), or null.
   *
   * @param {string} bead_id
   * @param {string} head_sha
   * @param {import('./merge-gate.js').AncestryProbe} [probe]
   * @param {'final'|null} [context] - `final` marks the re-read just before merge.
   * @param {IssueRead|null} [given] - The read the PR observation of this same
   * gate already made; judged without a second one.
   * @returns {Promise<{ review_receipt_state: import('./merge-gate.js').CurrentState, receipt_state: import('./merge-gate.js').ReceiptGateState, authority_unreadable: boolean, fetch_failure_class: GithubFailureClass|null }>}
   */
  async function readGateAuthority(
    bead_id,
    head_sha,
    probe = probeAncestry,
    context = null,
    given = null
  ) {
    /** @type {GithubFailureClass|null} */
    let fetch_failure_class = null;
    /** @type {import('./merge-gate.js').AncestryProbe} */
    const tracked = (receipt_sha, probed_head, report) =>
      probe(receipt_sha, probed_head, (failure_class) => {
        if (fetch_failure_class === null) {
          fetch_failure_class = failure_class;
        }
        if (report) {
          report(failure_class);
        }
      });
    const read = given ?? (await readGateIssue(bead_id));
    if (!read.ok) {
      return {
        review_receipt_state: shared_subjects.has(bead_id)
          ? 'shared_spec_unavailable'
          : 'invalid',
        receipt_state: { state: 'probe_error', codes: [], details: [] },
        authority_unreadable: true,
        fetch_failure_class
      };
    }
    const { issue } = read;
    const metadata =
      issue &&
      typeof issue.metadata === 'object' &&
      !Array.isArray(issue.metadata)
        ? issue.metadata
        : null;
    if (sharedMarked(metadata)) {
      shared_subjects.add(bead_id);
    } else if (shared_subjects.has(bead_id)) {
      return {
        review_receipt_state: 'shared_spec_unavailable',
        receipt_state: { state: 'probe_error', codes: [], details: [] },
        authority_unreadable: false,
        fetch_failure_class
      };
    }
    const receipt_state = await duringStage(
      bead_id,
      'execution_receipt',
      () => receiptGateStateOf(metadata, bead_id, head_sha, tracked),
      context
    );
    const review_receipt_state = judgeWaivedReview(
      deps.store,
      workspace,
      bead_id,
      {
        pr_number: deps.observations.get(workspace, bead_id)?.pr?.number,
        head_sha
      },
      await duringStage(
        bead_id,
        'review_receipt',
        () =>
          reviewReceiptState(
            issue,
            head_sha,
            tracked,
            workspace,
            deps.resolveShared
          ),
        context
      )
    );
    return {
      authority_unreadable: false,
      review_receipt_state,
      fetch_failure_class,
      receipt_state:
        receipt_state.state !== 'ok' &&
        manualMergeAuthorityCovers(bead_id, head_sha)
          ? {
              state: 'waived',
              codes: receipt_state.codes,
              details: receipt_state.details
            }
          : receipt_state
    };
  }

  /**
   * The connection wait of a gate whose review or receipt verdict stayed
   * undecided because the ancestry probe could not fetch an object from
   * GitHub (UI-aui8 §3.1), or null. A permanent class keeps the verdict's own
   * hold.
   *
   * @param {{ review_receipt_state: string, receipt_state: { state: string }, fetch_failure_class: GithubFailureClass|null }} authority
   * @returns {GithubFailureClass|null}
   */
  function ancestryFetchWait(authority) {
    const undecided =
      authority.review_receipt_state === 'undetermined' ||
      authority.receipt_state.state === 'probe_error';
    return undecided &&
      authority.fetch_failure_class !== null &&
      isTransientGithubFailure(authority.fetch_failure_class)
      ? authority.fetch_failure_class
      : null;
  }

  /**
   * The connection wait of a verify candidate whose PR head fetch could not
   * reach GitHub (UI-aui8 §3.1), or null.
   *
   * @param {any} ensured - The `ensureVerify` answer.
   * @returns {GithubFailureClass|null}
   */
  function verifyFetchWait(ensured) {
    return !ensured.ok &&
      ensured.code === GITHUB_UNREACHABLE &&
      isTransientGithubFailure(ensured.failure_class)
      ? ensured.failure_class
      : null;
  }

  /**
   * Whether a MANUAL merge authority (UI-58w8 §1) bound to exactly this head is
   * queued for the bead. A person's [머지] click is the "user's own merge" the
   * receipt hold defers to (UI-bu6d §4): the receipt finding is a record
   * defect, so the click lifts the hold while the codes stay on the board.
   * Automatic enrolment carries no such authority, and a head that moved since
   * the click is not covered — the authority binds what the person saw.
   *
   * @param {string} bead_id
   * @param {string|null} head_sha
   */
  function manualMergeAuthorityCovers(bead_id, head_sha) {
    const q = deps.store.snapshot(workspace);
    const entry = Array.isArray(q.merge_queue)
      ? q.merge_queue.find(
          (/** @type {any} */ item) => item && item.bead_id === bead_id
        )
      : null;
    const authority = entry && entry.authority ? entry.authority : null;
    return (
      authority !== null &&
      !authority.direct &&
      authority.source === 'manual' &&
      authority.requested_head_sha === String(head_sha).toLowerCase()
    );
  }

  /**
   * The error and GitHub class of a failed `prDetail` read (UI-aui8 §3.1): a
   * failure that names no class is `unknown`, never transient.
   *
   * @param {any} detail - A non-`ok` `prDetail` result.
   * @returns {{ error: string, failure_class: GithubFailureClass }}
   */
  function readFailure(detail) {
    const error = detail.state === 'error' ? detail.reason : 'gh_empty';
    return {
      error,
      failure_class:
        detail.state === 'error' && detail.failure_class
          ? detail.failure_class
          : 'unknown'
    };
  }

  /**
   * ONE authoritative observation at click time: read the PR, resolve a lazy
   * `UNKNOWN` mergeability, and write the result into the observation cache so
   * the badge the user sees next matches the decision that
   * was just taken on it.
   *
   * The issue of an open PR is read with it (UI-yvny §3): whoever acts on the
   * PR, and whatever is enrolled from the cache, has to know whether the user
   * still decides the merge.
   *
   * @param {string} bead_id
   * @param {number} number
   * @param {import('./foreign-target.js').ForeignPrTarget|null} [target] - A
   * pinned foreign PR is read through its slug (UI-k467 §3.1).
   * @returns {Promise<{ pr: PrDetail, merge_decision: import('./merge-gate.js').MergeDecision|null, issue_read: IssueRead|null }|{ error: string, failure_class: GithubFailureClass, head_unread: true }|{ error: string, failure_class: GithubFailureClass, pr: PrDetail }>}
   * A failed read carries its GitHub class (UI-aui8 §3.1) — `unknown` when
   * the failure named none (a missing `gh`, an unparseable answer), since
   * neither is transient. A failed first read says the head was never read;
   * a failed `UNKNOWN` re-query keeps the PR the first read observed, so its
   * head and base still bind the refusal.
   */
  async function observeNow(bead_id, number, target = null) {
    const gh = ghFor(target);
    const foreign = target ? { foreign: foreignObservation(target) } : {};
    /** @type {any} */
    let detail;
    const first_read = deps.observations.beginPrRead();
    try {
      detail = await duringStage(bead_id, 'mergeability', () =>
        gh.prDetail(repo, number)
      );
      if (detail.state === 'ok') {
        first_read(detail.data);
      }
    } catch {
      detail = { state: 'error', reason: 'gh_spawn_failed' };
    }
    if (
      detail.state === 'ok' &&
      detail.data.state === 'OPEN' &&
      detail.data.mergeable === 'UNKNOWN'
    ) {
      await sleep(requery_delay_ms);
      /** @type {any} */
      let again;
      const second_read = deps.observations.beginPrRead();
      try {
        again = await duringStage(bead_id, 'mergeability', () =>
          gh.prDetail(repo, number)
        );
        if (again.state === 'ok') {
          second_read(again.data);
        }
      } catch {
        again = { state: 'error', reason: 'gh_spawn_failed' };
      }
      if (again.state !== 'ok') {
        // A re-observation that failed is judged by its own class (UI-aui8
        // §3.2): the connection wait or a permanent failure, never the
        // first reading's UNKNOWN.
        const first = /** @type {PrDetail} */ (detail.data);
        const failed = readFailure(again);
        deps.observations.record(workspace, bead_id, {
          error: failed.error,
          failure_class: failed.failure_class,
          pr: first,
          read_order: second_read.order,
          ...foreign
        });
        return { ...failed, pr: first };
      }
      detail = again;
    }
    if (detail.state !== 'ok') {
      const failed = readFailure(detail);
      deps.observations.record(workspace, bead_id, {
        error: failed.error,
        failure_class: failed.failure_class,
        read_order: first_read.order,
        ...foreign
      });
      return { ...failed, head_unread: true };
    }
    const pr = /** @type {PrDetail} */ (detail.data);
    // A terminal PR is classified by its state alone.
    const issue_read =
      pr.state === 'OPEN' ? await readGateIssue(bead_id) : null;
    const merge_decision = issue_read
      ? mergeDecisionFor(bead_id, issue_read, pr.url)
      : null;
    deps.observations.record(workspace, bead_id, {
      error: null,
      pr,
      merge_decision,
      ...foreign
    });
    return { pr, merge_decision, issue_read };
  }

  /**
   * The click-time gate of a pinned foreign PR (UI-k467 §3.4–§3.5): the
   * checkout is bound, the three `foreign_handoff` causes are judged ahead of
   * every other branch (so neither the queue driver, `dispatchConflict` nor a
   * click ever reaches a resolver), and the target `[verify]` runs from the
   * fetched `foreign_base` tip's declaration, bound to (PR head, base tip).
   *
   * A handoff is an `error` the caller refuses with; the manual-merge waiver
   * reads `receipt_state` only, so a click cannot lift it.
   *
   * @param {string} bead_id
   * @param {number} number
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @returns {Promise<any>}
   */
  async function foreignGateNow(
    bead_id,
    number,
    target,
    turn = /** @type {import('./verification-turns.js').LandingTurn|null} */ (
      null
    )
  ) {
    if (directQueued(bead_id)) {
      return { error: 'direct_merge_pending' };
    }
    const observed = await observeNow(bead_id, number, target);
    if ('error' in observed) {
      return observed;
    }
    const { pr, merge_decision, issue_read } = observed;
    if (pr.state !== 'OPEN') {
      return {
        pr,
        verdict: evaluateMergeGate(deps.observations.get(workspace, bead_id), {
          review_receipt_state: 'current',
          verify_receipt_state: { declaration_state: 'absent', receipt: null }
        }),
        target
      };
    }
    // Ahead of the handoff causes and the target `[verify]`: a held PR starts
    // neither.
    const hold = prHoldOf(pr, merge_decision);
    if (hold) {
      return { pr, hold, verdict: prHoldVerdict(hold), target };
    }
    if (!repo_operations) {
      return { error: 'repo_operations_unavailable' };
    }
    const bound = await bindForeignTarget(target, deps.gitRun);
    if (!bound.ok) {
      deps.observations.record(workspace, bead_id, {
        error: bound.reason,
        pr,
        merge_decision,
        foreign: foreignObservation(target)
      });
      return { error: bound.reason };
    }
    const probe = createAncestryProbe({
      gitRun: deps.gitRun,
      repo: bound.target.path,
      remote: bound.target.remote
    });
    const authority = await readGateAuthority(
      bead_id,
      pr.head_sha,
      probe,
      null,
      issue_read
    );
    const { review_receipt_state, receipt_state, authority_unreadable } =
      authority;
    const review_receipt = {
      state: review_receipt_state,
      head_sha: pr.head_sha
    };
    // The user may decide this merge, so no cause of a handoff is told yet.
    if (authority_unreadable) {
      return {
        pr,
        verdict: unreadIssueVerdict(),
        target,
        authority_unreadable,
        receipt_state
      };
    }
    const judgment = await judgeForeignPreMerge({
      target: bound.target,
      pr,
      gitRun: deps.gitRun,
      resolveRepoOps
    });
    if (!judgment.ok) {
      deps.observations.record(workspace, bead_id, {
        error: judgment.reason,
        pr,
        review_receipt,
        merge_decision,
        foreign: foreignObservation(target)
      });
      return {
        error: judgment.reason,
        ...('failure_class' in judgment && judgment.failure_class
          ? { failure_class: judgment.failure_class }
          : {}),
        pr
      };
    }
    if (judgment.handoff !== null) {
      const reason = foreignHandoffReason(judgment.handoff);
      deps.observations.record(workspace, bead_id, {
        error: reason,
        pr,
        review_receipt,
        merge_decision,
        foreign: foreignObservation(target, {
          handoff: judgment.handoff,
          base_sha: judgment.base_sha
        })
      });
      announceHandoff(
        bead_id,
        judgment.handoff,
        judgment.handoff === 'foreign_pr_base_mismatch'
          ? `${pr.base_ref || ''}->${target.base}`
          : judgment.handoff === 'foreign_conflict_needs_human'
            ? String(pr.head_sha || '')
            : `${judgment.base_sha || ''}:${pr.head_sha || ''}`,
        target,
        pr.url || null
      );
      return {
        error: reason,
        pr,
        handoff: judgment.handoff
      };
    }
    const foreign = foreignObservation(target, {
      base_sha: judgment.base_sha,
      verify_declared: judgment.verify_script_path !== null
    });
    deps.observations.record(workspace, bead_id, {
      error: null,
      pr,
      review_receipt,
      merge_decision,
      foreign,
      review_observed: !authority_unreadable
    });
    const ancestry_wait = ancestryFetchWait(authority);
    if (ancestry_wait !== null) {
      return { error: GITHUB_UNREACHABLE, failure_class: ancestry_wait, pr };
    }
    const base_sha = /** @type {string} */ (judgment.base_sha);
    const common = {
      pr,
      target_base: target.base,
      base_sha,
      repo_operations: true,
      authority_unreadable,
      receipt_state,
      target: bound.target
    };
    const preliminary = evaluateMergeGate(
      deps.observations.get(workspace, bead_id),
      {
        review_receipt_state,
        receipt_state,
        verify_receipt_state: { declaration_state: 'absent', receipt: null }
      }
    );
    if (
      turn &&
      (preliminary.enabled || preliminary.reason === 'mergeability_unknown')
    ) {
      await turn.validate?.(pr, base_sha, target.base);
    }
    const verify_deferred = !!(
      preliminary.enabled &&
      !turn &&
      (await turns?.enabled(pr.url))
    );
    if (
      !preliminary.enabled ||
      judgment.verify_script_path === null ||
      verify_deferred
    ) {
      return {
        ...common,
        verify_deferred,
        verdict: preliminary,
        verify_operation_id: null,
        verify_attempted: false
      };
    }
    const verify_order = deps.observations.beginVerifyRead();
    const ensured = await duringStage(bead_id, 'verify_preparing', () =>
      repo_operations.ensureVerify({
        ...(turn ? { turn } : {}),
        repo: bound.target.path,
        origin: bound.target.remote,
        target_base: target.base,
        base_sha,
        head_sha: pr.head_sha,
        bead_id,
        pr_number: number,
        pr_url: pr.url,
        base_update_head_sha: activity?.baseUpdateHead(
          workspace,
          bead_id,
          pr.url,
          pr.head_sha
        ),
        script_path: judgment.verify_script_path,
        foreign: {
          slug: bound.target.slug,
          path: bound.target.path,
          remote: bound.target.remote
        }
      })
    );
    if (ensured.inert) {
      return {
        ...common,
        verdict: preliminary,
        verify_operation_id: null,
        verify_attempted: false
      };
    }
    const verify_wait = verifyFetchWait(ensured);
    if (verify_wait !== null) {
      return { error: GITHUB_UNREACHABLE, failure_class: verify_wait, pr };
    }
    if (!ensured.ok || typeof ensured.operation_id !== 'string') {
      await turn?.checked?.(ensured);
      return {
        ...common,
        verdict: evaluateMergeGate(deps.observations.get(workspace, bead_id), {
          review_receipt_state,
          receipt_state,
          verify_receipt_state: {
            declaration_state: 'invalid',
            receipt: null,
            error: ensured.code ?? 'operation_id_missing'
          }
        }),
        verify_operation_id: null,
        verify_attempted: true
      };
    }
    const receipt = await repo_operations.waitForTerminal(
      ensured.operation_id,
      {
        head_sha: pr.head_sha,
        gate_bead_id: bead_id,
        timeout_ms: ensured.timeout_ms
      }
    );
    await turn?.checked?.(ensured, receipt);
    if (receipt?.state === 'succeeded' || receipt?.state === 'failed') {
      deps.observations.recordVerify(workspace, bead_id, receipt, verify_order);
    }
    return {
      ...common,
      verdict: evaluateMergeGate(deps.observations.get(workspace, bead_id), {
        review_receipt_state,
        receipt_state,
        verify_receipt_state: {
          declaration_state: 'present',
          receipt:
            receipt?.state === 'succeeded' || receipt?.state === 'failed'
              ? receipt
              : null,
          expected_key: receipt
            ? {
                effective_base_sha: receipt.effective_base_sha,
                head_sha: receipt.head_sha,
                candidate_tree_sha: receipt.candidate_tree_sha,
                script_object_type: receipt.script_object_type,
                script_mode: receipt.script_mode,
                script_blob_sha: receipt.script_blob_sha
              }
            : null
        }
      }),
      verify_operation_id: ensured.operation_id,
      verify_attempted: true
    };
  }

  /**
   * Re-observe and re-evaluate the merge gate FOR THE CURRENT HEAD SHA, running
   * the local verification when that is the deciding tier and no result is
   * bound to this exact commit.
   *
   * This is the step that makes a stale green worthless: the gate compares the
   * verify receipt binding against the sha just read, so a head that advanced (a
   * branch update, a conflict resolution's push) or a cache the restart emptied
   * both land on `verify_missing` / `verify_sha_stale` and re-run rather than
   * pass.
   *
   * @param {string} bead_id
   * @param {number} number
   * @param {import('./target-base.js').TargetBaseResult} [base_pin]
   * @param {{ granted_at: number, head_sha: string, reverify?: import('./queue-store.js').ReverifyBasis, authority_id?: string }|null} [verify_retry] - The
   * queue item's `[머지]` authority (UI-6i6ws): when it was granted on the head
   * observed here, a verify that failed before the grant runs once more.
   * @returns {Promise<{ pr: PrDetail, hold?: import('./merge-gate.js').PrHold, verdict: import('./merge-gate.js').MergeGateVerdict, target_base?: string, base_sha?: string, repo_operations?: boolean, verify_operation_id?: string|null, verify_attempted?: boolean, verify_deferred?: boolean, authority_unreadable?: boolean, receipt_state?: import('./merge-gate.js').ReceiptGateState }|{ error: string, failure_class?: GithubFailureClass, head_unread?: boolean, pr?: PrDetail }>}
   * A PR or ancestry fetch that could not reach GitHub is the connection wait
   * with the PR it read (UI-aui8 §3.1).
   */
  async function gateNow(
    bead_id,
    number,
    base_pin,
    verify_retry = null,
    turn = /** @type {import('./verification-turns.js').LandingTurn|null} */ (
      null
    )
  ) {
    if (directQueued(bead_id)) {
      return { error: 'direct_merge_pending' };
    }
    const observed = await observeNow(bead_id, number);
    if ('error' in observed) {
      return observed;
    }
    const { pr, merge_decision, issue_read } = observed;
    const basis = verify_retry?.reverify;
    const cancelled = (/** @type {string} */ reason) => ({
      error: `${AUTO_REVERIFY_CANCELLED} · ${reason}`,
      pr
    });
    if (basis) {
      if (pr.url !== basis.pr_url || pr.head_sha !== basis.head_sha) {
        return cancelled('pr_or_head_changed');
      }
      if (
        pr.state !== 'MERGED' &&
        !reverifyStillActive(bead_id, verify_retry.authority_id)
      ) {
        return cancelled('auto_merge_disabled_or_authority_changed');
      }
      if (pr.state === 'CLOSED') {
        return cancelled('pr_closed_unmerged');
      }
    }
    const hold = prHoldOf(pr, merge_decision);
    if (hold) {
      return {
        pr,
        hold,
        verdict: prHoldVerdict(hold),
        // A completion gate pinned its base before this read and still needs it.
        ...(base_pin?.ok
          ? { target_base: base_pin.base, base_sha: base_pin.base_oid }
          : {})
      };
    }
    if (pr.state === 'OPEN') {
      if (!repo_operations) {
        return { error: 'repo_operations_unavailable' };
      }
      let pinned = base_pin;
      if (!pinned) {
        try {
          pinned = await deps.resolveBase?.({ force: true });
        } catch {
          return { error: 'base_unresolved:git_error' };
        }
      }
      if (!pinned?.ok || typeof pinned.base_oid !== 'string') {
        return {
          error: `base_unresolved:${pinned && 'step' in pinned ? pinned.step : 'no_resolver'}`,
          ...(pinned && 'failure_class' in pinned && pinned.failure_class
            ? { failure_class: pinned.failure_class }
            : {})
        };
      }
      const config = await repo_operations.hasConfig(pinned.base_oid, {
        current_target_base: true
      });
      if (!config.ok) {
        return basis
          ? cancelled('verify_declaration_unreadable')
          : { error: config.code || 'repo_ops_config_invalid' };
      }
      const authority = await readGateAuthority(
        bead_id,
        pr.head_sha,
        probeAncestry,
        null,
        issue_read
      );
      const { review_receipt_state, receipt_state, authority_unreadable } =
        authority;
      deps.observations.record(workspace, bead_id, {
        error: null,
        pr,
        merge_decision,
        review_receipt: {
          state: review_receipt_state,
          head_sha: pr.head_sha
        },
        verification_base_sha: pinned.base_oid,
        review_observed: !authority_unreadable
      });
      // The user may decide this merge, so neither its conflict nor its base
      // is anyone's to work on yet.
      if (authority_unreadable) {
        return {
          pr,
          verdict: unreadIssueVerdict(),
          target_base: pinned.base,
          base_sha: pinned.base_oid,
          repo_operations: true,
          verify_operation_id: null,
          verify_attempted: false,
          authority_unreadable,
          receipt_state
        };
      }
      const ancestry_wait = ancestryFetchWait(authority);
      if (ancestry_wait !== null) {
        return { error: GITHUB_UNREACHABLE, failure_class: ancestry_wait, pr };
      }
      const preliminary = evaluateMergeGate(
        deps.observations.get(workspace, bead_id),
        {
          review_receipt_state,
          receipt_state,
          verify_receipt_state: {
            declaration_state: 'absent',
            receipt: null
          }
        }
      );
      if (basis) {
        const current = reverifyAuthority(
          deps.store.snapshot(workspace),
          bead_id
        );
        if (
          pr.base_ref !== pinned.base ||
          pr.base_ref !== current?.target_base
        ) {
          return cancelled('pr_base_changed');
        }
        if (
          !preliminary.enabled &&
          !preliminary.reason?.startsWith('shared_spec_')
        ) {
          return cancelled(preliminary.reason || 'gate_blocked');
        }
        if (config.verify_script_path !== basis.script_path) {
          return cancelled('verify_declaration_changed');
        }
        const declaration = await resolveRepoOps({
          repo,
          sha: pinned.base_oid,
          gitRun: deps.gitRun
        });
        if (
          !declaration ||
          declaration.ok === false ||
          declaration.verify?.script !== basis.script_path ||
          declaration.verify?.blob_sha !== basis.script_blob_sha
        ) {
          return cancelled('verify_declaration_changed');
        }
        if (!reverifyStillActive(bead_id, verify_retry.authority_id)) {
          return cancelled('auto_merge_disabled_or_authority_changed');
        }
        if (
          current.reverify_base_sha !== pinned.base_oid &&
          !deps.store.pinAutoReverifyBase(
            workspace,
            bead_id,
            verify_retry.authority_id ?? '',
            pinned.base_oid
          ).ok
        ) {
          return cancelled('verify_base_changed');
        }
      }
      if (
        turn &&
        (preliminary.enabled || preliminary.reason === 'mergeability_unknown')
      ) {
        await turn.validate?.(pr, pinned.base_oid, pinned.base);
      }
      const verify_deferred = !!(
        preliminary.enabled &&
        !turn &&
        (await turns?.enabled(pr.url || undefined))
      );
      if (
        !preliminary.enabled ||
        !config.verify_script_path ||
        verify_deferred
      ) {
        return {
          pr,
          verify_deferred,
          verdict: preliminary,
          target_base: pinned.base,
          base_sha: pinned.base_oid,
          repo_operations: true,
          verify_operation_id: null,
          verify_attempted: false,
          authority_unreadable,
          receipt_state
        };
      }
      if (directQueued(bead_id)) {
        return { error: 'direct_merge_pending' };
      }
      const verify_order = deps.observations.beginVerifyRead();
      const ensured = await duringStage(bead_id, 'verify_preparing', () =>
        repo_operations.ensureVerify({
          ...(turn ? { turn } : {}),
          repo,
          origin: 'origin',
          target_base: pinned.base,
          base_sha: pinned.base_oid,
          head_sha: pr.head_sha,
          bead_id,
          pr_number: number,
          pr_url: pr.url,
          base_update_head_sha: activity?.baseUpdateHead(
            workspace,
            bead_id,
            pr.url,
            pr.head_sha
          ),
          script_path: config.verify_script_path,
          ...(verify_retry !== null &&
          typeof pr.head_sha === 'string' &&
          verify_retry.head_sha.toLowerCase() === pr.head_sha.toLowerCase()
            ? { retry_requested_at: verify_retry.granted_at }
            : {})
        })
      );
      if (basis && ensured.inert) {
        return cancelled('verify_not_run');
      }
      if (ensured.inert) {
        return {
          pr,
          verdict: preliminary,
          target_base: pinned.base,
          base_sha: pinned.base_oid,
          repo_operations: true,
          verify_operation_id: null,
          verify_attempted: false,
          authority_unreadable,
          receipt_state
        };
      }
      const verify_wait = verifyFetchWait(ensured);
      if (verify_wait !== null) {
        return { error: GITHUB_UNREACHABLE, failure_class: verify_wait, pr };
      }
      if (basis && (!ensured.ok || typeof ensured.operation_id !== 'string')) {
        return cancelled(ensured.code ?? 'verify_not_run');
      }
      if (!ensured.ok || typeof ensured.operation_id !== 'string') {
        await turn?.checked?.(ensured);
        return {
          pr,
          verdict: evaluateMergeGate(
            deps.observations.get(workspace, bead_id),
            {
              review_receipt_state,
              receipt_state,
              verify_receipt_state: {
                declaration_state: 'invalid',
                receipt: null,
                // The coordinator can only reconstruct a cause it was handed;
                // dropping this code is what left one live incident unexplained
                // (spec §6.2).
                error: ensured.code ?? 'operation_id_missing'
              }
            }
          ),
          target_base: pinned.base,
          base_sha: pinned.base_oid,
          repo_operations: true,
          verify_operation_id:
            typeof ensured.operation_id === 'string'
              ? ensured.operation_id
              : null,
          verify_attempted: true,
          authority_unreadable,
          receipt_state
        };
      }
      const receipt = await repo_operations.waitForTerminal(
        ensured.operation_id,
        {
          head_sha: pr.head_sha,
          gate_bead_id: bead_id,
          timeout_ms: ensured.timeout_ms
        }
      );
      await turn?.checked?.(ensured, receipt);
      if (basis) {
        const op =
          deps.store.snapshot(workspace).repo_operations[ensured.operation_id];
        if (
          !receipt ||
          !op ||
          ensured.operation_id === basis.operation_id ||
          receipt.operation_id !== ensured.operation_id ||
          receipt.head_sha !== basis.head_sha ||
          receipt.effective_base_sha !== pinned.base_oid ||
          // A held check is stored as a cancel and read as a failure.
          (op.state !== receipt.state && !heldForSeat(op)) ||
          op.requested_at < verify_retry.granted_at ||
          op.script_path !== basis.script_path ||
          op.script_blob_sha !== basis.script_blob_sha ||
          (receipt.state !== 'succeeded' && receipt.state !== 'failed')
        ) {
          return cancelled('verify_not_run');
        }
        if (!reverifyStillActive(bead_id, verify_retry.authority_id)) {
          return cancelled('auto_merge_disabled_or_authority_changed');
        }
      }
      if (receipt?.state === 'succeeded' || receipt?.state === 'failed') {
        deps.observations.recordVerify(
          workspace,
          bead_id,
          receipt,
          verify_order
        );
      }
      const expected_key = receipt
        ? {
            effective_base_sha: receipt.effective_base_sha,
            head_sha: receipt.head_sha,
            candidate_tree_sha: receipt.candidate_tree_sha,
            script_object_type: receipt.script_object_type,
            script_mode: receipt.script_mode,
            script_blob_sha: receipt.script_blob_sha
          }
        : null;
      return {
        pr,
        verdict: evaluateMergeGate(deps.observations.get(workspace, bead_id), {
          review_receipt_state,
          receipt_state,
          verify_receipt_state: {
            declaration_state: 'present',
            receipt:
              receipt?.state === 'succeeded' || receipt?.state === 'failed'
                ? receipt
                : null,
            expected_key
          }
        }),
        target_base: pinned.base,
        base_sha: pinned.base_oid,
        repo_operations: true,
        verify_operation_id: ensured.operation_id,
        verify_attempted: true,
        authority_unreadable,
        receipt_state
      };
    }
    return {
      pr,
      verdict: evaluateMergeGate(deps.observations.get(workspace, bead_id), {
        review_receipt_state: 'current',
        verify_receipt_state: {
          declaration_state: 'absent',
          receipt: null
        }
      })
    };
  }

  /**
   * Whether a gated PR that reads MERGED names its merge commit.
   *
   * @param {any} pr
   * @returns {boolean}
   */
  function mergedShaObserved(pr) {
    return (
      pr.state !== 'MERGED' ||
      (typeof pr.merged_sha === 'string' &&
        /^[0-9a-f]{40}$/i.test(pr.merged_sha))
    );
  }

  /**
   * Name the check that refused a merge for a reader that settles that exact
   * check: a Worker that decides itself, or anyone when it never got a seat.
   * Once the turn is released, another gate reading only sees a deferred check.
   *
   * @param {any} q
   * @param {string} bead_id
   * @param {string|null|undefined} operation_id
   */
  function blockingCheck(q, bead_id, operation_id) {
    return operation_id &&
      (q.completion_intents?.[bead_id]?.worker_decision ||
        heldForSeat(
          deps.store.snapshot(workspace).repo_operations?.[operation_id]
        ))
      ? { verify_operation_id: operation_id }
      : {};
  }

  /**
   * @param {string} bead_id
   * @param {string|undefined} authority_id
   */
  function reverifyStillActive(bead_id, authority_id) {
    const queue = deps.store.snapshot(workspace);
    return (
      queue.auto_merge === true &&
      reverifyAuthority(queue, bead_id)?.id === authority_id
    );
  }

  /**
   * The queue item's `[머지]` authority as a verify re-run request (UI-6i6ws).
   * A same-head reverify carries its own scoped authority.
   *
   * @param {any} q
   * @param {string} bead_id
   */
  function verifyRetry(q, bead_id) {
    const reverify = reverifyAuthority(q, bead_id);
    if (reverify) {
      return {
        granted_at: reverify.granted_at,
        head_sha: reverify.requested_head_sha,
        reverify: reverify.reverify,
        authority_id: reverify.id
      };
    }
    const entry = Array.isArray(q?.merge_queue)
      ? q.merge_queue.find(
          (/** @type {any} */ item) => item && item.bead_id === bead_id
        )
      : null;
    const authority = entry?.authority;
    if (
      !authority ||
      authority.source !== 'manual' ||
      typeof authority.granted_at !== 'number' ||
      typeof authority.requested_head_sha !== 'string'
    ) {
      return null;
    }
    // The click's arrival, taken before its probe, when the click recorded
    // one: a failure the probe itself produced ends after it and is adopted.
    return {
      granted_at:
        typeof authority.clicked_at === 'number' &&
        Number.isFinite(authority.clicked_at)
          ? authority.clicked_at
          : authority.granted_at,
      head_sha: authority.requested_head_sha
    };
  }

  /**
   * The completion gate's authority for a workspace PR: the declared base,
   * resolved and pinned, and the ordinary gate.
   *
   * @param {Queue} q
   * @param {string} bead_id
   * @param {number} number
   * @returns {Promise<{ ok: true, gated: any, authority: { target_base: string, base_sha: string } }|CompletionGateRefusal>}
   */
  async function workspaceCompletionAuthority(q, bead_id, number) {
    const verify_retry = verifyRetry(q, bead_id);
    if (typeof deps.resolveBase !== 'function') {
      return { ok: false, reason: 'base_unresolved:no_resolver' };
    }
    let pinned;
    try {
      pinned = await deps.resolveBase({ force: true });
    } catch {
      return { ok: false, reason: 'base_unresolved:git_error' };
    }
    if (!pinned.ok) {
      return {
        ok: false,
        ...gateFailure({
          error: `base_unresolved:${pinned.step}`,
          ...(pinned.failure_class
            ? { failure_class: pinned.failure_class }
            : {})
        })
      };
    }
    const expected = await expectedBaseFor(q, bead_id, pinned);
    if (!expected.ok) {
      return { ok: false, reason: expected.reason };
    }
    if (pinned.base !== expected.base) {
      return {
        ok: false,
        reason: `base_pin_mismatch:${expected.base}!=${pinned.base}`
      };
    }
    if (typeof pinned.base_oid !== 'string' || pinned.base_oid.length === 0) {
      return { ok: false, reason: 'base_sha_unobserved' };
    }
    const gated = await gateNow(bead_id, number, pinned, verify_retry);
    if ('error' in gated) {
      return { ok: false, ...gateFailure(gated) };
    }
    if (!gated.hold) {
      const base_ok = await baseGate(q, bead_id, gated.pr.base_ref, expected);
      if (!base_ok.ok) {
        return { ok: false, reason: base_ok.reason };
      }
    }
    if (!mergedShaObserved(gated.pr)) {
      return { ok: false, reason: 'merge_sha_unobserved' };
    }
    const authority =
      gated.pr.state === 'OPEN'
        ? { target_base: gated.target_base, base_sha: gated.base_sha }
        : { target_base: pinned.base, base_sha: pinned.base_oid };
    if (
      authority.target_base !== expected.base ||
      typeof authority.base_sha !== 'string' ||
      authority.base_sha.length === 0
    ) {
      return { ok: false, reason: 'base_authority_unobserved' };
    }
    return {
      ok: true,
      gated,
      authority: {
        target_base: authority.target_base,
        base_sha: authority.base_sha
      }
    };
  }

  /**
   * The completion gate's authority for a pinned foreign PR (UI-k467 §3.4):
   * `foreign_base` is the expected base, and its tip is the one fetched from
   * the bound remote — by the foreign gate for an OPEN PR it judged, by a
   * fresh fetch otherwise. The number comes from the same `pr_url` parse as
   * the slug.
   *
   * @param {string} bead_id
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @param {{ number: number, url?: string|null }} ref
   * @returns {Promise<{ ok: true, gated: any, authority: { target_base: string, base_sha: string } }|CompletionGateRefusal>}
   */
  async function foreignCompletionAuthority(bead_id, target, ref) {
    const pinned = prNumberFor(target, ref);
    if (!pinned.ok) {
      return { ok: false, reason: pinned.reason };
    }
    const gated = await foreignGateNow(bead_id, pinned.number, target);
    if ('error' in gated) {
      return { ok: false, ...gateFailure(gated) };
    }
    if (!mergedShaObserved(gated.pr)) {
      return { ok: false, reason: 'merge_sha_unobserved' };
    }
    /** @type {string|null} */
    let base_sha =
      gated.pr.state === 'OPEN' && typeof gated.base_sha === 'string'
        ? gated.base_sha
        : null;
    if (base_sha === null) {
      const bound = await bindForeignTarget(target, deps.gitRun);
      if (!bound.ok) {
        return { ok: false, reason: bound.reason };
      }
      const tip = await fetchForeignBaseTip(bound.target, deps.gitRun);
      if (!tip.ok && isTransientGithubFailure(tip.failure_class)) {
        return {
          ok: false,
          ...gateFailure({
            error: 'base_authority_unobserved',
            failure_class: tip.failure_class
          })
        };
      }
      base_sha = tip.ok ? tip.sha : null;
    }
    if (base_sha === null || base_sha.length === 0) {
      return { ok: false, reason: 'base_authority_unobserved' };
    }
    return {
      ok: true,
      gated,
      authority: { target_base: target.base, base_sha }
    };
  }

  /**
   * Re-run the authoritative merge gate and expose only the SHA-bound evidence
   * the completion coordinator needs. This path never updates a branch, merges
   * a PR, or starts cleanup.
   *
   * @param {string} bead_id
   * @param {'root'} [role]
   * @returns {Promise<any>}
   */
  async function completionGate(bead_id, role = 'root') {
    const q = deps.store.snapshot(workspace);
    const member = await laneMembership(q, bead_id);
    if (!member.ok) {
      return { ok: false, reason: member.reason };
    }
    const intent = q.completion_intents?.[bead_id];
    // A pinned foreign PR runs the SAME saga with its target as the authority
    // (UI-k467 §3.4): the foreign gate (detection, bound checkout, the three
    // `foreign_handoff` causes, target `[verify]`) replaces the workspace base
    // resolution, so a verify failure lands as the same `pre_merge_hold`.
    const foreign = await foreignTargetFor(
      bead_id,
      member.external ? member.pr_url : null,
      member.external ? member.metadata : null
    );
    if (foreign.state === 'invalid') {
      return { ok: false, reason: foreign.reason };
    }
    if (
      member.external &&
      (!intent?.session_pr ||
        intent.subject.pr_url !== member.pr_url ||
        foreign.state !== 'none' ||
        (await prMatchesOrigin(deps.gh, repo, member.pr_url)) !== true)
    ) {
      return { ok: false, reason: 'external_completion_unsupported' };
    }
    const ref = member.external
      ? { number: parsePrNumber(member.pr_url), url: member.pr_url }
      : resolvePrRef(q, bead_id, null);
    if (!ref || typeof ref.number !== 'number') {
      return { ok: false, reason: 'pr_ref_unknown' };
    }
    const judged =
      foreign.state === 'ok'
        ? await foreignCompletionAuthority(bead_id, foreign.target, {
            ...ref,
            number: ref.number
          })
        : await workspaceCompletionAuthority(q, bead_id, ref.number);
    if (!judged.ok) {
      return judged;
    }
    const { gated, authority } = judged;
    if (member.external && gated.pr.url !== ref.url) {
      return { ok: false, reason: 'completion_pr_changed' };
    }
    if (
      member.external &&
      gated.pr.state === 'MERGED' &&
      !promoteCompletionSessionPr(bead_id, gated.pr)
    ) {
      return { ok: false, reason: 'external_deployment_promote_failed' };
    }
    const entry = deps.observations.get(workspace, bead_id);
    const verify = entry?.verify;
    return {
      ok: true,
      // §10: the automatic metadata watch must be able to tell a refusal from
      // an unread record. Every other caller ignores this field.
      authority_unreadable: gated.authority_unreadable === true,
      target_base: authority.target_base,
      base_sha: authority.base_sha,
      head_ref: gated.pr.head_ref || null,
      subject: {
        role,
        bead_id,
        pr_url: gated.pr.url,
        head_sha: gated.pr.head_sha,
        base_sha: authority.base_sha,
        merged_sha: gated.pr.state === 'MERGED' ? gated.pr.merged_sha : null
      },
      verdict: gated.verdict,
      evidence: {
        // Which key moved, not only which code fired: the terminal record is
        // the only place a person reads the cause from (spec §4.2).
        ...(gated.receipt_state?.state === 'unbacked'
          ? {
              receipt: {
                codes: gated.receipt_state.codes,
                details: gated.receipt_state.details
              }
            }
          : {}),
        ...(verify
          ? {
              verify: {
                head_sha: verify.head_sha,
                operation_id: verify.operation_id,
                ok: verify.ok,
                reason: verify.reason,
                ...(typeof verify.output_tail === 'string'
                  ? { output_tail: verify.output_tail.slice(-4000) }
                  : {}),
                ...(typeof verify.log_path === 'string'
                  ? { log_path: verify.log_path }
                  : {})
              }
            }
          : {})
      }
    };
  }

  /**
   * Start the red-base wait's base-only verify (UI-ty6k §3 결정 2): the pinned
   * base checked out alone — no PR head squashed in — through the same
   * operation ledger and the `[verify]` script that base declares. It returns
   * once the operation is recorded; {@link awaitCompletionBaseVerify} reads its
   * result. A base that declares no verify, or opted out of it, starts nothing.
   *
   * @param {string} bead_id - The root Bead the wait belongs to.
   * @param {{ target_base: string, base_sha: string }} input
   * @returns {Promise<{ ok: true, operation_id: string, timeout_ms: number|null }|{ ok: false, reason: string }>}
   */
  async function startCompletionBaseVerify(bead_id, input) {
    if (!repo_operations) {
      return { ok: false, reason: 'repo_operations_unavailable' };
    }
    const { target_base, base_sha } = input;
    if (
      typeof target_base !== 'string' ||
      target_base.length === 0 ||
      typeof base_sha !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(base_sha)
    ) {
      return { ok: false, reason: 'base_sha_unobserved' };
    }
    const config = await repo_operations.hasConfig(base_sha);
    if (!config.ok) {
      return { ok: false, reason: config.code || 'repo_ops_config_invalid' };
    }
    if (typeof config.verify_script_path !== 'string') {
      return { ok: false, reason: 'verify_undeclared' };
    }
    const ensured = await repo_operations.ensureVerify({
      repo,
      origin: 'origin',
      target_base,
      base_sha,
      head_sha: base_sha,
      final_sha: base_sha,
      base_only: true,
      bead_id,
      script_path: config.verify_script_path
    });
    if (
      ensured.inert ||
      !ensured.ok ||
      typeof ensured.operation_id !== 'string'
    ) {
      return {
        ok: false,
        reason:
          ensured.code || (ensured.inert ? 'verify_inert' : 'verify_failed')
      };
    }
    return {
      ok: true,
      operation_id: ensured.operation_id,
      timeout_ms:
        typeof ensured.timeout_ms === 'number' ? ensured.timeout_ms : null
    };
  }

  /**
   * Wait for the base-only verify to settle and read its result, bound to the
   * base it ran on. Null when it did not settle in its time.
   *
   * @param {string} operation_id
   * @param {{ base_sha: string, timeout_ms?: number|null }} input
   * @returns {Promise<{ operation_id: string, state: 'succeeded'|'failed', reason: string }|null>}
   */
  async function awaitCompletionBaseVerify(operation_id, input) {
    if (!repo_operations) {
      return null;
    }
    const receipt = await repo_operations.waitForTerminal(operation_id, {
      head_sha: input.base_sha,
      ...(typeof input.timeout_ms === 'number'
        ? { timeout_ms: input.timeout_ms }
        : {})
    });
    if (
      !receipt ||
      receipt.head_sha !== input.base_sha.toLowerCase() ||
      receipt.effective_base_sha !== input.base_sha.toLowerCase() ||
      (receipt.state !== 'succeeded' && receipt.state !== 'failed')
    ) {
      return null;
    }
    return {
      operation_id:
        typeof receipt.operation_id === 'string'
          ? receipt.operation_id
          : operation_id,
      state: receipt.state,
      reason:
        typeof receipt.reason === 'string' ? receipt.reason : receipt.state
    };
  }

  // -------------------------------------------------------------------------
  // Post-merge cleanup — ONE implementation, two triggers (§6).
  // -------------------------------------------------------------------------

  /**
   * Step 1 — base 동기화, with an EXPLICIT outcome (§6). The shared
   * {@link createBaseSync} owns the fetch, the helper run and the outcome; the
   * quick_fix landing uses the same function after its close.
   *
   * @param {string} target_base
   * @param {string|null} [candidate_sha]
   * @returns {Promise<import('./base-sync.js').BaseSyncResult>}
   */
  function syncBase(target_base, candidate_sha = null) {
    return base_sync_runner.syncBase(target_base, candidate_sha);
  }

  /**
   * Step 2 — compatibility verification from the exact pinned repository
   * declaration, run against the MERGED base in a detached worktree. An absent
   * `[verify]` lane is inert; an unreadable or invalid declaration fails closed.
   *
   * The resolution is pinned to `base_sha` — the merged base this step verifies
   * — so the commands come from the same commit as the code they run against.
   *
   * @param {string} bead_id
   * @param {string} base_sha
   * @returns {Promise<{ ok: true }|{ ok: false, reason: string, detail?: string, output_tail?: string, log_path?: string, retry_count?: number }>}
   */
  async function postMergeVerify(bead_id, base_sha) {
    const resolved = await resolveVerify({ sha: base_sha });
    if (resolved.state === 'absent') {
      return { ok: true };
    }
    if (resolved.state !== 'resolved') {
      return {
        ok: false,
        reason: resolved.reason || 'repo_ops_config_invalid'
      };
    }
    /** @type {{ ok: boolean, reason: string, detail?: string, output_tail?: string, log_path?: string, attempts?: { reason: string, log_path?: string }[] }} */
    let r;
    try {
      r = await runVerify({
        repo,
        bead_id: `${bead_id}-postmerge`,
        sha: base_sha,
        pr_number: null,
        cmd: resolved.value.cmd,
        timeout_ms: resolved.value.timeout_ms,
        retry_flaky: true
      });
    } catch (err) {
      log('post-merge verification threw for %s: %o', bead_id, err);
      return { ok: false, reason: 'verify_cmd_spawn_error' };
    }
    if (r.ok && Array.isArray(r.attempts) && r.attempts.length === 2) {
      await appendVerifyFlakeNote(bead_id, 'post_merge_verify', r.attempts);
    }
    return r.ok
      ? { ok: true }
      : {
          ok: false,
          reason: r.reason,
          detail: r.detail,
          output_tail: r.output_tail,
          log_path: r.log_path,
          retry_count: Array.isArray(r.attempts)
            ? Math.max(0, r.attempts.length - 1)
            : 0
        };
  }
  /**
   * Close one bead with a confirming readback (the contract's "readback" —
   * PR Finish closes, and a close nobody confirmed is not a close).
   *
   * `wrote` reports whether the `closed` WRITE was issued without throwing,
   * separately from whether the readback confirmed it. The two differ in exactly
   * the case that matters: a write that landed and a readback that could not be
   * completed leaves bd `closed` while this returns `ok: false`, so the caller
   * must still restore the status rather than assume nothing happened.
   *
   * @param {string} id
   * @param {string|null} [merge_sha]
   * @returns {Promise<{ ok: boolean, wrote: boolean }>}
   */
  async function closeBead(id, merge_sha) {
    let wrote = false;
    try {
      await closeAfterLanding(deps.bd, id, 'merged', merge_sha);
      wrote = true;
      return { ok: (await deps.bd.readStatus(id)) === 'closed', wrote };
    } catch (err) {
      log('bd close failed for %s: %o', id, err);
      return { ok: false, wrote };
    }
  }

  /**
   * Put a bead back to `resolved` with a confirming readback — the repair for a
   * cleanup that stopped AT the parent close (§6, worker-deploy-hook §2).
   *
   * The spec's failure contract is "bead stays `resolved`, handed back to a
   * human". A close that landed (or may have landed) makes that false by doing
   * nothing: the bead reads on the board as finished work while the cleanup
   * actually stopped. Restoring first is what makes the durable failure record
   * accurate.
   *
   * With the parent close moved LAST there is exactly one caller: no step runs
   * after it, so no other failure can find bd already touched.
   *
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async function restoreResolved(id) {
    try {
      await deps.bd.setStatus(id, 'resolved');
      return (await deps.bd.readStatus(id)) === 'resolved';
    } catch (err) {
      log('bd resolved restore failed for %s: %o', id, err);
      return false;
    }
  }

  /**
   * Step 5 — worktree + remote/local branch cleanup. Each removal tolerates
   * "already gone" (GitHub's auto-delete-branch, a worktree the user pruned)
   * but ONLY after CONFIRMING absence: a failed delete whose target still
   * exists stops the cleanup. Nothing here force-pushes or rewrites history —
   * deleting the merged PR's own topic branch is the whole of it, and its
   * ownership is exactly as clear as the merge that just landed it.
   *
   * LOCK BOUNDARY (§8): the worktree removal takes the repo topology lock
   * INSIDE the worktree manager, so it runs first and unlocked here; the branch
   * deletions — which mutate the same ref database — then run under an
   * explicitly acquired hold of that lock. Wrapping both would deadlock on the
   * non-reentrant mutex.
   *
   * @param {string} bead_id
   * @param {string|null} [head_ref] - GitHub's own head branch name, when the
   * click-time gate observed one (UI-7agi §3).
   * @returns {Promise<{ ok: true }|{ ok: false, reason: string }>}
   */
  async function cleanupBranches(bead_id, head_ref = null) {
    const branch = headBranchFor(bead_id, head_ref);
    // The worktree is found BY THE BRANCH being deleted, not by a name derived
    // from the bead id (UI-u7hh §3) — the branch name comes from GitHub, and
    // deriving the worktree separately is what let the two disagree. No
    // `typeof` guard and no confirming re-check: the fallback a guard creates
    // is the very bug being fixed, and the lookup already decides inside one
    // lock hold, so there is nothing left to confirm afterwards.
    const wt = await deps.worktree.removeByBranch({ repo, branch });
    if (!wt.ok) {
      return { ok: false, reason: 'worktree_remove_failed' };
    }

    return deps.worktree.withTopologyLock(repo, async () => {
      const local = await deps.gitRun(['branch', '-D', branch], { cwd: repo });
      if (local.code !== 0) {
        const still = await deps.gitRun(
          ['rev-parse', '--verify', `refs/heads/${branch}`],
          { cwd: repo }
        );
        if (still.code === 0) {
          return {
            ok: /** @type {const} */ (false),
            reason: 'local_branch_delete_failed'
          };
        }
      }

      const remote = await deps.gitRun(['push', 'origin', '--delete', branch], {
        cwd: repo
      });
      if (remote.code !== 0) {
        const still = await deps.gitRun(
          ['ls-remote', '--heads', 'origin', branch],
          {
            cwd: repo
          }
        );
        if (still.code !== 0 || still.stdout.trim().length > 0) {
          return {
            ok: /** @type {const} */ (false),
            reason: 'remote_branch_delete_failed'
          };
        }
      }
      return { ok: /** @type {const} */ (true) };
    });
  }

  /**
   * Put the one line a cleanup that backed up leftover content leaves on the
   * bead's history (UI-w2ou §3.4), whether or not it then removed the
   * worktree. The seq names the backup and the outcome, so a rerun that
   * reuses the backup re-appends the same id and a later removal still
   * shows. The result is ignored — history never decides whether a cleanup
   * continues.
   *
   * @param {string} bead_id
   * @param {{ path: string, file_count: number }} backup
   * @param {boolean} worktree_removed
   */
  function recordCleanupBackup(bead_id, backup, worktree_removed) {
    if (!deps.timeline) {
      return;
    }
    try {
      deps.timeline.append({
        bead_id,
        kind: 'merge_step',
        seq: `branch_cleanup:backup:${path.basename(backup.path)}:${worktree_removed ? 'removed' : 'kept'}`,
        summary: worktree_removed
          ? `정리 — 커밋 안 된 변경 ${backup.file_count}개를 백업하고 워크트리를 지움`
          : `정리 — 커밋 안 된 변경 ${backup.file_count}개를 백업함(워크트리는 남김)`,
        detail: backup.path
      });
    } catch (err) {
      log('cleanup backup timeline record failed for %s: %o', bead_id, err);
    }
  }

  /**
   * Normal post-merge cleanup uses the manager's single-lock content proof for
   * the local worktree/ref, then keeps the existing remote ownership check.
   * Explicit discard continues to use {@link cleanupBranches}.
   *
   * @param {string} bead_id
   * @param {string|null} head_ref
   * @param {string|null} head_sha
   * @param {string} merge_sha
   * @returns {Promise<{ ok: true }|{ ok: false, reason: string, detail?: string }>}
   */
  async function cleanupCompletedBranches(
    bead_id,
    head_ref,
    head_sha,
    merge_sha
  ) {
    const branch = headBranchFor(bead_id, head_ref);
    let expected_head = head_sha;
    if (
      typeof expected_head !== 'string' ||
      !/^[0-9a-f]{40,64}$/i.test(expected_head)
    ) {
      const observed = await deps.gitRun(
        ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
        { cwd: repo }
      );
      if (observed.code !== 0 && observed.code !== 1) {
        return { ok: false, reason: 'worktree_remove_failed' };
      }
      expected_head =
        observed.code === 0 ? observed.stdout.trim() : '0'.repeat(40);
    }
    const local = await deps.worktree.removeCompleted({
      repo,
      branch,
      expected_path: deps.worktree.pathFor(repo, branch),
      expected_head,
      delivered_sha: merge_sha
    });
    const backup =
      local.backup && typeof local.backup.path === 'string'
        ? local.backup
        : null;
    if (backup) {
      recordCleanupBackup(bead_id, backup, local.worktree_removed === true);
    }
    if (!local.ok) {
      // `backup=` is appended AFTER the one `manager_reason=` token the retry
      // classifier counts (resolution-ladder.js), so the class is unchanged.
      return {
        ok: false,
        reason:
          local.reason === 'ref_delete_failed'
            ? 'local_branch_delete_failed'
            : 'worktree_remove_failed',
        detail: `manager_reason=${local.reason ?? 'unknown'} worktree_removed=${local.worktree_removed === true} branch_removed=${local.branch_removed === true}${backup ? ` backup=${backup.path}` : ''}`
      };
    }
    return deps.worktree.withTopologyLock(repo, async () => {
      const remote = await deps.gitRun(['push', 'origin', '--delete', branch], {
        cwd: repo
      });
      if (remote.code !== 0) {
        const still = await deps.gitRun(
          ['ls-remote', '--heads', 'origin', branch],
          { cwd: repo }
        );
        if (still.code !== 0 || still.stdout.trim().length > 0) {
          return {
            ok: /** @type {const} */ (false),
            reason: 'remote_branch_delete_failed'
          };
        }
      }
      return { ok: /** @type {const} */ (true) };
    });
  }

  /**
   * Announce the merge that CLOSED the bead (UI-9rrk). One hook covers both
   * triggers because both converge on `runCleanup`. The notifier is optional
   * and no-throw by its own contract, so this can never turn a finished cleanup
   * into a failed one — the guard below keeps that true for an injected fake
   * that breaks the contract.
   *
   * AWAITED by the caller (UI-vb0t §3.4): reading the bead title makes the send
   * asynchronous. Closure is not complete until the notifier has spawned its
   * detached child; the child exit remains outside this action.
   *
   * @param {string} bead_id
   * @param {string|null} pr_url
   */
  async function announceMerged(bead_id, pr_url) {
    if (!notify) {
      return;
    }
    try {
      await notify.mergeCompleted({ bead_id, pr_url, repo });
    } catch (err) {
      log('merge notify failed: %o', err);
    }
  }

  /**
   * @param {Queue} q
   * @param {string} bead_id
   * @param {{ merge_sha?: string|null }} refs
   * @param {import('./foreign-target.js').ForeignPrTarget|null} [target]
   * @returns {Promise<string|null>}
   */
  async function cleanupMergeSha(q, bead_id, refs, target = null) {
    const candidates = [
      refs.merge_sha,
      q.completion_intents?.[bead_id]?.subject?.merged_sha,
      authoritativeMergeSha(deps.observations.get(workspace, bead_id)?.pr)
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && /^[0-9a-f]{40}$/i.test(candidate)) {
        return candidate.toLowerCase();
      }
    }
    const ref = resolvePrRef(
      q,
      bead_id,
      external ? external.get(workspace, bead_id) : null
    );
    const pinned = prNumberFor(target, ref);
    if (!pinned.ok) {
      return null;
    }
    try {
      const detail = await ghFor(target).prDetail(repo, pinned.number);
      return detail.state === 'ok' && detail.data.state === 'MERGED'
        ? authoritativeMergeSha(detail.data)
        : null;
    } catch {
      return null;
    }
  }

  /**
   * The `post_merge_jobs` step (UI-i60a §1–§3): apply every job file the merged
   * tree carries that this workspace has not applied yet, exactly once per file
   * content, before the row is allowed to close. The judgment and execution are
   * the shared runner's (`post-merge-job.js`, UI-1eag §3.1); this row supplies
   * its merge SHA, its retry authority and its failure record.
   *
   * Returns null when the step is done and closure may continue; anything else
   * is the cleanup result that stops it — a failure record, or a pending wait
   * on an execution this pass must not duplicate.
   *
   * @param {string} bead_id
   * @param {any} row - The `pr_wait` row, for the cursor-recorded merge sha.
   * @param {{ base_sync: BaseSyncOutcome|null, job_retry: boolean, force_request?: string }} options
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync: BaseSyncOutcome|null }|null>}
   */
  async function runPostMergeJobs(bead_id, row, options) {
    const base_sync = options.base_sync;
    const merge_sha = await cleanupMergeSha(
      deps.store.snapshot(workspace),
      bead_id,
      { merge_sha: row?.merge_sha ?? null }
    );
    if (merge_sha === null) {
      return await failCleanup(
        bead_id,
        'post_merge_jobs',
        'merge_sha_unobserved',
        base_sync
      );
    }
    return post_merge_jobs.run({
      bead_id,
      merge_sha,
      job_retry: options.job_retry === true,
      ...(options.force_request
        ? { force_request: options.force_request }
        : {}),
      resolveTargetBase: () =>
        expectedBaseFor(deps.store.snapshot(workspace), bead_id),
      onFailure: (reason, evidence) =>
        failCleanup(
          bead_id,
          'post_merge_jobs',
          reason,
          base_sync,
          undefined,
          undefined,
          undefined,
          evidence.log_path
        ),
      onPending: () =>
        /** @type {{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync: BaseSyncOutcome|null }} */ ({
          ok: true,
          pending: true,
          step: 'post_merge_jobs',
          reason: null,
          base_sync
        })
    });
  }

  /**
   * Execute only the closure half once the repo operations for this row have
   * reached a terminal success.
   *
   * `job_retry_authorized` is deliberately NOT derived from `resume_failure`:
   * every boot- and coordinator-driven resume passes `resume_failure` too, and
   * §3 lets an outcome-unknown job be re-run only under a human click. Only
   * {@link retryCleanupLocked} — whose callers are the [정리] retry and the
   * [머지] click on an already-merged PR — carries that authority.
   *
   * @param {string} bead_id
   * @param {boolean} [resume_failure]
   * @param {boolean} [job_retry_authorized]
   * @param {{ state: 'none' }|{ state: 'invalid', reason: string }|{ state: 'ok', target: import('./foreign-target.js').ForeignPrTarget }|null} [foreign_judged]
   * - The foreign target judgment the calling action already re-read at its
   * entry (UI-k467 §3.1); null makes this closure, as a resume entry, re-read.
   * @param {string} [force_request] - As in {@link runCleanup}, for its jobs.
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync: BaseSyncOutcome|null }>}
   */
  async function closeCoveredRow(
    bead_id,
    resume_failure = false,
    job_retry_authorized = false,
    foreign_judged = null,
    force_request
  ) {
    const q = deps.store.snapshot(workspace);
    const row = q.pr_wait.find(
      (/** @type {any} */ entry) => entry.bead_id === bead_id
    );
    if (!row) {
      return {
        ok: false,
        step: null,
        reason: 'not_in_pr_wait',
        base_sync: null
      };
    }
    const prior_failure = q.cleanup_failed?.[bead_id];
    if (
      !prior_failure &&
      row.cleanup_cursor === 'parent_close' &&
      Object.values(q.attempts || {}).some(
        (/** @type {any} */ attempt) =>
          attempt.bead_id === bead_id &&
          attempt.shared_acceptance &&
          attempt.head_sha === row.merge_sha
      )
    ) {
      return closeAndSettle(bead_id, row);
    }
    const closure_start = CLEANUP_STEPS.indexOf(CLOSURE_STEPS[0]);
    const prior_step_index = prior_failure
      ? CLEANUP_STEPS.indexOf(prior_failure.step)
      : -1;
    if (prior_failure && prior_step_index >= closure_start && !resume_failure) {
      return {
        ok: false,
        step: prior_failure.step,
        reason: prior_failure.reason,
        base_sync: null
      };
    }
    // The observation retry budget survives until success or the next failure.
    if (
      prior_failure &&
      prior_failure.step !== 'branch_cleanup' &&
      prior_failure.step !== 'base_containment'
    ) {
      deps.store.clearCleanupFailure(workspace, bead_id);
    }
    // Resume is decided BY NAME, never by an offset into the half: an index
    // comparison would silently resume a stored record one step earlier or later
    // every time the sequence changes. A failure recorded outside the half
    // replays it whole, which is what its steps are idempotent for.
    const resume_step =
      prior_failure && CLOSURE_STEPS.includes(prior_failure.step)
        ? prior_failure.step
        : null;
    const resume_index =
      resume_step === null ? 0 : CLOSURE_STEPS.indexOf(resume_step);
    /** @param {string} step */
    const runsFrom = (step) => CLOSURE_STEPS.indexOf(step) >= resume_index;
    // A pinned foreign PR (UI-k467 §3.6): its post-merge jobs belong to the
    // target and are never run here, and its branch cleanup is the owned
    // residue only. Re-read because this is also the restart/[정리] entry.
    const foreign =
      foreign_judged ?? (await foreignTargetFor(bead_id, row.pr_url || null));
    if (foreign.state === 'ok') {
      if (runsFrom('branch_cleanup')) {
        deps.store.setCleanupCursor?.(workspace, {
          bead_id,
          cursor: 'branch_cleanup'
        });
        markStep(bead_id, 'branch_cleanup');
        const facts = await cleanupFacts(bead_id, foreign);
        await cleanupForeignResidueOf(bead_id, foreign.target, {
          head_sha: facts.head_sha,
          head_ref: row.head_ref || facts.head_ref
        });
      }
      return closeAndSettle(bead_id, row);
    }
    if (foreign.state === 'invalid') {
      return failCleanup(
        bead_id,
        resume_step || CLOSURE_STEPS[0],
        foreign.reason,
        null
      );
    }
    if (runsFrom('post_merge_jobs')) {
      deps.store.setCleanupCursor?.(workspace, {
        bead_id,
        cursor: 'post_merge_jobs'
      });
      markStep(bead_id, 'post_merge_jobs');
      const jobs = await runPostMergeJobs(bead_id, row, {
        base_sync: null,
        // §3: an outcome-unknown job is re-judged, re-recorded and re-run only
        // under a human-authorized retry OF THIS STEP. A boot resume or a
        // coordinator replay of an interrupted row carries no such authority
        // and must terminate instead.
        job_retry:
          job_retry_authorized === true && resume_step === 'post_merge_jobs',
        force_request
      });
      if (jobs !== null) {
        return jobs;
      }
    }
    if (runsFrom('branch_cleanup')) {
      deps.store.setCleanupCursor?.(workspace, {
        bead_id,
        cursor: 'branch_cleanup'
      });
      markStep(bead_id, 'branch_cleanup');
      const facts = await cleanupFacts(bead_id);
      const merge_sha = facts.merge_sha;
      if (typeof merge_sha !== 'string') {
        return failCleanup(
          bead_id,
          'branch_cleanup',
          'cleanup_identity_unobserved',
          null
        );
      }
      const branches = await cleanupCompletedBranches(
        bead_id,
        row.head_ref || facts.head_ref,
        facts.head_sha,
        merge_sha
      );
      if (!branches.ok) {
        return failCleanup(
          bead_id,
          'branch_cleanup',
          branches.reason,
          null,
          false,
          branches.detail
        );
      }
    }
    return closeAndSettle(bead_id, row);
  }

  /**
   * The `parent_close` step and the lane settlement every closure ends with.
   *
   * @param {string} bead_id
   * @param {any} row - The `pr_wait` row being closed.
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync: BaseSyncOutcome|null }>}
   */
  async function closeAndSettle(bead_id, row) {
    deps.store.setCleanupCursor?.(workspace, {
      bead_id,
      cursor: 'parent_close'
    });
    markStep(bead_id, 'parent_close');
    // Restart loses in-memory membership. Read before closing so an interrupted
    // acceptance can resume without touching an already closed shared issue.
    let issue;
    try {
      issue = await deps.bd.readIssue?.(bead_id);
      if (
        (deps.bd.readIssue && !issue) ||
        (shared_subjects.has(bead_id) && !sharedMarked(issue?.metadata))
      ) {
        throw new Error('shared_spec_unavailable');
      }
    } catch (error) {
      log('closure membership unavailable for %s: %o', bead_id, error);
      return failCleanup(
        bead_id,
        'parent_close',
        'bd_read_failed',
        null,
        false
      );
    }
    const shared = sharedMarked(issue?.metadata);
    const closed =
      issue?.status === 'closed'
        ? { ok: true, wrote: false }
        : await closeBead(bead_id, row.merge_sha);
    if (!closed.ok) {
      return failCleanup(
        bead_id,
        'parent_close',
        'bd_close_failed',
        null,
        closed.wrote && !shared
      );
    }
    if (shared) {
      /** @type {string|undefined} */
      let review_key;
      const accept = async () => {
        review_key = undefined;
        const queue = /** @type {Queue} */ (deps.store.snapshot(workspace));
        await finishSharedSpec(
          workspace,
          issue,
          async (work, base, foreign) =>
            completedSharedEvidence(issue?.metadata, row.merge_sha) ||
            sharedLandingEvidence({
              work,
              base,
              foreign,
              bead_id,
              queue,
              landing: row.merge_sha,
              pr_url: row.pr_url,
              target_sha: row.cleanup_target_sha,
              head_sha:
                row.cleanup_head_sha ||
                queue.completion_intents[bead_id]?.merge_head_sha ||
                deps.observations.get(workspace, bead_id)?.pr?.head_sha,
              operations: repo_operations,
              gitRun: deps.gitRun,
              resolveRepoOps
            }),
          deps.reviewSharedCompletion
            ? {
                onRereview: (key) => {
                  review_key = key;
                }
              }
            : {}
        );
      };
      try {
        try {
          await accept();
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !SHARED_RESULT_RETRY_REASONS.has(error.message)
          ) {
            throw error;
          }
          // The Bead is already closed: waiting for the next cleanup replay
          // would leave it without its shared result for minutes.
          log('shared acceptance retries for %s: %o', bead_id, error);
          await sleep(SHARED_RESULT_RETRY_MS);
          await accept();
        }
        if (review_key && deps.reviewSharedCompletion) {
          const result = await deps.reviewSharedCompletion(
            bead_id,
            row.merge_sha,
            review_key
          );
          if (!result.ok) {
            throw new Error(result.reason || 'shared_spec_unavailable');
          }
          return {
            ok: true,
            pending: true,
            step: 'parent_close',
            reason: null,
            base_sync: null
          };
        }
        shared_subjects.delete(bead_id);
      } catch (error) {
        log('shared acceptance unavailable for %s: %o', bead_id, error);
        if (
          Object.values(
            deps.store.snapshot(workspace).repo_operations || {}
          ).some((operation) => forcedPast(operation, bead_id, row.merge_sha))
        ) {
          // A person finished this landing on a result no script gave
          // (worker-force-api §3). The Bead closes; the shared acceptance
          // stays open until real runs answer for the commit.
          deps.store.setUnconfirmedAcceptance(workspace, bead_id, {
            landing: row.merge_sha,
            pr_url: row.pr_url ?? null,
            target_sha: row.cleanup_target_sha ?? null,
            head_sha: row.cleanup_head_sha ?? null
          });
          shared_subjects.delete(bead_id);
          return settleClosedRow(bead_id, row);
        }
        return failCleanup(
          bead_id,
          'parent_close',
          'shared_spec_result',
          null,
          false,
          (error instanceof Error ? error.message : String(error)).slice(
            0,
            SHARED_RESULT_DETAIL_MAX_CHARS
          )
        );
      }
    }
    return settleClosedRow(bead_id, row);
  }

  /**
   * Move a row whose Bead is closed out of the lane.
   *
   * @param {string} bead_id
   * @param {any} row
   * @returns {Promise<{ ok: boolean, step: string|null, reason: string|null, base_sync: BaseSyncOutcome|null }>}
   */
  async function settleClosedRow(bead_id, row) {
    if (external && typeof external.drop === 'function') {
      try {
        external.drop(workspace, bead_id);
      } catch (err) {
        log('external row drop failed for %s: %o', bead_id, err);
      }
    }
    // The queue row leaves with the lane (UI-aui8 §4), and a GitHub hold it
    // stood on ends here: a cleanup the poller ran between two drains leaves
    // no row for the merge driver to close the hold's history on (§3.9).
    const hold_ctx = {
      workspace,
      store: deps.store,
      timeline: deps.timeline,
      now: deps.now || Date.now,
      log
    };
    const github_hold = queuedGithubHold(hold_ctx, bead_id);
    const moved = deps.store.moveToDone(workspace, { bead_id });
    if (moved.ok) {
      endGithubHold(hold_ctx, bead_id, github_hold);
      deps.store.markInteractiveSessionsSettled?.(workspace, bead_id, 'done');
      try {
        await deps.scheduler.reconcileInteractiveSessions?.(workspace);
      } catch (err) {
        log('interactive settlement reconcile failed for %s: %o', bead_id, err);
      }
    }
    notifyChanged(workspace);
    requestQueueTick();
    await announceMerged(bead_id, row.pr_url || null);
    return { ok: true, step: null, reason: null, base_sync: null };
  }

  /**
   * Run the whole cleanup in contract order. The SINGLE implementation both the
   * [머지] button and the poller's externally-observed MERGED go through — a
   * second copy for the external case is exactly the divergence §6 forbids.
   *
   * @param {string} bead_id
   * @param {{ base_ref?: string|null, head_ref?: string|null, pr_url?: string|null, merge_sha?: string|null, target_base?: string|null, verify_operation_id?: string|null, verified_base_sha?: string, verified_head_sha?: string }} [refs]
   * - What the click-time gate observed on GitHub (UI-7agi §3). Load-bearing
   * for an external PR, which has no attempt to read a target base from.
   * @param {{ retry_authorized?: boolean, automatic_retry?: boolean, settled_verify?: string, expected_target_sha?: string, force_request?: string, failed_target_sha?: string|null }} [options]
   * - `force_request`: the forced request this run answers, written on every
   * operation it creates (worker-force-api §3). `failed_target_sha`: the commit
   * of the deployment it runs again; a base that no longer contains it was
   * taken back or replaced, and is not deployed.
   * `retry_authorized`: a person's cleanup retry of a `repo_operations` stop
   * (UI-btsr §3.1). Only {@link retryCleanupLocked} passes it; it lets that
   * step's verify and deploy record one new run of a failed operation instead
   * of adopting it. `settled_verify`: the cleanup verify a boot resume already
   * waited to a success (UI-btsr §3.3), so the cleanup goes on to the deploy
   * without re-ensuring it. `expected_target_sha`: a `자동 진행` rerun
   * (UI-19sj §3.2) stops as `target_moved` — recording no new failure —
   * when the synced base tip is no longer the failed deploy's target, and
   * as `target_moved` or `repo_operation_busy` when the coordinator's last
   * check before the launch refuses it.
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync: BaseSyncOutcome|null, deploy_opted_out?: boolean }>}
   * - `deploy_opted_out` when it went on without the deployment because this
   * workspace turned deployment off.
   */
  async function runCleanup(bead_id, refs = {}, options = {}) {
    const retry_authorized = options.retry_authorized === true;
    const forced_run = options.force_request
      ? { force_request: options.force_request }
      : {};
    const automatic_retry =
      options.automatic_retry === true ||
      typeof options.expected_target_sha === 'string';
    let q = deps.store.snapshot(workspace);
    if (discardActive(q, bead_id)) {
      return {
        ok: false,
        step: null,
        reason: 'discard_in_progress',
        base_sync: null
      };
    }
    // A pinned foreign PR closes through its target (UI-k467 §3.6) — Worker
    // merge and GitHub direct merge alike reach here.
    const foreign = await foreignTargetFor(bead_id, refs.pr_url || null);
    if (foreign.state === 'invalid') {
      return failCleanup(bead_id, 'base_containment', foreign.reason, null);
    }
    if (foreign.state === 'ok') {
      // A foreign closure has no pinned deploy a `자동 진행` rerun could hold.
      if (typeof options.expected_target_sha === 'string') {
        return {
          ok: false,
          step: null,
          reason: 'auto_proceed_foreign',
          base_sync: null
        };
      }
      return runForeignCleanup(bead_id, foreign.target, refs);
    }
    // The EXPECTED base, never the observed one (§5): this is the branch that
    // gets synced, verified and deployed, so deriving it from the PR's own
    // metadata would let a wrongly-based PR pick its own post-merge target.
    const expected =
      typeof refs.target_base === 'string' && refs.target_base.length > 0
        ? { ok: /** @type {const} */ (true), base: refs.target_base }
        : await expectedBaseFor(q, bead_id);
    if (!expected.ok) {
      return failCleanup(bead_id, 'base_containment', expected.reason, null);
    }
    const target_base = expected.base;
    // The merge notification's url (UI-9rrk). The CLICK's own resolution wins:
    // an external row's registry entry can be one scan stale, and naming the
    // previous PR would be worse than naming none. Without a click (the
    // poller's observed MERGED) it falls back to this snapshot — read now,
    // because by the time it fires the lane row is already gone.
    const pr_url =
      refs.pr_url ||
      resolvePrRef(
        q,
        bead_id,
        external ? external.get(workspace, bead_id) : null
      )?.url ||
      null;
    // Lane bookkeeping belongs to beads the LANE actually holds. An external row
    // exists only in memory (UI-7agi §1/§2), so pushing it into the durable
    // `done` lane would make `queue.json` record a run that never happened here
    // — and §6's "the row disappears on the next scan" is how it actually
    // leaves. The deploy record is workspace-level and stays either way: a
    // deploy that really ran is a real fact about this repo.
    let durable = inPrWait(q, bead_id);
    if (repo_operations && !durable && external?.get(workspace, bead_id)) {
      const merge_sha = await cleanupMergeSha(q, bead_id, refs);
      if (merge_sha === null) {
        return {
          ok: false,
          step: 'base_containment',
          reason: 'merge_sha_unobserved',
          base_sync: null
        };
      }
      const promoted = deps.store.promoteMergedExternal(workspace, {
        bead_id,
        merge_sha,
        head_ref:
          refs.head_ref ||
          deps.observations.get(workspace, bead_id)?.pr?.head_ref ||
          null,
        pr_url
      });
      // `promoteMergedExternal` refuses a bead the lane ALREADY holds, and the
      // poller promotes external rows on its own (`pr-poller.js`) — so between
      // the `inPrWait` read above and the `await` on the merge sha, the row can
      // become durable underneath this call. That refusal is not a failure: the
      // post-condition this step owes is "the row is in `pr_wait`", so the lane
      // itself decides, exactly as the poller's own promote does. Only a bead
      // still outside the lane failed.
      q = deps.store.snapshot(workspace);
      durable = inPrWait(q, bead_id);
      if (!promoted.ok && !durable) {
        return {
          ok: false,
          step: 'repo_operations',
          reason: 'external_deployment_promote_failed',
          base_sync: null
        };
      }
    }

    /** @type {BaseSyncOutcome|null} */
    let base_sync = null;
    if (!repo_operations || !durable) {
      return failCleanup(
        bead_id,
        'repo_operations',
        'repo_operations_unavailable',
        null
      );
    }
    {
      const merge_sha = await cleanupMergeSha(q, bead_id, refs);
      if (merge_sha === null) {
        return failCleanup(
          bead_id,
          'base_containment',
          'merge_sha_unobserved',
          null
        );
      }
      deps.store.setCleanupCursor?.(workspace, {
        bead_id,
        cursor: 'base_containment',
        merge_sha,
        head_ref:
          refs.head_ref ||
          deps.observations.get(workspace, bead_id)?.pr?.head_ref ||
          null,
        pr_url
      });
      // The merge call pinned the head, so a MERGED observation of the same
      // PR and base settles an unconfirmed direct merge whichever path saw it.
      if (
        q.direct_merges?.[bead_id]?.state === 'calling' &&
        typeof pr_url === 'string'
      ) {
        deps.store.settleObservedDirectMerge(workspace, {
          bead_id,
          pr_url,
          target_base,
          merge_sha
        });
      }
      markStep(bead_id, 'base_containment');
      const synced = await syncBase(target_base);
      if (!synced.ok) {
        return failCleanup(bead_id, 'base_containment', synced.reason, null);
      }
      base_sync = synced.outcome;
      if (
        typeof options.expected_target_sha === 'string' &&
        synced.sha.toLowerCase() !== options.expected_target_sha.toLowerCase()
      ) {
        return {
          ok: false,
          step: 'repo_operations',
          reason: 'target_moved',
          base_sync
        };
      }
      if (options.failed_target_sha) {
        const covers_failed = await deps.gitRun(
          [
            'merge-base',
            '--is-ancestor',
            options.failed_target_sha,
            synced.sha
          ],
          { cwd: repo }
        );
        if (covers_failed.code !== 0) {
          // Nothing started; the failure it would rerun stays the row's record.
          return {
            ok: false,
            step: 'repo_operations',
            reason:
              covers_failed.code === 1
                ? 'deployment_target_not_covering_failed'
                : 'deployment_candidate_ancestry_check_failed',
            base_sync
          };
        }
      }
      const covers_merge = await deps.gitRun(
        ['merge-base', '--is-ancestor', merge_sha, synced.sha],
        { cwd: repo }
      );
      if (covers_merge.code === 1) {
        return failCleanup(
          bead_id,
          'base_containment',
          'deployment_target_not_covering_merge',
          base_sync
        );
      }
      if (covers_merge.code !== 0) {
        return failCleanup(
          bead_id,
          'base_containment',
          'deployment_candidate_ancestry_check_failed',
          base_sync
        );
      }
      deps.store.setCleanupCursor?.(workspace, {
        bead_id,
        cursor: 'repo_operations',
        cleanup_target_sha: synced.sha,
        cleanup_head_sha:
          refs.verified_head_sha ||
          deps.observations.get(workspace, bead_id)?.pr?.head_sha
      });
      markStep(bead_id, 'repo_operations');
      const config = repo_operations
        ? await repo_operations.hasConfig(synced.sha, {
            current_target_base: true
          })
        : { ok: true, present: false };
      if (!config.ok) {
        return failCleanup(
          bead_id,
          'repo_operations',
          config.code || 'repo_ops_config_invalid',
          base_sync
        );
      }
      if (config.present && repo_operations) {
        let effective_base_sha = refs.verified_base_sha;
        if (!effective_base_sha) {
          const parent = await deps.gitRun(['rev-parse', `${merge_sha}^`], {
            cwd: repo
          });
          effective_base_sha =
            parent.code === 0 ? parent.stdout.trim() : undefined;
        }
        if (
          !effective_base_sha ||
          !/^[0-9a-f]{40}$/i.test(effective_base_sha)
        ) {
          return failCleanup(
            bead_id,
            'repo_operations',
            'verify_candidate_mismatch',
            base_sync
          );
        }
        const verify_policy =
          await repo_operations.hasConfig(effective_base_sha);
        if (!verify_policy.ok) {
          return failCleanup(
            bead_id,
            'repo_operations',
            'verify_candidate_mismatch',
            base_sync
          );
        }
        // Spec §7.2/§8: a base declaring no [verify] must create no verify
        // stage and no verify-shaped failure. The head SHA is demanded after —
        // never before — the effective base says verify actually runs. A
        // cleanup verify that already ran stored the PR head it verified
        // (UI-btsr §3.3): a retry and a restart read that, since the
        // observation cache is not persistent; a first run has no such record
        // and reads the cache as before.
        const row = q.pr_wait.find(
          (/** @type {import('./queue-store.js').QueueEntry} */ entry) =>
            entry.bead_id === bead_id
        );
        const operations_now = q.repo_operations || {};
        const skip_verify =
          forcedPastStep(operations_now, 'verify', bead_id, merge_sha) ||
          Object.entries(operations_now).some(([id, op]) => {
            if (
              op.kind === 'verify' &&
              op.verify_stage !== 'pre_merge' &&
              op.target_sha === merge_sha &&
              forcedPast(op, bead_id, merge_sha)
            ) {
              // A person let this Bead go on past its verification
              // (worker-force-api §3).
              return true;
            }
            const pin = op.pr_skips?.[bead_id];
            return (
              pin &&
              op.kind === 'verify' &&
              op.verify_stage !== 'pre_merge' &&
              stopped(op) &&
              pin.bead_id === bead_id &&
              pin.operation_id === id &&
              op.repo_id === repo &&
              pin.target_base === target_base &&
              pin.pr_url === pr_url &&
              pin.base_sha === effective_base_sha &&
              pin.head_sha ===
                (refs.verified_head_sha ||
                  row?.cleanup_head_sha ||
                  deps.observations.get(workspace, bead_id)?.pr?.head_sha) &&
              pin.stage === 'post_merge' &&
              pin.merge_sha === merge_sha &&
              pin.target_sha === synced.sha
            );
          });
        if (
          !skip_verify &&
          typeof verify_policy.verify_script_path === 'string'
        ) {
          const pinned_direct =
            deps.store.snapshot(workspace).direct_merges?.[bead_id];
          const verified_head_sha =
            refs.verified_head_sha ||
            row?.cleanup_head_sha ||
            (pinned_direct?.state === 'merged' &&
            pinned_direct.merge_sha === merge_sha &&
            pinned_direct.pr_url === pr_url
              ? pinned_direct.head_sha
              : null) ||
            (
              await repo_operations.findCleanupVerifyOperation?.({
                target_base,
                bead_id,
                merged_sha: merge_sha
              })
            )?.head_sha ||
            deps.observations.get(workspace, bead_id)?.pr?.head_sha;
          if (
            typeof verified_head_sha !== 'string' ||
            !/^[0-9a-f]{40}$/i.test(verified_head_sha)
          ) {
            return failCleanup(
              bead_id,
              'repo_operations',
              'verify_head_sha_unobserved',
              base_sync
            );
          }
          // Boot resume already waited this merge's own cleanup verify to a
          // success (UI-btsr §3.3). Re-ensuring it would materialize a fresh
          // candidate checkout only to adopt the same record, and a checkout
          // failure there would stop a row whose verify already passed.
          const settled =
            typeof options.settled_verify === 'string'
              ? repo_operations.verifyReceipt(
                  options.settled_verify,
                  verified_head_sha,
                  bead_id,
                  merge_sha
                )
              : null;
          if (
            settled?.state !== 'succeeded' ||
            settled.effective_base_sha !== effective_base_sha.toLowerCase()
          ) {
            const receipt_operation_id =
              refs.verify_operation_id ||
              (q.completion_intents?.[bead_id]?.session_pr
                ? Object.entries(q.repo_operations).find(
                    ([, op]) =>
                      op.kind === 'verify' &&
                      provenSuccess(op) &&
                      op.repo_id === repo &&
                      op.target_base === target_base &&
                      op.effective_base_sha ===
                        effective_base_sha?.toLowerCase() &&
                      op.verify_head_shas.includes(
                        verified_head_sha.toLowerCase()
                      ) &&
                      op.subjects.some(
                        (/** @type {{ bead_id: string }} */ subject) =>
                          subject.bead_id === bead_id
                      )
                  )?.[0]
                : null);
            const direct =
              deps.store.snapshot(workspace).direct_merges?.[bead_id];
            const direct_merge =
              direct?.state === 'merged' &&
              direct.merge_sha === merge_sha &&
              direct.head_sha === verified_head_sha &&
              direct.pr_url === pr_url &&
              direct.target_base === target_base;
            for (let pass = 0; pass < 2; pass++) {
              const verified = await repo_operations.ensureVerify({
                ...(direct_merge ? { direct_merge: true } : {}),
                repo,
                origin: 'origin',
                target_base,
                base_sha: effective_base_sha,
                head_sha: verified_head_sha,
                final_sha: merge_sha,
                bead_id,
                pr_number: parsePrNumber(pr_url || '') || 0,
                script_path: verify_policy.verify_script_path,
                receipt_operation_id: receipt_operation_id || null,
                retry_chain: true,
                ...(automatic_retry ? { automatic_retry: true } : {}),
                ...(retry_authorized
                  ? {
                      retry_authorized: true,
                      on_retry_recorded: () => resumeRetriedRow(bead_id)
                    }
                  : {}),
                ...forced_run
              });
              if (!verified.ok) {
                return failCleanup(
                  bead_id,
                  'repo_operations',
                  verified.code || 'verify_failed',
                  base_sync
                );
              }
              if (
                !verified.inert &&
                typeof verified.operation_id === 'string'
              ) {
                const receipt =
                  (await repo_operations.waitForTerminal(
                    verified.operation_id,
                    {
                      head_sha: verified_head_sha,
                      bead_id,
                      merged_sha: merge_sha,
                      timeout_ms: verified.timeout_ms
                    }
                  )) ||
                  repo_operations.verifyReceipt(
                    verified.operation_id,
                    verified_head_sha,
                    bead_id,
                    merge_sha
                  );
                if (!receipt || receipt.state !== 'succeeded') {
                  if (
                    pass === 0 &&
                    direct_merge &&
                    receipt?.state === 'failed' &&
                    deps.store.snapshot(workspace).repo_operations[
                      receipt.operation_id
                    ]?.verify_stage === 'pre_merge'
                  ) {
                    continue;
                  }
                  return failCleanup(
                    bead_id,
                    'repo_operations',
                    receipt?.reason || 'verify_failed',
                    base_sync,
                    undefined,
                    undefined,
                    undefined,
                    receipt?.log_path,
                    receipt?.state === 'failed'
                      ? { verify_operation_id: receipt.operation_id }
                      : {}
                  );
                }
              }
              break;
            }
          }
        }
        if (
          forcedPastStep(
            deps.store.snapshot(workspace).repo_operations,
            'deploy',
            bead_id,
            merge_sha
          )
        ) {
          // A person let this merge go on past its deployment
          // (worker-force-api §3). The base may have moved since.
          return {
            ...(await closeCoveredRow(bead_id, false, false, foreign)),
            base_sync
          };
        }
        // An automatic replay of a cleanup waiting on a `[deploy]` condition
        // deploys the waiting tip's own target, so the coordinator records
        // that tip's `retry_of` successor in the same chain even after the
        // base moved on (dotfiles-rnyd9 `condition_wait_deploy_recheck`); a
        // newer base SHA would start a separate record and a fresh deadline.
        const wait_target = retry_authorized
          ? null
          : conditionWaitTargetOf(bead_id, target_base);
        const deployed = await repo_operations.ensureDeploy({
          target_base,
          target_sha: wait_target ?? synced.sha,
          subjects: [{ bead_id, merged_sha: merge_sha }],
          ...(retry_authorized ? { retry_authorized: true } : {}),
          ...forced_run,
          ...(automatic_retry ? { automatic_retry: true } : {}),
          // A `자동 진행` rerun's pin (UI-19sj §3.2): the coordinator checks
          // the tip again under its lock and refuses to queue the run.
          ...(typeof options.expected_target_sha === 'string'
            ? { expected_target_sha: options.expected_target_sha }
            : {}),
          // The coordinator also records a successor on its own for a
          // `condition_wait` tip whose recheck time came (dotfiles-rnyd9), so
          // the row resumes the same way whoever authorized the new run.
          on_retry_recorded: () => resumeRetriedRow(bead_id)
        });
        if (
          !deployed.ok &&
          typeof options.expected_target_sha === 'string' &&
          (deployed.code === 'target_moved' ||
            deployed.code === 'repo_operation_busy')
        ) {
          // The pinned rerun did not start; the failure it reran stays the
          // row's record.
          return {
            ok: false,
            step: 'repo_operations',
            reason: deployed.code,
            base_sync
          };
        }
        if (!deployed.ok) {
          return failCleanup(
            bead_id,
            'repo_operations',
            deployed.code || 'repo_operation_failed',
            base_sync,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              ...repoOpsFailureEvidence(deployed),
              deploy_operation_id: deployed.operation_id
            }
          );
        }
        if (!deployed.inert && typeof deployed.operation_id === 'string') {
          return finishDeployment(
            bead_id,
            deployed,
            target_base,
            merge_sha,
            base_sync
          );
        }
        return {
          ...(await closeCoveredRow(bead_id, false, false, foreign)),
          base_sync,
          ...(deployed.opted_out ? { deploy_opted_out: true } : {})
        };
      }
      // A base that declares no `repo-ops/config.toml` has nothing to verify
      // and nothing to deploy, so the cursor moves straight on to closure.
      return {
        ...(await closeCoveredRow(bead_id, false, false, foreign)),
        base_sync
      };
    }
  }

  /**
   * @param {string} bead_id
   * @param {{operation_id: string, timeout_ms: number}} deployed
   * @param {string} target_base
   * @param {string} merge_sha
   * @param {BaseSyncOutcome|null} base_sync
   */
  async function finishDeployment(
    bead_id,
    deployed,
    target_base,
    merge_sha,
    base_sync
  ) {
    if (!repo_operations) {
      throw new Error('repo_operations_unavailable');
    }
    const evidence = await repo_operations.waitForDeployTerminal(
      deployed.operation_id,
      {
        target_base,
        merged_sha: merge_sha,
        link_bead_id: bead_id,
        timeout_ms: deployed.timeout_ms
      }
    );
    if (evidence.state === 'failed') {
      return failCleanup(
        bead_id,
        'repo_operations',
        evidence.code || 'repo_operation_failed',
        base_sync,
        undefined,
        undefined,
        undefined,
        evidence.log_path,
        {
          ...repoOpsFailureEvidence(evidence),
          deploy_operation_id: deployed.operation_id
        }
      );
    }
    if (evidence.state !== 'succeeded') {
      return {
        ok: true,
        pending: true,
        step: 'repo_operations',
        reason: null,
        base_sync
      };
    }
    return {
      ...(await closeCoveredRow(bead_id, false, false, { state: 'none' })),
      base_sync
    };
  }

  /**
   * The post-merge closure of a pinned foreign PR (UI-k467 §3.6), on the same
   * cursor and failure records as the workspace merge tail:
   *
   *   1. `base_containment` — re-fetch `foreign_base` from the bound remote in
   *      `foreign_path` and prove the merge SHA is the tip or its ancestor.
   *   2. `repo_operations` — re-judge from the merge SHA's FIRST parent and the
   *      merge SHA's tree: `[deploy]`/`post-merge.d` is
   *      `foreign_handoff(foreign_deploy_unsupported)` (bead stays resolved); a
   *      first-parent `[verify]` needs a Worker result bound to (PR head, first
   *      parent), run now when absent.
   *   3. `post_merge_jobs` is never run for a foreign target.
   *   4–5. owned residue cleanup and the close, in {@link closeCoveredRow}.
   *
   * @param {string} bead_id
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @param {{ head_ref?: string|null, pr_url?: string|null, merge_sha?: string|null, verify_operation_id?: string|null, verified_head_sha?: string }} refs
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync: BaseSyncOutcome|null }>}
   */
  async function runForeignCleanup(bead_id, target, refs) {
    let q = deps.store.snapshot(workspace);
    const pr_url =
      refs.pr_url ||
      resolvePrRef(
        q,
        bead_id,
        external ? external.get(workspace, bead_id) : null
      )?.url ||
      null;
    let durable = inPrWait(q, bead_id);
    if (!durable && external?.get(workspace, bead_id)) {
      const merge_sha = await cleanupMergeSha(q, bead_id, refs, target);
      if (merge_sha === null) {
        return {
          ok: false,
          step: 'base_containment',
          reason: 'merge_sha_unobserved',
          base_sync: null
        };
      }
      const promoted = deps.store.promoteMergedExternal(workspace, {
        bead_id,
        merge_sha,
        head_ref:
          refs.head_ref ||
          deps.observations.get(workspace, bead_id)?.pr?.head_ref ||
          null,
        pr_url
      });
      q = deps.store.snapshot(workspace);
      durable = inPrWait(q, bead_id);
      if (!promoted.ok && !durable) {
        return {
          ok: false,
          step: 'repo_operations',
          reason: 'external_deployment_promote_failed',
          base_sync: null
        };
      }
    }
    if (!durable) {
      return failCleanup(
        bead_id,
        'repo_operations',
        'repo_operations_unavailable',
        null
      );
    }
    const merge_sha = await cleanupMergeSha(q, bead_id, refs, target);
    if (merge_sha === null) {
      return failCleanup(
        bead_id,
        'base_containment',
        'merge_sha_unobserved',
        null
      );
    }
    deps.store.setCleanupCursor?.(workspace, {
      bead_id,
      cursor: 'base_containment',
      merge_sha,
      head_ref:
        refs.head_ref ||
        deps.observations.get(workspace, bead_id)?.pr?.head_ref ||
        null,
      pr_url
    });
    markStep(bead_id, 'base_containment');
    const bound = await bindForeignTarget(target, deps.gitRun);
    if (!bound.ok) {
      return failCleanup(bead_id, 'base_containment', bound.reason, null);
    }
    const tip = await fetchForeignBaseTip(bound.target, deps.gitRun);
    if (!tip.ok) {
      return failCleanup(
        bead_id,
        'base_containment',
        'base_fetch_failed',
        null
      );
    }
    const covers = await deps.gitRun(
      ['merge-base', '--is-ancestor', merge_sha, tip.sha],
      { cwd: bound.target.path }
    );
    if (covers.code === 1) {
      return failCleanup(
        bead_id,
        'base_containment',
        'deployment_target_not_covering_merge',
        null
      );
    }
    if (covers.code !== 0) {
      return failCleanup(
        bead_id,
        'base_containment',
        'deployment_candidate_ancestry_check_failed',
        null
      );
    }
    deps.store.setCleanupCursor?.(workspace, {
      bead_id,
      cursor: 'repo_operations',
      cleanup_target_sha: merge_sha,
      cleanup_head_sha:
        refs.verified_head_sha ||
        deps.observations.get(workspace, bead_id)?.pr?.head_sha
    });
    markStep(bead_id, 'repo_operations');
    const judged = await judgeForeignPostMerge({
      target: bound.target,
      merge_sha,
      gitRun: deps.gitRun,
      resolveRepoOps
    });
    if (!judged.ok) {
      return failCleanup(bead_id, 'repo_operations', judged.reason, null);
    }
    if (judged.handoff !== null) {
      // Recorded FIRST: the announcement's failure conversation reads the
      // stop back from `cleanup_failed`.
      const stopped = await failCleanup(
        bead_id,
        'repo_operations',
        foreignHandoffReason(judged.handoff),
        null,
        undefined,
        // The PR-flow sentence, told apart from the quick_fix push landing's
        // one by class (UI-k467 §3.7).
        FOREIGN_HANDOFF_SENTENCES[judged.handoff]
      );
      announceHandoff(bead_id, judged.handoff, merge_sha, target, pr_url);
      return stopped;
    }
    if (
      judged.verify_script_path !== null &&
      !forcedPastStep(q.repo_operations, 'verify', bead_id, merge_sha)
    ) {
      if (!repo_operations) {
        return failCleanup(
          bead_id,
          'repo_operations',
          'repo_operations_unavailable',
          null
        );
      }
      const verified_head_sha =
        refs.verified_head_sha ||
        deps.observations.get(workspace, bead_id)?.pr?.head_sha ||
        q.completion_intents?.[bead_id]?.merge_head_sha;
      if (
        typeof verified_head_sha !== 'string' ||
        !/^[0-9a-f]{40}$/i.test(verified_head_sha)
      ) {
        return failCleanup(
          bead_id,
          'repo_operations',
          'verify_head_sha_unobserved',
          null
        );
      }
      const verified = await repo_operations.ensureVerify({
        repo: bound.target.path,
        origin: bound.target.remote,
        target_base: target.base,
        base_sha: judged.first_parent,
        head_sha: verified_head_sha,
        final_sha: merge_sha,
        bead_id,
        pr_number: parsePrNumber(pr_url || '') || 0,
        script_path: judged.verify_script_path,
        receipt_operation_id: refs.verify_operation_id || null,
        foreign: {
          slug: bound.target.slug,
          path: bound.target.path,
          remote: bound.target.remote
        }
      });
      if (!verified.ok) {
        return failCleanup(
          bead_id,
          'repo_operations',
          verified.code || 'verify_failed',
          null
        );
      }
      if (!verified.inert && typeof verified.operation_id === 'string') {
        const receipt =
          (await repo_operations.waitForTerminal(verified.operation_id, {
            head_sha: verified_head_sha,
            bead_id,
            merged_sha: merge_sha,
            timeout_ms: verified.timeout_ms
          })) ||
          repo_operations.verifyReceipt(
            verified.operation_id,
            verified_head_sha,
            bead_id,
            merge_sha
          );
        if (!receipt || receipt.state !== 'succeeded') {
          return failCleanup(
            bead_id,
            'repo_operations',
            receipt?.reason || 'verify_failed',
            null,
            undefined,
            undefined,
            undefined,
            receipt?.log_path
          );
        }
      }
    }
    return closeCoveredRow(bead_id, false, false, {
      state: 'ok',
      target
    });
  }

  /**
   * Remove a pinned foreign PR's owned residue (UI-k467 §3.6 step 4): the
   * target worktree/branch/remote head at the pinned head, the Worker's verify
   * candidates, and the rig attempt worktree and branch. Dirty or unknown
   * state is kept, and every failure is a warning that never blocks the close.
   *
   * @param {string} bead_id
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @param {{ head_sha: string|null, head_ref: string|null }} facts
   */
  async function cleanupForeignResidueOf(bead_id, target, facts) {
    /** @type {string[]} */
    const kept = [];
    const bound = await bindForeignTarget(target, deps.gitRun);
    if (bound.ok) {
      try {
        const result = await cleanupForeignResidue({
          target: bound.target,
          bead_id,
          head_sha: facts.head_sha,
          head_ref: facts.head_ref,
          gitRun: deps.gitRun,
          withLock: (fn) => deps.worktree.withTopologyLock(target.path, fn)
        });
        kept.push(...result.kept);
      } catch (err) {
        log('foreign residue cleanup threw for %s: %o', bead_id, err);
        kept.push('target_residue');
      }
      try {
        await /** @type {any} */ (repo_operations)?.sweepForeignCandidates?.({
          path: bound.target.path
        });
      } catch (err) {
        log('foreign verify candidate sweep failed for %s: %o', bead_id, err);
        kept.push('verify_candidates');
      }
    } else {
      kept.push(`target:${bound.reason}`);
    }
    // The rig attempt worktree: the session worked in the target, so the rig
    // one holds nothing but the dispatch base — removed only when nothing in it
    // would be lost.
    const attempt = receiptAttemptFor(bead_id);
    const base =
      typeof attempt?.base_oid === 'string' && attempt.base_oid.length > 0
        ? attempt.base_oid
        : typeof attempt?.target_base === 'string'
          ? attempt.target_base
          : null;
    if (
      base !== null &&
      typeof deps.worktree.removeIfDiscardable === 'function'
    ) {
      try {
        const rig = await deps.worktree.removeIfDiscardable({
          repo,
          bead_id,
          base
        });
        if (!rig?.ok) {
          kept.push(`rig_worktree:${rig?.reason || 'kept'}`);
        }
      } catch (err) {
        log('rig attempt worktree cleanup failed for %s: %o', bead_id, err);
        kept.push('rig_worktree');
      }
    }
    if (kept.length > 0) {
      log('foreign residue kept for %s: %s', bead_id, kept.join(', '));
      try {
        deps.timeline?.append({
          bead_id,
          kind: 'merge_step',
          seq: `branch_cleanup:foreign_residue_kept:${kept.join('|').slice(0, 120)}`,
          summary: `정리 — 대상 저장소 잔여물 일부를 남김 (${kept.join(', ')})`
        });
      } catch (err) {
        log('foreign residue timeline record failed for %s: %o', bead_id, err);
      }
    }
  }

  /** @param {{ base_ref?: string|null }} refs */
  async function rollbackBaseSync(refs = {}) {
    const target_base =
      typeof refs.base_ref === 'string' && refs.base_ref.length > 0
        ? refs.base_ref
        : null;
    return target_base === null
      ? { ok: false, reason: 'rollback_base_missing' }
      : syncBase(target_base);
  }

  /**
   * @param {string} bead_id
   * @param {string} base_sha
   */
  async function rollbackVerify(bead_id, base_sha) {
    return postMergeVerify(bead_id, base_sha);
  }

  /**
   * @param {any} value
   * @returns {{ failure_code?: string, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number }}
   */
  function repoOpsFailureEvidence(value) {
    return {
      ...(typeof value?.code === 'string' && value.code.length > 0
        ? { failure_code: value.code }
        : {}),
      ...(value?.fetch_failure === 'timeout' ||
      value?.fetch_failure === 'nonzero'
        ? { fetch_failure: value.fetch_failure }
        : {}),
      ...(Number.isFinite(value?.elapsed_ms) && Number(value.elapsed_ms) >= 0
        ? { elapsed_ms: Number(value.elapsed_ms) }
        : {})
    };
  }

  /**
   * Record a cleanup stop durably in `pr_wait`, leaving bd `resolved`.
   * Owned observation failures carry the coordinator's retry schedule.
   *
   * When the stop happened AT the parent close, the bead is FIRST put back to
   * `resolved` (with a readback) — otherwise "bd stays `resolved`" would
   * be a claim the record makes and the database contradicts. A restore that
   * itself fails is written into the record as `restore_failed` rather than
   * left silent: a human needs to know the status is wrong, not merely that a
   * cleanup stopped.
   *
   * @param {string} bead_id
   * @param {string} step
   * @param {string} reason
   * @param {BaseSyncOutcome|null} base_sync
   * @param {boolean} [restore_bd] - Whether the parent close may have landed.
   * @param {string} [detail] - The step's own diagnostic text, when it has one
   * (UI-2o4z §3); the reason alone cannot always identify the failure.
   * @param {string} [output_tail] - The failing verification command's output
   * tail, when available (UI-qult §1).
   * @param {string} [log_path] - Absolute path to that command's FULL preserved
   * output (UI-0x54), when the run produced a complete log file. A cleanup
   * retry overwrites it with its own run's log.
   * @param {{ failure_code?: string, retryable?: boolean, retry_count?: number, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number, verify_operation_id?:string, deploy_operation_id?: string }} [failure_evidence]
   * @returns {Promise<{ ok: false, step: string, reason: string, base_sync: BaseSyncOutcome|null }>}
   */
  async function failCleanup(
    bead_id,
    step,
    reason,
    base_sync,
    restore_bd,
    detail,
    output_tail,
    log_path,
    failure_evidence = {}
  ) {
    /** @type {string|null} */
    let bd_restore = null;
    if (restore_bd === true) {
      bd_restore = (await restoreResolved(bead_id))
        ? 'restored'
        : 'restore_failed';
    }
    log(
      'cleanup stopped for %s at %s: %s (base_sync %o, bd_restore %o, detail %o)',
      bead_id,
      step,
      reason,
      base_sync,
      bd_restore,
      detail
    );
    // Same rule as the success path: `cleanup_failed` is durable lane state, so
    // it is written only for a bead the lane holds. An external row outside the
    // lane keeps its unchanged 머지됨 · 정리 affordance — the [정리] click IS the
    // retry — and its last failure goes to its completion intent, when it has
    // one (UI-laef).
    // The one line the card and the timeline quote (2026-08-28
    // worker-record-timeline spec §6): the failing command's own output when
    // this step ran one, its diagnostic text when it did not, and the token's
    // sentence when the step printed nothing at all. Null when the token maps
    // to no sentence either — a summary is never invented.
    const summary =
      scriptSummary(output_tail) ??
      scriptSummary(detail) ??
      failureTokenSummary(reason);
    const q = deps.store.snapshot(workspace);
    if (inPrWait(q, bead_id)) {
      /** @type {{ retryable?: boolean, retry_count?: number, next_retry_at?: number }} */
      const cleanup_retry = {};
      if (step === 'branch_cleanup' || step === 'base_containment') {
        const previous = q.cleanup_failed[bead_id];
        cleanup_retry.retryable =
          cleanupFailureRetryClass({ step, reason, detail }) === 'transient';
        const retry_count =
          (previous?.step === 'branch_cleanup' ||
            previous?.step === 'base_containment') &&
          previous.retryable === true
            ? (previous.retry_count ?? 0) + 1
            : 0;
        cleanup_retry.retry_count = retry_count;
        if (cleanup_retry.retryable && retry_count < 3) {
          cleanup_retry.next_retry_at =
            (deps.now || Date.now)() + [60_000, 300_000, 900_000][retry_count];
        }
      }
      const recorded = deps.store.recordCleanupFailure(workspace, {
        bead_id,
        step,
        reason,
        bd_restore,
        detail,
        summary,
        output_tail,
        log_path,
        ...failure_evidence,
        ...cleanup_retry
      });
      if (
        recorded.ok === true &&
        typeof deps.announceCleanupInterruption === 'function' &&
        !(
          step === 'repo_operations' &&
          reason === 'condition_wait' &&
          conditionWaitQuiet(bead_id)
        )
      ) {
        // The announcer decides whether a completion intent still drives
        // this cleanup; a foreign handoff stop is announced by its caller.
        try {
          deps.announceCleanupInterruption(bead_id);
        } catch (err) {
          log('cleanup interruption announce failed for %s: %o', bead_id, err);
        }
      }
    } else {
      deps.store.recordCompletionCleanupFailure?.(workspace, {
        bead_id,
        step,
        reason,
        detail
      });
    }
    notifyChanged(workspace);
    return { ok: false, step, reason, base_sync };
  }

  /**
   * A person's cleanup retry just recorded one new run of the failed repo
   * operation (UI-btsr §3.3). The coordinator calls this synchronously right
   * after the successor's prerecord, before anything launches. The row is in
   * progress again, not stopped: its stop record goes so the card shows the
   * run and a boot resume can pick the row up if the server restarts mid-run
   * (beads-ui deploys itself by restarting), and the cursor stays on
   * `repo_operations`. A failure of the new run records a new stop with its
   * own time through {@link failCleanup}.
   *
   * @param {string} bead_id
   */
  function resumeRetriedRow(bead_id) {
    deps.store.clearCleanupFailure(workspace, bead_id);
    deps.store.setCleanupCursor?.(workspace, {
      bead_id,
      cursor: 'repo_operations'
    });
    notifyChanged(workspace);
  }

  /**
   * The merge commit a Bead's row records, or undefined.
   *
   * @param {Queue} q
   * @param {string} bead_id
   */
  function rowMergeSha(q, bead_id) {
    return q.pr_wait.find((row) => row.bead_id === bead_id)?.merge_sha;
  }

  /**
   * Whether a `repo_operations` stop on a `[deploy]` condition wait stays
   * unannounced (dotfiles-rnyd9 `condition_wait_chain`): always inside its
   * deadline, and past it unless THIS call spends the chain head's once-mark
   * — so the `정리 중단` push and conversation come once per chain, when the
   * deadline passes. Without a schedule (no pin support) the stop is an
   * ordinary one.
   *
   * @param {string} bead_id
   * @returns {boolean}
   */
  function conditionWaitQuiet(bead_id) {
    const q = deps.store.snapshot(workspace);
    const schedule = conditionWaitTipFor(
      q.repo_operations || {},
      bead_id,
      conditionWait(),
      rowMergeSha(q, bead_id)
    );
    if (schedule === null) {
      return false;
    }
    if (conditionWaitState(schedule, (deps.now || Date.now)()) !== 'expired') {
      return true;
    }
    return !(
      typeof deps.store.consumeRepoOperationFailureNotice === 'function' &&
      deps.store.consumeRepoOperationFailureNotice(workspace, {
        operation_id: schedule.head_id
      }).ok === true
    );
  }

  /**
   * The deploy target of a cleanup waiting on a `[deploy]` condition
   * (dotfiles-rnyd9): the target SHA of the Bead's `condition_wait` tip while
   * its chain is inside the deadline, for the same base. Null otherwise —
   * no wait, a deadline that passed, or a tip of another base.
   *
   * @param {string} bead_id
   * @param {string} target_base
   * @returns {string|null}
   */
  function conditionWaitTargetOf(bead_id, target_base) {
    const q = deps.store.snapshot(workspace);
    const operations = q.repo_operations || {};
    const schedule = conditionWaitTipFor(
      operations,
      bead_id,
      conditionWait(),
      rowMergeSha(q, bead_id)
    );
    if (
      schedule === null ||
      conditionWaitState(schedule, (deps.now || Date.now)()) === 'expired'
    ) {
      return null;
    }
    const tip = operations[schedule.tip_id];
    return tip.target_base === target_base &&
      typeof tip.target_sha === 'string' &&
      /^[0-9a-f]{40}$/i.test(tip.target_sha)
      ? tip.target_sha
      : null;
  }

  /**
   * The automatic recheck of PR cleanups stopped on a `[deploy]` condition
   * wait (dotfiles-rnyd9 `condition_wait_deploy_recheck`), on the scheduler's
   * periodic pass. A row whose recheck time came replays its cleanup without a
   * person's authority — the coordinator alone grants the `retry_of`
   * successor from the durable chain — and a row past its deadline is
   * announced once instead of rechecked.
   *
   * @param {string} target_workspace
   */
  async function recheckConditionWaits(target_workspace) {
    if (target_workspace !== workspace || !repo_operations) {
      return;
    }
    const policy = conditionWait();
    if (policy === null) {
      return;
    }
    const q = deps.store.snapshot(workspace);
    for (const row of q.pr_wait || []) {
      const bead_id = row.bead_id;
      const failure = q.cleanup_failed?.[bead_id];
      const intent = q.completion_intents?.[bead_id];
      if (
        failure?.step !== 'repo_operations' ||
        failure.reason !== 'condition_wait' ||
        in_flight.has(bead_id) ||
        discardActive(q, bead_id) ||
        // A completion intent owns its row's cleanup and journal; this scan
        // never drives it a second way.
        (intent && intent.phase !== 'completed')
      ) {
        continue;
      }
      const schedule = conditionWaitTipFor(
        q.repo_operations || {},
        bead_id,
        policy,
        row.merge_sha
      );
      if (schedule === null) {
        continue;
      }
      const state = conditionWaitState(schedule, (deps.now || Date.now)());
      if (state === 'expired') {
        if (
          !conditionWaitQuiet(bead_id) &&
          typeof deps.announceCleanupInterruption === 'function'
        ) {
          try {
            deps.announceCleanupInterruption(bead_id);
          } catch (err) {
            log(
              'condition wait deadline announce failed for %s: %o',
              bead_id,
              err
            );
          }
        }
        continue;
      }
      if (state !== 'due') {
        continue;
      }
      in_flight.add(bead_id);
      try {
        await runCleanup(bead_id);
      } finally {
        in_flight.delete(bead_id);
        clearStep(bead_id);
      }
    }
  }

  let rejudging_acceptances = false;

  /**
   * Judge the shared acceptances a forced result left open again, once a real
   * verification or deployment ended after them (worker-force-api §3). Nothing
   * is run or closed here; the Beads were finished long ago.
   *
   * @param {string} target_workspace
   */
  async function rejudgeAcceptances(target_workspace) {
    const queue = /** @type {Queue} */ (deps.store.snapshot(workspace));
    const open = Object.entries(queue.unconfirmed_acceptances ?? {});
    if (
      target_workspace !== workspace ||
      rejudging_acceptances ||
      open.length === 0
    ) {
      return;
    }
    const newest = Math.max(
      ...Object.values(queue.repo_operations)
        .filter(provenSuccess)
        .map((operation) => operation.finished_at ?? 0)
    );
    rejudging_acceptances = true;
    try {
      for (const [bead_id, pending] of open) {
        if (newest <= pending.at) {
          continue;
        }
        try {
          const issue = await deps.bd.readIssue?.(bead_id);
          await finishSharedSpec(
            workspace,
            issue,
            async (work, base, foreign) =>
              completedSharedEvidence(issue?.metadata, pending.landing) ||
              sharedLandingEvidence({
                work,
                base,
                foreign,
                bead_id,
                queue: deps.store.snapshot(workspace),
                landing: pending.landing,
                pr_url: pending.pr_url,
                target_sha: pending.target_sha,
                head_sha: pending.head_sha,
                operations: repo_operations,
                gitRun: deps.gitRun,
                resolveRepoOps,
                covering: true
              })
          );
          deps.store.setUnconfirmedAcceptance(workspace, bead_id, null);
        } catch (error) {
          log('shared acceptance still open for %s: %o', bead_id, error);
        }
      }
    } finally {
      rejudging_acceptances = false;
    }
  }

  deps.scheduler?.onConditionRecheck?.(async (target_workspace) => {
    await recheckConditionWaits(target_workspace);
    await rejudgeAcceptances(target_workspace);
  });

  // -------------------------------------------------------------------------
  // Actions.
  // -------------------------------------------------------------------------

  /**
   * Read the latest mergeability authority without updating a branch, merging,
   * starting cleanup, or dispatching a resolver. Observation and SHA-bound
   * verification are allowed because they are the evidence this probe returns.
   *
   * @param {string} bead_id
   * @returns {Promise<MergeabilityProbe>}
   */
  async function probeMergeability(bead_id) {
    const q = deps.store.snapshot(workspace);
    const member = await laneMembership(q, bead_id);
    if (!member.ok) {
      return {
        ok: false,
        kind: 'blocked',
        reason: member.reason,
        head_sha: null,
        base_ref: null,
        external: false
      };
    }
    const is_external = member.external === true;
    const ref = resolvePrRef(
      q,
      bead_id,
      is_external
        ? {
            pr_url: member.pr_url,
            pr_number: parsePrNumber(member.pr_url)
          }
        : null
    );
    if (!ref) {
      return {
        ok: false,
        kind: 'blocked',
        reason: 'pr_ref_unknown',
        head_sha: null,
        base_ref: null,
        external: is_external
      };
    }
    const foreign = await foreignTargetFor(
      bead_id,
      is_external ? member.pr_url : null,
      member.external === true ? member.metadata : null
    );
    if (foreign.state === 'invalid') {
      return {
        ok: false,
        kind: 'blocked',
        reason: foreign.reason,
        head_sha: null,
        base_ref: null,
        external: is_external
      };
    }
    const target = foreign.state === 'ok' ? foreign.target : null;
    const pinned = prNumberFor(target, ref);
    if (!pinned.ok) {
      return {
        ok: false,
        kind: 'blocked',
        reason: pinned.reason,
        head_sha: null,
        base_ref: null,
        external: is_external
      };
    }
    /** @type {any} */
    const retry = verifyRetry(q, bead_id);
    const observed = target
      ? await foreignGateNow(bead_id, pinned.number, target)
      : await gateNow(
          bead_id,
          pinned.number,
          undefined,
          retry?.reverify ? retry : null
        );
    if ('error' in observed) {
      // A foreign handoff still names the head and base it was judged on, so
      // a queue hold binds that identity (UI-k467 §3.7). A GitHub failure
      // carries its class and wait point (UI-aui8 §3.2).
      return {
        ok: false,
        kind: 'blocked',
        ...gateFailure(observed),
        head_sha: observed.pr?.head_sha ?? null,
        base_ref: observed.pr?.base_ref || null,
        external: is_external
      };
    }
    if (observed.hold) {
      return {
        ok: false,
        kind: 'blocked',
        reason: observed.hold.reason,
        head_sha: observed.pr.head_sha,
        base_ref: observed.pr.base_ref || null,
        head_ref: observed.pr.head_ref || null,
        external: is_external
      };
    }
    // A pinned foreign PR's base was judged against `foreign_base` above
    // (`foreign_pr_base_mismatch`); the workspace declaration never applies.
    const base_ok = target
      ? { ok: /** @type {const} */ (true) }
      : await baseGate(q, bead_id, observed.pr.base_ref);
    if (!base_ok.ok) {
      return {
        ok: false,
        kind: 'blocked',
        ...gateFailure(baseGateFailure(base_ok, observed.pr)),
        head_sha: observed.pr.head_sha,
        base_ref: observed.pr.base_ref || null,
        external: is_external
      };
    }
    const common = {
      reason: /** @type {string|null} */ (null),
      head_sha: observed.pr.head_sha,
      base_ref: observed.pr.base_ref || null,
      head_ref: observed.pr.head_ref || null,
      // Carried for the `[리뷰 후 머지]` prompt (UI-d7fy §5.3): the session is
      // told which PR it is reviewing from the same observation the authority
      // binds to, never from a cached badge.
      pr_url: observed.pr.url || null,
      external: is_external
    };
    if (observed.pr.state === 'MERGED') {
      return { ok: true, kind: 'merged', ...common };
    }
    if (observed.pr.state === 'CLOSED') {
      return {
        ok: false,
        kind: 'closed',
        ...common,
        reason: 'pr_closed_unmerged'
      };
    }
    if (observed.authority_unreadable) {
      return {
        ok: false,
        kind: 'blocked',
        ...common,
        reason: observed.verdict.reason
      };
    }
    const rejected = q.direct_merges?.[bead_id];
    const rejection =
      rejected?.head_sha === observed.pr.head_sha &&
      rejected?.pr_url === observed.pr.url &&
      rejected?.target_base === observed.pr.base_ref
        ? rejected?.state
        : null;
    if (isConflicting(observed.pr) || rejection === 'conflict') {
      return { ok: true, kind: 'dirty', ...common };
    }
    if (rejection === 'base_behind') {
      return { ok: false, kind: 'blocked', ...common, reason: 'base_behind' };
    }
    if (!observed.verdict.enabled) {
      return {
        ok: false,
        kind: 'blocked',
        ...common,
        reason: observed.verdict.reason || 'gate_blocked',
        ...(observed.verify_attempted ? { continuation: 'verify' } : {})
      };
    }
    return { ok: true, kind: 'clean', ...common };
  }

  /**
   * Re-observe the PR head and re-judge the review receipt against it — the
   * `[리뷰 후 머지]` completion verdict's only input (UI-d7fy §5.4).
   *
   * DELIBERATELY NARROWER than {@link probeMergeability}: the whole gate would
   * answer a different question, because mergeability and base freshness are
   * judged AHEAD of the receipt and would mask a receipt that is now current
   * behind a `base_behind` this click never promised to resolve. The subject
   * here is the review lineage alone.
   *
   * The head is the FINAL observed one, not the head the click bound: a
   * `REVISE` fix pushes to the PR head branch and moves it.
   *
   * @param {string} bead_id
   * @returns {Promise<{ ok: true, head_sha: string, head_ref: string|null, state: import('./merge-gate.js').CurrentState }|{ ok: false, reason: string }>}
   */
  async function observeReviewReceipt(bead_id) {
    const q = deps.store.snapshot(workspace);
    const member = await laneMembership(q, bead_id);
    if (!member.ok) {
      return { ok: /** @type {const} */ (false), reason: member.reason };
    }
    const ref = resolvePrRef(
      q,
      bead_id,
      member.external === true
        ? { pr_url: member.pr_url, pr_number: parsePrNumber(member.pr_url) }
        : null
    );
    if (!ref) {
      return {
        ok: /** @type {const} */ (false),
        reason: 'pr_ref_unknown'
      };
    }
    const foreign = await foreignTargetFor(
      bead_id,
      member.external === true ? member.pr_url : null,
      member.external === true ? member.metadata : null
    );
    if (foreign.state === 'invalid') {
      return { ok: /** @type {const} */ (false), reason: foreign.reason };
    }
    const target = foreign.state === 'ok' ? foreign.target : null;
    const pinned = prNumberFor(target, ref);
    if (!pinned.ok) {
      return { ok: /** @type {const} */ (false), reason: pinned.reason };
    }
    const observed = await observeNow(bead_id, pinned.number, target);
    if ('error' in observed) {
      return { ok: /** @type {const} */ (false), reason: observed.error };
    }
    const head_sha = normalizeSha(observed.pr.head_sha);
    if (head_sha === null) {
      return {
        ok: /** @type {const} */ (false),
        reason: 'pr_identity_unreadable'
      };
    }
    /** @type {import('./merge-gate.js').AncestryProbe} */
    let probe = probeAncestry;
    if (target) {
      const bound = await bindForeignTarget(target, deps.gitRun);
      if (!bound.ok) {
        return { ok: /** @type {const} */ (false), reason: bound.reason };
      }
      probe = createAncestryProbe({
        gitRun: deps.gitRun,
        repo: bound.target.path,
        remote: bound.target.remote
      });
    }
    const { review_receipt_state } = await readGateAuthority(
      bead_id,
      head_sha,
      probe,
      null,
      observed.issue_read
    );
    return {
      ok: /** @type {const} */ (true),
      head_sha,
      head_ref: observed.pr.head_ref || null,
      state: review_receipt_state
    };
  }

  /** @param {string} bead_id */
  function directQueued(bead_id) {
    const queue = deps.store.snapshot(workspace);
    return (
      queue.direct_merges?.[bead_id]?.state !== 'merged' &&
      queue.merge_queue?.some(
        (/** @type {any} */ entry) =>
          entry.bead_id === bead_id && entry.authority?.direct
      )
    );
  }

  /**
   * Re-read only the binding and the repository constraints, never a gate that starts work.
   * The merge is one a person asked for on this very commit, so the only thing
   * that can still hold the PR is GitHub's own draft (UI-yvny §1).
   *
   * @param {DirectMergePin} pin
   */
  async function directTarget(pin) {
    const { bead_id } = pin;
    const q = deps.store.snapshot(workspace);
    if (mutating.has(bead_id) || discardActive(q, bead_id)) {
      return { error: 'action_in_flight' };
    }
    const member = await laneMembership(q, bead_id);
    if (!member.ok) {
      return { error: member.reason };
    }
    const ref = resolvePrRef(
      q,
      bead_id,
      member.external
        ? { pr_url: member.pr_url, pr_number: parsePrNumber(member.pr_url) }
        : null
    );
    if (!ref || ref.number !== pin.pr_number || ref.url !== pin.pr_url) {
      return { error: 'direct_target_changed' };
    }
    const foreign = await foreignTargetFor(
      bead_id,
      member.external ? member.pr_url : null,
      member.external ? member.metadata : null
    );
    if (foreign.state === 'invalid') {
      return { error: foreign.reason };
    }
    const target = foreign.state === 'ok' ? foreign.target : null;
    if (!prNumberFor(target, ref).ok) {
      return { error: 'direct_target_changed' };
    }
    if (!target) {
      if (
        member.external &&
        !(await sameRepositoryPr(bead_id, member.pr_url, member.metadata))
      ) {
        return { error: 'external_completion_unsupported' };
      }
      const base = await baseGate(q, bead_id, pin.target_base);
      if (!base.ok) {
        return { error: base.reason };
      }
    }
    const observed = await observeNow(bead_id, pin.pr_number, target);
    if ('error' in observed) {
      return { error: observed.error };
    }
    const { pr } = observed;
    if (
      pin.pr_number !== pr.number ||
      pin.pr_url !== pr.url ||
      pin.head_sha !== pr.head_sha ||
      pin.target_base !== pr.base_ref
    ) {
      return { error: 'direct_target_changed' };
    }
    if (pr.state === 'CLOSED') {
      return { error: 'pr_closed_unmerged' };
    }
    const hold = prHoldOf(pr, NO_DECISION_PENDING);
    if (hold) {
      return { error: hold.reason };
    }
    if (pr.state === 'OPEN' && isConflicting(pr)) {
      return { error: 'conflict_resolution_required' };
    }
    if (
      pr.state === 'OPEN' &&
      (pr.mergeable !== 'MERGEABLE' || pr.merge_state_status === 'UNKNOWN')
    ) {
      return { error: 'mergeability_unknown' };
    }
    if (target) {
      if (q.completion_intents?.[bead_id]?.session_pr) {
        return { error: 'external_completion_unsupported' };
      }
      const bound = await bindForeignTarget(target, deps.gitRun);
      if (!bound.ok) {
        return { error: bound.reason };
      }
      if (pr.state === 'OPEN') {
        const judgment = await judgeForeignPreMerge({
          target: bound.target,
          pr,
          gitRun: deps.gitRun,
          resolveRepoOps
        });
        if (!judgment.ok) {
          return { error: judgment.reason };
        }
        if (judgment.handoff !== null) {
          return { error: foreignHandoffReason(judgment.handoff) };
        }
      }
      return { pr, target: bound.target, external: member.external === true };
    }
    return { pr, target: null, external: member.external === true };
  }

  /**
   * Ask what became of a merge command this PR was already sent, before
   * anything gates the PR again (UI-yvny §4).
   *
   * @param {string} bead_id
   * @param {string|null|undefined} pr_url
   * @param {number} number
   * @param {any} gh - The adapter the PR is read through.
   * @returns {Promise<MergeClickResult|null>} Null when no command is open, and
   * when the PR itself now decides: merged, closed, or at another commit.
   */
  async function settleSent(bead_id, pr_url, number, gh) {
    if (!pr_url || !sends.pending(bead_id, pr_url)) {
      return null;
    }
    const openSend = () => deps.store.snapshot(workspace).merge_sends?.[pr_url];
    const known = openSend();
    const read_at = now();
    /** @type {import('./gh.js').GhResult<PrDetail>} */
    const read = await Promise.resolve()
      .then(() => gh.prDetail(repo, number))
      .catch(() => ({ state: 'error', reason: 'gh_spawn_failed' }));
    if (read.state !== 'ok') {
      const failure_class =
        read.state === 'error' ? read.failure_class : undefined;
      if (isTransientGithubFailure(failure_class)) {
        return {
          ...refuse(GITHUB_UNREACHABLE),
          failure_class,
          wait_point: 'merge_confirm'
        };
      }
      return {
        ok: false,
        action: 'merge_unconfirmed',
        reason: `merge_state_unconfirmed:${read.state === 'error' ? read.reason : 'gh_empty'}`,
        ...(failure_class ? { failure_class } : {}),
        ...openDeadline(pr_url)
      };
    }
    const pr = read.data;
    // Another PR's state is no answer about this one.
    if (pr.state === 'OPEN' && pr.url !== pr_url) {
      return {
        ok: false,
        action: 'merge_unconfirmed',
        reason: 'merge_pending',
        ...openDeadline(pr_url)
      };
    }
    const outcome = await sentOutcome(bead_id, pr, number, read_at, gh);
    // The poller settled the send during this read. That ended the commit, and
    // a turn that went on would send its merge again.
    return outcome === null &&
      pr.state === 'OPEN' &&
      known?.head_sha === pr.head_sha &&
      !openSend()
      ? { ...refuse('retry_exhausted:merge_not_landed'), head_sha: pr.head_sha }
      : outcome;
  }

  /**
   * What a PR says about the merge command it was sent, as the result the merge
   * turn returns.
   *
   * @param {string} bead_id
   * @param {PrDetail} pr
   * @param {number} number
   * @param {number} read_at - When the read of `pr` began.
   * @param {any} gh
   * @returns {Promise<MergeClickResult|null>}
   */
  async function sentOutcome(bead_id, pr, number, read_at, gh) {
    /** @type {import('./verification-turns.js').SendOutcome} */
    let outcome;
    try {
      outcome = await sends.confirm({ bead_id, pr, number, read_at, gh });
    } catch (err) {
      log('merge outcome of %s stays open: %o', bead_id, err);
      return {
        ok: false,
        action: 'merge_unconfirmed',
        reason: 'merge_pending',
        head_sha: pr.head_sha,
        ...openDeadline(pr.url)
      };
    }
    if (outcome.state === 'open') {
      return {
        ok: false,
        action: 'merge_unconfirmed',
        reason: 'merge_pending',
        head_sha: pr.head_sha,
        confirm_deadline_at: outcome.deadline_at
      };
    }
    return outcome.state === 'not_landed'
      ? {
          ...refuse(`retry_exhausted:${outcome.reason}`),
          head_sha: pr.head_sha
        }
      : null;
  }

  /**
   * @param {string} pr_url
   * @returns {{ confirm_deadline_at?: number }}
   */
  function openDeadline(pr_url) {
    const send = deps.store.snapshot(workspace).merge_sends?.[pr_url];
    return send ? { confirm_deadline_at: send.deadline_at } : {};
  }

  /**
   * Save the merge command about to be sent (UI-yvny §4).
   *
   * @param {string} bead_id
   * @param {{ pr_url: string|null, head_sha: string, target_base: string|null }} subject
   * @param {import('./verification-turns.js').LandingTurn|null} turn
   * @param {MergeAuthority} [direct]
   * @returns {import('./queue-store.js').MergeSend|string} Why it was not saved,
   * in which case the command must not be sent.
   */
  function recordSend(bead_id, subject, turn, direct) {
    const queue = deps.store.snapshot(workspace);
    const sent_at = now();
    const send = {
      request_id:
        direct?.id ??
        queue.merge_queue?.find(
          (/** @type {any} */ entry) => entry.bead_id === bead_id
        )?.authority?.id ??
        queue.completion_intents?.[bead_id]?.active_op?.op_id ??
        randomUUID(),
      bead_id,
      pr_url: subject.pr_url ?? '',
      head_sha: subject.head_sha,
      target_base: subject.target_base ?? '',
      turn_id: turn?.token?.request_id ?? null,
      sent_at,
      deadline_at: sent_at + unconfirmedWaitSettingMs(),
      process: null,
      exit: null
    };
    try {
      if (deps.store.recordMergeSend(workspace, send, direct ?? null).ok) {
        return send;
      }
    } catch (err) {
      log('merge of %s not sent, its record was not saved: %o', bead_id, err);
      return 'merge_prerecord_failed';
    }
    return direct ? 'direct_target_changed' : 'merge_prerecord_failed';
  }

  /**
   * Add what became known about an open send. Losing the write loses evidence,
   * never the record, so the merge itself goes on.
   *
   * @param {import('./queue-store.js').MergeSend} send
   * @param {Partial<Pick<import('./queue-store.js').MergeSend, 'process'|'exit'>>} known
   */
  function noteSend(send, known) {
    try {
      deps.store.noteMergeSend(workspace, {
        pr_url: send.pr_url,
        request_id: send.request_id,
        ...known
      });
    } catch (err) {
      log('merge evidence of %s not saved: %o', send.bead_id, err);
    }
  }

  /** @param {string|null|undefined} pr_url */
  function closeSend(pr_url) {
    if (pr_url && deps.store.snapshot(workspace).merge_sends?.[pr_url]) {
      deps.store.closeMergeSend(workspace, { pr_url });
    }
  }

  /**
   * @param {MergeAuthority} authority
   * @param {DirectMergePin} pin
   * @returns {Promise<MergeClickResult>}
   */
  async function mergeDirect(authority, pin) {
    const { bead_id, head_sha, pr_number } = pin;
    /** @param {string} reason */
    const refuseDirect = (reason) => {
      deps.store.recordDirectMerge(
        workspace,
        authority,
        'refused',
        null,
        reason
      );
      return refuse(reason);
    };
    if (sends.pending(bead_id, pin.pr_url)) {
      const foreign = await foreignTargetFor(bead_id);
      const sent =
        foreign.state === 'invalid'
          ? null
          : await settleSent(
              bead_id,
              pin.pr_url,
              pr_number,
              ghFor(foreign.state === 'ok' ? foreign.target : null)
            );
      if (sent) {
        // A forced merge has no connection wait of its own: whatever keeps the
        // answer away, its row stays until the answer comes.
        return sent.reason === GITHUB_UNREACHABLE
          ? {
              ok: false,
              action: 'merge_unconfirmed',
              reason: 'merge_pending',
              head_sha,
              ...openDeadline(pin.pr_url)
            }
          : sent;
      }
    }
    const checked = await directTarget(pin);
    if (!checked.pr) {
      if (
        deps.store.snapshot(workspace).direct_merges?.[bead_id]?.state ===
        'calling'
      ) {
        return {
          ok: false,
          action: 'merge_unconfirmed',
          reason: 'merge_pending',
          head_sha
        };
      }
      return refuseDirect(checked.error || 'direct_target_changed');
    }
    const { pr, target } = checked;
    const q = deps.store.snapshot(workspace);
    const prior = q.direct_merges?.[bead_id];
    const pending = {
      ok: false,
      action: /** @type {const} */ ('merge_unconfirmed'),
      reason: 'merge_pending',
      head_sha
    };
    const refs = {
      pr_url: pin.pr_url,
      base_ref: pin.target_base,
      head_ref: pr.head_ref,
      verified_head_sha: head_sha
    };
    if (pr.state === 'OPEN') {
      if (prior) {
        return pending;
      }
      let turn = null;
      try {
        if (turns && (await turns.enabled(pin.pr_url))) {
          const base = target
            ? await fetchForeignBaseTip(target, deps.gitRun)
            : await deps.resolveBase?.({ force: true });
          if (!base?.ok) {
            return refuse('base_sha_unobserved');
          }
          const base_sha = 'sha' in base ? base.sha : base.base_oid;
          if (!base_sha) {
            return refuse('base_sha_unobserved');
          }
          const active = () =>
            deps.store
              .snapshot(workspace)
              .merge_queue?.some(
                (/** @type {any} */ row) =>
                  row.bead_id === bead_id &&
                  row.authority?.id === authority.id &&
                  !row.hold
              ) === true;
          turn = await turns.acquire({
            repo: target?.path || repo,
            manual_key: manualLandingKey(authority, head_sha, pin.target_base),
            origin: target?.remote || 'origin',
            bead_id,
            head_sha,
            base_sha,
            branch: pin.target_base,
            pr_url: pin.pr_url,
            active
          });
          const fresh = await directTarget(pin);
          if (fresh.error && isPrHoldReason(fresh.error)) {
            return refuseDirect(fresh.error);
          }
          if (!fresh.pr || fresh.pr.state !== 'OPEN' || !active()) {
            return refuse('direct_target_changed');
          }
        }
        return await doMerge(bead_id, pr_number, head_sha, 'merged', refs, {
          direct: authority,
          target,
          turn
        });
      } finally {
        await turn
          ?.release()
          .catch(() => log('direct landing release unconfirmed'));
      }
    }
    const merge_sha = authoritativeMergeSha(pr);
    if (pr.state !== 'MERGED' || !merge_sha) {
      return pending;
    }
    await turns?.included(pin.pr_url, head_sha, pin.target_base);
    if (
      prior?.state !== 'merged' &&
      !deps.store.recordDirectMerge(workspace, authority, 'merged', merge_sha)
        .ok
    ) {
      return pending;
    }
    if (q.cleanup_failed?.[bead_id]) {
      return {
        ok: false,
        action: 'already_merged',
        reason: 'merged_cleanup_failed',
        head_sha,
        prior_cleanup_failure: true
      };
    }
    if (q.completion_intents?.[bead_id]?.session_pr) {
      return promoteCompletionSessionPr(bead_id, pr)
        ? { ok: true, action: 'already_merged', reason: null, head_sha }
        : refuse('external_deployment_promote_failed');
    }
    const c = await runCleanup(bead_id, { ...refs, merge_sha });
    return {
      ok: c.ok,
      action: c.pending ? 'cleanup_pending' : 'already_merged',
      reason: c.reason,
      cleanup_step: c.step,
      base_sync: c.base_sync,
      head_sha
    };
  }

  /**
   * The authoritative [머지] click (§6).
   *
   * @param {string} bead_id
   * @param {{ allow_conflict_resolution?: boolean, retry_failed_cleanup?: boolean }} [options]
   * - `retry_failed_cleanup: false` is the merge queue's connection-wait
   * rejudge (UI-aui8 §3.3): a MERGED PR whose cleanup already failed is
   * reported, never cleaned up again — that record belongs to its banner and
   * a person.
   * @returns {Promise<MergeClickResult>}
   */
  async function merge(bead_id, options = {}) {
    if (in_flight.has(bead_id)) {
      return refuse('action_in_flight');
    }
    if (discardActive(deps.store.snapshot(workspace), bead_id)) {
      return refuse('discard_in_progress');
    }
    in_flight.add(bead_id);
    /** @type {import('./verification-turns.js').LandingTurn|null} */
    let turn = null;
    /** @type {string|null} */
    let landing_key = null;
    /** @type {Pick<MergeClickResult,'head_sha'|'head_ref'|'base_ref'>} */
    let landing_refs = {};
    try {
      const q = deps.store.snapshot(workspace);
      const authority = q.merge_queue?.find(
        (/** @type {any} */ entry) => entry.bead_id === bead_id
      )?.authority;
      if (authority?.direct) {
        return await mergeDirect(authority, authority.direct);
      }
      const reverify = reverifyAuthority(q, bead_id);
      if (reverify && !q.auto_merge) {
        return refuse(`${AUTO_REVERIFY_CANCELLED} · auto_merge_disabled`);
      }
      const member = await laneMembership(q, bead_id);
      if (!member.ok) {
        return refuse(member.reason);
      }
      const is_external = member.external === true;
      const session_intent = q.completion_intents?.[bead_id]?.session_pr
        ? q.completion_intents[bead_id]
        : null;
      if (
        session_intent &&
        (!member.external ||
          session_intent.subject.pr_url !== member.pr_url ||
          !(await sameRepositoryPr(bead_id, member.pr_url, member.metadata)))
      ) {
        return refuse('external_completion_unsupported');
      }
      const ref = resolvePrRef(
        q,
        bead_id,
        is_external
          ? {
              // Both fields come from the SAME click-time read (implementation
              // review 2026-07-28). Pairing this fresh url with the registry's
              // cached number would merge the PREVIOUS pr whenever the bead's
              // `pr_url` moved since the last scan.
              pr_url: member.pr_url,
              pr_number: parsePrNumber(member.pr_url)
            }
          : null
      );
      if (!ref) {
        return refuse('pr_ref_unknown');
      }
      // A pinned foreign PR (UI-k467 §3.4) is gated, merged and closed in its
      // target; the pins are re-read here because this click changes state.
      const foreign = await foreignTargetFor(
        bead_id,
        is_external ? member.pr_url : null,
        member.external === true ? member.metadata : null
      );
      if (foreign.state === 'invalid') {
        return refuse(foreign.reason);
      }
      const target = foreign.state === 'ok' ? foreign.target : null;
      const retry = verifyRetry(q, bead_id);
      if (reverify && target) {
        return refuse(`${AUTO_REVERIFY_CANCELLED} · foreign_pr`);
      }
      const pinned = prNumberFor(target, ref);
      if (!pinned.ok) {
        return refuse(pinned.reason);
      }
      const sent = await settleSent(
        bead_id,
        target ? target.pr_url : ref.url,
        pinned.number,
        ghFor(target)
      );
      if (sent) {
        return sent;
      }

      /** @type {any} */
      let first = target
        ? await foreignGateNow(bead_id, pinned.number, target)
        : await gateNow(bead_id, pinned.number, undefined, retry);
      if ('error' in first) {
        return {
          ok: false,
          action: 'refused',
          ...gateFailure(first),
          ...(first.pr ? { head_sha: first.pr.head_sha } : {})
        };
      }
      if (session_intent && first.pr.url !== session_intent.subject.pr_url) {
        return refuse('completion_pr_changed');
      }
      if (first.hold) {
        return { ...refuse(first.hold.reason), head_sha: first.pr.head_sha };
      }
      // Base comparison BEFORE every branch below (§5) — fail-closed, external
      // PRs included, no auto-retarget. A foreign PR's base was compared with
      // `foreign_base` inside its gate.
      const base_ok = target
        ? { ok: /** @type {const} */ (true) }
        : await baseGate(q, bead_id, first.pr.base_ref);
      if (!base_ok.ok) {
        return {
          ok: false,
          action: 'refused',
          ...gateFailure(baseGateFailure(base_ok, first.pr)),
          head_sha: first.pr.head_sha
        };
      }
      const refs = {
        base_ref: first.pr.base_ref || null,
        head_ref: first.pr.head_ref || null,
        merge_sha: authoritativeMergeSha(first.pr),
        // The url the click itself resolved (UI-9rrk). For an external row the
        // registry may be one scan stale, so the notification must name the PR
        // this click actually merged, not the previous one.
        pr_url: (target ? target.pr_url : ref.url) || null,
        ...(target ? { target_base: target.base } : {})
      };
      // A merge that already happened (here or on github.com) runs the same
      // cleanup rather than a second merge. For an EXTERNAL row this is the
      // whole of the [정리] button: the poller never starts its cleanup, but it
      // may resume a nonterminal attempt this click already authorized.
      if (first.pr.state === 'MERGED') {
        if (authoritativeMergeSha(first.pr) && first.pr.url) {
          await turns?.included(
            first.pr.url,
            first.pr.head_sha,
            first.pr.base_ref
          );
        }
        closeSend(first.pr.url);
        if (reverify) {
          deps.store.recordAutoReverifyMerge(workspace, bead_id);
        }
        if (discardActive(deps.store.snapshot(workspace), bead_id)) {
          return refuse('discard_in_progress');
        }
        if (session_intent) {
          return promoteCompletionSessionPr(bead_id, first.pr)
            ? {
                ok: true,
                action: 'already_merged',
                reason: null,
                head_sha: first.pr.head_sha
              }
            : refuse('external_deployment_promote_failed');
        }
        const prior_failure = q.cleanup_failed?.[bead_id];
        // A self-deploy can restart the Worker with the merge still prepared.
        // Replaying that merge is not a new cleanup click (UI-btsr §3.1).
        const replaying_operation =
          prior_failure?.step === 'repo_operations' &&
          q.completion_intents?.[bead_id]?.active_op?.kind === 'merge_subject';
        if (
          prior_failure &&
          (options.retry_failed_cleanup === false || replaying_operation)
        ) {
          return {
            ok: false,
            action: 'already_merged',
            reason: prior_failure.reason || 'merged_cleanup_failed',
            cleanup_step: prior_failure.step || null,
            head_sha: first.pr.head_sha,
            // A condition wait belongs to the completion driver's timed recheck.
            prior_cleanup_failure:
              !replaying_operation || prior_failure.reason !== 'condition_wait'
          };
        }
        const c = prior_failure
          ? await retryCleanupLocked(bead_id, refs)
          : await runCleanup(bead_id, refs);
        return {
          ok: c.ok,
          action: c.pending ? 'cleanup_pending' : 'already_merged',
          reason: c.reason,
          cleanup_step: c.step,
          base_sync: c.base_sync,
          head_sha: first.pr.head_sha
        };
      }
      if (first.pr.state === 'CLOSED') {
        return refuse('pr_closed_unmerged');
      }
      if (first.authority_unreadable) {
        return {
          ...refuse(first.verdict.reason),
          head_sha: first.pr.head_sha
        };
      }
      // DIRTY comes BEFORE the gate: a conflicting PR needs resolving whatever
      // its cached eligibility says, and resolving is not merging.
      if (isConflicting(first.pr)) {
        if (discardActive(deps.store.snapshot(workspace), bead_id)) {
          return refuse('discard_in_progress');
        }
        if (options.allow_conflict_resolution === false) {
          return {
            ok: false,
            action: 'refused',
            reason: 'conflict_resolution_required',
            head_sha: first.pr.head_sha
          };
        }
        // An EXTERNAL row has no attempt to relaunch from, so it takes the
        // attempt-less dispatch instead (UI-w0hi §2). The base is the one THIS
        // click observed, not a stored one: an external row has no attempt
        // recording a `target_base`, and the prompt names the branch the
        // session must merge.
        if (is_external) {
          return dispatchExternalResolution(
            bead_id,
            first.pr.head_sha,
            first.pr.base_ref || '',
            first.pr.head_ref || null
          );
        }
        return dispatchResolution(
          bead_id,
          first.pr.head_sha,
          first.pr.base_ref || '',
          first.pr.head_ref || null
        );
      }
      if (!first.verdict.enabled) {
        if (first.verify_attempted) {
          return {
            ok: false,
            action: 'verify_blocked',
            reason: first.verdict.reason || 'verify_failed',
            ...blockingCheck(q, bead_id, first.verify_operation_id),
            head_sha: first.pr.head_sha
          };
        }
        return refuse(first.verdict.reason || 'gate_blocked');
      }

      // AWAITED: `in_flight` and the progress record must both outlive the
      // cleanup, which is exactly what the guard promises — returning the
      // promise unawaited would run this `finally` before the merge even
      // issued.
      const finish = () =>
        doMerge(bead_id, pinned.number, first.pr.head_sha, 'merged', refs, {
          base_sha: first.base_sha,
          turn,
          repo_operations: first.repo_operations === true,
          verify_operation_id: first.verify_operation_id || null,
          target: first.target || null,
          reverify_authority_id: reverify?.id,
          pr_url: first.pr.url || null
        });
      if (first.verify_deferred) {
        landing_refs = {
          head_sha: first.pr.head_sha,
          head_ref: first.pr.head_ref,
          base_ref: first.pr.base_ref
        };
        if (!turns || !(await turns.enabled(first.pr.url))) {
          return refuse('landing_turn_unconfirmed');
        }
        const queued = q.merge_queue?.[0];
        /** @param {MergeAuthority|null|undefined} grant */
        const scope = (grant) =>
          digest([
            grant?.id,
            grant?.source,
            grant?.target_base,
            grant?.requested_head_sha,
            grant?.via,
            grant?.direct,
            grant?.reverify
          ]);
        const authority_key = scope(queued?.authority);
        const progress =
          queued?.authority?.source === 'auto_reverify' &&
          queued.authority.reverify?.related_sha256
            ? {
                operation_id: queued.authority.reverify.operation_id,
                related_sha256: queued.authority.reverify.related_sha256
              }
            : null;
        const active = () => {
          const latest = deps.store.snapshot(workspace);
          const head = latest.merge_queue?.[0];
          return (
            !discardActive(latest, bead_id) &&
            !latest.merge_shelved?.[bead_id] &&
            (!progress ||
              progressGrant(
                latest,
                bead_id,
                progress.operation_id,
                'pre_merge'
              )) &&
            (!queued ||
              (head?.bead_id === queued.bead_id &&
                scope(head?.authority) === authority_key &&
                !head?.hold &&
                (queued.authority?.source === 'manual' ||
                  (!queued.authority && !q.auto_merge) ||
                  latest.auto_merge === true)))
          );
        };
        const bound = first.target;
        /** @param {import('./verification-turns.js').LandingTurn|null} current */
        const gate = async (current) => {
          const result = target
            ? await foreignGateNow(bead_id, pinned.number, target, current)
            : await gateNow(bead_id, pinned.number, undefined, retry, current);
          if (
            'error' in result &&
            result.failure_class &&
            isTransientGithubFailure(result.failure_class)
          ) {
            throw new LandingIssue('landing_read_failed');
          }
          return result;
        };
        /** @param {boolean} [recovering] */
        const refresh = async (recovering = false) => {
          const renewed = await gate(null);
          if ('error' in renewed) {
            throw new LandingIssue(gateFailure(renewed).reason);
          }
          const same_candidate =
            renewed.pr.state === 'OPEN' &&
            renewed.pr.url === input.pr_url &&
            renewed.pr.number === pinned.number &&
            renewed.pr.head_sha === input.head_sha &&
            renewed.pr.base_ref === input.branch &&
            renewed.target_base === input.branch &&
            (renewed.target?.path || repo) === input.repo &&
            (renewed.target?.remote || 'origin') === input.origin &&
            active();
          if (renewed.hold) {
            throw new LandingIssue(renewed.hold.reason);
          }
          if (same_candidate && isConflicting(renewed.pr)) {
            throw new LandingIssue(VERIFY_CANDIDATE_MOVED);
          }
          if (
            same_candidate &&
            renewed.verdict.reason === 'mergeability_unknown'
          ) {
            if (
              !recovering &&
              turn?.token &&
              turn.token.base_sha !== renewed.base_sha
            ) {
              throw new LandingIssue('landing_base_moved', renewed.base_sha);
            }
            throw new LandingIssue('landing_read_failed');
          }
          if (
            !renewed.verdict.enabled ||
            !renewed.verify_deferred ||
            renewed.authority_unreadable ||
            (recovering && renewed.receipt_state?.state === 'waived') ||
            !same_candidate
          ) {
            throw new LandingIssue(
              renewed.verdict.reason || 'landing_authority_changed'
            );
          }
          return renewed.base_sha;
        };
        const input = {
          repo: bound?.path || repo,
          manual_key: manualLandingKey(
            authority,
            first.pr.head_sha,
            first.target_base
          ),
          origin: bound?.remote || 'origin',
          bead_id,
          head_sha: first.pr.head_sha,
          base_sha: first.base_sha,
          branch: first.target_base,
          pr_url: first.pr.url,
          authority_key,
          held_keys: (q.merge_returns?.[bead_id] ?? []).map(scope),
          ...(progress ? { progress } : {}),
          approved_head_sha:
            queued?.authority &&
            queued.authority.target_base === first.target_base
              ? queued.authority.requested_head_sha
              : null,
          refresh,
          active
        };
        if (
          first.pr.number !== pinned.number ||
          !input.pr_url ||
          input.pr_url !== refs.pr_url ||
          first.pr.base_ref !== input.branch ||
          !active()
        ) {
          return refuse('landing_authority_changed');
        }
        const key = digest([workspace, input.pr_url]);
        if (active_landings.has(key)) {
          return refuse('action_in_flight');
        }
        landing_key = key;
        active_landings.add(key);
        for (;;) {
          turn = await turns.acquire(input);
          try {
            first = await gate(turn);
            if ('error' in first) {
              return {
                ok: false,
                action: 'refused',
                ...landing_refs,
                ...gateFailure(first)
              };
            }
            if (first.hold) {
              return { ...refuse(first.hold.reason), ...landing_refs };
            }
            if (!active()) {
              return refuse('landing_authority_changed');
            }
            if (
              first.pr.state !== 'OPEN' ||
              first.pr.url !== input.pr_url ||
              first.pr.number !== pinned.number ||
              first.pr.head_sha !== input.head_sha ||
              first.pr.base_ref !== input.branch ||
              isConflicting(first.pr)
            ) {
              return { ...refuse(VERIFY_CANDIDATE_MOVED), ...landing_refs };
            }
            if (!first.verdict.enabled) {
              if (first.verdict.reason === 'mergeability_unknown') {
                throw new LandingIssue('landing_read_failed');
              }
              return {
                ok: false,
                action: first.verify_attempted ? 'verify_blocked' : 'refused',
                reason: first.verdict.reason || 'gate_blocked',
                ...blockingCheck(q, bead_id, first.verify_operation_id),
                ...landing_refs
              };
            }
            return await finish();
          } catch (error) {
            if (!(error instanceof LandingIssue)) {
              throw error;
            }
            await turn.recover(error);
            turn = null;
          }
        }
      }
      return await finish();
    } catch (error) {
      if (!(error instanceof LandingIssue)) {
        throw error;
      }
      if (error.code === 'landing_write_unconfirmed') {
        return {
          ok: false,
          action: 'merge_unconfirmed',
          reason: 'merge_pending',
          ...landing_refs
        };
      }
      return { ...refuse(error.code), ...landing_refs };
    } finally {
      await turn?.release().catch(() => log('PR landing release unconfirmed'));
      if (landing_key) {
        active_landings.delete(landing_key);
      }
      in_flight.delete(bead_id);
      clearStep(bead_id);
    }
  }

  /**
   * The pre-merge recheck of the candidate the gate verified (UI-aui8 §3.2):
   * the PR, the base and the issue are re-read together and disposed of in
   * order —
   *
   *   1. a permanent failure on either read is `verify_candidate_unreadable`
   *      with its class, pinned to the gate's head (§3.6);
   *   2. a transient failure on either read is the connection wait, whatever
   *      the other read showed — the rejudge runs the gate again anyway;
   *   3. an open PR that is held now is refused with that hold (UI-yvny §1),
   *      and one whose issue cannot be read as undetermined: it may be a PR the
   *      user has just kept for themselves;
   *   4. a PR no longer OPEN, or a head, base tip or PR base branch name that
   *      differs from what the gate verified, is `verify_candidate_moved`,
   *      carrying the head this recheck saw (§3.4);
   *   5. otherwise `null`: the merge command may run.
   *
   * @param {string} bead_id
   * @param {number} number
   * @param {string} head_sha - The head the gate verified.
   * @param {string|null} base_ref - The PR base branch the gate verified.
   * @param {{ base_sha?: string, direct?:MergeAuthority, target?: import('./foreign-target.js').BoundForeignTarget|null, turn?:import('./verification-turns.js').LandingTurn|null,pr_url?:string|null }} verification
   * @returns {Promise<MergeClickResult|null>}
   */
  async function recheckCandidate(
    bead_id,
    number,
    head_sha,
    base_ref,
    verification
  ) {
    const target = verification.target || null;
    const gh = ghFor(target);
    /** @type {[any, any, IssueRead]} */
    const [fresh_pr, fresh_base, fresh_issue] = await Promise.all([
      Promise.resolve()
        .then(() => gh.prDetail(repo, number))
        .catch(() => ({ state: 'error', reason: 'gh_spawn_failed' })),
      target
        ? fetchForeignBaseTip(target, deps.gitRun).then((tip) =>
            tip.ok
              ? { ok: true, base_oid: tip.sha }
              : { ok: false, failure_class: tip.failure_class }
          )
        : Promise.resolve()
            .then(() => deps.resolveBase?.({ force: true }))
            .catch(() => ({ ok: false, failure_class: 'unknown' })),
      readGateIssue(bead_id)
    ]);
    const pr_read = fresh_pr?.state === 'ok';
    const base_read =
      !!fresh_base?.ok && typeof fresh_base.base_oid === 'string';
    /** @type {Array<GithubFailureClass>} */
    const failures = [];
    if (!pr_read) {
      failures.push(
        fresh_pr?.state === 'error' && fresh_pr.failure_class
          ? fresh_pr.failure_class
          : 'unknown'
      );
    }
    if (!base_read) {
      failures.push(fresh_base?.failure_class || 'unknown');
    }
    const permanent = failures.find((c) => !isTransientGithubFailure(c));
    if (permanent) {
      return {
        ok: false,
        action: 'refused',
        reason: `verify_candidate_unreadable:${permanent}`,
        failure_class: permanent,
        head_sha
      };
    }
    if (failures.length > 0) {
      if (verification.turn) {
        throw new LandingIssue('landing_read_failed');
      }
      return {
        ok: false,
        action: 'refused',
        reason: GITHUB_UNREACHABLE,
        failure_class: failures[0],
        wait_point: 'verify_recheck',
        head_sha
      };
    }
    const pr = fresh_pr.data;
    const merge_decision = mergeDecisionFor(bead_id, fresh_issue, pr.url);
    const hold = prHoldOf(pr, merge_decision);
    if (hold) {
      return { ...refuse(hold.reason), head_sha };
    }
    if (pr.state === 'OPEN' && !merge_decision) {
      return { ...refuse('review_receipt_undetermined'), head_sha };
    }
    if (verification.turn) {
      if (
        pr.url !== verification.pr_url ||
        pr.number !== number ||
        pr.head_sha !== head_sha ||
        pr.base_ref !== base_ref ||
        pr.state !== 'OPEN' ||
        isConflicting(pr) ||
        (fresh_base.base && fresh_base.base !== base_ref)
      ) {
        return { ...refuse(VERIFY_CANDIDATE_MOVED), head_sha };
      }
      if (fresh_base.base_oid !== verification.base_sha) {
        throw new LandingIssue('landing_base_moved', fresh_base.base_oid);
      }
      if (pr.mergeable === 'UNKNOWN' || pr.merge_state_status === 'UNKNOWN') {
        throw new LandingIssue('landing_read_failed');
      }
      if (pr.mergeable !== 'MERGEABLE' || pr.merge_state_status !== 'CLEAN') {
        return { ...refuse(VERIFY_CANDIDATE_MOVED), head_sha };
      }
    }
    if (
      pr.state !== 'OPEN' ||
      pr.head_sha !== head_sha ||
      fresh_base.base_oid !== verification.base_sha ||
      (pr.base_ref || null) !== base_ref
    ) {
      return {
        ok: false,
        action: 'refused',
        reason: VERIFY_CANDIDATE_MOVED,
        head_sha: typeof pr.head_sha === 'string' ? pr.head_sha : head_sha
      };
    }
    return null;
  }

  /**
   * Perform the squash merge and, only once the PR is OBSERVED merged, the
   * cleanup.
   *
   * A zero exit from `gh pr merge` is NOT proof the PR is merged. On a repo with
   * a merge queue (or under `--auto`) the command succeeds by ENQUEUEING the PR,
   * which stays OPEN until the queue lands it — possibly minutes later,
   * possibly never. Treating that exit as a merge is what would let the cleanup
   * close the bead and delete both branches out from under a live PR, which is
   * unrecoverable. So the same principle the whole redesign runs on applies to
   * our own write too: the server's OBSERVATION decides, not the actor's
   * self-report.
   *
   * A PR still OPEN after a successful merge command is left in `pr_wait` with
   * an honest `merge_unconfirmed` result; the poller performs the cleanup when
   * it observes the real MERGED, through the SAME single implementation (§4/§6).
   *
   * @param {string} bead_id
   * @param {number} number
   * @param {string} head_sha
   * @param {'merged'|'updated_and_merged'} action
   * @param {{ base_ref?: string|null, head_ref?: string|null, pr_url?: string|null, merge_sha?: string|null }} [refs]
   * @param {{ base_sha?: string, repo_operations?: boolean, verify_operation_id?: string|null, reverify_authority_id?: string, direct?:MergeAuthority, target?: import('./foreign-target.js').BoundForeignTarget|null,turn?:import('./verification-turns.js').LandingTurn|null, pr_url?: string|null }} [verification]
   * - `target` is a pinned foreign PR's bound checkout: the merge goes through
   * `gh pr merge --repo <pinned slug>` and the candidate freshness re-check
   * re-fetches `foreign_base` there (UI-k467 §3.4).
   * - The gate-time base/head branch names and the click-resolved PR url,
   * forwarded to the cleanup (UI-7agi §3, UI-9rrk).
   * @returns {Promise<MergeClickResult>}
   */
  async function doMerge(
    bead_id,
    number,
    head_sha,
    action,
    refs = {},
    verification = {}
  ) {
    if (discardActive(deps.store.snapshot(workspace), bead_id)) {
      return refuse('discard_in_progress');
    }
    const target = verification.target || null;
    const gh = ghFor(target);
    /** @type {any} */
    let merged;
    if (verification.repo_operations) {
      const stale = await duringStage(bead_id, 'candidate_recheck', () =>
        recheckCandidate(bead_id, number, head_sha, refs.base_ref ?? null, {
          ...verification,
          pr_url: refs.pr_url
        })
      );
      if (stale) {
        return stale;
      }
    }
    // Candidate verification may outlive the approved source even when the PR head is unchanged.
    if (
      !verification.direct &&
      (verification.turn || shared_subjects.has(bead_id))
    ) {
      const probe = target
        ? createAncestryProbe({
            gitRun: deps.gitRun,
            repo: target.path,
            remote: target.remote
          })
        : probeAncestry;
      // The last read of the issue has the last word on whose merge it is: the
      // mark can come after the recheck above (UI-yvny §3).
      const issue_read = await readGateIssue(bead_id);
      const decided_pr = verification.pr_url ?? refs.pr_url ?? '';
      if (mergeDecisionFor(bead_id, issue_read, decided_pr)?.pending) {
        return { ...refuse('merge_decision_pending'), head_sha };
      }
      const current = await readGateAuthority(
        bead_id,
        head_sha,
        probe,
        'final',
        issue_read
      );
      if (
        current.authority_unreadable ||
        current.review_receipt_state !== 'current'
      ) {
        const state = current.review_receipt_state;
        const reason =
          !current.authority_unreadable && ['stale', 'missing'].includes(state)
            ? 'review_receipt_' + state
            : state === 'shared_spec_changed'
              ? state
              : 'shared_spec_unavailable';
        return { ok: false, action: 'refused', reason, head_sha };
      }
      if (!['waived', 'ok'].includes(current.receipt_state.state)) {
        return {
          ok: false,
          action: 'refused',
          reason:
            'receipt_unbacked:' +
            (current.receipt_state.codes[0] || current.receipt_state.state),
          head_sha
        };
      }
      if (discardActive(deps.store.snapshot(workspace), bead_id)) {
        return refuse('discard_in_progress');
      }
    }
    if (
      verification.reverify_authority_id &&
      !reverifyStillActive(bead_id, verification.reverify_authority_id)
    ) {
      return refuse(
        `${AUTO_REVERIFY_CANCELLED} · auto_merge_disabled_or_authority_changed`
      );
    }
    const intent = verification.direct
      ? null
      : deps.store.snapshot(workspace).completion_intents?.[bead_id];
    // The round may have started in time and be over now (UI-yvny §4). Judged
    // before the turn starts its write, which could not be given back.
    const exhausted = exhaustedMergeRetry(intent, head_sha, now());
    if (exhausted !== null) {
      return { ...refuse(`retry_exhausted:${exhausted}`), head_sha };
    }
    if (intent) {
      const recorded = deps.store.recordCompletionMergeHead(workspace, {
        root_bead_id: bead_id,
        head_sha
      });
      if (!recorded.ok) {
        return refuse('merge_prerecord_failed');
      }
    }
    const turn = verification.turn;
    if (turn && !verification.direct && verification.base_sha && !target) {
      const policy = await repo_operations?.hasConfig(verification.base_sha, {
        current_target_base: true
      });
      if (
        !policy?.ok ||
        !!policy.verify_script_path !== !!verification.verify_operation_id
      ) {
        return refuse('verify_declaration_changed');
      }
    }
    if (turn) {
      try {
        await turn.begin();
      } catch (error) {
        if (!verification.direct && error instanceof LandingIssue) {
          throw error;
        }
        return refuse('landing_turn_unconfirmed');
      }
      // No remote effect has been issued. Settle this exact fence if the
      // final policy or queue owner changed during the admission round trip.
      if (!verification.direct && verification.base_sha && !target) {
        const policy = await repo_operations
          ?.hasConfig(verification.base_sha, { current_target_base: true })
          .catch(() => null);
        if (
          !policy?.ok ||
          !!policy.verify_script_path !== !!verification.verify_operation_id
        ) {
          await turn.observe('absent');
          return refuse('verify_declaration_changed');
        }
      }
      if (
        turn.authorized?.() === false ||
        discardActive(deps.store.snapshot(workspace), bead_id)
      ) {
        await turn.observe('absent');
        return refuse('landing_authority_changed');
      }
    }
    const latest = deps.store.snapshot(workspace);
    if (
      !verification.direct &&
      (latest.merge_queue?.some(
        (/** @type {any} */ entry) =>
          entry.bead_id === bead_id && entry.authority?.direct
      ) ||
        latest.direct_merges?.[bead_id]?.state === 'calling')
    ) {
      await turn?.observe('absent');
      return refuse('direct_merge_pending');
    }
    const send = recordSend(
      bead_id,
      {
        pr_url:
          verification.direct?.direct?.pr_url ??
          verification.pr_url ??
          refs.pr_url ??
          null,
        head_sha,
        target_base: refs.base_ref ?? null
      },
      turn ?? null,
      verification.direct
    );
    if (typeof send === 'string') {
      await turn?.observe('absent');
      return refuse(send);
    }
    markStep(bead_id, 'merge_request');
    // A stop between the record and this mark leaves a turn nothing was sent
    // on, which the confirmation tells from one that was.
    turn?.sending?.();
    /** @param {number} pid */
    const report = (pid) => {
      const seen = observeProcessIdentity(pid);
      if (seen.ok) {
        noteSend(send, {
          process: { pid, started_at: seen.identity.process_started_at }
        });
      }
    };
    const sender = gh.withSpawnReport?.(report) ?? gh;
    let ended = true;
    try {
      // Pinned to the head the gate approved — GitHub refuses the merge if the
      // branch moved since the last read.
      merged = await sender.mergeSquash(repo, number, head_sha);
    } catch {
      merged = { state: 'error', reason: 'gh_spawn_failed' };
      ended = false;
    }
    const refusal =
      merged.state === 'ok'
        ? null
        : `merge_failed:${merged.failure_class || merged.reason || 'gh_failed'}`;
    if (ended) {
      noteSend(send, { exit: { at: now(), reason: refusal } });
    }
    if (refusal !== null) {
      // A network error also covers timeouts and lost replies. OPEN alone
      // cannot distinguish those from a merge still in GitHub's queue.
      const settled =
        [
          'base_behind',
          'conflict',
          'gh_missing',
          'origin_unresolvable',
          'protected_branch'
        ].includes(merged.reason) ||
        ['auth', 'rate_limit'].includes(merged.failure_class);
      await turn?.observe(settled ? 'absent' : 'unknown');
      if (settled) {
        if (verification.direct) {
          deps.store.recordDirectMerge(
            workspace,
            verification.direct,
            merged.reason === 'base_behind' || merged.reason === 'conflict'
              ? merged.reason
              : 'refused',
            null,
            'merge_failed:' + merged.reason
          );
          return refuse('merge_failed:' + merged.reason);
        }
        // A conflict, an outdated base and the rate limit each have a recovery
        // that takes this commit up again. Any other refusal is the end of a
        // command that was sent, unlike one that came before a send
        // (UI-yvny §4): the gate would let the same commit out once more.
        if (
          ['base_behind', 'conflict'].includes(merged.reason) ||
          isTransientGithubFailure(merged.failure_class)
        ) {
          closeSend(send.pr_url);
        } else {
          deps.store.settleUnlandedMerge(workspace, {
            pr_url: send.pr_url,
            request_id: send.request_id,
            head_sha,
            reason: refusal
          });
          return { ...refuse(`retry_exhausted:${refusal}`), head_sha };
        }
      } else {
        // GitHub merges no draft, so a PR that turned into one between the
        // last check and the command answers at once.
        const read_at = now();
        const seen = await Promise.resolve()
          .then(() => gh.prDetail(repo, number))
          .catch(() => null);
        if (
          seen?.state === 'ok' &&
          seen.data.state === 'OPEN' &&
          seen.data.is_draft === true
        ) {
          const sent = await sentOutcome(
            bead_id,
            seen.data,
            number,
            read_at,
            gh
          );
          if (sent) {
            return sent;
          }
        }
        if (verification.direct) {
          return {
            ok: false,
            action: 'merge_unconfirmed',
            reason: 'merge_pending',
            head_sha,
            confirm_deadline_at: send.deadline_at
          };
        }
      }
      const waits = settled ? {} : { confirm_deadline_at: send.deadline_at };
      // The command may have failed after GitHub merged: the rejudge after the
      // wait asks for its outcome first (UI-aui8 §3.2, UI-yvny §4).
      if (isTransientGithubFailure(merged.failure_class)) {
        return {
          ok: false,
          action: 'refused',
          reason: GITHUB_UNREACHABLE,
          failure_class: merged.failure_class,
          wait_point: 'merge_command',
          head_sha,
          ...waits
        };
      }
      return {
        ok: false,
        action: 'refused',
        reason: refusal,
        ...(merged.failure_class
          ? { failure_class: merged.failure_class }
          : {}),
        head_sha,
        ...waits
      };
    }

    /** @type {any} */
    let after;
    markStep(bead_id, 'merge_confirmation');
    try {
      const read = deps.observations.beginPrRead();
      after = await gh.prDetail(repo, number);
      if (after.state === 'ok' && after.data.state === 'MERGED') {
        const pin = verification.direct?.direct;
        if (
          pin &&
          (after.data.number !== pin.pr_number ||
            after.data.url !== pin.pr_url ||
            after.data.head_sha !== pin.head_sha ||
            after.data.base_ref !== pin.target_base ||
            !authoritativeMergeSha(after.data))
        ) {
          return {
            ok: false,
            action: 'merge_unconfirmed',
            reason: 'direct_target_changed',
            head_sha,
            confirm_deadline_at: send.deadline_at
          };
        }
        if (
          verification.direct &&
          !deps.store.recordDirectMerge(
            workspace,
            verification.direct,
            'merged',
            authoritativeMergeSha(after.data)
          ).ok
        ) {
          return {
            ok: false,
            action: 'merge_unconfirmed',
            reason: 'direct_target_changed',
            head_sha,
            confirm_deadline_at: send.deadline_at
          };
        }
        read(after.data);
        deps.observations.record(workspace, bead_id, {
          pr: after.data,
          presentation_only: true,
          ...(target ? { foreign: foreignObservation(target) } : {})
        });
      }
    } catch {
      after = { state: 'error', reason: 'gh_spawn_failed' };
    }
    if (turn) {
      const landed =
        after.state === 'ok' &&
        after.data.state === 'MERGED' &&
        authoritativeMergeSha(after.data) &&
        after.data.url === refs.pr_url &&
        after.data.head_sha === head_sha &&
        after.data.base_ref === refs.base_ref;
      await turn.observe(landed ? 'included' : 'unknown');
      if (!landed) {
        return {
          ok: false,
          action: 'merge_unconfirmed',
          reason: 'merge_pending',
          head_sha,
          confirm_deadline_at: send.deadline_at
        };
      }
    }
    if (after.state !== 'ok') {
      // The merge command succeeded but we cannot see the result: refuse to
      // clean up on an unread state. The poller re-reads on its own cadence.
      return {
        ok: false,
        action: 'merge_unconfirmed',
        reason: `merge_state_unconfirmed:${after.reason || 'gh_failed'}`,
        ...(after.failure_class ? { failure_class: after.failure_class } : {}),
        head_sha,
        confirm_deadline_at: send.deadline_at
      };
    }
    if (after.data.state !== 'MERGED') {
      return {
        ok: true,
        action: 'merge_unconfirmed',
        reason: 'merge_pending',
        head_sha,
        confirm_deadline_at: send.deadline_at
      };
    }
    closeSend(send.pr_url);

    if (verification.reverify_authority_id) {
      deps.store.recordAutoReverifyMerge(workspace, bead_id);
    }

    if (
      deps.store.snapshot(workspace).completion_intents?.[bead_id]?.session_pr
    ) {
      return promoteCompletionSessionPr(bead_id, after.data)
        ? { ok: true, action, reason: null, head_sha }
        : refuse('external_deployment_promote_failed');
    }
    const c = await runCleanup(bead_id, {
      ...refs,
      merge_sha: authoritativeMergeSha(after.data),
      verify_operation_id: verification.verify_operation_id || null,
      verified_base_sha: verification.base_sha,
      verified_head_sha: head_sha
    });
    return {
      ok: c.ok,
      // A still-running RepoOperation is the merge-driver handoff: it is
      // deliberately not a serial merge-queue slot.
      action: c.pending ? 'cleanup_pending' : action,
      reason: c.reason,
      cleanup_step: c.step,
      base_sync: c.base_sync,
      head_sha
    };
  }

  /**
   * DIRTY arm: hand the branch back to the session that wrote it.
   *
   * @param {string} bead_id
   * @param {string} head_sha
   * @param {string} base_ref
   * @param {string|null} head_ref - The PR head branch this dispatch observed.
   * The scheduler restores a missing worktree from it (UI-p49g §5.2), so a
   * null forfeits that restore and keeps the old `worktree_missing` refusal.
   * @param {ResolutionWaitInput|null} [resolution_wait]
   * @param {{ continuation: 'prior_session'|'fresh_current', decision_token: Record<string, unknown> }|undefined} [continuation]
   * @returns {Promise<MergeClickResult>}
   */
  async function dispatchResolution(
    bead_id,
    head_sha,
    base_ref,
    head_ref,
    resolution_wait = null,
    continuation
  ) {
    // Resolving is not merging: drop the progress BEFORE the session appears,
    // so the row goes back to its ordinary conflict state rather than showing a
    // merge that is not happening.
    clearStep(bead_id);
    const row = deps.store
      .snapshot(workspace)
      .pr_wait.find((/** @type {any} */ entry) => entry.bead_id === bead_id);
    if (
      row?.external ||
      (row?.pr_url && external?.get(workspace, bead_id)?.pr_url === row.pr_url)
    ) {
      return dispatchExternalResolution(
        bead_id,
        head_sha,
        base_ref,
        head_ref,
        resolution_wait,
        continuation
      );
    }
    const r = await deps.scheduler.resolveConflict(
      workspace,
      bead_id,
      resolution_wait,
      continuation || {},
      head_ref
    );
    notifyChanged(workspace);
    return {
      ok: !!r.ok,
      action: 'conflict_resolution',
      reason: r.ok ? null : r.reason || 'resolution_refused',
      attempt_id: r.attempt_id || null,
      continuation_mismatch: r.continuation_mismatch || null,
      head_sha,
      base_ref: base_ref || null,
      head_ref
    };
  }

  /**
   * DIRTY arm for an EXTERNAL row (UI-w0hi §2): the same hand-off, minus the
   * attempt to relaunch from. The scheduler mints a fresh session in the
   * worktree the delivering session left behind, and refuses visibly
   * (`worktree_missing`) when there is none.
   *
   * @param {string} bead_id
   * @param {string} head_sha
   * @param {string} base_ref - The base branch this click OBSERVED on the PR.
   * @param {string|null} head_ref - The head branch this click OBSERVED, which
   * the scheduler restores a missing worktree from (UI-p49g §5.2).
   * @param {ResolutionWaitInput|null} [resolution_wait]
   * @param {{ continuation: 'prior_session'|'fresh_current', decision_token: Record<string, unknown> }|undefined} [continuation]
   * @returns {Promise<MergeClickResult>}
   */
  async function dispatchExternalResolution(
    bead_id,
    head_sha,
    base_ref,
    head_ref,
    resolution_wait = null,
    continuation
  ) {
    clearStep(bead_id);
    const r = await deps.scheduler.dispatchExternalConflict(
      workspace,
      bead_id,
      base_ref,
      resolution_wait,
      continuation || {},
      head_ref
    );
    notifyChanged(workspace);
    return {
      ok: !!r.ok,
      action: 'conflict_resolution',
      reason: r.ok ? null : r.reason || 'resolution_refused',
      attempt_id: r.attempt_id || null,
      continuation_mismatch: r.continuation_mismatch || null,
      head_sha,
      base_ref: base_ref || null,
      head_ref
    };
  }

  /**
   * Whether a PR head already CONTAINS its base branch tip (UI-p49g §4.1).
   *
   * This is the evidence that separates a resolution the session got wrong
   * from one the queue re-conflicted: a head that merged the current base and
   * is still dirty is the session's failure, while a head that never saw the
   * current base was overtaken by a merge that landed after it pushed.
   *
   * Timeless by construction — it asks about the base tip as it is NOW, not a
   * snapshot taken at dispatch — so a late promotion cannot change the answer.
   * Every unreadable step answers `null`, which the caller charges to the
   * session; a head that moved again between the probe and this fetch is one
   * such step, because the judgment would then be about a different commit.
   * A fetch that failed transiently answers `unreachable` instead: the
   * connection wait charges no resolution round (UI-aui8 §3.2).
   *
   * @param {string} bead_id - Named for the seam's shape; the repo is the
   * workspace's, exactly like every other git command here.
   * @param {{ base_ref: string, head_ref: string, head_sha: string }} input
   * @returns {Promise<'contained'|'not_contained'|'unreachable'|null>}
   */
  async function baseContained(bead_id, input) {
    const { base_ref, head_ref, head_sha } = input;
    if (!base_ref || !head_ref || !normalizeSha(head_sha)) {
      return null;
    }
    return deps.worktree.withTopologyLock(repo, async () => {
      const fetched = await deps.gitRun(
        ['fetch', '--no-tags', 'origin', base_ref, head_ref],
        { cwd: repo, timeout_ms: GH_CALL_TIMEOUT_MS }
      );
      if (fetched.code !== 0) {
        return isTransientGithubFailure(
          classifyGithubFailure(fetched.stderr, fetched.code)
        )
          ? /** @type {const} */ ('unreachable')
          : null;
      }
      const head = await deps.gitRun(['rev-parse', `origin/${head_ref}`], {
        cwd: repo
      });
      if (
        head.code !== 0 ||
        normalizeSha(head.stdout.trim()) !== normalizeSha(head_sha)
      ) {
        return null;
      }
      const ancestor = await deps.gitRun(
        ['merge-base', '--is-ancestor', `origin/${base_ref}`, head_sha],
        { cwd: repo }
      );
      if (ancestor.code === 0) {
        return /** @type {const} */ ('contained');
      }
      if (ancestor.code === 1) {
        return /** @type {const} */ ('not_contained');
      }
      return null;
    });
  }

  /**
   * Dispatch only the exact DIRTY head/base pair the merge driver approved.
   * The seam re-probes immediately before the effect, so a moved branch or a
   * newly non-conflicting PR returns without starting a resolver.
   *
   * @param {string} bead_id
   * @param {{ head_sha: string, base_ref: string|null, head_ref?: string|null }} approved
   * @param {ResolutionWaitInput|null} [resolution_wait]
   * @param {{ continuation: 'prior_session'|'fresh_current', decision_token: Record<string, unknown> }|undefined} [continuation]
   * @param {() => boolean} [decided] - The caller's settled-resolution
   * consumption (UI-aui8 §3.2), run once this re-probe chose the dispatch and
   * before the resolver starts; `false` starts none.
   * @returns {Promise<MergeClickResult>}
   */
  async function dispatchConflict(
    bead_id,
    approved,
    resolution_wait = null,
    continuation,
    decided
  ) {
    if (in_flight.has(bead_id)) {
      return refuse('action_in_flight');
    }
    in_flight.add(bead_id);
    mutating.add(bead_id);
    try {
      const latest = await probeMergeability(bead_id);
      // A re-probe that could not reach GitHub decides nothing (UI-aui8 §3.2):
      // the refusal keeps its class, and the caller's resolution is untouched.
      if (!latest.ok && latest.reason === GITHUB_UNREACHABLE) {
        return {
          ok: false,
          action: 'refused',
          reason: GITHUB_UNREACHABLE,
          failure_class: latest.failure_class,
          wait_point: latest.wait_point,
          head_sha: latest.head_sha ?? null,
          base_ref: latest.base_ref ?? null,
          head_ref: latest.head_ref ?? null
        };
      }
      if (
        !latest.ok ||
        latest.kind !== 'dirty' ||
        latest.head_sha !== approved.head_sha ||
        latest.base_ref !== approved.base_ref
      ) {
        return refuse(
          latest.reason ||
            (latest.kind === 'dirty'
              ? 'mergeability_identity_changed'
              : 'mergeability_changed')
        );
      }
      if (decided && !decided()) {
        return refuse('resolution_unconsumed');
      }
      if (latest.external) {
        return dispatchExternalResolution(
          bead_id,
          latest.head_sha || '',
          latest.base_ref || '',
          approved.head_ref || latest.head_ref || null,
          resolution_wait,
          continuation
        );
      }
      return dispatchResolution(
        bead_id,
        latest.head_sha || '',
        latest.base_ref || '',
        approved.head_ref || latest.head_ref || null,
        resolution_wait,
        continuation
      );
    } finally {
      in_flight.delete(bead_id);
      clearStep(bead_id);
    }
  }

  /**
   * The externally-observed MERGED trigger (§4): a human merged on github.com.
   * Runs the IDENTICAL cleanup, with two extra guards the button does not need:
   * it never runs while another action holds the bead, and it never re-runs a
   * cleanup that already failed — "no auto-retry" means the automatic trigger
   * must stay off it until a human acts.
   *
   * @param {string} bead_id
   * @param {string|null} [merge_sha]
   * @param {{ head_ref?: string|null, pr_url?: string|null }} [refs]
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync?: BaseSyncOutcome|null }>}
   */
  async function cleanupObservedMerge(bead_id, merge_sha = null, refs = {}) {
    if (in_flight.has(bead_id)) {
      return { ok: false, step: null, reason: 'action_in_flight' };
    }
    // The Bead's defer lock is held from the status re-read through the whole
    // cleanup (UI-0d9i §3.4): a [보류로 전환] that is past its queue re-check
    // finishes its `bd defer` first and this cleanup then reads `deferred`; a
    // defer arriving meanwhile waits and its re-check refuses. It is taken
    // BEFORE `in_flight`, so a defer holding it never mistakes a cleanup that
    // is only waiting for a running merge, and the guards below are judged
    // after the wait.
    const release = deps.locks
      ? await deps.locks.acquire(beadDeferLockKey(workspace, bead_id))
      : () => {};
    try {
      if (in_flight.has(bead_id)) {
        return { ok: false, step: null, reason: 'action_in_flight' };
      }
      const q = deps.store.snapshot(workspace);
      if (discardActive(q, bead_id)) {
        return { ok: false, step: null, reason: 'discard_in_progress' };
      }
      const external_resume =
        !inPrWait(q, bead_id) &&
        !!external?.get(workspace, bead_id) &&
        !!repo_operations;
      if (!inPrWait(q, bead_id) && !external_resume) {
        return { ok: false, step: null, reason: 'not_in_pr_wait' };
      }
      if (q.cleanup_failed?.[bead_id]) {
        const row = q.pr_wait.find(
          (/** @type {any} */ item) => item.bead_id === bead_id
        );
        const pr = deps.observations.get(workspace, bead_id)?.pr;
        if (
          q.cleanup_failed[bead_id].reason === 'verify_head_sha_unobserved' &&
          row?.merge_sha === merge_sha &&
          pr?.state === 'MERGED' &&
          pr.url === row.pr_url &&
          authoritativeMergeSha(pr) === merge_sha &&
          normalizeSha(pr.head_sha)
        ) {
          return await cleanupObservedMergeHeld(bead_id, merge_sha, refs);
        }
        return { ok: false, step: null, reason: 'merged_cleanup_failed' };
      }
      return await cleanupObservedMergeHeld(bead_id, merge_sha, refs);
    } finally {
      release();
    }
  }

  /**
   * The part of {@link cleanupObservedMerge} that runs with the Bead's defer
   * lock held and its guards passed.
   *
   * @param {string} bead_id
   * @param {string|null} merge_sha
   * @param {{ head_ref?: string|null, pr_url?: string|null }} refs
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync?: BaseSyncOutcome|null }>}
   */
  async function cleanupObservedMergeHeld(bead_id, merge_sha, refs) {
    in_flight.add(bead_id);
    try {
      // A deferred Bead is "no longer considered" (UI-0d9i §3.4): an outside
      // merge observed meanwhile runs none of the cleanup's side effects. The
      // status is re-read right before the first one, and an unreadable status
      // skips this observation too — the next one reads it again.
      /** @type {string|null} */
      let status = null;
      try {
        status = await deps.bd.readStatus(bead_id);
      } catch (err) {
        log('bd status read before cleanup failed for %s: %o', bead_id, err);
        return { ok: false, step: null, reason: 'bead_status_unreadable' };
      }
      if (status === 'deferred') {
        return { ok: false, step: null, reason: 'bead_deferred' };
      }
      return await runCleanup(bead_id, { ...refs, merge_sha });
    } finally {
      in_flight.delete(bead_id);
      clearStep(bead_id);
    }
  }

  /**
   * The PR/remote facts one bead's cleanup would use, from the resolvers that
   * already own them. It applies no policy: the legacy-state migration (master
   * spec §11 rule 1) is what picks a canonical subject out of these and proves
   * its remote containment.
   *
   * @param {string} bead_id
   * @param {{ state: 'none' }|{ state: 'invalid', reason: string }|{ state: 'ok', target: import('./foreign-target.js').ForeignPrTarget }|null} [foreign_judged]
   * - A judgment the caller already holds; null re-reads the pins.
   * @returns {Promise<{ base: string|null, base_reason: string|null, merge_sha: string|null, head_sha: string|null, head_ref: string|null, pr_url: string|null }>}
   */
  async function cleanupFacts(bead_id, foreign_judged = null) {
    const q = deps.store.snapshot(workspace);
    const row =
      q.pr_wait.find((/** @type {any} */ entry) => entry.bead_id === bead_id) ||
      null;
    const expected = await expectedBaseFor(q, bead_id);
    const foreign =
      foreign_judged ??
      (await foreignTargetFor(bead_id, row ? row.pr_url : null));
    const merge_sha = await cleanupMergeSha(
      q,
      bead_id,
      { merge_sha: row ? row.merge_sha : null },
      foreign.state === 'ok' ? foreign.target : null
    );
    const observed = deps.observations.get(workspace, bead_id);
    return {
      base: expected.ok ? expected.base : null,
      base_reason: expected.ok ? null : expected.reason,
      merge_sha,
      head_sha:
        q.completion_intents?.[bead_id]?.merge_head_sha ||
        observed?.pr?.head_sha ||
        q.completion_intents?.[bead_id]?.subject?.head_sha ||
        null,
      head_ref: (row ? row.head_ref : null) || observed?.pr?.head_ref || null,
      pr_url:
        (row ? row.pr_url : null) ||
        resolvePrRef(
          q,
          bead_id,
          external ? external.get(workspace, bead_id) : null
        )?.url ||
        null
    };
  }

  /**
   * Resume the idempotent closure half for one migrated legacy row (master
   * spec §11 rule 5). The migration has already retired the legacy failure
   * record and pinned the canonical subject SHA, so this entry adds no policy
   * of its own — it is the same closure every other caller runs.
   *
   * @param {string} bead_id
   */
  async function resumeMigratedClosure(bead_id) {
    if (in_flight.has(bead_id)) {
      return { ok: false, step: null, reason: 'action_in_flight' };
    }
    in_flight.add(bead_id);
    try {
      return await closeCoveredRow(bead_id, true);
    } finally {
      in_flight.delete(bead_id);
      clearStep(bead_id);
    }
  }

  /**
   * Resume a `repo_operations` cleanup failure whose failed deploy a later
   * succeeded deploy covered (UI-8ufc). This entry carries no retry
   * authority and starts no deploy. It is bound to the exact deploy run the
   * stop recorded: only when `operation_id` is that run, still failed, and
   * the covering deploy succeeded without owning this row's retry
   * does it spend the row's one resume and run the idempotent closure
   * half. A discard in progress or another action on the row refuses before
   * anything is spent; anything else refuses and leaves the row as it stands.
   *
   * @param {string} bead_id
   * @param {string} operation_id - The covered failed deploy run.
   * @returns {Promise<{ ok: boolean, step?: string|null, reason?: string|null }>}
   */
  async function resumeCoveredCleanup(bead_id, operation_id) {
    if (in_flight.has(bead_id)) {
      return { ok: false, step: null, reason: 'action_in_flight' };
    }
    const queue = deps.store.snapshot(workspace);
    if (discardActive(queue, bead_id)) {
      return { ok: false, step: null, reason: 'discard_active' };
    }
    const failure = queue.cleanup_failed?.[bead_id];
    const row = queue.pr_wait.find(
      (/** @type {any} */ entry) => entry.bead_id === bead_id
    );
    if (
      failure?.step !== 'repo_operations' ||
      failure.deploy_operation_id !== operation_id ||
      typeof row?.merge_sha !== 'string' ||
      !deployCoversRow(queue, operation_id, bead_id)
    ) {
      return { ok: false, step: null, reason: 'not_covered' };
    }
    in_flight.add(bead_id);
    try {
      if (
        !deps.store.claimCoverageResume?.(workspace, operation_id, bead_id)?.ok
      ) {
        return { ok: false, step: null, reason: 'coverage_spent' };
      }
      return await closeCoveredRow(bead_id, true);
    } finally {
      in_flight.delete(bead_id);
      clearStep(bead_id);
    }
  }

  /**
   * Resume only nonterminal coordinator-owned cleanup rows after restart.
   *
   * A row is resumed from where its cursor stopped. `base_containment` replays
   * the whole cleanup. `repo_operations` first adopts an exact deploy subject,
   * then waits on the subject's cleanup verify chain tip (UI-btsr §3.3), and
   * only replays when neither was prerecorded. The closure half
   * (`post_merge_jobs`, `branch_cleanup`, `parent_close`) replays ONLY the closure,
   * because reaching those cursors is itself the proof that the repo operations
   * already settled terminally — {@link closeCoveredRow} is the single entry
   * that owns that half, and each of its steps is idempotent, so an interrupted
   * step simply runs again.
   *
   * Both halves are reachable interrupted: beads-ui deploys itself by
   * restarting its own service, so a self-deploy can kill the worker mid
   * cleanup. Such a row records neither success nor failure, which puts it
   * outside the [정리] click's resume (that one requires a `cleanup_failed`
   * record) — without this boot resume it would sit in `pr_wait` forever.
   */
  async function resumeRepoOperations() {
    const queue = deps.store.snapshot(workspace);
    const rows = queue.pr_wait.filter(
      (/** @type {any} */ row) =>
        CLEANUP_STEPS.includes(row.cleanup_cursor) &&
        typeof row.merge_sha === 'string' &&
        (!queue.cleanup_failed?.[row.bead_id] ||
          ['verify_head_sha_unobserved', 'deployment_unconfirmed'].includes(
            queue.cleanup_failed[row.bead_id].reason
          ))
    );
    for (const row of rows) {
      const closure_only =
        CLEANUP_STEPS.indexOf(row.cleanup_cursor) >=
        CLEANUP_STEPS.indexOf(CLOSURE_STEPS[0]);
      if (!closure_only && !repo_operations) {
        continue;
      }
      if (in_flight.has(row.bead_id)) {
        continue;
      }
      in_flight.add(row.bead_id);
      try {
        if (closure_only) {
          await closeCoveredRow(row.bead_id, true);
          continue;
        }
        const operations = repo_operations;
        if (!operations) {
          continue;
        }
        if (row.cleanup_cursor === 'repo_operations') {
          if (
            forcedPastStep(
              queue.repo_operations,
              'deploy',
              row.bead_id,
              row.merge_sha
            )
          ) {
            await closeCoveredRow(row.bead_id);
            continue;
          }
          const expected = await expectedBaseFor(queue, row.bead_id);
          if (expected.ok) {
            const exact = await operations.findExactDeployOperation({
              target_base: expected.base,
              bead_id: row.bead_id,
              merged_sha: row.merge_sha
            });
            if (exact) {
              markStep(row.bead_id, 'repo_operations');
              if (
                exact.code === 'repo_operation_timeout_unresolved' ||
                !Number.isFinite(exact.timeout_ms)
              ) {
                await failCleanup(
                  row.bead_id,
                  'repo_operations',
                  'repo_operation_timeout_unresolved',
                  null,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  repoOpsFailureEvidence({
                    code: 'repo_operation_timeout_unresolved'
                  })
                );
                continue;
              }
              const evidence = await operations.waitForDeployTerminal(
                exact.operation_id,
                {
                  target_base: expected.base,
                  merged_sha: row.merge_sha,
                  link_bead_id: row.bead_id,
                  timeout_ms: exact.timeout_ms
                }
              );
              if (evidence.state === 'succeeded') {
                await closeCoveredRow(row.bead_id);
                continue;
              }
              if (evidence.state === 'failed') {
                await failCleanup(
                  row.bead_id,
                  'repo_operations',
                  evidence.code || 'repo_operation_failed',
                  null,
                  undefined,
                  undefined,
                  undefined,
                  evidence.log_path,
                  {
                    ...repoOpsFailureEvidence(evidence),
                    deploy_operation_id: exact.operation_id
                  }
                );
              }
              continue;
            }
            // No deploy recorded yet: the cleanup may have stopped inside its
            // own verify — a person's retry included, whose run outlives the
            // restart (UI-btsr §3.3). Wait on that chain's tip with the PR
            // head it stored rather than replaying the cleanup in front of it,
            // where a base fetch or checkout failure would stop a row whose
            // verify is still running. A tip that already failed is adopted,
            // never re-run: this entry carries no retry authority.
            if (
              queue.cleanup_failed?.[row.bead_id]?.reason ===
              'deployment_unconfirmed'
            ) {
              continue;
            }
            const verify = await operations.findCleanupVerifyOperation?.({
              target_base: expected.base,
              bead_id: row.bead_id,
              merged_sha: row.merge_sha
            });
            if (
              verify &&
              typeof verify.head_sha === 'string' &&
              !queue.repo_operations[verify.operation_id]?.pr_skips?.[
                row.bead_id
              ]
            ) {
              markStep(row.bead_id, 'repo_operations');
              const receipt =
                (await operations.waitForTerminal(verify.operation_id, {
                  head_sha: verify.head_sha,
                  bead_id: row.bead_id,
                  merged_sha: row.merge_sha,
                  ...(verify.timeout_ms !== null
                    ? { timeout_ms: verify.timeout_ms }
                    : {})
                })) ||
                operations.verifyReceipt(
                  verify.operation_id,
                  verify.head_sha,
                  row.bead_id,
                  row.merge_sha
                );
              if (receipt?.state === 'failed') {
                const direct = queue.direct_merges?.[row.bead_id];
                if (
                  direct?.state === 'merged' &&
                  direct.merge_sha === row.merge_sha &&
                  direct.head_sha === verify.head_sha &&
                  queue.repo_operations[receipt.operation_id]?.verify_stage ===
                    'pre_merge'
                ) {
                  await runCleanup(row.bead_id, {
                    merge_sha: row.merge_sha,
                    pr_url: row.pr_url,
                    verified_head_sha: verify.head_sha
                  });
                  continue;
                }
                await failCleanup(
                  row.bead_id,
                  'repo_operations',
                  receipt.reason || 'verify_failed',
                  null,
                  undefined,
                  undefined,
                  undefined,
                  receipt.log_path,
                  { verify_operation_id: receipt.operation_id }
                );
                continue;
              }
              if (receipt?.state === 'succeeded') {
                await runCleanup(
                  row.bead_id,
                  {
                    merge_sha: row.merge_sha,
                    head_ref: row.head_ref,
                    pr_url: row.pr_url,
                    verified_head_sha: verify.head_sha
                  },
                  { settled_verify: receipt.operation_id }
                );
                continue;
              }
              if (receipt) {
                // Still running past its declared deadline: pending, exactly
                // like an exact deploy that has not settled yet.
                continue;
              }
            }
          }
        }
        if (queue.cleanup_failed?.[row.bead_id]) {
          continue;
        }
        await runCleanup(row.bead_id, {
          merge_sha: row.merge_sha,
          head_ref: row.head_ref,
          pr_url: row.pr_url
        });
      } finally {
        in_flight.delete(row.bead_id);
        clearStep(row.bead_id);
      }
    }
    return [];
  }

  /**
   * Run the manual [정리] replay while the caller owns the bead action lock.
   *
   * @param {string} bead_id
   * @param {{ base_ref?: string|null, head_ref?: string|null, merge_sha?: string|null, pr_url?: string|null }} [refs]
   * @param {CleanupRetryOptions} [options] - A `자동 진행`
   * rerun's pinned target (UI-19sj §3.2): the failed deploy's commit for a
   * `repo_operations` stop, the merged commit for a branch cleanup or
   * parent close stop. It reruns no `base_containment` or `post_merge_jobs`
   * stop: a job rerun resolves at the advancing deploy head, not the failed
   * run's commit.
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync?: BaseSyncOutcome|null }>}
   */
  async function retryCleanupLocked(bead_id, refs = {}, options = {}) {
    const q = deps.store.snapshot(workspace);
    if (discardActive(q, bead_id)) {
      return { ok: false, step: null, reason: 'discard_in_progress' };
    }
    if (!inPrWait(q, bead_id)) {
      return { ok: false, step: null, reason: 'not_in_pr_wait' };
    }
    const cleanup_failure = q.cleanup_failed?.[bead_id];
    if (!cleanup_failure) {
      return { ok: false, step: null, reason: 'cleanup_failed_missing' };
    }
    const pinned = typeof options.expected_target_sha === 'string';
    const closure = CLOSURE_STEPS.includes(cleanup_failure.step);
    if (
      pinned &&
      cleanup_failure.step !== 'repo_operations' &&
      cleanup_failure.step !== 'branch_cleanup' &&
      cleanup_failure.step !== 'parent_close'
    ) {
      return { ok: false, step: null, reason: 'auto_proceed_step_mismatch' };
    }
    if (closure && pinned) {
      const row = q.pr_wait.find(
        (/** @type {any} */ entry) => entry.bead_id === bead_id
      );
      const merge_sha = await cleanupMergeSha(q, bead_id, {
        merge_sha: row?.merge_sha ?? null
      });
      if (
        merge_sha === null ||
        merge_sha !== String(options.expected_target_sha).toLowerCase()
      ) {
        return { ok: false, step: null, reason: 'target_moved' };
      }
      // A foreign pin closes through its target, as on the deploy path.
      const foreign = await foreignTargetFor(bead_id, row?.pr_url || null);
      if (foreign.state !== 'none') {
        return { ok: false, step: null, reason: 'auto_proceed_foreign' };
      }
      // A `자동 진행` rerun is no click (UI-19sj §3.5); resuming past the
      // jobs, it carries no job retry authority either.
      return await closeCoveredRow(bead_id, true, false, foreign);
    }
    if (closure) {
      // The human-click boundary: both callers are clicks, so this is the one
      // entry that may re-run an outcome-unknown post-merge job (§3).
      return await closeCoveredRow(bead_id, true, true);
    }
    // The same boundary for a stopped repo operation (UI-btsr §3.1): the
    // failed verify or deploy runs once more as a new record instead of being
    // adopted again. Boot resume, the coordinator replay and the first run
    // reach `runCleanup` without it.
    return await runCleanup(bead_id, refs, {
      retry_authorized: cleanup_failure.step === 'repo_operations',
      automatic_retry: options.automatic_retry,
      ...(typeof options.expected_target_sha === 'string'
        ? { expected_target_sha: options.expected_target_sha }
        : {})
    });
  }

  /**
   * Reuse the complete cleanup path for one human-authorized [정리] retry.
   * This entry deliberately has no retry policy of its own.
   *
   * @param {string} bead_id
   * @param {CleanupRetryOptions} [options] - A `자동 진행`
   * rerun's pinned target (UI-19sj §3.2).
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync?: BaseSyncOutcome|null }>}
   */
  async function retryCleanup(bead_id, options = {}) {
    if (in_flight.has(bead_id)) {
      return { ok: false, step: null, reason: 'action_in_flight' };
    }
    in_flight.add(bead_id);
    try {
      return await retryCleanupLocked(bead_id, {}, options);
    } finally {
      in_flight.delete(bead_id);
      clearStep(bead_id);
    }
  }

  /**
   * Coordinator-owned replay of the same complete cleanup choreography after
   * a merged-base repair. Authorization is the root intent's prerecorded
   * `retry_cleanup` op, while the manual path is authorized by a [정리] click.
   * No cleanup steps are copied here: both entries call {@link runCleanup}.
   *
   * @param {string} root_bead_id
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, base_sync?: BaseSyncOutcome|null }>}
   */
  async function resumeCompletionCleanup(root_bead_id) {
    if (in_flight.has(root_bead_id)) {
      return { ok: false, step: null, reason: 'action_in_flight' };
    }
    const q = deps.store.snapshot(workspace);
    if (discardActive(q, root_bead_id)) {
      return { ok: false, step: null, reason: 'discard_in_progress' };
    }
    const intent = q.completion_intents?.[root_bead_id];
    if (!inPrWait(q, root_bead_id)) {
      return { ok: false, step: null, reason: 'not_in_pr_wait' };
    }
    if (
      !intent ||
      intent.phase !== 'cleaning' ||
      intent.subject?.role !== 'root' ||
      intent.active_op?.kind !== 'retry_cleanup'
    ) {
      return { ok: false, step: null, reason: 'completion_cleanup_unowned' };
    }
    in_flight.add(root_bead_id);
    try {
      /** @type {import('./queue-store.js').QueueEntry|null} */
      let closing_row = null;
      if (intent.session_pr) {
        closing_row =
          q.pr_wait.find(
            (/** @type {import('./queue-store.js').QueueEntry} */ row) =>
              row.bead_id === root_bead_id &&
              row.external &&
              row.cleanup_cursor === 'parent_close' &&
              row.pr_url === intent.subject.pr_url &&
              row.merge_sha === intent.subject.merged_sha
          ) || null;
        const member = await laneMembership(
          q,
          root_bead_id,
          closing_row !== null
        );
        if (
          !member.ok ||
          !member.external ||
          intent.subject.pr_url !== member.pr_url ||
          !(await sameRepositoryPr(
            root_bead_id,
            member.pr_url,
            member.metadata
          ))
        ) {
          return {
            ok: false,
            step: null,
            reason: 'external_completion_unsupported'
          };
        }
      }
      if (closing_row) {
        return await closeAndSettle(root_bead_id, closing_row);
      }
      if (CLOSURE_STEPS.includes(q.cleanup_failed?.[root_bead_id]?.step)) {
        return await closeCoveredRow(root_bead_id, true);
      }
      return await runCleanup(
        root_bead_id,
        intent.session_pr
          ? {
              pr_url: intent.subject.pr_url,
              target_base: intent.target_base,
              merge_sha: intent.subject.merged_sha,
              verified_head_sha:
                intent.merge_head_sha || intent.subject.head_sha
            }
          : {}
      );
    } finally {
      in_flight.delete(root_bead_id);
      clearStep(root_bead_id);
    }
  }

  /**
   * Run [폐기]: throw the PR, the worktree and the branch away, and hand the
   * bead back to the candidate lane. It does NOT re-queue and does NOT dispatch
   * — re-running is the drag path (후보 → 대기), which re-passes admission
   * against the CURRENT base, so this button makes exactly one promise and keeps
   * it whether or not the queue is paused (discard spec §1/§4).
   *
   * The transition is ORDER-SENSITIVE and every step is verified:
   *
   *   0. mark the discard in flight in the observation cache — the barrier that
   *      makes this close invisible to the poller's CLOSED-unmerged handling,
   *   1. re-read the PR state authoritatively: the badge is advisory, so a
   *      stale cache can neither skip the close of a genuinely OPEN PR nor let
   *      an already-MERGED one be discarded,
   *   2. close the PR (only when step 1 saw it OPEN),
   *   3. bd status back to `open` AND `metadata.pr_url` removed, each with a
   *      readback (a `resolved` bead would be skipped by a later dispatch as
   *      not-ready — codex finding 3),
   *   4. discard the worktree and the local+remote branch,
   *   5. REMOVE the bead from `pr_wait` in ONE mutation.
   *
   * @param {string} bead_id
   * @returns {Promise<DiscardResult>}
   */
  async function discard(bead_id) {
    if (in_flight.has(bead_id)) {
      return { ok: false, reason: 'action_in_flight' };
    }
    const q = deps.store.snapshot(workspace);
    if (discardActive(q, bead_id)) {
      return { ok: false, reason: 'discard_in_progress' };
    }
    if (!inPrWait(q, bead_id)) {
      return { ok: false, reason: 'not_in_pr_wait' };
    }
    const ref = resolvePrRef(q, bead_id);
    if (!ref) {
      return { ok: false, reason: 'pr_ref_unknown' };
    }
    in_flight.add(bead_id);
    deps.observations.markDiscarding(workspace, bead_id);
    try {
      return await discardTransition(bead_id, ref.number);
    } finally {
      // Released only here: by this point the bead has either left `pr_wait`
      // (nothing observes it any more) or the discard failed and the human needs
      // to see the real state again.
      deps.observations.clearDiscarding(workspace, bead_id);
      in_flight.delete(bead_id);
    }
  }

  /**
   * The click-time authoritative PR state (discard spec §1 step 1). Only the
   * `state` field decides here, so no merge gate is evaluated and no observation
   * is recorded — the barrier is already open and would suppress the write
   * anyway.
   *
   * @param {number} number
   * @param {import('./foreign-target.js').ForeignPrTarget|null} [target]
   * @returns {Promise<{ pr_state: string }|{ error: string, failure_class?: GithubFailureClass }>}
   */
  async function readPrState(number, target = null) {
    /** @type {any} */
    let detail;
    try {
      detail = await ghFor(target).prDetail(repo, number);
    } catch {
      detail = { state: 'error', reason: 'gh_spawn_failed' };
    }
    if (detail.state !== 'ok') {
      return {
        error: detail.state === 'error' ? detail.reason : 'gh_empty',
        ...(detail.state === 'error' && detail.failure_class
          ? { failure_class: detail.failure_class }
          : {})
      };
    }
    return { pr_state: /** @type {PrDetail} */ (detail.data).state };
  }

  /**
   * Read one `pr_wait` bead's PR state, with no gate and no
   * side effect at all. The merge queue's `merge_unconfirmed` watch (UI-5v7d §2
   * step 4) is the caller: it holds the head while asking, once a minute, the
   * ONE question that can end that state — did the PR actually land?
   *
   * It resolves the PR reference exactly as the merge click does, EXTERNAL rows
   * included, so the watch reads the same PR the merge targeted.
   *
   * @param {string} bead_id
   * @returns {Promise<{ state: string|null, error: string|null, failure_class?: GithubFailureClass }>}
   * An unreadable PR carries its GitHub class (UI-aui8 §3.5).
   */
  async function prState(bead_id) {
    const q = deps.store.snapshot(workspace);
    const member = await laneMembership(q, bead_id);
    if (!member.ok) {
      return { state: null, error: member.reason || 'not_in_pr_wait' };
    }
    const ref = resolvePrRef(
      q,
      bead_id,
      member.external === true
        ? {
            pr_url: member.pr_url,
            pr_number: parsePrNumber(member.pr_url)
          }
        : null
    );
    if (!ref) {
      return { state: null, error: 'pr_ref_unknown' };
    }
    const foreign = await foreignTargetFor(
      bead_id,
      member.external === true ? member.pr_url : null,
      member.external === true ? member.metadata : null
    );
    if (foreign.state === 'invalid') {
      return { state: null, error: foreign.reason };
    }
    const target = foreign.state === 'ok' ? foreign.target : null;
    const pinned = prNumberFor(target, ref);
    if (!pinned.ok) {
      return { state: null, error: pinned.reason };
    }
    const observed = await readPrState(pinned.number, target);
    if ('error' in observed) {
      return {
        state: null,
        error: observed.error,
        ...(observed.failure_class
          ? { failure_class: observed.failure_class }
          : {})
      };
    }
    return { state: observed.pr_state, error: null };
  }

  /**
   * The ordered body of [폐기], separated from the in-flight/observation
   * bookkeeping.
   *
   * A close that fails stops the transition BEFORE bd is touched: the bead stays
   * in `pr_wait` and a merge that landed between the re-read and the close is
   * caught by exactly that failure, leaving it to the poller's MERGED cleanup.
   *
   * @param {string} bead_id
   * @param {number} number
   * @param {import('./foreign-target.js').ForeignPrTarget|null} [target]
   * @returns {Promise<{ ok: boolean, reason: string|null }>}
   */
  async function discardTransition(bead_id, number, target = null) {
    const observed = await readPrState(number, target);
    if ('error' in observed) {
      return { ok: false, reason: `pr_state_unknown:${observed.error}` };
    }
    if (observed.pr_state === 'MERGED') {
      return {
        ok: false,
        reason: target
          ? 'foreign_merged_discard_unsupported'
          : 'pr_already_merged'
      };
    }
    if (observed.pr_state === 'OPEN') {
      /** @type {any} */
      let closed;
      try {
        closed = await ghFor(target).closePr(repo, number);
      } catch {
        closed = { state: 'error', reason: 'gh_spawn_failed' };
      }
      if (closed.state !== 'ok') {
        return { ok: false, reason: `pr_close_failed:${closed.reason}` };
      }
    }

    try {
      await deps.bd.setStatus(bead_id, 'open');
      if ((await deps.bd.readStatus(bead_id)) !== 'open') {
        return { ok: false, reason: 'bd_status_readback_failed' };
      }
      await deps.bd.unsetMetadata(bead_id, 'pr_url');
      if ((await deps.bd.readMetadata(bead_id, 'pr_url')) !== null) {
        return { ok: false, reason: 'bd_pr_url_readback_failed' };
      }
    } catch (err) {
      log('discard bd transition failed for %s: %o', bead_id, err);
      return { ok: false, reason: 'bd_record_failed' };
    }

    const discarded = await cleanupBranches(bead_id);
    if (!discarded.ok) {
      return {
        ok: false,
        reason: `worktree_discard_failed:${discarded.reason}`
      };
    }

    const removed = deps.store.removeFromPrWait(workspace, { bead_id });
    if (!removed.ok) {
      return { ok: false, reason: 'pr_wait_remove_failed' };
    }
    notifyChanged(workspace);
    requestQueueTick();
    return { ok: true, reason: null };
  }

  /**
   * Update a BEHIND PR's branch from its base — the queue-owned base-update
   * mutation of the manual continuation (UI-58w8 §2). The returned SHA is the
   * mutation response's authoritative result identity; the caller re-observes
   * the PR separately and requires exact equality before §4 may relax review.
   *
   * @param {string} bead_id
   * @returns {Promise<{ ok: boolean, reason: string|null, result_head_sha: string|null, failure_class?: GithubFailureClass }>}
   * A failed update carries its GitHub class (UI-aui8 §3.2).
   */
  async function updateBase(bead_id) {
    const q = deps.store.snapshot(workspace);
    const member = await laneMembership(q, bead_id);
    if (!member.ok) {
      return { ok: false, reason: member.reason, result_head_sha: null };
    }
    const ref = resolvePrRef(
      q,
      bead_id,
      member.external === true
        ? { pr_url: member.pr_url, pr_number: parsePrNumber(member.pr_url) }
        : null
    );
    if (!ref) {
      return { ok: false, reason: 'pr_ref_unknown', result_head_sha: null };
    }
    // `base_behind` alignment of a pinned foreign PR runs `gh … --repo
    // <pinned slug>` under the same conditions (UI-k467 §3.4).
    const foreign = await foreignTargetFor(
      bead_id,
      member.external === true ? member.pr_url : null,
      member.external === true ? member.metadata : null
    );
    if (foreign.state === 'invalid') {
      return { ok: false, reason: foreign.reason, result_head_sha: null };
    }
    const target = foreign.state === 'ok' ? foreign.target : null;
    const pinned = prNumberFor(target, ref);
    if (!pinned.ok) {
      return { ok: false, reason: pinned.reason, result_head_sha: null };
    }
    /** @type {any} */
    let updated;
    if (
      deps.store
        .snapshot(workspace)
        .merge_queue?.some(
          (/** @type {any} */ entry) =>
            entry.bead_id === bead_id && entry.authority?.direct
        )
    ) {
      return {
        ok: false,
        reason: 'direct_merge_pending',
        result_head_sha: null
      };
    }
    mutating.add(bead_id);
    try {
      updated = await duringStage(bead_id, 'base_update', () =>
        ghFor(target).updateBranch(repo, pinned.number)
      );
    } catch (err) {
      log('base update failed for %s: %o', bead_id, err);
      return {
        ok: false,
        reason: 'update_branch_failed',
        result_head_sha: null
      };
    } finally {
      mutating.delete(bead_id);
    }
    if (
      !updated ||
      updated.state !== 'ok' ||
      typeof updated.data !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(updated.data)
    ) {
      // A GitHub failure names its class in the reason, so the exclusion badge
      // can say what failed and where (UI-aui8 §3.6, §3.9).
      return {
        ok: false,
        reason:
          updated && updated.failure_class
            ? `update_branch_failed:${updated.failure_class}`
            : updated && typeof updated.reason === 'string'
              ? updated.reason
              : 'update_branch_failed',
        result_head_sha: null,
        ...(updated && updated.failure_class
          ? { failure_class: updated.failure_class }
          : {})
      };
    }
    activity?.recordBaseUpdate(
      workspace,
      bead_id,
      ref.url,
      updated.data.toLowerCase()
    );
    notifyChanged(workspace);
    return {
      ok: true,
      reason: null,
      result_head_sha: updated.data.toLowerCase()
    };
  }

  /**
   * The refusal reason when `merge_sha` is not on the remote base tip fetched
   * now, else null. The explicit refspec makes the tracking ref name exactly
   * the fetched tip, whatever the remote's configured refspec maps.
   *
   * @param {import('./queue-store.js').Queue} q
   * @param {string} bead_id
   * @param {string} merge_sha
   * @param {import('./foreign-target.js').ForeignPrTarget|null} foreign
   * @returns {Promise<string|null>}
   */
  async function settleBaseRefusal(q, bead_id, merge_sha, foreign) {
    let cwd = repo;
    let remote = 'origin';
    let base_name = '';
    if (foreign) {
      const bound = await bindForeignTarget(foreign, deps.gitRun);
      if (!bound.ok) {
        return 'foreign_target_invalid';
      }
      cwd = bound.target.path;
      remote = bound.target.remote;
      base_name = bound.target.base;
    } else {
      const base = await expectedBaseFor(q, bead_id);
      if (!base.ok) {
        return 'base_unresolved';
      }
      base_name = base.base;
    }
    const tracking = `refs/remotes/${remote}/${base_name}`;
    return deps.worktree.withTopologyLock(cwd, async () => {
      const fetched = await deps.gitRun(
        ['fetch', '--no-tags', remote, `+refs/heads/${base_name}:${tracking}`],
        { cwd }
      );
      if (fetched.code !== 0) {
        return 'base_fetch_failed';
      }
      const tip = await deps.gitRun(['rev-parse', `${tracking}^{commit}`], {
        cwd
      });
      const tip_sha = tip.stdout.trim();
      if (tip.code !== 0 || !/^[0-9a-f]{40}$/i.test(tip_sha)) {
        return 'base_fetch_failed';
      }
      const covers = await deps.gitRun(
        ['merge-base', '--is-ancestor', merge_sha, tip_sha],
        { cwd }
      );
      if (covers.code === 1) {
        return 'not_in_base';
      }
      return covers.code === 0 ? null : 'base_check_failed';
    });
  }

  /**
   * Read the PR of one row again, whichever way the row came to be
   * (worker-force-api §1): a forced operation decides on what GitHub says now
   * and never on the record it is about to correct.
   *
   * @param {string} bead_id
   * @returns {Promise<{ ok: true, pr: PrDetail, merge_decision: import('./merge-gate.js').MergeDecision|null, pr_url: string, external: boolean, foreign: import('./foreign-target.js').ForeignPrTarget|null }|{ ok: false, reason: string }>}
   */
  async function readRowPr(bead_id) {
    const q = deps.store.snapshot(workspace);
    const member = await laneMembership(q, bead_id, true);
    if (!member.ok) {
      return member;
    }
    const ref = resolvePrRef(
      q,
      bead_id,
      member.external
        ? { pr_url: member.pr_url, pr_number: parsePrNumber(member.pr_url) }
        : null
    );
    if (!ref) {
      return { ok: false, reason: 'pr_unresolved' };
    }
    const pinned = await foreignTargetFor(
      bead_id,
      member.external ? member.pr_url : ref.url || null,
      member.external ? member.metadata : null
    );
    if (pinned.state === 'invalid') {
      return { ok: false, reason: 'foreign_target_invalid' };
    }
    const foreign = pinned.state === 'ok' ? pinned.target : null;
    const number = prNumberFor(foreign, ref);
    if (!number.ok) {
      return { ok: false, reason: 'pr_unresolved' };
    }
    const observed = await observeNow(bead_id, number.number, foreign);
    if ('error' in observed) {
      return { ok: false, reason: `pr_read_failed:${observed.error}` };
    }
    return {
      ok: true,
      pr: observed.pr,
      merge_decision: observed.merge_decision,
      pr_url: ref.url || observed.pr.url,
      external: member.external === true,
      foreign
    };
  }

  /**
   * Whether the PR just read is the one a person saw: the same PR at the same
   * commit.
   *
   * @param {PrDetail} pr
   * @param {{ pr_number: number, head_sha: string }} pin
   */
  function matchesPin(pr, pin) {
    return (
      pr.number === pin.pr_number && normalizeSha(pr.head_sha) === pin.head_sha
    );
  }

  /**
   * Whether the PR a person named is still that PR at that commit and GitHub
   * would take its merge, before anything standing in the way is cleared.
   *
   * @param {string} bead_id
   * @param {{ pr_number: number, head_sha: string }} pin
   * @returns {Promise<{ ok: true, merged: boolean }|{ ok: false, reason: string }>}
   */
  async function confirmPin(bead_id, pin) {
    const read = await readRowPr(bead_id);
    if (!read.ok) {
      return read;
    }
    if (!matchesPin(read.pr, pin)) {
      return { ok: false, reason: 'target_changed' };
    }
    const hold = prHoldOf(read.pr, NO_DECISION_PENDING);
    return hold
      ? { ok: false, reason: hold.reason }
      : { ok: true, merged: read.pr.state === 'MERGED' };
  }

  /**
   * What a forced merge would merge (worker-force-api §3 `merge`), or why
   * GitHub or the pin does not allow it. Nothing the Worker itself holds back
   * is judged here.
   *
   * @param {string} bead_id
   * @param {{ pr_number: number, head_sha: string }} pin
   * @returns {Promise<{ ok: true, merged: true }|{ ok: true, merged: false, direct: DirectMergePin, external: boolean }|{ ok: false, reason: string }>}
   */
  async function forceMergeTarget(bead_id, pin) {
    const read = await readRowPr(bead_id);
    if (!read.ok) {
      return read;
    }
    const { pr } = read;
    if (!matchesPin(pr, pin)) {
      return { ok: false, reason: 'target_changed' };
    }
    if (pr.state === 'MERGED') {
      return { ok: true, merged: true };
    }
    const direct = {
      bead_id,
      pr_number: pin.pr_number,
      pr_url: read.pr_url,
      head_sha: pin.head_sha,
      target_base: pr.base_ref
    };
    const checked = await directTarget(direct);
    if (!checked.pr) {
      return {
        ok: false,
        reason:
          !checked.error || checked.error === 'direct_target_changed'
            ? 'target_changed'
            : checked.error
      };
    }
    return {
      ok: true,
      merged: false,
      direct,
      external: checked.external === true
    };
  }

  /**
   * Pass the review condition for the commit a person saw (worker-force-api §3
   * review hold `release`), and draw the row with the verdict it now has.
   *
   * @param {string} bead_id
   * @param {{ pr_number: number, head_sha: string }} pin
   * @param {string} request_id
   * @returns {Promise<{ ok: true }|{ ok: false, reason: string }>}
   */
  async function waiveReview(bead_id, pin, request_id) {
    const read = await readRowPr(bead_id);
    if (!read.ok) {
      return read;
    }
    if (!matchesPin(read.pr, pin)) {
      return { ok: false, reason: 'target_changed' };
    }
    deps.store.grantReviewWaiver(workspace, { bead_id, ...pin, request_id });
    const { review_receipt_state } = await readGateAuthority(
      bead_id,
      read.pr.head_sha
    );
    deps.observations.record(workspace, bead_id, {
      error: null,
      pr: read.pr,
      merge_decision: read.merge_decision,
      review_receipt: {
        state: review_receipt_state,
        head_sha: read.pr.head_sha
      },
      ...(read.foreign ? { foreign: foreignObservation(read.foreign) } : {})
    });
    notifyChanged(workspace);
    return { ok: true };
  }

  /**
   * Read again whether a row's PR is merged and its commit is on the remote
   * base (worker-force-api §3 `settle`). The merge commit comes from GitHub:
   * a row that recorded none, or another one, is corrected by this read.
   *
   * @param {string} bead_id
   * @param {(merge_sha: string) => Promise<void>} [onMergeCommit] - Given the
   * commit GitHub names for a merged PR, before the base is asked for it.
   * @returns {Promise<{ ok: true, merge_sha: string }|{ ok: false, reason: string }>}
   */
  async function confirmLanding(bead_id, onMergeCommit) {
    const read = await readRowPr(bead_id);
    if (!read.ok) {
      return read;
    }
    if (read.pr.state !== 'MERGED') {
      return { ok: false, reason: 'pr_not_merged' };
    }
    const merge_sha = authoritativeMergeSha(read.pr);
    if (!merge_sha) {
      return { ok: false, reason: 'merge_sha_unobserved' };
    }
    await onMergeCommit?.(merge_sha);
    const refusal = await settleBaseRefusal(
      deps.store.snapshot(workspace),
      bead_id,
      merge_sha,
      read.foreign
    );
    return refusal === null
      ? { ok: true, merge_sha }
      : { ok: false, reason: refusal };
  }

  /**
   * Take a Bead's one action slot for a forced operation. A cleanup or merge
   * holding it is let through first; it may be deleting the branch right now.
   *
   * @param {string} bead_id
   * @returns {Promise<boolean>}
   */
  async function takeSlot(bead_id) {
    for (
      let waited = 0;
      in_flight.has(bead_id);
      waited += ACTION_SLOT_POLL_MS
    ) {
      if (waited >= ACTION_SLOT_WAIT_MS) {
        return false;
      }
      await sleep(ACTION_SLOT_POLL_MS);
    }
    in_flight.add(bead_id);
    return true;
  }

  /**
   * Whether a deployment linked to this very merge of the Bead really delivered
   * it. Where nobody can say so the answer is no, and the cleanup goes on.
   *
   * @param {Queue} queue
   * @param {string} bead_id
   * @param {string} merge_sha
   * @returns {Promise<boolean>}
   */
  async function deliveredFor(queue, bead_id, merge_sha) {
    for (const [operation_id, operation] of Object.entries(
      queue.repo_operations
    )) {
      if (
        operation.kind !== 'deploy' ||
        !operation.subjects.some(
          (subject) =>
            subject.bead_id === bead_id && subject.merged_sha === merge_sha
        )
      ) {
        continue;
      }
      try {
        const evidence = await repo_operations?.deploymentEvidence(
          operation_id,
          {
            bead_id,
            target_base: operation.target_base,
            merged_sha: merge_sha
          }
        );
        if (evidence?.state === 'succeeded') {
          return true;
        }
      } catch (error) {
        log('deployment evidence unavailable for %s: %o', operation_id, error);
      }
    }
    return false;
  }

  /**
   * Run a merged row's cleanup from where a forced operation left it
   * (worker-force-api §3). `again` names the forced request that asked for the
   * stopped step itself once more, whatever stopped it; without it the row
   * goes on past the step whose result was just forced, and nothing is run a
   * second time. `prepare` is what the request sets aside first: nobody else
   * acts on the Bead from the moment it was judged until the cleanup starts
   * (UI-n22x).
   *
   * @param {string} bead_id
   * @param {{ again?: string, prepare?: () => Promise<void> }} [options]
   * @returns {Promise<{ ok: boolean, pending?: boolean, step: string|null, reason: string|null, deploy_opted_out?: boolean }>}
   */
  async function forceCleanup(bead_id, { again, prepare } = {}) {
    if (!(await takeSlot(bead_id))) {
      return again
        ? { ok: false, step: null, reason: 'action_in_flight' }
        : // The cleanup under way reads the forced result by itself.
          { ok: true, pending: true, step: null, reason: null };
    }
    try {
      await prepare?.();
      const queue = /** @type {Queue} */ (deps.store.snapshot(workspace));
      const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
      if (!row) {
        return again
          ? { ok: false, step: null, reason: 'not_in_pr_wait' }
          : { ok: true, step: null, reason: null };
      }
      const step =
        queue.cleanup_failed[bead_id]?.step ?? row.cleanup_cursor ?? null;
      const refs = {
        merge_sha: row.merge_sha,
        head_ref: row.head_ref,
        pr_url: row.pr_url,
        ...(row.cleanup_head_sha
          ? { verified_head_sha: row.cleanup_head_sha }
          : {})
      };
      if (step !== null && CLOSURE_STEPS.includes(step)) {
        return await closeCoveredRow(bead_id, true, !!again, null, again);
      }
      if (again) {
        // No stop record means nothing to retry; the cleanup starts from what
        // GitHub says about the PR.
        const landing = row.merge_sha
          ? { ok: /** @type {const} */ (true), merge_sha: row.merge_sha }
          : await confirmLanding(bead_id);
        if (!landing.ok) {
          return { ok: false, step: null, reason: landing.reason };
        }
        const stopped_id =
          step === 'repo_operations'
            ? queue.cleanup_failed[bead_id]?.deploy_operation_id
            : undefined;
        let stopped = stopped_id
          ? queue.repo_operations[stopped_id]
          : undefined;
        if (stopped_id && stopped && repo_operations) {
          const evidence = await repo_operations.deploymentEvidence(
            stopped_id,
            {
              bead_id,
              target_base: stopped.target_base,
              merged_sha: landing.merge_sha
            }
          );
          if (evidence.state === 'succeeded') {
            // It was delivered since. Only the rest of the cleanup is left, and
            // a base that moved on is no reason to deploy for this row again.
            return await closeCoveredRow(bead_id, true);
          }
          // The evidence names the last retry of the run the stop recorded.
          stopped =
            queue.repo_operations[evidence.operation_id ?? stopped_id] ??
            stopped;
        }
        return await runCleanup(
          bead_id,
          { ...refs, merge_sha: landing.merge_sha },
          {
            retry_authorized: step === 'repo_operations',
            force_request: again,
            ...(stopped && !queue.repo_ops_opt_out.deploy
              ? { failed_target_sha: stopped.target_sha }
              : {})
          }
        );
      }
      if (step !== 'repo_operations' || !row.merge_sha) {
        // Not at the step the result belongs to; the cleanup will read the
        // result when it gets there.
        return { ok: true, pending: true, step, reason: null };
      }
      const deployed =
        forcedPastStep(
          queue.repo_operations,
          'deploy',
          bead_id,
          row.merge_sha
        ) ||
        Object.values(queue.repo_operations).some(
          (operation) =>
            operation.kind === 'deploy' &&
            forcedPast(operation, bead_id, row.merge_sha) &&
            operation.subjects.some(
              (subject) =>
                subject.bead_id === bead_id &&
                subject.merged_sha === row.merge_sha
            )
        );
      if (deployed || (await deliveredFor(queue, bead_id, row.merge_sha))) {
        return await closeCoveredRow(bead_id);
      }
      deps.store.clearCleanupFailure(workspace, bead_id);
      return await runCleanup(bead_id, refs);
    } finally {
      in_flight.delete(bead_id);
      clearStep(bead_id);
    }
  }

  /**
   * Stop a row on a repository operation a person called failed, exactly as if
   * its script had failed: the card offers the retry and the skip, and the
   * condition wait or retry that stood there is over.
   *
   * @param {string} bead_id
   * @param {string} operation_id
   */
  async function stopOnForcedFailure(bead_id, operation_id) {
    const queue = /** @type {Queue} */ (deps.store.snapshot(workspace));
    const operation = queue.repo_operations[operation_id];
    const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
    const step =
      operation?.kind === 'job' ? 'post_merge_jobs' : 'repo_operations';
    if (
      !operation ||
      row?.cleanup_cursor !== step ||
      // A cleanup under way reads the failure itself.
      in_flight.has(bead_id)
    ) {
      return;
    }
    await failCleanup(
      bead_id,
      step,
      'forced_fail',
      null,
      undefined,
      undefined,
      undefined,
      operation.log_path ?? undefined,
      operation.kind === 'deploy'
        ? { deploy_operation_id: operation_id }
        : operation.kind === 'verify'
          ? { verify_operation_id: operation_id }
          : {}
    );
  }

  /**
   * Do `work` with a Bead's action slot held, so no cleanup or merge of the
   * Worker acts on its row meanwhile.
   *
   * @param {string} bead_id
   * @param {() => Promise<void>} work
   * @returns {Promise<{ ok: true }|{ ok: false, reason: string }>}
   */
  async function withActionSlot(bead_id, work) {
    if (!(await takeSlot(bead_id))) {
      return { ok: false, reason: 'action_in_flight' };
    }
    try {
      await work();
      return { ok: true };
    } finally {
      in_flight.delete(bead_id);
    }
  }

  /**
   * Close the Bead of a landing {@link confirmLanding} just proved. `wrote`
   * says whether this call closed it, and `prior_status` what it was, for
   * {@link restoreStatus} when its row then stays.
   *
   * A close nobody could take back is not made: the status before it has to be
   * known, and `beforeClose` has to have kept it where a restart finds it.
   *
   * @param {string} bead_id
   * @param {(prior_status: string) => boolean} [beforeClose]
   * @param {string|null} [merge_sha]
   * @returns {Promise<{ ok: true, wrote: boolean, prior_status: string }|{ ok: false, reason: string }>}
   */
  async function closeLanded(bead_id, beforeClose = () => true, merge_sha) {
    /** @type {string|null} */
    let prior_status;
    try {
      prior_status = (await deps.bd.readStatus(bead_id)) ?? null;
    } catch (error) {
      log('settle bead read failed for %s: %o', bead_id, error);
      return { ok: false, reason: 'bd_read_failed' };
    }
    if (prior_status === null) {
      return { ok: false, reason: 'bd_read_failed' };
    }
    if (prior_status === 'closed') {
      return { ok: true, wrote: false, prior_status };
    }
    if (!beforeClose(prior_status)) {
      return { ok: false, reason: 'close_mark_not_saved' };
    }
    return (await closeBead(bead_id, merge_sha)).ok
      ? { ok: true, wrote: true, prior_status }
      : { ok: false, reason: 'bd_close_failed' };
  }

  /**
   * Put a Bead back to `status`, with a confirming readback.
   *
   * @param {string} bead_id
   * @param {string} status
   * @returns {Promise<boolean>}
   */
  async function restoreStatus(bead_id, status) {
    try {
      await deps.bd.setStatus(bead_id, status);
      return (await deps.bd.readStatus(bead_id)) === status;
    } catch (error) {
      log('bd restore failed for %s: %o', bead_id, error);
      return false;
    }
  }

  /**
   * Put a Bead back that a forced request may have closed before the server
   * stopped. One that is not closed needs nothing.
   *
   * @param {string} bead_id
   * @param {string} status - What it was before the close.
   * @returns {Promise<'restored'|'not_closed'|'failed'>}
   */
  async function reopenClosed(bead_id, status) {
    /** @type {string|null} */
    let found = null;
    try {
      found = (await deps.bd.readStatus(bead_id)) ?? null;
    } catch (error) {
      log('cut-off close read failed for %s: %o', bead_id, error);
    }
    if (found !== null && found !== 'closed') {
      return 'not_closed';
    }
    return found !== null && (await restoreStatus(bead_id, status))
      ? 'restored'
      : 'failed';
  }

  /**
   * Move the row of a landed and closed Bead to `done`. Nothing else is told
   * before the write is in, so a write that does not take changes nothing.
   *
   * @param {string} bead_id
   * @param {string} merge_sha
   * @returns {{ ok: true }|{ ok: false, reason: string }}
   */
  function settleLanded(bead_id, merge_sha) {
    const hold_ctx = {
      workspace,
      store: deps.store,
      timeline: deps.timeline,
      now: deps.now || Date.now,
      log
    };
    const github_hold = queuedGithubHold(hold_ctx, bead_id);
    let settled;
    try {
      settled = deps.store.forceSettlePrWait(workspace, { bead_id, merge_sha });
    } catch (error) {
      log('settle write failed for %s: %o', bead_id, error);
      return { ok: false, reason: 'settle_not_saved' };
    }
    if (!settled.ok) {
      return { ok: false, reason: 'settle_not_applied' };
    }
    endGithubHold(hold_ctx, bead_id, github_hold);
    external?.drop?.(workspace, bead_id);
    notifyChanged(workspace);
    requestQueueTick();
    return { ok: true };
  }

  return {
    merge,
    confirmPin,
    forceMergeTarget,
    waiveReview,
    confirmLanding,
    withActionSlot,
    closeLanded,
    restoreStatus,
    reopenClosed,
    settleLanded,
    forceCleanup,
    stopOnForcedFailure,
    rejudgeAcceptances,
    directTarget,
    probeMergeability,
    observeReviewReceipt,
    updateBase,
    dispatchConflict,
    baseContained,
    discard,
    isInFlight: (/** @type {string} */ bead_id) => in_flight.has(bead_id),
    cleanupObservedMerge,
    cleanupFacts,
    resumeMigratedClosure,
    resumeCoveredCleanup,
    resumeRepoOperations,
    retryCleanup,
    rollbackBaseSync,
    rollbackVerify,
    resumeCompletionCleanup,
    prState,
    completionGate,
    legacySessionSeed,
    sameRepositoryPr,
    observeConflict,
    readRepairTarget,
    readVerifyRepairPr,
    enqueueAutoReverify,
    startCompletionBaseVerify,
    awaitCompletionBaseVerify
  };
}
