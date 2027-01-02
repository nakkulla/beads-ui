/**
 * WebSocket handlers for the Worker queue channel (spec §5.1).
 *
 * A `worker-queue` subscription is per-workspace: on subscribe the client
 * receives a snapshot of the queue; subsequent mutations push only changed
 * keys to every subscriber of that workspace through {@link pushQueueFrames}.
 *
 * Concurrency: every mutation carries an `expected_revision`; the queue store
 * runs a revision CAS so a stale client's drag cannot clobber a newer ordering.
 * On conflict the handler replies with the current snapshot so the client
 * re-syncs and retries.
 *
 * Execution: `worker-queue-toggle` and `worker-automation-toggle` both persist
 * only `auto_advance` and kick the dispatch tick on turn-ON;
 * `worker-merge-auto-toggle` alone owns `auto_merge`. Legacy destructive
 * messages bridge into the same durable `worker-discard` coordinator and are
 * inert when no attachment is registered for the workspace.
 *
 * Auth: these handlers only run for already-authenticated sockets — the
 * connection layer's first-frame auth gate fronts `handleMessage`, and these
 * are reached through the same post-auth dispatch switch as every other
 * mutation (no auth special-casing).
 *
 * @import { PlacementRefreshCounts, RequestEnvelope } from '../../app/protocol.js'
 * @import { Queue } from '../worker/queue-store.js'
 * @import { KeyedSubscriber } from './push-patch.js'
 * @typedef {Extract<import('../worker/queue-placement-batch-records.js').Selection,{mode:'replan'}>} ReplanSelection
 */
import { createHash, randomUUID } from 'node:crypto';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { WebSocket } from 'ws';
import { canonicalJson } from '../../app/data/keyed-patch.js';
import { isResolveWindow, makeError, makeOk } from '../../app/protocol.js';
import {
  activeAttemptStates,
  isImplementationAttempt,
  isUserPausedAttempt,
  isWithdrawnAttempt,
  latestImplementationAttempts,
  sessionGuardedBeadIds,
  sessionOwnershipMaterial
} from '../../app/utils/active-attempts.js';
import { isRunnerMismatchFailure } from '../../app/utils/failure-sentences.js';
import { githubReasonText } from '../../app/utils/github-wait.js';
import { bundlePayload } from '../../app/utils/placement/apply.js';
import {
  computePlacement,
  isLonePlace,
  movablePositions,
  registrationPlan,
  waitingLayout
} from '../../app/utils/placement/compute.js';
import {
  deploymentExited,
  isLiveDeploymentDiagnosis,
  isQuickfixDeployWait
} from '../../app/utils/quickfix-resume-kind.js';
import { sessionPreferredReason } from '../../app/utils/session-preferred.js';
import {
  sumAttemptUsage,
  summarizeUsage
} from '../../app/utils/token-usage.js';
import {
  EXEC_LANE_KEY,
  EXEC_LANE_WORKER,
  execLaneOf
} from '../../app/utils/worker-eligibility.js';
import { runShell } from '../bd.js';
import { getConversationSettings } from '../conversation-settings.js';
import { providerLimitPolicyPatchError } from '../limit-policy-settings.js';
import {
  beadOriginFor,
  createDecorationContext,
  doneRelations,
  openDependentsWithOwners,
  planGroupIndexFor
} from '../list-adapters.js';
import { cachedWaits, writePrerequisites } from '../placement/prerequisites.js';
import {
  isPlaceableCandidate,
  placementService
} from '../placement/service.js';
import {
  isPlacementStrategy,
  placementStrategy,
  projectStatuses
} from '../placement/wire.js';
import { listAccounts as listClaudeAccounts } from '../routes/claude-usage.js';
import { listAccounts as listCodexAccounts } from '../routes/codex-usage.js';
import { SESSION_DEFAULTS_KV_KEY } from '../session-defaults.js';
import { createAccountCatalog } from '../worker/account-catalog.js';
import {
  besideHaltActions,
  checkWorkerQueueAdmission,
  clickWorkerSessionInquiry,
  confirmWorkerDeployment,
  conversationHandoffWorker,
  discardWorkerBead,
  dismissWorkerRepoOperation,
  enqueueWorkerManualMerge,
  enrollWorkerMergeCandidates,
  forceWindowOf,
  forceWorker,
  inspectWorkerExternalWaitOwner,
  kickWorkerMergeQueue,
  observeWorkerPrs,
  pauseWorkerAttempt,
  probeProviderNow,
  readBeadTimeline,
  recheckWorkerAttemptPr,
  reenterWorkerConversation,
  reevaluateWorkerProviderSwitches,
  refreshWorkerExternalPrs,
  refreshWorkerWaitReasons,
  reopenWorkerSpecAuthoring,
  resumeWorkerAttempt,
  retryWorkerBeadNow,
  reviseApproveWorkerBead,
  reviseFixWorkerBead,
  startWorkerRepoOperationRun,
  stopWorkerReviewSessionProcess,
  tickWorkerQueue,
  withdrawWorkerAttempt,
  workerAnalysisContext,
  workerAttached,
  workerLaunchFeedback,
  workerMergeEffectInFlight,
  workerMergeQueueState,
  workerRepoId,
  workerRepoOperationCoordinator,
  workerSessionOwnerRefusal,
  workerSlots,
  workerWaitState,
  workerWorktreeExists,
  workerWorktreePath
} from '../worker/attach.js';
import {
  findAttemptPrompts,
  readAttemptPrompts
} from '../worker/attempt-prompts.js';
import {
  attemptReturnKind,
  focusAttemptWindow,
  isPlainRestore
} from '../worker/attempt-return.js';
import { createBdMetadata } from '../worker/bd-metadata.js';
import {
  applyDefer,
  applyRevive,
  beadDeferLockKey,
  previewDefer,
  previewRevive
} from '../worker/bead-defer.js';
import {
  HUB_ACCOUNT_HANDOFF,
  canChooseClaudeHubAccount,
  claudeHubHandoffAccounts
} from '../worker/claude-hub-continuation.js';
import { implActorOf } from '../worker/compare-projection.js';
import {
  COMPLETION_PHASES,
  boundedCompletionText,
  completionLogPath
} from '../worker/completion-log-path.js';
import {
  normalizeDelegationSessions,
  readAttemptDelegationStreams
} from '../worker/delegation-monitor.js';
import { discardOperationActive } from '../worker/discard-phase.js';
import { APPLIES_TO_VALUES } from '../worker/exec-enums.js';
import { projectExecutionDefaults } from '../worker/execution-defaults.js';
import { createOwnerLiveness } from '../worker/external-wait/session-resume.js';
import { failureIncidentLines } from '../worker/failure-incident-lines.js';
import {
  lastMergeFailure,
  normalizeForceTarget
} from '../worker/force/records.js';
import { executionGeneration } from '../worker/force/targets.js';
import { parseForceSubject } from '../worker/force/window.js';
import {
  applyForeignBlockerCleanup,
  onForeignBlockerResolved,
  ownerRootsForBlockerIds
} from '../worker/foreign-blocker-status.js';
import { stoppedConversation } from '../worker/halt-actions-run.js';
import { HERMES_POLL_MS, readHermesSession } from '../worker/hermes-session.js';
import { hubAttemptDirectory, readHubRecord } from '../worker/hub-attempt.js';
import {
  humanWaitSessionOwner,
  humanWaitWorkerOwner
} from '../worker/human-wait-live.js';
import { humanWaitReason } from '../worker/human-wait-store.js';
import {
  isImplementationSource,
  latestImplementationSources
} from '../worker/implementation-attempt.js';
import { FORCED_START_REASONS } from '../worker/launch-feedback.js';
import { observationVerifyPolicy } from '../worker/merge-candidates.js';
import {
  NO_DECISION_PENDING,
  evaluateMergeGate,
  mergeDecisionOf,
  observedReviewReceiptState,
  samePullRequest
} from '../worker/merge-gate.js';
import { sanitizeOutput } from '../worker/output-sanitize.js';
import {
  recommendDemand,
  recommendPlacement
} from '../worker/placement-recommend.js';
import { cleanupSkip, isFailureSkip } from '../worker/pr-failure-skip.js';
import { resolvePrRef } from '../worker/pr-poller.js';
import { resolutionStatus } from '../worker/pr-resolution.js';
import { currentPrVerification } from '../worker/pr-verification-display.js';
import {
  outageBackoffMs,
  usageResetGraceMs,
  usageUnknownResetMs
} from '../worker/provider-health.js';
import {
  actionKeys,
  forceTargetSeen,
  targetKeys
} from '../worker/queue-actions.js';
import { onQueueChanged } from '../worker/queue-events.js';
import { liveRetry } from '../worker/queue-hold.js';
import {
  placeBundleInQueue,
  placeBundleShapeOf
} from '../worker/queue-place-bundle.js';
import { placeBeadInQueue, placePlanInQueue } from '../worker/queue-place.js';
import {
  noteBatchDefer,
  placementBatchRequest
} from '../worker/queue-placement-batch.js';
import {
  finalizeReplan,
  reduceReplan,
  registeredPosition,
  registrationEdges,
  replanChanges,
  replanDropReason,
  replanPositions,
  validAutoPosition,
  validReplanSelection
} from '../worker/queue-registration.js';
import { removeBeadFromQueue } from '../worker/queue-remove.js';
import {
  APPLIED_PRESET_FIELDS,
  COMPLETION_AUTO_RESOLUTION_PHASE,
  COMPLETION_RETRY_MAX,
  MANUAL_MERGE_CONTINUATION,
  TERMINAL_ATTEMPT_STATUSES,
  activeDirectWait,
  beadHoldsHandoffReservation,
  isDirectMergePin,
  laneHoldFacts,
  mergeRequestAlive,
  orderLaneByBlocks,
  publicDirectPrerequisites
} from '../worker/queue-store.js';
import { summarizeReceiptCheck } from '../worker/receipt-check.js';
import {
  operationImpact,
  quickfixDeployDisplay,
  retryTipOf
} from '../worker/repo-operation-coordinator.js';
import { stripBoundaryLines } from '../worker/repo-operation-log.js';
import {
  classifyRepoOperationFailure,
  conditionWaitPolicy,
  projectRepoOperationPolicy
} from '../worker/repo-operation-policy.js';
import {
  effectiveVerifyPolicy,
  repoOpsDisplayFor,
  repoOpsVerifyReceiptState
} from '../worker/repo-ops-display.js';
import {
  bridgeProjection,
  resolutionRoot,
  resolutionView,
  sharedWindow,
  windowKey
} from '../worker/repo-resolution.js';
import {
  conditionWaitSchedule,
  conditionWaitState,
  normalizeScriptRetry
} from '../worker/resolution-ladder.js';
import {
  deploymentDiagnosisContext,
  failedManualOperation,
  landingDeployFailure,
  repoOperationFailureContext,
  repoOperationRowKey,
  resolveFailureContext,
  verifyHoldOf
} from '../worker/resolve-session.js';
import { runtimeCatalog } from '../worker/runner/index.js';
import { applyPreamble, defaultTaskPrompt } from '../worker/runner/preamble.js';
import { createTailReader } from '../worker/runner/tail-reader.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { activeLaneLineages, requestStartNow } from '../worker/scheduler.js';
import { scopeCache } from '../worker/scope-cache.js';
import { attemptCostUsage } from '../worker/session-cost.js';
import {
  isOpenInquiry,
  sessionInquiryRowKey
} from '../worker/session-inquiry/contract.js';
import {
  beadOfTransferredAttempt,
  resolveSessionLogRead
} from '../worker/session-log.js';
import { createSessionRefTranscript } from '../worker/session-ref-transcript.js';
import {
  isSafeSessionId,
  parseSessionRef,
  readSessionSnapshot,
  resolveSessionFile,
  sessionRefViews
} from '../worker/session-ref.js';
import {
  SessionReviewReply,
  manualReviewGate
} from '../worker/session-review.js';
import { sharedPlacement } from '../worker/shared-placement.js';
import { sharedFailure } from '../worker/shared-spec.js';
import {
  createSpecAuthoring,
  followupPlacementOf,
  projectDirectPlacement,
  projectSpecAuthoring,
  specAuthoringEvidence,
  specAuthoringOpensAutomatically,
  specAuthoringRoots,
  specAuthoringSwitch
} from '../worker/spec-authoring.js';
import { attemptRecordPath, codexSessionsRoot } from '../worker/state-paths.js';
import { readDeclaredBase } from '../worker/target-base.js';
import {
  EXTERNAL_RESUME_PANE_MARKER,
  INQUIRY_PANE_MARKER,
  RESOLVE_PANE_MARKER,
  SESSION_LANE_PANE_MARKER,
  SPEC_AUTHORING_PANE_MARKER
} from '../worker/tmux-launcher.js';
import {
  normalizeUsageLegs,
  readAttemptUsageReceipts
} from '../worker/usage-receipts.js';
import {
  judgeHumanResume,
  unresolvedTakeoverJob
} from '../worker/wait-judgment.js';
import { branchForBead, createWorktreeManager } from '../worker/worktree.js';
import {
  WORKSPACE_ACCOUNTS_KV_KEY,
  normalizeWorkspaceAccounts
} from '../workspace-accounts.js';
import { peekWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
import {
  emitSessionLogAppend,
  emitSessionLogSnapshot,
  getConnWorkspace,
  kvGetJsonAtRoot,
  log,
  runBdInWorkspace,
  runBdJsonProjectedInWorkspace
} from './context.js';
import { difficultyProjection } from './difficulty-handlers.js';
import {
  onOriginDisplayChanged,
  showBeadOrigin
} from './display-policy-handlers.js';
import { overlayExternalPrWait } from './external-pr-overlay.js';
import {
  laneBeadIds,
  sessionExcludedBeadIds,
  sessionOwnershipOf
} from './lane-membership.js';
import { pushQueueFrames, pushResources } from './push-patch.js';
import { triggerMutationRefreshOnce } from './refresh.js';
import {
  REPO_OPERATIONS_RECENT,
  trimQueueProjection
} from './snapshot-retention.js';
import {
  DIRECT_CAPABILITIES,
  SESSION_FINISH_SENT,
  createSessionContinue,
  createSessionFinish,
  realpathOf,
  repositoryRoot,
  runSessionHub
} from './worker-handlers.session-finish.js';
import {
  createSessionHandoff,
  mergeSessionRows,
  pendingSessionRows
} from './worker-handlers.session-handoff.js';
import { targetWorkspaceOf } from './workspace-target.js';

// Re-exported so the opt-out rule keeps one import site per consumer lane
// (UI-lsti §3): the wire projection here, the auto-merge enroller in attach.js.
export { effectiveVerifyPolicy };

/**
 * Server-wide single queue store (from the shared Worker runtime) so all
 * connections share one in-memory revision — making the CAS authoritative
 * in-process across concurrent clients — AND so `/healthz` reports the same
 * auto_advance the ws toggle mutates.
 *
 * @returns {ReturnType<typeof import('../worker/queue-store.js').createQueueStore>}
 */
function queueStore() {
  return getWorkerRuntime().queueStore;
}

/**
 * Put one human click on the bead's permanent history
 * (record-timeline-retention §5).
 *
 * The handler does NOT open the timeline file. §5's single-writer rule is that
 * the ws handler ASKS the workspace's injected writer, and the queue store is
 * where `attach.js` registered it — so this asks the store, and a workspace
 * whose attachment registered none records nothing.
 *
 * The result is ignored and every throw is swallowed: a click's effect has
 * already happened by the time it is announced here, and a lost history line
 * must never turn a completed action into a failed one.
 *
 * @param {string} workspace
 * @param {string} bead_id
 * @param {string} action - Stable name of the click.
 * @param {string} summary
 */
function recordUserAction(workspace, bead_id, action, summary) {
  try {
    queueStore().recordTimelineEvent(workspace, {
      bead_id,
      kind: 'user_action',
      // The action plus the queue revision the click produced. The revision is
      // the queue's own monotonic counter, so two identical clicks stay two
      // events while a re-announcement of ONE click keeps one id — which a
      // clock or a random value could not do.
      seq: `${action}:${queueStore().snapshot(workspace).revision}`,
      summary
    });
    refreshBeadDetails(workspace, undefined, bead_id);
  } catch (err) {
    log('user-action timeline record failed for %s: %o', bead_id, err);
  }
}

/**
 * What a card needs to show a forced request and to send it again past the
 * script it stands behind (worker-force-api §4).
 *
 * @typedef {Object} ButtonForce
 * @property {string} request_id
 * @property {Record<string, string>} target
 * @property {string} action
 * @property {Record<string, unknown>|null} pin
 * @property {'applied'|'started'|'queued'|'failed'} outcome
 * @property {string} line
 * @property {{ step: string, result: string, reason?: string }[]} steps
 * @property {{ step: string, reason: string }|null} failure
 * @property {import('../worker/force/records.js').ForceWaiting|null} waiting_for
 */

/**
 * Send one existing button's click through the force handler
 * (worker-force-api §4). The caller has made the button's own change check, so
 * what is left can only be worked on, never refused. An exit that compares the
 * click again before it writes needs its `expected_revision`. The handler
 * writes the history line.
 *
 * @param {string} key
 * @param {{ target: Record<string, string>, action: string, pin?: Record<string, unknown>, expected_revision?: number }} request
 * @returns {Promise<ButtonForce>}
 */
async function forceFromButton(key, request) {
  const { target, action, pin, expected_revision } = request;
  const request_id = randomUUID();
  /** @type {Awaited<ReturnType<typeof forceWorker>>} */
  let answer;
  try {
    answer = await forceWorker(
      key,
      {
        request_id,
        target,
        action,
        actor: { kind: 'click' },
        ...(pin ? { pin } : {}),
        ...(expected_revision === undefined ? {} : { expected_revision })
      },
      'ws'
    );
  } catch (err) {
    log('forced click %s.%s failed: %o', target.kind, action, err);
    answer = { ok: false, code: 'internal_error', message: '' };
  }
  const about = { request_id, target, action, pin: pin ?? null };
  if (!answer.ok) {
    return {
      ...about,
      outcome: 'failed',
      line: `실패 · ${answer.code}`,
      steps: [],
      failure: { step: 'request', reason: answer.code },
      waiting_for: null
    };
  }
  const { outcome, line, steps, failure, waiting_for } = answer;
  return { ...about, outcome, line, steps, failure, waiting_for };
}

/**
 * Per-workspace subscriber registry. Keyed by workspace root_dir; each value is
 * the set of `{ ws, client_id }` pairs currently subscribed to that workspace's
 * queue.
 *
 * @type {Map<string, Set<KeyedSubscriber>>}
 */
const SUBSCRIBERS = new Map();

export function pushWorkerResources() {
  for (const subscribers of SUBSCRIBERS.values()) {
    pushResources(subscribers, 'worker-queue');
  }
}

/** @type {(workspace: string) => boolean} */
let monitorRetainsHistoricalUsage = () => false;

/** @param {unknown} value */
function launchFeedbackId(value) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
    ? value
    : undefined;
}

/**
 * Inject monitor demand without importing the channel that consumes this one.
 *
 * @param {(workspace: string) => boolean} shouldRetain
 */
export function setHistoricalUsageRetainer(shouldRetain) {
  monitorRetainsHistoricalUsage = shouldRetain;
}

/** Release workspaces that are no longer visible to either queue channel. */
export function releaseUnobservedQueueHistory() {
  getWorkerRuntime().workerSessionObservations.releaseHistoricalUnless?.(
    queueHistoryIsObserved
  );
}

/** @param {string} workspace */
function queueHistoryIsObserved(workspace) {
  return (
    (SUBSCRIBERS.get(workspace)?.size ?? 0) > 0 ||
    monitorRetainsHistoricalUsage(workspace)
  );
}

/** @param {string} workspace */
function historyChanged(workspace) {
  try {
    if (queueHistoryIsObserved(workspace)) {
      fanout(workspace, queueStore().snapshot(workspace));
    } else {
      refreshBeadDetails(workspace);
    }
  } catch (err) {
    log('historical usage fanout failed for %s: %o', workspace, err);
  }
}

/**
 * @param {string} workspace
 * @param {string} id
 * @param {string} bead_id
 */
function transferredAttemptIsMissing(workspace, id, bead_id) {
  try {
    nodeFs.statSync(attemptRecordPath(workspace, bead_id, id));
    return false;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT';
  }
}

/** @type {(workspace: string) => boolean} */
let monitorObservesPlacement = () => false;

/**
 * Inject "the monitor shows this workspace" for the placement projection
 * (UI-hf8v §3.1) without importing the monitor channel that consumes this one.
 *
 * @param {(workspace: string) => boolean} observes
 */
export function setPlacementMonitorObserver(observes) {
  monitorObservesPlacement = observes;
}

/** Build the production account source shared with launch-time resolution. */
function defaultWorkerAccountCatalog() {
  return createAccountCatalog({
    listClaude: listClaudeAccounts,
    listCodex: listCodexAccounts
  });
}

/** Account source shared with launch-time account resolution. */
let worker_account_catalog = defaultWorkerAccountCatalog();
/** @type {Array<{ email: string, number?: number, alias: string|null, status: string, windows: Array<Record<string, any>>, active: boolean }>|null} */
let claude_account_catalog = null;
/** @type {Array<{ key: string, email: string, alias: string|null, status: string, windows: Array<Record<string, any>>, active: boolean }>|null} */
let codex_account_catalog = null;
/** @type {Promise<void>|null} */
let account_catalog_refresh = null;
let account_catalog_generation = 0;

/**
 * Refresh the async account source outside synchronous snapshot decoration.
 *
 * @returns {Promise<void>}
 */
async function refreshWorkerAccountCatalog() {
  if (account_catalog_refresh) {
    return account_catalog_refresh;
  }
  const generation = account_catalog_generation;
  const claude_pending = worker_account_catalog
    .listClaude()
    .then((listed) => {
      if (generation !== account_catalog_generation) {
        return;
      }
      if (!listed.ok) {
        claude_account_catalog = null;
        return;
      }
      claude_account_catalog = listed.accounts
        .filter(
          (account) =>
            account &&
            typeof account.email === 'string' &&
            account.email.length > 0
        )
        .map((account) => {
          const row = /** @type {any} */ (account);
          return {
            email: row.email,
            ...(Number.isSafeInteger(row.number) && row.number > 0
              ? { number: row.number }
              : {}),
            alias:
              typeof row.alias === 'string' && row.alias.length > 0
                ? row.alias
                : null,
            status: typeof row.status === 'string' ? row.status : 'unknown',
            windows: Array.isArray(row.windows) ? row.windows : [],
            // 지금 로그인된 계정 — 핀 없는 launch가 실제로 쓰는 계정이다. 대기
            // 행의 공급자 게이트 판정(UI-01wh §3.1)이 이 한 비트로 계정 한도
            // target과 행을 맞춘다. `active_key`를 모르면 어느 행도 active가 아니다.
            active:
              typeof listed.active_key === 'string' &&
              row.key === listed.active_key
          };
        });
    })
    .catch(() => {
      if (generation === account_catalog_generation) {
        claude_account_catalog = null;
      }
    });
  // The codex list is read on the SAME refresh so the provider-resume selector
  // can offer the held provider's accounts (codex-orchestration-parity §5.2).
  // Its identity is the durable account KEY, which is what `codex_account`
  // pins; the email is a label only.
  const codex_pending =
    typeof worker_account_catalog.listCodex === 'function'
      ? worker_account_catalog
          .listCodex()
          .then((/** @type {any} */ listed) => {
            if (generation !== account_catalog_generation) {
              return;
            }
            if (!listed.ok) {
              codex_account_catalog = null;
              return;
            }
            codex_account_catalog = listed.accounts
              .filter(
                (/** @type {any} */ account) =>
                  account && typeof account.key === 'string' && account.key
              )
              .map((/** @type {any} */ account) => ({
                key: account.key,
                email: typeof account.email === 'string' ? account.email : '',
                alias:
                  typeof account.alias === 'string' && account.alias.length > 0
                    ? account.alias
                    : null,
                // The display name widens a repeated email by plan, then number
                // (UI-32oq §4.3).
                plan:
                  typeof account.plan === 'string' && account.plan.length > 0
                    ? account.plan
                    : null,
                number: Number.isInteger(account.number)
                  ? account.number
                  : null,
                status:
                  typeof account.status === 'string'
                    ? account.status
                    : 'unknown',
                windows: Array.isArray(account.windows) ? account.windows : [],
                active:
                  typeof listed.active_key === 'string' &&
                  account.key === listed.active_key
              }));
          })
          .catch(() => {
            if (generation === account_catalog_generation) {
              codex_account_catalog = null;
            }
          })
      : Promise.resolve();
  const pending = Promise.all([claude_pending, codex_pending])
    .then(() => undefined)
    .finally(() => {
      if (account_catalog_refresh === pending) {
        account_catalog_refresh = null;
      }
    });
  account_catalog_refresh = pending;
  return pending;
}

/**
 * Test seam for the same account-catalog interface used in production.
 *
 * @param {{ listClaude: () => Promise<any>, listCodex?: () => Promise<any> }} catalog
 */
export function __setWorkerAccountCatalogForTest(catalog) {
  account_catalog_generation += 1;
  worker_account_catalog = /** @type {any} */ (catalog);
  claude_account_catalog = null;
  codex_account_catalog = null;
  account_catalog_refresh = null;
}

/** Test-only wait for one account-catalog refresh. */
export async function __refreshWorkerAccountCatalogForTest() {
  await refreshWorkerAccountCatalog();
}

/** How often one workspace's account defaults may be re-read (UI-j9zk). */
const WORKSPACE_ACCOUNT_DEFAULTS_REREAD_MS = 60_000;

/**
 * The repo's DEFAULT exec accounts per workspace — the `bd kv` layer a launch
 * reads between the issue pin and the machine's active login (`scheduler.js
 * effectiveAccount`, source `workspace_default`). The waiting row's provider
 * gate resolved only the pin and the active login (UI-01wh §3.1), so a repo
 * whose default differs from the current login drew the limit chip against an
 * account no launch would have spent.
 *
 * Cached because decoration is SYNCHRONOUS while `bd kv get` is not — the same
 * split the title cache lives with, and filled the same way: the projection
 * itself triggers the read and the fill re-pushes the snapshot. A cold entry
 * ships nothing, which is exactly what "this repo declares no default" means,
 * and a value stands until a later read replaces it — the interval below rate-
 * limits re-reads rather than expiring a value, so a repo default that changes
 * under an open screen is picked up without a resubscribe.
 *
 * @type {Map<string, { values: Record<string, string>, read_at: number, in_flight: boolean }>}
 */
const workspace_account_defaults_cache = new Map();

/** The `bd kv` read, behind a seam so tests never spawn bd. */
let workspace_accounts_reader = defaultWorkspaceAccountsReader();

/** Build the production reader for the workspace account-default kv key. */
function defaultWorkspaceAccountsReader() {
  return (/** @type {string} */ root_dir) =>
    kvGetJsonAtRoot(root_dir, WORKSPACE_ACCOUNTS_KV_KEY);
}

/**
 * Synchronous cache-hit projection, which also owns the read trigger.
 *
 * The trigger sits HERE rather than on the queue subscription because both the
 * Worker channel and the monitor aggregation reach a workspace only through
 * {@link decorateQueue} (`monitor-handlers.js buildMonitorPipeline` calls it
 * for every visible workspace). A subscription-only trigger left every repo the
 * user never opened in the Worker tab permanently cold, and never re-read the
 * value under an open screen.
 *
 * @param {string} workspace_key
 * @returns {Record<string, string>}
 */
function workspaceAccountDefaultsFor(workspace_key) {
  const hit = workspace_account_defaults_cache.get(workspace_key);
  if (
    !hit ||
    (hit.in_flight !== true &&
      Date.now() - hit.read_at >= WORKSPACE_ACCOUNT_DEFAULTS_REREAD_MS)
  ) {
    // Re-entrancy is bounded: the fanout below re-enters this function, and by
    // then the entry is either in flight or freshly read, so neither branch
    // triggers a second read.
    void refreshWorkspaceAccountDefaults(workspace_key)
      .then((refreshed) => {
        if (refreshed) {
          fanout(workspace_key, queueStore().snapshot(workspace_key));
        }
      })
      .catch((err) => {
        log(
          'workspace account defaults refresh failed for %s: %o',
          workspace_key,
          err
        );
      });
  }
  return hit?.values || {};
}

/**
 * Start at most one `bd kv get` per workspace, and report whether the read ran
 * so the caller can decide to fan a fresh snapshot out.
 *
 * @param {string} workspace_key
 * @returns {Promise<boolean>}
 */
async function refreshWorkspaceAccountDefaults(workspace_key) {
  const current = workspace_account_defaults_cache.get(workspace_key);
  if (
    current?.in_flight === true ||
    (current &&
      Date.now() - current.read_at < WORKSPACE_ACCOUNT_DEFAULTS_REREAD_MS)
  ) {
    return false;
  }
  workspace_account_defaults_cache.set(workspace_key, {
    values: current?.values || {},
    read_at: current?.read_at || 0,
    in_flight: true
  });
  /** @type {Record<string, string>} */
  let values = {};
  try {
    const layer = normalizeWorkspaceAccounts(
      await workspace_accounts_reader(workspace_key)
    );
    // `unusable` is NOT "no default" — it is "nobody can read the default", and
    // `workspace-accounts.js` §5.2 keeps that distinction because it decides
    // which account's tokens a launch spends. That refusal stays the
    // scheduler's; the screen's own disposition for both states is the same
    // fail-quiet one, so the layer simply does not travel.
    values = layer.state === 'usable' ? layer.values : {};
  } catch {
    values = {};
  }
  workspace_account_defaults_cache.set(workspace_key, {
    values,
    read_at: Date.now(),
    in_flight: false
  });
  return true;
}

/**
 * Test seam for the workspace account-default kv read.
 *
 * @param {((root_dir: string) => Promise<any>)|null} reader
 */
export function __setWorkspaceAccountsReaderForTest(reader) {
  workspace_account_defaults_cache.clear();
  workspace_accounts_reader = reader || defaultWorkspaceAccountsReader();
}

/**
 * Test-only wait for one workspace account-default refresh.
 *
 * @param {string} workspace_key
 */
export async function __refreshWorkspaceAccountDefaultsForTest(workspace_key) {
  await refreshWorkspaceAccountDefaults(workspace_key);
}

/**
 * Whether each workspace queues its small follow-ups by itself, as last read;
 * null while unread or unreadable. Filled on the terms of the account defaults
 * above: the projection only reads it, starts the kv read when it is cold or
 * old, and the answer pushes a fresh snapshot.
 *
 * @type {Map<string, { value: boolean|null, read_at: number, in_flight: boolean }>}
 */
const followup_placement_cache = new Map();

/** @param {string} workspace_key */
function followupPlacementFor(workspace_key) {
  const hit = followup_placement_cache.get(workspace_key);
  if (
    !hit ||
    (!hit.in_flight &&
      Date.now() - hit.read_at >= WORKSPACE_ACCOUNT_DEFAULTS_REREAD_MS)
  ) {
    void refreshFollowupPlacement(workspace_key);
  }
  return hit?.value ?? null;
}

/** @param {string} workspace_key */
async function refreshFollowupPlacement(workspace_key) {
  const entry = {
    value: followup_placement_cache.get(workspace_key)?.value ?? null,
    read_at: 0,
    in_flight: true
  };
  followup_placement_cache.set(workspace_key, entry);
  /** @type {boolean|null} */
  let value = null;
  try {
    value = followupPlacementOf(
      await kvGetJsonAtRoot(workspace_key, SESSION_DEFAULTS_KV_KEY)
    );
  } catch (err) {
    log('follow-up placement read failed for %s: %o', workspace_key, err);
  }
  // A save that answered meanwhile knows the newer value.
  if (followup_placement_cache.get(workspace_key) === entry) {
    recordFollowupPlacement(workspace_key, value);
  }
}

/**
 * Keep the value a read or a confirmed save just answered, and push what it
 * changes.
 *
 * @param {string} workspace_key
 * @param {boolean|null} value
 */
export function recordFollowupPlacement(workspace_key, value) {
  const prior = followup_placement_cache.get(workspace_key)?.value ?? null;
  followup_placement_cache.set(workspace_key, {
    value,
    read_at: Date.now(),
    in_flight: false
  });
  if (value === prior) {
    return;
  }
  try {
    fanout(workspace_key, queueStore().snapshot(workspace_key));
  } catch (err) {
    log('follow-up placement push failed for %s: %o', workspace_key, err);
  }
}

/**
 * @typedef {Object} PublicAdmissionBlocker
 * @property {string} id
 * @property {string|null} rig
 * @property {string} status
 */
/**
 * @typedef {Object} PublicAdmission
 * @property {string} reason
 * @property {number} at
 * @property {true} [stale]
 * @property {PublicAdmissionBlocker[]} [blockers]
 * @property {{ runner: string, kind: 'outage'|'usage_limit', account: string|null, unresolved: boolean }} [gate]
 * @property {import('../worker/queue-store.js').PriorWindowAdmission} [window]
 */

/**
 * The connection's own workspace. Still the answer for the SUBSCRIPTION
 * handlers: a `worker-queue` / `session-log` subscription is connection-scoped
 * by design (UI-qrfo §5 「구독 채널은 건드리지 않는다」), and the monitor reads a
 * separate server-global aggregation rather than opening one per repo.
 *
 * @param {WebSocket} ws
 * @returns {string}
 */
function workspaceKeyOf(ws) {
  return getConnWorkspace(ws)?.root_dir || '';
}

/**
 * The workspace a MUTATION targets (UI-qrfo §5): the optional `payload.root_dir`
 * when the request names one, this connection's workspace otherwise.
 *
 * Replies `bad_request` and returns `null` when the named directory is not in
 * the registry allow list — path injection must not be able to reach a repo
 * nobody registered (§10).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @returns {string|null}
 */
function mutationWorkspaceOf(ws, req) {
  const key = targetWorkspaceOf(ws, req.payload);
  if (key === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.root_dir must be an absolute path in the available workspace list'
        )
      )
    );
    return null;
  }
  const p = /** @type {any} */ (req.payload);
  const automatic =
    p?.auto_position === true &&
    [
      'worker-queue-place',
      'worker-queue-place-bundle',
      'worker-queue-replan'
    ].includes(req.type);
  if (p?.queue_actions === 1 && !automatic) {
    const store = queueStore();
    const queue = store.snapshot(key);
    const keys = actionKeys(queue, req.type, p);
    if (
      !keys.length ||
      !store.actionRevisionMatches(key, revisionOf(p), keys)
    ) {
      ws.send(
        JSON.stringify(
          makeOk(req, {
            applied: false,
            conflict: true,
            reason: 'selection_changed',
            bead_id: p.bead_id,
            attempt_id: p.attempt_id,
            queue: decorateQueue(key, queue)
          })
        )
      );
      return null;
    }
    // Pass the checked revision to synchronous legacy operations. Placement
    // and direct merge repeat the scoped check after their last async read.
    p.expected_revision = queue.revision;
  }
  return key;
}

/**
 * @param {string} key
 * @returns {Set<KeyedSubscriber>}
 */
function subscribersFor(key) {
  let set = SUBSCRIBERS.get(key);
  if (!set) {
    set = new Set();
    SUBSCRIBERS.set(key, set);
  }
  return set;
}

/**
 * How many clients are currently subscribed to a workspace's worker queue. The
 * PR poller gates every `gh` query on this (worker-phase2 §4): nobody watching
 * ⇒ nothing to refresh ⇒ no queries.
 *
 * @param {string} workspace_key
 * @returns {number}
 */
export function workerQueueSubscriberCount(workspace_key) {
  const set = SUBSCRIBERS.get(workspace_key);
  return set ? set.size : 0;
}

/**
 * How many clients are subscribed to ANY workspace's worker queue. The runnable
 * cache's scan gate reads this alongside the monitor subscriber count
 * (UI-0a2m): a worker-tab-only viewer renders the `session_active` lane too, so
 * "somebody is watching" must include them or the scan never runs for that
 * viewer.
 */
export function workerQueueSubscriberTotal() {
  let total = 0;
  for (const set of SUBSCRIBERS.values()) {
    total += set.size;
  }
  return total;
}

/**
 * The workspace keys with at least one worker-queue subscriber (UI-0a2m). The
 * periodic runnable refresh walks these IN ADDITION to the monitor-visible
 * roots: a repo hidden from the monitor still renders its own worker tab, and
 * its session lane must not freeze at the subscribe-time scan.
 */
export function workerQueueSubscribedWorkspaces() {
  /** @type {string[]} */
  const out = [];
  for (const [key, set] of SUBSCRIBERS) {
    if (set.size > 0) {
      out.push(key);
    }
  }
  return out;
}

/**
 * Bound one GitHub PR record to fields the Worker UI actually renders.
 *
 * @param {any} value
 */
function publicDiscardPr(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return {
    number: Number.isFinite(value.number) ? value.number : null,
    url: typeof value.url === 'string' ? value.url : null,
    state: typeof value.state === 'string' ? value.state : null,
    head_ref: typeof value.head_ref === 'string' ? value.head_ref : null,
    head_sha: typeof value.head_sha === 'string' ? value.head_sha : null,
    base_ref: typeof value.base_ref === 'string' ? value.base_ref : null,
    merged_sha: typeof value.merged_sha === 'string' ? value.merged_sha : null
  };
}

/**
 * @param {unknown} value
 * @returns {Record<string, PublicAdmission>}
 */
function publicAdmissions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  /** @type {Record<string, PublicAdmission>} */
  const projected = {};
  for (const [bead_id, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      continue;
    }
    const admission = /** @type {Record<string, unknown>} */ (raw);
    const window = admission.window;
    const window_proto =
      window && typeof window === 'object'
        ? Object.getPrototypeOf(window)
        : undefined;
    projected[bead_id] = {
      reason:
        typeof admission.reason === 'string' ? admission.reason : 'unknown',
      at: Number.isFinite(admission.at)
        ? /** @type {number} */ (admission.at)
        : 0,
      ...(admission.stale === true ? { stale: true } : {}),
      // Store-validated blockers contain no server-only authority fields.
      ...(Array.isArray(admission.blockers)
        ? {
            blockers: /** @type {PublicAdmissionBlocker[]} */ (
              admission.blockers
            )
          }
        : {}),
      ...(admission.gate &&
      typeof admission.gate === 'object' &&
      !Array.isArray(admission.gate)
        ? {
            gate: /** @type {PublicAdmission['gate']} */ (admission.gate)
          }
        : {}),
      ...(admission.reason === 'prior_window_active' &&
      (window_proto === Object.prototype || window_proto === null)
        ? { window: /** @type {PublicAdmission['window']} */ (window) }
        : {})
    };
  }
  return projected;
}

/**
 * Project the hub close wait receipt the discard card reads (UI-ypmqt): only the
 * stage and its fixed deadline, null for an absent or unknown stage.
 *
 * @param {any} value
 * @returns {{ stage: 'runner_stopping'|'window_closing', started_at: number|null, deadline_at: number|null }|null}
 */
function publicHubCloseWait(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    (value.stage !== 'runner_stopping' && value.stage !== 'window_closing')
  ) {
    return null;
  }
  return {
    stage: value.stage,
    started_at: Number.isFinite(value.started_at) ? value.started_at : null,
    deadline_at: Number.isFinite(value.deadline_at) ? value.deadline_at : null
  };
}

/**
 * Project only active discard progress. The durable operation also contains
 * source paths, Bead snapshots, session ids, and process identity that are
 * controller evidence, not a websocket contract. The verified archive path is
 * intentionally retained for this local UI as required by spec §9.3.
 *
 * @param {unknown} value
 */
function publicDiscardOperations(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  /** @type {Record<string, any>} */
  const projected = {};
  for (const [operation_id, raw] of Object.entries(value)) {
    const operation = /** @type {any} */ (raw);
    if (
      !operation ||
      typeof operation !== 'object' ||
      !discardOperationActive(operation)
    ) {
      continue;
    }
    projected[operation_id] = {
      operation_id,
      ...(operation.kind === 'stale_work_backup_fresh'
        ? { kind: 'stale_work_backup_fresh' }
        : {}),
      bead_id: typeof operation.bead_id === 'string' ? operation.bead_id : null,
      attempt_id:
        typeof operation.attempt_id === 'string' ? operation.attempt_id : null,
      requested_at: Number.isFinite(operation.requested_at)
        ? operation.requested_at
        : null,
      mode: typeof operation.mode === 'string' ? operation.mode : null,
      phase: typeof operation.phase === 'string' ? operation.phase : null,
      backup:
        operation.backup && typeof operation.backup === 'object'
          ? {
              path:
                typeof operation.backup.path === 'string'
                  ? operation.backup.path
                  : null,
              manifest_sha256:
                typeof operation.backup.manifest_sha256 === 'string'
                  ? operation.backup.manifest_sha256
                  : null,
              verified_at: Number.isFinite(operation.backup.verified_at)
                ? operation.backup.verified_at
                : null
            }
          : null,
      original_pr: publicDiscardPr(operation.original_pr),
      revert_pr: publicDiscardPr(operation.revert_pr),
      hub_close_wait: publicHubCloseWait(operation.receipts?.hub_close_wait),
      last_error:
        typeof operation.last_error === 'string' ? operation.last_error : null
    };
  }
  return projected;
}

/**
 * Overlay the EXTERNAL PR rows onto a queue snapshot's `pr_wait` (UI-7agi §2).
 *
 * A bead a normal session delivered a PR for is `resolved` with a
 * `metadata.pr_url` and no attempt at all, so the durable lane never held it.
 * Synthesizing the row HERE — on the wire, never in `queue.json` — is what lets
 * the existing observation/activity/title decorations and the whole client-side
 * lane render it with no second code path. A synthetic attempt in the durable
 * queue would have been the alternative, and it would have made the worker's own
 * records claim it ran something it never ran.
 *
 * A bead the worker itself put in `pr_wait` is left alone: the durable attempt
 * is the more specific record, so the overlay yields to it. A bead the durable
 * `done` lane holds is excluded for the same reason (UI-m6bg §overlay): the
 * registry is only as fresh as the last scan, and in that window a bead just
 * moved to done would otherwise be drawn in the PR-wait lane at the same time.
 *
 * Each overlay row also carries `wt_present` (UI-w0hi §3): whether the
 * delivering session's worktree is still there, which decides whether the
 * conflict-resolution click has anywhere to run. Durable rows carry nothing new
 * — their own attempt already answers it.
 *
 * THREE sources feed a row, in order (UI-17mj §2.1): durable `pr_wait`, the
 * registry, and finally `queue.merge_queue`. The third exists because the scan
 * that fills the registry EXCLUDES a bead the worker is currently running
 * (`externalProtectedBeadIds`, UI-b8n8) — so a conflict-resolution session,
 * which is only ever dispatched from the queue's own authority, drops the bead
 * out of the registry for as long as it runs, and the row used to vanish from
 * the lane mid-resolution while a worker-owned row would merely have gained a
 * badge. The queue item is the evidence that survives that window: it is
 * cleared on resolution, merge or cancel, by which time the next scan has
 * refilled the registry, so the row never blinks. The exclusion itself is
 * untouched — UI-b8n8's guard against re-adopting a running bead still holds.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, unknown>}
 */
export function withExternalPrWait(workspace_key, queue) {
  /** @type {import('../worker/external-pr.js').ExternalPrRow[]} */
  let rows = [];
  try {
    rows = getWorkerRuntime().externalPrs.list(workspace_key);
  } catch {
    rows = [];
  }
  const overlaid = overlayExternalPrWait(queue, rows);
  if (overlaid === queue) {
    return queue;
  }
  const lane = Array.isArray(queue.pr_wait)
    ? /** @type {any[]} */ (queue.pr_wait)
    : [];
  const overlay = /** @type {any[]} */ (overlaid.pr_wait)
    .slice(lane.length)
    .map((row) => ({
      ...row,
      wt_present: externalWorktreePresent(workspace_key, row.bead_id)
    }));
  return { ...overlaid, pr_wait: [...lane, ...overlay] };
}

/**
 * Hide the PR 대기 rows whose Bead bd reads `deferred` (UI-0d9i §3.4). The row,
 * its cleanup state and its shelf record all stay in the queue — only the wire
 * leaves it out, so a revival brings the same row back. The status is the last
 * scan's (or a defer/revive readback's); an unknown status hides nothing
 * (fail-quiet).
 *
 * @param {string} workspace_key
 * @param {any[]} rows
 * @returns {any[]}
 */
function withoutDeferredPrWait(workspace_key, rows) {
  /** @type {(bead_id: string) => string|null} */
  let statusOf;
  try {
    const store = getWorkerRuntime().externalPrs;
    if (typeof store?.statusOf !== 'function') {
      return rows;
    }
    statusOf = (bead_id) => store.statusOf(workspace_key, bead_id);
  } catch {
    return rows;
  }
  const kept = rows.filter(
    (row) => !(row && statusOf(row.bead_id) === 'deferred')
  );
  return kept.length === rows.length ? rows : kept;
}

/**
 * The `wt_present` probe every synthesized external row carries (UI-w0hi §3).
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @returns {boolean}
 */
function externalWorktreePresent(workspace_key, bead_id) {
  try {
    return workerWorktreeExists(workspace_key, bead_id);
  } catch {
    // Fail-quiet, like every other decoration here: an unreadable repo renders
    // a disabled button with a reason, never a guessed `true`.
    return false;
  }
}

/**
 * The receipt warning a bead's latest checked attempt recorded (UI-bu6d §7).
 *
 * DURABLE ROWS ONLY since UI-17mj §2.3: an external row has no attempt of its
 * own, and the one it may acquire — a conflict-resolution session — leaves a
 * terminal `receipt_check` behind that outlives the metadata fix it complained
 * about. {@link externalReceiptWarningFor} reads the scan's current observation
 * for those rows instead.
 *
 * FAIL-QUIET by convention: an attempt with no `receipt_check` — a legacy
 * record, an attempt whose bd read failed — summarizes to null and the row
 * shows nothing. This projection creates no authority; the gate's own re-check
 * does.
 *
 * @param {Record<string, unknown>} queue
 * @param {string} bead_id
 * @returns {ReturnType<typeof summarizeReceiptCheck>}
 */
function receiptWarningFor(queue, bead_id) {
  const attempts =
    queue.attempts && typeof queue.attempts === 'object'
      ? Object.values(/** @type {Record<string, any>} */ (queue.attempts))
      : [];
  /** @type {{ at: number, check: Record<string, unknown> }|null} */
  let best = null;
  for (const attempt of attempts) {
    if (
      !attempt ||
      attempt.bead_id !== bead_id ||
      // The warning describes the IMPLEMENTATION receipt (UI-hk74 §7).
      !isImplementationAttempt(attempt) ||
      !attempt.receipt_check ||
      typeof attempt.receipt_check !== 'object'
    ) {
      continue;
    }
    const at =
      typeof attempt.receipt_check.checked_at === 'number'
        ? attempt.receipt_check.checked_at
        : 0;
    if (!best || at >= best.at) {
      best = { at, check: attempt.receipt_check };
    }
  }
  return best
    ? summarizeReceiptCheck(
        /** @type {import('../worker/receipt-check.js').ReceiptCheckResult} */ (
          best.check
        )
      )
    : null;
}

/**
 * The receipt warning the EXTERNAL registry row carries (UI-17mj §2.3).
 *
 * An external bead never ran under the worker, so the attempt record
 * {@link receiptWarningFor} reads is either absent or — after a
 * conflict-resolution session — a stale verdict that survives the metadata fix
 * it reported. The scan re-observes the row's receipts on every tick, so the
 * registry value is the one that changes back to clean when the metadata does.
 *
 * Null whenever the registry has nothing to say: a row synthesized from the
 * merge queue alone (§2.1) is external but unscanned, and fail-quiet means no
 * badge rather than a resurrected attempt verdict.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @returns {ReturnType<typeof summarizeReceiptCheck>}
 */
function externalReceiptWarningFor(workspace_key, bead_id) {
  /** @type {import('../worker/external-pr.js').ExternalPrRow|null} */
  let row = null;
  try {
    row = getWorkerRuntime().externalPrs.get(workspace_key, bead_id);
  } catch {
    row = null;
  }
  return row && row.receipt_check
    ? summarizeReceiptCheck(row.receipt_check)
    : null;
}

/**
 * What the card of a PR that waits for the user's merge decision says beside
 * its gate (UI-yvny §3); nothing for a PR that does not wait. Its own shelf
 * says so, and before that the observation does, because a shelf can fail to be
 * written. A person's own shelf and a merge a person asked for are other states.
 *
 * @param {import('../worker/queue-store.js').Queue} queue
 * @param {string} bead_id
 * @param {import('../worker/pr-observations.js').PrObservationEntry|null} record
 * @returns {{ merge_decision?: { reason: string|null, last_failure: string|null } }}
 */
function mergeDecisionWaitOf(queue, bead_id, record) {
  const pr = record?.pr ?? null;
  const shelf = queue.merge_shelved?.[bead_id];
  const waits = shelf
    ? shelf.source === 'merge_decision'
    : record?.merge_decision?.pending === true &&
      !mergeRequestAlive(queue, bead_id, pr?.url);
  return waits && (pr === null || pr.state === 'OPEN')
    ? {
        merge_decision: {
          reason: record?.merge_decision?.reason ?? null,
          last_failure: lastMergeFailure(
            queue.force_requests,
            bead_id,
            pr?.number ?? null
          )
        }
      }
    : {};
}

/**
 * Project the PR observation cache onto the beads currently in `pr_wait`, each
 * with its evaluated merge gate (worker-phase2 §4/§5).
 *
 * A PURE READ — it queries nothing and mutates nothing. The poller is the only
 * writer; this is what puts its findings on the wire, riding the existing
 * `worker-queue-snapshot` push rather than a new message type. A bead the
 * poller has not reached yet simply has no entry, and the gate reports that as
 * "관측 대기" (disabled), never as a passing signal.
 *
 * `receipt_check` has TWO sources (UI-17mj §2.3), chosen per row: an external
 * row reports the scan's current observation, a durable one its implementation
 * attempt's record. Same field on the wire, so the client keeps one badge.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @param {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null }} verify_policy
 * @returns {Record<string, unknown>}
 */
function prObservationsFor(workspace_key, queue, verify_policy) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const lane = Array.isArray(queue.pr_wait)
    ? /** @type {any[]} */ (queue.pr_wait)
    : [];
  if (lane.length === 0) {
    return out;
  }
  /** @type {Record<string, any>} */
  let observed = {};
  try {
    observed = getWorkerRuntime().prObservations.snapshot(workspace_key, true);
  } catch {
    observed = {};
  }
  for (const entry of lane) {
    const bead_id = entry && entry.bead_id;
    if (typeof bead_id !== 'string' || bead_id.length === 0) {
      continue;
    }
    let record = observed[bead_id] || null;
    // A [보관 해제] the last observation could not know of (UI-yvny §3).
    if (
      record?.merge_decision?.pending &&
      samePullRequest(
        /** @type {any} */ (queue).merge_released?.[bead_id]?.pr_url,
        record.pr?.url
      )
    ) {
      record = { ...record, merge_decision: NO_DECISION_PENDING };
    }
    out[bead_id] = {
      ...mergeDecisionWaitOf(/** @type {any} */ (queue), bead_id, record),
      pr: record ? record.pr : null,
      verify: record ? record.verify : null,
      error: record ? record.error : null,
      ...(record?.failure_class ? { failure_class: record.failure_class } : {}),
      observed_at: record ? record.observed_at : null,
      ...(record?.pr?.state === 'OPEN'
        ? {
            implementation_review: record.implementation_review || 'pending',
            shared_review: record.shared_review ?? null
          }
        : {}),
      ...(record?.review_action ? { review_action: record.review_action } : {}),
      ...(record?.verification_base_sha
        ? { verification_base_sha: record.verification_base_sha }
        : {}),
      // The pinned foreign target this PR was observed through (UI-k467):
      // the card's `머지 ↗ <repo>` label and handoff badge read it.
      ...(record && record.foreign ? { foreign: record.foreign } : {}),
      gate: evaluateMergeGate(record, {
        review_receipt_state: observedReviewReceiptState(record),
        verify_receipt_state: repoOpsVerifyReceiptState(
          observationVerifyPolicy(record, verify_policy),
          record?.verify || null
        ),
        // A pure read of cached observations creates no authority (UI-bu6d §4):
        // the receipt verdict comes from the click path's live re-check, and
        // this projection only CARRIES the recorded warning below.
        receipt_state: { state: 'undecidable', codes: [] }
      }),
      receipt_check:
        entry.external === true
          ? externalReceiptWarningFor(workspace_key, bead_id)
          : receiptWarningFor(queue, bead_id)
    };
  }
  return out;
}

/**
 * Project what the server is DOING to each `pr_wait` bead right now
 * (UI-raqh §3/§4): the poller's collapsed activity and the merge's current
 * step. A PURE read of the shared activity cache — the poller and the PR
 * actions are the only writers — riding the existing snapshot push exactly
 * like {@link prObservationsFor}.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @param {Record<string, any>} observations
 * @param {unknown} repo_operations
 * @param {string|null} repo_id
 * @param {string|null} base_sha
 * @returns {Record<string, unknown>}
 */
function prActivityFor(
  workspace_key,
  queue,
  observations,
  repo_operations,
  repo_id,
  base_sha
) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const lane = Array.isArray(queue.pr_wait)
    ? /** @type {any[]} */ (queue.pr_wait)
    : [];
  if (lane.length === 0) {
    return out;
  }
  /** @type {Record<string, any>} */
  let active = {};
  try {
    active = getWorkerRuntime().activityStore.snapshot(workspace_key);
  } catch {
    active = {};
  }
  for (const entry of lane) {
    const bead_id = entry && entry.bead_id;
    if (typeof bead_id !== 'string' || bead_id.length === 0) {
      continue;
    }
    const record = active[bead_id];
    const observed = observations[bead_id];
    const verification = currentPrVerification(
      repo_operations,
      bead_id,
      entry.pr_url && entry.pr_url !== observed?.pr?.url ? null : observed,
      observed?.foreign ? observed.foreign.path : repo_id,
      observed?.foreign
        ? observed.foreign.base_sha
        : base_sha || observed?.verification_base_sha
    );
    if (record || verification) {
      out[bead_id] = { ...record, ...(verification ? { verification } : {}) };
    }
  }
  return out;
}

/**
 * Runtimes whose REVISE-parking store already has its fill callback wired.
 * Same lazily-built-singleton problem the title cache has: wiring at module
 * load would bind to an instance a test later throws away.
 *
 * @type {WeakSet<object>}
 */
const REVISE_FILL_WIRED = new WeakSet();

/**
 * Project which waiting-lane beads are parked at
 * `awaiting_user=spec_review_stale:revise` (UI-hs11 §3.1), so the row can
 * offer the two disposition buttons.
 *
 * ADVISORY, and PARTIAL like {@link beadTitlesFor}: the third condition of the
 * judgment is a `bd show`, which cannot run inside this synchronous
 * decoration, so only cached observations travel and a miss is delivered by
 * the fanout the fill callback triggers. Every click re-runs the WHOLE
 * judgment server-side before acting.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, unknown>}
 */
function reviseParkedFor(workspace_key, queue) {
  /** @type {ReturnType<typeof import('../worker/revise-parked.js').createReviseParkedStore>|null} */
  let store = null;
  try {
    store = getWorkerRuntime().reviseParked;
  } catch {
    store = null;
  }
  if (!store) {
    return {};
  }
  if (!REVISE_FILL_WIRED.has(store)) {
    REVISE_FILL_WIRED.add(store);
    store.setOnFilled((workspace) => {
      try {
        fanout(workspace, queueStore().snapshot(workspace));
      } catch (err) {
        log('revise-parked fill fanout failed for %s: %o', workspace, err);
      }
    });
  }
  try {
    return store.observeFor(workspace_key, queue);
  } catch (err) {
    log('revise-parked observation failed for %s: %o', workspace_key, err);
    return {};
  }
}

/**
 * Worker runtimes whose title cache already has its fill callback wired. The
 * runtime is a lazily-built singleton that tests reset, so the wiring cannot
 * happen at module load — it would bind to an instance that is later thrown
 * away, and the refill fanout would silently stop happening.
 *
 * @type {WeakSet<object>}
 */
const TITLE_FILL_WIRED = new WeakSet();

/**
 * Titles for every bead the lanes render (UI-12k6). Ready/Blocked beads reach
 * the client through their own live subscription; `queue`/`pr_wait`/`done`
 * beads do not, so without this decoration the client has no title for them
 * and prints the bead id.
 *
 * PARTIAL BY DESIGN: only cache hits travel. The decoration is synchronous, so
 * a miss is omitted here, queued for an async `bd show`, and delivered by the
 * fanout the fill callback triggers — never by blocking this snapshot.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, string>}
 */
function beadTitlesFor(workspace_key, queue) {
  return beadDecorationFor(workspace_key, queue, 'titlesFor');
}

/**
 * The 생성·수정 시각 of every bead the lanes render (UI-d7pw §4.3). Rides the SAME
 * cache and the same `bd show` as {@link beadTitlesFor} — no extra process per
 * bead — and carries the same partiality: a cache miss is omitted here and
 * arrives on the snapshot the fill callback triggers.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, { created_at: number|string|null, updated_at: number|string|null }>}
 */
function beadTimesFor(workspace_key, queue) {
  return beadDecorationFor(workspace_key, queue, 'timesFor');
}

/**
 * @typedef {{ events: import('../worker/bead-timeline.js').TimelineEvent[], log_path: string|null, log_expired: boolean, log_unreadable?: boolean, hub_stop_reason?: string, recovery_launches?: string } & Partial<import('../worker/failure-incident-lines.js').FailureIncidents>} BeadTileTimeline
 */

/**
 * How many timeline lines the failure popover / parked tile show
 * (record-timeline-retention §9). The tile answers "무엇이 이 시도를 끝냈나",
 * not "이 bead의 전체 이력" — that question belongs to the issue detail page's
 * 섹션, which fetches the whole thing on its own.
 *
 * @type {number}
 */
const TILE_TIMELINE_LIMIT = 5;

/**
 * Attempt statuses whose tile carries the failure/park projection
 * (`running-grid.js`). Only those beads get timeline material on the snapshot:
 * the popover is the only tile surface that shows it, and probing a log path
 * for every bead in the queue would spend syscalls on cards that never ask.
 *
 * @type {Set<string>}
 */
const TIMELINE_TILE_STATUSES = new Set(['failed', 'orphaned', 'parked']);

/**
 * The §9 tile material of every bead whose card shows a failure or a park: the
 * last few history lines plus the log the attempt left behind.
 *
 * Carried on the SNAPSHOT rather than fetched by the tile, because ADR 14 makes
 * `buildLanes` the single assembler — a renderer that fetched its own rows
 * would be a second assembly path for the same card. It is a decoration like
 * `bead_titles`: non-persisted, partial, and fail-quiet. A bead with no events
 * and no readable log is OMITTED entirely rather than shipped as an empty
 * shell, so the client's own emptiness check is `key in map`.
 *
 * `log_expired` is the §4 read-resolution order's `expired` outcome — the
 * retention policy deleted the transcript — which is a different answer from
 * "this attempt recorded no path", and the tile says so with 만료됨.
 * `log_unreadable` is its `unreadable` outcome, and it is a THIRD answer: the
 * ladder hit a storage fault instead of an absence, so the tile must not say a
 * deletion happened that never did.
 *
 * Exported for the §9 transport test, which fixes the omission rules; the
 * snapshot builder is its only production caller.
 *
 * A failed or orphaned attempt's bead also carries `incidents` — the 경위 of
 * the failed tile, grouped and picked by {@link failureIncidentLines} — plus
 * the failure incident's `failure_operation` facts and `failure_recovery`
 * words when its records hold them. Such a bead is never omitted: its 경위
 * always has at least the failure line. The attempt is the one the failed
 * tile shows — the bead's latest implementation attempt
 * ({@link latestImplementationAttempts}), the same rule the card uses — so the
 * 경위 and the card can never describe two different runs. A failure's facts
 * missing from its history are read off `repo_operations`, the stored repo
 * operation records (not the trimmed card projection).
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @param {Record<string, any>|null} [repo_operations]
 * @returns {Record<string, BeadTileTimeline>}
 */
export function beadTimelinesFor(workspace_key, queue, repo_operations = null) {
  const attempts = /** @type {Record<string, any>} */ (queue.attempts || {});
  /** @type {Map<string, any>} */
  const newest_by_bead = new Map();
  for (const [bead_id, attempt] of latestImplementationAttempts(attempts)) {
    if (
      bead_id.length > 0 &&
      attempt.status !== 'parked' &&
      TIMELINE_TILE_STATUSES.has(attempt.status)
    ) {
      newest_by_bead.set(bead_id, attempt);
    }
  }
  for (const attempt of Object.values(attempts)) {
    if (
      !attempt ||
      typeof attempt.bead_id !== 'string' ||
      attempt.bead_id.length === 0 ||
      attempt.status !== 'parked' ||
      newest_by_bead.get(attempt.bead_id)?.status === 'failed' ||
      newest_by_bead.get(attempt.bead_id)?.status === 'orphaned'
    ) {
      continue;
    }
    const prior = newest_by_bead.get(attempt.bead_id);
    const at =
      typeof attempt.finished_at === 'number' ? attempt.finished_at : 0;
    const prior_at =
      prior && typeof prior.finished_at === 'number' ? prior.finished_at : -1;
    if (!prior || at >= prior_at) {
      newest_by_bead.set(attempt.bead_id, attempt);
    }
  }

  /** @type {Record<string, BeadTileTimeline>} */
  const out = {};
  for (const [bead_id, attempt] of newest_by_bead) {
    const history = readBeadTimeline(workspace_key, bead_id);
    const events = history.slice(-TILE_TIMELINE_LIMIT);
    // A failed tile's 경위 is grouped by incident from the WHOLE history
    // (UI-lx9o §4.2), so the failure line survives any number of later
    // events; a parked tile keeps the five-line block alone.
    const incidents =
      attempt.status === 'parked'
        ? null
        : failureIncidentLines(history, attempt, repo_operations);
    /** @type {import('../worker/session-log.js').SessionLogLocation} */
    let located;
    try {
      located = resolveSessionLogRead({
        workspace: workspace_key,
        attempt_id: String(attempt.attempt_id || ''),
        bead_id,
        log_path: typeof attempt.log_path === 'string' ? attempt.log_path : null
      });
    } catch {
      // A ladder that threw did not observe an absence either.
      located = { status: 'unreadable', path: '', gzipped: false };
    }
    // A record that never stored a path AND resolved to nothing is a failure
    // that ran no session at all — there is no log fact to report, expired or
    // otherwise, so the row is simply absent.
    const stored =
      typeof attempt.log_path === 'string' && attempt.log_path.length > 0
        ? attempt.log_path
        : null;
    const log_expired = located.status === 'expired' && stored !== null;
    const log_unreadable = located.status === 'unreadable';
    const log_path = located.status === 'ok' ? located.path : null;
    if (
      incidents === null &&
      events.length === 0 &&
      log_path === null &&
      !log_expired &&
      !log_unreadable
    ) {
      continue;
    }
    const started_after_finish =
      typeof attempt.started_at === 'number' &&
      typeof attempt.finished_at === 'number' &&
      attempt.started_at > attempt.finished_at;
    const hub_stop_reason =
      !started_after_finish &&
      attempt.transport === 'hub' &&
      attempt.exec !== 'session' &&
      ['session_failed:no_result', 'session_ended_unresolved'].includes(
        attempt.cause
      )
        ? readHubRecord(
            hubAttemptDirectory(workspace_key, attempt.attempt_id),
            'stop.json',
            attempt.attempt_id
          )?.reason
        : null;
    const counts = new Map();
    const recorded = new Set();
    for (const event of history) {
      if (
        event.kind !== 'dispatched' ||
        !event.attempt_id ||
        recorded.has(event.attempt_id)
      ) {
        continue;
      }
      const label =
        event.detail === 'auto_retry'
          ? '자동 재시도'
          : event.detail === 'auto_recovery'
            ? '자동 복구'
            : event.detail === 'manual_resume'
              ? '수동 작업 재개'
              : null;
      if (label) {
        recorded.add(event.attempt_id);
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    out[bead_id] = {
      events,
      ...(hub_stop_reason === 'no_result' ? { hub_stop_reason } : {}),
      ...(counts.size
        ? {
            recovery_launches: Array.from(
              counts,
              ([label, count]) => `${label} ${count}회`
            ).join(' · ')
          }
        : {}),
      log_path,
      log_expired,
      ...(log_unreadable ? { log_unreadable: true } : {}),
      ...(incidents ?? {})
    };
  }
  return out;
}

/**
 * Normalized labels for every bead the lanes render. This is deliberately a
 * partial projection: missing entries are unknown, never an inferred empty
 * label array, because waiting rows can be outside the live issue subscription.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, string[]>}
 */
function beadLabelsFor(workspace_key, queue) {
  return beadDecorationFor(workspace_key, queue, 'labelsFor');
}

/**
 * The `blocks` edges among a serial lane's members plus one incoming bead —
 * the authoritative ordering input a lane mutation must apply (UI-04vo §3).
 * Edges naming a bead outside that set carry no in-lane ordering signal.
 *
 * Exported for `worker/queue-place.js`, which runs the shared place body.
 * `bead_id` is one incoming bead, or the whole group a plan placement adds.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue - Normalized queue snapshot.
 * @param {unknown} lane
 * @param {string|string[]} bead_id
 * @returns {{ blocker: string, blockee: string }[]}
 */
export function laneBlocksEdges(workspace_key, queue, lane, bead_id) {
  if (typeof lane !== 'string' || !/^s[1-5]$/.test(lane)) {
    return [];
  }
  const entries = (
    Array.isArray(queue.serial_lanes) ? queue.serial_lanes : []
  ).find((/** @type {any} */ entry_lane) => entry_lane?.id === lane)?.entries;
  const members = new Set(
    (Array.isArray(entries) ? entries : []).map(
      (/** @type {any} */ entry) => entry.bead_id
    )
  );
  for (const incoming of Array.isArray(bead_id) ? bead_id : [bead_id]) {
    members.add(incoming);
  }
  const blocked_by = beadBlockedByFor(workspace_key, {
    queue: [...members].map((id) => ({ bead_id: id }))
  });
  /** @type {{ blocker: string, blockee: string }[]} */
  const edges = [];
  for (const blockee of members) {
    for (const blocker of blocked_by[blockee] || []) {
      if (members.has(blocker)) {
        edges.push({ blocker, blockee });
      }
    }
  }
  return edges;
}

/**
 * Recalibrate one serial lane after `dep-add` changes its blocks graph
 * (UI-2gi1 §6.5). Both beads must already belong to the same lane in this
 * workspace. The ordinary placement edge source remains authoritative; the
 * newly committed edge is added only when its readback has not reached that
 * partial cache yet.
 *
 * A matching lane always fans out, including no-order-change and cycle cases,
 * because the non-persisted `lane_states` projection may still have changed.
 *
 * @param {string} workspace_key
 * @param {string} blockee
 * @param {string} blocker
 * @param {unknown} readback
 * @returns {{ matched: boolean, lane: string|null, changed: boolean, cycle: boolean }}
 */
export function recalibrateSerialLaneAfterDepAdd(
  workspace_key,
  blockee,
  blocker,
  readback
) {
  if (workspace_key.length === 0) {
    return { matched: false, lane: null, changed: false, cycle: false };
  }
  try {
    getWorkerRuntime().titleCache.refreshFromIssue(workspace_key, readback);
  } catch (err) {
    log(
      'dependency readback cache refresh failed for %s: %o',
      workspace_key,
      err
    );
  }
  const queue = queueStore().snapshot(workspace_key);
  const lanes = Array.isArray(queue.serial_lanes) ? queue.serial_lanes : [];
  const lane = lanes.find((candidate) => {
    if (!candidate || !Array.isArray(candidate.entries)) {
      return false;
    }
    const members = new Set(
      candidate.entries.map((entry) => entry && entry.bead_id)
    );
    return members.has(blockee) && members.has(blocker);
  });
  if (!lane || typeof lane.id !== 'string') {
    return { matched: false, lane: null, changed: false, cycle: false };
  }
  const blocks_edges = laneBlocksEdges(workspace_key, queue, lane.id, blockee);
  if (
    !blocks_edges.some(
      (edge) => edge.blocker === blocker && edge.blockee === blockee
    )
  ) {
    blocks_edges.push({ blocker, blockee });
  }
  const result = queueStore().recalibrateSerialLane(workspace_key, {
    lane: lane.id,
    blocks_edges
  });
  fanout(workspace_key, result.queue);
  return {
    matched: true,
    lane: lane.id,
    changed: result.changed,
    cycle: result.cycle
  };
}

/**
 * Direct `blocks` blocker ids for every bead the lanes render (UI-04vo §3).
 * Partial like labels: an absent key is unknown, never "no blockers".
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, string[]>}
 */
function beadBlockedByFor(workspace_key, queue) {
  return beadDecorationFor(workspace_key, queue, 'blockedByFor');
}

/** Whether {@link wireForeignBlockerFanout} has already registered. */
let foreign_blocker_fanout_wired = false;

/**
 * Re-push the snapshot of every workspace whose blocked-by projection was
 * WAITING on a cross-rig lookup (UI-u6zf §3.3·§3.4).
 *
 * The requester set is the whole point: the workspace that asked is the one
 * holding the blocked bead, never the rig that owns the blocker. Waking the
 * owner instead re-pushes a snapshot nothing changed in and leaves the stale
 * chip standing exactly where the user is looking. Wired lazily for the same
 * reason the title cache's fill is — at module load `fanout` has no runtime to
 * read a snapshot from.
 */
function wireForeignBlockerFanout() {
  if (foreign_blocker_fanout_wired) {
    return;
  }
  foreign_blocker_fanout_wired = true;
  onForeignBlockerResolved((requesters) => {
    for (const workspace of requesters) {
      try {
        fanout(workspace, queueStore().snapshot(workspace));
      } catch (err) {
        log('foreign blocker fill fanout failed for %s: %o', workspace, err);
      }
    }
  });
}

/**
 * The blocked-by projection with CLOSED foreign blockers removed, plus the
 * owning workspace of each survivor (UI-u6zf §3.2·§4).
 *
 * Applied HERE rather than in a consumer because the previous arrangement —
 * cleanup as monitor post-processing — silently stopped covering the Worker tab
 * the moment that tab grew its own blocked chip.
 *
 * @param {string} workspace_key
 * @param {Record<string, string[]>} bead_blocked_by
 * @returns {{ bead_blocked_by: Record<string, string[]>, blocker_workspaces: Record<string, string>|null }}
 */
function cleanForeignBlockers(workspace_key, bead_blocked_by) {
  wireForeignBlockerFanout();
  /** @type {Record<string, any>} */
  const projected = { bead_blocked_by };
  try {
    applyForeignBlockerCleanup(projected, workspace_key);
  } catch (err) {
    log('foreign blocker cleanup failed for %s: %o', workspace_key, err);
    return { bead_blocked_by, blocker_workspaces: null };
  }
  return {
    bead_blocked_by: projected.bead_blocked_by,
    blocker_workspaces: projected.blocker_workspaces || null
  };
}

/**
 * Add valid blocker ids from one persisted blocker list.
 *
 * @param {Set<string>} ids
 * @param {unknown} value
 */
function addBlockerIds(ids, value) {
  if (!Array.isArray(value)) {
    return;
  }
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      continue;
    }
    const id = /** @type {Record<string, unknown>} */ (raw).id;
    if (typeof id === 'string' && id.length > 0) {
      ids.add(id);
    }
  }
}

/**
 * Blocker ids whose chips can outlive the cleaned live-blocker projection.
 *
 * @param {Record<string, any>} queue
 * @returns {Set<string>}
 */
function extraBlockerIds(queue) {
  /** @type {Set<string>} */
  const ids = new Set();
  const attempts = queue.attempts;
  if (attempts && typeof attempts === 'object' && !Array.isArray(attempts)) {
    for (const raw of Object.values(attempts)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        continue;
      }
      const attempt = /** @type {Record<string, unknown>} */ (raw);
      if (attempt.status !== 'waiting') {
        continue;
      }
      const cause_detail = attempt.cause_detail;
      if (
        !cause_detail ||
        typeof cause_detail !== 'object' ||
        Array.isArray(cause_detail)
      ) {
        continue;
      }
      addBlockerIds(
        ids,
        /** @type {Record<string, unknown>} */ (cause_detail).blockers
      );
    }
  }
  const admission = queue.admission;
  if (admission && typeof admission === 'object' && !Array.isArray(admission)) {
    for (const raw of Object.values(admission)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        continue;
      }
      const entry = /** @type {Record<string, unknown>} */ (raw);
      if (entry.reason === 'prerequisite_unmet') {
        addBlockerIds(ids, entry.blockers);
      }
    }
  }
  return ids;
}

/**
 * @typedef {{ occupied_by: string[], order: string[], corrections: { bead_id: string, after: string }[], cycle: boolean }|{ hidden: true, occupied_by: string[] }} LaneState
 */

/**
 * Per-serial-lane derived display state (UI-04vo §3/§5): current occupancy
 * lineages, the lane's order, and which positions `blocks` DETERMINES.
 *
 * The order itself is corrected where it is written (the lane mutators), so by
 * the time a snapshot renders there is nothing left to move. What the reader
 * still needs is WHY a row sits where it does, so `corrections` reports the
 * in-lane blocks constraint for each member that has one — `after` names the
 * blocker it must follow. Recomputed on EVERY snapshot from durable state and
 * the blocked-by cache; never persisted, so it cannot go stale relative to
 * what it was derived from.
 *
 * A lane beyond the configured count can still be occupied — shrinking the
 * count returns waiting entries only, and occupancy lives on attempts. Such a
 * lane ships as `{ hidden: true, occupied_by }` (UI-lsr4 §3.3) so the
 * placement recommendation does not open a new lane on top of it; every lane
 * drawing and the `[↴ 대기로]` menu read configured lanes only.
 *
 * @param {Record<string, any>} raw_queue - Normalized queue (pre-projection).
 * @param {Record<string, string[]>} blocked_by_map
 * @returns {Record<string, LaneState>}
 */
function laneStatesFor(raw_queue, blocked_by_map) {
  /** @type {Record<string, LaneState>} */
  const out = {};
  const occupancy = activeLaneLineages(raw_queue);
  const lanes = Array.isArray(raw_queue.serial_lanes)
    ? raw_queue.serial_lanes
    : [];
  for (const lane of lanes) {
    if (!lane || typeof lane.id !== 'string' || !Array.isArray(lane.entries)) {
      continue;
    }
    /** @type {string[]} */
    const order_ids = lane.entries
      .map((/** @type {any} */ entry) => entry?.bead_id)
      .filter((/** @type {unknown} */ id) => typeof id === 'string');
    const members = new Set(order_ids);
    /** @type {{ blocker: string, blockee: string }[]} */
    const edges = [];
    for (const id of order_ids) {
      for (const blocker of blocked_by_map[id] || []) {
        if (members.has(blocker)) {
          edges.push({ blocker, blockee: id });
        }
      }
    }
    const topo = orderLaneByBlocks(order_ids, edges);
    const position_of = new Map(topo.order.map((id, at) => [id, at]));
    /** @type {{ bead_id: string, after: string }[]} */
    const corrections = [];
    if (!topo.cycle) {
      for (const bead_id of topo.order) {
        const blockers = edges
          .filter((edge) => edge.blockee === bead_id)
          .map((edge) => edge.blocker);
        if (blockers.length === 0) {
          continue;
        }
        const last = blockers.reduce((latest, blocker) =>
          Number(position_of.get(blocker)) > Number(position_of.get(latest))
            ? blocker
            : latest
        );
        corrections.push({ bead_id, after: last });
      }
    }
    out[lane.id] = {
      occupied_by: [...(occupancy.get(lane.id) || [])],
      order: topo.order,
      corrections,
      cycle: topo.cycle
    };
  }
  for (const [lane_id, lineages] of occupancy) {
    if (!Object.hasOwn(out, lane_id) && lineages.size > 0) {
      out[lane_id] = { hidden: true, occupied_by: [...lineages] };
    }
  }
  return out;
}

/**
 * The process-wide title cache, with its refill fanout wired exactly once.
 * Null when no worker runtime is reachable, which every decoration reads as
 * "ship nothing" rather than as an error.
 *
 * @returns {ReturnType<typeof import('../worker/title-cache.js').createTitleCache>|null}
 */
function titleCacheHandle() {
  /** @type {ReturnType<typeof import('../worker/title-cache.js').createTitleCache>|null} */
  let cache = null;
  try {
    cache = getWorkerRuntime().titleCache;
  } catch {
    return null;
  }
  if (!cache) {
    return null;
  }
  if (!TITLE_FILL_WIRED.has(cache)) {
    TITLE_FILL_WIRED.add(cache);
    cache.setOnFilled((workspace) => {
      try {
        const store = queueStore();
        let queue = store.snapshot(workspace);
        for (const lane of queue.serial_lanes) {
          queue = store.recalibrateSerialLane(workspace, {
            lane: lane.id,
            blocks_edges: laneBlocksEdges(workspace, queue, lane.id, [])
          }).queue;
        }
        fanout(workspace, queue);
      } catch (err) {
        log('title fill fanout failed for %s: %o', workspace, err);
      }
    });
  }
  return cache;
}

/**
 * Stepper projections for every bead a LANE renders (UI-eey2 §9.2), plus the
 * `done` beads.
 *
 * The id set adds the beads of RUNNING attempts, which sit in no lane array at
 * all while they execute. `done` is in the set for ONE consumer field: the
 * 완료 행's PR link reads `chips.pr` from here. A finished bead still draws no
 * stepper and no route/from chip — that exclusion lives in the client renderer,
 * not in this id set, because the projection is one object per bead.
 *
 * Partial on exactly the title cache's contract: a bead whose record has not
 * landed is absent and arrives on the snapshot the fill callback triggers.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, unknown>}
 */
function beadWorkflowFor(workspace_key, queue) {
  const cache = titleCacheHandle();
  if (!cache) {
    return {};
  }
  const ids = [...laneMemberIds(queue, true), ...laneBeadIds(queue, ['done'])];
  if (ids.length === 0) {
    return {};
  }
  try {
    return cache.workflowFor(workspace_key, ids);
  } catch (err) {
    log('bead workflow lookup failed for %s: %o', workspace_key, err);
    return {};
  }
}

/**
 * The beads the 실행중 레인 draws, by the SAME predicate the client draws it
 * with (`app/utils/active-attempts.js` `activeAttemptStates`, UI-anna §3.2).
 * A `status === 'running'` filter is NOT the same set: the client's 실행중
 * tiles include a paused attempt and an unhandled failure, so copying that
 * filter here would drop the decorations of exactly those tiles.
 *
 * Only `implementation` attempts confer occupancy (UI-hk74 §7) — that
 * exclusion lives inside the shared predicate.
 *
 * @param {Record<string, unknown>} queue
 * @returns {string[]}
 */
function runningLaneBeadIds(queue) {
  /** @type {Map<string, number>} */
  const done_at_by_bead = new Map();
  const done_lane = Array.isArray(queue.done)
    ? /** @type {any[]} */ (queue.done)
    : [];
  for (const entry of done_lane) {
    if (
      entry &&
      typeof entry.bead_id === 'string' &&
      typeof entry.added_at === 'number'
    ) {
      done_at_by_bead.set(entry.bead_id, entry.added_at);
    }
  }
  const attempts = /** @type {Record<string, any>} */ (queue.attempts || {});
  // A failure a session took over draws no 실행중 tile (UI-68r5 §3.4), so it
  // takes the same third input every other seat consumer reads.
  return [
    ...activeAttemptStates(
      attempts,
      done_at_by_bead,
      sessionOwnershipOf(queue)
    ).winners.keys()
  ];
}

/**
 * The beads a LANE renders: `queue` ∪ `serial_lanes[].entries` ∪ the 실행중
 * 레인 beads, with `pr_wait` included only when the caller asks for it.
 * `done` is never a member — a finished bead draws neither a stepper nor an
 * overlap chip. The one decoration a done bead does carry (its PR link) adds
 * the `done` lane on top of this set at its own call site.
 *
 * @param {Record<string, unknown>} queue
 * @param {boolean} include_pr_wait
 * @returns {string[]}
 */
export function laneMemberIds(queue, include_pr_wait) {
  /** @type {string[]} */
  const ids = [];
  const lanes = [
    queue.queue,
    ...(include_pr_wait ? [queue.pr_wait] : []),
    ...(Array.isArray(queue.serial_lanes)
      ? /** @type {any[]} */ (queue.serial_lanes).map((lane) => lane?.entries)
      : [])
  ];
  for (const lane_entries of lanes) {
    const entries = Array.isArray(lane_entries)
      ? /** @type {any[]} */ (lane_entries)
      : [];
    for (const entry of entries) {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id === 'string' && bead_id.length > 0) {
        ids.push(bead_id);
      }
    }
  }
  ids.push(...runningLaneBeadIds(queue));
  return ids;
}

/**
 * Worker runtimes whose scope cache already has its fill callback wired. Same
 * lazily-built-singleton problem the title cache has.
 *
 * @type {WeakSet<object>}
 */
const SCOPE_FILL_WIRED = new WeakSet();

/**
 * The process-wide declared-scope cache, with its refill fanout wired exactly
 * once. Null when it cannot be reached, which the decoration reads as "ship
 * nothing" rather than as an error.
 *
 * @returns {ReturnType<typeof import('../worker/scope-cache.js').createScopeCache>|null}
 */
function scopeCacheHandle() {
  /** @type {ReturnType<typeof import('../worker/scope-cache.js').createScopeCache>|null} */
  let cache = null;
  try {
    cache = scopeCache();
  } catch {
    return null;
  }
  if (!cache) {
    return null;
  }
  if (!SCOPE_FILL_WIRED.has(cache)) {
    SCOPE_FILL_WIRED.add(cache);
    cache.onFilled((workspace) => {
      try {
        fanout(workspace, queueStore().snapshot(workspace));
      } catch (err) {
        log('scope fill fanout failed for %s: %o', workspace, err);
      }
    });
  }
  return cache;
}

/**
 * Placement services whose fill callback is already wired to the fanout.
 *
 * @type {WeakSet<object>}
 */
const PLACEMENT_FILL_WIRED = new WeakSet();

/**
 * The installed placement service (UI-izba §4.5), with its fill fanout wired
 * exactly once — the same delivery path the scope cache's `onFilled` uses.
 * Null when none is installed, which the decoration reads as "ship neither
 * field" (the older-server shape).
 *
 * @returns {ReturnType<typeof placementService>}
 */
function placementServiceHandle() {
  const service = placementService();
  if (!service) {
    return null;
  }
  if (!PLACEMENT_FILL_WIRED.has(service)) {
    PLACEMENT_FILL_WIRED.add(service);
    service.onFilled((workspace) => {
      try {
        fanout(workspace, queueStore().snapshot(workspace));
      } catch (err) {
        log('placement fill fanout failed for %s: %o', workspace, err);
      }
    });
  }
  return service;
}

/**
 * `placement_relations` and `placement_status` (UI-izba §4.5): the pair
 * relations between each placeable 후보 and the other placeable 후보 plus the
 * waiting and lane-occupying beads, from the facts this decoration already
 * holds — the cleaned `bead_blocked_by` and the 후보 rows' own `blocked_by`
 * for `blocks`, followed through other beads and repositories by `cachedWaits`
 * (UI-ua50), `bead_scope` for the declared-scope overlap, the serial lanes'
 * `laneBlocksEdges` for the in-lane edges — plus the cached jev answers.
 *
 * A workspace schedules jev calls (`observe`) when a Worker tab is subscribed
 * to it, or when a monitor-pipeline subscriber is live and the workspace is
 * visible on the monitor (UI-hf8v §3.1: the monitor's 전체 배치안 needs the
 * same judgments). A REST recommendation request also enables observation for
 * its workspace for the lifetime of the demand.
 *
 * Fail-quiet: null (both keys omitted) when no service is installed or the
 * projection throws.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @param {Record<string, { scope: string[], artifacts: string[] }|null>} bead_scope
 * @param {Record<string, string[]>} bead_blocked_by
 * @param {boolean} throw_on_error
 * @returns {import('../placement/wire.js').PlacementWire|null}
 */
function placementFor(
  workspace_key,
  queue,
  bead_scope,
  bead_blocked_by,
  throw_on_error
) {
  const service = placementServiceHandle();
  if (!service) {
    return null;
  }
  try {
    /** @type {string[]} */
    const candidates = [];
    /** @type {Record<string, string[]>} */
    const blocked_by = {};
    for (const row of runnableRows(workspace_key, queue)) {
      const bead_id = typeof row.bead_id === 'string' ? row.bead_id : '';
      if (bead_id.length === 0 || !isPlaceableCandidate(row)) {
        continue;
      }
      candidates.push(bead_id);
      if (Array.isArray(row.blocked_by)) {
        blocked_by[bead_id] = row.blocked_by.filter(
          (/** @type {unknown} */ id) => typeof id === 'string'
        );
      }
    }
    const candidate_set = new Set(candidates);
    // A shelved PR 대기 entry (`merge_shelved`) frees its lane, so it is no
    // comparison partner; `laneMemberIds` keeps it for the chips and the
    // PR 대기 row.
    const shelved =
      queue.merge_shelved && typeof queue.merge_shelved === 'object'
        ? queue.merge_shelved
        : {};
    const pr_wait_ids = (
      Array.isArray(queue.pr_wait) ? /** @type {any[]} */ (queue.pr_wait) : []
    )
      .map((entry) => entry && entry.bead_id)
      .filter(
        (id) =>
          typeof id === 'string' && id.length > 0 && !Object.hasOwn(shelved, id)
      );
    const members = [
      ...new Set([...laneMemberIds(queue, false), ...pr_wait_ids])
    ].filter((id) => !candidate_set.has(id));
    for (const id of members) {
      if (Array.isArray(bead_blocked_by[id])) {
        blocked_by[id] = bead_blocked_by[id];
      }
    }
    /** @type {Record<string, string[]>} */
    const scopes = {};
    for (const [bead_id, entry] of Object.entries(bead_scope)) {
      if (entry && Array.isArray(entry.scope)) {
        scopes[bead_id] = entry.scope;
      }
    }
    /** @type {{ blocker: string, blockee: string }[]} */
    const lane_edges = [];
    for (const lane of Array.isArray(queue.serial_lanes)
      ? /** @type {any[]} */ (queue.serial_lanes)
      : []) {
      if (lane && typeof lane.id === 'string') {
        lane_edges.push(...laneBlocksEdges(workspace_key, queue, lane.id, []));
      }
    }
    const snapshot = peekWorkspaceSnapshot(workspace_key);
    return service.project(
      workspace_key,
      {
        candidates,
        members,
        placement_strategy: placementStrategy(queue.placement_strategy),
        waiting: Object.keys(movablePositions(queue)),
        blocked_by,
        waits: cachedWaits(workspace_key, blocked_by),
        scopes,
        lane_edges,
        rows: snapshot ? snapshot.id_index : null
      },
      {
        observe:
          (SUBSCRIBERS.get(workspace_key)?.size || 0) > 0 ||
          monitorObservesPlacement(workspace_key) ||
          recommendDemand.has(workspace_key)
      }
    );
  } catch (err) {
    if (throw_on_error) {
      throw err;
    }
    log('placement projection failed for %s: %o', workspace_key, err);
    return null;
  }
}

/**
 * The declared scope of every bead the WAITING, RUNNING, PR 대기, 후보 and
 * SESSION lanes render (UI-qm12 §4.3, widened to 후보 by UI-f3ma and to
 * `pr_wait` + `session_active` by UI-anna §3.1) — the same set
 * {@link beadWorkflowFor} decorates, plus the session-held beads that stand in
 * no lane array at all.
 *
 * Three deliberately distinct values, none of which blocks the push:
 *   - NO ENTRY: not read yet (`miss`), or the bead declares no scope anywhere.
 *   - `{ scope: [], artifacts }`: the source was read, nothing declared.
 *   - `null`: unreadable (missing artifact, git failure, unresolved base).
 *
 * ONE source per bead (UI-f1qy §4.3): the document artifact when the bead has
 * one, otherwise the issue description's `## scope` section, which ships with
 * `artifacts: []`. The description source never yields `null` — the parse is
 * local and has no failure concept, so 무효 항목은 무시, 부재는 미선언이다.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, { scope: string[], artifacts: string[] }|null>}
 */
function beadScopeFor(workspace_key, queue) {
  const scopes = scopeCacheHandle();
  if (!scopes) {
    return {};
  }
  /** @type {Record<string, { scope: string[], artifacts: string[] }|null>} */
  const out = {};
  /**
   * @param {string} bead_id
   * @param {string[]} artifacts
   */
  const readInto = (bead_id, artifacts) => {
    const row = peekWorkspaceSnapshot(workspace_key)?.id_index.get(bead_id);
    if (/** @type {any} */ (row?.metadata)?.shared_spec) {
      const group = /** @type {any} */ (row?.shared_group);
      out[bead_id] = group?.scope
        ? { scope: group.scope, artifacts: [] }
        : null;
      return;
    }
    const peeked = scopes.peek(workspace_key, artifacts);
    if (peeked.state === 'hit') {
      out[bead_id] = { scope: peeked.scope, artifacts };
    } else if (peeked.state === 'failed') {
      out[bead_id] = null;
    }
  };
  const ids = laneMemberIds(queue, true);
  try {
    const titles = titleCacheHandle();
    if (titles && ids.length > 0) {
      const artifacts_by_bead = titles.scopeArtifactsFor(workspace_key, ids);
      for (const [bead_id, artifacts] of Object.entries(artifacts_by_bead)) {
        readInto(bead_id, artifacts);
      }
      // 아티팩트가 있는 bead는 그쪽이 유일한 원천이므로 아직 읽히지 않았어도
      // (`miss` → NO ENTRY) description으로 내려오지 않는다 (§3 우선순위).
      const described = titles.descriptionScopeFor(workspace_key, ids);
      for (const [bead_id, scope] of Object.entries(described)) {
        if (bead_id in out || bead_id in artifacts_by_bead) {
          continue;
        }
        out[bead_id] = { scope, artifacts: [] };
      }
    }
  } catch (err) {
    log('bead scope lookup failed for %s: %o', workspace_key, err);
  }
  // 후보 lane (UI-f3ma): the scope source comes from the runnable projection
  // rather than the title cache, because a bead that has never entered a lane
  // has no title-cache record to read it from. It is the SAME source either way
  // — the same artifact set (`RunnableItem.plan_path` exists for exactly this
  // reason), or the same description section — so loading a candidate into a
  // lane cannot change its verdict.
  try {
    for (const item of runnableRows(workspace_key, queue)) {
      const bead_id = typeof item.bead_id === 'string' ? item.bead_id : '';
      if (bead_id.length === 0 || bead_id in out) {
        continue;
      }
      if (item.plan_group?.shared_spec_version) {
        out[bead_id] = item.scope ? { scope: item.scope, artifacts: [] } : null;
        continue;
      }
      // 행의 scope 원천은 `scope_spec_id`가 정한다 — admission `spec_id`는
      // quick_fix에서 언제나 비어 있어 원천 판정에 쓸 수 없다 (UI-f1qy §4.4).
      const spec_id =
        typeof item.scope_spec_id === 'string' ? item.scope_spec_id : '';
      if (spec_id.length > 0) {
        const plan_path =
          typeof item.plan_path === 'string' && item.plan_path.length > 0
            ? item.plan_path
            : '';
        readInto(bead_id, plan_path ? [spec_id, plan_path] : [spec_id]);
        continue;
      }
      if (Array.isArray(item.description_scope)) {
        out[bead_id] = { scope: item.description_scope, artifacts: [] };
      }
    }
  } catch (err) {
    log('runnable scope lookup failed for %s: %o', workspace_key, err);
  }
  // 세션이 잡은 실행중 bead (UI-anna §3.1): attempt가 없어 레인 집합에 걸리지
  // 않고 큐에도 없을 수 있다. 원천 사다리는 후보 행과 같다 — 아티팩트 집합
  // (`[spec_id, plan_path?]`)이 있으면 그쪽이 유일한 원천이고, 없으면
  // description의 `## scope` 절이다 (UI-zw6j). 사다리가 같아야 같은 bead가 세션
  // 착수에서 큐 적재로 옮겨가도 겹침 판정이 달라지지 않는다.
  try {
    /** @type {string[]} */
    const described_ids = [];
    for (const item of sessionActiveRows(workspace_key, queue)) {
      const bead_id = typeof item.bead_id === 'string' ? item.bead_id : '';
      if (bead_id.length === 0 || bead_id in out) {
        continue;
      }
      const spec_id = typeof item.spec_id === 'string' ? item.spec_id : '';
      if (spec_id.length === 0) {
        // 아티팩트 없는 세션 행의 description은 title 캐시가 읽는다: 세션 행은
        // description을 싣지 않고, 후보 투영은 `open`만 담아 이 bead의 행을
        // 아예 만들지 않는다. 파서와 입력이 후보 경로와 같으므로 판정도 같다.
        // 아직 적재되지 않은 record는 NO ENTRY로 남고, 채워지면 그 fanout이
        // 다음 스냅샷에 싣는다 — 아티팩트 경로의 `miss`와 같은 읽기다.
        described_ids.push(bead_id);
        continue;
      }
      const plan_path =
        typeof item.plan_path === 'string' && item.plan_path.length > 0
          ? item.plan_path
          : '';
      readInto(bead_id, plan_path ? [spec_id, plan_path] : [spec_id]);
    }
    const titles = described_ids.length > 0 ? titleCacheHandle() : null;
    if (titles) {
      const described = titles.descriptionScopeFor(
        workspace_key,
        described_ids
      );
      for (const [bead_id, scope] of Object.entries(described)) {
        if (bead_id in out) {
          continue;
        }
        out[bead_id] = { scope, artifacts: [] };
      }
    }
  } catch (err) {
    log('session scope lookup failed for %s: %o', workspace_key, err);
  }
  return out;
}

/**
 * The open follow-ups of active lanes (UI-8x90 §6.2) and the recorded
 * relationships of completed issues (UI-c9bj) share one snapshot context.
 *
 * Same target set as {@link beadScopeFor} and the same material path as the
 * candidate decoration — one {@link createDecorationContext} over this
 * workspace's last snapshot plus the peers it can peek, never a fetch of its
 * own.
 *
 * Partial by construction: a peer with no snapshot yet contributes nothing, so
 * an EMPTY array means "none among the visible snapshots", not "none". That is
 * why the client unions this with the candidate `dependents_info` instead of
 * letting either source win. A missing context omits both decorations.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, unknown>}
 */
function relationshipDecorations(workspace_key, queue) {
  /** @type {import('../list-adapters.js').DecorationContext} */
  let context;
  try {
    const snapshot = peekWorkspaceSnapshot(workspace_key);
    if (snapshot === null) {
      return {};
    }
    context = createDecorationContext(snapshot, workspace_key);
  } catch (err) {
    log('bead dependents context failed for %s: %o', workspace_key, err);
    return {};
  }
  /** @type {Record<string, { ids: string[], root_dirs?: Record<string, string> }>} */
  const out = {};
  for (const bead_id of dependentsTargetIds(workspace_key, queue)) {
    if (bead_id in out) {
      continue;
    }
    const { ids, root_dirs } = openDependentsWithOwners(bead_id, context);
    const has_owners = Object.keys(root_dirs).length > 0;
    out[bead_id] = has_owners ? { ids, root_dirs } : { ids };
  }
  /** @type {Record<string, unknown>} */
  const decorations = { bead_dependents: out };
  try {
    const done_relations = doneRelations(context, laneBeadIds(queue, ['done']));
    if (Object.keys(done_relations).length) {
      decorations.done_relations = done_relations;
    }
  } catch (err) {
    log('done relationships unavailable for %s: %o', workspace_key, err);
  }
  try {
    const bead_origins = beadOriginsOf(context, queue);
    if (Object.keys(bead_origins).length) {
      decorations.bead_origins = bead_origins;
    }
  } catch (err) {
    log('bead origins unavailable for %s: %o', workspace_key, err);
  }
  return decorations;
}

/**
 * Prerequisite or follow-up for every Bead a card of this workspace can stand
 * for: all that are not closed, and the closed ones still in a lane. A closed
 * Bead outside the lanes brings its own on its row, so the history stays off
 * every push.
 *
 * @param {import('../list-adapters.js').DecorationContext} context
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, import('../list-adapters.js').BeadOrigin>}
 */
function beadOriginsOf(context, queue) {
  const laned = new Set([
    ...laneMemberIds(queue, true),
    ...laneBeadIds(queue, ['done'])
  ]);
  /** @type {Record<string, import('../list-adapters.js').BeadOrigin>} */
  const out = {};
  for (const { id, status } of context.snapshot.all) {
    const origin =
      status !== 'closed' || laned.has(id) ? beadOriginFor(id, context) : null;
    if (origin) {
      out[id] = origin;
    }
  }
  return out;
}

/** @param {string} workspace_key */
function specAuthoringFollowupsFor(workspace_key) {
  try {
    const snapshot = peekWorkspaceSnapshot(workspace_key);
    if (!snapshot) {
      return [];
    }
    /** @type {Set<string>} */
    const ids = new Set();
    for (const edges of snapshot.edges_in.values()) {
      for (const edge of edges) {
        if (edge.type === 'discovered-from') {
          ids.add(edge.issue_id);
        }
      }
    }
    return snapshot.all.filter((issue) => ids.has(issue.id));
  } catch (err) {
    log('follow-up spec projection failed for %s: %o', workspace_key, err);
    return [];
  }
}

/**
 * The plan 묶음 of the beads {@link dependentsTargetIds} answers for plus the
 * `done` lane (UI-ruwu §1), projected from this workspace's last snapshot —
 * peeked, never fetched. Only beads that belong to a valid group get an entry;
 * `null` (no snapshot yet, or no member among the targets) omits the key, which
 * is 모름.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Record<string, import('../../app/utils/plan-group.js').PlanGroup>|null}
 */
function beadPlanGroupsFor(workspace_key, queue) {
  /** @type {Map<string, import('../../app/utils/plan-group.js').PlanGroup>} */
  let index;
  try {
    const snapshot = peekWorkspaceSnapshot(workspace_key);
    if (snapshot === null) {
      return null;
    }
    index = planGroupIndexFor(snapshot);
  } catch (err) {
    log('bead plan groups failed for %s: %o', workspace_key, err);
    return null;
  }
  if (index.size === 0) {
    return null;
  }
  /** @type {Record<string, import('../../app/utils/plan-group.js').PlanGroup>} */
  const out = {};
  // A finished bead stands in no lane the dependents set reads, yet its 완료 행
  // still draws the plan chip, so `done` joins this one decoration's targets.
  for (const bead_id of [
    ...dependentsTargetIds(workspace_key, queue),
    ...laneBeadIds(queue, ['done'])
  ]) {
    const plan_group = index.get(bead_id);
    if (plan_group) {
      out[bead_id] = plan_group;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The bead ids for `bead_dependents`: the lane members plus the
 * two projections that stand in no lane array. Kept as its own reader so the
 * set cannot drift from `bead_scope`'s, which is the only reason both
 * decorations can be read as one target set on the client.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {string[]}
 */
function dependentsTargetIds(workspace_key, queue) {
  const ids = laneMemberIds(queue, true);
  for (const rows of [
    runnableRows(workspace_key, queue),
    sessionActiveRows(workspace_key, queue)
  ]) {
    for (const row of rows) {
      const bead_id = typeof row.bead_id === 'string' ? row.bead_id : '';
      if (bead_id.length > 0) {
        ids.push(bead_id);
      }
    }
  }
  return ids;
}

/**
 * This workspace's 후보 rows for the scope decoration (UI-f3ma), minus the
 * beads already standing in a lane. Side-effect-free like
 * {@link sessionActiveRows}: the snapshot decoration must never trigger a
 * `bd list` refill of its own.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Array<Record<string, any>>}
 */
function runnableRows(workspace_key, queue) {
  try {
    return (
      getWorkerRuntime().runnableCache.runnablePeek(
        workspace_key,
        laneMemberIds(queue, true)
      ) || []
    );
  } catch (err) {
    log('runnable lookup failed for %s: %o', workspace_key, err);
    return [];
  }
}

/**
 * @param {string} workspace
 * @param {Record<string,any>} queue
 */
function followupPlacementStatus(workspace, queue) {
  /** @type {Record<string,{reason:string,cancellable:boolean}>} */
  const result = {};
  let snapshot;
  try {
    snapshot = peekWorkspaceSnapshot(workspace);
  } catch (err) {
    log('follow-up provenance unavailable for %s: %o', workspace, err);
    return result;
  }
  if (!snapshot?.edges_in) {
    return result;
  }
  const occupied = new Set([
    ...laneMemberIds(queue, true),
    ...(queue.done || []).map((/** @type {any} */ row) => row.bead_id)
  ]);
  const parents = latestImplementationSources(queue.attempts || {});
  const messages = {
    pending: '후속 배치 확인 중',
    changed: '후속 미배치 · 자리 재확인 필요',
    held: '후속 배치 보류',
    cancelled: '후속 배치 취소됨',
    missing: '후속 미배치 · 배치 요청 미확인',
    left: '자동 배치 꺼짐 · 대기열에 직접 올리세요'
  };
  for (const [source_id, edges] of snapshot.edges_in) {
    for (const edge of edges) {
      const id = edge.issue_id;
      if (edge.type !== 'discovered-from' || occupied.has(id)) {
        continue;
      }
      const issue = /** @type {Record<string,any>|undefined} */ (
        snapshot.id_index.get(id)
      );
      if (
        !issue ||
        !['open', 'deferred'].includes(issue.status) ||
        issue.metadata?.route !== 'quick_fix'
      ) {
        continue;
      }
      const request = queue.followup_requests?.[id];
      if (!request && Object.hasOwn(queue.followup_invalid_through || {}, id)) {
        continue;
      }
      if (
        request &&
        (request.source_id !== source_id || request.state === 'consumed')
      ) {
        continue;
      }
      if (!parents.has(source_id)) {
        parents.set(
          source_id,
          transferredAttemptsFor(workspace, source_id)
            .filter(isImplementationSource)
            .at(-1)
        );
      }
      const parent = parents.get(source_id);
      if (
        !parent ||
        ![
          'stopped',
          'orphaned',
          'failed',
          'paused',
          'parked',
          'waiting',
          'retry_wait'
        ].includes(parent.status)
      ) {
        continue;
      }
      const held =
        issue.status === 'deferred' ||
        Object.hasOwn(issue.metadata, 'awaiting_user');
      // No request is what a repository that queues nothing by itself expects.
      const state = held
        ? 'held'
        : request?.state ||
          (followupPlacementFor(workspace) === false ? 'left' : 'missing');
      const reason = messages[/** @type {keyof typeof messages} */ (state)];
      if (reason) {
        result[id] = { reason, cancellable: request?.state === 'pending' };
      }
    }
  }
  return result;
}

/**
 * The four partial lane decorations (`titlesFor` · `timesFor` · `labelsFor` ·
 * `blockedByFor`) share one id set: `queue` ∪ `pr_wait` ∪ `done` ∪ the serial
 * lanes ∪ the 실행중 레인 beads (UI-anna §3.2). The running lane is in the set
 * so a bead a SESSION started — one that stands in no lane array — still
 * carries its blockers; a running bead that kept its queue entry was already
 * covered. Every decoration here is additive, so a wider set only adds
 * material and changes no existing verdict.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @param {'titlesFor'|'timesFor'|'labelsFor'|'blockedByFor'} method
 * @returns {any}
 */
function beadDecorationFor(workspace_key, queue, method) {
  const cache = titleCacheHandle();
  if (!cache) {
    return {};
  }
  /** @type {string[]} */
  const ids = [];
  const decorated_lanes = [
    ...['queue', 'pr_wait', 'done'].map((lane) => queue[lane]),
    ...(Array.isArray(queue.serial_lanes)
      ? /** @type {any[]} */ (queue.serial_lanes).map((lane) => lane?.entries)
      : [])
  ];
  for (const lane_entries of decorated_lanes) {
    const entries = Array.isArray(lane_entries)
      ? /** @type {any[]} */ (lane_entries)
      : [];
    for (const entry of entries) {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id === 'string' && bead_id.length > 0) {
        ids.push(bead_id);
      }
    }
  }
  ids.push(...runningLaneBeadIds(queue));
  if (ids.length === 0) {
    return {};
  }
  try {
    return cache[method](workspace_key, ids);
  } catch (err) {
    log('bead %s lookup failed for %s: %o', method, workspace_key, err);
    return {};
  }
}

/**
 * The attempt fields that are recorded durably but must NOT ride the
 * worker-state push (UI-rxp3 §3): the full system + task prompts, plus the
 * disposition lane's own task prompt, which is a prompt body by the same
 * measure and has no client reader. A queue
 * snapshot carries every attempt of every lane and is pushed on every
 * transition — through this one projection, which the Monitor channel's
 * cross-workspace aggregation reuses — so shipping multi-kilobyte prompt bodies
 * per attempt would bloat the channel for a value almost no render reads. The
 * UI fetches them on demand instead (`get-attempt-prompt` / `get-bead-prompt`).
 * The scheduler's own `disposition_prompt` reader goes through the store, not
 * this projection, so dropping it here changes no server behaviour.
 *
 * @type {string[]}
 */
const PROMPT_FIELDS = ['system_prompt', 'task_prompt', 'disposition_prompt'];

/**
 * Drop {@link PROMPT_FIELDS} from one attempt. A record that carries neither is
 * returned untouched so the common case allocates nothing.
 *
 * @param {any} attempt
 * @returns {any}
 */
function stripPrompts(attempt) {
  if (!attempt || typeof attempt !== 'object') {
    return attempt;
  }
  if (!PROMPT_FIELDS.some((field) => field in attempt)) {
    return attempt;
  }
  const out = { ...attempt };
  for (const field of PROMPT_FIELDS) {
    delete out[field];
  }
  return out;
}

/**
 * Human label for one delegation leg (UI-eey2 §9.3).
 *
 * The ordinal is the only count available: the durable vocabulary carries no
 * total unit count, and inventing one ("unit 3/5") would state a fact no
 * producer wrote. `구현 unit 3 · codex` therefore says exactly what is known.
 *
 * @param {string|null} role
 * @param {string|null} runtime
 * @param {number} ordinal
 * @param {string|null} [agent_type] - The Claude subagent's own type, which is
 * the only name a subagent row has: there is no unit number to count and the
 * ordinal would say nothing (UI-2mpn §6.2).
 * @returns {string}
 */
function legLabelOf(role, runtime, ordinal, agent_type = null) {
  const suffix = runtime ? ` · ${runtime}` : '';
  if (role === 'implementation') {
    return `구현 unit ${ordinal}${suffix}`;
  }
  if (role === 'review-consult') {
    return `review-consult${suffix}`;
  }
  if (role === 'subagent') {
    return `${agent_type || 'subagent'}${suffix}`;
  }
  return `위임 ${ordinal}${suffix}`;
}

/**
 * The delegation legs of ONE running attempt, derived purely from evidence the
 * attempt already carries (UI-eey2 §9.3): the live/durable
 * `delegation_sessions[]` launches and the `usage_legs[]` receipts. No new
 * producer contract and no new durable vocabulary — a leg the monitor stream
 * never observed still appears through its usage receipt, in the `done` state
 * a receipt implies.
 *
 * Launches lead the ordering because they are the only rows with a start time;
 * receipts with no matching launch follow in their own recorded order.
 *
 * @param {any} attempt
 * @param {import('../worker/queue-store.js').DelegationSession[]} delegation_sessions
 * @param {(launch_id:string)=>import('../../app/views/worker/activity-label.js').Activity|null} activityFor
 * @returns {Array<{ role: string|null, runtime: string|null, model: string|null, agent_type?: string, usage?: Record<string, number>, state: 'live'|'done'|'failed'|'interrupted', ordinal: number, label: string }>}
 */
function attemptLegs(attempt, delegation_sessions, activityFor) {
  /** @type {Array<{ role: string|null, runtime: string|null, model: string|null, agent_type: string|null, effort?: string|null, forwarded?: import('../worker/queue-store.js').ForwardedLaunch, usage?: Record<string, number>, state: 'live'|'done'|'failed'|'interrupted' }>} */
  const rows = [];
  /** @type {Set<string>} */
  const seen = new Set();
  const usage_legs = Array.isArray(attempt?.usage_legs)
    ? attempt.usage_legs
    : [];
  /** @type {Map<string, any>} */
  const usage_by_session = new Map();
  const codex_launch_ids = new Set(
    delegation_sessions
      .filter((session) => session.provider === 'codex')
      .map((session) => session.launch_id)
  );
  for (const leg of usage_legs) {
    if (leg && typeof leg === 'object') {
      usage_by_session.set(
        `${leg.session_id || ''}\u0000${leg.turn_id || ''}`,
        leg
      );
      if (leg.provider === 'codex' && leg.receipt_id) {
        codex_launch_ids.add(leg.receipt_id);
      }
    }
  }
  const launches = [...delegation_sessions].sort(
    (a, b) => (a?.started_at || 0) - (b?.started_at || 0)
  );
  for (const session of launches) {
    if (!session || typeof session !== 'object') {
      continue;
    }
    const session_key = `${session.session_id || ''}\u0000${session.turn_id || ''}`;
    const usage_leg = usage_by_session.get(session_key);
    seen.add(session_key);
    if (
      session.forwarded?.runtime === 'codex' &&
      codex_launch_ids.has(session.forwarded.launch_id)
    ) {
      continue;
    }
    const activity =
      session.status === 'running' ? activityFor(session.launch_id) : null;
    rows.push({
      ...(activity ? { last_activity: activity } : {}),
      ...(session.status === 'running' && session.last_event_at != null
        ? { last_event_at: session.last_event_at }
        : {}),
      role: typeof session.role === 'string' ? session.role : null,
      runtime: typeof session.provider === 'string' ? session.provider : null,
      model:
        typeof usage_leg?.model === 'string'
          ? usage_leg.model
          : typeof session.model === 'string'
            ? session.model
            : null,
      effort:
        session.provider === 'codex'
          ? (session.effort ?? usage_leg?.effort)
          : null,
      forwarded: session.forwarded,
      ...(usage_leg?.usage && typeof usage_leg.usage === 'object'
        ? { usage: usage_leg.usage }
        : {}),
      agent_type:
        typeof session.agent_type === 'string' ? session.agent_type : null,
      state:
        session.status === 'running'
          ? 'live'
          : session.status === 'done'
            ? 'done'
            : session.status === 'interrupted'
              ? 'interrupted'
              : 'failed'
    });
  }
  for (const leg of usage_legs) {
    if (!leg || typeof leg !== 'object') {
      continue;
    }
    // A receipt exists only after the leg finished, so an unmatched one is a
    // completed leg whose launch this process never saw (a restart, typically).
    if (seen.has(`${leg.session_id || ''}\u0000${leg.turn_id || ''}`)) {
      continue;
    }
    rows.push({
      role: typeof leg.role === 'string' ? leg.role : null,
      runtime: typeof leg.provider === 'string' ? leg.provider : null,
      model: typeof leg.model === 'string' ? leg.model : null,
      effort: leg.provider === 'codex' ? leg.effort : null,
      ...(leg.usage && typeof leg.usage === 'object'
        ? { usage: leg.usage }
        : {}),
      agent_type: typeof leg.agent_type === 'string' ? leg.agent_type : null,
      state: 'done'
    });
  }
  /** @type {Map<string, number>} */
  const ordinals = new Map();
  return rows.map((row) => {
    const role_key = row.role || '';
    const ordinal = (ordinals.get(role_key) || 0) + 1;
    ordinals.set(role_key, ordinal);
    const { agent_type, effort, forwarded, ...rest } = row;
    return {
      ...rest,
      ...(agent_type === null ? {} : { agent_type }),
      ...(forwarded ? { show_forwarder: true } : {}),
      ordinal,
      label: [
        legLabelOf(
          row.role,
          forwarded?.runtime ?? row.runtime,
          ordinal,
          agent_type
        ),
        forwarded?.model ?? row.model,
        forwarded?.runtime === 'codex' ? forwarded.effort : effort
      ]
        .filter(Boolean)
        .join(' · ')
    };
  });
}

/**
 * Project the attempts map with the LIVE, non-persisted per-attempt values
 * folded in: the token tally (UI-raqh §1) and `last_event_at`, the time of the
 * attempt's last session-log line (UI-53es §1), which the monitor row turns
 * into its heartbeat. Both apply to RUNNING attempts only — a terminated one
 * keeps whatever was persisted onto its record. A pure read of the shared
 * stores. The queue and detail channels register their own history demand.
 *
 * @param {Record<string, unknown>} queue
 * @param {string} workspace_key
 * @returns {Record<string, unknown>}
 */
export function attemptsWithUsage(queue, workspace_key) {
  const attempts = /** @type {Record<string, any>} */ (queue.attempts || {});
  const handoff_facts = laneHoldFacts({ attempts });
  /** @type {ReturnType<typeof import('../worker/usage-store.js').createUsageStore>|null} */
  let store = null;
  /** @type {ReturnType<typeof import('../worker/session-log.js').createSessionLog>|null} */
  let session_log = null;
  /** @type {ReturnType<typeof import('../worker/session-observation.js').createWorkerSessionObservationStore>|null} */
  let observations = null;
  try {
    const runtime = getWorkerRuntime();
    store = runtime.usageStore;
    session_log = runtime.sessionLog;
    observations = runtime.workerSessionObservations;
  } catch {
    store = null;
    session_log = null;
    observations = null;
  }
  const delegation_store = delegationStoreOrNull();
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [attempt_id, attempt] of Object.entries(attempts)) {
    const running = Boolean(attempt) && attempt.status === 'running';
    const live = running && store ? store.get(workspace_key, attempt_id) : null;
    const last_event_at =
      running && session_log && typeof session_log.lastEventAt === 'function'
        ? session_log.lastEventAt(workspace_key, attempt_id)
        : null;
    /** @type {any} */
    let projected = stripPrompts(attempt);
    const prepared = observations?.get(workspace_key, attempt_id, attempt);
    if (prepared) {
      projected = {
        ...projected,
        ...(prepared.usage ? { usage: prepared.usage } : {}),
        ...(Array.isArray(prepared.usage_segments)
          ? { usage_segments: prepared.usage_segments }
          : {}),
        ...(Array.isArray(prepared.codex_children)
          ? { codex_children: prepared.codex_children }
          : {})
      };
    }
    if (live && !prepared?.usage) {
      projected = {
        ...projected,
        usage: attemptCostUsage(attempts, attempt, live).usage
      };
    }
    if (running) {
      // Claude subagent receipts come off the in-memory delegation store, not
      // an inbox directory (UI-2mpn §5.4): the parent stream is their only
      // producer. Order is immaterial to the first-record dedupe here — the
      // receipt reader already drops what durable holds, and a running attempt
      // has no settled subagent copy to disagree with.
      const live_legs = delegation_store
        ? delegation_store.get(workspace_key, attempt_id).legs
        : [];
      try {
        const scanned = readAttemptUsageReceipts(workspace_key, attempt_id, {
          known_legs: attempt.usage_legs
        });
        if (scanned.legs.length > 0 || live_legs.length > 0) {
          projected = {
            ...projected,
            usage_legs: normalizeUsageLegs([
              ...live_legs,
              ...scanned.legs,
              ...(Array.isArray(attempt.usage_legs) ? attempt.usage_legs : [])
            ])
          };
        }
      } catch (err) {
        log('usage receipt overlay failed for %s: %o', attempt_id, err);
      }
      // Codex NATIVE children (UI-mn5u §6.3): the same reader the terminal
      // settlement runs, over the rollout files Codex wrote. Live-only here —
      // a settled attempt carries the normalized rows on its own record — and
      // fail-quiet: an attempt with no readable rollout carries no key, and the
      // detail panel then shows no child row rather than an observed zero.
      const lane_record = /** @type {any} */ (queue.interactive_sessions)?.[
        attempt.bead_id + ':session_lane'
      ];
      const lane = observations?.lane?.(workspace_key, attempt, lane_record);
      const lane_children = lane?.provider === 'claude' ? lane.delegations : [];
      const delegation_sessions = delegationSessionsForAttempt(
        workspace_key,
        attempt,
        prepared?.live_sessions
      );
      if (delegation_sessions.length > 0) {
        projected = { ...projected, delegation_sessions };
      }
      // The running card's progress detail (UI-eey2 §9.3). Both are live-only
      // and fail-quiet: an attempt with no observed line and no delegation
      // simply carries neither key, and the card renders without those rows.
      const logged = session_log?.lastActivity?.(
        workspace_key,
        attempt_id,
        undefined,
        attempt.session_id
      );
      const activity =
        attempt.exec === 'session'
          ? lane_record?.turn_state === 'running' &&
            !lane_record.startup_wait &&
            (lane?.last_activity?.at ?? 0) >=
              (lane_record.last_message?.at ?? 0)
            ? lane?.last_activity
            : null
          : prepared?.last_activity &&
              (logged?.kind !== 'tool' ||
                prepared.last_activity.at >= (logged.at ?? 0))
            ? prepared.last_activity
            : logged;
      if (attempt.leaf_limit_question) {
        projected = {
          ...projected,
          last_activity: {
            kind: 'status',
            text: attempt.leaf_limit_question.text,
            at: attempt.leaf_limit_question.at
          }
        };
      } else if (typeof attempt.background_wait_since === 'number') {
        projected = {
          ...projected,
          last_activity: {
            kind: 'status',
            text: '백그라운드 작업 대기 중',
            at: attempt.background_wait_since
          }
        };
      } else if (typeof attempt.result_unconfirmed_since === 'number') {
        projected = {
          ...projected,
          last_activity: {
            kind: 'status',
            text: '결과 미확인',
            at: attempt.result_unconfirmed_since
          }
        };
      } else if (activity) {
        projected = {
          ...projected,
          last_activity:
            activity.kind === 'assistant'
              ? { kind: 'assistant', text: '답변 작성', at: activity.at }
              : activity
        };
      }
      const legs = attemptLegs(
        /** @type {any} */ (projected),
        [
          ...delegation_sessions,
          ...lane_children.filter(
            (/** @type {any} */ child) =>
              !delegation_sessions.some(
                (session) => session.launch_id === child.launch_id
              )
          )
        ],
        (launch_id) => {
          const session = delegation_sessions.find(
            (row) => row.launch_id === launch_id
          );
          const activity =
            lane_children.find(
              (/** @type {any} */ child) => child.launch_id === launch_id
            )?.last_activity ??
            session_log?.lastActivity?.(
              workspace_key,
              attempt_id,
              launch_id,
              session?.provider === 'codex'
                ? session.session_id
                : attempt.session_id
            );
          return activity?.kind === 'tool' ? activity : null;
        }
      );
      const agy_legs =
        attempt.runner === 'agy' && attempt.session_id
          ? (session_log?.agyLegs?.(
              workspace_key,
              attempt_id,
              attempt.session_id
            ) ?? [])
          : [];
      // Session-lane observations are display facts. Adding them to the
      // attempt's cost-bearing codex_children would change usage totals.
      const native =
        lane?.provider === 'codex' && !projected.codex_children?.length
          ? lane.delegations.map((/** @type {any} */ child) => ({
              label: [
                child.agent_path?.split('/').pop() || '위임',
                'codex',
                child.model,
                child.effort
              ]
                .filter(Boolean)
                .join(' · '),
              runtime: 'codex',
              model: child.model,
              usage: child.usage,
              state: child.status === 'running' ? 'live' : child.status,
              last_activity: child.last_activity,
              last_event_at: child.last_event_at
            }))
          : [];
      if (legs.length > 0 || agy_legs.length > 0 || native.length > 0) {
        projected = { ...projected, legs: [...legs, ...agy_legs, ...native] };
      }
    }
    if (typeof last_event_at === 'number') {
      projected = { ...projected, last_event_at };
    }
    if (
      canChooseClaudeHubAccount(attempt) &&
      handoff_facts.latest_implementation.get(attempt.bead_id) === attempt &&
      !handoff_facts.resumed_ids.has(attempt_id)
    ) {
      const holds = /** @type {any} */ (queue.provider_hold);
      const accounts = claudeHubHandoffAccounts(
        attempt,
        claude_account_catalog ?? [],
        holds?.claude
      );
      if (accounts.length) {
        projected = { ...projected, hub_handoff_accounts: accounts };
      }
    }
    if (attempt?.resume_refused?.startsWith(`${HUB_ACCOUNT_HANDOFF}:`)) {
      const reason = attempt.resume_refused.slice(
        HUB_ACCOUNT_HANDOFF.length + 1
      );
      const sentences = /** @type {Record<string, string>} */ ({
        hub_runner_stopping: 'Claude 창을 닫는 중',
        hub_window_closing:
          '이어가기 거절 · 이전 창의 종료를 확인할 수 없습니다',
        hub_window_unconfirmed:
          '이어가기 거절 · 이전 창의 종료를 확인할 수 없습니다',
        idle_unconfirmed:
          '이어가기 거절 · Claude 창의 유휴 상태를 확인할 수 없습니다',
        claude_account_unavailable:
          '이어가기 거절 · 선택한 계정을 사용할 수 없습니다'
      });
      projected = {
        ...projected,
        last_activity: {
          kind: 'status',
          text: sentences[reason] ?? `이어가기 거절 · ${reason}`,
          at:
            attempt.finished_at ??
            attempt.result_unconfirmed_since ??
            attempt.started_at
        }
      };
    }
    out[attempt_id] = projected;
  }
  return out;
}

/**
 * Overlay validated live delegation summaries onto one running attempt. The
 * durable identity is handed back to the reader as the conflict boundary;
 * live rows then lead the merge so newer status/activity wins.
 *
 * @param {string} workspace
 * @param {any} attempt
 * @param {unknown} [snapshot]
 * @returns {import('../worker/queue-store.js').DelegationSession[]}
 */
function delegationSessionsForAttempt(
  workspace,
  attempt,
  snapshot = undefined
) {
  const durable = normalizeDelegationSessions(attempt?.delegation_sessions);
  if (!attempt || attempt.status !== 'running') {
    return durable;
  }
  const attempt_id = String(attempt.attempt_id || '');
  // Claude subagents have no monitor directory: the parent stream is their only
  // evidence, and `delegation-store` is where reading it accumulates
  // (UI-2mpn §5.4). Merged here rather than at the call sites so the snapshot
  // overlay and the transcript authorization can never see different rows.
  const delegation_store = delegationStoreOrNull();
  const live = delegation_store
    ? delegation_store.get(workspace, attempt_id).sessions
    : [];
  if (Array.isArray(snapshot)) {
    return normalizeDelegationSessions([...live, ...snapshot, ...durable]);
  }
  try {
    const scanned = readAttemptDelegationStreams(workspace, attempt_id, {
      known_sessions: durable
    });
    return normalizeDelegationSessions([
      ...live,
      ...scanned.sessions,
      ...durable
    ]);
  } catch {
    return normalizeDelegationSessions([...live, ...durable]);
  }
}

/**
 * The process-wide delegation store, or null when no worker runtime exists
 * (the ws handlers are unit-tested without one).
 *
 * @returns {ReturnType<typeof import('../worker/delegation-store.js').createDelegationStore>|null}
 */
function delegationStoreOrNull() {
  try {
    return getWorkerRuntime().delegationStore || null;
  } catch {
    return null;
  }
}

/**
 * Project the non-terminal automatic resolution state (UI-hk74 §4) the row
 * badge reads. Only the fields §9 shows travel: the class that names the badge,
 * the original terminal reason, the retry budget, its next wake, and the last
 * error. `op` stays server-side — it is coordinator input, not display.
 *
 * A record whose `class` is unrecognized projects as absent rather than as a
 * badge nobody can read (fail-quiet, the workflow-contract consumer rule).
 *
 * @param {unknown} raw
 * @returns {{ class: string, origin_reason: string|null, attempts: number, attempt_cap: number, next_at: number|null, last_error: string|null }|null}
 */
function projectAutoResolution(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const value = /** @type {Record<string, unknown>} */ (raw);
  const resolution_class = value.class;
  if (
    typeof resolution_class !== 'string' ||
    !(resolution_class in COMPLETION_AUTO_RESOLUTION_PHASE)
  ) {
    return null;
  }
  return {
    class: resolution_class,
    origin_reason: boundedCompletionText(value.origin_reason, 500),
    attempts: Number.isInteger(value.attempts)
      ? Math.max(0, Number(value.attempts))
      : 0,
    attempt_cap: COMPLETION_RETRY_MAX,
    next_at:
      typeof value.next_at === 'number' && Number.isFinite(value.next_at)
        ? value.next_at
        : null,
    last_error: boundedCompletionText(value.last_error, 500)
  };
}

/**
 * Project the red-base wait record (UI-ty6k §4.3) the row badge reads — only
 * while the intent waits in it. The base-only operation ID binds its log and
 * progress to the coordinator's current run.
 *
 * @param {unknown} phase
 * @param {unknown} raw
 * @returns {{ stage: string, links: string[], head_sha: string|null, base_sha: string|null, operation_id?: string, at: number|null, deadline_at: number|null }|null}
 */
function projectFollowupWait(phase, raw) {
  if (
    phase !== 'waiting_followup' ||
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw)
  ) {
    return null;
  }
  const value = /** @type {Record<string, unknown>} */ (raw);
  if (value.stage !== 'base_verifying' && value.stage !== 'waiting') {
    return null;
  }
  /**
   * @param {unknown} time
   * @returns {number|null}
   */
  const timeOf = (time) =>
    typeof time === 'number' && Number.isFinite(time) ? time : null;
  return {
    stage: value.stage,
    links: Array.isArray(value.links)
      ? value.links
          .filter((link) => typeof link === 'string' && link.length > 0)
          .map((link) => String(link).slice(0, 200))
      : [],
    head_sha: boundedCompletionText(value.head_sha, 64),
    base_sha: boundedCompletionText(value.base_sha, 64),
    ...(value.stage === 'base_verifying' && typeof value.base_op_id === 'string'
      ? { operation_id: value.base_op_id }
      : {}),
    at: timeOf(value.at),
    deadline_at: timeOf(value.deadline_at)
  };
}

/**
 * Project the durable coordinator journal into the bounded UI contract. Raw
 * operations never cross the wire; the client gets only root identity, phase,
 * and pinned evidence. A malformed journal is visible as terminal instead of
 * disappearing.
 *
 * @param {string} workspace_key
 * @param {Record<string, any>} queue
 * @returns {Record<string, any>}
 */
function completionStatusFor(workspace_key, queue) {
  const raw_intents =
    queue.completion_intents &&
    typeof queue.completion_intents === 'object' &&
    !Array.isArray(queue.completion_intents)
      ? queue.completion_intents
      : {};
  /** @type {Record<string, any>} */
  const statuses = {};
  for (const [root_bead_id, raw] of Object.entries(raw_intents)) {
    const value =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    const subject =
      value?.subject &&
      typeof value.subject === 'object' &&
      !Array.isArray(value.subject)
        ? value.subject
        : null;
    const valid =
      value !== null &&
      COMPLETION_PHASES.has(value.phase) &&
      subject !== null &&
      subject.role === 'root' &&
      typeof subject.bead_id === 'string' &&
      subject.bead_id.length > 0;
    if (!valid) {
      statuses[root_bead_id] = {
        root_bead_id,
        phase: 'needs_human',
        subject_role: null,
        subject_bead_id: root_bead_id,
        head_sha: null,
        base_sha: null,
        merged_sha: null,
        active_attempt_id: null,
        failure_stage: 'state',
        failure_reason: 'intent_state_invalid',
        evidence: 'completion_intent_malformed',
        log_path: null,
        terminal_reason: 'intent_state_invalid',
        hold: null,
        auto_resolution: null,
        followup_wait: null
      };
      continue;
    }
    const active_op =
      value.active_op &&
      typeof value.active_op === 'object' &&
      !Array.isArray(value.active_op)
        ? value.active_op
        : null;
    const terminal =
      value.terminal_reason &&
      typeof value.terminal_reason === 'object' &&
      !Array.isArray(value.terminal_reason)
        ? value.terminal_reason
        : null;
    const cleanup =
      queue.cleanup_failed?.[root_bead_id] &&
      typeof queue.cleanup_failed[root_bead_id] === 'object'
        ? queue.cleanup_failed[root_bead_id]
        : null;
    const failure_key = terminal?.failure_key || active_op?.failure_key || null;
    const observe = () =>
      getWorkerRuntime().prObservations.get(workspace_key, root_bead_id);
    let evidence = boundedCompletionText(terminal?.evidence);
    if (evidence === null && cleanup) {
      evidence =
        boundedCompletionText(cleanup.output_tail) ||
        boundedCompletionText(cleanup.detail);
    }
    if (evidence === null) {
      let observed = null;
      try {
        observed = observe();
      } catch {
        observed = null;
      }
      evidence = boundedCompletionText(observed?.verify?.output_tail);
    }
    // The log-reading API's `completion` source calls the same chooser
    // (UI-i8cy §5.3), so the path on the card is the file the popup reads.
    const log_path = completionLogPath(queue, root_bead_id, observe);
    // A wait entered from a hold shows its badge only once it stands
    // (UI-nqbx §4.4): during that wait's base-only verify the row still
    // reads as the hold it came from.
    const raw_wait = value.followup_wait;
    const phase =
      value.phase === 'waiting_followup' &&
      raw_wait?.from_hold === true &&
      raw_wait.stage === 'base_verifying' &&
      value.hold &&
      typeof value.hold === 'object' &&
      !Array.isArray(value.hold)
        ? 'holding'
        : value.phase;
    const raw_hold =
      phase === 'holding' &&
      value.hold &&
      typeof value.hold === 'object' &&
      !Array.isArray(value.hold)
        ? value.hold
        : null;
    const hold = raw_hold
      ? {
          cause: boundedCompletionText(raw_hold.cause, 200),
          reason: boundedCompletionText(raw_hold.reason, 500),
          summary: boundedCompletionText(raw_hold.summary),
          operation_id: boundedCompletionText(raw_hold.operation_id, 200),
          log_path: boundedCompletionText(raw_hold.log_path, 1000),
          head_sha: boundedCompletionText(raw_hold.head_sha, 64),
          at:
            typeof raw_hold.at === 'number' && Number.isFinite(raw_hold.at)
              ? raw_hold.at
              : null
        }
      : null;
    statuses[root_bead_id] = {
      root_bead_id,
      phase,
      subject_role: subject.role,
      subject_bead_id: subject.bead_id,
      head_sha: boundedCompletionText(subject.head_sha, 64),
      base_sha: boundedCompletionText(subject.base_sha, 64),
      merged_sha: boundedCompletionText(subject.merged_sha, 64),
      active_attempt_id: boundedCompletionText(active_op?.attempt_id, 200),
      failure_stage:
        phase === 'holding'
          ? 'verify'
          : boundedCompletionText(failure_key?.stage, 200) ||
            boundedCompletionText(terminal?.stage, 200) ||
            boundedCompletionText(cleanup?.step, 200),
      failure_reason:
        phase === 'holding'
          ? (hold?.reason ?? null)
          : boundedCompletionText(failure_key?.reason, 500) ||
            boundedCompletionText(terminal?.reason, 500) ||
            boundedCompletionText(cleanup?.reason, 500),
      evidence,
      log_path: phase === 'holding' ? (hold?.log_path ?? null) : log_path,
      hold,
      terminal_reason: boundedCompletionText(terminal?.reason, 500),
      auto_resolution:
        phase === 'holding'
          ? null
          : projectAutoResolution(value.auto_resolution),
      followup_wait: projectFollowupWait(value.phase, value.followup_wait),
      // The hold badge without the hold's conversation: nothing ends the
      // base verify early, so `[세션에서 이어가기]` waits for it.
      ...(phase !== value.phase ? { hold_wait_verifying: true } : {})
    };
  }
  return statuses;
}

/** Bytes of operation log the card carries inline. */
const OPERATION_TAIL_BYTES = 2000;

/**
 * Read the tail of an operation log with credentials removed. Bounded by
 * construction — the card shows a tail, the full log stays behind its path.
 *
 * @param {unknown} log_path
 * @returns {string}
 */
function operationOutputTail(log_path) {
  if (typeof log_path !== 'string' || log_path.length === 0) {
    return '';
  }
  try {
    const size = nodeFs.statSync(log_path).size;
    const start = Math.max(0, size - OPERATION_TAIL_BYTES);
    const length = size - start;
    if (length <= 0) {
      return '';
    }
    // One byte before the window too, to know whether the cut fell on a line
    // start.
    const read_from = start > 0 ? start - 1 : 0;
    const raw = Buffer.alloc(size - read_from);
    const fd = nodeFs.openSync(log_path, 'r');
    try {
      nodeFs.readSync(fd, raw, 0, raw.length, read_from);
    } finally {
      nodeFs.closeSync(fd);
    }
    let buffer = start > 0 ? raw.subarray(1) : raw;
    // A cut inside a line drops that fragment: a boundary line cut in half has
    // lost its prefix, and its JSON tail would otherwise read as script output.
    // A boundary line always ends with `\n`, so a window with no newline at all
    // is the tail of one long script line and stays as it is.
    if (start > 0 && raw[0] !== 0x0a) {
      const newline = buffer.indexOf(0x0a);
      if (newline !== -1) {
        buffer = buffer.subarray(newline + 1);
      }
    }
    // The runner's attempt boundary lines are not script output (UI-i8cy
    // §5.2); the same stripper the failure settlement uses keeps them out.
    return sanitizeOutput(stripBoundaryLines(buffer).toString('utf8'));
  } catch {
    return '';
  }
}

export { bridgeProjection };

/**
 * Bind a stopped cleanup to a unique deployment chain in the untrimmed ledger.
 * A later successful deployment may have covered it without being its retry.
 *
 * @param {any} queue
 * @param {string|null} repo
 * @param {Record<string,any>} retained
 * @param {Record<string,any>} [sessions]
 */
export function deploymentProjection(queue, repo, retained, sessions = {}) {
  /** @type {Record<string,any>} */
  const operations = queue.repo_operations || {};
  const selected = { ...retained };
  const cleanup_failed = { ...queue.cleanup_failed };
  /** @type {Map<string,string[]>} */
  const successors = new Map();
  /** @type {Map<string,any>} */
  const displays = new Map();
  /** @type {Set<string>} */
  const history = new Set();
  for (const [id, record] of Object.entries(operations)) {
    if (record?.retry_of) {
      const ids = successors.get(record.retry_of) || [];
      ids.push(id);
      successors.set(record.retry_of, ids);
    }
  }
  const rows = Array.isArray(queue.pr_wait) ? [...queue.pr_wait] : [];
  const pending_beads = new Set(rows.map((row) => row?.bead_id));
  // After cleanup the retained operations are the only remaining witnesses.
  // Never bring a completely trimmed chain back into the history.
  for (const [id, record] of Object.entries(operations)) {
    if (
      record?.kind !== 'deploy' ||
      record.repo_id !== repo ||
      record.retry_of ||
      !Array.isArray(record.subjects) ||
      !(
        successors.has(id) ||
        record.superseded_by ||
        record.retry?.consumed_key
      )
    ) {
      continue;
    }
    for (const subject of record.subjects) {
      if (subject?.bead_id && !pending_beads.has(subject.bead_id)) {
        rows.push({
          bead_id: subject.bead_id,
          merge_sha: subject.merged_sha,
          target_base: record.target_base,
          history_root: id
        });
      }
    }
  }
  for (const row of rows) {
    if (!row || !repo || !/^[0-9a-f]{40}$/.test(row.merge_sha)) {
      continue;
    }
    const { bead_id, merge_sha } = row;
    const failure = cleanup_failed[bead_id];
    const stop =
      !row.history_root &&
      failure?.step === 'repo_operations' &&
      failure.deploy_operation_id
        ? failure
        : null;
    // A retry may outlive the cleanup failure entry. Only a unique root
    // bearing the exact subject can anchor such an unpinned display.
    let origin = row.history_root || stop?.deploy_operation_id;
    if (!origin) {
      const roots = Object.keys(operations).filter((id) => {
        const candidate = operations[id];
        return (
          candidate?.repo_id === repo &&
          candidate.kind === 'deploy' &&
          !candidate.retry_of &&
          candidate.source !== 'manual' &&
          (!row.target_base || candidate.target_base === row.target_base) &&
          (successors.has(id) ||
            candidate.retry?.consumed_key ||
            candidate.state === 'retry_pending' ||
            candidate.superseded_by) &&
          Array.isArray(candidate.subjects) &&
          candidate.subjects.some(
            (/** @type {any} */ subject) =>
              subject?.bead_id === bead_id && subject.merged_sha === merge_sha
          )
        );
      });
      if (roots.length !== 1) {
        continue;
      }
      [origin] = roots;
    }
    const parents = new Set();
    while (operations[origin]?.retry_of && !parents.has(origin)) {
      parents.add(origin);
      origin = operations[origin].retry_of;
    }
    const request = operations[origin];
    if (
      !origin ||
      !request ||
      parents.has(origin) ||
      (row.target_base && row.target_base !== request.target_base)
    ) {
      continue;
    }
    const { target_base, target_sha } = request;
    /** @param {any} record */
    const valid = (record) =>
      record?.schema === 1 &&
      record.repo_id === repo &&
      record.kind === 'deploy' &&
      record.target_base === target_base &&
      !!record.attempt_id &&
      /^[0-9a-f]{40}$/.test(record.target_sha);
    /** @type {Set<string>} */
    const seen = new Set();
    let id = origin;
    let covered = false;
    while (valid(operations[id]) && !seen.has(id)) {
      const record = operations[id];
      const next = successors.get(id) || [];
      if (
        next.length > 1 ||
        record.source === 'manual' ||
        (record.target_sha !== target_sha && record.target_sha !== merge_sha) ||
        !Array.isArray(record.subjects) ||
        record.subjects.some(
          (/** @type {any} */ subject) =>
            subject?.bead_id === bead_id && subject.merged_sha !== merge_sha
        )
      ) {
        break;
      }
      seen.add(id);
      if (record.superseded_by && record.superseded_by !== next[0]) {
        const success = operations[record.superseded_by];
        if (
          (record.state !== 'failed' &&
            record.covered_by !== record.superseded_by) ||
          next.length ||
          !valid(success) ||
          success.state !== 'succeeded' ||
          (success.superseded_by && !record.covered_by) ||
          seen.has(record.superseded_by)
        ) {
          break;
        }
        id = record.superseded_by;
        covered = true;
      } else if (next.length) {
        if (record.state !== 'failed') {
          break;
        }
        id = next[0];
        continue;
      }
      const current = operations[id];
      if (
        row.history_root &&
        !selected[id] &&
        ![...seen].some((past) => selected[past])
      ) {
        break;
      }
      if (
        !['queued', 'running', 'retry_pending', 'failed', 'succeeded'].includes(
          current.state
        )
      ) {
        break;
      }
      // Adapt the PR request to the shared deployment identity check. The
      // cleanup is pinned to the original operation, not to the latest log.
      const attempt_id = request.attempt_id;
      const display = quickfixDeployDisplay(
        operations,
        /** @type {any} */ ({
          attempt_id,
          bead_id,
          target_base,
          repo,
          quickfix_landing: {
            head_sha: merge_sha,
            deploy_operation_id: origin,
            deploy_wait: {
              repo,
              bead_id,
              attempt_id,
              target_base,
              merged_sha: merge_sha,
              operation_id: origin,
              state: 'queued'
            }
          }
        }),
        repo
      );
      if (
        !display ||
        (!covered && display.id !== id) ||
        (stop && !seen.has(stop.deploy_operation_id))
      ) {
        break;
      }
      const previous = displays.get(id);
      const evidence = previous?.evidence || [];
      for (const past of seen) {
        if (past !== id && !history.has(past)) {
          history.add(past);
          const failed = operations[past];
          evidence.push(
            sanitizeOutput(
              [
                past,
                failed.failure?.code,
                failed.failure?.detail,
                failed.log_path
              ]
                .filter(Boolean)
                .join('\n')
            )
          );
        }
      }
      if (
        stop &&
        (stop.deploy_operation_id !== id || current.state !== 'failed')
      ) {
        evidence.push(
          sanitizeOutput(
            [
              stop.reason,
              stop.summary,
              stop.detail,
              stop.output_tail,
              stop.log_path
            ]
              .filter(Boolean)
              .join('\n')
          )
        );
      }
      selected[id] = current;
      displays.set(id, {
        subjects: [
          ...(previous?.subjects || []),
          { bead_id, merged_sha: merge_sha }
        ],
        evidence,
        covered,
        retry:
          !covered &&
          (origin !== id ||
            display.retried ||
            current.state === 'retry_pending' ||
            !!current.retry_of),
        invocation: covered ? null : display
      });
      if (!stop) {
        break;
      }
      if (current.state === 'failed' && stop.deploy_operation_id !== id) {
        cleanup_failed[bead_id] = {
          ...stop,
          deploy_operation_id: id,
          reason: current.failure?.code || 'deploy_failed',
          failure_code: current.failure?.code,
          summary: sanitizeOutput(current.failure?.detail),
          detail: null,
          output_tail: null,
          log_path: current.log_path
        };
      } else if (current.state === 'succeeded') {
        // Only the cleanup owner can clear the stop. A successful run settles
        // the deployment, but its continuation may not have been claimed.
        cleanup_failed[bead_id] = {
          step: stop.step,
          at: stop.at,
          deploy_operation_id: id,
          reason: ''
        };
      } else if (
        ['queued', 'running', 'retry_pending'].includes(current.state)
      ) {
        delete cleanup_failed[bead_id];
      }
      break;
    }
  }
  for (const id of history) {
    delete selected[id];
  }
  const repo_operations = projectRepoOperations(selected, sessions, operations);
  for (const card of repo_operations) {
    const wait = queue.fix_waits?.[repoOperationRowKey(card.operation_id)];
    if (
      card.execution_hold === 'deployment_unconfirmed' &&
      wait?.state === 'waiting'
    ) {
      card.resolve.fix_wait = `수정 대기 · ${wait.bead_id}`;
    }
    const display = displays.get(card.operation_id);
    if (display) {
      card.deployment = display;
    }
  }
  return { repo_operations, cleanup_failed };
}

/**
 * Retention limits history. Active work must still be visible when newer
 * completions have pushed it out of the recent cards.
 *
 * @param {any} overlaid
 * @param {string|null} repo_id
 * @param {Record<string,any>} retained
 * @param {Record<string,any>} sessions
 * @param {Map<string,{position:number|null, reason:string}>} [waits]
 * @param {{operation_id:string,bead_ids:string[]}[]} [targets]
 */
export function repoOperationSnapshot(
  overlaid,
  repo_id,
  retained,
  sessions,
  waits = new Map(),
  targets = []
) {
  const cancellable = new Map(targets.map((t) => [t.operation_id, t.bead_ids]));
  const selected = { ...retained };
  const journal = /** @type {import('../worker/queue-store.js').Queue} */ (
    overlaid
  );
  // Retention uses request time. A just-cancelled retry can be days older.
  /** @type {string[]} */
  const cancelled = [];
  for (const [id, op] of Object.entries(journal.repo_operations || {})) {
    const schedule =
      op?.failure?.code === 'condition_wait'
        ? conditionWaitSchedule(
            journal.repo_operations,
            id,
            conditionWaitPolicy()
          )
        : null;
    if (
      repo_id &&
      op?.repo_id === repo_id &&
      op.state === 'cancelled' &&
      !op.superseded_by
    ) {
      cancelled.push(id);
    }
    if (
      repo_id &&
      op?.repo_id === repo_id &&
      ['verify', 'deploy'].includes(op.kind) &&
      !op.superseded_by &&
      (op.execution_hold ||
        (schedule && conditionWaitState(schedule, Date.now()) !== 'expired') ||
        ['queued', 'retry_pending', 'running'].includes(op.state))
    ) {
      selected[id] = op;
    }
  }
  const records = journal.repo_operations;
  cancelled.sort(
    (a, b) => (records[b].finished_at ?? 0) - (records[a].finished_at ?? 0)
  );
  for (const id of cancelled.slice(0, REPO_OPERATIONS_RECENT)) {
    selected[id] = records[id];
  }
  const result = deploymentProjection(overlaid, repo_id, selected, sessions);
  for (const card of result.repo_operations) {
    if (!repo_id || card.repo_id !== repo_id) {
      continue;
    }
    const op = journal.repo_operations[card.operation_id];
    if (cancellable.has(card.operation_id)) {
      card.cancel_bead_ids = cancellable.get(card.operation_id);
    }
    const wait = waits.get(card.operation_id);
    if (wait) {
      card.wait = wait;
    }
    const impact = operationImpact(journal.repo_operations, op);
    if (Array.isArray(op.subjects) || impact.bead_ids.length) {
      card.affected_bead_ids = impact.bead_ids;
    }
    if (impact.prs.length) {
      card.prs = impact.prs;
    }
  }
  // Receipts survive card retention and bind an unconfirmed click to its run.
  const blocked_by = Object.values(journal.repo_operations || {}).find(
    (row) =>
      row.repo_id === repo_id && row.execution_hold === 'cleanup_unconfirmed'
  );
  const manual_deploy_requests = (journal.manual_deploy_requests || [])
    .filter((row) => row.repo_id === repo_id)
    .map((row) => {
      const run = row.execution_id
        ? journal.repo_operations[row.execution_id]
        : null;
      const linked =
        run &&
        run.kind === 'deploy' &&
        run.source === 'manual' &&
        run.manual_request === row.operation_id &&
        run.repo_id === row.repo_id
          ? run
          : null;
      return {
        operation_id: row.operation_id,
        request_id: row.request_id,
        repo_id: row.repo_id,
        placement: row.placement,
        order: row.order,
        requested_at: row.requested_at,
        execution_id: linked ? row.execution_id : null,
        ...(linked?.superseded_by
          ? { superseded_by: linked.superseded_by }
          : {}),
        ...(!row.execution_id && waits.has(row.operation_id)
          ? { wait: waits.get(row.operation_id) }
          : {}),
        ...(cancellable.has(row.operation_id)
          ? { cancel_bead_ids: cancellable.get(row.operation_id) }
          : {}),
        state:
          row.cancelled_at !== undefined
            ? 'cancelled'
            : row.failure
              ? 'failed'
              : linked?.execution_hold
                ? 'unknown'
                : (linked?.state ?? (row.execution_id ? 'unknown' : 'queued')),
        target_sha: linked?.target_sha ?? null,
        reason:
          (row.cancelled_at !== undefined ? 'user_request' : null) ??
          row.failure ??
          (row.execution_id && !linked ? 'execution_unconfirmed' : null) ??
          linked?.hold_reason ??
          linked?.failure?.code ??
          (!row.execution_id ? blocked_by?.hold_reason : null) ??
          null
      };
    });
  return { ...result, manual_deploy_requests };
}

/**
 * Project the durable RepoOperation records as UI cards (master spec §10).
 *
 * Each card carries kind, target SHA/tree, script path and blob, elapsed time,
 * state, a sanitized output tail, the full log path, and the exit code. It also
 * carries `failure_kind` — the pinned contract's classification — so the client
 * can NAME the failure without deciding for itself what it is. There is still
 * no retry affordance — after the one automatic `script_retry` a failure is
 * terminal (UI-s582 §2) — but a failed MANUAL deploy carries its
 * `[세션에서 이어가기]` material (UI-jbl1 §3.3): whether it is a terminal
 * failure the button stands on, and the row's conversation record as the
 * same view the lane cards read, so the drawer judges a live conversation with
 * `tile-resolve.js` rather than a rule of its own.
 *
 * @param {unknown} operations
 * @param {Record<string, any>} [interactive_sessions] - The decorated records.
 * @param {Record<string,any>} [journal] - Including predecessors omitted from recent history.
 * @returns {Record<string, any>[]}
 */
function projectRepoOperations(
  operations,
  interactive_sessions = {},
  journal = {}
) {
  if (!operations || typeof operations !== 'object') {
    return [];
  }
  /** @type {Record<string, any>[]} */
  const cards = [];
  for (const [operation_id, raw] of Object.entries(
    /** @type {Record<string, any>} */ (operations)
  )) {
    // `schema` is the durable record marker the store's normalizer writes; a
    // row without it is unreadable and is dropped rather than half-projected.
    if (!raw || typeof raw !== 'object' || raw.schema !== 1) {
      continue;
    }
    const terminal_failure = raw.state === 'failed';
    const failure = raw.failure || null;
    const schedule =
      failure?.code === 'condition_wait'
        ? conditionWaitSchedule(journal, operation_id, conditionWaitPolicy())
        : null;
    cards.push({
      operation_id,
      kind: raw.kind,
      repo_id: raw.repo_id,
      target_base: raw.target_base,
      target_sha: raw.target_sha,
      target_tree: raw.target_tree,
      effective_base_sha: raw.effective_base_sha,
      script_path: raw.script_path ?? null,
      script_blob_sha: raw.script_blob_sha,
      script_mode: raw.script_mode,
      ...(raw.timeout_mode
        ? { timeout_mode: raw.timeout_mode, timeout_ms: raw.timeout_ms }
        : {}),
      ...(['running', 'queued', 'retry_pending'].includes(raw.state) ||
      raw.execution_hold ||
      schedule
        ? { attempt_id: raw.attempt_id }
        : {}),
      // The running invocation's identity and any pending cancel request
      // (UI-v474): the 취소 click echoes `run_started_at` and `run_pid` so the
      // server can refuse a request aimed at another invocation, even one that
      // started in the same second.
      ...(raw.state === 'running' &&
      Number.isFinite(raw.process_identity?.started_at)
        ? {
            run_started_at: raw.process_identity.started_at,
            ...(Number.isInteger(raw.process_identity?.pid)
              ? { run_pid: raw.process_identity.pid }
              : {})
          }
        : {}),
      ...(Number.isFinite(raw.cancel_request?.at)
        ? { cancel_requested_at: raw.cancel_request.at }
        : {}),
      ...(typeof raw.cancellation_reason === 'string'
        ? { cancellation_reason: raw.cancellation_reason }
        : {}),
      ...(raw.execution_hold === 'deployment_unconfirmed' &&
      Number.isFinite(raw.early_diagnosis_at)
        ? { early_diagnosis_at: raw.early_diagnosis_at }
        : {}),
      ...(raw.execution_hold
        ? { execution_hold: raw.execution_hold, hold_reason: raw.hold_reason }
        : {}),
      state: raw.state,
      requested_at: raw.requested_at,
      started_at: raw.started_at,
      finished_at: raw.finished_at,
      elapsed_ms:
        typeof raw.started_at === 'number'
          ? (typeof raw.finished_at === 'number'
              ? raw.finished_at
              : Date.now()) - raw.started_at
          : null,
      exit_code: raw.exit_code,
      signal: raw.signal,
      log_path: raw.log_path,
      log_digest: raw.log_digest,
      output_tail: terminal_failure ? operationOutputTail(raw.log_path) : '',
      subjects: Array.isArray(raw.subjects) ? raw.subjects : [],
      failure: failure
        ? {
            code: failure.code,
            fingerprint: failure.fingerprint,
            detail: sanitizeOutput(failure.detail),
            ...(terminal_failure &&
            raw.kind === 'deploy' &&
            failure.code === 'condition_wait'
              ? { summary: sanitizeOutput(failure.summary).trim() }
              : {}),
            interrupted: failure.interrupted === true,
            ...(failure.evidence_confirmed === true
              ? { evidence_confirmed: true }
              : {}),
            ...(failure.fetch_failure
              ? { fetch_failure: failure.fetch_failure }
              : {}),
            ...(Number.isFinite(failure.elapsed_ms)
              ? { elapsed_ms: failure.elapsed_ms }
              : {})
          }
        : null,
      failure_kind: failure ? classifyRepoOperationFailure(raw) : null,
      // Pre- vs post-merge verify (master spec §9.2) decides which resolve
      // wording the card offers. A post-merge verify runs against the merged
      // commit, so its bound target is no longer the PR head it was cut from.
      verify_stage:
        raw.kind !== 'verify'
          ? null
          : (raw.verify_stage ??
            (typeof raw.target_sha === 'string' &&
            typeof raw.verify_head_sha === 'string' &&
            raw.target_sha !== raw.verify_head_sha
              ? 'post_merge'
              : 'pre_merge')),
      retry: {
        status: normalizeScriptRetry(raw).status,
        ...(Number.isFinite(raw.retry?.first_failed_at)
          ? { first_failed_at: raw.retry.first_failed_at }
          : {}),
        first_fingerprint: raw.retry?.first_fingerprint || null,
        // The failure the FIRST attempt died of, so a consumed retry whose
        // second failure differs can name what changed (UI-s582 §2). Sanitized
        // exactly like the terminal failure it sits beside.
        first_failure: raw.retry?.first_failure
          ? {
              code: raw.retry.first_failure.code,
              fingerprint: raw.retry.first_failure.fingerprint,
              detail: sanitizeOutput(raw.retry.first_failure.detail),
              interrupted: raw.retry.first_failure.interrupted === true,
              ...(raw.retry.first_failure.evidence_confirmed === true
                ? { evidence_confirmed: true }
                : {})
            }
          : null,
        blocked_reason: raw.retry?.blocked_reason || null,
        absorbed: raw.retry?.absorbed || null
      },
      superseded_by: raw.superseded_by,
      ...(schedule && conditionWaitState(schedule, Date.now()) !== 'expired'
        ? { condition_wait: true, next_retry_at: schedule.next_at }
        : {}),
      ...(raw.target === 'base_only' ? { target: raw.target } : {}),
      // Who asked for this operation: `manual` is the verify or deploy
      // click, everything else is the Worker's own work.
      source: raw.source === 'manual' ? 'manual' : 'automatic',
      // A `자동 진행` rerun (UI-19sj §3.5) is no person's click, whatever its
      // lane; absent on every other record.
      ...(raw.auto_proceed === true ? { auto_proceed: true } : {}),
      // A human acknowledged this failed row (UI-q0uy §4.6-2). Projected so the
      // client can drop it from the 해결 필요 tally without inventing its own
      // notion of "handled".
      dismissed: raw.dismissed ?? null,
      // After-ladder recovery evidence (UI-3vvi): classification and the
      // single repair handoff, verbatim from the ledger; absent on legacy rows
      // so the client renders nothing (fail-quiet).
      ...(raw.recovery && typeof raw.recovery === 'object'
        ? { recovery: structuredClone(raw.recovery) }
        : {}),
      resolve: repoOperationResolveMaterial(
        operation_id,
        raw,
        interactive_sessions
      )
    });
  }
  cards.sort(
    (left, right) =>
      (right.requested_at || 0) - (left.requested_at || 0) ||
      left.operation_id.localeCompare(right.operation_id)
  );
  return cards;
}

/**
 * Whether an attachment runs for the workspace; a throwing registry is false.
 *
 * @param {string} workspace_key
 * @returns {boolean}
 */
function workerAttachedOrFalse(workspace_key) {
  try {
    return workerAttached(workspace_key);
  } catch {
    return false;
  }
}

/**
 * The public session-inquiry rows (UI-gske §3.3, §3.4): each row as stored,
 * minus the server's resume bookkeeping, plus its registered session's
 * Discord thread (found by session id like a conversation record's) and the
 * row's conversation records as lane-card views.
 *
 * @param {unknown} raw
 * @param {Record<string, any>} interactive_sessions - Already decorated.
 * @param {Map<string, { url: string|null }>|null|undefined} threads
 * @returns {Record<string, Record<string, any>>}
 */
function projectSessionInquiries(raw, interactive_sessions, threads) {
  /** @type {Record<string, Record<string, any>>} */
  const out = {};
  if (!raw || typeof raw !== 'object') {
    return out;
  }
  for (const [id, row] of Object.entries(
    /** @type {Record<string, any>} */ (raw)
  )) {
    if (!row || typeof row !== 'object') {
      continue;
    }
    const row_key = sessionInquiryRowKey(id);
    /** @type {Record<string, any>} */
    const shown = { ...row };
    delete shown.auto_resume_consumed;
    out[id] = {
      ...shown,
      discord_url: threads?.get(row.session_id)?.url || null,
      interactive_sessions: Object.entries(interactive_sessions || {})
        .filter(([, record]) => record?.bead_id === row_key)
        .map(([key, record]) => ({
          key,
          kind: record.kind,
          provider: record.provider,
          session_id: record.session_id ?? null,
          mode: record.mode ?? null,
          source: record.source ?? null,
          fallback_reason: record.fallback_reason ?? null,
          attempt_id: record.attempt_id ?? null,
          tmux_session: record.tmux_session,
          tmux_window: record.tmux_window,
          state: record.state,
          settled_at: record.settled_at ?? null,
          launched_at: record.launched_at,
          discord_url: record.discord_url ?? null,
          discord_state: record.discord_state,
          discord_pending: record.discord_pending === true,
          turn_state: record.turn_state ?? null,
          turn_state_since: record.turn_state_since ?? null,
          last_message: record.last_message ?? null,
          conversation: record.conversation ?? null,
          closing: record.state === 'exiting' || record.settled_at != null
        }))
    };
  }
  return out;
}

/**
 * One repo-operation card's `[세션에서 이어가기]` material (UI-jbl1 §3.3): a
 * terminal failure flag (a failed manual deploy no successor or person has
 * answered), and the row's conversation records as lane-card views.
 *
 * @param {string} operation_id
 * @param {Record<string, any>} raw
 * @param {Record<string, any>} interactive_sessions
 * @returns {{ terminal_failure: boolean, interactive_sessions: Record<string, any>[] }}
 */
function repoOperationResolveMaterial(operation_id, raw, interactive_sessions) {
  const row_key = repoOperationRowKey(operation_id);
  return {
    terminal_failure:
      failedManualOperation(
        { repo_operations: { [operation_id]: raw } },
        operation_id
      ) !== null,
    interactive_sessions: Object.entries(interactive_sessions || {})
      .filter(
        ([, record]) =>
          record?.bead_id === row_key ||
          record?.shared_resolution?.operations.includes(operation_id)
      )
      .map(([key, record]) => ({
        key,
        ...(record.shared_resolution
          ? {
              shared_resolution: record.shared_resolution,
              related: record.bead_id !== row_key
            }
          : {}),
        kind: record.kind,
        provider: record.provider,
        session_id: record.session_id ?? null,
        mode: record.mode ?? null,
        source: record.source ?? null,
        fallback_reason: record.fallback_reason ?? null,
        attempt_id: record.attempt_id ?? null,
        tmux_session: record.tmux_session,
        tmux_window: record.tmux_window,
        state: record.state,
        settled_at: record.settled_at ?? null,
        launched_at: record.launched_at,
        discord_url: record.discord_url ?? null,
        discord_state: record.discord_state,
        discord_pending: record.discord_pending === true,
        turn_state: record.turn_state ?? null,
        startup_wait: record.startup_wait,
        turn_state_since: record.turn_state_since ?? null,
        last_message: record.last_message ?? null,
        conversation:
          record.bead_id === row_key ? (record.conversation ?? null) : null,
        closing: record.state === 'exiting' || record.settled_at != null
      }))
  };
}

/**
 * This workspace's session-held beads for one snapshot (UI-0a2m). A synchronous
 * SIDE-EFFECT-FREE cache read — decoration runs on every reply and fanout, so
 * it must never itself spawn a scan. Freshness is owned elsewhere: the
 * subscribe-time `refresh` in {@link handleSubscribeWorkerQueue} and the
 * monitor module's periodic driver, whose fill completion re-pushes this
 * workspace's snapshot. Fail-quiet — a broken cache must not block the
 * snapshot.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue - The snapshot whose lanes/attempts
 * define the exclusion set.
 * @returns {Array<Record<string, unknown>>}
 */
function sessionActiveRows(workspace_key, queue) {
  try {
    return SESSION_FINISH_SENT.decorate(
      workspace_key,
      getWorkerRuntime().runnableCache.sessionActivePeek(
        workspace_key,
        sessionExcludedBeadIds(queue)
      ) || []
    );
  } catch (err) {
    log('session_active lookup failed for %s: %o', workspace_key, err);
    return [];
  }
}

/**
 * The `session_ownership` decoration of one snapshot (UI-68r5 §3.4): for each
 * Bead whose latest implementation attempt a session could take over, its
 * live external waits, its session row's status and current `session_ref`,
 * and its own Worker conversation sessions. The session rows are read with NO
 * exclusion — the exclusion is what this material decides — and the wait
 * records raw, so the owning session is known. A snapshot with no such Bead
 * reads nothing. Fail-quiet: an unreadable source is no evidence, and the
 * card draws as it did (§3.5).
 *
 * @param {string} workspace_key
 * @param {Record<string, any>} queue - The public projection being decorated.
 * @returns {Record<string, import('../../app/utils/active-attempts.js').SessionOwnershipMaterial>}
 */
function sessionOwnershipFor(workspace_key, queue) {
  const attempts = /** @type {Record<string, any>} */ (queue.attempts || {});
  if (sessionGuardedBeadIds(attempts).size === 0) {
    return {};
  }
  /** @type {any[]} */
  let external_waits = [];
  try {
    external_waits =
      getWorkerRuntime().externalWaitStore.list(workspace_key) || [];
  } catch (err) {
    log('session ownership wait read failed for %s: %o', workspace_key, err);
  }
  /** @type {any[]} */
  let session_rows = [];
  try {
    session_rows =
      getWorkerRuntime().runnableCache.sessionActivePeek(workspace_key, []) ||
      [];
  } catch (err) {
    log('session ownership row read failed for %s: %o', workspace_key, err);
  }
  return sessionOwnershipMaterial({
    attempts,
    external_waits,
    session_rows,
    interactive_sessions: queue.interactive_sessions
  });
}

/**
 * One bead's TRANSFERRED attempt records, or an empty list (§7).
 *
 * `readAttemptsForBead` returns the union of the live queue and the record
 * tree; the live half is already in the projection, so only the ids the
 * projection lacks survive the caller's dedupe.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @returns {any[]}
 */
function transferredAttemptsFor(workspace_key, bead_id) {
  try {
    const store = getWorkerRuntime().queueStore;
    if (typeof store.readAttemptsForBead !== 'function') {
      return [];
    }
    return store.readAttemptsForBead(workspace_key, bead_id);
  } catch {
    return [];
  }
}

/**
 * Attach the declared scope to each `session_active` row (UI-anna §3.1), the
 * same additive shape `withRunnableScope` gives a runnable row.
 *
 * The value is COPIED from the `bead_scope` decoration this same snapshot
 * carries rather than peeked again: {@link beadScopeFor} already read those
 * rows through the candidate ladder — `[spec_id, plan_path?]` at the pinned
 * base, else the description's `## scope` section — and one ladder is what
 * makes 세션 착수 → 큐 적재 leave the overlap verdict alone. `null` (unreadable)
 * and a missing entry both leave the field off — absence is 판정 불가, never
 * "no scope".
 *
 * @param {Array<Record<string, unknown>>} rows
 * @param {Record<string, { scope: string[], artifacts: string[] }|null>} bead_scope
 * @returns {Array<Record<string, unknown>>}
 */
function withSessionScope(rows, bead_scope) {
  return rows.map((row) => {
    const bead_id = typeof row.bead_id === 'string' ? row.bead_id : '';
    const entry = bead_id.length > 0 ? bead_scope[bead_id] : undefined;
    if (!entry || !Array.isArray(entry.scope)) {
      return row;
    }
    return { ...row, scope: entry.scope };
  });
}

/**
 * Give every public provider target the probe boundary the prober keeps.
 *
 * The workspace's effective hold already arrives projected (UI-3v1h §5.5).
 * The prober persists `next_probe_at` before it arms each timer, so that
 * value wins. A target it has not scheduled yet reads the prober's own delay
 * rule — a usage limit's reset plus grace (or one unknown-reset wait per
 * rearm), an outage's first backoff step — with no rearm or 24h cap: the
 * prober keeps re-probing a usage limit for as long as the hold stands
 * (UI-inge). A boundary already past, and an account-unresolved usage limit
 * (never probed), get none.
 *
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function publicProviderHolds(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  /** @type {Record<string, any>} */
  const holds = {};
  for (const [runner, raw_hold] of Object.entries(value)) {
    if (
      !raw_hold ||
      typeof raw_hold !== 'object' ||
      Array.isArray(raw_hold) ||
      typeof raw_hold.since !== 'number' ||
      !Array.isArray(raw_hold.targets)
    ) {
      continue;
    }
    const targets = raw_hold.targets.map((/** @type {any} */ target) => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) {
        return target;
      }
      if (
        typeof target.next_probe_at === 'number' &&
        Number.isFinite(target.next_probe_at)
      ) {
        return { ...target };
      }
      /** @type {number|null} */
      let next_probe_at = null;
      const now = Date.now();
      if (target.kind === 'usage_limit') {
        if (target.account !== null) {
          const candidate =
            typeof target.resets_at === 'number'
              ? target.resets_at + usageResetGraceMs()
              : raw_hold.since +
                (Math.max(0, Number(target.rearm_count) || 0) + 1) *
                  usageUnknownResetMs();
          next_probe_at = candidate > now ? candidate : null;
        }
      } else if (target.kind === 'outage') {
        const candidate = raw_hold.since + outageBackoffMs()[0];
        next_probe_at = candidate > now ? candidate : null;
      }
      return next_probe_at === null
        ? { ...target }
        : { ...target, next_probe_at };
    });
    holds[runner] = { ...raw_hold, targets };
  }
  return holds;
}

/**
 * @typedef {Object} WithdrawnBead
 * @property {string} attempt_id - The withdrawn attempt.
 * @property {number} at - Epoch ms of the ✕.
 * @property {string} from_status - The attempt status the ✕ found.
 * @property {string|null} from_cause - The attempt cause the ✕ found.
 * @property {string|null} worktree_path - The kept worktree's path, or null
 * when no attachment can name it.
 * @property {boolean} worktree_present - Whether that directory is there now.
 * @property {string} branch - The kept branch's name.
 * @property {boolean} has_session - Whether a session record survives, i.e.
 * putting the bead back in a lane can continue the same session.
 */

/**
 * The `⏏ 내려옴` chip material (2026-10-01 stall-reconcile D8): every bead
 * whose LATEST implementation attempt was taken off with ✕, with when and
 * from what state, and the worktree and branch it kept. Read off the raw
 * attempts because a withdrawn `paused` record holds no 실행중 seat, so the
 * push retention drops it once its bead stands in no lane. A newer attempt or
 * a discard (the record turns `discarded`) removes the entry; whether the bead
 * is still an open candidate is the client's own knowledge. Fail-quiet and
 * non-persisted: null when no bead qualifies, and an unreadable worktree reads
 * as absent.
 *
 * @param {string} workspace_key
 * @param {unknown} attempts
 * @returns {Record<string, WithdrawnBead>|null}
 */
function withdrawnBeadsFor(workspace_key, attempts) {
  /** @type {Record<string, WithdrawnBead>} */
  const out = {};
  const records =
    attempts && typeof attempts === 'object' && !Array.isArray(attempts)
      ? /** @type {Record<string, any>} */ (attempts)
      : {};
  for (const [bead_id, attempt] of latestImplementationAttempts(records)) {
    if (!isWithdrawnAttempt(attempt)) {
      continue;
    }
    /** @type {string|null} */
    let worktree_path = null;
    let worktree_present = false;
    try {
      worktree_path = workerWorktreePath(workspace_key, bead_id);
      worktree_present = workerWorktreeExists(workspace_key, bead_id);
    } catch {
      worktree_path = null;
      worktree_present = false;
    }
    out[bead_id] = {
      attempt_id: attempt.attempt_id,
      at: attempt.withdrawn.at,
      from_status: attempt.withdrawn.from_status,
      from_cause: attempt.withdrawn.from_cause ?? null,
      worktree_path,
      worktree_present,
      branch: branchForBead(bead_id),
      has_session:
        typeof attempt.session_id === 'string' && attempt.session_id.length > 0
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * `impl_actor`를 붙인 종료 attempt 하나의 **복사본** (UI-ys18 §5.1).
 *
 * 해석 정본은 프리셋 비교 화면과 같은 순수 `implActorOf`다. 내부 필드 제거
 * 전에 불려야 한다 — `receipt_check`가 사라진 뒤에 계산하면 언제나 `missing`이
 * 된다. `missing`은 필드 자체를 만들지 않는다: 없는 chip이 틀린 chip보다 낫고,
 * 옛 서버 payload와 같은 부재 호환 경로를 클라이언트가 그대로 쓴다.
 *
 * 살아 있는 실행(`running`)과 영속 원본은 건드리지 않는다.
 *
 * @param {any} attempt
 * @returns {any}
 */
function withImplActor(attempt) {
  if (
    !attempt ||
    typeof attempt !== 'object' ||
    Array.isArray(attempt) ||
    attempt.status === 'running'
  ) {
    return attempt;
  }
  /** @type {ReturnType<typeof implActorOf>|null} */
  let actor = null;
  try {
    actor = implActorOf(attempt.receipt_check);
  } catch {
    return attempt;
  }
  if (!actor || actor.kind === 'missing') {
    return attempt;
  }
  return { ...attempt, impl_actor: actor };
}

/**
 * `attempts` 맵 전체에 같은 장식을 적용한 복사본 (UI-ys18 §5.1).
 *
 * @param {unknown} attempts
 * @returns {Record<string, any>}
 */
function attemptsWithImplActor(attempts) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!attempts || typeof attempts !== 'object' || Array.isArray(attempts)) {
    return out;
  }
  for (const [attempt_id, attempt] of Object.entries(
    /** @type {Record<string, any>} */ (attempts)
  )) {
    out[attempt_id] = withImplActor(attempt);
  }
  return out;
}

/**
 * The quick_fix landing deploy failures the server judges (UI-1fss §4.2),
 * keyed by Bead, naming the failed deploy run: the one judgment
 * (`landingDeployFailure`) the card's `[세션에서 이어가기]` reads, so neither
 * tab re-derives it from the trimmed attempts and operations. Read from the
 * untrimmed raw queue.
 *
 * @param {Record<string, any>} raw_queue
 * @returns {Record<string, string>}
 */
function landingDeployFailuresOf(raw_queue) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const attempt of Object.values(raw_queue.attempts || {})) {
    const bead_id = /** @type {any} */ (attempt)?.bead_id;
    if (
      typeof bead_id !== 'string' ||
      /** @type {any} */ (attempt).quickfix_lane !== true ||
      Object.hasOwn(out, bead_id)
    ) {
      continue;
    }
    const failure = landingDeployFailure(raw_queue, bead_id);
    if (failure) {
      out[bead_id] = failure.operation_id;
    }
  }
  return out;
}

/**
 * Match the planner's impl_retry notes to both observed child launches.
 * A reservation alone is not evidence that the next account ran.
 *
 * @param {string} root
 * @param {Record<string, any>} attempt
 */
function childSwitchSummary(root, attempt) {
  const sessions = attempt.delegation_sessions;
  if (!Array.isArray(sessions)) {
    return '';
  }
  const calls = new Set(
    sessions
      .filter(
        (s) =>
          s?.provider === 'codex' &&
          s.role === 'implementation' &&
          typeof s.launch_id === 'string' &&
          s.launch_id
      )
      .map((s) => s.launch_id)
  );
  if (calls.size < 2) {
    return '';
  }
  const notes = peekWorkspaceSnapshot(root)?.id_index.get(
    attempt.bead_id
  )?.notes;
  if (typeof notes !== 'string') {
    return '';
  }
  /** @type {Map<string, number[]>} */
  const pending = new Map();
  let summary = '';
  for (const line of notes.split('\n')) {
    const match = /^impl_retry_(reservation|result) (.+)$/.exec(line);
    if (!match) {
      continue;
    }
    /** @type {Record<string, any>} */
    let record;
    try {
      record = JSON.parse(match[2]);
    } catch {
      continue;
    }
    if (
      record?.class !== 'codex_account_switch' ||
      record.attempt !== attempt.attempt_id ||
      !calls.has(record.failed_call) ||
      !record.unit ||
      !record.origin_dispatch
    ) {
      continue;
    }
    const key = JSON.stringify([
      record.origin_dispatch,
      record.unit,
      record.failed_call
    ]);
    if (match[1] === 'reservation') {
      const account = record.account;
      if (
        record.error_code === 'usage_limit' &&
        Array.isArray(account?.tried) &&
        account.tried.length
      ) {
        const chain = [...account.tried, account.number];
        if (
          chain.every((n) => Number.isSafeInteger(n) && n > 0) &&
          new Set(chain).size === chain.length
        ) {
          pending.set(key, chain);
        }
      }
      continue;
    }
    const chain = pending.get(key);
    if (
      chain &&
      calls.has(record.retry_call) &&
      typeof record.outcome === 'string' &&
      record.outcome.length > 0 &&
      record.retry_call !== record.failed_call
    ) {
      summary = 'Codex 계정 전환 · ' + chain.map((n) => `${n}번`).join(' → ');
      if (record.outcome === 'terminal_no_result_usage_limit') {
        summary += ' · 사용량 한도 도달 · 전환 후 실행 결과 미확인';
      }
      pending.delete(key);
    }
  }
  return summary;
}

/**
 * Decorate a queue snapshot with computed, non-persisted workspace info:
 *   - the pinned repository-operation declaration used by the merge gate,
 *   - `slots` (the live concurrency cap from the attachment), so the tab can
 *     flag live sessions exceeding the cap after a manual resume
 *     (worker-phase1 §2.3, worker-phase2 §3),
 *   - the EXTERNAL PR rows overlaid onto `pr_wait` (UI-7agi §2) — beads a normal
 *     session delivered a PR for, which no attempt ever placed in the lane,
 *   - `pr_observations`: what the PR poller has SEEN for each `pr_wait` bead
 *     plus its merge-gate verdict (worker-phase2 §4/§5) — a pure cache read,
 *   - `bead_times`: 생성·수정 시각 for those same beads (UI-d7pw §4.3), on the
 *     same partiality contract as `bead_titles`.
 *   - `declared_base`: the workspace's DECLARED target base (UI-j6wa §3), read
 *     from the declaration only — never the fetching five-step resolve, which
 *     belongs to the dispatch path. Null when the declaration exists but cannot
 *     be read as one, so the chip can say `base ?` instead of claiming `main`,
 *   - `bead_titles`: display titles for the queue/pr_wait/done beads (UI-12k6),
 *     which are in no subscribed issue column and would otherwise render as
 *     bare ids,
 *   - `runner_catalog`: the resolved runner/model catalog (UI-jrb3 §7) the
 *     exec-setting selectors render from, so the client never keeps its own copy
 *     of a table `config.toml` can extend,
 *
 * Exported since UI-nprg: the monitor's cross-workspace aggregation builds its
 * per-workspace payload with THIS function rather than a second assembly path,
 * so both channels ship the same decorated contract.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} raw_queue
 * @param {boolean} [throw_placement_errors]
 * @returns {Record<string, unknown>}
 */
export function decorateQueue(
  workspace_key,
  raw_queue,
  throw_placement_errors = false
) {
  /** @type {ReturnType<typeof pendingSessionRows>} */
  let pending = [];
  const source = /** @type {import('../worker/queue-store.js').Queue} */ (
    raw_queue
  );
  if (Object.keys(source.session_handoffs || {}).length > 0) {
    let issues;
    try {
      issues = peekWorkspaceSnapshot(workspace_key)?.id_index;
    } catch (err) {
      // The durable record alone still draws a retry tile.
      log(
        'session handoff snapshot unavailable for %s: %o',
        workspace_key,
        err
      );
    }
    pending = pendingSessionRows(source, issues, (id) => {
      try {
        const store = queueStore();
        const current = store.snapshot(workspace_key);
        if (current.revision !== raw_queue.revision) {
          return;
        }
        const saved = store.saveSessionHandoff(
          workspace_key,
          id,
          null,
          current.revision
        );
        if (saved.ok) {
          raw_queue = saved.queue;
        }
      } catch (err) {
        log(
          'session handoff cleanup failed for %s/%s: %o',
          workspace_key,
          id,
          err
        );
      }
    });
  }
  const wait_state = workerWaitState(workspace_key);
  // Overlaid FIRST so every decoration below — observations, activity, titles —
  // sees the external rows without knowing they exist (UI-7agi §2).
  const overlaid = withExternalPrWait(workspace_key, raw_queue);
  const completion_status = completionStatusFor(workspace_key, overlaid);
  /** @type {Record<string, any>} */
  const public_queue = { ...overlaid };
  if (!showBeadOrigin(workspace_key)) {
    public_queue.show_bead_origin = false;
  }
  delete public_queue.repo_resolutions;
  public_queue.direct_prerequisites = publicDirectPrerequisites(source);
  const launch_feedback = workerLaunchFeedback(workspace_key, raw_queue);
  if (launch_feedback) {
    public_queue.launch_feedback = launch_feedback;
  }
  const force_waiting = Object.values(source.force_requests ?? {})
    .filter((record) => record.state === 'queued')
    .map((record) => record.request_id);
  if (force_waiting.length > 0) {
    public_queue.force_waiting = force_waiting;
  }
  try {
    Object.assign(
      public_queue,
      difficultyProjection(
        workspace_key,
        overlaid,
        peekWorkspaceSnapshot(workspace_key)?.all || []
      )
    );
  } catch (err) {
    log('difficulty projection unavailable for %s: %o', workspace_key, err);
  }
  delete public_queue.followup_requests;
  delete public_queue.followup_invalid_through;
  delete public_queue.placement_batches;
  // The cards read `direct_placement`, which also checks what holds now.
  delete public_queue.direct_placement_notices;
  const followup_status = followupPlacementStatus(workspace_key, overlaid);
  if (Object.keys(followup_status).length > 0) {
    public_queue.followup_status = followup_status;
  }
  const human_wait_owners = Object.fromEntries(
    Object.values(
      /** @type {import('../worker/queue-store.js').Queue} */ (
        /** @type {any} */ (overlaid)
      ).attempts || {}
    ).flatMap((attempt) => {
      const owner = humanWaitWorkerOwner(workspace_key, attempt);
      return owner ? [[attempt.attempt_id, owner]] : [];
    })
  );
  /** @type {Record<string, unknown>} */
  let session_wait_owners = {};
  try {
    session_wait_owners = Object.fromEntries(
      (
        getWorkerRuntime().runnableCache.sessionActivePeek(workspace_key) || []
      ).flatMap((row) => {
        const refs = Array.isArray(row.session_refs) ? row.session_refs : [];
        const ref = refs.find((entry) => entry.current);
        const owner =
          ref && row.status === 'in_progress' && !row.has_external_wait
            ? humanWaitSessionOwner(workspace_key, row.bead_id, ref)
            : null;
        return owner ? [[row.bead_id, owner.field]] : [];
      })
    );
  } catch (err) {
    log('human wait session owner read failed for %s: %o', workspace_key, err);
  }
  /** @type {import('../worker/human-wait-store.js').HumanWaitRecord[]} */
  let human_wait_rows = [];
  try {
    human_wait_rows = getWorkerRuntime().humanWaitStore.list(workspace_key);
  } catch (err) {
    log('human wait ledger read failed for %s: %o', workspace_key, err);
  }
  const human_wait_records = Object.fromEntries(
    human_wait_rows.map((row) => [
      row.bead_id,
      row.stage === 'revived'
        ? { stage: row.stage }
        : {
            attempt_id: row.owner.attempt_id,
            ...(row.owner.creator_bead_id
              ? { creator_bead_id: row.owner.creator_bead_id }
              : {}),
            ...(row.owner.attempt_id === null
              ? {
                  execution_generation: row.execution_generation,
                  session_ref: row.session_ref
                }
              : {}),
            request_id: row.request_id,
            stage: row.stage,
            wait_kind: row.wait_kind,
            reason: humanWaitReason(row),
            rejection_reason: row.rejection_reason,
            check_date: row.check_date,
            check_timezone: row.check_timezone
          }
    ])
  );
  if (
    Object.keys(human_wait_owners).length ||
    Object.keys(session_wait_owners).length ||
    Object.keys(human_wait_records).length
  ) {
    public_queue.human_wait = {
      owners: human_wait_owners,
      sessions: session_wait_owners,
      records: human_wait_records
    };
  }
  const { threads, sessionDiscord } = bridgeProjection(
    getWorkerRuntime().interactiveLauncher
  );
  public_queue.interactive_sessions = Object.fromEntries(
    Object.entries(
      /** @type {Record<string, any>} */ (overlaid.interactive_sessions || {})
    ).map(([key, record]) => {
      /** @type {Record<string,any>} */
      const view = { ...record, ...sessionDiscord(record) };
      if (record.conversation?.reentry || record.conversation?.answer_receipt) {
        view.conversation = { ...record.conversation };
        delete view.conversation.answer_receipt;
        if (record.conversation.reentry) {
          const boundary = record.conversation.reentry;
          view.conversation.reentry =
            boundary.opening_id || Number.isSafeInteger(boundary.cursor)
              ? true
              : 'unconfirmed';
        }
      }
      return [key, view];
    })
  );
  // The canonical repository the attachment operates on (UI-s582 §3). It rides
  // the declaration rather than a key of its own because every consumer that
  // needs it — the 배포 실행 click — is already reading the declaration, and a
  // workspace with no attachment projects `null` instead of guessing.
  /** @type {string|null} */
  let repo_id = null;
  try {
    repo_id = workerRepoId(workspace_key);
  } catch {
    repo_id = null;
  }
  // 실제 구현 주체는 내부 필드 제거 전에 파생한다 (UI-ys18 §5.1): trimming이
  // `receipt_check`를 지운 뒤에는 어떤 종료 attempt도 `missing`으로만 읽힌다.
  public_queue.attempts = attemptsWithImplActor(overlaid.attempts);
  const coordinator = repo_id
    ? workerRepoOperationCoordinator(workspace_key)
    : null;
  const journal = /** @type {import('../worker/queue-store.js').Queue} */ (
    raw_queue
  );
  for (const group of Object.values(journal.repo_resolutions || {})) {
    if (
      !group.active ||
      group.repo !== resolutionRoot(repo_id || workspace_key)
    ) {
      continue;
    }
    const view = resolutionView(journal, group);
    const key = group.active.item.row + ':resolve';
    const record = public_queue.interactive_sessions[key];
    if (
      record?.opening_id === group.active.opening_id &&
      record.state === 'live' &&
      record.settled_at == null
    ) {
      record.shared_resolution = view;
    } else if (!record && group.active.reason) {
      public_queue.interactive_sessions[key] = {
        kind: 'resolve',
        bead_id: group.active.item.row,
        state: 'starting',
        launched_at: group.active.launched_at,
        provider: group.active.provider,
        shared_resolution: view,
        discord_state: 'checking',
        discord_url: null
      };
    }
  }
  if (coordinator) {
    const cards = coordinator.deployCards(journal);
    if (cards && Object.keys(cards).length) {
      public_queue.deploy_cards = cards;
    }
  }
  for (const [id, attempt] of Object.entries(public_queue.attempts)) {
    if (isQuickfixDeployWait(attempt) && attempt.attempt_id === id) {
      const display = quickfixDeployDisplay(
        public_queue.repo_operations || {},
        attempt,
        repo_id
      );
      if (display) {
        const key = repoOperationRowKey(display.id);
        const diagnosing =
          display.execution_hold &&
          Object.values(public_queue.interactive_sessions).some(
            (session) =>
              session.bead_id === key && isLiveDeploymentDiagnosis(session)
          );
        public_queue.attempts[id] = {
          ...attempt,
          quickfix_deploy: {
            ...display,
            ...(deploymentExited(public_queue.repo_operations[display.id])
              ? { execution_ended: true }
              : {}),
            ...(diagnosing ? { diagnosing: true } : {})
          }
        };
      }
    }
  }
  // Push-projection retention (UI-qbbg §4.1), applied BEFORE every lane-based
  // decoration below so the operation cards, the title/time/label maps and the
  // client's own classifier all read the same trimmed projection. The judgment
  // input stays the full overlaid raw. A throwing rule ships the untrimmed
  // snapshot (§6): the payload size regresses, the display does not break.
  try {
    const trimmed = trimQueueProjection(
      public_queue,
      overlaid,
      Date.now(),
      // The transferred records of the beads that stay on the wire (§7). Read
      // here rather than inside the rule so the retention module keeps its
      // no-I/O contract; a store without the query API (or one that throws)
      // simply tops nothing up.
      {
        attemptsForBead: (bead_id) =>
          // 이관 보충 기록도 큐에 남은 종료 attempt와 같은 장식을 거친다
          // (UI-ys18 §5.1) — 두 입력이 다른 답을 하면 같은 완료 행이 어느
          // 파일에 기록이 남았는지에 따라 다른 칩을 말한다.
          transferredAttemptsFor(workspace_key, bead_id).map((attempt) =>
            withImplActor(stripPrompts(attempt))
          )
      }
    );
    public_queue.done = trimmed.done;
    public_queue.attempts = trimmed.attempts;
    public_queue.repo_operations = trimmed.repo_operations;
  } catch (err) {
    log('snapshot retention failed for %s: %o', workspace_key, err);
  }
  if (queueHistoryIsObserved(workspace_key)) {
    getWorkerRuntime().workerSessionObservations.trackHistoricalQueue?.(
      workspace_key,
      Object.values({
        ...public_queue.attempts,
        .../** @type {Record<string, any>} */ (raw_queue.attempts)
      }),
      () => historyChanged(workspace_key),
      (id, bead_id) => transferredAttemptIsMissing(workspace_key, id, bead_id)
    );
  }
  public_queue.admission = publicAdmissions(overlaid.admission);
  // The memberships already ride `provider_hold` as each target's
  // `attempt_ids` (UI-3v1h §5.5); the raw map is server bookkeeping.
  delete public_queue.provider_hold_members;
  delete public_queue.completion_intents;
  delete public_queue.last_deploy;
  delete public_queue.reconcile;
  // The RepoOperation lane's PUBLIC surface (master spec §4.5, §10): the
  // operation cards and the pinned policy projection. The raw records never
  // travel — a card is a display projection with a bounded sanitized tail, and
  // the policy is read from the pinned contract copy so no policy sentence is
  // authored here.
  // The workspace's per-kind opt-out from the DECLARED operations (UI-lsti §3).
  // A legacy queue with no key travels as both kinds running, which is the
  // state every such workspace is actually in.
  public_queue.repo_ops_auto_resolve = overlaid.repo_ops_auto_resolve === true;
  Object.assign(public_queue, specAuthoringSwitch(overlaid));
  public_queue.conversation_auto_launch = getConversationSettings().auto_launch;
  public_queue.repo_ops_opt_out = {
    verify: /** @type {any} */ (overlaid).repo_ops_opt_out?.verify === true,
    deploy: /** @type {any} */ (overlaid).repo_ops_opt_out?.deploy === true
  };
  const operation_queue = {
    ...journal,
    manual_deploy_requests: journal.manual_deploy_requests ?? [],
    merge_shelved: journal.merge_shelved ?? {}
  };
  Object.assign(
    public_queue,
    repoOperationSnapshot(
      overlaid,
      repo_id,
      public_queue.repo_operations,
      public_queue.interactive_sessions,
      coordinator?.operationWaits?.(operation_queue),
      coordinator?.cancellationTargets?.(operation_queue)
    )
  );
  public_queue.repo_operation_policy = projectRepoOperationPolicy();
  public_queue.landing_deploy_failures = landingDeployFailuresOf(overlaid);
  // Session-owned human-needed rows (UI-gske §3.1): an unattached workspace
  // stores them only, so its snapshot carries none.
  public_queue.session_inquiries = projectSessionInquiries(
    workerAttachedOrFalse(workspace_key)
      ? /** @type {any} */ (overlaid).session_inquiries
      : {},
    public_queue.interactive_sessions,
    threads
  );
  public_queue.discard_operations = publicDiscardOperations(
    overlaid.discard_operations
  );
  /** @type {Record<string, any>} */
  const queue = {
    ...public_queue,
    provider_hold: publicProviderHolds(overlaid.provider_hold),
    queue: Array.isArray(overlaid.queue) ? overlaid.queue : [],
    pr_wait: withoutDeferredPrWait(
      workspace_key,
      Array.isArray(overlaid.pr_wait) ? overlaid.pr_wait : []
    ),
    done: Array.isArray(public_queue.done) ? public_queue.done : [],
    completion_status
  };
  // The session ownership material (UI-68r5 §3.4), the third seat input. It
  // rides the snapshot so the session exclusion, the running lane and the
  // client lanes all read the same facts — and it is read here, before any
  // exclusion filter, from the session rows and the external wait records.
  queue.session_ownership = sessionOwnershipFor(workspace_key, queue);
  const repo_ops = repoOpsDisplayFor(workspace_key);
  const verify_policy = effectiveVerifyPolicy(repo_ops, queue);
  /** @type {number|null} */
  let slots = null;
  try {
    slots = workerSlots(workspace_key);
  } catch {
    slots = null;
  }
  // Without a registered attachment the decoration falls back to the queue's
  // own persisted cap so the editor still renders the value it will mutate.
  if (slots === null && typeof queue.slots === 'number') {
    slots = queue.slots;
  }
  /** @type {string|null} */
  let declared_base = null;
  try {
    declared_base = readDeclaredBase(String(workspace_key || ''));
  } catch {
    declared_base = null;
  }
  // The resolved runner/model catalog (UI-jrb3 §7) — the source the exec-setting
  // selectors render their grouped model options and per-model effort lists
  // from. Non-persisted like every other decoration here, and fail-quiet: a
  // catalog that cannot be resolved travels as null and the client falls back to
  // showing the stored value alone rather than an empty selector.
  /** @type {import('../worker/runner-catalog.js').ResolvedCatalog|null} */
  let runner_catalog = null;
  try {
    runner_catalog = runtimeCatalog();
  } catch {
    runner_catalog = null;
  }
  const workspace_account_default_values =
    workspaceAccountDefaultsFor(workspace_key);
  let execution_defaults;
  try {
    execution_defaults = projectExecutionDefaults(runner_catalog);
  } catch {
    execution_defaults = {
      schema_version: null,
      supported: false,
      source_commit: null,
      digest: null,
      session: null,
      orchestration: null
    };
  }
  const cleaned = cleanForeignBlockers(
    workspace_key,
    beadBlockedByFor(workspace_key, queue)
  );
  const bead_blocked_by = cleaned.bead_blocked_by;
  /** @type {Record<string, string>} */
  const blocker_workspaces = { ...(cleaned.blocker_workspaces || {}) };
  const extra_ids = extraBlockerIds(overlaid);
  for (const id of Object.keys(blocker_workspaces)) {
    extra_ids.delete(id);
  }
  if (extra_ids.size > 0) {
    Object.assign(
      blocker_workspaces,
      ownerRootsForBlockerIds(extra_ids, workspace_key)
    );
  }
  const bead_scope = beadScopeFor(workspace_key, queue);
  const placement = placementFor(
    workspace_key,
    queue,
    bead_scope,
    bead_blocked_by,
    throw_placement_errors
  );
  const relationships = relationshipDecorations(workspace_key, queue);
  const bead_plan_groups = beadPlanGroupsFor(workspace_key, queue);
  const withdrawn_beads = withdrawnBeadsFor(workspace_key, overlaid.attempts);
  /** @type {import('../worker/spec-authoring.js').ProjectionInput} */
  const prerequisites = {
    workspace: workspace_key,
    roots: specAuthoringRoots(),
    snapshot: (root) =>
      root === workspace_key ? overlaid : queueStore().snapshot(root),
    issue: (root, id) => peekWorkspaceSnapshot(root)?.id_index.get(id),
    owner: (root, blocker) =>
      !blocker.rig
        ? root
        : ownerRootsForBlockerIds(new Set([blocker.id]), root)[blocker.id] ||
          null
  };
  const direct_placement = projectDirectPlacement(prerequisites);
  const spec_authoring = projectSpecAuthoring({
    ...prerequisites,
    sessionDiscord,
    followups: specAuthoringFollowupsFor(workspace_key),
    ready: (root, id) => {
      const snapshot = peekWorkspaceSnapshot(root);
      return snapshot
        ? snapshot.ready_explain.ready.some((row) => row.id === id)
        : null;
    }
  });
  const pr_observations = prObservationsFor(
    workspace_key,
    {
      ...queue,
      attempts: overlaid.attempts,
      // Not enumerable on an exported queue, so no spread carries it.
      force_requests: source.force_requests
    },
    verify_policy
  );
  const ledger = /** @type {import('../worker/queue-store.js').Queue} */ (
    /** @type {unknown} */ (overlaid)
  );
  const projected_attempts = attemptsWithUsage(queue, workspace_key);
  for (const [bead_id, attempt] of latestImplementationAttempts(
    ledger.attempts
  )) {
    const projected = /** @type {any} */ (
      projected_attempts[attempt.attempt_id]
    );
    if (!projected) {
      continue;
    }
    const kind = attemptReturnKind(workspace_key, source, attempt);
    if (
      !kind ||
      (kind === 'restore' &&
        (wait_state.external_waits.some(
          (row) => row.root_dir === workspace_key && row.bead_id === bead_id
        ) ||
          resolveFailureContext(
            ledger,
            bead_id,
            /** @type {any} */ (pr_observations[bead_id])?.foreign ?? null,
            workspace_key
          )))
    ) {
      continue;
    }
    projected_attempts[attempt.attempt_id] = {
      ...projected,
      session_return: kind
    };
  }
  const pr_wait = queue.pr_wait.map((/** @type {any} */ entry) => {
    const id = entry.bead_id;
    const observed = /** @type {any} */ (pr_observations[id]);
    try {
      const status = resolutionStatus(
        workspace_key,
        /** @type {any} */ (raw_queue),
        id
      );
      if (status && observed) {
        observed.resolution_status = status;
      }
    } catch (error) {
      log('PR resolution projection unavailable for %s: %o', id, error);
    }
    if (
      !repo_id ||
      !ledger.repo_operations ||
      observed?.foreign ||
      entry.foreign ||
      ledger.merge_queue?.some((item) => item.bead_id === id)
    ) {
      return entry;
    }
    const pin = cleanupSkip(ledger, id, repo_id);
    if (
      !pin ||
      (observed?.pr &&
        (observed.pr.url !== pin.pr_url ||
          observed.pr.head_sha !== pin.head_sha ||
          observed.pr.base_ref !== pin.target_base ||
          (pin.merge_sha && observed.pr.state !== 'MERGED')))
    ) {
      return entry;
    }
    const operation = ledger.repo_operations[pin.operation_id];
    return {
      ...entry,
      failure_skip: {
        pin,
        log_path: operation.log_path,
        code:
          operation.state === 'cancelled'
            ? 'repo_operation_cancelled'
            : operation.failure?.code,
        cause: operation.failure?.summary || operation.failure?.detail
      }
    };
  });
  return {
    ...queue,
    pr_wait,
    spec_authoring,
    // Prerequisites a person has to queue, by each card they concern; the key
    // is absent when there is none.
    ...(Object.keys(direct_placement).length > 0 ? { direct_placement } : {}),
    // The manual-continuation capability (UI-58w8 §8): a read-only projection
    // of the queue schema's own constant, independent of the `auto_merge`
    // boolean the queue itself carries — the snapshot never authors a second
    // meaning for either.
    merge_direct: true,
    auto_position: true,
    placement_batch: 1,
    queue_actions: 1,
    manual_merge_continuation: MANUAL_MERGE_CONTINUATION,
    runner_catalog,
    ...(claude_account_catalog || codex_account_catalog
      ? {
          account_catalog: {
            ...(claude_account_catalog
              ? { claude: claude_account_catalog }
              : {}),
            ...(codex_account_catalog ? { codex: codex_account_catalog } : {})
          }
        }
      : {}),
    execution_defaults,
    // The repo's default exec accounts (UI-j9zk), non-persisted and PARTIAL:
    // the key is absent until the async kv read lands, and absent again when
    // the repo declares none or the layer is unreadable. Consumers fail-quiet
    // on absence and fall back to the active login, which is what the waiting
    // row's gate did before this layer existed.
    ...(Object.keys(workspace_account_default_values).length > 0
      ? { workspace_account_defaults: workspace_account_default_values }
      : {}),
    // The workspace's declared base (UI-j6wa §3), non-persisted like every
    // other decoration here. Display only — nothing dispatches on it.
    declared_base,
    // Attempts carry the LIVE usage tally while they run (UI-raqh §1); the
    // persisted `Attempt.usage` stands on its own once they end.
    attempts: projected_attempts,
    // `repo_ops` is the pinned declaration consumed by verify and deploy, plus
    // the canonical `repo_id` the attachment resolves it against.
    workspace_info: {
      slots,
      repo_ops: { ...repo_ops, repo_id }
    },
    // Observed PR state + merge-gate verdict per `pr_wait` bead. Non-persisted
    // (worker-phase2 §4) — it exists only on the wire and in server memory.
    // The SERVER-side consumer of the terminal attempts' `receipt_check`, which
    // UI-qbbg §4.3 strips from the wire: it reads the untrimmed attempts so the
    // PR-wait row keeps the receipt warning the client reads from HERE.
    pr_observations,
    // What is RUNNING against each `pr_wait` bead right now (UI-raqh §3/§4) —
    // observation/verification activity and merge progress. Also non-persisted.
    pr_activity: prActivityFor(
      workspace_key,
      queue,
      pr_observations,
      overlaid.repo_operations,
      repo_id,
      verify_policy.base_sha
    ),
    // Titles for the queue/pr_wait/done beads (UI-12k6) — non-persisted and
    // partial (cache hits only); the client falls back to the id without it.
    bead_titles: beadTitlesFor(workspace_key, queue),
    // 생성·수정 시각 for the same beads (UI-d7pw §4.3), from the same cache and
    // the same `bd show`. Kept as its own key rather than folded into
    // `bead_titles` so the existing title contract is untouched.
    bead_times: beadTimesFor(workspace_key, queue),
    // Normalized labels for the same queue/pr_wait/done ids. Partial cache
    // hits only: a missing key is intentionally unknown to the Phase 3 view.
    bead_labels: beadLabelsFor(workspace_key, queue),
    // 실패·파킹 타일이 읽는 최근 이력 5줄 + 로그 경로
    // (record-timeline-retention §9). Non-persisted like the decorations
    // above, and present only for the beads whose card actually shows a
    // failure or a park. A failure's operation facts its history lacks come
    // from the stored records, which the card projection above trims.
    bead_timelines: beadTimelinesFor(
      workspace_key,
      queue,
      /** @type {any} */ (overlaid).repo_operations || null
    ),
    // Stepper projections for the LANE members (UI-eey2 §9.2) — `queue` ∪ the
    // serial lanes ∪ running attempts ∪ `pr_wait` ∪ `done`. Same
    // partial-cache contract as the three decorations above. `done` rides here
    // only so the 완료 행 can draw its PR link; the renderer keeps drawing no
    // stepper for it.
    bead_workflow: beadWorkflowFor(workspace_key, queue),
    // Declared scope of the WAITING, RUNNING, PR 대기, 후보 and SESSION beads
    // (UI-qm12 §4.3, target set widened by UI-anna §3.1), from which the client
    // derives the pairwise overlap chips. Same partial, fail-quiet,
    // non-persisted contract as the decorations above.
    bead_scope,
    // Open follow-ups of those same beads (UI-8x90 §6.2), from the workspace
    // list snapshot rather than the queue. Non-persisted and partial in a
    // second way the decorations above are not: an empty array is "none among
    // the snapshots this process can see", so the client unions it with the
    // 후보 행's `dependents_info` instead of letting one source erase the other.
    ...relationships,
    // plan 묶음 of the same beads (UI-ruwu §1), from the same workspace snapshot
    // generation. Non-persisted; the key is absent when no target belongs to a
    // valid group, which the client reads as "no plan chip" (fail-quiet).
    ...(bead_plan_groups ? { bead_plan_groups } : {}),
    // Placement recommendation material (UI-izba §4.5): pair relations in
    // small-id orientation, each placeable 후보's state and the workspace's
    // distinct-pair jev progress. Non-persisted; the keys are absent when no
    // placement service is installed, which the client reads as "draw no
    // [추천 배치]" (fail-quiet).
    ...(placement
      ? {
          placement_relations: placement.placement_relations,
          placement_priority: placement.placement_priority,
          placement_waiting_status: placement.placement_waiting_status,
          placement_foundation: placement.placement_foundation,
          placement_status: placement.placement_status,
          placement_progress: placement.placement_progress
        }
      : {}),
    // `⏏ 내려옴` material by bead (2026-10-01 stall-reconcile D8); absent when
    // no bead's latest implementation attempt was withdrawn.
    ...(withdrawn_beads ? { withdrawn_beads } : {}),
    // Direct blocks blocker ids for the same beads (UI-04vo §3) — the
    // wait-reason chip and lane topological corrections read from this, and
    // CLOSED cross-rig blockers are already gone from it (UI-u6zf §3.2).
    bead_blocked_by,
    external_waits: wait_state.external_waits.filter(
      (row) => row.root_dir === workspace_key
    ),
    wait_reasons: wait_state.wait_reasons
      .filter((reason) => reason.subject.root_dir === workspace_key)
      .map((reason) => {
        if (!reason.provider_wait) {
          return reason;
        }
        const attempt = ledger.attempts[reason.provider_wait.attempt_id];
        if (attempt?.bead_id !== reason.subject.bead_id) {
          return reason;
        }
        const summary = childSwitchSummary(workspace_key, attempt);
        const headline = [summary, reason.headline].filter(Boolean).join(' · ');
        // The scheduler waits for the review scan only while its source log exists.
        if (
          reason.provider_wait.resume &&
          attempt.runner === 'codex' &&
          !attempt.provider_agy_review_checked &&
          typeof attempt.log_path === 'string' &&
          nodeFs.existsSync(attempt.log_path)
        ) {
          const pending = {
            ...reason,
            headline,
            provider_wait: { ...reason.provider_wait, resume: null },
            release: '실행 기록을 확인한 뒤 자동 재개 여부를 정합니다'
          };
          delete pending.next_check_at;
          return pending;
        }
        return summary ? { ...reason, headline } : reason;
      }),
    // Owning workspace of live or persisted waiting cross-rig blockers, so an
    // open or released chip can open the blocker in the rig that holds it. Its
    // own key keeps the same partiality contract as `bead_titles`/`bead_times`:
    // a missing key is 모름, not "same repo".
    ...(Object.keys(blocker_workspaces).length > 0
      ? { blocker_workspaces }
      : {}),
    // Per-serial-lane occupancy + topological correction, derived fresh from
    // this snapshot (UI-04vo §5). Never persisted.
    lane_states: laneStatesFor(overlaid, bead_blocked_by),
    // 세션이 `in_progress`로 잡은 이슈 (UI-yrzu §3 → UI-0a2m): 모니터가 얹던
    // 버킷을 워커 채널 스냅샷도 싣는다 — 워커 탭 실행중 그리드가 같은 세션
    // 타일을 그린다. 제외 집합은 이 스냅샷의 레인·attempt에서 그 자리에서
    // 계산하므로 캐시가 낡아도 한 bead가 두 레인에 그려지지 않는다.
    direct_session: DIRECT_CAPABILITIES.peek(),
    session_active: withSessionScope(
      mergeSessionRows(sessionActiveRows(workspace_key, queue), pending),
      bead_scope
    ),
    // Which waiting beads are parked awaiting a REVISE disposition (UI-hs11
    // §3.1). Non-persisted, partial and advisory — see the projection.
    revise_parked: reviseParkedFor(workspace_key, queue),
    // The merge driver's live view (UI-5v7d §3): which queued item it is on and
    // why each skipped one failed. The ORDER and membership travel in the
    // durable `merge_queue` spread above; only this half is non-persisted, so a
    // restart shows the resumed queue with no stale failure text.
    merge_queue_state: workerMergeQueueState(workspace_key) || {
      active: null,
      failures: {},
      waiting: null
    }
  };
}

onOriginDisplayChanged((workspace) => {
  try {
    pushQueue(workspace, queueStore().snapshot(workspace));
  } catch (err) {
    log('origin display refresh failed for %s: %o', workspace, err);
  }
});

/**
 * Observers notified whenever a workspace's snapshot is re-pushed. The monitor
 * aggregation (UI-nprg) rides this instead of `onQueueChanged` alone: the
 * asynchronous title / REVISE-parking fills re-push through {@link fanout}
 * WITHOUT emitting a queue-change event, so a monitor-only viewer would
 * otherwise stay on bare bead ids until something mutated a queue.
 *
 * @type {Set<(workspace_key: string) => void>}
 */
const SNAPSHOT_REFRESH_LISTENERS = new Set();

/**
 * Register a snapshot-refresh observer.
 *
 * @param {(workspace_key: string) => void} listener
 * @returns {() => void} Unregister.
 */
export function onWorkerSnapshotRefresh(listener) {
  SNAPSHOT_REFRESH_LISTENERS.add(listener);
  return () => SNAPSHOT_REFRESH_LISTENERS.delete(listener);
}

/** Refresh global launch state without advancing any workspace revision. */
export function refreshConversationSwitch() {
  for (const workspace of workerQueueSubscribedWorkspaces()) {
    try {
      fanout(workspace, queueStore().snapshot(workspace));
    } catch (err) {
      log('conversation switch refresh failed for %s: %o', workspace, err);
    }
  }
}

/**
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 */
function pushQueue(workspace_key, queue) {
  try {
    const body = {
      root_dir: workspace_key,
      queue: decorateQueue(workspace_key, queue)
    };
    pushQueueFrames(subscribersFor(workspace_key), 'worker-queue', body);
    refreshBeadDetails(workspace_key, body.queue);
  } catch (err) {
    log('worker: queue split failed for %s: %o', workspace_key, err);
  }
  for (const listener of SNAPSHOT_REFRESH_LISTENERS) {
    try {
      listener(workspace_key);
    } catch (err) {
      log('snapshot refresh listener failed for %s: %o', workspace_key, err);
    }
  }
}

/**
 * Push the current queue snapshot to every subscriber of a workspace, and that
 * of every other workspace whose work waits for a prerequisite of this one: its
 * card shows how far the prerequisite got, and nothing in its own queue moves.
 *
 * Exported since UI-04vo: the analysis submit path converges through the same
 * queue CAS and must publish the result on the SAME channel, rather than
 * growing a second push with its own decoration.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 */
export function fanout(workspace_key, queue) {
  pushQueue(workspace_key, queue);
  for (const [root, subscribers] of SUBSCRIBERS) {
    if (root === workspace_key || subscribers.size === 0) {
      continue;
    }
    try {
      const waiting = queueStore().snapshot(root);
      const ids = new Set(
        specAuthoringEvidence(root, waiting).flatMap(({ blockers }) =>
          blockers.filter((blocker) => blocker.rig).map((blocker) => blocker.id)
        )
      );
      if (
        ids.size > 0 &&
        Object.values(ownerRootsForBlockerIds(ids, root)).includes(
          workspace_key
        )
      ) {
        pushQueue(root, waiting);
      }
    } catch (err) {
      log('foreign prerequisite push failed for %s: %o', root, err);
    }
  }
}

// Autonomous scheduler transitions (dispatch, admission refusal, done/fail)
// emit queue-events; fan the fresh snapshot out so clients see them without
// waiting for their next own mutation (worker-autorun-policy §6).
onQueueChanged((workspace) => {
  try {
    fanout(workspace, queueStore().snapshot(workspace));
  } catch (err) {
    log('queue-changed fanout failed for %s: %o', workspace, err);
  }
});

/**
 * Detach a connection from the worker-queue subscriber registry (close hook).
 *
 * @param {WebSocket} ws
 */
export function detachWorkerQueue(ws) {
  detachBeadDetails(ws);
  for (const [workspace, set] of SUBSCRIBERS) {
    for (const sub of set) {
      if (sub.ws === ws) {
        set.delete(sub);
      }
    }
    if (set.size === 0 && !monitorRetainsHistoricalUsage(workspace)) {
      getWorkerRuntime().workerSessionObservations.releaseHistorical?.(
        workspace
      );
    }
  }
  getWorkerRuntime().runnableCache.releaseObservationsIfIdle?.();
  detachSessionLog(ws);
}

/**
 * Live session-log (transcript) subscriptions (spec §5.6). Each entry pushes
 * snapshot-then-appends for one attempt to one client id. `off` unsubscribes
 * the per-entry runtime session-log listener.
 *
 * @type {Set<{ ws: WebSocket, client_id: string, attempt_id: string, launch_id?: string, off: () => void }>}
 */
const SESSION_LOG_SUBS = new Set();

/**
 * Remove and unsubscribe every session-log subscription for a connection.
 *
 * @param {WebSocket} ws
 */
export function detachSessionLog(ws) {
  for (const sub of SESSION_LOG_SUBS) {
    if (sub.ws === ws) {
      try {
        sub.off();
      } catch {
        /* ignore */
      }
      SESSION_LOG_SUBS.delete(sub);
    }
  }
}

/**
 * One bead's metadata bag, read through the projected bd JSON owner.
 *
 * Every failure — an unusable workspace, a missing bead, a shape refusal — is
 * the SAME answer here (`null`), because the only consumer draws nothing in all
 * of them (UI-4xzk §4.2).
 *
 * @param {WebSocket} ws
 * @param {string} key - Target workspace root; empty means the connection's.
 * @param {string} bead_id
 * @returns {Promise<Record<string, unknown>|null>}
 */
async function beadMetadataOf(ws, key, bead_id) {
  /** @type {any} */
  let shown;
  try {
    shown = await runBdJsonProjectedInWorkspace(
      ws,
      'show',
      ['show', bead_id, '--json'],
      { ...(key ? { cwd: key } : {}), expected_id: bead_id }
    );
  } catch (err) {
    log('session_ref read threw for %s: %o', bead_id, err);
    return null;
  }
  if (shown.ok !== true) {
    log('session_ref read failed for %s: %s', bead_id, shown.error?.code);
    return null;
  }
  const metadata = shown.data && shown.data.metadata;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? /** @type {Record<string, unknown>} */ (metadata)
    : null;
}

/**
 * Validate the `session_ref` variant of a `subscribe-session-log` payload.
 *
 * `attempt_id` is not a free label here: it is the client store's key for the
 * drawer, so it must be exactly `session:<provider>:<session_id>` — the same
 * convention the parallel analyzer follows when it puts a `job_id` in that slot.
 *
 * @param {unknown} raw
 * @param {string} attempt_id
 * @param {boolean} has_launch_id
 * @returns {{ bead_id: string, provider: 'claude'|'codex'|'hermes'|'agy', session_id: string }|null}
 */
function normalizeSessionRefRequest(raw, attempt_id, has_launch_id) {
  if (has_launch_id || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const value = /** @type {Record<string, unknown>} */ (raw);
  const bead_id = typeof value.bead_id === 'string' ? value.bead_id : '';
  const provider = value.provider;
  const session_id =
    typeof value.session_id === 'string' ? value.session_id : '';
  if (
    bead_id.length === 0 ||
    (provider !== 'claude' &&
      provider !== 'codex' &&
      provider !== 'hermes' &&
      provider !== 'agy') ||
    !isSafeSessionId(session_id)
  ) {
    return null;
  }
  if (attempt_id !== `session:${provider}:${session_id}`) {
    return null;
  }
  return { bead_id, provider, session_id };
}

/**
 * Open one `session_ref` session's transcript: authorize, snapshot, follow.
 *
 * The server opens NO file whose `(provider, session_id)` the bead's own
 * `session_ref` does not name (§4.3). An unnamed pair is answered with the same
 * empty snapshot an unauthorized delegation gets — fail-quiet, and no
 * filesystem access at all, so the reply cannot report a file's existence.
 *
 * @param {WebSocket} ws
 * @param {{ key: string, client_id: string, attempt_id: string, resume_session_id?: string, session_ref: { bead_id: string, provider: 'claude'|'codex'|'hermes'|'agy', session_id: string } }} input
 */
async function followSessionRefLog(ws, input) {
  const { attempt_id, client_id, key, session_ref } = input;
  // Unlike every other branch of this handler, authorization here needs a `bd`
  // process, so the subscription only becomes real after an await. Unsubscribe,
  // connection close and same-client re-subscribe all cancel by walking the
  // REGISTERED entries, so a placeholder goes in first: without it those three
  // find nothing, and the reader created afterwards would never be stopped —
  // one leaked tail reader per cancelled open, and duplicate appends when the
  // same client reopens during the window.
  let cancelled = false;
  /** @type {{ ws: WebSocket, client_id: string, attempt_id: string, off: () => void }} */
  const sub = {
    ws,
    client_id,
    attempt_id,
    off: () => {
      cancelled = true;
    }
  };
  SESSION_LOG_SUBS.add(sub);
  const metadata = await beadMetadataOf(ws, key, session_ref.bead_id);
  if (cancelled || !SESSION_LOG_SUBS.has(sub)) {
    return;
  }
  /**
   * Every fail-quiet exit registers nothing, so the placeholder goes with it —
   * a leftover entry would answer a later `unsubscribe-session-log` with
   * `unsubscribed: true` for a subscription that never existed.
   */
  /** @param {import('../../app/protocol.js').SessionLogReadError} [read_error] */
  const giveUp = (read_error = 'restricted') => {
    SESSION_LOG_SUBS.delete(sub);
    emitSessionLogSnapshot(ws, client_id, attempt_id, [], null, undefined, {
      read_error
    });
  };
  const entries = parseSessionRef(metadata?.session_ref);
  let entry = entries.find(
    (item) =>
      item.provider === session_ref.provider &&
      item.session_id === session_ref.session_id
  );
  const queue = queueStore().snapshot(key);
  const record = Object.values(queue.interactive_sessions || {}).find(
    (item) =>
      item.bead_id === session_ref.bead_id &&
      item.provider === session_ref.provider &&
      item.session_id === session_ref.session_id
  );
  if (
    input.resume_session_id !== undefined &&
    (input.resume_session_id !== session_ref.session_id ||
      (record
        ? record.state !== 'live' || record.settled_at != null
        : !entry || entry !== entries.at(-1)))
  ) {
    giveUp();
    return;
  }
  if (entry === undefined) {
    if (record) {
      entry = {
        index: 0,
        provider: session_ref.provider,
        session_id: session_ref.session_id,
        host: os.hostname()
      };
    }
  }
  if (entry === undefined) {
    giveUp(metadata ? 'restricted' : 'unreadable');
    return;
  }
  const attempt =
    record?.kind === 'session_lane' && record.attempt_id
      ? queue.attempts[record.attempt_id]
      : null;
  // Match the scheduler's session-lane reader: account launches write their
  // rollout to that account's CODEX_HOME, not the default interactive home.
  const sessions_root =
    attempt?.exec === 'session' &&
    attempt.bead_id === session_ref.bead_id &&
    attempt.runner === 'codex' &&
    entry.provider === 'codex'
      ? codexSessionsRoot({ codex_account: attempt.codex_account })
      : null;
  const located = resolveSessionFile(
    entry,
    sessions_root ? { sessions_root } : {}
  );
  if (located.locality !== 'local' || located.file === null) {
    giveUp(located.locality === 'remote' ? 'restricted' : 'unreadable');
    return;
  }
  if (entry.provider === 'hermes') {
    const snapshot = readHermesSession(located.file, entry.session_id);
    if (snapshot === null) {
      giveUp('unreadable');
      return;
    }
    const adapter = createSessionRefTranscript('hermes');
    const ended_event = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '대화 종료'
    };
    const lines = snapshot.rows.flatMap((row) =>
      adapter.project(JSON.stringify(row))
    );
    if (snapshot.ended) {
      lines.push(ended_event);
    }
    emitSessionLogSnapshot(
      ws,
      client_id,
      attempt_id,
      lines,
      snapshot.last_event_at
    );
    if (snapshot.ended) {
      SESSION_LOG_SUBS.delete(sub);
      return;
    }
    let cursor = snapshot.cursor;
    const file = located.file;
    const session_id = entry.session_id;
    const timer = setInterval(() => {
      const next = readHermesSession(file, session_id, cursor);
      if (next === null) {
        return;
      }
      cursor = next.cursor;
      for (const row of next.rows) {
        for (const event of adapter.project(JSON.stringify(row))) {
          emitSessionLogAppend(ws, client_id, attempt_id, event);
        }
      }
      if (next.ended) {
        emitSessionLogAppend(ws, client_id, attempt_id, ended_event);
        clearInterval(timer);
        SESSION_LOG_SUBS.delete(sub);
      }
    }, HERMES_POLL_MS);
    sub.off = () => clearInterval(timer);
    return;
  }
  const snapshot = readSessionSnapshot(located.file);
  if (snapshot === null) {
    giveUp('unreadable');
    return;
  }
  // ONE adapter for the whole subscription: a codex tool call below the
  // snapshot boundary is the only thing that can name the command of an output
  // that arrives as a live append.
  const adapter = createSessionRefTranscript(entry.provider);
  /** @type {unknown[]} */
  const lines = [];
  for (const line of snapshot.text.split('\n')) {
    lines.push(...adapter.project(line));
  }
  emitSessionLogSnapshot(
    ws,
    client_id,
    attempt_id,
    lines,
    located.last_event_at
  );
  const reader = createTailReader({
    file: located.file,
    start_offset: snapshot.boundary,
    onLine: (line) => {
      for (const event of adapter.project(line)) {
        emitSessionLogAppend(ws, client_id, attempt_id, event);
      }
    }
  });
  sub.off = reader.stop;
  reader.start();
  log(
    'subscribe-session-log %s attempt=%s mode=session_ref',
    client_id,
    attempt_id
  );
}

/**
 * Handle `get-session-refs`. Payload: `{ bead_id, root_dir? }`.
 *
 * Answers the issue detail panel's 세션 이력 rows. Bead `status` is deliberately
 * NOT carried: the panel already holds it, and two sources of the same fact can
 * disagree (UI-4xzk §4.2).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleGetSessionRefs(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const bead_id = typeof p.bead_id === 'string' ? p.bead_id : '';
  if (bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = targetWorkspaceOf(ws, req.payload);
  if (key === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.root_dir must be an absolute path in the available workspace list'
        )
      )
    );
    return;
  }
  const metadata = await beadMetadataOf(ws, key, bead_id);
  /** @type {unknown[]} */
  let sessions = [];
  try {
    sessions = sessionRefViews(metadata);
  } catch (err) {
    log('session_ref projection failed for %s: %o', bead_id, err);
    sessions = [];
  }
  ws.send(JSON.stringify(makeOk(req, { bead_id, sessions })));
}

/**
 * One attempt record for the session-log viewer, wherever it now lives
 * (record-timeline-retention §7).
 *
 * The LIVE queue answers first and answers for everything in flight. A
 * PROCESSED-terminal attempt has left `queue.json` for
 * `beads/<bead>/attempts/<attempt>.json`, and the client sends only an attempt
 * id — which does not carry its bead — so the bead is recovered from the record
 * tree before `readAttempt` is asked for the record.
 *
 * Fail-quiet at every step: an unreadable store or an unknown attempt is null,
 * and the caller then resolves the log through the legacy candidates alone.
 *
 * @param {any} runtime
 * @param {string} key - Resolved workspace key.
 * @param {string} attempt_id
 * @returns {any}
 */
function attemptRecordFor(runtime, key, attempt_id) {
  try {
    const live = runtime.queueStore.snapshot(key).attempts?.[attempt_id];
    if (live) {
      return live;
    }
  } catch {
    return null;
  }
  if (typeof runtime.queueStore.readAttempt !== 'function') {
    return null;
  }
  const bead_id = beadOfTransferredAttempt(key, attempt_id);
  if (bead_id === null) {
    return null;
  }
  try {
    return runtime.queueStore.readAttempt(key, bead_id, attempt_id);
  } catch {
    return null;
  }
}

/**
 * Handle `subscribe-session-log`. Payload:
 * `{ id: client_id, attempt_id, launch_id?, session_ref?, root_dir? }`.
 *
 * Emits a SNAPSHOT of the persisted raw stream, then registers a live-append
 * listener on the shared runtime session-log. A Done/Failed attempt simply
 * never fires an append (the session is over), so the same path yields
 * snapshot-only for historical logs and live-follow for a running attempt.
 *
 * `root_dir` generalizes the authorization rule from "this connection's exact
 * attempt" to "the TARGET workspace's exact attempt" (UI-eey2 §9.5): the
 * monitor's one drawer opens sessions in every visible repo, not only the
 * connected one. An unregistered directory is `bad_request`, exactly like every
 * other targeted op; absence keeps the connection workspace. The subscription
 * registry is keyed by client id, so no key collides.
 *
 * `session_ref` (UI-4xzk §4.3) opens an INTERACTIVE session's own transcript
 * instead of an attempt's: there is no attempt, no runtime broker and no
 * `last_activity` overlay, so it reads the file directly and follows it with a
 * tail reader. It is mutually exclusive with `launch_id`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleSubscribeSessionLog(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const client_id = typeof p.id === 'string' ? p.id : '';
  const attempt_id = typeof p.attempt_id === 'string' ? p.attempt_id : '';
  const has_launch_id = p.launch_id !== undefined;
  const launch_id =
    has_launch_id && typeof p.launch_id === 'string' ? p.launch_id : '';
  const has_session_ref = p.session_ref !== undefined;
  if (
    client_id.length === 0 ||
    attempt_id.length === 0 ||
    (has_launch_id && launch_id.length === 0)
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          has_launch_id
            ? 'payload requires { id: string, attempt_id: string, launch_id?: non-empty string }'
            : 'payload requires { id: string, attempt_id: string }'
        )
      )
    );
    return;
  }
  const session_ref = has_session_ref
    ? normalizeSessionRefRequest(p.session_ref, attempt_id, has_launch_id)
    : null;
  if (has_session_ref && session_ref === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.session_ref requires { bead_id, provider: claude|codex|hermes|agy, session_id } with attempt_id "session:<provider>:<session_id>" and no launch_id'
        )
      )
    );
    return;
  }
  const key = targetWorkspaceOf(ws, req.payload);
  if (key === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.root_dir must be an absolute path in the available workspace list'
        )
      )
    );
    return;
  }

  // Drop any prior subscription for the same (ws, client_id) so re-open is idempotent.
  for (const sub of SESSION_LOG_SUBS) {
    if (sub.ws === ws && sub.client_id === client_id) {
      try {
        sub.off();
      } catch {
        /* ignore */
      }
      SESSION_LOG_SUBS.delete(sub);
    }
  }

  ws.send(
    JSON.stringify(
      makeOk(req, {
        id: client_id,
        attempt_id,
        ...(has_launch_id ? { launch_id } : {})
      })
    )
  );

  if (session_ref !== null) {
    await followSessionRefLog(ws, {
      key,
      client_id,
      attempt_id,
      resume_session_id: p.resume_session_id,
      session_ref
    }).catch(() => {
      for (const sub of SESSION_LOG_SUBS) {
        if (
          sub.ws === ws &&
          sub.client_id === client_id &&
          sub.attempt_id === attempt_id
        ) {
          sub.off();
          SESSION_LOG_SUBS.delete(sub);
          emitSessionLogSnapshot(
            ws,
            client_id,
            attempt_id,
            [],
            null,
            undefined,
            { read_error: 'unreadable' }
          );
        }
      }
    });
    return;
  }

  const runtime = getWorkerRuntime();
  // ONE record lookup for both branches (record-timeline-retention §7): the
  // attempt may have been transferred out of `queue.json`, and its stored
  // `log_path` — the first candidate of the §4 read order — lives only on that
  // record.
  const attempt = attemptRecordFor(runtime, key, attempt_id);
  /** @type {import('../worker/session-log.js').SessionLogReadOptions} */
  const read_options = {
    bead_id: typeof attempt?.bead_id === 'string' ? attempt.bead_id : null,
    log_path: typeof attempt?.log_path === 'string' ? attempt.log_path : null
  };

  if (has_launch_id) {
    const authorized =
      delegationSessionsForAttempt(key, attempt).find(
        (session) => session.launch_id === launch_id
      ) || null;
    if (
      !authorized ||
      (p.resume_session_id !== undefined &&
        (attempt?.status !== 'running' ||
          authorized.status !== 'running' ||
          authorized.session_id !== p.resume_session_id))
    ) {
      emitSessionLogSnapshot(ws, client_id, attempt_id, [], null, launch_id, {
        read_error: 'restricted'
      });
      return;
    }
    // The identity that passed authorization is handed to the reader, not just
    // the launch id: a stream whose on-disk identity disagrees with it is
    // rejected there, so a file swapped under an authorized id yields an empty
    // snapshot instead of another session's transcript.
    /** @type {ReturnType<typeof runtime.sessionLog.readDelegation>} */
    let snapshot = { lines: [], last_event_at: null, offset: 0 };
    try {
      snapshot = runtime.sessionLog.readDelegation(
        key,
        attempt_id,
        launch_id,
        authorized,
        read_options
      );
    } catch {
      snapshot = {
        lines: [],
        last_event_at: null,
        offset: 0,
        read_error: 'unreadable'
      };
    }
    emitSessionLogSnapshot(
      ws,
      client_id,
      attempt_id,
      snapshot.lines,
      snapshot.last_event_at,
      launch_id,
      { read_error: snapshot.read_error }
    );
    if (snapshot.read_error) {
      return;
    }
    const snapshot_offset =
      typeof snapshot.offset === 'number' && Number.isFinite(snapshot.offset)
        ? snapshot.offset
        : 0;
    const off = runtime.sessionLog.subscribe((append) => {
      if (
        append.workspace === key &&
        append.attempt_id === attempt_id &&
        append.launch_id === launch_id &&
        // The snapshot already carried every line below its boundary. Byte
        // offset is the only exact key here: `recorded_at` collides at
        // millisecond resolution, so a timestamp filter would drop a line.
        (typeof append.offset !== 'number' || append.offset >= snapshot_offset)
      ) {
        emitSessionLogAppend(
          ws,
          client_id,
          attempt_id,
          append.event,
          launch_id
        );
      }
    }, launch_id);
    SESSION_LOG_SUBS.add({ ws, client_id, attempt_id, launch_id, off });
    log(
      'subscribe-session-log %s attempt=%s mode=delegation',
      client_id,
      attempt_id
    );
    return;
  }

  const located =
    typeof runtime.sessionLog.resolveLog === 'function'
      ? runtime.sessionLog.resolveLog(key, attempt_id, read_options)
      : null;
  // A RUNNING attempt whose file has not appeared yet is a one-poll race, not a
  // deletion, so only a settled attempt may be reported expired. The live
  // subscription is registered either way: a transcript that shows up after the
  // snapshot still streams.
  const expired =
    located !== null &&
    located.status === 'expired' &&
    typeof attempt?.status === 'string' &&
    !['pending', 'running'].includes(attempt.status);
  let boundary = 0;
  if (
    p.resume_session_id !== undefined &&
    (attempt?.status !== 'running' ||
      attempt.session_id !== p.resume_session_id)
  ) {
    emitSessionLogSnapshot(ws, client_id, attempt_id, [], null, undefined, {
      read_error: 'restricted'
    });
    return;
  }
  let unreadable = located?.status === 'unreadable';
  /** @type {unknown[]} */
  let lines = [];
  try {
    lines = runtime.sessionLog.read(key, attempt_id, {
      ...read_options,
      onReadError: () => {
        unreadable = true;
      },
      onBoundary: (offset) => {
        boundary = offset;
      }
    });
  } catch {
    unreadable = true;
  }
  emitSessionLogSnapshot(
    ws,
    client_id,
    attempt_id,
    lines,
    runtime.sessionLog.lastEventAtOf(key, attempt_id, read_options),
    undefined,
    unreadable
      ? { read_error: 'unreadable' }
      : expired && !lines.length
        ? { expired: true }
        : {}
  );
  if (unreadable || expired) {
    return;
  }

  const off = runtime.sessionLog.subscribe((a) => {
    if (
      a.workspace === key &&
      a.attempt_id === attempt_id &&
      (a.offset === undefined || a.offset >= boundary) &&
      typeof a.launch_id !== 'string'
    ) {
      emitSessionLogAppend(ws, client_id, attempt_id, a.event);
    }
  });
  SESSION_LOG_SUBS.add({ ws, client_id, attempt_id, off });
  log('subscribe-session-log %s attempt=%s mode=main', client_id, attempt_id);
}

/**
 * Handle `unsubscribe-session-log`. Payload: `{ id: client_id }`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleUnsubscribeSessionLog(ws, req) {
  const client_id = /** @type {any} */ (req.payload)?.id;
  let removed = false;
  for (const sub of SESSION_LOG_SUBS) {
    if (sub.ws === ws && sub.client_id === client_id) {
      try {
        sub.off();
      } catch {
        /* ignore */
      }
      SESSION_LOG_SUBS.delete(sub);
      removed = true;
    }
  }
  ws.send(
    JSON.stringify(makeOk(req, { id: client_id, unsubscribed: removed }))
  );
}

/**
 * The base placeholder the system-prompt preview is assembled with. The preview
 * is workspace-independent on purpose — it shows the CONTRACT, and pinning a
 * real branch name into it would make the same text read differently per
 * workspace for no gain.
 *
 * @type {string}
 */
const PREVIEW_TARGET_BASE = '<target_base>';

/**
 * One attempt's recorded send, or the missing shape. A record written before
 * UI-rxp3 carries neither field, which is a fact about the record rather than
 * an error — the reader shows "기록 없음" (fail-quiet contract consumption).
 *
 * @param {string} workspace
 * @param {any} attempt
 * @returns {{ attempt_id: string, system_prompt: string|null, task_prompt: string|null, recorded_at: number|null }|{ missing: true }}
 */
function promptRecordOf(workspace, attempt) {
  if (!attempt || typeof attempt !== 'object') {
    return { missing: true };
  }
  const file =
    typeof attempt.bead_id === 'string'
      ? readAttemptPrompts(workspace, attempt.bead_id, attempt.attempt_id)
      : null;
  if (file) {
    return file.system_prompt === null && file.task_prompt === null
      ? { missing: true }
      : file;
  }
  const system_prompt =
    typeof attempt.system_prompt === 'string' ? attempt.system_prompt : null;
  const task_prompt =
    typeof attempt.task_prompt === 'string' ? attempt.task_prompt : null;
  if (system_prompt === null && task_prompt === null) {
    return { missing: true };
  }
  return {
    attempt_id: String(attempt.attempt_id || ''),
    system_prompt,
    task_prompt,
    recorded_at:
      typeof attempt.started_at === 'number' ? attempt.started_at : null
  };
}

/**
 * Handle `get-attempt-prompt`. Payload: `{ attempt_id }`.
 *
 * Workspace scope follows `subscribe-session-log`: the connection's own
 * verified workspace, and nothing else. An attempt of another workspace is
 * simply not found here — the reader switches workspace to see it, exactly as
 * for its transcript.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleGetAttemptPrompt(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const attempt_id = typeof p.attempt_id === 'string' ? p.attempt_id : '';
  if (attempt_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { attempt_id: string }')
      )
    );
    return;
  }
  // Same optional `root_dir` as `subscribe-session-log` (UI-eey2 §9.5), and for
  // the same reason: the drawer's prompt toggle must read the prompt of the
  // attempt it is actually showing, not answer 기록 없음 because the attempt
  // lives in another repo.
  const key = targetWorkspaceOf(ws, req.payload);
  if (key === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.root_dir must be an absolute path in the available workspace list'
        )
      )
    );
    return;
  }
  let attempt = queueStore().snapshot(key).attempts[attempt_id];
  if (!attempt) {
    const file = findAttemptPrompts(key, attempt_id);
    if (file) {
      ws.send(
        JSON.stringify(
          makeOk(
            req,
            file.system_prompt === null && file.task_prompt === null
              ? { missing: true }
              : file
          )
        )
      );
      return;
    }
    const bead_id = beadOfTransferredAttempt(key, attempt_id);
    if (bead_id !== null) {
      attempt = transferredAttemptsFor(key, bead_id).find(
        (row) => row.attempt_id === attempt_id
      );
    }
  }
  ws.send(JSON.stringify(makeOk(req, promptRecordOf(key, attempt))));
}

/**
 * Handle `get-bead-prompt`. Payload: `{ bead_id }`.
 *
 * Keyed by BEAD rather than attempt (UI-rxp3 §5): the issue detail panel knows
 * which bead it is showing and nothing about attempts, so resolving the newest
 * recorded attempt is the server's job. A bead with no recorded attempt gets
 * the missing shape plus the default task prompt the next dispatch WOULD send,
 * so the panel can preview it without holding a copy of the text.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleGetBeadPrompt(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const bead_id = typeof p.bead_id === 'string' ? p.bead_id : '';
  if (bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = workspaceKeyOf(ws);
  const by_id = new Map(
    transferredAttemptsFor(key, bead_id).map((attempt) => [
      attempt.attempt_id,
      attempt
    ])
  );
  for (const attempt of Object.values(queueStore().snapshot(key).attempts)) {
    by_id.set(attempt.attempt_id, attempt);
  }
  const attempts = [...by_id.values()].filter(
    // The panel asks what the bead's own dispatch was told to do; a review
    // session's prompt is a different question the same bead id would answer
    // (UI-hk74 §7).
    (/** @type {any} */ a) =>
      a && a.bead_id === bead_id && isImplementationAttempt(a)
  );
  // Newest first by start time; an attempt that never started (a refusal
  // recorded before the spawn) sorts last and carries no prompt anyway.
  attempts.sort(
    (/** @type {any} */ a, /** @type {any} */ b) =>
      (typeof b.started_at === 'number' ? b.started_at : 0) -
      (typeof a.started_at === 'number' ? a.started_at : 0)
  );
  for (const attempt of attempts) {
    const record = promptRecordOf(key, attempt);
    if (!(/** @type {any} */ (record).missing)) {
      ws.send(JSON.stringify(makeOk(req, record)));
      return;
    }
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        missing: true,
        default_task_prompt: defaultTaskPrompt(bead_id)
      })
    )
  );
}

/**
 * Handle `get-bead-timeline`. Payload: `{ bead_id, root_dir? }`.
 *
 * The issue detail page's Worker 이력 섹션 (record-timeline-retention §9). The
 * WHOLE timeline, newest first — the section's question is "이 bead에 무슨 일이
 *있었나", which the 5 lines the failure tile carries cannot answer, and the
 * events are short enough that paging them server-side would only add a cursor
 * nobody needs. The section reveals them progressively on its own.
 *
 * The reply also carries `attempts`: the §7 union of the live queue and the
 * bead's transferred records. The detail panel's 세션 이력 and 총 사용량 read
 * the client queue store, which by construction holds only what `queue.json`
 * still has — so a bead whose records were transferred would show a timeline
 * and no sessions at all. This is the request that already asks the server for
 * one bead's whole history, so it answers with the whole record set too rather
 * than adding a second round trip for the same bead.
 *
 * An unknown bead, a workspace with no attachment, and a bead that has simply
 * never been dispatched all reply `{ bead_id, events: [], attempts: [] }`
 * rather than an error: the section draws nothing on an empty list, and three
 * different silences would be three ways of saying the same "이력 없음".
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleGetBeadTimeline(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const bead_id = typeof p.bead_id === 'string' ? p.bead_id : '';
  if (bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  // Same optional `root_dir` contract as `get-session-refs`: absent keeps the
  // connection's workspace, an unregistered path is refused rather than read.
  const key = targetWorkspaceOf(ws, req.payload);
  if (key === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.root_dir must be an absolute path in the available workspace list'
        )
      )
    );
    return;
  }
  // `readTimeline` returns oldest first; the section reads newest first, and
  // reversing HERE keeps the one ordering decision on the wire instead of in
  // every consumer.
  const events = readBeadTimeline(key, bead_id).slice().reverse();
  const attempts = transferredAttemptsFor(key, bead_id);
  const observations = getWorkerRuntime().workerSessionObservations;
  const prepared = await Promise.all(
    attempts.map((attempt) => observations.prepareHistorical(key, attempt))
  );
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id,
        events,
        attempts: attempts.map((attempt, index) =>
          stripPrompts({
            ...attempt,
            ...(prepared[index] ??
              (attempt.status === 'running'
                ? observations.get(key, attempt.attempt_id)
                : null))
          })
        )
      })
    )
  );
}

/**
 * @typedef {{ ws: WebSocket, id: string, root_dir: string, bead_id: string, fingerprint: string|undefined, live?: Record<string, any> }} BeadDetailSubscription
 * @typedef {{ at: number, id: string }} BeadDetailCursor
 */
/** @type {Set<BeadDetailSubscription>} */
const BEAD_DETAILS = new Set();
const BEAD_DETAIL_PAGE_SIZE = 20;

/** @param {WebSocket} ws */
export function detachBeadDetails(ws) {
  for (const sub of BEAD_DETAILS) {
    if (sub.ws === ws) {
      releaseBeadDetail(sub);
    }
  }
}

/** @param {BeadDetailSubscription} sub */
function releaseBeadDetail(sub) {
  BEAD_DETAILS.delete(sub);
  getWorkerRuntime().workerSessionObservations.releaseHistoricalDetail?.(
    sub.root_dir,
    sub
  );
}

/**
 * @param {BeadDetailSubscription} sub
 * @param {any[]} recorded
 * @param {boolean} [revalidate]
 */
function trackBeadDetailHistory(sub, recorded, revalidate = false) {
  return getWorkerRuntime().workerSessionObservations.trackHistoricalDetail(
    sub.root_dir,
    sub,
    recorded,
    () => historyChanged(sub.root_dir),
    revalidate
  );
}

/**
 * @param {BeadDetailSubscription} sub
 * @param {any[]} [recorded]
 */
function beadDetailRecords(
  sub,
  recorded = queueStore().readAttemptsForBead(sub.root_dir, sub.bead_id, true)
) {
  const events = readBeadTimeline(sub.root_dir, sub.bead_id);
  const observations = getWorkerRuntime().workerSessionObservations;
  const live = sub.live || {};
  const attempts = recorded.map((attempt) => {
    const id = attempt.attempt_id;
    const prepared = observations.get(sub.root_dir, id, attempt);
    const activity = live[id];
    if (attempt.status === 'running' && activity?.status === 'running') {
      const {
        usage,
        usage_legs,
        usage_segments,
        codex_children,
        delegation_sessions
      } = activity;
      return stripPrompts({
        ...attempt,
        usage,
        usage_legs,
        usage_segments,
        codex_children,
        delegation_sessions,
        ...prepared
      });
    }
    return stripPrompts({ ...attempt, ...prepared });
  });
  return { events, attempts };
}

/** @param {ReturnType<typeof beadDetailRecords>} records */
function beadDetailFingerprint(records) {
  return createHash('sha256')
    .update(canonicalJson(records) || '')
    .digest('hex');
}

/**
 * @param {string} root_dir
 * @param {Record<string, any>} [queue]
 * @param {string} [bead_id]
 */
function refreshBeadDetails(root_dir, queue, bead_id) {
  for (const sub of BEAD_DETAILS) {
    if (
      sub.root_dir !== root_dir ||
      (bead_id && sub.bead_id !== bead_id) ||
      sub.ws.readyState !== sub.ws.OPEN
    ) {
      continue;
    }
    try {
      if (queue) {
        sub.live = Object.fromEntries(
          Object.entries(queue.attempts || {}).filter(
            ([, attempt]) =>
              /** @type {any} */ (attempt)?.bead_id === sub.bead_id
          )
        );
      }
      const recorded = queueStore().readAttemptsForBead(
        root_dir,
        sub.bead_id,
        true
      );
      trackBeadDetailHistory(sub, recorded);
      const fingerprint = beadDetailFingerprint(
        beadDetailRecords(sub, recorded)
      );
      if (sub.fingerprint !== undefined && fingerprint !== sub.fingerprint) {
        sub.fingerprint = fingerprint;
        sub.ws.send(
          JSON.stringify({
            id: `evt-${Date.now()}`,
            ok: true,
            type: 'bead-detail-changed',
            payload: { id: sub.id, root_dir, bead_id: sub.bead_id }
          })
        );
      }
    } catch (err) {
      log('bead detail refresh failed for %s: %o', sub.bead_id, err);
    }
  }
}

/**
 * @param {any[]} records
 * @param {string} id_field
 * @param {string} time_field
 * @param {BeadDetailCursor|null} cursor
 */
export function beadDetailPage(records, id_field, time_field, cursor) {
  /** @param {any} row */
  const keyOf = (row) => ({
    at: Number.isFinite(row[time_field]) ? row[time_field] : 0,
    id: String(row[id_field])
  });
  /**
   * @param {BeadDetailCursor} a
   * @param {BeadDetailCursor} b
   */
  const compare = (a, b) =>
    b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  const ordered = records
    .filter((row) => cursor === null || compare(keyOf(row), cursor) > 0)
    .sort((a, b) => compare(keyOf(a), keyOf(b)));
  const items = ordered.slice(0, BEAD_DETAIL_PAGE_SIZE);
  return {
    items,
    cursor:
      ordered.length > items.length ? keyOf(items[items.length - 1]) : null
  };
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleBeadDetail(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.id !== 'string' || !p.id) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'payload requires id'))
    );
    return;
  }
  let sub = [...BEAD_DETAILS].find((row) => row.ws === ws && row.id === p.id);
  if (req.type === 'unsubscribe-bead-detail') {
    if (sub) {
      releaseBeadDetail(sub);
    }
    ws.send(JSON.stringify(makeOk(req, { id: p.id })));
    return;
  }
  if (req.type === 'subscribe-bead-detail') {
    const root_dir = typeof p.root_dir === 'string' && targetWorkspaceOf(ws, p);
    if (!root_dir || typeof p.bead_id !== 'string' || !p.bead_id) {
      ws.send(
        JSON.stringify(
          makeError(
            req,
            'bad_request',
            'payload requires a registered root_dir and bead_id'
          )
        )
      );
      return;
    }
    if (sub) {
      releaseBeadDetail(sub);
    }
    sub = {
      ws,
      id: p.id,
      root_dir,
      bead_id: p.bead_id,
      fingerprint: undefined
    };
    BEAD_DETAILS.add(sub);
  }
  if (!sub) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'detail subscription not found')
      )
    );
    return;
  }

  const stream = p.stream;
  const cursor = p.cursor ?? null;
  if (
    (stream !== undefined && stream !== 'events' && stream !== 'attempts') ||
    (cursor !== null &&
      (!stream || !Number.isFinite(cursor.at) || typeof cursor.id !== 'string'))
  ) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'invalid detail cursor'))
    );
    return;
  }

  try {
    const { root_dir, bead_id } = sub;
    const recorded = queueStore().readAttemptsForBead(root_dir, bead_id, true);
    // Observations can reconcile delegated or native child usage for older rows.
    // Include them in the total even when the detailed row lies outside the page.
    await Promise.all(trackBeadDetailHistory(sub, recorded, true));
    if (!BEAD_DETAILS.has(sub)) {
      ws.send(
        JSON.stringify(
          makeError(req, 'bad_request', 'detail subscription ended')
        )
      );
      return;
    }
    // Read after preparation so the reply reflects a queue transition that
    // happened while historical observations were being prepared.
    const current = queueStore().readAttemptsForBead(root_dir, bead_id, true);
    trackBeadDetailHistory(sub, current);
    if (sub.live === undefined) {
      const running = Object.fromEntries(
        current
          .filter((attempt) => attempt.status === 'running')
          .map((attempt) => [attempt.attempt_id, attempt])
      );
      sub.live = attemptsWithUsage({ attempts: running }, root_dir);
    }
    const records = beadDetailRecords(sub, current);
    sub.fingerprint = beadDetailFingerprint(records);
    const catalog = runtimeCatalog();
    const attempts = Object.fromEntries(
      records.attempts.map((row) => [row.attempt_id, row])
    );
    ws.send(
      JSON.stringify(
        makeOk(req, {
          id: sub.id,
          root_dir,
          bead_id,
          ...(stream !== 'attempts'
            ? {
                events: beadDetailPage(records.events, 'event_id', 'at', cursor)
              }
            : {}),
          ...(stream !== 'events'
            ? {
                attempts: beadDetailPage(
                  records.attempts,
                  'attempt_id',
                  'started_at',
                  cursor
                )
              }
            : {}),
          ...(typeof p.attempt_id === 'string'
            ? {
                attempt: Object.hasOwn(attempts, p.attempt_id)
                  ? attempts[p.attempt_id]
                  : null
              }
            : {}),
          usage: summarizeUsage(sumAttemptUsage(attempts, bead_id, catalog))
        })
      )
    );
  } catch (err) {
    log('bead detail read failed for %s: %o', sub.bead_id, err);
    if (ws.readyState === ws.OPEN) {
      ws.send(
        JSON.stringify(
          makeError(req, 'server_error', 'Unable to read bead detail')
        )
      );
    }
  }
}

/**
 * Handle `get-worker-system-prompt`. Payload: `{}`.
 *
 * Assembles the contract through `preamble.js` — the single owner of the text —
 * rather than shipping a client-side copy that would drift the first time the
 * contract changes. The default variant is the one the scheduler actually
 * dispatches with (`fast_track: true`, PR-submitting), because that is what
 * every queued bead gets; the conditional variants ride along with the
 * condition that selects them.
 *
 * The reply is a constant of the contract, not of the request: there is no
 * payload field to read, so there is none to validate either.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleGetWorkerSystemPrompt(ws, req) {
  const dispatch = applyPreamble('', {
    fast_track: true,
    target_base: PREVIEW_TARGET_BASE
  });
  const disposition = applyPreamble('', {
    fast_track: true,
    pr_submit: false,
    disposition: true
  });
  ws.send(
    JSON.stringify(
      makeOk(req, {
        target_base_placeholder: PREVIEW_TARGET_BASE,
        system_prompt: dispatch.system_prompt,
        variants: [
          {
            key: 'dispatch',
            label: '워커 디스패치 (기본)',
            condition:
              'fast_track · PR 제출 · target_base 해석됨 — 큐 디스패치·재개·충돌 해결',
            system_prompt: dispatch.system_prompt
          },
          {
            key: 'disposition',
            label: 'REVISE 처분 세션',
            condition:
              'disposition — PR 미제출, base push·hook 판정 면제 (가드 계약 처분 변형)',
            system_prompt: disposition.system_prompt
          }
        ]
      })
    )
  );
}

/**
 * Test-only: clear subscribers and the queue store's in-memory cache.
 */
export function __resetWorkerQueueForTest() {
  SUBSCRIBERS.clear();
  BEAD_DETAILS.clear();
  account_catalog_generation += 1;
  worker_account_catalog = defaultWorkerAccountCatalog();
  claude_account_catalog = null;
  codex_account_catalog = null;
  account_catalog_refresh = null;
  workspace_accounts_reader = defaultWorkspaceAccountsReader();
  workspace_account_defaults_cache.clear();
  followup_placement_cache.clear();
  for (const sub of SESSION_LOG_SUBS) {
    try {
      sub.off();
    } catch {
      /* ignore */
    }
  }
  SESSION_LOG_SUBS.clear();
  queueStore().__clearCacheForTest();
  // The PR observation cache is server memory too — a leftover observation
  // would decorate the next test's snapshot (worker-phase2 §4).
  getWorkerRuntime().prObservations.clear();
  // Same for cached bead titles (UI-12k6).
  getWorkerRuntime().titleCache.clear();
  // ...and for cached REVISE-parking observations (UI-hs11).
  getWorkerRuntime().reviseParked.clear();
  getWorkerRuntime().workerSessionObservations.clear?.();
}

/**
 * Handle `subscribe-worker-queue`. Payload: `{ id: client_id }`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleSubscribeWorkerQueue(ws, req) {
  const client_id = /** @type {any} */ (req.payload)?.id;
  if (typeof client_id !== 'string' || client_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload.id must be a non-empty string')
      )
    );
    return;
  }
  const key = workspaceKeyOf(ws);
  for (const existing of subscribersFor(key)) {
    if (existing.ws === ws && existing.client_id === client_id) {
      subscribersFor(key).delete(existing);
    }
  }
  const sub = {
    ws,
    client_id,
    summary: /** @type {any} */ (req.payload)?.format === 'summary'
  };
  subscribersFor(key).add(sub);
  log('subscribe-worker-queue %s ws=%s', client_id, key);
  void DIRECT_CAPABILITIES.refresh(() => {
    if (subscribersFor(key).has(sub)) {
      fanout(key, queueStore().snapshot(key));
    }
  }).catch((err) => log('direct capabilities refresh failed: %o', err));
  ws.send(JSON.stringify(makeOk(req, { id: client_id })));
  try {
    const body = {
      root_dir: key,
      queue: decorateQueue(key, queueStore().snapshot(key))
    };
    pushQueueFrames([sub], 'worker-queue', body);
  } catch (err) {
    log('worker: initial queue split failed for %s: %o', key, err);
  }
  // 세션 레인의 "on subscribe" 스캔 (UI-0a2m): 스냅샷의 `session_active`는
  // fill 없는 peek이므로, 콜드 캐시를 채우는 트리거는 구독이 소유한다. 완료는
  // 모니터 모듈이 배선한 `setOnFilled`가 이 워크스페이스의 스냅샷 재전송으로
  // 전달한다. Fail-quiet: 스캔이 못 떠도 구독은 성립한다.
  try {
    getWorkerRuntime().runnableCache.refresh(key);
  } catch (err) {
    log('runnable refresh on subscribe failed for %s: %o', key, err);
  }
  // The snapshot above is sent SYNCHRONOUSLY with whatever the registry already
  // holds; the scan is the "on subscribe" refresh trigger (UI-7agi §1) and its
  // result reaches the client through the ordinary fanout. Deliberately not
  // awaited — a slow `bd list` must not delay the first paint.
  void refreshWorkerExternalPrs(key)
    .then((scanned) => {
      if (scanned) {
        fanout(key, queueStore().snapshot(key));
      }
    })
    .catch((err) => {
      log('external PR refresh failed for %s: %o', key, err);
    });
  void refreshWorkerAccountCatalog()
    .then(() => {
      fanout(key, queueStore().snapshot(key));
    })
    .catch((err) => {
      log('account catalog refresh failed for %s: %o', key, err);
    });
}

/**
 * Handle `unsubscribe-worker-queue`. Payload: `{ id: client_id }`.
 *
 * Sweeps the WHOLE registry the way {@link detachWorkerQueue} does, not just the
 * connection's current workspace bucket: the client unsubscribes AFTER
 * `set-workspace` has already repointed the connection, so the entry to remove
 * lives under the PREVIOUS workspace key.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleUnsubscribeWorkerQueue(ws, req) {
  const client_id = /** @type {any} */ (req.payload)?.id;
  let removed = false;
  for (const set of SUBSCRIBERS.values()) {
    for (const sub of set) {
      if (sub.ws === ws && sub.client_id === client_id) {
        set.delete(sub);
        removed = true;
      }
    }
  }
  for (const [workspace, set] of SUBSCRIBERS) {
    if (set.size === 0 && !monitorRetainsHistoricalUsage(workspace)) {
      getWorkerRuntime().workerSessionObservations.releaseHistorical?.(
        workspace
      );
    }
  }
  getWorkerRuntime().runnableCache.releaseObservationsIfIdle?.();
  ws.send(
    JSON.stringify(makeOk(req, { id: client_id, unsubscribed: removed }))
  );
}

/**
 * Reply with the mutation result and fan out a fresh snapshot on success.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {string} workspace_key
 * @param {import('../worker/queue-store.js').QueueOpResult} result
 * @param {boolean} [notify] - False when the shared body already fanned out.
 * @param {import('../../app/utils/placement/apply.js').Position[]} [positions]
 * @param {Array<{id:string,reason:string}>} [skipped] - Beads an automatic
 * replan left out.
 */
function replyMutation(
  ws,
  req,
  workspace_key,
  result,
  notify = true,
  positions,
  skipped = []
) {
  ws.send(
    JSON.stringify(
      makeOk(req, {
        applied: result.ok,
        ...result.batch,
        ...(positions ? { positions, revision: result.queue.revision } : {}),
        ...(skipped.length ? { skipped } : {}),
        conflict: result.conflict,
        queue: decorateQueue(workspace_key, /** @type {any} */ (result.queue))
      })
    )
  );
  if (
    result.ok &&
    [
      'worker-queue-place',
      'worker-queue-start-now',
      'worker-queue-set-orchestration-defaults'
    ].includes(req.type)
  ) {
    void import('./difficulty-handlers.js')
      .then(({ prepareAssignments }) => prepareAssignments(workspace_key))
      .catch(() => {});
  }
  if (result.ok && notify) {
    fanout(workspace_key, /** @type {any} */ (result.queue));
  }
}

/**
 * @param {any} payload
 * @returns {number}
 */
function revisionOf(payload) {
  const rev = payload?.expected_revision;
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : -1;
}

/**
 * Recalculate the selected preview after admission, on the snapshot
 * the queue write is about to use. Manual and REST placements have no preview.
 *
 * @param {string} workspace
 * @param {import('../worker/queue-store.js').Queue} snapshot
 * @param {any} payload
 * @param {ReturnType<typeof placeBundleShapeOf>} [shape]
 */
function matchesAppendPreview(workspace, snapshot, payload, shape = null) {
  const preview = payload.append_preview;
  if (
    !Array.isArray(preview?.chosen) ||
    (preview.placement_strategy !== undefined &&
      !isPlacementStrategy(preview.placement_strategy)) ||
    (preview.policy !== undefined &&
      (preview.policy !== 'automatic' ||
        preview.chosen.length !== 1 ||
        shape !== null)) ||
    !preview.chosen.every(
      (/** @type {unknown} */ id) => typeof id === 'string'
    ) ||
    new Set(preview.chosen).size !== preview.chosen.length ||
    !Array.isArray(preview.display_order) ||
    !preview.display_order.every(
      (/** @type {unknown} */ id) => typeof id === 'string'
    )
  ) {
    return false;
  }
  const queue = /** @type {any} */ (decorateQueue(workspace, snapshot));
  const strategy = preview.placement_strategy ?? queue.placement_strategy;
  const status = projectStatuses(queue.placement_status, strategy);
  if (
    !queue.placement_status ||
    preview.chosen.some(
      (/** @type {string} */ id) =>
        !['ready', 'fixed_only', 'no_counterpart'].includes(status[id]?.state)
    )
  ) {
    return false;
  }
  const plan = computePlacement({
    queue,
    relations: queue.placement_relations,
    placement_strategy: strategy,
    policy: preview.policy,
    display_order: preview.display_order,
    chosen: preview.chosen,
    priority: placementPriority(workspace, snapshot)
  });
  const expected = plan.by_id[shape ? shape.steps[0].bead_id : payload.bead_id];
  if (plan.blocked || !expected || expected.lane !== payload.lane) {
    return false;
  }
  if (!shape) {
    return isLonePlace(expected) && expected.index === payload.index;
  }
  const bundle = bundlePayload(expected, plan.revision, '');
  return (
    !isLonePlace(expected) &&
    canonicalJson(bundle.binds) === canonicalJson(shape.binds) &&
    canonicalJson(bundle.steps) === canonicalJson(shape.steps)
  );
}

/**
 * @param {string} workspace
 * @param {import('../worker/queue-store.js').Queue} snapshot
 */
function placementPriority(workspace, snapshot) {
  return Object.fromEntries(
    runnableRows(workspace, snapshot)
      .filter((row) => Number.isInteger(row.priority))
      .map((row) => [row.bead_id, row.priority])
  );
}

/**
 * Handle `worker-queue-place`. Payload:
 * `{ bead_id, lane?: 'parallel'|'s1'..'s5', index?, expected_revision }`
 * (UI-04vo §5). New entry and cross-lane move share this op — the store
 * removes the bead from its origin lane before inserting. An absent lane (or
 * a legacy value like `'serial'`) lands in the parallel lane; an out-of-range
 * serial slot is rejected by the store CAS layer.
 *
 * Queue entry is admission-gated (worker-autorun-policy §1): a live attachment
 * applies the full validator, while an inactive workspace still performs an
 * authoritative worker-ineligible label read. A refusal replies
 * `{ applied:false, admission_reason }` without mutating the queue.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerQueuePlace(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || !validAutoPosition(p, false, true)) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const outcome = await placeBeadInQueue(key, {
    bead_id: p.bead_id,
    auto_position: p.auto_position,
    queue_actions: p.queue_actions,
    ...(p.auto_position ? { placement_strategy: p.placement_strategy } : {}),
    request_origin: { source: 'ui_placement' },
    lane: typeof p.lane === 'string' ? p.lane : undefined,
    index: typeof p.index === 'number' ? p.index : undefined,
    ...(p.append_preview === undefined
      ? {}
      : {
          placement_strategy: p.append_preview?.placement_strategy,
          matches_preview: (
            /** @type {import('../worker/queue-store.js').Queue} */ queue
          ) => matchesAppendPreview(key, queue, p)
        }),
    expected_revision: revisionOf(p)
  });
  if (p.auto_position) {
    const { queue, ...result } = outcome;
    ws.send(
      JSON.stringify(
        makeOk(req, {
          ...result,
          revision: queue.revision,
          queue: decorateQueue(key, queue)
        })
      )
    );
    return;
  }
  if (typeof outcome.admission_reason === 'string') {
    // The refusal's own fanout already happened inside the shared body; this
    // reply only carries the reason back to the client that asked.
    ws.send(
      JSON.stringify(
        makeOk(req, {
          applied: false,
          conflict: false,
          admission_reason: outcome.admission_reason,
          queue: decorateQueue(key, outcome.queue)
        })
      )
    );
    return;
  }
  replyMutation(
    ws,
    req,
    key,
    {
      ok: outcome.applied,
      conflict: outcome.conflict,
      queue: outcome.queue
    },
    false
  );
}

/**
 * Handle `worker-queue-place-plan`. Payload:
 * `{ root_dir?, plan_path, lane: 's1'..'s5', expected_revision }` (UI-ruwu §3).
 *
 * The workspace is the request's `root_dir` (validated by
 * {@link mutationWorkspaceOf}), never silently the connection's. The targets are
 * chosen by the server from its own snapshot, so the payload names only the
 * plan and the serial lane. The reply carries `placed` and `skipped`
 * (admission-refused members, reply-only) next to the usual
 * `{ applied, conflict, queue }`; a write fans out like every queue mutation.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerQueuePlacePlan(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (Object.hasOwn(p, 'shared_action')) {
    const key = mutationWorkspaceOf(ws, req);
    if (!key) {
      return;
    }
    try {
      const result = await sharedPlacement(key, p);
      ws.send(JSON.stringify(makeOk(req, { shared_placement: result })));
    } catch (error) {
      ws.send(JSON.stringify(makeOk(req, { reason: sharedFailure(error) })));
    }
    return;
  }
  if (typeof p.plan_path !== 'string' || p.plan_path.trim().length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { plan_path: string }')
      )
    );
    return;
  }
  if (typeof p.lane !== 'string' || !/^s[1-5]$/.test(p.lane)) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          "payload.lane must be a serial lane id ('s1'..'s5')"
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const lane_count = queueStore().snapshot(key).serial_lane_count;
  if (Number(p.lane.slice(1)) > lane_count) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', `serial lane ${p.lane} is not configured`)
      )
    );
    return;
  }
  const outcome = await placePlanInQueue(key, {
    plan_path: p.plan_path.trim(),
    lane: p.lane,
    expected_revision: revisionOf(p)
  });
  if (outcome.applied) {
    void import('./difficulty-handlers.js')
      .then(({ prepareAssignments }) => prepareAssignments(key))
      .catch(() => {});
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        applied: outcome.applied,
        conflict: outcome.conflict,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        placed: outcome.placed,
        skipped: outcome.skipped,
        queue: decorateQueue(key, outcome.queue)
      })
    )
  );
}

/**
 * Handle `worker-queue-place-bundle` (UI-blx2 §3.4). Payload:
 * `{ root_dir?, expected_revision, lane: 's1'..'s5', binds: string[],
 * steps: [{ bead_id, index }] }`.
 *
 * One 묶음 of the placement plan in one store CAS: bind at most one lane-less
 * occupant, then move or add the steps in order. With `append_preview`, check
 * the chosen candidates and the resulting lane and steps again before writing.
 * Reply: `{ applied, conflict, queue }`
 * plus `reason` (store refusal) or `admission_reason` + `bead_id` (a step the
 * admission refused; nothing written). A write fans out once.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerQueuePlaceBundle(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    !validAutoPosition(p, true, true) ||
    (!p.auto_position &&
      (typeof p.lane !== 'string' || !/^s[1-5]$/.test(p.lane)))
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          "payload.lane must be a serial lane id ('s1'..'s5')"
        )
      )
    );
    return;
  }
  const shape = placeBundleShapeOf(p);
  if (shape === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { binds: string[], steps: [{ bead_id: string, index: integer }] }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const outcome = await placeBundleInQueue(key, {
    lane: p.lane,
    auto_position: p.auto_position,
    index: p.index,
    ...(p.auto_position ? { placement_strategy: p.placement_strategy } : {}),
    binds: shape.binds,
    steps: shape.steps,
    ...(p.append_preview === undefined
      ? {}
      : {
          placement_strategy: p.append_preview?.placement_strategy,
          matches_preview: (
            /** @type {import('../worker/queue-store.js').Queue} */ queue
          ) => matchesAppendPreview(key, queue, p, shape)
        }),
    expected_revision: revisionOf(p)
  });
  if (outcome.applied) {
    void import('./difficulty-handlers.js')
      .then(({ prepareAssignments }) => prepareAssignments(key))
      .catch(() => {});
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        applied: outcome.applied,
        conflict: outcome.conflict,
        ...(p.auto_position
          ? { positions: outcome.positions, revision: outcome.queue.revision }
          : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.admission_reason
          ? {
              admission_reason: outcome.admission_reason,
              bead_id: outcome.bead_id
            }
          : {}),
        queue: decorateQueue(key, outcome.queue)
      })
    )
  );
}

/**
 * Acknowledge a refresh and send its progress directly to the originating
 * connection. Progress uses its own envelope ID so it can precede the reply.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerPlacementRejudge(ws, req) {
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const service = placementServiceHandle();
  if (!service) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'placement_unavailable',
          'placement judgment is not running on this server'
        )
      )
    );
    return;
  }
  const p = /** @type {any} */ (req.payload || {});
  const request_id =
    typeof p.request_id === 'string' && p.request_id ? p.request_id : req.id;
  const identity = { request_id, root_dir: key };
  /** @param {PlacementRefreshCounts} counts */
  const notify = (counts) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify(
          makeOk(
            {
              id: `placement-refresh:${req.id}`,
              type: 'worker-placement-refresh-progress'
            },
            { ...identity, ...counts }
          )
        )
      );
    }
  };
  const outcome =
    p.mode === 'replan'
      ? await service.preview(key, 'replan', true, notify)
      : await service.rejudge(key, notify);
  ws.send(JSON.stringify(makeOk(req, { ...identity, ...outcome })));
}

/** @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerPlacementBatch(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const key = targetWorkspaceOf(ws, p);
  const socket = /** @type {any} */ (ws);
  if (!key || p.root_dir !== key) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'require a registered workspace')
      )
    );
    return;
  }
  if (
    socket.read_only === true ||
    socket.can_write === false ||
    p.read_only === true ||
    p.can_write === false
  ) {
    ws.send(JSON.stringify(makeError(req, 'read_only', 'read only')));
    return;
  }
  const result = placementBatchRequest(
    key,
    p,
    req.type === 'worker-placement-batch'
  );
  ws.send(
    JSON.stringify(
      result.code
        ? makeError(req, result.code, 'placement request rejected')
        : makeOk(req, result)
    )
  );
}

export { handleWorkerPlacementBatch as handleWorkerPlacementBatchStatus };

/** @param {WebSocket} ws
 * @param {RequestEnvelope} req */
export async function handleWorkerPlacementPreview(ws, req) {
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const p = /** @type {any} */ (req.payload || {});
  const current = () => decorateQueue(key, queueStore().snapshot(key));
  const queue = current();
  if (p.read_only === true) {
    ws.send(JSON.stringify(makeOk(req, { queue })));
    return;
  }
  await placementServiceHandle()?.preview(
    key,
    p.mode === 'replan' ? 'replan' : 'append'
  );
  ws.send(JSON.stringify(makeOk(req, { queue: current() })));
}

/** @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerQueueSetPlacementStrategy(ws, req) {
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const p = /** @type {any} */ (req.payload || {});
  if (
    !isPlacementStrategy(p.placement_strategy) ||
    !Number.isInteger(p.expected_revision)
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'invalid placement strategy input')
      )
    );
    return;
  }
  replyMutation(
    ws,
    req,
    key,
    queueStore().setPlacementStrategy(key, {
      placement_strategy: p.placement_strategy,
      expected_revision: p.expected_revision
    })
  );
}

/** @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerQueueReplan(ws, req) {
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const p = /** @type {any} */ (req.payload || {});
  const automatic = p.auto_position === true;
  const strings = (/** @type {unknown} */ value) =>
    Array.isArray(value) && value.every((id) => typeof id === 'string');
  if (
    (p.placement_strategy !== undefined &&
      !isPlacementStrategy(p.placement_strategy)) ||
    !strings(p.chosen) ||
    new Set(p.chosen).size !== p.chosen.length ||
    !strings(p.unchecked) ||
    !strings(p.display_order) ||
    !p.layout ||
    !Object.values(p.layout).every(strings) ||
    !p.pins ||
    Object.values(p.pins).some(
      (pin) =>
        !pin || typeof pin.lane !== 'string' || !Number.isInteger(pin.index)
    )
  ) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'invalid replan input'))
    );
    return;
  }
  const snapshot = () => queueStore().snapshot(key);
  const refuse = () =>
    replyMutation(ws, req, key, {
      ok: false,
      conflict: true,
      queue: snapshot()
    });
  const matches = () =>
    automatic
      ? queueStore().actionRevisionMatches(
          key,
          revisionOf(p),
          actionKeys(snapshot(), req.type, p)
        )
      : snapshot().revision === p.expected_revision;
  if (!matches()) {
    refuse();
    return;
  }
  const available = new Set(
    runnableRows(key, snapshot())
      .filter(isPlaceableCandidate)
      .map((row) => row.bead_id)
  );
  if (
    (!automatic &&
      p.chosen.some((/** @type {string} */ id) => !available.has(id))) ||
    p.chosen.some((/** @type {string} */ id) => p.unchecked.includes(id))
  ) {
    refuse();
    return;
  }
  const before = waitingLayout(snapshot());
  if (automatic && !validReplanSelection(snapshot(), p)) {
    refuse();
    return;
  }
  const changed = replanChanges(before, p);
  /** @type {string[]} */
  const stale = [];
  /** @type {{blocker:string,blockee:string}[]} */
  const edges = [];
  /** @type {Map<string,string>} */
  const dropped = new Map();
  for (const id of changed) {
    /** @type {import('../worker/admission.js').AdmissionResult} */
    const admission = automatic
      ? await checkWorkerQueueAdmission(key, id, true).catch((err) => {
          log('replan admission read for %s failed: %o', id, err);
          return { ok: false, reason: /** @type {const} */ ('git_error') };
        })
      : await checkWorkerQueueAdmission(key, id, false);
    if (automatic) {
      const reason = replanDropReason(id, admission, p.chosen, available);
      if (reason) {
        dropped.set(id, reason);
        continue;
      }
    } else if (!admission.ok) {
      refuse();
      return;
    }
    if (admission.stale) {
      stale.push(id);
    }
    if (automatic) {
      edges.push(...registrationEdges(id, admission));
    }
  }
  const prerequisites = writePrerequisites(
    key,
    Object.values(p.layout).flat(),
    null
  );
  let waits = prerequisites.now();
  while (waits === null && (await prerequisites.read())) {
    waits = prerequisites.now();
  }
  if (waits === null) {
    refuse();
    return;
  }
  const queue = /** @type {any} */ (decorateQueue(key, snapshot()));
  const strategy = p.placement_strategy ?? queue.placement_strategy;
  const statuses = projectStatuses(queue.placement_status, strategy);
  const waiting_status = projectStatuses(
    queue.placement_waiting_status,
    strategy
  );
  // A defer settled while the admissions were read wins over this request,
  // also for a bead that passed while another one was left out (UI-rj2g).
  const raw = snapshot();
  const deferred =
    automatic &&
    [...changed].some(
      (id) =>
        revisionOf(p) <= (raw.followup_invalid_through[id] ?? -1) ||
        revisionOf(p) <= (raw.placement_batches?.invalid_through?.[id] ?? -1)
    );
  if (
    deferred ||
    !matches() ||
    (!automatic &&
      (!queue.placement_status ||
        p.chosen.some(
          (/** @type {string} */ id) =>
            !['ready', 'fixed_only', 'no_counterpart'].includes(
              statuses[id]?.state
            )
        )))
  ) {
    refuse();
    return;
  }
  const skipped = [...dropped].map(([id, reason]) => ({ id, reason }));
  if (dropped.size && dropped.size === changed.size) {
    replyMutation(
      ws,
      req,
      key,
      { ok: false, conflict: false, queue: snapshot() },
      false,
      undefined,
      skipped
    );
    return;
  }
  const waiting = Object.keys(movablePositions(queue));
  const ready = Object.keys(statuses).filter(
    (id) =>
      ['ready', 'fixed_only', 'no_counterpart'].includes(statuses[id].state) &&
      !p.unchecked.includes(id)
  );
  if (
    !automatic &&
    canonicalJson(ready.sort()) !== canonicalJson([...p.chosen].sort())
  ) {
    refuse();
    return;
  }
  if (
    !automatic &&
    waiting.some(
      (id) =>
        !['ready', 'fixed_only', 'no_counterpart'].includes(
          waiting_status[id]?.state
        )
    )
  ) {
    refuse();
    return;
  }
  const plan = automatic
    ? automaticReplan(key, snapshot(), queue, {
        selection: { ...p, placement_strategy: strategy },
        changed,
        dropped,
        edges,
        waits
      })
    : computePlacement({
        mode: 'replan',
        placement_strategy: strategy,
        queue,
        relations: queue.placement_relations,
        chosen: p.chosen,
        display_order: p.display_order,
        priority: placementPriority(key, queue),
        pins: p.pins
      });
  if (
    !plan ||
    plan.blocked ||
    (!automatic && canonicalJson(plan.layout) !== canonicalJson(p.layout))
  ) {
    refuse();
    return;
  }
  const layout = automatic
    ? /** @type {Record<string,string[]>} */ (plan.layout)
    : p.layout;
  /**
   * The actual seats to report. A passed waiting bead the recalculation left
   * in its seat is not in the plan's order, so its seat is added here.
   *
   * @param {import('../worker/queue-store.js').Queue} next
   */
  const seats = (next) => {
    const positions = replanPositions(next, plan);
    for (const id of dropped.size ? changed : []) {
      const seat =
        !dropped.has(id) &&
        !positions.some((position) => position.bead_id === id) &&
        registeredPosition(next, id);
      if (seat) {
        positions.push(seat);
      }
    }
    return positions;
  };
  if (canonicalJson(before) === canonicalJson(layout)) {
    const save = strategy !== queue.placement_strategy;
    /** @type {import('../worker/queue-store.js').QueueOpResult} */
    const kept = save
      ? queueStore().setPlacementStrategy(key, {
          placement_strategy: strategy,
          expected_revision: queue.revision
        })
      : { ok: true, conflict: false, queue: snapshot() };
    const partial = kept.ok && dropped.size > 0;
    replyMutation(
      ws,
      req,
      key,
      kept,
      save,
      partial ? seats(kept.queue) : undefined,
      partial ? skipped : []
    );
    return;
  }
  const result = queueStore().replan(key, {
    expected_revision: queue.revision,
    placement_strategy: p.placement_strategy,
    layout,
    pins: plan.pins || {},
    added: plan.added || [],
    stale,
    waits
  });
  replyMutation(
    ws,
    req,
    key,
    result,
    true,
    automatic && result.ok ? seats(result.queue) : undefined,
    result.ok ? skipped : []
  );
  if (result.ok) {
    void tickWorkerQueue(key).catch((err) => log('tick after replan: %o', err));
  }
}

/** @param {string} key
 * @param {import('../worker/queue-store.js').Queue} queue
 * @param {import('../../app/utils/placement/compute.js').PlacementPlan} plan
 * @param {Record<string,string[]>} proposed
 * @param {{blocker:string,blockee:string}[]} edges
 * @param {Set<string>} changed
 * @param {{blocker:string,blockee:string}[]} waits */
function validateAutomaticLayout(
  key,
  queue,
  plan,
  proposed,
  edges,
  changed,
  waits
) {
  const layout = /** @type {Record<string,string[]>} */ (plan.layout);
  for (const lane of Object.keys(layout)) {
    edges.push(...laneBlocksEdges(key, queue, lane, layout[lane]));
  }
  return (
    finalizeReplan(queue, plan, proposed, edges, waits) &&
    !Object.entries(waitingLayout(queue)).some(([lane, ids]) =>
      ids.some((id, index) => layout[lane]?.[index] !== id && !changed.has(id))
    )
  );
}

/**
 * Plan an automatic replan on the latest queue and recheck it. When beads were
 * dropped the sent layout no longer applies, so the seats the server computes
 * for the rest take its place as the reference (UI-rj2g).
 *
 * @param {string} key
 * @param {import('../worker/queue-store.js').Queue} snapshot
 * @param {any} queue - The decorated snapshot.
 * @param {{selection:Pick<ReplanSelection,'chosen'|'unchecked'|'display_order'|'layout'|'pins'|'placement_strategy'>,changed:Set<string>,dropped:ReadonlyMap<string,string>,edges:{blocker:string,blockee:string}[],waits:{blocker:string,blockee:string}[]}} input
 * @returns {import('../../app/utils/placement/compute.js').PlacementPlan|null}
 */
function automaticReplan(
  key,
  snapshot,
  queue,
  { selection, changed, dropped, edges, waits }
) {
  const kept = dropped.size
    ? reduceReplan(snapshot, selection, changed, dropped)
    : selection;
  const plan = registrationPlan({
    mode: 'replan',
    queue,
    chosen: kept.chosen,
    display_order: kept.display_order,
    placement_strategy: kept.placement_strategy,
    relations: queue.placement_relations,
    priority: placementPriority(key, queue),
    pins: /** @type {any} */ (kept.pins)
  });
  // Copied, because the final check reorders the plan's own layout.
  const proposed = dropped.size
    ? /** @type {Record<string,string[]>} */ (structuredClone(plan.layout))
    : kept.layout;
  if (
    dropped.size &&
    !validReplanSelection(snapshot, { ...kept, layout: proposed })
  ) {
    return null;
  }
  const passed = new Set([...changed].filter((id) => !dropped.has(id)));
  return validateAutomaticLayout(
    key,
    queue,
    plan,
    proposed,
    edges,
    passed,
    waits
  )
    ? plan
    : null;
}

/**
 * The beads a batch replan leaves out, with each one's own reason.
 *
 * @param {string} key
 * @param {import('../worker/queue-store.js').Queue} snapshot
 * @param {ReplanSelection} input
 * @param {Set<string>} changed
 * @param {Map<string,import('../worker/admission.js').AdmissionResult>} admissions
 */
export function batchReplanDrops(key, snapshot, input, changed, admissions) {
  const available = new Set(
    runnableRows(key, snapshot)
      .filter(isPlaceableCandidate)
      .map((row) => row.bead_id)
  );
  /** @type {Map<string,string>} */
  const dropped = new Map();
  for (const [id, admission] of admissions) {
    const reason =
      changed.has(id) &&
      replanDropReason(id, admission, input.chosen, available);
    if (reason) {
      dropped.set(id, reason);
    }
  }
  return dropped;
}

/** @param {string} key
 * @param {import('../worker/queue-store.js').Queue} snapshot
 * @param {ReplanSelection} input
 * @param {Set<string>} changed
 * @param {ReadonlyMap<string,string>} dropped
 * @param {{blocker:string,blockee:string}[]} edges
 * @param {{blocker:string,blockee:string}[]} waits */
export function checkedBatchReplan(
  key,
  snapshot,
  input,
  changed,
  dropped,
  edges,
  waits
) {
  return automaticReplan(key, snapshot, decorateQueue(key, snapshot), {
    selection: input,
    changed,
    dropped,
    edges,
    waits
  });
}

/**
 * Handle `worker-queue-reorder`. Payload:
 * `{ bead_id, lane?: 'parallel'|'s1'..'s5', to_index, expected_revision }`
 * (UI-04vo §5). An absent lane keeps the legacy parallel-lane meaning. A serial
 * lane reads the prerequisites again first; the parallel lane answers at once.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerQueueReorder(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || typeof p.to_index !== 'number') {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id, to_index }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const reorder_lane =
    typeof p.lane === 'string' && /^s[1-5]$/.test(p.lane) ? p.lane : undefined;
  const prerequisites = writePrerequisites(
    key,
    [p.bead_id],
    reorder_lane ?? 'parallel'
  );
  let waits = prerequisites.now();
  while (waits === null && (await prerequisites.read())) {
    waits = prerequisites.now();
  }
  if (waits === null) {
    replyMutation(ws, req, key, {
      ok: false,
      conflict: true,
      queue: queueStore().snapshot(key)
    });
    return;
  }
  const result = queueStore().reorder(key, {
    expected_revision: revisionOf(p),
    bead_id: p.bead_id,
    lane: reorder_lane,
    to_index: p.to_index,
    waits,
    blocks_edges: laneBlocksEdges(
      key,
      queueStore().snapshot(key),
      reorder_lane,
      p.bead_id
    )
  });
  replyMutation(ws, req, key, result);
}

/**
 * Handle `worker-queue-start-now`. Payload: `{ bead_id }` (2026-09-03
 * monitor-exec-material-queue-grace §3.3) — `[지금 시작]`은 대기 진입
 * 유예(`QUEUE_GRACE_MS`)를 그 행 하나에 대해서만 걷고, `▶ 진행`이 미는 것과 같은
 * dispatch 루프를 민다.
 *
 * `added_at`은 과거로 내리지 않는다: 그러면 이 기능이 durable 필드를 조작하게
 * 되고, 그 값을 읽는 다른 소비자에게 거짓 진입 시각을 남긴다. 유예를 걷는
 * 일은 큐를 쓰지 않는다.
 *
 * 대기 레인에 없는 bead는 이유를 돌려준다. 유예는 대기 항목만 갖는 상태이므로
 * 그 클릭을 조용히 버리면 `▶ 진행` 세 자리 결함과 같은 모양이 된다.
 *
 * 이 경로가 그 행을 시작하지 못한다고 답하면(선행, 공급자 보류,
 * `process_unconfirmed`) 강제 처리기의 `queue_entry.start`가 이어받는다
 * (worker-force-api §4). 자리·레인 순서·준비를 기다리는 행은 평소 대기로 둔다.
 * 넘기는 사유는 `FORCED_START_REASONS`에만 있다. 그 사이 대상이 바뀐 클릭과 본
 * 판본이 없는 클릭은 넘기지 않는다.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerQueueStartNow(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const snapshot = queueStore().snapshot(key);
  const waiting = [
    ...snapshot.queue,
    ...(snapshot.serial_lanes || []).flatMap(
      (/** @type {{ entries: Array<{ bead_id: string }> }} */ lane) =>
        lane.entries
    )
  ].some((/** @type {{ bead_id: string }} */ entry) => {
    return entry.bead_id === p.bead_id;
  });
  /** @type {ButtonForce|null} */
  let force = null;
  /** @type {string|undefined} */
  let reason = waiting ? undefined : 'not_waiting';
  if (activeDirectWait(snapshot, p.bead_id)) {
    reason = 'session_owned';
  } else if (waiting) {
    const feedback_id = launchFeedbackId(p.feedback_id);
    requestStartNow(key, p.bead_id, Date.now());
    try {
      await tickWorkerQueue(key, { bead_id: p.bead_id, feedback_id });
    } catch (err) {
      log('worker tick after start-now failed for %s: %o', key, err);
    }
    const stopped = startCannotGoOn(key, p.bead_id, feedback_id);
    if (stopped && Number.isSafeInteger(p.expected_revision)) {
      const store = queueStore();
      const keys = actionKeys(store.snapshot(key), req.type, p);
      if (store.actionRevisionMatches(key, p.expected_revision, keys)) {
        force = await forceFromButton(key, {
          target: { kind: 'queue_entry', bead_id: p.bead_id },
          action: 'start'
        });
        reason = force.failure?.reason;
      } else {
        reason = 'selection_changed';
      }
    }
  }
  const latest = queueStore().snapshot(key);
  ws.send(
    JSON.stringify(
      makeOk(req, {
        ok: reason === undefined,
        reason,
        ...(reason === 'selection_changed' ? { conflict: true } : {}),
        ...(force ? { force } : {}),
        queue: decorateQueue(key, latest)
      })
    )
  );
  if (force) {
    fanout(key, latest);
  }
}

/**
 * Whether the ordinary start this click asked for ended on a wait it cannot
 * end itself ({@link FORCED_START_REASONS}). A launch under way and one that
 * really failed are not that: a second start beside them would only collide.
 *
 * @param {string} key
 * @param {string} bead_id
 * @param {string|undefined} feedback_id
 */
function startCannotGoOn(key, bead_id, feedback_id) {
  const row = workerLaunchFeedback(key, queueStore().snapshot(key))?.[bead_id];
  return (
    row?.operation === 'start' &&
    row.stage === 'waiting' &&
    FORCED_START_REASONS.has(row.reason ?? '') &&
    (feedback_id === undefined || row.feedback_id === feedback_id)
  );
}

/**
 * Handle `worker-queue-toggle`. Payload: `{ on: boolean, expected_revision }`.
 * Persists the `auto_advance` flag (CAS) and, on a successful turn-ON, kicks the
 * live dispatch loop with a fire-and-forget `tick` (error-captured). The tick is
 * a no-op unless a worker attachment is registered for this workspace, so ws
 * tests without a live attachment stay hermetic (spec §5.1, F1).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerQueueToggle(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.on !== 'boolean') {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { on: boolean }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = queueStore().toggleAutoAdvance(key, {
    expected_revision: revisionOf(p),
    on: p.on
  });
  replyMutation(ws, req, key, result);
  if (result.ok && p.on === true) {
    Promise.resolve(tickWorkerQueue(key)).catch((err) => {
      log('worker tick after toggle failed for %s: %o', key, err);
    });
  }
}

/**
 * Observe the workspace once and enroll only while durable auto-merge remains
 * enabled after the asynchronous observation completes.
 *
 * @param {string} workspace_key
 */
function observeAndEnrollAutoMerge(workspace_key) {
  Promise.resolve(observeWorkerPrs(workspace_key))
    .catch((err) => {
      log('auto-merge observation failed for %s: %o', workspace_key, err);
    })
    .then(() => {
      if (queueStore().snapshot(workspace_key).auto_merge !== true) {
        return;
      }
      enrollWorkerMergeCandidates(workspace_key);
    })
    .catch((err) => {
      log('auto-merge enrolment failed for %s: %o', workspace_key, err);
    });
}

/**
 * Handle `worker-automation-toggle`.
 * Payload: `{ on: boolean, expected_revision }`.
 *
 * Persists only `auto_advance` (CAS), the same behavior as
 * `worker-queue-toggle`; on a successful turn-ON it kicks one fire-and-forget
 * dispatch tick. It never reads or writes `auto_merge` or `merge_queue` —
 * `worker-merge-auto-toggle` is the only message that changes `auto_merge`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerAutomationToggle(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.on !== 'boolean') {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { on: boolean }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = queueStore().toggleAutoAdvance(key, {
    expected_revision: revisionOf(p),
    on: p.on
  });
  replyMutation(ws, req, key, result);
  if (result.ok && p.on === true) {
    Promise.resolve(tickWorkerQueue(key)).catch((err) => {
      log('worker tick after automation toggle failed for %s: %o', key, err);
    });
  }
}

/**
 * Handle `worker-provider-limit-policy-set`. Payload:
 * `{ runner: 'claude'|'codex'|'agy', patch: { mode?, accounts?, preempt_5h_pct?,
 * preempt_weekly_pct?, candidate_order? }, expected_revision }`.
 *
 * Strict on every field (spec §3.1): a malformed patch is a `bad_request`
 * rather than a silently normalized write, because the stored set decides
 * which paid account the Worker spends next.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerProviderLimitPolicySet(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const patch = p.patch;
  /**
   * @param {string} message
   */
  const refuse = (message) => {
    ws.send(JSON.stringify(makeError(req, 'bad_request', message)));
  };
  if (p.runner !== 'claude' && p.runner !== 'codex' && p.runner !== 'agy') {
    refuse("payload requires { runner: 'claude'|'codex'|'agy' }");
    return;
  }
  const reason = providerLimitPolicyPatchError(patch, p.runner);
  if (reason) {
    refuse(reason);
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = queueStore().setProviderLimitPolicy(key, {
    expected_revision: revisionOf(p),
    runner: p.runner,
    patch
  });
  replyMutation(ws, req, key, result);
  if (result.ok) {
    Promise.resolve(reevaluateWorkerProviderSwitches(key)).catch((err) => {
      log(
        'provider switch reevaluation after policy failed for %s: %o',
        key,
        err
      );
    });
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerRepoOpsAutoResolve(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.enabled !== 'boolean') {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'enabled must be boolean'))
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key !== null) {
    replyMutation(
      ws,
      req,
      key,
      queueStore().setRepoOpsAutoResolve(key, {
        enabled: p.enabled,
        expected_revision: revisionOf(p)
      })
    );
  }
}

/**
 * Handle `worker-queue-set-spec-authoring-auto-open`: whether this workspace
 * opens the spec windows of its own prerequisites and follow-ups by itself.
 * Coming on opens what it kept closed, after the reply.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerSpecAuthoringAutoOpen(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.enabled !== 'boolean') {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'enabled must be boolean'))
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const opened = specAuthoringOpensAutomatically(queueStore().snapshot(key));
  const result = queueStore().setSpecAuthoringAutoOpen(key, {
    enabled: p.enabled,
    expected_revision: revisionOf(p)
  });
  replyMutation(ws, req, key, result);
  if (result.ok && p.enabled && !opened) {
    void reopenWorkerSpecAuthoring(key);
  }
}

/**
 * Handle `worker-repo-ops-opt-out-toggle`. Payload:
 * `{ kind: 'verify'|'deploy', opted_out: boolean, expected_revision }`.
 *
 * The workspace's own decision to treat a DECLARED verify/deploy lane as
 * undeclared (UI-lsti §3). Deliberately not a config edit: the declaration
 * belongs to the repository and every other workspace keeps reading it, and
 * operations that already exist keep running — this only stops NEW ones from
 * being created here.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerRepoOpsOptOutToggle(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    (p.kind !== 'verify' && p.kind !== 'deploy') ||
    typeof p.opted_out !== 'boolean'
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          "payload requires { kind: 'verify'|'deploy', opted_out: boolean }"
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  replyMutation(
    ws,
    req,
    key,
    queueStore().setRepoOpsOptOut(key, {
      expected_revision: revisionOf(p),
      kind: p.kind,
      opted_out: p.opted_out
    })
  );
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerRepoOperationConfirmDeployment(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const settings =
    p.expected_revision !== undefined || p.service_checked !== undefined;
  if (p.read_only === true) {
    ws.send(JSON.stringify(makeError(req, 'read_only', 'read only')));
    return;
  }
  if (
    (settings &&
      (!p.root_dir ||
        !Number.isSafeInteger(p.expected_revision) ||
        p.service_checked !== true ||
        p.execution_hold !== 'deployment_unconfirmed' ||
        !p.hold_reason ||
        !p.state)) ||
    p.confirmed !== true ||
    ![p.repo_id, p.operation_id, p.attempt_id].every(
      (value) => typeof value === 'string' && value.length > 0
    ) ||
    typeof p.target_sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(p.target_sha)
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { repo_id, operation_id, attempt_id, target_sha, confirmed: true }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /** @type {{ ok: boolean, code?: string }} */
  let result;
  try {
    result = await confirmWorkerDeployment(key, {
      repo_id: p.repo_id,
      operation_id: p.operation_id,
      attempt_id: p.attempt_id,
      target_sha: p.target_sha,
      ...(settings
        ? {
            expected_revision: p.expected_revision,
            state: p.state,
            execution_hold: p.execution_hold,
            hold_reason: p.hold_reason,
            service_checked: true
          }
        : {}),
      confirmed: true
    });
  } catch (err) {
    log('deployment confirmation failed for %s: %o', key, err);
    result = { ok: false, code: 'deployment_confirmation_failed' };
  }
  const queue = queueStore().snapshot(key);
  ws.send(
    JSON.stringify(
      makeOk(req, {
        ok: result.ok,
        ...(settings ? { applied: result.ok } : {}),
        reason: result.code,
        queue: decorateQueue(key, queue)
      })
    )
  );
  fanout(key, queue);
}

/**
 * Handle `worker-repo-operation-cancel-running` (UI-v474). Payload:
 * `{ repo_id, operation_id, attempt_id, started_at, pid, confirmed: true }`.
 *
 * The 취소 click on a running verify or deploy row, after the person confirmed
 * the target and its impact. The coordinator rechecks repo, operation,
 * invocation and ownership and signals only that run; the row stays `running`
 * until the run's end is confirmed, so `ok` means "requested", not "cancelled".
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerRepoOperationCancelRunning(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (p.read_only === true) {
    ws.send(JSON.stringify(makeError(req, 'read_only', 'read only')));
    return;
  }
  if (
    (p.expected_revision !== undefined &&
      (!p.root_dir || !Number.isSafeInteger(p.expected_revision))) ||
    p.confirmed !== true ||
    ![p.repo_id, p.operation_id, p.attempt_id].every(
      (value) => typeof value === 'string' && value.length > 0
    ) ||
    !Number.isFinite(p.started_at) ||
    !Number.isInteger(p.pid)
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { repo_id, operation_id, attempt_id, started_at, pid, confirmed: true }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /** @type {{ ok: boolean, code?: string, already_requested?: boolean }} */
  let result;
  const coordinator = workerRepoOperationCoordinator(key);
  if (!coordinator) {
    result = { ok: false, code: 'no_attachment' };
  } else {
    try {
      result = await coordinator.cancelRunning({
        repo_id: p.repo_id,
        operation_id: p.operation_id,
        attempt_id: p.attempt_id,
        started_at: p.started_at,
        pid: p.pid,
        ...(p.expected_revision !== undefined
          ? { expected_revision: p.expected_revision, target_sha: p.target_sha }
          : {}),
        confirmed: true
      });
    } catch (err) {
      log('running repo operation cancel failed for %s: %o', key, err);
      result = { ok: false, code: 'repo_operation_cancel_failed' };
    }
  }
  // The coordinator has matched the run by now. What it still turns away is a
  // record it cannot end the ordinary way.
  /** @type {ButtonForce|null} */
  let force = null;
  const operation = queueStore().snapshot(key).repo_operations[p.operation_id];
  if (
    operation?.attempt_id === p.attempt_id &&
    (result.code === 'repo_operation_held' ||
      result.code === 'repo_operation_cancel_unsupported')
  ) {
    force = await forceFromButton(key, {
      target: { kind: 'repo_operation', operation_id: p.operation_id },
      action: 'cancel',
      pin: {
        operation_id: p.operation_id,
        generation: executionGeneration(operation)
      }
    });
    result =
      force.outcome === 'failed'
        ? { ok: false, code: force.failure?.reason }
        : { ok: true };
  }
  const queue = queueStore().snapshot(key);
  ws.send(
    JSON.stringify(
      makeOk(req, {
        ok: result.ok,
        reason: result.code,
        ...(force ? { force } : {}),
        ...(result.already_requested ? { already_requested: true } : {}),
        queue: decorateQueue(key, queue)
      })
    )
  );
  fanout(key, queue);
}

/**
 * Handle `worker-repo-operation-dismiss`. Payload: `{ operation_id: string }`.
 *
 * The 「기록 닫기」 click (UI-q0uy §4.6-2). It is NOT a state transition: the row
 * stays `failed` with its whole evidence trail, and only the 해결 필요 tally
 * stops counting it. A row that is queued or running is refused as an invalid
 * state.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerRepoOperationDismiss(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (p.read_only === true) {
    ws.send(JSON.stringify(makeError(req, 'read_only', 'read only')));
    return;
  }
  // No top-level operation_id on this branch: an older server must reject
  // a settings request rather than accidentally acknowledging a failure.
  if (p.removal !== undefined) {
    const input = p.removal;
    if (
      !p.root_dir ||
      p.operation_id !== undefined ||
      !input ||
      (input.action !== 'snapshot' &&
        (!['stop_condition', 'cancel_wait', 'recheck'].includes(input.action) ||
          ![input.repo_id, input.operation_id, input.state].every(
            (value) => typeof value === 'string' && value
          ) ||
          !Number.isSafeInteger(input.expected_revision) ||
          input.expected_revision < 0 ||
          (input.action !== 'recheck' && input.confirmed !== true)))
    ) {
      ws.send(JSON.stringify(makeError(req, 'bad_request', 'invalid removal')));
      return;
    }
    const key = mutationWorkspaceOf(ws, req);
    if (key === null) {
      return;
    }
    /** @type {import('../worker/repo-operation-coordinator.js').RemovalResult} */
    let outcome = { ok: true };
    if (input.action !== 'snapshot') {
      const coordinator = workerRepoOperationCoordinator(key);
      try {
        outcome = coordinator
          ? await coordinator.removeOperation(
              input,
              () =>
                workerRepoOperationCoordinator(key) === coordinator &&
                targetWorkspaceOf(ws, p) === key
            )
          : { ok: false, code: 'no_attachment' };
      } catch (error) {
        log('repo operation removal failed for %s: %o', key, error);
        outcome = { ok: false, code: 'execution_unconfirmed' };
      }
    }
    const queue = queueStore().snapshot(key);
    ws.send(
      JSON.stringify(
        makeOk(req, {
          ok: outcome.ok,
          applied: outcome.applied === true,
          reason: outcome.code,
          bead_ids: outcome.bead_ids,
          queue: decorateQueue(key, queue)
        })
      )
    );
    if (outcome.applied) {
      fanout(key, queue);
    }
    return;
  }
  if (typeof p.operation_id !== 'string' || p.operation_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { operation_id }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /** @type {{ ok: boolean, code?: string, operation_id?: string }} */
  let result;
  try {
    result = await dismissWorkerRepoOperation(key, {
      operation_id: p.operation_id
    });
  } catch (err) {
    log('repo-operation dismiss failed for %s: %o', key, err);
    result = { ok: false, code: 'repo_operation_dismiss_failed' };
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        ok: result.ok === true,
        reason:
          result.ok === true ? undefined : result.code || 'dismiss_refused',
        queue: decorateQueue(key, queueStore().snapshot(key))
      })
    )
  );
  fanout(key, queueStore().snapshot(key));
}

/**
 * Handle `worker-provider-probe-now`. Payload: `{ runner: string, since: number }`.
 *
 * The `↻ 지금 프로브` click on a row blocked by a provider hold (UI-o5ll §3.3).
 * `since` filters a click from a screen that no longer matches the standing
 * hold; it is NOT what makes the click idempotent, because a probe removes
 * nothing. The controller's in-flight set owns that. The reply says only that
 * probes were armed — the verdict arrives through the normal recovery path.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerProviderProbeNow(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.runner !== 'string' ||
    p.runner.length === 0 ||
    typeof p.since !== 'number' ||
    !Number.isFinite(p.since)
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { runner, since }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /** @type {{ ok: boolean, reason?: string, armed?: number }} */
  let result;
  try {
    result = await probeProviderNow(key, { runner: p.runner, since: p.since });
  } catch (err) {
    log('provider probe-now failed for %s: %o', key, err);
    result = { ok: false, reason: 'provider_probe_failed' };
  }
  replyProviderProbe(ws, req, key, result);
}

/**
 * Apply an external-wait operation to the workspace named by the card.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerExternalWait(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.root_dir !== 'string' ||
    !p.root_dir ||
    typeof p.wait_id !== 'string' ||
    !/^w-[0-9a-f]{12}$/.test(p.wait_id) ||
    (p.bead_id !== undefined &&
      (typeof p.bead_id !== 'string' ||
        !p.bead_id ||
        p.bead_id.startsWith('-'))) ||
    (req.type === 'external_wait_resume' &&
      !['fork', 'fresh', 'session'].includes(p.mode)) ||
    (p.feedback_action !== undefined &&
      (req.type !== 'external_wait_check' ||
        !['focus', 'recheck'].includes(p.feedback_action) ||
        !Number.isInteger(p.version) ||
        typeof p.bead_id !== 'string'))
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { root_dir, wait_id, mode?: fork|fresh|session }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const service = getWorkerRuntime().externalWait;
  const record = service.get(key, p.wait_id);
  const label =
    p.feedback_action === 'focus'
      ? '[원래 창으로 이동]'
      : p.feedback_action === 'recheck'
        ? '[원래 세션 다시 확인]'
        : req.type === 'external_wait_check'
          ? '[지금 확인]'
          : req.type === 'external_wait_stop'
            ? 'stage' in record && record.stage === 'completing'
              ? '[대기 해제]'
              : '[관찰 중단]'
            : p.mode === 'fresh'
              ? '[새 세션으로]'
              : p.mode === 'session'
                ? '[이어하기]'
                : '[Worker에 작업 재개 요청]';
  if ('bead_id' in record) {
    queueStore().recordTimelineEvent(key, {
      bead_id: record.bead_id,
      kind: 'user_action',
      seq: `external-wait:${randomUUID()}`,
      summary: `${label} 클릭`
    });
  }
  try {
    const result = p.feedback_action
      ? await inspectWorkerExternalWaitOwner(key, p.wait_id, {
          bead_id: p.bead_id,
          version: p.version,
          action: p.feedback_action
        })
      : req.type === 'external_wait_check'
        ? await service.check(key, p.wait_id)
        : req.type === 'external_wait_stop'
          ? await service.stop(
              key,
              p.wait_id,
              ...('bead_id' in record ? [] : [p.bead_id])
            )
          : await service.resume(key, p.wait_id, p.mode);
    if (!('bead_id' in record) && req.type === 'external_wait_stop') {
      await refreshWorkerWaitReasons(key);
    }
    if ('status' in result) {
      ws.send(JSON.stringify(makeError(req, result.error, result.error)));
      return;
    }
    if (!('bead_id' in record) && 'bead_id' in result) {
      queueStore().recordTimelineEvent(key, {
        bead_id: result.bead_id,
        kind: 'user_action',
        seq: `external-wait:${randomUUID()}`,
        summary: `${label} 클릭`
      });
    }
    ws.send(
      JSON.stringify(
        makeOk(req, {
          ...result,
          queue: decorateQueue(key, queueStore().snapshot(key))
        })
      )
    );
  } catch (error) {
    log('external wait operation failed for %s: %o', key, error);
    ws.send(
      JSON.stringify(
        makeError(req, 'internal_error', '외부 작업 요청에 실패했습니다')
      )
    );
  }
}

/**
 * Handle `external_wait_takeover` (`▶ 바로 실행`, UI-qbgj §3.4). Payload:
 * `{ root_dir, wait_id, cpus, mem_gb }` with integer `cpus`/`mem_gb` ≥ 1. The
 * service owns the record lock, the persisted marker and the ssh; this reply
 * carries its Korean message on refusal. A successful takeover records the
 * person's click on the consumer timeline.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerExternalWaitTakeover(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.root_dir !== 'string' ||
    !p.root_dir ||
    typeof p.wait_id !== 'string' ||
    !/^w-[0-9a-f]{12}$/.test(p.wait_id) ||
    !Number.isInteger(p.cpus) ||
    p.cpus < 1 ||
    !Number.isInteger(p.mem_gb) ||
    p.mem_gb < 1
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { root_dir, wait_id, cpus: integer >= 1, mem_gb: integer >= 1 }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const service = getWorkerRuntime().externalWait;
  try {
    const result = await service.takeover(key, p.wait_id, {
      cpus: p.cpus,
      mem_gb: p.mem_gb
    });
    if ('status' in result) {
      ws.send(
        JSON.stringify(
          makeError(req, result.error, result.message || result.error)
        )
      );
      return;
    }
    const job = result.jobs[0];
    if (job?.adapter === 'sjob_local') {
      queueStore().recordTimelineEvent(key, {
        bead_id: result.bead_id,
        kind: 'user_action',
        seq: `external-wait:${randomUUID()}`,
        summary: `[▶ 바로 실행] 클릭 · Slurm ${job.takeover_from.job_id} → ${job.ssh_host}:${job.local_id} (${job.cpus} CPU · ${job.mem_gb}G)`
      });
    }
    ws.send(
      JSON.stringify(
        makeOk(req, {
          ...result,
          queue: decorateQueue(key, queueStore().snapshot(key))
        })
      )
    );
  } catch (error) {
    log('external wait takeover failed for %s: %o', key, error);
    ws.send(
      JSON.stringify(
        makeError(req, 'internal_error', '외부 작업 요청에 실패했습니다')
      )
    );
  }
}

/**
 * Return the provider probe result with the queue readback and notify subscribers.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {string} key
 * @param {{ ok: boolean, reason?: string, armed?: number }} result
 */
function replyProviderProbe(ws, req, key, result) {
  ws.send(
    JSON.stringify(
      makeOk(req, {
        ok: result.ok === true,
        reason: result.ok === true ? undefined : result.reason || 'refused',
        ...(typeof result.armed === 'number' ? { armed: result.armed } : {}),
        queue: decorateQueue(key, queueStore().snapshot(key))
      })
    )
  );
  fanout(key, queueStore().snapshot(key));
}

/**
 * Admit a settings confirmation. Never accept a client-supplied execution
 * target. The attachment checks the repository against its registered path.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerRepoOperationRun(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.repo_id !== 'string' || p.repo_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { repo_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /** @type {{ ok: boolean, operation_id?: string, reason?: string }} */
  let result;
  try {
    result = await startWorkerRepoOperationRun(key, {
      kind:
        req.type === 'worker-repo-operation-verify-run' ? 'verify' : 'deploy',
      repo_id: p.repo_id,
      placement: p.placement,
      request_id: p.request_id
    });
  } catch (err) {
    log('repo-operation run failed for %s: %o', key, err);
    result = { ok: false, reason: 'target_unresolved' };
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        ok: result.ok === true,
        ...(result.ok === true
          ? { operation_id: result.operation_id || null }
          : { reason: result.reason || 'target_unresolved' }),
        queue: decorateQueue(key, queueStore().snapshot(key))
      })
    )
  );
  fanout(key, queueStore().snapshot(key));
}

/**
 * Handle `worker-queue-set-slots`. Payload: `{ slots: number, expected_revision }`.
 * Persists the workspace concurrency cap (CAS, worker-phase2 §3) — the value the
 * scheduler's single scan fills up to. Bound + integer validation lives in the
 * queue store's `setSlots`, which REJECTS an unusable value (`applied:false`)
 * rather than clamping it, so the stored cap is never silently rewritten.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerQueueSetSlots(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.slots !== 'number') {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { slots: number }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = queueStore().setSlots(key, {
    expected_revision: revisionOf(p),
    slots: p.slots
  });
  replyMutation(ws, req, key, result);
}

/**
 * Handle `worker-queue-set-serial-lane-count` (UI-04vo §5).
 * Payload: `{ count: number, expected_revision }`. The store returns truncated
 * lanes' waiting entries to the parallel tail; a value outside 1..5 is a
 * bad_request before any store call.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerQueueSetSerialLaneCount(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.count !== 'number' ||
    !Number.isInteger(p.count) ||
    p.count < 1 ||
    p.count > 5
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { count: 1..5 }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = queueStore().setSerialLaneCount(key, {
    expected_revision: revisionOf(p),
    count: p.count
  });
  replyMutation(ws, req, key, result);
  if (result.ok) {
    // Entries returned to the parallel lane may be immediately dispatchable.
    Promise.resolve(tickWorkerQueue(key)).catch((err) => {
      log('worker tick after lane count change failed for %s: %o', key, err);
    });
  }
}

/**
 * Store orchestration defaults and invalidate changed preset provenance under
 * the same queue CAS (spec §C.5, compare-tab redesign §6).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerQueueSetOrchestrationDefaults(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (!p.values || typeof p.values !== 'object' || Array.isArray(p.values)) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { values: object }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const queue = /** @type {Record<string, any>} */ (
    /** @type {unknown} */ (queueStore().snapshot(key))
  );
  const values = Object.fromEntries(
    Object.entries(p.values).map(([name, value]) => [
      name,
      value === '' ? null : value
    ])
  );
  if (
    p.assignment_version !== 1 &&
    Object.keys(values).some(
      (name) =>
        (name.endsWith('orchestration_runtime') || queue[name] === 'auto') &&
        queue[name] !== values[name]
    )
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'revision_conflict',
          '새 설정이 있습니다. 새로고침 후 다시 저장하세요.'
        )
      )
    );
    return;
  }
  const next_queue = { ...queue, ...values };
  // One write may carry general and quick_fix orchestration keys together, so
  // each profile's record is judged on its own key set and only the falsified
  // ones are released — under this same revision (design §4.1).
  /** @type {Record<string, null>} */
  const released = {};
  for (const profile of APPLIES_TO_VALUES) {
    const field = APPLIED_PRESET_FIELDS[profile];
    if (
      getWorkerRuntime().execPresetCoordinator.changesAppliedExecPreset(
        queue[field],
        queue,
        next_queue,
        profile
      )
    ) {
      released[field] = null;
    }
  }
  const result = queueStore().setOrchestrationDefaults(key, {
    expected_revision: revisionOf(p),
    values: p.values,
    ...released
  });
  replyMutation(ws, req, key, result);
}

/**
 * Handle `worker-attempt-pause`. Payload:
 * `{ attempt_id: string, require_durable?: boolean }`. Pauses (⏸)
 * a running attempt: group-kill + attempt `paused` + workflow_mode/exec revert,
 * bead stays queued, and the freed slot advances the queue
 * (worker-phase1 §2.1). Refusals carry a `reason` (`not_running` /
 * `no_session_id` / `no_attachment`).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerAttemptPause(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.attempt_id !== 'string' || p.attempt_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { attempt_id: string }')
      )
    );
    return;
  }
  if (
    p.require_durable !== undefined &&
    typeof p.require_durable !== 'boolean'
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'require_durable must be a boolean')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /** @type {{ ok: boolean, reason?: string }} */
  let result = { ok: false, reason: 'no_attachment' };
  try {
    result = await pauseWorkerAttempt(key, p.attempt_id, {
      require_durable: p.require_durable === true
    });
  } catch (err) {
    log('worker-attempt-pause failed for %s/%s: %o', key, p.attempt_id, err);
    result = { ok: false, reason: 'error' };
  }
  const queue = /** @type {any} */ (queueStore().snapshot(key));
  const phase =
    queue.attempts?.[p.attempt_id]?.continuity?.phase ||
    queue.attempts?.[p.attempt_id]?.control?.phase ||
    (result.ok ? 'done' : null);
  ws.send(
    JSON.stringify(
      makeOk(req, {
        attempt_id: p.attempt_id,
        paused: !!result.ok && phase !== 'pausing',
        ...(phase === 'pausing' ? { pending: true } : {}),
        phase,
        reason: result.ok ? null : result.reason || null
      })
    )
  );
  if (result.ok) {
    fanout(key, queue);
  }
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerAttemptRecheckPr(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.attempt_id !== 'string' || !p.attempt_id.trim()) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { attempt_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = await recheckWorkerAttemptPr(key, p.attempt_id);
  ws.send(JSON.stringify(makeOk(req, { attempt_id: p.attempt_id, ...result })));
}

/**
 * Handle `worker-attempt-withdraw`. Payload: `{ attempt_id: string }` (plus
 * the optional `root_dir` every worker mutation takes). ✕ Worker에서 내리기
 * (2026-10-01 stall-reconcile D7): ends the runner if one is alive, stops the
 * attempt's retry lineage, auto-resume receipt and external observation,
 * settles it `paused` with a `withdrawn` stamp, takes the bead out of the
 * waiting lanes and gives its claim back — keeping the worktree, branch and
 * session. No CAS: like ⏸ it targets one attempt, and the scheduler re-reads
 * the record it acts on.
 *
 * An attempt the withdrawal does not take — parked, waiting for a recovery or
 * a prerequisite, already continued — is ended by the force handler instead
 * (worker-force-api §2). The ordinary path goes first because only it leaves
 * the ⏏ mark the candidate card continues from. Reply `{ attempt_id,
 * withdrawn, already_settled, reason, force? }`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerAttemptWithdraw(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.attempt_id !== 'string' || p.attempt_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { attempt_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const bead_id = /** @type {any} */ (queueStore().snapshot(key)).attempts?.[
    p.attempt_id
  ]?.bead_id;
  /** @type {{ ok: boolean, reason?: string, already_settled?: boolean }} */
  let result = { ok: false, reason: 'no_attachment' };
  try {
    result = await withdrawWorkerAttempt(key, p.attempt_id);
  } catch (err) {
    log('worker-attempt-withdraw failed for %s/%s: %o', key, p.attempt_id, err);
    result = { ok: false, reason: 'error' };
  }
  /** @type {ButtonForce|null} */
  let force = null;
  if (result.ok && typeof bead_id === 'string') {
    recordUserAction(key, bead_id, 'withdraw', '✕ Worker에서 내리기');
  } else if (!result.ok) {
    force = await forceFromButton(key, {
      target: { kind: 'attempt', attempt_id: p.attempt_id },
      action: 'end'
    });
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        attempt_id: p.attempt_id,
        withdrawn: force ? force.outcome !== 'failed' : true,
        already_settled: result.already_settled === true,
        reason: force?.failure?.reason ?? null,
        ...(force ? { force } : {})
      })
    )
  );
  fanout(key, queueStore().snapshot(key));
}

/**
 * Handle `worker-attempt-retry-now`. Payload: `{ bead_id: string }` (plus the
 * optional `root_dir`). [지금 재시도] on a `retry_wait` tile (2026-10-01
 * stall-reconcile D9): pulls THIS bead's retry rung to now and runs the due
 * retries; the rung is still spent by the attempt that launches. It is not
 * the retired queue-wide retry-now (ADR UI-a5l2) — no other bead moves. A Bead
 * with no rung left to pull is continued by the force handler
 * (worker-force-api §3 `resume`). Reply `{ bead_id, retried, reason, force? }`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerAttemptRetryNow(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /** @type {{ ok: boolean, reason?: string }} */
  let result = { ok: false, reason: 'no_attachment' };
  const before = latestImplementationAttempts(
    queueStore().snapshot(key).attempts
  ).get(p.bead_id);
  try {
    result = await retryWorkerBeadNow(
      key,
      p.bead_id,
      launchFeedbackId(p.feedback_id)
    );
  } catch (err) {
    log('worker-attempt-retry-now failed for %s/%s: %o', key, p.bead_id, err);
    result = { ok: false, reason: 'error' };
  }
  const latest_attempt = result.ok
    ? null
    : latestImplementationAttempts(queueStore().snapshot(key).attempts).get(
        p.bead_id
      );
  /** @type {ButtonForce|null} */
  let force = null;
  if (result.ok) {
    recordUserAction(key, p.bead_id, 'retry_now', '[지금 재시도]');
  } else if (
    latest_attempt &&
    !before?.late_delivery &&
    !latest_attempt.late_delivery &&
    latest_attempt.attempt_id === before?.attempt_id &&
    result.reason !== 'delivery_pending'
  ) {
    force = await forceFromButton(key, {
      target: { kind: 'attempt', attempt_id: latest_attempt.attempt_id },
      action: 'resume'
    });
  }
  const retried = result.ok || (!!force && force.outcome !== 'failed');
  const after = queueStore().snapshot(key);
  const source = latestImplementationAttempts(after.attempts).get(p.bead_id);
  const rung =
    source?.status === 'retry_wait' && source.attempt_id === before?.attempt_id
      ? liveRetry(after, source)
      : undefined;
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        retried,
        ...(rung
          ? {
              next_check_at: rung.next_at,
              ...(rung.deferred_reason
                ? { deferred_reason: rung.deferred_reason }
                : {})
            }
          : {}),
        reason: retried
          ? null
          : force?.failure?.reason || result.reason || null,
        ...(force ? { force } : {})
      })
    )
  );
  if (retried) {
    fanout(key, queueStore().snapshot(key));
  }
}

/**
 * Retired `worker-attempt-stop` endpoint. It remains routable so stale clients
 * get an explicit error, but it performs no workspace lookup or mutation.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerAttemptStop(ws, req) {
  ws.send(
    JSON.stringify(
      makeError(
        req,
        'action_retired',
        'worker-attempt-stop is retired; use worker-discard'
      )
    )
  );
}

/**
 * Handle `worker-attempt-resume`. Payload:
 * `{ attempt_id, expected_revision, continuation?, decision_token?, instructions?, stop_id?, grant?, exec_override?, restart? }`.
 * `stop_id` names the stop the click was made on and `grant` is the permission
 * written for it; both are judged by the scheduler. While a resume is reserved
 * the reply is `resumed:true` with `pending`: `slot_wait` for a slot or lane,
 * else `delivery`. A `reason` beside it says what the click did not add.
 * Manually resumes (↻ / paused tile ▶) a paused, failed, or orphaned attempt in
 * its existing worktree (spec §1) under the SAME CAS revision contract as the
 * queue mutations: a stale `expected_revision` replies `conflict:true` with the
 * authoritative queue and does NOT resume — the client retries once against the
 * fresh revision. On refusal the reply carries the admission-badge `reason` (one
 * of the five §1.2 causes) with `resumed:false`; on success it carries the new
 * attempt id and fans a fresh snapshot. Inert (`resumed:false`) when no live
 * attachment is registered.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerAttemptResume(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.attempt_id !== 'string' || p.attempt_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { attempt_id: string }')
      )
    );
    return;
  }
  if (
    p.continuation != null &&
    p.continuation !== 'auto' &&
    p.continuation !== 'prior_session' &&
    p.continuation !== 'fresh_current' &&
    p.continuation !== 'prior_attempt'
  ) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'invalid continuation'))
    );
    return;
  }
  if (
    (p.continuation === 'prior_session' ||
      p.continuation === 'fresh_current') &&
    (!p.decision_token ||
      typeof p.decision_token !== 'object' ||
      Array.isArray(p.decision_token))
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'decision_token is required')
      )
    );
    return;
  }
  // `prior_attempt` is a fixed policy, not a provider choice (UI-qce9 §5.2):
  // it needs no pre-issued token, and an execution override is the one thing it
  // cannot carry — the choice IS the recorded settings.
  if (p.continuation === 'prior_attempt' && p.exec_override !== undefined) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'prior_attempt does not accept exec_override'
        )
      )
    );
    return;
  }
  if (
    p.decision_token !== undefined &&
    p.continuation !== 'prior_session' &&
    p.continuation !== 'fresh_current'
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'decision_token requires continuation')
      )
    );
    return;
  }
  if (
    p.instructions !== undefined &&
    (typeof p.instructions !== 'string' || p.instructions.length > 4000)
  ) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'invalid instructions'))
    );
    return;
  }
  const instructions =
    typeof p.instructions === 'string' && p.instructions.trim().length > 0
      ? p.instructions.trim()
      : undefined;
  // A permission is kept as written (UI-npf7 §3); only blanks alone are none.
  const grant =
    typeof p.grant === 'string' && p.grant.trim() ? p.grant : undefined;
  if (
    (p.stop_id !== undefined &&
      (typeof p.stop_id !== 'string' || p.stop_id.length === 0)) ||
    (p.grant !== undefined &&
      (!grant || grant.length > 4000 || p.stop_id === undefined))
  ) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'invalid stop_id or grant'))
    );
    return;
  }
  /** @type {{ exec?:string,runner?: string, model?: string, effort?: string, claude_account?: string, codex_account?: string }|undefined} */
  let exec_override;
  if (p.exec_override !== undefined) {
    const allowed = new Set([
      'exec',
      'runner',
      'model',
      'effort',
      'claude_account',
      'codex_account'
    ]);
    if (
      !p.exec_override ||
      typeof p.exec_override !== 'object' ||
      Array.isArray(p.exec_override) ||
      Object.keys(p.exec_override).some((key_name) => !allowed.has(key_name)) ||
      Object.values(p.exec_override).some(
        (value) => typeof value !== 'string' || value.trim().length === 0
      )
    ) {
      ws.send(
        JSON.stringify(
          makeOk(req, {
            attempt_id: p.attempt_id,
            resumed: false,
            conflict: false,
            new_attempt_id: null,
            reason: 'exec_override_invalid',
            continuation_mismatch: null,
            fallback: null
          })
        )
      );
      return;
    }
    exec_override = {};
    for (const key_name of allowed) {
      const value = p.exec_override[key_name];
      if (typeof value === 'string') {
        exec_override[
          /** @type {'exec'|'runner'|'model'|'effort'|'claude_account'|'codex_account'} */ (
            key_name
          )
        ] = value.trim();
      }
    }
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const current = /** @type {any} */ (queueStore().snapshot(key));
  if (revisionOf(p) !== current.revision) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          attempt_id: p.attempt_id,
          resumed: false,
          conflict: true,
          new_attempt_id: null,
          reason: null,
          fallback: null,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  /** @type {{ ok: boolean, pending?: unknown, reason?: string, answered?: true, attempt_id?: string, continuation_mismatch?: any, route_change?: { prior_lane: string, current_route: string|null }, fallback?: string|null }} */
  let result = { ok: false, reason: 'no_attachment' };
  if (
    p.hub_account_handoff !== undefined &&
    (p.hub_account_handoff !== true ||
      !exec_override?.claude_account ||
      Object.keys(exec_override).length !== 1 ||
      (p.continuation != null && p.continuation !== 'auto'))
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'invalid hub account handoff')
      )
    );
    return;
  }
  try {
    const attempt = current.attempts?.[p.attempt_id];
    const offer =
      attempt?.status === 'waiting' &&
      attempt.cause_detail?.recovery &&
      attempt.cause_detail.recovery.reason !== 'provider'
        ? judgeHumanResume(attempt, current)
        : null;
    result =
      exec_override?.exec !== undefined &&
      (attempt?.status !== 'failed' ||
        attempt.exec !== 'session' ||
        attempt.cause !== 'session_exited')
        ? { ok: false, reason: 'exec_override_refused' }
        : p.restart === true &&
            (attempt?.status !== 'failed' || !isRunnerMismatchFailure(attempt))
          ? { ok: false, reason: 'continuation_source_stale' }
          : typeof offer === 'string'
            ? { ok: false, reason: offer }
            : await resumeWorkerAttempt(
                key,
                p.attempt_id,
                /** @type {any} */ ({
                  continuation: p.continuation,
                  decision_token: p.decision_token,
                  instructions,
                  exec_override,
                  ...(p.stop_id ? { stop_id: p.stop_id } : {}),
                  ...(grant ? { grant } : {}),
                  ...(p.hub_account_handoff === true
                    ? { hub_account_handoff: true }
                    : {})
                })
              );
  } catch (err) {
    log('worker-attempt-resume failed for %s/%s: %o', key, p.attempt_id, err);
    result = { ok: false, reason: 'error' };
  }
  // A plain ▶ the record's state turned away goes on through the force handler
  // (worker-force-api §3 `resume`). One that carries a choice of its own — an
  // instruction, another runner, a way to continue, the stop it was made on —
  // is answered as asked, because going on without the choice is not what was
  // clicked: a stop that changed since is another one to look at (UI-npf7 §8).
  const plain =
    (p.continuation == null || p.continuation === 'auto') &&
    instructions === undefined &&
    exec_override === undefined &&
    p.stop_id === undefined &&
    p.restart !== true &&
    p.hub_account_handoff === undefined &&
    // This click already tried to adopt a covering deployment (UI-eefg).
    !result.answered &&
    // A person's reopened conversation still runs this session. Going on would
    // put a second process on it, so the click is told to use or close it.
    !(
      result.reason === 'conversation_live' &&
      isPlainRestore(
        current.interactive_sessions?.[
          current.attempts?.[p.attempt_id]?.bead_id + ':inquiry'
        ]
      )
    );
  const force =
    !result.ok && !result.continuation_mismatch && plain
      ? await forceFromButton(key, {
          target: { kind: 'attempt', attempt_id: p.attempt_id },
          action: 'resume'
        })
      : null;
  const resumed = !!result.ok || (!!force && force.outcome !== 'failed');
  const pending =
    result.ok &&
    (result.pending === 'slot_wait' || result.pending === 'delivery')
      ? result.pending
      : null;
  ws.send(
    JSON.stringify(
      makeOk(req, {
        attempt_id: p.attempt_id,
        resumed,
        conflict: false,
        new_attempt_id: result.attempt_id || null,
        // A reservation can stand while the text of this click did not join it.
        reason: resumed
          ? (pending && result.reason) || null
          : force?.failure?.reason || result.reason || null,
        ...(pending ? { pending } : {}),
        continuation_mismatch: result.continuation_mismatch || null,
        ...(result.route_change ? { route_change: result.route_change } : {}),
        fallback: result.fallback || null,
        ...(force ? { force } : {})
      })
    )
  );
  if (resumed) {
    // Push a fresh snapshot so the new running tile appears immediately.
    fanout(key, /** @type {any} */ (queueStore().snapshot(key)));
  }
}

/**
 * Reply to a merge-queue mutation and, on success, start the driver.
 *
 * The kick is fire-and-forget and its promise settles only when the WHOLE queue
 * drains, so awaiting it here would hold the reply for every merge in line. The
 * driver fans its own progress out through queue-changed.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {string} workspace_key
 * @param {import('../worker/queue-store.js').QueueOpResult} result
 * @param {Record<string, unknown>} [extra] - Extra reply fields (queued count).
 */
function replyMergeQueue(ws, req, workspace_key, result, extra = {}) {
  ws.send(
    JSON.stringify(
      makeOk(req, {
        ...extra,
        applied: result.ok,
        conflict: result.conflict,
        queue: decorateQueue(workspace_key, /** @type {any} */ (result.queue))
      })
    )
  );
  if (!result.ok) {
    return;
  }
  fanout(workspace_key, /** @type {any} */ (result.queue));
  Promise.resolve(kickWorkerMergeQueue(workspace_key)).catch((err) => {
    log('merge queue kick failed for %s: %o', workspace_key, err);
  });
}

/**
 * Handle `worker-merge-direct`: [머지] on the PR and commit the card shows. The
 * force handler merges past the Worker's own holds; the merge queue is still
 * the only caller of GitHub.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerMergeDirect(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    !isDirectMergePin(p) ||
    !Number.isSafeInteger(revisionOf(p)) ||
    revisionOf(p) < 0 ||
    Object.keys(p).some(
      (key) =>
        ![
          'root_dir',
          'bead_id',
          'pr_number',
          'pr_url',
          'head_sha',
          'target_base',
          'queue_actions',
          'expected_revision'
        ].includes(key)
    )
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'invalid direct merge target')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const store = queueStore();
  if (!store.actionRevisionMatches(key, revisionOf(p), targetKeys(p.bead_id))) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          applied: false,
          conflict: true,
          reason: 'selection_changed',
          queue: decorateQueue(key, store.snapshot(key))
        })
      )
    );
    return;
  }
  const force = await forceFromButton(key, {
    target: { kind: 'pr_wait', bead_id: p.bead_id },
    action: 'merge',
    pin: { pr_number: p.pr_number, head_sha: p.head_sha },
    expected_revision: revisionOf(p)
  });
  const latest = /** @type {any} */ (store.snapshot(key));
  // Cancelled or shelved while GitHub was read: a new choice, not a failure.
  const conflict = force.failure?.reason === 'selection_changed';
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        applied: force.outcome !== 'failed',
        conflict,
        reason: force.failure?.reason ?? null,
        ...(conflict ? {} : { force }),
        queue: decorateQueue(key, latest)
      })
    )
  );
  fanout(key, latest);
}

/**
 * Handle `worker-merge-queue-add`. Payload:
 * `{ bead_id, expected_revision, continuation?, decision_token? }`.
 *
 * The [머지] click, which no longer merges (UI-5v7d §3): it puts the bead in the
 * sequential queue and the driver merges when its turn comes. Everything the old
 * direct click derived server-side — the re-gate, the BEHIND update, the DIRTY
 * arm — still happens, just inside the driver's `merge()` call, so the badges in
 * the clicked snapshot stay advisory exactly as before.
 *
 * Same CAS discipline as every other mutation: a stale revision replies
 * `conflict:true` without queuing, because that snapshot may predate the
 * transition that moved this very bead out of the lane.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerMergeQueueAdd(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const has_continuation = p.continuation !== undefined;
  if (
    p.skip_failure !== undefined ||
    p.direct !== undefined ||
    p.head_sha !== undefined
  ) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'invalid skip_failure'))
    );
    return;
  }
  if (
    (has_continuation &&
      p.continuation !== 'prior_session' &&
      p.continuation !== 'fresh_current') ||
    (has_continuation &&
      (!p.decision_token ||
        typeof p.decision_token !== 'object' ||
        Array.isArray(p.decision_token))) ||
    (!has_continuation && p.decision_token !== undefined)
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'continuation requires prior_session|fresh_current and decision_token'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  if (has_continuation) {
    const decided = queueStore().decideMergeContinuation(key, {
      expected_revision: revisionOf(p),
      bead_id: p.bead_id,
      continuation: p.continuation,
      decision_token: p.decision_token
    });
    replyMergeQueue(ws, req, key, decided, {
      bead_id: p.bead_id,
      queued: 0,
      continuation_decided: decided.ok
    });
    return;
  }
  const before_queue = /** @type {any} */ (queueStore().snapshot(key))
    .merge_queue;
  const before = Array.isArray(before_queue) ? before_queue.length : 0;
  // The click IS the item's durable continuation authority (UI-58w8 §1), so
  // it binds the head/base one fresh authoritative probe returns; an
  // unreadable identity replies as a refusal with no queue effect. The
  // external-row vouching moved with it: the probe's own lane membership read
  // is the overlay-aware one.
  const result = await enqueueWorkerManualMerge(key, {
    bead_id: p.bead_id,
    expected_revision: revisionOf(p)
  });
  // The write also APPLIES when it only dropped an auto-merge exclusion for an
  // already-queued row (UI-yk55 §3.2), so the count comes from the queue itself
  // rather than from `ok` — a click that queued nothing must not report a place
  // in line it did not take.
  const after =
    result.ok && Array.isArray(result.queue.merge_queue)
      ? result.queue.merge_queue.length
      : before;
  recordUserAction(
    key,
    p.bead_id,
    'merge_queue_add',
    mergeClickSummary(/** @type {any} */ (result))
  );
  // A GitHub refusal also carries its class and wait point (UI-aui8 §3.10),
  // so either tab can phrase the notice without asking again.
  const refusal = /** @type {any} */ (result);
  replyMergeQueue(ws, req, key, result, {
    bead_id: p.bead_id,
    queued: Math.max(0, after - before),
    ...(typeof refusal.reason === 'string' ? { reason: refusal.reason } : {}),
    ...(typeof refusal.failure_class === 'string'
      ? { failure_class: refusal.failure_class }
      : {}),
    ...(typeof refusal.wait_point === 'string'
      ? { wait_point: refusal.wait_point }
      : {})
  });
}

/**
 * The history summary of one `[머지]` click (UI-aui8 §3.10): queued, or
 * refused with its Korean reason. A GitHub refusal reads as its wait or class
 * phrase, a stale snapshot as the queue having moved, and any other refusal
 * keeps its reason code.
 *
 * @param {{ ok: boolean, conflict?: boolean, reason?: string, failure_class?: string }} result
 * @returns {string}
 */
function mergeClickSummary(result) {
  if (result.ok) {
    return '[머지] 클릭 — 큐 등록';
  }
  const reason = result.conflict
    ? '큐가 바뀜'
    : (githubReasonText(result.reason, result.failure_class) ??
      result.reason ??
      '이미 대기 중이거나 대상 아님');
  return `[머지] 클릭 — 거부: ${reason}`;
}

/**
 * Handle `worker-merge-queue-add-all`. Payload: `{ expected_revision }`.
 *
 * Bulk enrolment (UI-5v7d §3, shared with the auto enroller by UI-yk55 §4.2):
 * queue every currently mergeable `pr_wait` row in lane order, in ONE write — a
 * write per row would make every row after the first fail its own revision
 * check.
 *
 * The eligibility judgment is the server's own, not a client-supplied list: a
 * list would let a stale tab queue rows whose gate has since closed, and the
 * queue's whole value is that its members are the ones worth merging right now.
 * It runs through the SAME shared step the automatic enroller uses, so the two
 * callers cannot drift into two different notions of "mergeable" — which
 * includes the auto-merge exclusion filter.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerMergeQueueAddAll(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = enrollWorkerMergeCandidates(key, {
    expected_revision: revisionOf(p),
    ...(p.queue_actions === 1 ? { targets: p.targets } : {})
  });
  const queue = /** @type {any} */ (result.queue || queueStore().snapshot(key));
  if (!result.applied) {
    // Nothing enrolled: a stale revision (conflict), or no eligible row at all.
    // The enroller already fanned out and kicked when it DID apply, so only this
    // arm has to answer by itself.
    ws.send(
      JSON.stringify(
        makeOk(req, {
          applied: false,
          conflict: result.conflict,
          queued: 0,
          queue: decorateQueue(key, queue)
        })
      )
    );
    return;
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        applied: true,
        conflict: false,
        queued: result.queued,
        queue: decorateQueue(key, queue)
      })
    )
  );
}

/**
 * Handle `worker-merge-auto-toggle`. Payload: `{ on: boolean, expected_revision }`.
 *
 * The PR 대기 lane's durable independent auto-merge switch (UI-yk55 §5). This
 * is the only message that changes `auto_merge`; `worker-automation-toggle`
 * changes `auto_advance` only.
 *
 * Turning it ON does three things in order — persist, observe once, enroll once
 * — because the enrolment judges against the observation cache, and after a
 * restart (or on a workspace nobody has been watching) that cache is empty, so
 * enrolling first would find every candidate `unobserved` and queue nothing.
 *
 * Turning it OFF also empties the WAITING queue (§5.2): leaving the queue full
 * while the switch says off is not a stop, and the next observation would refill
 * it anyway. The item being merged runs to completion — it already reached
 * GitHub.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerMergeAutoToggle(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.on !== 'boolean') {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { on: boolean }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const state = p.on === false ? workerMergeQueueState(key) : null;
  const result = queueStore().toggleAutoMerge(key, {
    expected_revision: revisionOf(p),
    on: p.on,
    // OFF flips the flag and empties the waiting queue in ONE write: a restart
    // between two writes would leave "stopped" with a full queue for the
    // boot-resume driver to merge (§5.2).
    clear_waiting: p.on === false,
    keep: state ? state.active : null
  });
  if (!result.ok) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          applied: false,
          conflict: result.conflict,
          queued: 0,
          queue: decorateQueue(key, /** @type {any} */ (result.queue))
        })
      )
    );
    return;
  }
  if (p.on === false) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          applied: true,
          conflict: false,
          queued: 0,
          queue: decorateQueue(key, /** @type {any} */ (result.queue))
        })
      )
    );
    fanout(key, /** @type {any} */ (result.queue));
    return;
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        applied: true,
        conflict: false,
        queued: 0,
        queue: decorateQueue(key, /** @type {any} */ (result.queue))
      })
    )
  );
  fanout(key, /** @type {any} */ (result.queue));
  // Fire-and-forget: the observation is a `gh` round-trip per open PR, and the
  // reply above already carries the persisted flag.
  observeAndEnrollAutoMerge(key);
}

/**
 * Kill the processes of the review sessions ONE cancel just settled — the
 * single `[취소]` and the lane's bulk `[일괄 머지 중단]` alike (UI-d7fy §5.6).
 *
 * Best-effort, and deliberately AFTER the write: the CAS already terminalized
 * these attempts as `failed: cancelled` and reclaimed their authority, so a
 * session that outlives the stop finds its binding gone and writes nothing.
 *
 * PROCESS-ONLY on purpose. The generic attempt stop is the tile's ■ — it
 * records a `stopped` attempt with a null cause, reverts the session's metadata
 * stamps and reopens the bead's claim — and all three would corrupt this state:
 * the cancellation cause is the durable one, this session stamped nothing, and
 * the bead's claim belongs to a PR that is still open and still waiting.
 *
 * @param {string} key
 * @param {string[]|undefined} attempt_ids
 */
function stopCancelledReviewSessions(key, attempt_ids) {
  for (const attempt_id of attempt_ids || []) {
    try {
      void Promise.resolve(
        stopWorkerReviewSessionProcess(key, attempt_id)
      ).catch(() => {});
    } catch {
      // The reply and the durable write are already out; a stop that cannot
      // even be attempted must not take the handler down with it.
    }
  }
}

/**
 * Whether the driver holds this bead so that neither [취소] nor [보관] may take
 * it out of the queue (`merge_active`, UI-sd12 §3.2 reuses the [취소] rule).
 *
 * Only an actual merge EFFECT in flight (the GitHub API window) locks the
 * item (UI-d7fy §5.6). A running review session does NOT — reviewing is not
 * merging, and the cancel is exactly what reclaims the authority that
 * session was dispatched under, so refusing it would leave the one lever
 * that stops it unusable.
 *
 * @param {string} key
 * @param {string} bead_id
 * @param {import('../worker/merge-queue.js').MergeQueueState|null} state - The
 * driver's in-memory state.
 * @returns {boolean}
 */
function mergeItemLocked(key, bead_id, state) {
  if (!state || state.active !== bead_id) {
    return false;
  }
  const review_session_running = Object.values(
    /** @type {any} */ (queueStore().snapshot(key)).attempts || {}
  ).some(
    (/** @type {any} */ a) =>
      a?.bead_id === bead_id &&
      a.kind === 'review_session' &&
      (a.status === 'running' || a.status === 'pending')
  );
  return !review_session_running || workerMergeEffectInFlight(key, bead_id);
}

/**
 * Handle `worker-merge-queue-remove`. Payload:
 * `{ bead_id, expected_revision }`, or `{ all: true, expected_revision }`.
 *
 * [취소] on a WAITING item, and — with `all` — the lane header's
 * [일괄 머지 중단]. The bulk form is ONE server-side write on purpose: removing
 * item by item lets the active one finish between requests, which promotes the
 * next waiter to active and makes its own removal refuse, leaving an item
 * queued after a click that said "stop everything".
 *
 * The ACTIVE item is never removable: its merge is already running against
 * GitHub, and dropping the record would only hide it (UI-5v7d §3).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerMergeQueueRemove(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const bulk = p.all === true;
  if (!bulk && (typeof p.bead_id !== 'string' || p.bead_id.length === 0)) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { bead_id: string } or { all: true }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const state = workerMergeQueueState(key);
  if (bulk) {
    const result = queueStore().cancelMerge(key, {
      expected_revision: revisionOf(p),
      all: true,
      ...(p.queue_actions === 1 ? { targets: p.targets } : {}),
      keep: state ? state.active : null
    });
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: null,
          applied: result.ok,
          conflict: result.conflict,
          reason: null,
          queue: decorateQueue(key, /** @type {any} */ (result.queue))
        })
      )
    );
    if (result.ok) {
      fanout(key, /** @type {any} */ (result.queue));
      stopCancelledReviewSessions(key, result.cancelled_attempt_ids);
    }
    return;
  }
  if (mergeItemLocked(key, p.bead_id, state)) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          applied: false,
          conflict: false,
          reason: 'merge_active',
          queue: decorateQueue(
            key,
            /** @type {any} */ (queueStore().snapshot(key))
          )
        })
      )
    );
    return;
  }
  const result = queueStore().cancelMerge(key, {
    expected_revision: revisionOf(p),
    bead_id: p.bead_id
  });
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        applied: result.ok,
        conflict: result.conflict,
        reason: null,
        queue: decorateQueue(key, /** @type {any} */ (result.queue))
      })
    )
  );
  if (result.ok) {
    fanout(key, /** @type {any} */ (result.queue));
    stopCancelledReviewSessions(key, result.cancelled_attempt_ids);
  }
}

/**
 * Handle `worker-merge-shelve`. Payload:
 * `{ bead_id, on, expected_revision, pr_url? }`.
 * Reply: `{ bead_id, applied, conflict, reason?, queue }`.
 *
 * [보관]/[보관 해제] on a PR 대기 row (UI-sd12 §3.2). Shelving takes the row
 * out of every automatic merge path and its queue entry out of line in one CAS
 * write; the driver-held item is refused with `merge_active` by exactly the
 * [취소] rule, and the review sessions the write settled are stopped afterwards
 * as for [취소]. A session-delivered external row is shelvable like a local one
 * (UI-8d8y): it is a registry overlay the store cannot see, so its membership
 * is vouched for here. A foreign-repository row is refused with `foreign` —
 * nothing in this workspace merges it — and a bead with no PR 대기 row with
 * `not_pr_wait`. [보관 해제] of a Bead a fresh `bd show` reads `deferred` is
 * refused with `deferred`, while a [보류로 전환] runs with `defer_active`,
 * while a completion cleanup holds the Bead with `merge_active`, and when the
 * status cannot be read at all with `bead_status_unreadable` (UI-0d9i §3.3):
 * a deferred Bead's shelf record is the one thing keeping its PR out of the
 * merge queue, so the unknown side refuses.
 *
 * [보관 해제] of a PR whose merge the user decides IS that decision
 * (UI-yvny §3), so it has to be about the PR the person saw: `pr_url` names the
 * clicked card's PR, and one that is missing or is not the current PR right
 * before the write is refused with `target_changed`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerMergeShelve(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.bead_id !== 'string' ||
    p.bead_id.length === 0 ||
    typeof p.on !== 'boolean'
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { bead_id: string, on: boolean }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  /**
   * @param {string} reason
   */
  const refuse = (reason) => {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          applied: false,
          conflict: false,
          reason,
          queue: decorateQueue(
            key,
            /** @type {any} */ (queueStore().snapshot(key))
          )
        })
      )
    );
  };
  let overlay = false;
  /** @type {string|undefined} */
  let released_pr_url;
  /** @type {null|(() => void)} */
  let release = null;
  if (p.on === true) {
    const overlaid = withExternalPrWait(
      key,
      /** @type {any} */ (queueStore().snapshot(key))
    );
    const row = (
      Array.isArray(overlaid.pr_wait)
        ? /** @type {any[]} */ (overlaid.pr_wait)
        : []
    ).find((entry) => entry && entry.bead_id === p.bead_id);
    if (row && row.foreign === true) {
      refuse('foreign');
      return;
    }
    if (mergeItemLocked(key, p.bead_id, workerMergeQueueState(key))) {
      refuse('merge_active');
      return;
    }
    overlay = !!row && row.external === true;
  } else {
    // While a Bead is deferred its shelf record is the one thing keeping the
    // PR out of the merge queue (UI-0d9i §3.3); [되살리기] lifts it instead.
    // A defer still running is refused alike — it re-checks the shelf — and
    // so is a completion cleanup holding the same lock (`merge_active`).
    const lock_key = beadDeferLockKey(key, p.bead_id);
    if (getWorkerRuntime().locks.isLocked(lock_key)) {
      refuse(
        workerMergeEffectInFlight(key, p.bead_id)
          ? 'merge_active'
          : 'defer_active'
      );
      return;
    }
    // Held through the write, so a defer that starts meanwhile re-checks the
    // shelf only after this unshelve settled — never between check and write.
    release = await getWorkerRuntime().locks.acquire(lock_key);
    /** @type {Record<string, any>|null} */
    let issue;
    try {
      issue = await unshelveIssueOf(ws, key, p.bead_id);
    } catch (err) {
      release();
      throw err;
    }
    if (issue === null || issue.status === 'deferred') {
      release();
      refuse(issue === null ? 'bead_status_unreadable' : 'deferred');
      return;
    }
    // Nothing is awaited from here to the write, so the PR compared is the one
    // the decision is recorded for.
    const asked = askedMergePr(key, p.bead_id, issue);
    if (asked !== null) {
      if (!samePullRequest(p.pr_url, asked)) {
        release();
        refuse('target_changed');
        return;
      }
      released_pr_url = asked;
    }
  }
  /** @type {any} */
  let result;
  try {
    result = queueStore().setMergeShelved(key, {
      expected_revision: revisionOf(p),
      bead_id: p.bead_id,
      on: p.on,
      overlay,
      released_pr_url
    });
  } finally {
    if (release) {
      release();
    }
  }
  if (result.ok) {
    recordUserAction(
      key,
      p.bead_id,
      p.on ? 'merge_shelve' : 'merge_unshelve',
      p.on ? '[보관] 클릭' : '[보관 해제] 클릭'
    );
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        applied: result.ok,
        conflict: result.conflict,
        ...(typeof result.reason === 'string' ? { reason: result.reason } : {}),
        queue: decorateQueue(key, /** @type {any} */ (result.queue))
      })
    )
  );
  if (result.ok) {
    fanout(key, /** @type {any} */ (result.queue));
    stopCancelledReviewSessions(key, result.cancelled_attempt_ids);
  }
}

/**
 * The issue [보관 해제] judges (UI-0d9i §3.3): always one fresh `bd show`
 * under the Bead's lock, never the scan cache — a Bead another session
 * deferred, or a stale scan overwriting a fresher readback, must not lift the
 * shelf that keeps its PR out of auto-merge. The read refreshes the cache.
 * Null when bd cannot say its status.
 *
 * @param {WebSocket} ws
 * @param {string} key
 * @param {string} bead_id
 * @returns {Promise<Record<string, any>|null>}
 */
async function unshelveIssueOf(ws, key, bead_id) {
  const shown = await beadDeferBd(ws, key).show(bead_id);
  if (!shown.ok || typeof shown.data?.status !== 'string') {
    return null;
  }
  noteBeadStatus(key, bead_id, shown.data.status);
  return shown.data;
}

/**
 * The PR whose merge an unshelving of this row decides (UI-yvny §3), or null
 * for a row that waits for no decision: a person's own shelf on an unmarked
 * issue, or no shelf at all. The PR is the one the poller observes for the row.
 *
 * @param {string} key
 * @param {string} bead_id
 * @param {Record<string, any>} issue - Read just now.
 * @returns {string|null} Empty when nothing names the PR.
 */
function askedMergePr(key, bead_id, issue) {
  const queue = queueStore().snapshot(key);
  const shelf = queue.merge_shelved[bead_id];
  const pr_url =
    resolvePrRef(queue, bead_id, {
      pr_url: String(issue.metadata?.pr_url ?? ''),
      pr_number: null
    })?.url ?? '';
  return shelf &&
    (shelf.source === 'merge_decision' ||
      mergeDecisionOf(issue, pr_url, null)?.pending)
    ? pr_url
    : null;
}

/**
 * Remember a status a write's readback confirmed, so the PR 대기 projection
 * follows the defer or revival before the next scan.
 *
 * @param {string} key
 * @param {string} bead_id
 * @param {string} status
 */
function noteBeadStatus(key, bead_id, status) {
  try {
    const runtime = getWorkerRuntime();
    runtime.externalPrs.noteStatus(key, bead_id, status);
    runtime.runnableCache.invalidate(key);
  } catch (err) {
    log('bead status note failed for %s: %o', bead_id, err);
  }
}

/**
 * The bd door the defer/revive transitions use for one target workspace: every
 * write goes through {@link runBdInWorkspace} (the workspace effect gate) and
 * every read is a projected bd JSON read in the same root.
 *
 * @param {WebSocket} ws
 * @param {string} key - Target workspace root; empty means the connection's.
 * @returns {import('../worker/bead-defer.js').BeadDeferBd}
 */
function beadDeferBd(ws, key) {
  const cwd = key ? { cwd: key } : {};
  /**
   * @param {string} family
   * @param {string[]} args
   * @param {string} [expected_id]
   * @returns {Promise<any>}
   */
  const read = async (family, args, expected_id) => {
    try {
      return await runBdJsonProjectedInWorkspace(ws, family, args, {
        ...cwd,
        ...(expected_id ? { expected_id } : {})
      });
    } catch (err) {
      return {
        ok: false,
        error: { code: 'bd_spawn_failed', message: String(err) }
      };
    }
  };
  return {
    show: (bead_id) => read('show', ['show', bead_id, '--json'], bead_id),
    dependents: (bead_id) =>
      read('dep', [
        'dep',
        'list',
        bead_id,
        '--direction',
        'up',
        '--type',
        'blocks',
        '--json'
      ]),
    deps: (bead_id) => read('dep', ['dep', 'list', bead_id, '--json']),
    listByIds: (ids) =>
      read('list', [
        'list',
        '--id',
        ids.join(','),
        '--all',
        '--limit',
        '0',
        '--json'
      ]),
    run: async (args) => {
      try {
        return await runBdInWorkspace(ws, args, key ? { cwd: key } : undefined);
      } catch (err) {
        return { code: 1, stdout: '', stderr: String(err) };
      }
    }
  };
}

/**
 * Read one PR's state from the repository its url names (UI-0d9i §3.3): the
 * process-wide gh adapter bound to that slug, spawned in the target workspace.
 *
 * @param {string} key
 * @returns {import('../worker/bead-defer.js').ReadPrState}
 */
function revivalPrReader(key) {
  return async (slug, number) => {
    const gh = /** @type {any} */ (getWorkerRuntime().gh);
    if (!gh || typeof gh.forSlug !== 'function') {
      return { ok: false, reason: 'gh_unavailable' };
    }
    /** @type {any} */
    let detail;
    try {
      detail = await gh.forSlug(slug).prDetail(key || process.cwd(), number);
    } catch {
      return { ok: false, reason: 'gh_spawn_failed' };
    }
    if (!detail || detail.state !== 'ok') {
      return {
        ok: false,
        reason: (detail && detail.reason) || 'gh_empty'
      };
    }
    return { ok: true, state: String(detail.data?.state || '') };
  };
}

/**
 * Why the queue refuses a defer now (UI-ror1): an open origin has no active
 * attempt; a resolved origin stays shelved and outside merge/cleanup effects.
 * SYNCHRONOUS on purpose: it is asked right before the `bd defer` write.
 *
 * @param {string} key
 * @param {string} bead_id
 * @param {string} status
 * @returns {string|null}
 */
function deferQueueRefusal(key, bead_id, status) {
  const q = /** @type {any} */ (queueStore().snapshot(key));
  if (status === 'open') {
    return Object.values(q.attempts).some(
      (/** @type {any} */ attempt) =>
        attempt.bead_id === bead_id &&
        !TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status)) &&
        !isWithdrawnAttempt(attempt)
    )
      ? 'attempt_active'
      : null;
  }
  if (!q.merge_shelved || !Object.hasOwn(q.merge_shelved, bead_id)) {
    return 'not_shelved';
  }
  /** @type {any} */
  let state = null;
  try {
    state = workerMergeQueueState(key);
  } catch {
    state = null;
  }
  /** @type {boolean} */
  let effect = false;
  try {
    effect = workerMergeEffectInFlight(key, bead_id) === true;
  } catch {
    effect = false;
  }
  const merge_queue = Array.isArray(q.merge_queue) ? q.merge_queue : [];
  if (
    effect ||
    (state && state.active === bead_id) ||
    merge_queue.some((/** @type {any} */ e) => e && e.bead_id === bead_id)
  ) {
    return 'merge_active';
  }
  const phase = q.completion_intents?.[bead_id]?.phase;
  const row = (Array.isArray(q.pr_wait) ? q.pr_wait : []).find(
    (/** @type {any} */ e) => e && e.bead_id === bead_id
  );
  /** @type {any} */
  let observed = null;
  try {
    observed = getWorkerRuntime().prObservations.get(key, bead_id);
  } catch {
    observed = null;
  }
  if (
    q.cleanup_failed?.[bead_id] ||
    phase === 'merging' ||
    phase === 'cleaning' ||
    phase === 'completed' ||
    (row &&
      (row.external === true ||
        (typeof row.merge_sha === 'string' && row.merge_sha.length > 0))) ||
    observed?.pr?.state === 'MERGED'
  ) {
    return 'merge_observed';
  }
  return null;
}

/**
 * Withdraw an `open` origin before bd writes; resolved PR seats stay intact.
 * The refusal check and removal are synchronous against the same revision.
 *
 * @param {string} key
 * @param {string} bead_id
 * @param {string} status
 * @returns {string|null}
 */
function prepareDeferQueue(key, bead_id, status) {
  const refusal = deferQueueRefusal(key, bead_id, status);
  if (refusal !== null || status !== 'open') {
    return refusal;
  }
  const q = queueStore().snapshot(key);
  const placed = [
    ...q.queue,
    ...q.serial_lanes.flatMap((lane) => lane.entries)
  ].some((entry) => entry.bead_id === bead_id);
  if (!placed && q.followup_requests?.[bead_id]?.state !== 'pending') {
    return null;
  }
  const removed = removeBeadFromQueue(key, {
    bead_id,
    followup_state: 'held',
    expected_revision: q.revision
  });
  return removed.ok ? null : 'queue_withdraw_failed';
}

/**
 * Validate the shared `{ bead_id }` part of the four defer/revive payloads.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @returns {{ p: any, key: string }|null}
 */
function beadDeferRequest(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return null;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return null;
  }
  return { p, key };
}

/**
 * A string array payload field, or null when the field is malformed.
 *
 * @param {unknown} raw
 * @returns {string[]|null}
 */
function stringListOf(raw) {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (
    !Array.isArray(raw) ||
    raw.some((id) => typeof id !== 'string' || id.length === 0)
  ) {
    return null;
  }
  return /** @type {string[]} */ (raw);
}

/**
 * Handle `worker-bead-defer-preview`. Payload: `{ bead_id, root_dir? }`.
 * Reply: `{ bead_id, ok, reason?, message?, status?, pr_url?, dependents? }`.
 *
 * The [보류로 전환] dialog's material (UI-0d9i §3.2): the Bead must be
 * `open` or `resolved` with a `pr_url` and still shelved, and the open same-rig
 * `blocks` dependents are listed for the 「끊기」 choices.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerBeadDeferPreview(ws, req) {
  const parsed = beadDeferRequest(ws, req);
  if (parsed === null) {
    return;
  }
  const { p, key } = parsed;
  const preview = await previewDefer(beadDeferBd(ws, key), p.bead_id);
  const shelf_refusal = preview.ok
    ? deferQueueRefusal(key, p.bead_id, preview.status)
    : null;
  ws.send(
    JSON.stringify(
      makeOk(
        req,
        shelf_refusal === null
          ? { bead_id: p.bead_id, ...preview }
          : { bead_id: p.bead_id, ok: false, reason: shelf_refusal }
      )
    )
  );
}

/**
 * Handle `worker-bead-defer`. Payload:
 * `{ bead_id, reason?, source?: 'detail'|'shelved', remove_edges[], root_dir? }`. Reply:
 * `{ bead_id, applied, outcome, reason, message?, status?, write_applied?,
 * retry_safe?, edges, failed_edges, queue }`.
 *
 * [보류로 전환] (UI-0d9i §3.3), serialized per Bead with [되살리기] and
 * refusing [보관 해제] meanwhile. The queue facts are re-checked right before
 * the write; a refusal names why (`not_shelved`, `merge_active`,
 * `merge_observed`, `already_deferred`, `invalid_defer_origin`, `attempt_active`). A failed
 * `bd defer` leaves the status unchanged (`failed`); a write whose readback failed is
 * `unknown` and is never replayed. The PR 대기 row, its cleanup state and its
 * shelf record stay; only the wire hides the row while bd reads `deferred`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerBeadDefer(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const remove_edges = stringListOf(p.remove_edges);
  if (
    typeof p.bead_id !== 'string' ||
    p.bead_id.length === 0 ||
    (p.reason !== undefined && typeof p.reason !== 'string') ||
    (p.source !== undefined &&
      p.source !== 'detail' &&
      p.source !== 'shelved') ||
    remove_edges === null
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          "payload requires { bead_id: string, reason?: string, source?: 'detail'|'shelved', remove_edges?: string[] }"
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const release = await getWorkerRuntime().locks.acquire(
    beadDeferLockKey(key, p.bead_id)
  );
  /** @type {import('../worker/bead-defer.js').TransitionResult} */
  let result;
  try {
    result = await applyDefer(beadDeferBd(ws, key), {
      bead_id: p.bead_id,
      reason:
        (p.reason || '').trim() ||
        (p.source === 'detail'
          ? '이슈 상세에서 사용자가 보류로 지정'
          : '보관 행에서 사용자가 보류로 전환'),
      remove_edges,
      prepareQueue: (status) => {
        const refusal = prepareDeferQueue(key, p.bead_id, status);
        if (!refusal) {
          noteBatchDefer(key, p.bead_id, 'pending');
        }
        return refusal;
      }
    });
    if (
      result.outcome === 'unknown' &&
      queueStore()
        .snapshot(key)
        .placement_batches?.deferring.includes(p.bead_id)
    ) {
      const back = await beadDeferBd(ws, key).show(p.bead_id);
      noteBatchDefer(
        key,
        p.bead_id,
        back.ok && back.data?.status === 'deferred' ? 'deferred' : 'unknown'
      );
    } else {
      noteBatchDefer(
        key,
        p.bead_id,
        result.outcome === 'unknown'
          ? 'unknown'
          : result.outcome === 'applied' ||
              result.outcome === 'partial' ||
              result.reason === 'already_deferred'
            ? 'deferred'
            : 'failed'
      );
    }
    if (result.outcome === 'applied' || result.outcome === 'partial') {
      noteBeadStatus(key, p.bead_id, 'deferred');
      recordUserAction(
        key,
        p.bead_id,
        'bead_defer',
        p.source === 'detail' ? '이슈 상세에서 보류 지정' : '[보류로 전환] 클릭'
      );
    }
  } finally {
    release();
  }
  const queue = decorateQueue(
    key,
    /** @type {any} */ (queueStore().snapshot(key))
  );
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        applied: result.outcome === 'applied' || result.outcome === 'partial',
        ...result,
        queue
      })
    )
  );
  if (result.write_applied === true) {
    fanout(key, /** @type {any} */ (queueStore().snapshot(key)));
  }
}

/**
 * Handle `worker-bead-revive-preview`. Payload: `{ bead_id, root_dir? }`.
 * Reply: `{ bead_id, ok, reason?, message?, target?, pr_state?, pr_url?,
 * restorable?, shelved? }`.
 *
 * The [되살리기] dialog's material (UI-0d9i §3.5): the target the PR state
 * decides, the open dependents the defer cut, and whether a shelf record will
 * be lifted. A PR that cannot be read is an error with no target.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerBeadRevivePreview(ws, req) {
  const parsed = beadDeferRequest(ws, req);
  if (parsed === null) {
    return;
  }
  const { p, key } = parsed;
  const preview = await previewRevive(
    beadDeferBd(ws, key),
    p.bead_id,
    revivalPrReader(key)
  );
  const shelved = Object.hasOwn(
    /** @type {any} */ (queueStore().snapshot(key)).merge_shelved || {},
    p.bead_id
  );
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        ...preview,
        ...(preview.ok ? { shelved } : {})
      })
    )
  );
}

/**
 * Lift a revived Bead's shelf record (UI-0d9i §3.5). Not a click, so it takes
 * the store's current revision, and one conflict is retried against the fresh
 * one. Returns null when there was no record.
 *
 * @param {string} key
 * @param {string} bead_id
 * @returns {boolean|null}
 */
function liftRevivedShelf(key, bead_id) {
  for (let i = 0; i < 2; i += 1) {
    const q = /** @type {any} */ (queueStore().snapshot(key));
    if (!q.merge_shelved || !Object.hasOwn(q.merge_shelved, bead_id)) {
      return i === 0 ? null : true;
    }
    try {
      const result = queueStore().setMergeShelved(key, {
        expected_revision: q.revision,
        bead_id,
        on: false
      });
      if (result.ok) {
        return true;
      }
      if (!result.conflict) {
        return false;
      }
    } catch (err) {
      log('shelf lift after revive failed for %s: %o', bead_id, err);
      return false;
    }
  }
  return false;
}

/**
 * Handle `worker-bead-revive`. Payload:
 * `{ bead_id, restore_edges[], expected_target?: 'open', root_dir? }`. Reply:
 * `{ bead_id, applied, outcome, reason, message?, status?, target?,
 * pr_state?, write_applied?, retry_safe?, edges, failed_edges,
 * shelf_cleared, issue?, queue }`.
 *
 * [되살리기] (UI-0d9i §3.5): the target is judged again (`resolved` while the
 * PR is open or merged, else `open`; nothing is written when the PR cannot be
 * read), written with `bd update --status resolved` or `bd undefer` and read
 * back, the chosen edges are restored and read back, and the shelf record is
 * lifted so the row returns to PR 대기. A failed lift still reports the
 * revival (`shelf_cleared: false`, [보관 해제] stays). Nothing is re-queued.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerBeadRevive(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const restore_edges = stringListOf(p.restore_edges);
  if (
    typeof p.bead_id !== 'string' ||
    p.bead_id.length === 0 ||
    restore_edges === null ||
    (p.expected_target !== undefined && p.expected_target !== 'open')
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          "payload requires { bead_id: string, restore_edges?: string[], expected_target?: 'open' }"
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const release = await getWorkerRuntime().locks.acquire(
    beadDeferLockKey(key, p.bead_id)
  );
  /** @type {import('../worker/bead-defer.js').TransitionResult} */
  let result;
  /** @type {boolean|null} */
  let shelf_cleared = null;
  try {
    if (getWorkerRuntime().humanWaitStore.blocks(key, p.bead_id)) {
      ws.send(
        JSON.stringify(
          makeError(
            req,
            'use_human_wait',
            '사람 답 보류 카드에서 보류를 풀어 주세요.'
          )
        )
      );
      return;
    }
    result = await applyRevive(beadDeferBd(ws, key), {
      bead_id: p.bead_id,
      restore_edges,
      expected_target: p.expected_target,
      readPrState: revivalPrReader(key)
    });
    if (result.outcome === 'applied' || result.outcome === 'partial') {
      noteBeadStatus(key, p.bead_id, String(result.status));
      noteBatchDefer(key, p.bead_id, 'deferred');
      shelf_cleared = liftRevivedShelf(key, p.bead_id);
      recordUserAction(key, p.bead_id, 'bead_revive', '[되살리기] 클릭');
    }
  } finally {
    release();
  }
  const queue = decorateQueue(
    key,
    /** @type {any} */ (queueStore().snapshot(key))
  );
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        applied: result.outcome === 'applied' || result.outcome === 'partial',
        ...result,
        shelf_cleared,
        queue
      })
    )
  );
  if (result.write_applied === true) {
    fanout(key, /** @type {any} */ (queueStore().snapshot(key)));
  }
}

/**
 * Retired `worker-pr-discard` endpoint. It remains routable so stale clients
 * get an explicit error, but it performs no workspace lookup or mutation.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerPrDiscard(ws, req) {
  ws.send(
    JSON.stringify(
      makeError(
        req,
        'action_retired',
        'worker-pr-discard is retired; use worker-discard'
      )
    )
  );
}

/**
 * Handle the durable unified `worker-discard` entry.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerDiscard(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.bead_id !== 'string' ||
    p.bead_id.length === 0 ||
    !Number.isInteger(p.expected_revision) ||
    (p.attempt_id != null &&
      (typeof p.attempt_id !== 'string' || p.attempt_id.length === 0)) ||
    (p.operation_id != null &&
      (typeof p.operation_id !== 'string' || p.operation_id.length === 0))
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { bead_id, attempt_id?, operation_id?, expected_revision }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const current = queueStore().snapshot(key);
  const attempt_id =
    p.attempt_id ??
    latestImplementationAttempts(current.attempts).get(p.bead_id)?.attempt_id;
  /** @type {any} */
  let result;
  /** @type {ButtonForce|null} */
  let force = null;
  // The Bead alone decides which attempt is discarded, so a click that names
  // another Bead's attempt was made on something else than it says.
  if (
    p.expected_revision !== current.revision ||
    (p.operation_id != null
      ? current.discard_operations[p.operation_id]?.bead_id !== p.bead_id
      : p.attempt_id != null &&
        current.attempts[p.attempt_id]?.bead_id !== p.bead_id)
  ) {
    result = { ok: false, conflict: true, reason: 'selection_changed' };
  } else if (p.operation_id != null || attempt_id) {
    force = await forceFromButton(
      key,
      p.operation_id != null
        ? {
            target: { kind: 'discard', operation_id: p.operation_id },
            action: 'finish'
          }
        : { target: { kind: 'attempt', attempt_id }, action: 'discard' }
    );
    result = {
      ok: force.outcome !== 'failed',
      operation_id:
        p.operation_id ??
        Object.values(queueStore().snapshot(key).discard_operations)
          .filter(
            (item) =>
              item.bead_id === p.bead_id &&
              !Object.hasOwn(current.discard_operations, item.operation_id)
          )
          .at(-1)?.operation_id,
      // What a discard that is not over waits for is its last step's reason.
      pending:
        force.outcome === 'started' ? force.steps.at(-1)?.reason : undefined,
      reason: force.failure?.reason ?? null
    };
  } else {
    // A PR nobody ran an attempt for has no record to force; the coordinator
    // discards the row itself.
    try {
      result = await discardWorkerBead(key, {
        bead_id: p.bead_id,
        expected_revision: p.expected_revision
      });
    } catch (err) {
      log('worker-discard failed for %s/%s: %o', key, p.bead_id, err);
      result = { ok: false, reason: 'error' };
    }
    recordUserAction(
      key,
      p.bead_id,
      'discard',
      result.ok === false
        ? `[폐기] 클릭 · 실패: ${result.reason || 'unknown'}`
        : '[폐기] 클릭'
    );
  }
  const queue = /** @type {any} */ (queueStore().snapshot(key));
  const accepted = typeof result.operation_id === 'string';
  const operation = accepted
    ? queue.discard_operations?.[result.operation_id]
    : null;
  const phase = operation?.phase || result.phase || null;
  const pending =
    result.pending || (phase === 'merged_revert' ? 'merged_revert' : null);
  const receipt = operation
    ? {
        archive_path:
          typeof operation.backup?.path === 'string'
            ? operation.backup.path
            : null,
        original_pr: publicDiscardPr(operation.original_pr),
        revert_pr: publicDiscardPr(operation.revert_pr)
      }
    : null;
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        operation_id: result.operation_id || null,
        accepted,
        discarded: result.ok === true && phase === 'done',
        pending,
        reused: result.reused === true,
        conflict: result.conflict === true,
        phase,
        reason: result.reason || null,
        receipt,
        ...(force ? { force } : {}),
        queue: decorateQueue(key, queue)
      })
    )
  );
  if (accepted || force) {
    fanout(key, queue);
  }
}

/**
 * Handle `worker-discard-abandon` for one failed requested operation.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerDiscardAbandon(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.bead_id !== 'string' ||
    p.bead_id.trim().length === 0 ||
    typeof p.operation_id !== 'string' ||
    p.operation_id.length === 0 ||
    !Number.isInteger(p.expected_revision)
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { bead_id, operation_id, expected_revision }'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const current = queueStore().snapshot(key);
  if (
    revisionOf(p) !== current.revision ||
    current.discard_operations[p.operation_id]?.bead_id !== p.bead_id
  ) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          operation_id: p.operation_id,
          abandoned: false,
          conflict: true,
          reason: 'selection_changed',
          resume: null,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  const force = await forceFromButton(key, {
    target: { kind: 'discard', operation_id: p.operation_id },
    action: 'abandon'
  });
  const latest = /** @type {any} */ (queueStore().snapshot(key));
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        operation_id: p.operation_id,
        abandoned: force.outcome === 'applied',
        conflict: false,
        reason: force.failure?.reason ?? null,
        resume: latest.discard_operations[p.operation_id]?.abandon_resume,
        force,
        queue: decorateQueue(key, latest)
      })
    )
  );
  fanout(key, latest);
}

/**
 * Shared body of the two REVISE-disposition clicks (UI-hs11 §3.2). Both follow
 * the merge click's discipline exactly: validate the payload, refuse a stale
 * CAS revision WITHOUT acting (the snapshot the user clicked from may predate
 * the transition that unparked this very bead), run the action, collapse any
 * throw into `reason:'error'`, and fan out regardless of the outcome — a
 * refusal still re-observed bd, so the badge may have moved either way.
 *
 * The parked badge in that snapshot is advisory: the action itself re-runs the
 * whole parking judgment server-side before it touches anything.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {(workspace_key: string, bead_id: string, continuation?: { continuation?: 'auto'|'prior_session'|'fresh_current', decision_token?: any }) => Promise<{ ok: boolean, reason?: string, attempt_id?: string, sha?: string, continuation_mismatch?: any }>} run
 */
async function handleReviseDisposition(ws, req, run) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const has_continuation = p.continuation !== undefined;
  if (
    (has_continuation &&
      p.continuation !== 'prior_session' &&
      p.continuation !== 'fresh_current') ||
    (has_continuation &&
      (!p.decision_token ||
        typeof p.decision_token !== 'object' ||
        Array.isArray(p.decision_token))) ||
    (!has_continuation && p.decision_token !== undefined)
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'continuation requires prior_session|fresh_current and decision_token'
        )
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const current = /** @type {any} */ (queueStore().snapshot(key));
  if (revisionOf(p) !== current.revision) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          ok: false,
          conflict: true,
          reason: null,
          attempt_id: null,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  /** @type {{ ok: boolean, reason?: string, attempt_id?: string, sha?: string, continuation_mismatch?: any }} */
  let result = { ok: false, reason: 'no_attachment' };
  try {
    result = has_continuation
      ? await run(key, p.bead_id, {
          continuation: p.continuation,
          decision_token: p.decision_token
        })
      : await run(key, p.bead_id);
  } catch (err) {
    log('revise disposition failed for %s/%s: %o', key, p.bead_id, err);
    result = { ok: false, reason: 'error' };
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        ok: !!result.ok,
        conflict: false,
        reason: result.ok ? null : result.reason || null,
        attempt_id: result.attempt_id || null,
        sha: result.sha || null,
        continuation_mismatch: result.continuation_mismatch || null
      })
    )
  );
  fanout(key, /** @type {any} */ (queueStore().snapshot(key)));
}

/**
 * Handle `worker-revise-fix`. Payload:
 * `{ bead_id, expected_revision, continuation?, decision_token? }`.
 *
 * [finding 수용·수정] (UI-hs11 §3.3): dispatch the disposition session that
 * applies the parked findings to the spec, publishes on the resolved
 * `target_base` checkout, refreshes the receipt and unblocks the bead. The
 * click IS explicit user approval for that spec edit — the authority semantics
 * belong to the workflow contract, this handler only carries the trigger.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerReviseFix(ws, req) {
  await handleReviseDisposition(ws, req, reviseFixWorkerBead);
}

/**
 * Handle `worker-revise-approve`. Payload: `{ bead_id, expected_revision }`.
 *
 * [승인하고 진행] (UI-hs11 §3.4): no session at all — the server refreshes the
 * receipt to `skipped@<target_base tip>` with the notes lineage and the unblock
 * in one bd write, read back.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerReviseApprove(ws, req) {
  await handleReviseDisposition(ws, req, reviseApproveWorkerBead);
}

/**
 * Handle `worker-pr-wait-settle`. Payload: `{ bead_id, expected_revision }`.
 *
 * [완료로 내리기] (UI-sdcc): a stale click asks for a new choice before any
 * GitHub read. The force handler clears what stands in the way and confirms
 * the merge again (worker-force-api §3 `settle`).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerPrWaitSettle(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.trim().length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const current = /** @type {any} */ (queueStore().snapshot(key));
  if (revisionOf(p) !== current.revision) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          settled: false,
          conflict: true,
          reason: null,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  const force = await forceFromButton(key, {
    target: { kind: 'pr_wait', bead_id: p.bead_id },
    action: 'settle'
  });
  const latest = /** @type {any} */ (queueStore().snapshot(key));
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        settled: force.outcome === 'applied',
        conflict: false,
        reason: force.failure?.reason ?? null,
        force,
        queue: decorateQueue(key, latest)
      })
    )
  );
  fanout(key, latest);
}

/**
 * Handle `list-worker-force-targets` (worker-force-api §4). Payload
 * `{ subject?, root_dir? }`. The window sends back the `revision` it was drawn
 * from, which is what its request's change check compares.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleListWorkerForceTargets(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const key = targetWorkspaceOf(ws, p);
  const subject =
    p.subject === undefined ? undefined : parseForceSubject(p.subject);
  if (key === null || subject === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload takes { subject?: { kind, … }, root_dir? } of an available workspace'
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, forceWindowOf(key, subject ?? null))));
}

/**
 * Whether the record a forced click was made on is still the one its window
 * showed: by the queue's own change history, and for the records that history
 * does not follow by the identity the option carried. A click that can be
 * compared with neither does not stand. A target that names nothing is the
 * request's own fault, answered as such.
 *
 * @param {string} key
 * @param {Queue} queue
 * @param {any} p
 */
function forcedClickStands(key, queue, p) {
  const target = normalizeForceTarget(p.target);
  if (target === null) {
    return true;
  }
  const seen = forceTargetSeen(
    queue,
    target,
    getWorkerRuntime().externalWaitStore.get(key, target.wait_id ?? '')
  );
  const keys = actionKeys(queue, 'worker-force', p);
  return (
    (seen !== null || keys.length > 0) &&
    (seen === null || p.seen === seen) &&
    (keys.length === 0 ||
      queueStore().actionRevisionMatches(key, p.expected_revision, keys))
  );
}

/**
 * Handle `worker-force` (worker-force-api §1): one forced request from a
 * person's click.
 *
 * The click keeps the ordinary per-target change check: one that arrives after
 * its target was cancelled or replaced answers `selection_changed` and asks
 * for a new choice, and so does one taken back while it was being worked on.
 * A request id the store already knows skips the check, because the revision
 * it was sent with moved when that very request ran.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerForce(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const key = targetWorkspaceOf(ws, p);
  if (key === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.root_dir must be an absolute path in the available workspace list'
        )
      )
    );
    return;
  }
  const store = queueStore();
  const current = store.snapshot(key);
  const askAgain = () => {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          applied: false,
          conflict: true,
          reason: 'selection_changed',
          queue: decorateQueue(key, store.snapshot(key))
        })
      )
    );
  };
  if (
    p.actor?.kind === 'click' &&
    !Object.hasOwn(current.force_requests, String(p.request_id))
  ) {
    if (!Number.isInteger(p.expected_revision)) {
      ws.send(
        JSON.stringify(
          makeError(req, 'bad_request', 'a click requires expected_revision')
        )
      );
      return;
    }
    if (!forcedClickStands(key, current, p)) {
      askAgain();
      return;
    }
  }
  const answer = await forceWorker(key, p, 'ws');
  if (!answer.ok) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', answer.message, { code: answer.code })
      )
    );
    return;
  }
  if (answer.failure?.reason === 'selection_changed') {
    askAgain();
    return;
  }
  const queue = /** @type {any} */ (store.snapshot(key));
  ws.send(
    JSON.stringify(makeOk(req, { ...answer, queue: decorateQueue(key, queue) }))
  );
  fanout(key, queue);
}

/**
 * Handle `worker-cleanup-retry`. Payload: `{ bead_id, expected_revision, deploy_retry? }`.
 * The queue revision and the operation the card showed are checked before
 * anything runs, so a stale click has no action-side effects. [배포 재시도] and
 * [정리 재시도] run the cleanup again, [배포 없이 정리] and [검증 없이 정리] skip
 * the operation they name, both through the force handler (worker-force-api
 * §4).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerCleanupRetry(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.trim().length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const seen = queueStore().snapshot(key);
  const shown =
    revisionOf(p) === seen.revision && (await showsStop(seen, key, p));
  const current = queueStore().snapshot(key);
  if (!shown || current.revision !== seen.revision) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          retried: false,
          conflict: true,
          reason: 'selection_changed',
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  const force = await forceFromButton(
    key,
    p.skip_failure
      ? {
          target: {
            kind: 'bead',
            bead_id: p.bead_id,
            operation_id: p.skip_failure.operation_id
          },
          action: 'skip'
        }
      : { target: { kind: 'cleanup', bead_id: p.bead_id }, action: 'run' }
  );
  const latest = /** @type {any} */ (queueStore().snapshot(key));
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        retried: force.outcome !== 'failed',
        conflict: false,
        reason: force.failure?.reason ?? null,
        force,
        queue: decorateQueue(key, latest)
      })
    )
  );
  fanout(key, latest);
}

/**
 * Whether the stop a cleanup click was made on is still what it showed.
 *
 * [배포 재시도] names the failed deployment, by the end of its retry chain: the
 * card follows retries that the stop recorded before them does not. A click
 * that names none may not start a deployment, so on a stopped deployment it
 * holds only once that one has succeeded and the rest of the cleanup is what is
 * left (UI-8cmu). Every other stop is bound by the revision alone.
 *
 * @param {Queue} queue
 * @param {string} key
 * @param {any} payload
 * @returns {Promise<boolean>}
 */
async function showsStop(queue, key, payload) {
  const { bead_id, skip_failure, deploy_retry } = payload;
  if (skip_failure !== undefined) {
    return (
      deploy_retry === undefined &&
      isFailureSkip(skip_failure) &&
      isDeepStrictEqual(
        cleanupSkip(queue, bead_id, workerRepoId(key) ?? key),
        skip_failure
      )
    );
  }
  const stop = queue.cleanup_failed[bead_id];
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  const stopped_id = stop?.deploy_operation_id ?? '';
  if (deploy_retry === undefined) {
    return (
      stop?.step !== 'repo_operations' ||
      (stop.reason !== 'condition_wait' &&
        (!stopped_id ||
          queue.repo_operations[stopped_id]?.state === 'cancelled')) ||
      (await deployedSince(queue, key, stopped_id, row))
    );
  }
  const { operation_id, step, target_base, target_sha, merge_sha } =
    deploy_retry ?? {};
  const operation = queue.repo_operations[operation_id];
  return (
    stop?.step === step &&
    retryTipOf(queue.repo_operations, stopped_id) === operation_id &&
    operation?.state === 'failed' &&
    operation.target_base === target_base &&
    operation.target_sha === target_sha &&
    row?.merge_sha === merge_sha
  );
}

/**
 * Whether the deployment a row's cleanup stopped at has succeeded since, by the
 * coordinator's own evidence. One that cannot be judged has not. With no Worker
 * attached there is nobody to ask, and the click fails on that instead.
 *
 * @param {Queue} queue
 * @param {string} key
 * @param {string} operation_id
 * @param {Queue['pr_wait'][number]|undefined} row
 * @returns {Promise<boolean>}
 */
async function deployedSince(queue, key, operation_id, row) {
  const coordinator = workerRepoOperationCoordinator(key);
  if (!coordinator) {
    return true;
  }
  const operation = queue.repo_operations[operation_id];
  if (!operation || !row?.merge_sha) {
    return false;
  }
  try {
    const evidence = await coordinator.deploymentEvidence(operation_id, {
      bead_id: row.bead_id,
      target_base: operation.target_base,
      merged_sha: row.merge_sha
    });
    return evidence.state === 'succeeded';
  } catch (err) {
    log('deployment evidence unreadable for %s/%s: %o', key, operation_id, err);
    return false;
  }
}

/**
 * Handle `worker-resolve-in-session`. Payload: `{ bead_id, expected_revision }`.
 *
 * `[세션에서 이어가기]` (UI-jw27 §4, UI-18a5 §3.2): the ONE click that opens
 * a Worker session conversation. The server reads the row's state and picks
 * the launcher — 확인 필요 (park, recovery wait) → the same-session
 * conversation, 외부 작업 완료 (a session-owned `completing` wait) → the
 * session resume, 실패 → the failure conversation forked off the bead's
 * recorded session. The CLICK is the only trigger — nothing here is reachable
 * from an automatic path, and the contract defines no automatic repair
 * session for the failure-conversation class (dotfiles-md59z).
 *
 * Same skeleton as {@link handleWorkerCleanupRetry}: the queue revision is
 * checked BEFORE anything is looked up, so a stale click has no action-side
 * effects at all — not even a tmux read.
 *
 * The refusal reasons travel in the reply rather than being folded away: a
 * fresh-session fallback looks nothing like a fork to the person who has to
 * work in it, and `reason` is the only place a launch that did not happen can
 * say so.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerResolveInSession(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if ((p.precheck || p.review_target) && !p.bead_id) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'review requires bead_id'))
    );
    return;
  }
  if (
    typeof p.operation_id === 'string' &&
    p.operation_id.trim().length > 0 &&
    p.bead_id === undefined
  ) {
    await resolveRepoOperationInSession(ws, req, p);
    return;
  }
  if (
    typeof p.inquiry_id === 'string' &&
    p.inquiry_id.trim().length > 0 &&
    p.bead_id === undefined
  ) {
    await resolveSessionInquiryInSession(ws, req, p);
    return;
  }
  if (typeof p.bead_id !== 'string' || p.bead_id.trim().length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  if (getWorkerRuntime().humanWaitStore.blocks(key, p.bead_id)) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'human_wait_active',
          '이 이슈의 사람 답 보류를 먼저 풀어 주세요.'
        )
      )
    );
    return;
  }
  const current = /** @type {any} */ (queueStore().snapshot(key));
  if (revisionOf(p) !== current.revision) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          launched: false,
          conflict: true,
          session: null,
          reason: null,
          mode: null,
          fallback_reason: null,
          command: null,
          bridge_active: false,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  // A live conversation of any kind already answers this click (UI-9w5l
  // §3.5): bring its own window forward and launch nothing. No record or wait
  // state changes, so the reply carries the same queue and nothing fans out.
  // A record whose window is gone falls through to the row choice below.
  const review = manualReviewGate(
    p,
    key,
    req.type,
    () => queueStore().snapshot(key).revision,
    () => kvGetJsonAtRoot(key, SESSION_DEFAULTS_KV_KEY)
  );
  let live_window = null;
  const latest_attempt = Object.values(current.attempts || {})
    .reverse()
    .find(
      (record) =>
        record.bead_id === p.bead_id && isImplementationAttempt(record)
    );
  if (
    p.attempt_id !== undefined &&
    p.attempt_id !== latest_attempt?.attempt_id
  ) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          launched: false,
          conflict: true,
          session: 'not_launched',
          reason: 'selection_changed',
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  const return_kind = attemptReturnKind(key, current, latest_attempt);
  const lane = current.interactive_sessions?.[p.bead_id + ':session_lane'];
  const retained = latest_attempt?.continuity?.phase === 'conversation';
  const kind = retained ? 'session_lane' : 'inquiry';
  const original = current.interactive_sessions?.[p.bead_id + ':' + kind];
  const restored =
    !retained && original?.settled_at === null && isPlainRestore(original);
  const focus_attempt = restored
    ? matchesFocus(p, 'inquiry', original)
    : return_kind === 'focus' && matchesFocus(p, 'session_lane', lane);
  const reenter =
    retained ||
    (original &&
      original.settled_at === null &&
      (original.conversation?.reentry ||
        original.conversation?.result?.kind === 'hold'));
  try {
    if (reenter) {
      if (
        original?.attempt_id &&
        original.attempt_id === latest_attempt?.attempt_id &&
        matchesFocus(p, kind, original)
      ) {
        live_window = await reenterWorkerConversation(key, {
          bead_id: p.bead_id,
          attempt_id: original.attempt_id,
          kind,
          revision: current.revision,
          launched_at: original.launched_at,
          beforeFocus: (pane) => review(null, 'conversation', pane)
        }).catch((error) => {
          if (error instanceof SessionReviewReply) {
            throw error;
          }
          return null;
        });
      }
      if (!live_window) {
        ws.send(
          JSON.stringify(
            makeOk(req, {
              bead_id: p.bead_id,
              launched: false,
              conflict: false,
              session: 'not_launched',
              reason: 'window_unavailable',
              message: '원래 창과 실행을 확인한 뒤 다시 열어 주세요.',
              queue: decorateQueue(key, queueStore().snapshot(key))
            })
          )
        );
        return;
      }
    } else if (focus_attempt) {
      live_window = await besideHaltActions(key, p.bead_id, async () => {
        const bound = restored ? original : lane;
        if (
          !latest_attempt ||
          latest_attempt.repo !== key ||
          beadHoldsHandoffReservation(
            current.interactive_sessions,
            p.bead_id
          ) ||
          (bound?.settled_at === null &&
            (bound.state !== 'live' ||
              bound.attempt_id !== latest_attempt.attempt_id ||
              bound.session_id !== latest_attempt.session_id ||
              bound.provider !== latest_attempt.runner))
        ) {
          return null;
        }
        return focusAttemptWindow(
          getWorkerRuntime().interactiveLauncher,
          latest_attempt,
          async (pane) => {
            await review(null, 'conversation', pane);
            if (queueStore().snapshot(key).revision !== current.revision) {
              throw new Error('record_changed');
            }
          },
          restored ? (original.pane_id ?? '') : null
        );
      }).catch((err) => {
        if (err instanceof SessionReviewReply) {
          throw err;
        }
        return null;
      });
      if (!live_window) {
        ws.send(
          JSON.stringify(
            makeOk(req, {
              bead_id: p.bead_id,
              launched: false,
              session: 'not_launched',
              reason: 'window_unavailable',
              queue: decorateQueue(key, queueStore().snapshot(key))
            })
          )
        );
        return;
      }
    } else if (p.precheck === true) {
      for (const [kind, marker] of Object.entries(CONVERSATION_PANE_MARKERS)) {
        const record =
          current.interactive_sessions?.[`${p.bead_id}:${kind}`] ||
          (kind === 'resolve' ? sharedWindow(current, p.bead_id) : null);
        if (
          (kind === 'session_lane' && record?.attempt_id) ||
          !matchesFocus(p, kind, record) ||
          !record ||
          record.state !== 'live' ||
          typeof record.settled_at === 'number'
        ) {
          continue;
        }
        const listed =
          await getWorkerRuntime().interactiveLauncher.listPanes(marker);
        if (!listed.ok) {
          throw new SessionReviewReply({
            review_error: '기존 세션을 확인하지 못했습니다.'
          });
        }
        const live_pane = listed.rows.find(
          (pane) => pane.key === windowKey(record) && pane.dead === '0'
        );
        if (live_pane) {
          await review(null, 'conversation', live_pane.pane);
        }
      }
    } else {
      live_window = await focusLiveConversation(
        current,
        p.bead_id,
        p,
        Object.hasOwn(p, 'review_target')
          ? (pane_id) => review(null, 'conversation', pane_id)
          : undefined
      );
    }
  } catch (error) {
    if (!(error instanceof SessionReviewReply)) {
      throw error;
    }
    ws.send(JSON.stringify(makeOk(req, { launched: false, ...error.payload })));
    return;
  }
  if (live_window !== null) {
    if (focus_attempt) {
      recordUserAction(key, p.bead_id, 'resolve_in_session', '[이어하기] 클릭');
    }
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          launched: false,
          conflict: false,
          session: 'already_running',
          reason: null,
          mode: null,
          fallback_reason: null,
          command: null,
          bridge_active: false,
          placement: live_window.placement ?? null,
          tmux_session: live_window.tmux_session ?? null,
          tmux_window: live_window.tmux_window ?? null,
          row: 'conversation',
          queue: decorateQueue(
            key,
            reenter ? queueStore().snapshot(key) : current
          )
        })
      )
    );
    return;
  }
  if (p.focus_only !== undefined) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          launched: false,
          session: 'not_launched',
          reason: 'window_unavailable',
          message: '기존 대화 창을 확인하지 못했습니다.'
        })
      )
    );
    return;
  }
  // The click's own precondition, re-read server-side: the button is only drawn
  // on a failure row, but a row can settle between render and click and a
  // session that cannot state what it is for is worse than a refusal.
  const recovery =
    latest_attempt?.status === 'waiting'
      ? latest_attempt.cause_detail?.recovery
      : null;
  // 외부 작업 완료 (UI-18a5 §3.1): the same session-owned `completing` row
  // `wait-judgment` projects the click on.
  /** @type {any} */
  let completing = null;
  // 바로 실행 미해결 (UI-9w5l §3.4): a hold/detached row whose takeover marker
  // outlived the settle window, read by the same predicate the judgment uses.
  /** @type {Record<string, any>|undefined} */
  let takeover_job;
  let external_wait = false;
  if (!recovery) {
    try {
      const found = getWorkerRuntime().externalWaitStore?.findByBead(
        key,
        p.bead_id
      );
      external_wait = !!found;
      completing =
        found?.stage === 'completing' && found.owner.kind === 'session'
          ? found
          : null;
      takeover_job = unresolvedTakeoverJob(found, Date.now());
    } catch (err) {
      external_wait = true;
      log('external wait read failed for %s/%s: %o', key, p.bead_id, err);
    }
  }
  // Operation recovery uses the failure context even when its attempt failed.
  const failure = recovery
    ? {
        failure_class: '확인 필요',
        reason: recovery.reason,
        stage: null,
        detail: null
      }
    : takeover_job
      ? {
          failure_class: '확인 필요',
          reason: 'takeover_unresolved',
          stage: null,
          detail: takeoverDetail(takeover_job),
          takeover: {
            job_id: String(takeover_job.job_id),
            ssh_host: String(takeover_job.ssh_host),
            requested_at: takeover_job.takeover?.requested_at ?? null
          }
        }
      : completing
        ? null
        : resolveFailureContext(
            current,
            p.bead_id,
            getWorkerRuntime().prObservations.get(key, p.bead_id)?.foreign ??
              null,
            key
          );
  // 일시정지 (UI-6kj0 §3.1): a person's own pause with nothing else in front
  // of it — the last row, so a failed discard on the same tile wins. The same
  // shared predicate draws the card's button (`tileResolveFields`).
  const paused =
    failure === null &&
    completing === null &&
    isUserPausedAttempt(latest_attempt)
      ? latest_attempt
      : null;
  // A handoff reservation of any kind is an operation in progress for this
  // Bead (UI-18a5 §3.4): only the pass that settles it may end it.
  const restore =
    return_kind === 'restore' && !external_wait && failure === null && !paused;
  const refusal =
    recovery && latest_attempt?.resume_reserved
      ? 'resume_reserved'
      : failure === null && completing === null && paused === null && !restore
        ? 'no_terminal_failure'
        : beadHoldsHandoffReservation(current.interactive_sessions, p.bead_id)
          ? 'handoff_pending'
          : null;
  if (refusal !== null) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          launched: false,
          conflict: false,
          session: 'not_launched',
          reason: refusal,
          mode: null,
          fallback_reason: null,
          command: null,
          bridge_active: false,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  /** @type {any} */
  let result;
  // Row order mirrors `tileResolveFields`: recovery, takeover, 외부 작업
  // 완료, then a failure or the park, and last a person's own pause.
  /** @type {'stop'|'failure'|'external'|'takeover'|'paused'|'restore'} */
  const row = restore
    ? 'restore'
    : recovery
      ? 'stop'
      : takeover_job
        ? 'takeover'
        : completing
          ? 'external'
          : paused
            ? 'paused'
            : failure?.failure_class === '파킹'
              ? 'stop'
              : 'failure';
  // A newer session owns the Bead its failed attempt sits on (UI-68r5 §3.4):
  // no failure conversation is opened on that failure, whatever a stale screen
  // drew. Only the failure row is judged — a successor session's own 외부
  // 작업 완료 row keeps its click and its own resume checks.
  /** @type {string|null} */
  let owner_refusal = null;
  if (row === 'failure' || row === 'restore') {
    try {
      owner_refusal = await workerSessionOwnerRefusal(key, p.bead_id);
    } catch (err) {
      log('session owner check failed for %s/%s: %o', key, p.bead_id, err);
      owner_refusal = 'session_owner_unobservable';
    }
  }
  if (owner_refusal !== null) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          launched: false,
          conflict: false,
          session: 'not_launched',
          reason: owner_refusal,
          mode: null,
          fallback_reason: null,
          command: null,
          bridge_active: false,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  try {
    if (row === 'external') {
      await review(null, row);
      const resumed = /** @type {any} */ (
        await getWorkerRuntime().externalWait.resume(
          key,
          completing.wait_id,
          'session'
        )
      );
      result =
        resumed && resumed.ok === true
          ? {
              ...resumed,
              launched: resumed.session === 'launched',
              mode: 'session',
              source: 'session_ref',
              fallback_reason: null,
              session_id: null,
              runner: 'claude'
            }
          : {
              launched: false,
              session: 'not_launched',
              reason: resumed?.error || resumed?.reason || 'error',
              mode: 'session',
              fallback_reason: null,
              command: null,
              bridge_active: false
            };
    } else if (row === 'restore') {
      result = await besideHaltActions(key, p.bead_id, () =>
        getWorkerRuntime().directionInquiry.restoreForClick(
          key,
          latest_attempt,
          () => {
            const fresh = queueStore().snapshot(key, { strict: true });
            if (
              fresh.revision !== current.revision ||
              getWorkerRuntime().humanWaitStore.blocks(key, p.bead_id) ||
              attemptReturnKind(
                key,
                fresh,
                fresh.attempts[latest_attempt.attempt_id]
              ) !== 'restore'
            ) {
              throw new Error('record_changed');
            }
          },
          review
        )
      );
    } else if (row === 'stop') {
      result = await besideHaltActions(key, p.bead_id, () =>
        getWorkerRuntime().directionInquiry.launchForClick(
          stoppedConversation(key, p.bead_id, latest_attempt),
          review
        )
      );
    } else if (row === 'paused') {
      // The same inquiry launcher and click placement as a park (UI-6kj0
      // §3.3); only the stop reason differs.
      result = await getWorkerRuntime().directionInquiry.launchForClick(
        {
          workspace: key,
          bead_id: p.bead_id,
          attempt_id: String(paused.attempt_id ?? ''),
          repo:
            typeof paused.repo === 'string' && paused.repo.length > 0
              ? paused.repo
              : key,
          awaiting_user: null,
          paused: true
        },
        review
      );
    } else {
      // The hold a verify-hold conversation is judged against (UI-nqbx §4.2);
      // absent for every other failure row.
      const verify_hold =
        !recovery && !takeover_job && completing === null
          ? verifyHoldOf(current, p.bead_id)
          : null;
      result = await besideHaltActions(key, p.bead_id, () =>
        getWorkerRuntime().resolveSession.resolve(
          {
            workspace: key,
            repo: workerRepoId(key) || key,
            bead_id: p.bead_id,
            failure: /** @type {any} */ (failure),
            attempt: latest_attempt,
            ...(verify_hold ? { verify_hold } : {})
          },
          review
        )
      );
    }
  } catch (err) {
    if (err instanceof SessionReviewReply) {
      ws.send(JSON.stringify(makeOk(req, { launched: false, ...err.payload })));
      return;
    }
    log('resolve-in-session failed for %s/%s: %o', key, p.bead_id, err);
    result = {
      launched: false,
      session: 'not_launched',
      reason: 'error',
      mode: null,
      fallback_reason: null,
      command: null,
      bridge_active: false
    };
  }
  if (p.precheck === true) {
    ws.send(JSON.stringify(makeOk(req, { ...result, launched: false, row })));
    return;
  }
  recordUserAction(key, p.bead_id, 'resolve_in_session', '[이어하기] 클릭');
  const latest = /** @type {any} */ (queueStore().snapshot(key));
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        launched: result.launched === true,
        conflict: false,
        session: result.session || null,
        reason: result.reason || null,
        mode: result.mode || null,
        source: result.source || null,
        fallback_reason: result.fallback_reason || null,
        command: result.command || null,
        bridge_active: result.bridge_active === true,
        session_id: result.session_id || null,
        // The provider the window ACTUALLY runs (codex-orchestration-parity
        // §4.2). Reported from the result rather than from the current global
        // execution setting: a codex fork opened while the default reads
        // claude is the interesting case, not the one to paper over.
        runner: result.runner || null,
        // Which session the launcher chose (UI-a119 §3.3): the toast says
        // whether the window is the user's current one or the inquiry fallback.
        placement: result.placement || null,
        tmux_session: result.tmux_session || null,
        tmux_window: result.tmux_window || null,
        // Which row's launcher the click reached (UI-18a5 §3.2), and for an
        // 외부 작업 완료 refusal the resume command the toast copies.
        row,
        ...(row === 'external'
          ? { owner_tmux: result.owner_tmux || null }
          : {}),
        failure_class: restore
          ? null
          : failure
            ? failure.failure_class
            : paused
              ? '일시정지'
              : '외부 작업 완료',
        queue: decorateQueue(key, latest)
      })
    )
  );
  fanout(key, latest);
}

/**
 * The pane marker of each interactive conversation kind (UI-9w5l §3.5). The
 * session-lane window (UI-lbm5 §4.6) answers the same click: its
 * `[세션에서 이어가기]` brings the running window forward.
 *
 * @type {Readonly<Record<import('../worker/queue-store.js').InteractiveSession['kind'], string>>}
 */
const CONVERSATION_PANE_MARKERS = Object.freeze({
  inquiry: INQUIRY_PANE_MARKER,
  resolve: RESOLVE_PANE_MARKER,
  external_resume: EXTERNAL_RESUME_PANE_MARKER,
  session_lane: SESSION_LANE_PANE_MARKER,
  spec_authoring: SPEC_AUTHORING_PANE_MARKER
});

/**
 * Open a fresh spec conversation, independent of attempt history.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerSpecAuthoringSession(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (typeof p.bead_id !== 'string' || p.bead_id.trim().length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const current = queueStore().snapshot(key);
  if (revisionOf(p) !== current.revision) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          launched: false,
          conflict: true,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  const runtime = getWorkerRuntime();
  const authoring = createSpecAuthoring({
    store: queueStore(),
    launcher: runtime.interactiveLauncher,
    readHumanWaits: runtime.humanWaitStore.list,
    currentRunner: (root, issue) => {
      const resolved = runtime.execPresetCoordinator.resolveForDispatch(
        root,
        issue
      );
      return resolved.ok ? resolved.exec.runner : null;
    }
  });
  let result;
  try {
    result = await authoring.launchForClick({
      workspace: key,
      bead_id: p.bead_id,
      review: manualReviewGate(
        p,
        key,
        req.type,
        () => queueStore().snapshot(key).revision,
        () => kvGetJsonAtRoot(key, SESSION_DEFAULTS_KV_KEY)
      )
    });
  } catch (error) {
    if (!(error instanceof SessionReviewReply)) {
      throw error;
    }
    ws.send(JSON.stringify(makeOk(req, { launched: false, ...error.payload })));
    return;
  }
  const latest = queueStore().snapshot(key);
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        conflict: false,
        ...result,
        queue: decorateQueue(key, latest)
      })
    )
  );
  if (result.launched) {
    fanout(key, latest);
  }
}

/**
 * Bead keys and session ids with a direct action under way. Memory
 * only: a restart forgets it, as the spec's `in_flight` contract says.
 *
 * @type {Set<string>}
 */
const SESSION_FINISH_IN_FLIGHT = new Set();

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerSessionContinue(ws, req) {
  await handleDirectSession(ws, req, 'continue');
}

/**
 * Send the finish directive to a direct session tile's own session (UI-lxxf).
 * Reads the Bead and the queue, calls the session hub once, and writes neither.
 * A successful send is remembered in process memory and re-pushed so every
 * device draws the tile as `마무리 중` (UI-wjrm).
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerSessionFinish(ws, req) {
  await handleDirectSession(ws, req, 'finish');
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {'continue'|'finish'} operation
 */
async function handleDirectSession(ws, req, operation) {
  const p = /** @type {any} */ (req.payload || {});
  const socket = /** @type {any} */ (ws);
  if (
    socket.read_only === true ||
    socket.can_write === false ||
    p.read_only === true ||
    p.can_write === false
  ) {
    ws.send(JSON.stringify(makeError(req, 'read_only', 'read only')));
    return;
  }
  if (typeof p.bead_id !== 'string' || p.bead_id.trim().length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload requires { bead_id: string }')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const request = {
    root_dir: key,
    bead_id: p.bead_id,
    request_id: p.request_id,
    session: p.session
  };
  if (operation === 'continue') {
    const result = await createSessionContinue(sessionDependencies(ws))(
      request
    );
    ws.send(JSON.stringify(makeOk(req, result)));
    return;
  }
  const result = await createSessionFinish(sessionDependencies(ws))(request);
  if (result.sent === true) {
    SESSION_FINISH_SENT.remember(key, p.bead_id, new Date().toISOString());
  }
  ws.send(JSON.stringify(makeOk(req, result)));
  if (result.sent === true) {
    fanout(key, queueStore().snapshot(key));
  }
}

/**
 * @param {WebSocket} ws
 * @returns {import('./worker-handlers.session-finish.js').SessionFinishDeps}
 */
function sessionDependencies(ws) {
  return {
    in_flight: SESSION_FINISH_IN_FLIGHT,
    readBead: async (root_dir, bead_id) => {
      /** @type {any} */
      let shown;
      try {
        shown = await runBdJsonProjectedInWorkspace(
          ws,
          'show',
          ['show', bead_id, '--json'],
          { cwd: root_dir, expected_id: bead_id }
        );
      } catch (err) {
        log('session finish read threw for %s: %o', bead_id, err);
        return null;
      }
      return shown.ok === true && shown.data && typeof shown.data === 'object'
        ? shown.data
        : null;
    },
    snapshot: (root_dir) => {
      const raw = queueStore().snapshot(root_dir, { strict: true });
      const queue = withExternalPrWait(root_dir, raw);
      return {
        ...queue,
        session_handoffs: raw.session_handoffs,
        direct_prerequisites: raw.direct_prerequisites,
        session_ownership: sessionOwnershipFor(root_dir, queue)
      };
    },
    // Ownership reads the untrimmed queue, never the display projection that
    // retention trims, and refuses an unreadable queue (UI-lxxf §3.4 step 3).
    ownership: (root_dir, bead_id) => {
      const store = queueStore();
      const raw = store.snapshot(root_dir, { strict: true });
      const transferred =
        typeof store.readAttemptsForBead === 'function'
          ? store.readAttemptsForBead(root_dir, bead_id)
          : [];
      return {
        attempts: [...Object.values(raw.attempts || {}), ...transferred],
        interactive_sessions: raw.interactive_sessions || {}
      };
    },
    runHub: runSessionHub,
    repositoryRoot,
    realpath: realpathOf
  };
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleSessionWorkerHandoff(ws, req) {
  const bead_id = /** @type {any} */ (req.payload)?.bead_id;
  if (
    typeof bead_id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bead_id)
  ) {
    ws.send(JSON.stringify(makeError(req, 'bad_request', 'invalid bead_id')));
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const { locks, humanWaitStore, queueStore: store } = getWorkerRuntime();
  const manager = createWorktreeManager({ locks });
  const bd = createBdMetadata({ cwd: key });
  const liveness = createOwnerLiveness({
    fs: nodeFs,
    run: (args, opts) => runShell(args[0], args.slice(1), opts),
    sessionsDir: path.join(os.homedir(), '.claude', 'sessions'),
    log
  });
  const handoff = createSessionHandoff({
    ...sessionDependencies(ws),
    store,
    locks,
    blocked: () => humanWaitStore.blocks(key, bead_id),
    liveness: async (id) => (await liveness('claude', id)).state,
    shared: async (id) => {
      const result = await runBdJsonProjectedInWorkspace(
        ws,
        'list',
        [
          'list',
          '--status',
          'in_progress',
          '--limit',
          '0',
          '--tree=false',
          '--json'
        ],
        { cwd: key }
      );
      if (!result.ok || !Array.isArray(result.data)) {
        throw new Error('worktree_unverified');
      }
      return result.data.some((row) => {
        const current = parseSessionRef(row.metadata?.session_ref).at(-1);
        return (
          row.id !== bead_id &&
          current?.provider === 'claude' &&
          current.session_id.slice(0, 8) === id.slice(0, 8)
        );
      });
    },
    resolveBase: async () => {
      const context = workerAnalysisContext(key);
      const base = await context?.resolveBase();
      if (!context || !base?.ok || !base.base_oid) {
        throw new Error('base_unresolved');
      }
      return { repo: context.repo, base: base.base_oid };
    },
    worktree: manager.sessionWorktree,
    setReceipt: (receipt) =>
      bd.setMetadata(bead_id, 'quick_fix_review', receipt),
    open: () => bd.setStatus(bead_id, 'open'),
    place: (input) => {
      const recommendation = recommendPlacement(key, [bead_id]);
      const body = /** @type {any} */ (
        'request' in recommendation ? recommendation.request?.body : null
      );
      const index =
        body?.steps?.find((/** @type {any} */ item) => item.bead_id === bead_id)
          ?.index ?? body?.index;
      return placeBeadInQueue(key, {
        ...input,
        lane: body?.lane,
        index,
        request_origin: { source: 'ui_placement' }
      });
    }
  });
  const before = store.snapshot(key).revision;
  const result = await handoff({ root_dir: key, bead_id });
  ws.send(JSON.stringify(makeOk(req, result)));
  const after = store.snapshot(key);
  if (before !== after.revision) {
    triggerMutationRefreshOnce(ws);
    fanout(key, after);
  }
}

/**
 * @param {any} payload
 * @param {string} kind
 * @param {any} record
 */
function matchesFocus(payload, kind, record) {
  return (
    payload.focus_only === undefined ||
    (payload.focus_only === kind &&
      record?.launched_at === payload.focus_started &&
      isResolveWindow(record))
  );
}

/**
 * Focus the window of the Bead's live conversation, whatever its kind, the
 * way a click focuses one (`placement: 'user'`). Null when no live record
 * has a live window or tmux cannot be read — the click then takes the row
 * path. Nothing is written.
 *
 * @param {any} queue - The queue snapshot the click was validated against.
 * @param {string} bead_id - A Bead id, or a repo-operation row key
 * (`repo-op:<operation_id>`) whose records are keyed the same way.
 * @param {any} payload
 * @param {(pane_id:string|null) => Promise<unknown>} [beforeFocus] - Recheck the observed target before focusing it.
 * @returns {Promise<{ placement?: string|null, tmux_session?: string|null, tmux_window?: string|null }|null>}
 */
async function focusLiveConversation(queue, bead_id, payload, beforeFocus) {
  for (const [kind, marker] of Object.entries(CONVERSATION_PANE_MARKERS)) {
    const record =
      queue.interactive_sessions?.[`${bead_id}:${kind}`] ||
      (kind === 'resolve' ? sharedWindow(queue, bead_id) : null);
    if (
      // An attempt-backed lane must pass the stronger identity checks above.
      (kind === 'session_lane' && record?.attempt_id) ||
      !matchesFocus(payload, kind, record) ||
      !record ||
      record.state !== 'live' ||
      typeof record.settled_at === 'number'
    ) {
      continue;
    }
    try {
      const focused = await getWorkerRuntime().interactiveLauncher.focusRunning(
        {
          marker,
          key: windowKey(record),
          tmux_session: record.tmux_session,
          window_name: record.tmux_window,
          placement: 'user'
        },
        beforeFocus
      );
      if (focused.ok && focused.outcome?.session === 'already_running') {
        return focused.outcome;
      }
    } catch (err) {
      if (err instanceof SessionReviewReply) {
        throw err;
      }
      log('conversation focus failed for %s/%s: %o', bead_id, kind, err);
    }
  }
  return null;
}

/**
 * The `진단` of an unresolved takeover's resolve session: the job, its ssh
 * host and the request time (UI-9w5l §3.4).
 *
 * @param {Record<string, any>} job
 * @returns {string}
 */
function takeoverDetail(job) {
  return [
    `Slurm job ${job.job_id}`,
    `ssh ${job.ssh_host}`,
    `바로 실행 요청 ${job.takeover?.requested_at ?? '미상'}`
  ].join(' · ');
}

/**
 * The `worker-resolve-in-session` branch of a repo-operation row (UI-jbl1
 * §3.3): `{ operation_id, expected_revision }` opens the Bead-less manual
 * deploy failure conversation. Nothing here reads a Bead — the row has none —
 * and the session is always fresh in the repository root. Same skeleton as
 * the Bead branch: the revision is checked first, and the precondition is
 * re-read server-side.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {any} p
 */
async function resolveRepoOperationInSession(ws, req, p) {
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const operation_id = String(p.operation_id);
  const row_key = repoOperationRowKey(operation_id);
  const current = /** @type {any} */ (queueStore().snapshot(key));
  const operation = current.repo_operations?.[operation_id];
  const diagnosis = deploymentDiagnosisContext(current, operation_id);
  /**
   * @param {Record<string, unknown>} body
   * @param {any} queue
   */
  const reply = (body, queue) =>
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: null,
          operation_id,
          row: 'failure',
          failure_class:
            diagnosis?.failure_class ??
            (operation?.kind === 'verify'
              ? '수동 검증 실패'
              : '수동 배포 실패'),
          ...body,
          queue: decorateQueue(key, queue)
        })
      )
    );
  if (revisionOf(p) !== current.revision) {
    reply(
      {
        launched: false,
        conflict: true,
        session: null,
        reason: null,
        mode: null,
        fallback_reason: null,
        command: null,
        bridge_active: false
      },
      current
    );
    return;
  }
  const repo = workerRepoId(key) ?? key;
  if (
    (diagnosis || p.target_sha !== undefined || p.attempt_id !== undefined) &&
    (!diagnosis ||
      operation.repo_id !== repo ||
      p.repo_id !== repo ||
      operation.target_sha !== p.target_sha ||
      operation.attempt_id !== p.attempt_id)
  ) {
    reply(
      {
        launched: false,
        session: 'not_launched',
        reason: 'deployment_confirmation_stale'
      },
      current
    );
    return;
  }
  // The row's live conversation answers the click the way a Bead's does
  // (UI-9w5l §3.5): its window comes forward, nothing launches or changes.
  const live_window = await focusLiveConversation(current, row_key, p);
  if (live_window !== null) {
    reply(
      {
        launched: false,
        conflict: false,
        session: 'already_running',
        reason: null,
        mode: null,
        fallback_reason: null,
        command: null,
        bridge_active: false,
        placement: live_window.placement ?? null,
        tmux_session: live_window.tmux_session ?? null,
        tmux_window: live_window.tmux_window ?? null,
        row: 'conversation'
      },
      current
    );
    return;
  }
  if (p.focus_only !== undefined) {
    reply(
      {
        launched: false,
        session: 'not_launched',
        reason: 'window_unavailable'
      },
      current
    );
    return;
  }
  const failure =
    diagnosis ?? repoOperationFailureContext(current, operation_id);
  const refusal =
    failure === null
      ? 'no_terminal_failure'
      : beadHoldsHandoffReservation(current.interactive_sessions, row_key)
        ? 'handoff_pending'
        : null;
  if (refusal !== null || failure === null) {
    reply(
      {
        launched: false,
        conflict: false,
        session: 'not_launched',
        reason: refusal,
        mode: null,
        fallback_reason: null,
        command: null,
        bridge_active: false
      },
      current
    );
    return;
  }
  /** @type {any} */
  let result;
  try {
    result = await getWorkerRuntime().resolveSession.resolveRepoOperation({
      workspace: key,
      repo,
      operation_id,
      failure
    });
  } catch (err) {
    log('repo-op resolve-in-session failed for %s/%s: %o', key, row_key, err);
    result = {
      launched: false,
      session: 'not_launched',
      reason: 'error',
      mode: null,
      fallback_reason: null,
      command: null,
      bridge_active: false
    };
  }
  const latest = /** @type {any} */ (queueStore().snapshot(key));
  reply(
    {
      launched: result.launched === true,
      conflict: false,
      session: result.session || null,
      reason: result.reason || null,
      mode: result.mode || null,
      source: result.source || null,
      fallback_reason: result.fallback_reason || null,
      command: result.command || null,
      bridge_active: result.bridge_active === true,
      session_id: result.session_id || null,
      runner: result.runner || null,
      placement: result.placement || null,
      tmux_session: result.tmux_session || null,
      tmux_window: result.tmux_window || null
    },
    latest
  );
  fanout(key, latest);
}

/**
 * The `worker-resolve-in-session` branch of a session-inquiry row (UI-gske
 * §3.3): `{ inquiry_id, expected_revision }` reopens the row's registered
 * session. Same skeleton as the repo-operation branch — the revision is
 * checked first and the row's live conversation window answers before
 * anything else — then the attachment judges the registered session: alive
 * is brought forward or named, unverified is refused, dead is resumed with
 * `--resume`. A closed row draws no button and is refused here too.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {any} p
 */
async function resolveSessionInquiryInSession(ws, req, p) {
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const inquiry_id = String(p.inquiry_id);
  const row_key = sessionInquiryRowKey(inquiry_id);
  const current = /** @type {any} */ (queueStore().snapshot(key));
  /**
   * @param {Record<string, unknown>} body
   * @param {any} queue
   */
  const reply = (body, queue) =>
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: null,
          inquiry_id,
          row: 'session_inquiry',
          fallback_reason: null,
          ...body,
          queue: decorateQueue(key, queue)
        })
      )
    );
  /**
   * @param {string} reason
   * @param {any} queue
   */
  const refuse = (reason, queue) =>
    reply(
      {
        launched: false,
        conflict: false,
        session: 'not_launched',
        reason,
        mode: null,
        command: null,
        bridge_active: false
      },
      queue
    );
  if (revisionOf(p) !== current.revision) {
    reply(
      {
        launched: false,
        conflict: true,
        session: null,
        reason: null,
        mode: null,
        command: null,
        bridge_active: false
      },
      current
    );
    return;
  }
  if (!isOpenInquiry(current.session_inquiries?.[inquiry_id])) {
    refuse(
      current.session_inquiries?.[inquiry_id]
        ? 'inquiry_closed'
        : 'unknown_inquiry',
      current
    );
    return;
  }
  // The row's one conversation answers the click (UI-9w5l §3.5): its window
  // comes forward, nothing launches or changes.
  const live_window = await focusLiveConversation(current, row_key, p);
  if (live_window !== null) {
    reply(
      {
        launched: false,
        conflict: false,
        session: 'already_running',
        reason: null,
        mode: null,
        command: null,
        bridge_active: false,
        placement: live_window.placement ?? null,
        tmux_session: live_window.tmux_session ?? null,
        tmux_window: live_window.tmux_window ?? null,
        row: 'conversation'
      },
      current
    );
    return;
  }
  if (p.focus_only !== undefined) {
    refuse('window_unavailable', current);
    return;
  }
  /** @type {any} */
  let result;
  try {
    result = await clickWorkerSessionInquiry(key, inquiry_id);
  } catch (err) {
    log('session-inquiry resume failed for %s/%s: %o', key, row_key, err);
    result = { launched: false, session: 'not_launched', reason: 'error' };
  }
  if (result === null) {
    refuse('no_attachment', current);
    return;
  }
  const latest = /** @type {any} */ (queueStore().snapshot(key));
  reply(
    {
      launched: result.launched === true,
      conflict: false,
      session: result.session || null,
      reason: result.reason || null,
      message: result.message || null,
      mode: result.mode || null,
      command: result.command || null,
      bridge_active: result.bridge_active === true,
      session_id: result.session_id || null,
      runner: result.runner || null,
      placement: result.placement || null,
      tmux_session: result.tmux_session || null,
      tmux_window: result.tmux_window || null
    },
    latest
  );
  fanout(key, latest);
}

/**
 * Handle `worker-conversation-handoff`. Payload:
 * `{ bead_id, attempt_id, expected_revision }`; `attempt_id` is explicitly
 * null for a conversation record without one (외부 작업 완료, UI-3713 §3.3).
 *
 * [워커로 이어가기] (UI-nuwy §3.6): the person ended a conversation stop
 * without a result line and hands it back to the Worker. Same skeleton as
 * {@link handleWorkerResolveInSession}: the queue revision is checked BEFORE
 * anything else, so a stale click has no action-side effects. The scheduler
 * owns the judgment — a live conversation waiting for its answer gets a
 * `button` handoff reservation and its window closed; one whose window already
 * vanished continues directly; anything else is refused with a reason.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleWorkerConversationHandoff(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  if (
    typeof p.bead_id !== 'string' ||
    p.bead_id.trim().length === 0 ||
    (p.attempt_id !== null &&
      (typeof p.attempt_id !== 'string' || p.attempt_id.trim().length === 0))
  ) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload requires { bead_id: string, attempt_id: string|null }'
        )
      )
    );
    return;
  }
  /** @type {string|null} */
  const attempt_id = typeof p.attempt_id === 'string' ? p.attempt_id : null;
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const current = /** @type {any} */ (queueStore().snapshot(key));
  if (revisionOf(p) !== current.revision) {
    ws.send(
      JSON.stringify(
        makeOk(req, {
          bead_id: p.bead_id,
          attempt_id,
          resumed: false,
          pending: false,
          conflict: true,
          reason: null,
          queue: decorateQueue(key, current)
        })
      )
    );
    return;
  }
  /** @type {{ ok: boolean, reason: string|null, pending?: boolean }} */
  let result = { ok: false, reason: 'no_attachment' };
  try {
    const attempt = attempt_id && current.attempts?.[attempt_id];
    const inquiry = current.interactive_sessions?.[p.bead_id + ':inquiry'];
    result =
      (attempt?.continuity?.phase === 'conversation' &&
        (attempt.continuity.question ||
          ['hold', 'awaiting_answer'].includes(
            attempt.continuity.disposition
          ))) ||
      (inquiry?.conversation?.reentry && inquiry.settled_at === null)
        ? { ok: false, reason: 'not_awaiting_answer' }
        : await conversationHandoffWorker(key, {
            bead_id: p.bead_id,
            attempt_id
          });
  } catch (err) {
    log('conversation handoff failed for %s/%s: %o', key, p.bead_id, err);
    result = { ok: false, reason: 'error' };
  }
  recordUserAction(
    key,
    p.bead_id,
    'conversation_handoff',
    '[Worker에 작업 재개 요청] 클릭'
  );
  const latest = /** @type {any} */ (queueStore().snapshot(key));
  ws.send(
    JSON.stringify(
      makeOk(req, {
        bead_id: p.bead_id,
        attempt_id,
        resumed: result.ok === true,
        pending: result.pending === true,
        conflict: false,
        reason: result.ok ? null : result.reason || null,
        queue: decorateQueue(key, latest)
      })
    )
  );
  fanout(key, latest);
}

/**
 * The in-flight `chip-session-toggle` per (workspace, issue): a second click
 * waits for the first to finish (UI-lbm5 §4.7, the ADR UI-rd2m rule).
 *
 * @type {Map<string, Promise<void>>}
 */
const session_toggle_chains = new Map();

/**
 * The `session-preferred` chip click (UI-lbm5 §4.7, UI-57us): `{ id,
 * root_dir? }` toggles that issue's `exec_lane` metadata between `worker` and
 * unset, then reads it back and answers the re-judged run lane (`execLaneOf`).
 * Unset is the default `session`, so a new issue follows the default with no
 * write. Clicks on one issue are applied in request order. A write failure or
 * a readback whose judged lane is not the intended one answers an error — the
 * client toasts it and the next snapshot is the truth. An issue without a
 * valid `session-preferred` attachment is refused: the key would be ignored.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleChipSessionToggle(ws, req) {
  const { id } = /** @type {any} */ (req.payload || {});
  if (typeof id !== 'string' || id.length === 0) {
    ws.send(
      JSON.stringify(makeError(req, 'bad_request', 'payload requires { id }'))
    );
    return;
  }
  const workspace_key = targetWorkspaceOf(ws, req.payload);
  if (workspace_key === null) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'bad_request',
          'payload.root_dir must be an absolute path in the available workspace list'
        )
      )
    );
    return;
  }
  const chain_key = `${workspace_key}\u0000${id}`;
  const previous = session_toggle_chains.get(chain_key) || Promise.resolve();
  const current = previous.then(() =>
    runChipSessionToggle(ws, req, id, workspace_key).catch((err) => {
      log('chip session toggle failed: %o', err);
      ws.send(
        JSON.stringify(
          makeError(
            req,
            'bd_update_failed',
            err instanceof Error ? err.message : String(err)
          )
        )
      );
    })
  );
  session_toggle_chains.set(chain_key, current);
  await current;
  if (session_toggle_chains.get(chain_key) === current) {
    session_toggle_chains.delete(chain_key);
  }
}

/**
 * Run ONE `exec_lane` transition: read the issue, flip the key, write one
 * `bd update`, read it back.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {string} id
 * @param {string} workspace_key
 */
async function runChipSessionToggle(ws, req, id, workspace_key) {
  const cwd = workspace_key;
  const current = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    { expected_id: id, cwd }
  );
  if (current.ok !== true) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_read_failed', current.error.message))
    );
    return;
  }
  const issue = /** @type {any} */ (current.data) || {};
  const metadata =
    issue.metadata && typeof issue.metadata === 'object' ? issue.metadata : {};
  if (sessionPreferredReason(issue.labels, metadata) === '') {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'not_session_preferred',
          'The issue carries no valid session-preferred attachment'
        )
      )
    );
    return;
  }
  const to_worker = metadata[EXEC_LANE_KEY] !== EXEC_LANE_WORKER;
  const updated = await runBdInWorkspace(
    ws,
    to_worker
      ? ['update', id, '--set-metadata', `${EXEC_LANE_KEY}=${EXEC_LANE_WORKER}`]
      : ['update', id, '--unset-metadata', EXEC_LANE_KEY],
    { cwd }
  );
  if (updated.code !== 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bd_update_failed', updated.stderr || 'bd update failed')
      )
    );
    return;
  }
  const shown = await runBdJsonProjectedInWorkspace(
    ws,
    'show',
    ['show', id, '--json'],
    { expected_id: id, cwd }
  );
  triggerMutationRefreshOnce(ws);
  if (shown.ok !== true) {
    ws.send(
      JSON.stringify(makeError(req, 'bd_readback_failed', shown.error.message))
    );
    return;
  }
  const read_issue = /** @type {any} */ (shown.data) || {};
  const read_metadata =
    read_issue.metadata && typeof read_issue.metadata === 'object'
      ? read_issue.metadata
      : {};
  const exec_lane = execLaneOf(read_issue.labels, read_metadata);
  if (exec_lane !== (to_worker ? 'worker' : 'session')) {
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'readback_mismatch',
          `exec_lane readback judges ${exec_lane} (stored ${String(read_metadata[EXEC_LANE_KEY] ?? 'unset')})`
        )
      )
    );
    return;
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        id,
        exec_lane,
        issue: shown.data
      })
    )
  );
}

/**
 * Handle `worker-queue-remove` for a single placement or confirmed waiting IDs.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleWorkerQueueRemove(ws, req) {
  const p = /** @type {any} */ (req.payload || {});
  const batch = p.bead_ids !== undefined;
  if (
    batch
      ? p.bead_id !== undefined ||
        !Array.isArray(p.bead_ids) ||
        !p.bead_ids.length ||
        p.bead_ids.some(
          (/** @type {unknown} */ id) => typeof id !== 'string' || !id.trim()
        )
      : typeof p.bead_id !== 'string'
  ) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'provide bead_id or nonempty bead_ids')
      )
    );
    return;
  }
  const key = mutationWorkspaceOf(ws, req);
  if (key === null) {
    return;
  }
  const result = removeBeadFromQueue(key, {
    expected_revision: revisionOf(p),
    ...(batch ? { bead_ids: p.bead_ids } : { bead_id: p.bead_id })
  });
  replyMutation(ws, req, key, result, false);
}
