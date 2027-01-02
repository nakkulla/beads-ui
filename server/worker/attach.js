/**
 * Live worker dispatch wiring (spec §5.1–§5.3) — the ONE production module that
 * turns the Phase 10 scheduler engine into a running auto-advance loop.
 *
 * Phase 10 shipped the scheduler + all its parts fully injectable and unit
 * tested, but nothing constructed them with REAL deps or drove `tick()`. This
 * module closes that seam:
 *
 *   - {@link createWorkerAttachment} builds a per-workspace scheduler wired to
 *     REAL deps — child_process spawn via `createRunner`, bd metadata + a bead
 *     snapshot reader over `server/bd.js`, the per-repo git worktree manager, the
 *     independent verifier, the shared session-log broker, the process-wide
 *     locks singleton, and the PID probe the scheduler's reconcile judges
 *     detached sessions with. EVERYTHING is injectable so tests pass fakes
 *     (never a real spawn).
 *
 * Registration model (chosen for consistency + test hermeticity): attachments
 * are created EAGERLY at server startup, one per active workspace, by
 * {@link initWorkerRuntime}. They are NEVER created lazily by a ws subscribe or
 * toggle, so a test that only exercises the ws handlers (and never calls
 * `initWorkerRuntime`) has no registered attachment and {@link tickWorkerQueue}
 * / {@link stopWorkerAttempt} are inert no-ops — no real bd/spawn is reachable.
 * A workspace registered after startup gets its worker loop on the next server
 * start (acceptable for the single-canonical-workspace deployment).
 *
 * @import { BeadSnapshot } from './scheduler.js'
 */
import { execFileSync, spawn } from 'node:child_process';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isImplementationAttempt,
  latestImplementationAttempts,
  sessionGuardedAttempt
} from '../../app/utils/active-attempts.js';
import { isGithubHold } from '../../app/utils/github-wait.js';
import {
  execLaneOf,
  workerLabels
} from '../../app/utils/worker-eligibility.js';
import {
  bdMutationEpoch,
  kvGetJson,
  runBdJsonProjected,
  runShell
} from '../bd.js';
import { codexCreditStore } from '../codex-credit-store.js';
import { getConfig } from '../config.js';
import { debug } from '../logging.js';
import { createPoller } from '../poller.js';
import {
  recentClaudeSwitch,
  subscribeAccountSwitched
} from '../routes/account-switch.js';
import {
  listAccounts as listClaudeAccounts,
  listAccountsFresh as listClaudeAccountsFresh,
  resolveCswapPath
} from '../routes/claude-usage.js';
import {
  listAccounts as listCodexAccounts,
  listAccountsFresh as listCodexAccountsFresh
} from '../routes/codex-usage.js';
import { resolveSpecId } from '../spec-id.js';
import { watchDb } from '../watcher.js';
import { parsePrNumber } from '../workflow-enrich.js';
import {
  peekWorkspaceSnapshot,
  requestWorkspaceSnapshot
} from '../workspace-snapshot-runtime.js';
import { overlayExternalPrWait } from '../ws/external-pr-overlay.js';
import { runSessionHub } from '../ws/worker-handlers.session-finish.js';
import { createAccountCatalog } from './account-catalog.js';
import { validateAdmission } from './admission.js';
import { agyActiveAccount, confirmAgyModel } from './agy-active-account.js';
import { resolveDotfilesRoot, resolveWorkflowPython } from './attempt-facts.js';
import { queuedAuthoringVerification } from './authoring-placement.js';
import { createAutoAdvanceRestoreController } from './auto-advance-restore.js';
import { createAutoMerge } from './auto-merge.js';
import { createBaseSync } from './base-sync.js';
import { createBdMetadata } from './bd-metadata.js';
import { createBeadTimeline } from './bead-timeline.js';
import { sharedCommands } from './command-cpu.js';
import {
  createCleanupInterruptionAnnouncer,
  createCompletionActionDriver,
  createCompletionIntentCoordinator
} from './completion-intent.js';
import { exclusionHistory } from './deploy-exclusion.js';
import { difficultyBead } from './difficulty.js';
import { createDirectSessionNotices } from './direct-session-notices.js';
import { createDiscardCoordinator } from './discard-coordinator.js';
import { loadExecutionDefaults } from './execution-defaults.js';
import { createOwnerLiveness } from './external-wait/session-resume.js';
import { createForceHandler } from './force/handler.js';
import { unattendedSessions } from './force/request.js';
import { forceWindow } from './force/window.js';
import {
  applyForeignBlockerCleanup,
  cachedIssuePrefixFor,
  foreignBlockerStatusFor,
  prewarmIssuePrefix,
  queryDiscoveredFromDependents
} from './foreign-blocker-status.js';
import { createForeignHandoffAnnouncer } from './foreign-handoff.js';
import { isTransientGithubFailure } from './gh.js';
import { readPushLog } from './guard-hook.js';
import { createHaltGate } from './halt-actions-gate.js';
import { createHaltPorts } from './halt-actions-run.js';
import { createHistoryFeed } from './history-feed.js';
import {
  observationVerifyPolicy,
  observedHeadSha
} from './merge-candidates.js';
import {
  evaluateMergeGate,
  isPrHoldReason,
  mergeDecisionOf,
  observedReviewReceiptState
} from './merge-gate.js';
import { createMergeQueue } from './merge-queue.js';
import {
  createNoticeOwner,
  issueProgress,
  returnWindowOf
} from './notice-owner.js';
import {
  FOLLOWUP_LOOKUP_TIMEOUT_MS,
  createNotifier,
  notifyExternalWaitCompleted,
  notifyWaitReasons
} from './notify.js';
import { createPrActions } from './pr-actions.js';
import { createPrPoller, resolvePrRef } from './pr-poller.js';
import { resolutionStatus } from './pr-resolution.js';
import { createProcessController } from './process-controller.js';
import { checkProtectedPaths } from './protected-paths.js';
import { createProviderHealth } from './provider-health.js';
import { emitQueueChanged, onQueueChanged } from './queue-events.js';
import { activeDirectWait } from './queue-store.js';
import { createQuickfixLanding } from './quickfix-landing.js';
import {
  RECEIPT_METADATA_KEYS,
  checkReceipts,
  receiptDefaultsFrom,
  receiptProbeError
} from './receipt-check.js';
import {
  __resetRecordMigrationPendingForTest,
  createRecordRetention
} from './record-retention.js';
import { createRecoveryArchive } from './recovery-archive.js';
import { createRepoOperationArchive } from './repo-operation-archive.js';
import { createRepoOperationCoordinator } from './repo-operation-coordinator.js';
import { createRepoOperationMigration } from './repo-operation-migration.js';
import {
  effectiveVerifyPolicy,
  repoOpsDisplayFor,
  repoOpsVerifyReceiptState
} from './repo-ops-display.js';
import { windowKey } from './repo-resolution.js';
import { interactiveTmuxSessionName } from './resolve-session.js';
import { createRevertBuilder } from './revert-builder.js';
import {
  createReviewSession,
  isReviewAfterMergeReason
} from './review-session.js';
import { createReviseDisposition } from './revise-disposition.js';
import { createRunner } from './runner/index.js';
import { getWorkerRuntime } from './runtime.js';
import { createScheduler } from './scheduler.js';
import { createSessionInquiryRuntime } from './session-inquiry/service.js';
import { SESSION_LANE_KIND } from './session-lane.js';
import { createSessionMonitors } from './session-monitor.js';
import { sharedMarked } from './shared-design.js';
import { resolveSharedSpec, sharedFailure } from './shared-spec.js';
import { baseUnresolvedReason, resolveTargetBase } from './target-base.js';
import { replayUsage } from './usage-replay.js';
import { createLandingTurns } from './verification-turns.js';
import { runVerifyAtSha } from './verify-cmd.js';
import { createVerifier } from './verify.js';
import { judgeWaitReasons } from './wait-judgment.js';
import {
  createThreadQuestions,
  createWorkerDelivery
} from './worker-delivery.js';
import {
  onWorkspaceActivity,
  publishWorkspaceActivity
} from './workspace-activity.js';
import { createWorktreeManager } from './worktree.js';

const log = debug('worker:attach');

/** @typedef {{ root_dir: string, name: string, snapshot: any, snapshot_stale?: boolean }} WaitWorkspace */

/**
 * Project public job coordinates and observations without owner session data.
 *
 * @param {import('./external-wait/store.js').WaitRecord} record
 * @param {Pick<import('./queue-store.js').Queue, 'external_wait_feedback'|'conversation_refusals'|'interactive_sessions'>} [queue]
 * @param {unknown} [metadata]
 */
export function projectExternalWait(record, queue, metadata) {
  let stored = queue?.external_wait_feedback?.[record.wait_id];
  const current_ref =
    typeof metadata === 'object' &&
    metadata !== null &&
    'session_ref' in metadata
      ? metadata.session_ref
      : null;
  if (stored && metadata && stored.session_ref !== (current_ref ?? null)) {
    stored = { ...stored, reason: 'session_ref_changed', owner_tmux: null };
  }
  const refusal = queue?.conversation_refusals?.[record.bead_id];
  const legacy_matches =
    Object.values(queue?.interactive_sessions || {}).some(
      (session) =>
        session.bead_id === record.bead_id &&
        session.kind === 'external_resume' &&
        session.conversation?.wait_id === record.wait_id
    ) ||
    (refusal && refusal.at >= Date.parse(record.registered_at));
  const legacy =
    refusal?.kind === 'external_resume' && legacy_matches
      ? {
          bead_id: record.bead_id,
          kind: /** @type {const} */ ('conversation_handoff'),
          reason: refusal.reason,
          at: refusal.at,
          version: 0,
          session_ref: null,
          owner_tmux: null
        }
      : null;
  return {
    ...(record.stage === 'completing' && (stored || legacy)
      ? { feedback: stored || legacy }
      : {}),
    wait_id: record.wait_id,
    root_dir: record.root_dir,
    bead_id: record.bead_id,
    owner_kind: record.owner.kind,
    stage: record.stage,
    budget: record.budget,
    registered_at: record.registered_at,
    next_observation_at: record.next_observation_at,
    error_count: record.error_count,
    last_error: record.last_error,
    jobs: record.jobs.map((job) => ({
      adapter: job.adapter,
      ...(job.adapter === 'slurm'
        ? { ssh_host: job.ssh_host, job_id: job.job_id }
        : job.adapter === 'sjob_local'
          ? {
              // A takeover's local run (UI-qbgj §3.5).
              ssh_host: job.ssh_host,
              local_id: job.local_id,
              pid: job.pid,
              cpus: job.cpus,
              mem_gb: job.mem_gb,
              takeover_from: job.takeover_from
            }
          : { pid: job.pid }),
      submitted_at: job.submitted_at,
      log_path: job.log_path,
      state: job.state,
      observed_at: job.observed_at,
      // Display-only sub-job material (UI-q15q §3.4); old jobs keep their
      // shape, and a takeover's local run keeps the last slurm snapshot.
      ...(job.adapter !== 'process' && job.name !== undefined
        ? { name: job.name }
        : {}),
      ...(job.adapter === 'slurm' && job.anchor !== undefined
        ? { anchor: job.anchor }
        : {}),
      ...(job.adapter !== 'process' && job.spawned !== undefined
        ? { spawned: job.spawned }
        : {}),
      // Display-only pending capacity (UI-qbgj §3.1).
      ...(job.adapter === 'slurm' && job.capacity !== undefined
        ? { capacity: job.capacity }
        : {}),
      // Takeover progress marker (UI-qbgj §3.4).
      ...(job.adapter === 'slurm' && job.takeover !== undefined
        ? {
            takeover: {
              state: job.takeover.state,
              requested_at: job.takeover.requested_at,
              cpus: job.takeover.cpus,
              mem_gb: job.takeover.mem_gb
            }
          }
        : {}),
      terminal: job.terminal
        ? {
            exit_code: job.terminal.exit_code,
            evidence: job.terminal.evidence,
            recovery_needed: job.terminal.recovery_needed,
            expected_results: job.terminal.expected_results
          }
        : null
    })),
    completion: record.completion,
    resume: record.resume
  };
}

/**
 * Stage and key-write progress of each record, for comparing two reads.
 *
 * @param {Array<{ wait_id: string, stage: string, key_write_pending?: boolean }>} records
 * @returns {string}
 */
function recordWriteState(records) {
  return JSON.stringify(
    records.map((record) => [
      record.wait_id,
      record.stage,
      record.key_write_pending === true
    ])
  );
}

/**
 * Viewer-independent wait-judge lifecycle and memory-only observation clocks.
 *
 * @param {{ workspace: string, repo: string, store: Pick<ReturnType<import('./queue-store.js').createQueueStore>, 'snapshot'|'claimWaitNotifications'|'recordTimelineEvent'>, listRecords?: (workspace: string) => Array<import('./external-wait/store.js').WaitRecord & { key_write_pending?: boolean }>, requestSnapshot?: typeof requestWorkspaceSnapshot, readFacts: (queue: any, workspace: WaitWorkspace) => Promise<{ bead_blocked_by?: Record<string, string[]>, blocker_facts?: Record<string, any>, foreign_readback?: Record<string, any>, account_catalog?: Record<string, any> }>, now?: () => number, onChanged?: (workspace: string) => void, subscribe?: typeof onQueueChanged }} deps
 */
export function createWaitJudge(deps) {
  const now = deps.now || Date.now;
  const listRecords =
    deps.listRecords || getWorkerRuntime().externalWait.listRecords;
  const requestSnapshot = deps.requestSnapshot || requestWorkspaceSnapshot;
  const onChanged = deps.onChanged || emitQueueChanged;
  /** @type {import('./wait-judgment.js').ObservationTimes} */
  let observed_at = {};
  /** @type {{ wait_reasons: import('./wait-judgment.js').WaitReason[], external_waits: Record<string, any>[] }} */
  let state = { wait_reasons: [], external_waits: [] };
  /** @type {WaitWorkspace|undefined} */
  let last_material;
  /** @type {Promise<void>|null} */
  let in_flight = null;
  /** @type {(() => void)|null} */
  let unsubscribe = null;
  let controls = '';
  let epoch = 0;
  let rerun = false;

  /**
   * @param {WaitWorkspace} [workspace]
   * @param {boolean} [after_in_flight] - Collect again after an older read completes.
   * @returns {Promise<void>}
   */
  function refresh(workspace, after_in_flight = false) {
    if (in_flight) {
      if (after_in_flight) {
        return in_flight.then(() => refresh(workspace));
      }
      return in_flight;
    }
    const run_epoch = epoch;
    in_flight = (async () => {
      const records = listRecords(deps.workspace);
      let material = workspace;
      if (!material) {
        const result = await requestSnapshot(deps.workspace, 'wait-judge');
        material = {
          root_dir: deps.workspace,
          name: path.basename(deps.repo),
          snapshot: result.ok ? result.snapshot : null,
          snapshot_stale: !result.ok || result.stale === true
        };
      }
      const queue = deps.store.snapshot(deps.workspace);
      last_material = material;
      const facts = await deps.readFacts(queue, material);
      if (epoch !== run_epoch) {
        return;
      }
      // A stage change or key write that starts or settles while the facts
      // load pairs these records with facts from the other side of it; drop
      // the round before any notification and judge again.
      if (
        recordWriteState(listRecords(deps.workspace)) !==
        recordWriteState(records)
      ) {
        rerun = true;
        return;
      }
      const external_waits = records.map((record) =>
        projectExternalWait(
          record,
          queue,
          material.snapshot?.id_index?.get(record.bead_id)?.metadata
        )
      );
      const result = judgeWaitReasons({
        root_dir: deps.workspace,
        queue,
        // Key-write progress is judgment input only; the public projection
        // keeps its exact field set.
        external_waits: records.map((record, index) => ({
          ...external_waits[index],
          key_write_pending: record.key_write_pending === true
        })),
        ...facts,
        observed_at,
        now: now()
      });
      observed_at = result.observed_at;
      state = { wait_reasons: result.wait_reasons, external_waits };
      // Wait-reason verdicts send nothing (UI-9w5l §3.6); this only retires
      // suppression keys a past wait-reason push left behind.
      await notifyWaitReasons({
        workspace: deps.workspace,
        now: now(),
        store: deps.store
      });
      if (epoch === run_epoch) {
        onChanged(deps.workspace);
      }
    })()
      .catch((err) => {
        log('wait judgment failed for %s: %o', deps.workspace, err);
      })
      .finally(() => {
        in_flight = null;
        if (rerun && epoch === run_epoch) {
          rerun = false;
          void refresh();
        }
      });
    return in_flight;
  }
  // Rejudge elapsed deadlines from owned records; no external recollection.
  const clock_poller = createPoller({
    intervalSeconds: 30,
    getClientCount: () => 1,
    onTick: () => {
      void refresh(last_material);
    }
  });

  // `provider_hold` here is the workspace's EFFECTIVE hold (UI-3v1h §5.5): a
  // target another workspace observed changes it, and the global store's
  // change announces a queue change for every attached workspace.
  function controlState() {
    const queue = deps.store.snapshot(deps.workspace);
    return JSON.stringify([
      queue.revision,
      queue.provider_hold,
      queue.auto_advance
    ]);
  }
  return {
    refresh,
    get: () => structuredClone(state),
    start() {
      if (unsubscribe) {
        return;
      }
      controls = controlState();
      unsubscribe = (deps.subscribe || onQueueChanged)((workspace) => {
        if (keyFor(workspace) !== keyFor(deps.workspace)) {
          return;
        }
        const next = controlState();
        if (next !== controls) {
          controls = next;
          if (in_flight) {
            rerun = true;
          } else {
            void refresh();
          }
        }
      });
      clock_poller.start();
      void refresh();
    },
    stop() {
      epoch += 1;
      clock_poller.stop();
      rerun = false;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      observed_at = {};
      state = { wait_reasons: [], external_waits: [] };
    }
  };
}

/**
 * Cadence of the per-attachment reconcile pass
 * (worker-detached-session-reconcile §2). Sessions are detached, so a session
 * that outlived a restart ends with nobody holding its handle; only this timer
 * observes that end.
 *
 * A pass with no persisted `running` attempt costs one in-memory snapshot read,
 * and a dead attempt costs ONE `gh` observation before it stops being
 * `running` — so 60 s buys bounded recovery latency at essentially no
 * steady-state cost.
 *
 * @type {number}
 */
export const RECONCILE_INTERVAL_SECONDS = 60;

/**
 * Cadence of the interactive-session pass alone (UI-6pif §3.4: 30 s poll). It
 * reads two tmux pane listings and nothing else, so it runs on its own timer
 * rather than doubling the attempt reconcile above; the two passes share the
 * scheduler's per-workspace serialization.
 *
 * @type {number}
 */
export const INTERACTIVE_RECONCILE_INTERVAL_SECONDS = 30;

/**
 * How often the record-retention pass runs (record-timeline-retention §8.2).
 *
 * Daily, because both horizons are measured in DAYS: a shorter cadence would
 * re-walk every bead directory to reach the same verdict, and a longer one
 * would let the 30-day boundary drift by more than the resolution the policy
 * is written in. The startup pass is what covers a server that was down when a
 * bead crossed its horizon.
 *
 * @type {number}
 */
export const RECORD_RETENTION_INTERVAL_SECONDS = 24 * 60 * 60;

/**
 * How long one target-base resolution stays good for the SCAN path
 * (worker-base-scope-alignment §1).
 *
 * Resolution ends in `git fetch`, and the tick scan resolves once per queued
 * bead, so an unmemoized resolver would fetch once per bead per tick. The
 * dispatch path re-resolves with `{ force: true }` immediately before the
 * worktree cut, so the memo only ever shortens the SCAN's view — never the one
 * a cut or an admission pin is taken from.
 *
 * @type {number}
 */
const BASE_RESOLUTION_TTL_MS = 20_000;

/**
 * The issue rows of a `bd ready --json` payload, tolerating either an array of
 * issues or a `{ ready: [...] }` / `{ issues: [...] }` object. `null` means the
 * payload carries NO recognizable row list, which is unreadable rather than
 * empty — bd emits a bare array (`[]` when nothing is ready, observed live), so
 * treating an unknown shape as "nothing is ready" would report a bd fault as a
 * queue full of not-ready beads.
 *
 * @param {unknown} json
 * @returns {any[]|null}
 */
function readyRows(json) {
  if (Array.isArray(json)) {
    return json;
  }
  if (json && typeof json === 'object') {
    const o = /** @type {any} */ (json);
    if (Array.isArray(o.ready)) {
      return o.ready;
    }
    if (Array.isArray(o.issues)) {
      return o.issues;
    }
  }
  return null;
}

/**
 * Extract the ready-issue id set from the rows of a `bd ready --json` payload.
 *
 * @param {any[]} arr
 * @returns {Set<string>}
 */
function readyIdSet(arr) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const it of arr) {
    const id = it && typeof it === 'object' ? it.id : it;
    if (typeof id === 'string' && id.length > 0) {
      ids.add(id);
    }
  }
  return ids;
}

/**
 * Build the live `bd` dependency the scheduler consumes: metadata
 * set/unset/read (from bd-metadata.js) PLUS `snapshotBead` which reads
 * `bd show --json` (status + exec-settings metadata) and `bd ready --json`
 * (authoritative runnable set) for the workspace.
 *
 * FAIL-VISIBLE: a non-zero exit or an unreadable payload from EITHER query
 * throws. Nothing dispatches either way — both scheduler call sites already
 * catch — but a swallowed failure used to reach the queue as a plain
 * not-ready bead, so a bd outage was indistinguishable from a dependency block.
 *
 * The base is NOT a bead-level fact (worker-base-scope-alignment §2): it comes
 * from `resolveBase`, the one repo-declaration resolver, re-read on every
 * snapshot so a dispatch reads the CURRENT declaration rather than one captured
 * at attachment construction. An unresolved base is carried as
 * `base_unresolved` instead of thrown, so the refusal names the failing
 * declaration step rather than an incidental `bd_snapshot_failed`.
 *
 * @param {{ cwd: string, repo: string, resolveBase: (options?: { force?: boolean }) => Promise<import('./target-base.js').TargetBaseResult>, runJson?: typeof runBdJsonProjected, run?: (args: string[], options?: any) => Promise<{ code: number, stdout: string, stderr: string }>, requestSnapshot?: (workspace: string, cause: string) => Promise<any>, onReadback?: (issue: unknown) => void }} config
 */
export function createLiveBd(config) {
  const cwd = config.cwd;
  const runJson = config.runJson || runBdJsonProjected;
  const meta = createBdMetadata({
    cwd,
    run: config.run,
    runJson: config.runJson,
    requestSnapshot: config.requestSnapshot || requestWorkspaceSnapshot,
    ...(config.onReadback ? { onReadback: config.onReadback } : {})
  });

  /**
   * Read the workspace's authoritative runnable set through one command and
   * parser shared by snapshots and waiting-return scans.
   *
   * @returns {Promise<Set<string>>}
   */
  async function readReadyBeadIds() {
    const ready_list = await runJson(
      'ready',
      ['ready', '--limit', '1000', '--json'],
      { cwd }
    );
    if (!ready_list || ready_list.ok !== true) {
      throw new Error(
        `bd ready failed (${
          ready_list && ready_list.error ? ready_list.error.code : 'no result'
        })`
      );
    }
    const ready_rows = readyRows(ready_list.data);
    if (!ready_rows) {
      throw new Error('bd ready returned an unreadable payload');
    }
    return readyIdSet(ready_rows);
  }

  return {
    ...meta,
    /**
     * @param {string} bead_id
     * @param {readonly string[]} keys
     */
    async readMetadataKeys(bead_id, keys) {
      const { metadata } = await meta.readIssue(bead_id);
      return Object.fromEntries(
        keys.map((key) => {
          const value =
            metadata && typeof metadata === 'object' ? metadata[key] : null;
          return [key, value == null ? null : String(value)];
        })
      );
    },
    readyBeadIds: readReadyBeadIds,
    // Only the advisory queue pass shares a list. Dispatch reads independently.
    beginScan() {
      let epoch = -1;
      /** @type {Promise<Set<string>>|undefined} */
      let pending;
      function ready() {
        if (!pending || epoch !== bdMutationEpoch()) {
          epoch = bdMutationEpoch();
          const request = readReadyBeadIds();
          pending = request;
          void request.catch(() => {
            if (pending === request) {
              pending = undefined;
            }
          });
        }
        return pending;
      }
      /** @type {Map<string,Promise<BeadSnapshot>>} */
      const snapshots = new Map();
      return (/** @type {string} */ id) => {
        const key = JSON.stringify([id, bdMutationEpoch()]);
        const existing = snapshots.get(key);
        if (existing) {
          return existing;
        }
        const result = this.snapshotBead(id, false, ready).finally(() =>
          snapshots.delete(key)
        );
        snapshots.set(key, result);
        return result;
      };
    },
    /**
     * @param {string} bead_id
     * @param {boolean} [include_issue]
     * @param {typeof readReadyBeadIds} [readReady]
     * @returns {Promise<BeadSnapshot>}
     */
    async snapshotBead(
      bead_id,
      include_issue = false,
      readReady = readReadyBeadIds
    ) {
      const shown = await runJson('show', ['show', bead_id, '--json'], {
        cwd,
        expected_id: bead_id
      });
      if (!shown || shown.ok !== true) {
        throw new Error(
          `bd show ${bead_id} failed (${
            shown && shown.error ? shown.error.code : 'no result'
          })`
        );
      }
      const issue = /** @type {any} */ (shown.data);
      const md =
        issue.metadata && typeof issue.metadata === 'object'
          ? issue.metadata
          : {};
      const status = typeof issue.status === 'string' ? issue.status : '';
      const closed = status === 'closed' || status === 'resolved';

      const ready_ids = await readReady();

      const ready = !closed && ready_ids.has(bead_id);
      const blocked = !closed && !ready_ids.has(bead_id);

      const route = typeof md.route === 'string' ? md.route : null;
      // Direct `blocks` blockers (UI-04vo §3). `bd show --json` lists the
      // issues this bead depends on; only `blocks` edges are scheduling
      // signals. `ready`/`blocked` judgment itself stays delegated to
      // `bd ready` above — these ids feed lane ordering and the display-only
      // wait-reason chip.
      /** @type {string[]} */
      const blocks_blockers = [];
      if (Array.isArray(issue.dependencies)) {
        for (const dep of issue.dependencies) {
          if (
            dep &&
            typeof dep === 'object' &&
            /** @type {any} */ (dep).dependency_type === 'blocks' &&
            typeof (/** @type {any} */ (dep).id) === 'string' &&
            /** @type {any} */ (dep).id.length > 0
          ) {
            blocks_blockers.push(/** @type {any} */ (dep).id);
          }
        }
      }
      // Presence rule for admission inputs: malformed values must reach the
      // validator as present-and-invalid, never collapse into absence.
      const spec = resolveSpecId(issue);
      const spec_id = spec.path || null;
      const spec_review = Object.hasOwn(md, 'spec_review')
        ? md.spec_review
        : undefined;
      const plan_path = Object.hasOwn(md, 'plan_path')
        ? md.plan_path
        : undefined;
      const plan_review = Object.hasOwn(md, 'plan_review')
        ? md.plan_review
        : undefined;
      const plan_approval = Object.hasOwn(md, 'plan_approval')
        ? md.plan_approval
        : undefined;
      const last_checked_sha = Object.hasOwn(md, 'last_checked_sha')
        ? md.last_checked_sha
        : undefined;
      // The quick_fix self-review judgement inputs (UI-r7or §6.3). Same presence
      // rule: `issue_type` decides whether `baseline_red` is required and
      // `quick_fix_review` is the receipt itself, so a malformed value has to
      // reach the judge as present-and-invalid.
      const issue_type = Object.hasOwn(issue, 'issue_type')
        ? issue.issue_type
        : undefined;
      const quick_fix_review = Object.hasOwn(md, 'quick_fix_review')
        ? md.quick_fix_review
        : undefined;
      // The interactive session that implemented this bead (UI-p206 §5.1). Same
      // presence rule: the fork qualification has to see a malformed value as
      // present-and-invalid so it rejects with a reason instead of reading as a
      // bead that never named a session.
      const session_ref = Object.hasOwn(md, 'session_ref')
        ? md.session_ref
        : undefined;
      // 여기만 presence 규칙이 반대다. 다른 입력은 부재를 `undefined` 값으로
      // 눕혀도 되지만, admission은 `awaiting_user`를 **키 존재**로 판정한다
      // (값 형식을 보지 않는다). `undefined`를 항상 채우면 모든 Bead에서
      // `Object.hasOwn`이 참이 되어 전부 거부되므로, 키가 있을 때만 조건부
      // spread로 실어 보낸다.
      const awaiting_user_entry = Object.hasOwn(md, 'awaiting_user')
        ? { awaiting_user: md.awaiting_user }
        : {};

      const resolved = await config.resolveBase();

      return {
        bead_id,
        ready,
        difficulty_input: difficultyBead(issue).difficulty_input,
        orchestration_runtime:
          typeof md.orchestration_runtime === 'string'
            ? md.orchestration_runtime
            : undefined,
        ...(include_issue || sharedMarked(md)
          ? { placement_issue: issue }
          : {}),
        blocked,
        repo: config.repo,
        target_base: resolved.ok ? resolved.base : '',
        base_oid: resolved.ok ? resolved.base_oid : null,
        base_unresolved: resolved.ok ? null : baseUnresolvedReason(resolved),
        model:
          typeof md.orchestration_model === 'string'
            ? md.orchestration_model
            : undefined,
        effort:
          typeof md.orchestration_effort === 'string'
            ? md.orchestration_effort
            : undefined,
        orchestration_speed:
          typeof md.orchestration_speed === 'string'
            ? md.orchestration_speed
            : undefined,
        claude_account:
          typeof md.claude_account === 'string' ? md.claude_account : undefined,
        codex_account:
          typeof md.codex_account === 'string' ? md.codex_account : undefined,
        // The per-step exec keys (dotfiles-mqcj). They reach `policy.js` only
        // through this snapshot, so the bead-over-global layering and the
        // stamp/revert duty both depend on every one of them being read here.
        // The retired `review_model` is deliberately absent: no dual read.
        impl_review_model:
          typeof md.impl_review_model === 'string'
            ? md.impl_review_model
            : undefined,
        impl_review_effort:
          typeof md.impl_review_effort === 'string'
            ? md.impl_review_effort
            : undefined,
        impl_review_speed:
          typeof md.impl_review_speed === 'string'
            ? md.impl_review_speed
            : undefined,
        impl_runtime:
          typeof md.impl_runtime === 'string' ? md.impl_runtime : undefined,
        impl_model:
          typeof md.impl_model === 'string' ? md.impl_model : undefined,
        impl_effort:
          typeof md.impl_effort === 'string' ? md.impl_effort : undefined,
        // DISPLAY-ONLY pair (harness-reduction spec D1): `policy.js` resolves
        // neither axis, so these two reach only the dispatch facts card, whose
        // job is to stop a session searching `bd kv` for a value the Worker
        // already read.
        impl_speed:
          typeof md.impl_speed === 'string' ? md.impl_speed : undefined,
        impl_dispatch:
          typeof md.impl_dispatch === 'string' ? md.impl_dispatch : undefined,
        workflow_mode:
          typeof md.workflow_mode === 'string' ? md.workflow_mode : null,
        // Read from the SAME issue observation as `workflow_mode` (UI-bu6d §5):
        // the pair is stamped in one write and reverted in one, so a prior read
        // from a second source could restore a combination that never existed.
        workflow_mode_source:
          typeof md.workflow_mode_source === 'string'
            ? md.workflow_mode_source
            : null,
        route,
        status,
        title: typeof issue.title === 'string' ? issue.title : null,
        description:
          typeof issue.description === 'string' ? issue.description : null,
        labels: workerLabels(issue.labels),
        spec_id,
        spec_id_conflict: spec.conflict,
        spec_review,
        plan_path,
        plan_review,
        plan_approval,
        last_checked_sha,
        issue_type,
        quick_fix_review,
        session_ref,
        // The issue's OWN preset identity (UI-wg68 §7). A chip apply writes it
        // onto the Bead, so `dispatchPreset` can record the attempt under the
        // preset this issue actually carried instead of the workspace's.
        applied_exec_preset:
          typeof md.applied_exec_preset === 'string'
            ? md.applied_exec_preset
            : null,
        // How the dispatch runs (UI-lbm5 §4.1), judged by the one shared
        // predicate from the same observation as the labels it reads.
        exec_lane: execLaneOf(workerLabels(issue.labels), md),
        hygiene:
          typeof md.hygiene_kind === 'string' &&
          md.hygiene_kind.trim().length > 0,
        ...awaiting_user_entry,
        ...(Object.hasOwn(md, 'external_wait')
          ? { external_wait: md.external_wait }
          : {}),
        deps: blocks_blockers,
        blocked_by: blocks_blockers
      };
    }
  };
}

/**
 * Adopt a create whose response was lost before issuing another bd mutation.
 * Metadata is written by create itself, so it survives a missing ledger id.
 *
 * @param {Pick<ReturnType<typeof createBdMetadata>, 'listByMetadataField'|'createTopLevelIssue'|'addDep'|'listDeps'|'findIssue'|'pinQuickFix'>} bd
 * @returns {import('./repo-operation-coordinator.js').RepairHandoffAdapter}
 */
export function createOperationRepairHandoff(bd) {
  return {
    /** @param {string} bead_id */
    async readIssue(bead_id) {
      const issue = await bd.findIssue(bead_id);
      if (!issue) {
        throw new Error(`handoff_issue_missing:${bead_id}`);
      }
      return {
        issue_type: issue.issue_type,
        description: issue.description,
        metadata: issue.metadata || {},
        status: issue.status
      };
    },
    /**
     * @param {string} bead_id
     * @param {string} receipt
     */
    async pinQuickFix(bead_id, receipt) {
      await bd.pinQuickFix(bead_id, receipt);
    },
    /** @param {Parameters<import('./repo-operation-coordinator.js').RepairHandoffAdapter['createIssue']>[0]} input */
    async createIssue(input) {
      const matches = await bd.listByMetadataField(
        'repair_key',
        input.metadata.repair_key
      );
      const existing =
        matches.find(
          (issue) => issue.metadata?.repair_of === input.metadata.repair_of
        ) || matches.find((issue) => issue.status !== 'closed');
      if (existing) {
        return existing.id;
      }
      return bd.createTopLevelIssue(input);
    },
    /**
     * @param {string} from_id
     * @param {string} to_id
     * @param {string} type
     */
    async addDependency(from_id, to_id, type) {
      const dependencies = await bd.listDeps(from_id);
      if (
        !dependencies.some(
          (edge) =>
            (edge.id === to_id && edge.dependency_type === type) ||
            (edge.issue_id === from_id &&
              edge.depends_on_id === to_id &&
              edge.type === type)
        )
      ) {
        await bd.addDep(from_id, to_id, type);
      }
    },
    /** @param {string} bead_id */
    async issueStatus(bead_id) {
      const issue = await bd.findIssue(bead_id);
      return typeof issue?.status === 'string' ? issue.status : null;
    }
  };
}

/**
 * Real PID liveness + start-time probe for the scheduler's reconcile. Aliveness
 * via `kill(pid, 0)`; start time via `ps -o lstart=` (second resolution — the
 * reconcile's tolerance absorbs the coarseness). Fail-safe: any error yields
 * `{ alive:false }` so a genuinely-dead PID is disposed.
 *
 * @param {number|null} pid
 * @returns {{ alive: boolean, started_at: number|null }}
 */
export function defaultProbePid(pid) {
  if (pid == null) {
    return { alive: false, started_at: null };
  }
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (err) {
    // EPERM means the process exists but is owned by another user → alive.
    alive = !!(err && /** @type {any} */ (err).code === 'EPERM');
  }
  if (!alive) {
    return { alive: false, started_at: null };
  }
  let started_at = null;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8'
    });
    const t = Date.parse(out.trim());
    started_at = Number.isFinite(t) ? t : null;
  } catch {
    started_at = null;
  }
  return { alive, started_at };
}

/**
 * Build a live worker attachment for one workspace. All deps default to REAL
 * implementations; every one is overridable so tests inject fakes.
 *
 * @param {string} workspace_root - Absolute workspace root (also the git repo).
 * @param {{
 *   runtime?: ReturnType<typeof getWorkerRuntime>,
 *   repo?: string,
 *   resolveBase?: (options?: { force?: boolean }) => Promise<import('./target-base.js').TargetBaseResult>,
 *   bd?: any,
 *   worktree?: any,
 *   verify?: any,
 *   gh?: any,
 *   makeRunner?: (name: string) => any,
 *   accountCatalog?: ReturnType<typeof createAccountCatalog>,
 *   codexCredit?: import('./codex-switch-candidate.js').CreditLedger,
 *   recoverCodexLimit?: import('../codex-active-limit.js').RecoverLimit,
 *   spawn_impl?: (command: string, args: string[], options: any) => any,
 *   kill_impl?: (pid: number, signal?: NodeJS.Signals|number) => void,
 *   probePid?: (pid: number|null) => { alive: boolean, started_at: number|null },
 *   processController?: ReturnType<typeof createProcessController>,
 *   sessionMonitors?: any,
 *   quickfixLanding?: ReturnType<typeof createQuickfixLanding>,
 *   gitRun?: (args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   admission?: any,
 *   notify?: any,
 *   reviseDisposition?: any,
 *   reviewSession?: any,
 *   mergeQueue?: any,
 *   autoMerge?: any,
 *   completionIntent?: any,
 *   completionActionDriver?: any,
 *   discardCoordinator?: any,
 *   recoveryArchive?: ReturnType<typeof createRecoveryArchive>,
 *   timeline?: ReturnType<typeof createBeadTimeline>,
 *   recordRetention?: ReturnType<typeof createRecordRetention>,
 *   repoOperationArchive?: ReturnType<typeof createRepoOperationArchive>,
 *   providerHealth?: ReturnType<typeof createProviderHealth>,
 *   repoOperationMigration?: { run: () => Promise<any> },
 *   repoOperationDeps?: Partial<Parameters<typeof createRepoOperationCoordinator>[0]>,
 *   runtime_identity?: {source_repo?:unknown,source_sha?:unknown,instance_id?:unknown}|null,
 *   getSubscriberCount?: () => number,
 *   runJson?: typeof runBdJsonProjected,
 *   kvGet?: (workspace: string, key: string) => ReturnType<typeof kvGetJson>,
 *   watchBeads?: (root_dir: string, onChange: () => void) => { close: () => void },
 *   sessionInquiry?: ReturnType<typeof createSessionInquiryRuntime>,
 *   hub?: import('./worker-session.js').WorkerHub,
 *   forceHandler?: () => import('./force/handler.js').ForceHandler
 * }} [options]
 */
export function createWorkerAttachment(workspace_root, options = {}) {
  const runtime = options.runtime || getWorkerRuntime();
  const repo = options.repo || workspace_root;
  const baseGitRun =
    options.gitRun ||
    ((/** @type {string[]} */ args, /** @type {any} */ opts) =>
      runShell('git', args, opts));
  const gitRun = (/** @type {string[]} */ args, /** @type {any} */ opts = {}) =>
    baseGitRun(args, { ...opts, cwd: opts.cwd ?? repo });

  // The workspace's ONE timeline writer (record-timeline-retention §5). Built
  // here, beside the other attachment-owned collaborators, because the bead
  // history it owns is per workspace and its single-writer guarantee only holds
  // if nobody else constructs a second instance — producers (scheduler, merge
  // queue, repo-operation coordinator, ws handlers) receive THIS one.
  const historyFeed = createHistoryFeed({
    workspace_root,
    timeline: options.timeline || createBeadTimeline({ workspace_root }),
    snapshot: () => runtime.queueStore.snapshot(workspace_root)
  });
  const timeline = historyFeed.timeline;
  // The queue store is process-wide while a timeline is per workspace, so the
  // attachment is what pairs them (record-timeline-retention §7): the store may
  // only transfer a processed-terminal attempt out of `queue.json` once THIS
  // workspace's terminal event is durable.
  runtime.queueStore.useTimeline(workspace_root, timeline);

  // The ONE base resolution seam (worker-base-scope-alignment §1/§2). The base
  // has exactly one source — the target repo's `docs/agents/repo-ops.toml`
  // declaration — and every consumer here (snapshot, admission, worktree cut,
  // preamble, merge gate) reads it through this function. The memo bounds the
  // scan path's fetch cost; `{ force: true }` is the dispatch path's fresh read.
  /** @type {{ at: number, result: import('./target-base.js').TargetBaseResult }|null} */
  let base_cache = null;
  /** @type {Promise<import('./target-base.js').TargetBaseResult>|null} */
  let base_inflight = null;
  const resolveBase =
    options.resolveBase ||
    (async (/** @type {{ force?: boolean }} */ opts = {}) => {
      const at = Date.now();
      if (base_inflight) {
        return base_inflight;
      }
      if (
        !opts.force &&
        base_cache &&
        at - base_cache.at < BASE_RESOLUTION_TTL_MS
      ) {
        return base_cache.result;
      }
      const resolution = sharedCommands(() =>
        resolveTargetBase({ repo, gitRun })
      );
      base_inflight = resolution;
      try {
        const result = await resolution;
        base_cache = { at: Date.now(), result };
        if (!result.ok) {
          log(
            'target base unresolved for %s: %s/%s',
            repo,
            result.step,
            result.detail
          );
        }
        return result;
      } finally {
        if (base_inflight === resolution) {
          base_inflight = null;
        }
      }
    });

  // Every confirming `bd show` readback this attachment's metadata writer makes
  // is the freshest authoritative view of that bead in the process, so it feeds
  // the title cache directly (UI-eey2 §9.2) instead of letting the stepper wait
  // out the 5-minute TTL after a metadata write.
  const bd =
    options.bd ||
    createLiveBd({
      cwd: workspace_root,
      repo,
      resolveBase,
      ...(options.runJson ? { runJson: options.runJson } : {}),
      onReadback: (issue) => {
        runtime.titleCache.refreshFromIssue(workspace_root, issue);
      }
    });

  // Record retention + the one-time record migration
  // (record-timeline-retention §8). Constructed HERE, right after `bd`, because
  // the sweep's "is this bead closed" question has exactly one answer seam
  // (`bd.readStatus`) and this attachment already owns it.
  //
  // Constructing it is also what opens the health gate: `/healthz` reports
  // not-ready from this point until `migrate()` runs in the startup sequence
  // below.
  const recordRetention =
    options.recordRetention ||
    createRecordRetention({
      workspace_root,
      timeline,
      readStatus: (/** @type {string} */ bead_id) => bd.readStatus(bead_id)
    });
  const repo_operation_archive =
    options.repoOperationArchive ||
    createRepoOperationArchive({
      workspace_root,
      store: runtime.queueStore,
      overlay: (queue) =>
        overlayExternalPrWait(
          queue,
          runtime.externalPrs.list(keyFor(workspace_root))
        )
    });

  // The daily retention pass. Like the reconciler this uses `createPoller` for
  // its unref'd interval and double-start guard with a constant client count:
  // retention is storage hygiene, not a view, so it must run on a server
  // nobody is watching.
  const recordRetentionPoller = createPoller({
    intervalSeconds: RECORD_RETENTION_INTERVAL_SECONDS,
    getClientCount: () => 1,
    onTick: () => {
      repo_operation_archive.sweep();
      Promise.resolve(recordRetention.sweep()).catch((err) => {
        log('record retention pass failed for %s: %o', workspace_root, err);
      });
    }
  });

  // Workspace-scoped admission accessor (worker-autorun-policy §1): the
  // scheduler validates candidates/dispatches through `validate` (base
  // defaults to the snapshot's resolved base_oid; dispatch pins the worktree
  // base_oid), and the ws place handler pre-checks through `check`.
  // The PR observation adapter (worker-phase2 §1). Shared with admission's
  // fail-closed `gh_unavailable` check: a workspace whose `gh` cannot observe a
  // PR can never produce a success verdict, so it must not dispatch at all.
  const gh = options.gh || runtime.gh;
  const ghAvailable = () => gh.checkAvailability();
  const admission = options.admission || {
    /**
     * @param {import('./scheduler.js').BeadSnapshot} snap
     * @param {string} [base]
     * @param {{ allow_external_wait_resume?: boolean, allow_conversation_return?: boolean, check_queued_authoring?: boolean }} [resume_options]
     */
    async validate(snap, base, resume_options = {}) {
      // An unresolvable declaration is refused BEFORE any git probe: the base is
      // what every later check is asked about, so there is nothing to ask
      // (worker-base-scope-alignment §1 — no fallback).
      if (snap.base_unresolved) {
        return {
          ok: false,
          reason: /** @type {any} */ (snap.base_unresolved)
        };
      }
      let base_ref = base || snap.base_oid || snap.target_base;
      let shared;
      if (sharedMarked(snap.placement_issue?.metadata)) {
        try {
          const checked = await sharedCommands(() =>
            resolveSharedSpec(workspace_root, snap.placement_issue, true)
          );
          const {
            group,
            index,
            revision,
            base_sha,
            scope,
            ready,
            work,
            comparison,
            tip,
            root
          } = checked;
          snap.difficulty_input = difficultyBead(
            snap.placement_issue,
            revision
          ).difficulty_input;
          shared = {
            ...(checked.action === 'rereview'
              ? {
                  review_key: checked.review_key,
                  dependencies_ready: checked.dependencies_ready
                }
              : {}),
            group,
            index,
            revision,
            base_sha,
            scope,
            ready,
            work,
            comparison,
            tip,
            root
          };
          if (work !== root) {
            base_ref = tip;
          }
        } catch (error) {
          return {
            ok: false,
            reason: /** @type {`shared_spec_${string}`} */ (
              sharedFailure(error)
            )
          };
        }
      }
      const proof =
        snap.bead_id && resume_options.check_queued_authoring !== false
          ? await queuedAuthoringVerification(
              workspace_root,
              runtime.queueStore.snapshot(workspace_root),
              snap.bead_id,
              base_ref,
              !!shared
            )
          : null;
      if (proof === false) {
        return {
          ok: false,
          reason: /** @type {const} */ ('authoring_verification_invalid')
        };
      }
      return validateAdmission({
        shared,
        placing: resume_options.check_queued_authoring === false,
        allow_external_wait_resume:
          resume_options.allow_external_wait_resume === true,
        allow_conversation_return:
          resume_options.allow_conversation_return === true,
        gitRun,
        ghAvailable,
        repo: snap.repo,
        // The FETCHED remote tip, not the local branch name: a local `<base>`
        // that is stale would otherwise pass admission against a commit the
        // remote left behind.
        base: base_ref,
        // Refusals name the attempt's BRANCH even when the check runs against a
        // pinned base_oid — a SHA cannot tell the operator the base is wrong.
        base_label: snap.target_base,
        bead: {
          route: snap.route,
          ...(shared
            ? { shared_spec: snap.placement_issue?.metadata.shared_spec }
            : {}),
          description: snap.description,
          spec_id: snap.spec_id,
          spec_id_conflict: snap.spec_id_conflict,
          spec_review: snap.spec_review,
          plan_path: snap.plan_path,
          plan_review: snap.plan_review,
          plan_approval: snap.plan_approval,
          last_checked_sha: snap.last_checked_sha,
          labels: snap.labels,
          // 스냅샷과 같은 조건부 spread여야 한다. 이 리터럴은 고정 키 목록이라
          // `awaiting_user: snap.awaiting_user`로 항상 실으면 파킹이 없는 Bead도
          // own-property를 얻어 presence 판정이 전부 거부하고, 아예 빼면 파킹이
          // admission에 도달하지 못한다.
          ...(Object.hasOwn(snap, 'awaiting_user')
            ? { awaiting_user: snap.awaiting_user }
            : {}),
          ...(Object.hasOwn(snap, 'external_wait')
            ? { external_wait: snap.external_wait }
            : {})
        }
      });
    },
    /**
     * @param {string} bead_id
     * @param {boolean} [include_issue]
     * @returns {Promise<import('./admission.js').AdmissionResult>}
     */
    async check(bead_id, include_issue = false) {
      let snap;
      try {
        snap = await bd.snapshotBead(bead_id, include_issue);
      } catch {
        return { ok: false, reason: 'git_error' };
      }
      // Admission before a placement must not inherit the previous seat's authority.
      const result = await this.validate(snap, undefined, {
        check_queued_authoring: false
      });
      return include_issue
        ? { ...result, issue: snap.placement_issue }
        : result;
    }
  };
  const recoveryArchive = options.recoveryArchive || createRecoveryArchive();
  const worktree =
    options.worktree ||
    createWorktreeManager({
      locks: runtime.locks,
      createBranchArchive: (input) =>
        recoveryArchive.createBranch({
          workspace: keyFor(workspace_root),
          ...input
        }),
      // The completed-cleanup backup of undelivered worktree content
      // (UI-w2ou §3.3), in the same `discard-backups/` as every other archive.
      createWorktreeArchive: (input) =>
        recoveryArchive.createWorktree({
          workspace: keyFor(workspace_root),
          ...input
        })
    });
  // The outward attempt-lifecycle push (UI-2yoq). Config is read per call, so a
  // machine that never opted into `[worker.notify]` pushes nothing and a toggle
  // takes effect without a restart.
  const notifier =
    options.notify ||
    createNotifier({
      getConfig,
      // An issue thread asks its own questions, so the notifier repeats none of
      // them. A spec-authoring push can name another repository's root.
      discordOnly: (root) =>
        !!((root && getNoticeOwner(root)) || noticeOwner).getCutover()
          .continuity,
      notices: runtime.channelNotices,
      issueOf: (bead_id) => {
        // Merge and landing announce after the attempt left the queue for its
        // own record file, so both places are read.
        const attempts = runtime.queueStore
          .readAttemptsForBead(workspace_root, bead_id)
          .reverse();
        return {
          attempt_id:
            attempts.find(isImplementationAttempt)?.attempt_id ?? null,
          thread_url:
            attempts.find((attempt) => attempt.discord_delivery?.url)
              ?.discord_delivery?.url ?? null
        };
      },
      windowAsked: (record) => threadQuestions.window(record),
      // The snapshot title cache doubles as the push's title source (UI-vb0t
      // §3.3): a notification naming only a bead id is one the notification
      // centre cannot place, and the cache already knows how to read — and not
      // re-read — a title.
      resolveTitle: (bead_id) =>
        runtime.titleCache.ensureTitle(workspace_root, bead_id),
      // Neither the run that delivered a PR nor the direct-session scan knows
      // whether its merge waits for the user (UI-yvny §3).
      mergeDecision: async (bead_id, pr_url) =>
        mergeDecisionOf(
          await bd.readIssue?.(bead_id),
          pr_url,
          runtime.queueStore.snapshot(workspace_root).merge_released?.[bead_id]
        ),
      // The handoff and park pushes name the follow-ups this bead's attempt
      // created in this rig (UI-kd1x). The lookup's own timeout kills a hung
      // `bd list`, so a push that went out without the lines leaves no child
      // holding later bd reads.
      listByMetadataField: (key, value) =>
        createBdMetadata({
          cwd: workspace_root,
          runJson: (family, args, options) =>
            runBdJsonProjected(family, args, {
              ...options,
              timeout_ms: FOLLOWUP_LOOKUP_TIMEOUT_MS
            })
        }).listByMetadataField(key, value)
    });
  /** @param {string} tmux_window */
  const openConversation = (tmux_window) =>
    Object.values(
      runtime.queueStore.snapshot(workspace_root).interactive_sessions
    ).find(
      (row) => row.settled_at === null && row.tmux_window === tmux_window
    ) ?? null;
  const threadQuestions = createThreadQuestions({
    root_dir: workspace_root,
    hub: options.hub,
    windowSubject: (tmux_window) => {
      const record = openConversation(tmux_window);
      return record ? windowKey(record) : null;
    },
    windowRecord: (tmux_window) => {
      const record = openConversation(tmux_window);
      return record
        ? {
            ...record,
            attempt_id:
              record.kind === SESSION_LANE_KIND ? record.attempt_id : null
          }
        : null;
    }
  });
  const noticeOwner = createNoticeOwner({
    workspace_root,
    questions: threadQuestions,
    progress: (bead_id) =>
      issueProgress(runtime.queueStore.snapshot(workspace_root), bead_id),
    returnWindow: (bead_id, since) =>
      returnWindowOf(
        runtime.queueStore.snapshot(workspace_root),
        bead_id,
        since
      ),
    attempt: (id) =>
      latestImplementationAttempts(
        runtime.queueStore.snapshot(workspace_root).attempts
      ).get(id),
    queue: () => runtime.queueStore.snapshot(workspace_root),
    facts: (bead_id) => ({
      repo,
      foreign:
        runtime.prObservations.get(keyFor(workspace_root), bead_id)?.foreign ??
        null
    }),
    humanWait: (bead_id) =>
      runtime.humanWaitStore.blocks(keyFor(workspace_root), bead_id),
    ownerRefusal: (bead_id) =>
      workerSessionOwnerRefusal(workspace_root, bead_id),
    notifier: historyFeed.withNotifier(notifier),
    feed: historyFeed
  });
  const notify = {
    ...noticeOwner.notifier,
    providerChanged: (
      /** @type {import('./provider-stops.js').ProviderChange} */ change
    ) => runtime.providerNotices.changed(keyFor(workspace_root), change)
  };
  const workerDelivery = createWorkerDelivery({
    root_dir: workspace_root,
    changed: () => emitQueueChanged(keyFor(workspace_root)),
    store: runtime.queueStore,
    feed: historyFeed,
    owner: noticeOwner,
    ...(options.hub ? { hub: options.hub } : {}),
    halts: createHaltPorts({
      workspace: keyFor(workspace_root),
      repo,
      runtime,
      gate: haltGateOf(keyFor(workspace_root)),
      press: (body, notice) =>
        (
          options.forceHandler?.() ?? forceHandlerOf(keyFor(workspace_root))
        ).press(body, notice),
      coordinator: () => repoOperationCoordinator,
      notifyChanged: emitQueueChanged
    })
  });
  // The forced request behind a landing that goes on now, by its Bead. A
  // landing starts its deployment itself, and that run has to name the request
  // that asked for it (UI-n22x).
  /** @type {Map<string, string>} */
  const landingRequests = new Map();

  // The `foreign_handoff` announcer (UI-k467 §3.7): the Bead timeline holds the
  // once-record, so a restart or re-observation of the same wall stays silent.
  const foreignHandoff = createForeignHandoffAnnouncer({
    workspace: keyFor(workspace_root),
    repo,
    timeline,
    notify,
    failureConversation: runtime.failureConversation
  });

  // The `정리 중단` announcer (UI-gske §3.5): a cleanup stop no completion
  // intent drives is pushed and opened once, marked on its own record.
  const cleanupInterruption = createCleanupInterruptionAnnouncer({
    workspace: keyFor(workspace_root),
    repo,
    store: runtime.queueStore,
    notify,
    failureConversation: runtime.failureConversation,
    prUrlOf: (bead_id) =>
      runtime.prObservations.get(keyFor(workspace_root), bead_id)?.pr?.url ??
      null,
    log
  });

  /** @type {Map<number,NodeJS.Timeout>} */
  const pressure_timers = new Map();
  const repoOperationCoordinator = createRepoOperationCoordinator({
    workspace: workspace_root,
    repo,
    schedulePressure(at) {
      if (pressure_timers.has(at)) {
        return;
      }
      queueMicrotask(() => emitQueueChanged(keyFor(workspace_root)));
      const timer = setTimeout(
        () => {
          pressure_timers.delete(at);
          if (
            ATTACHMENTS.get(keyFor(workspace_root))
              ?.repoOperationCoordinator === repoOperationCoordinator
          ) {
            void reconcileWorkerRepoOperations(workspace_root)
              .then(() => emitQueueChanged(keyFor(workspace_root)))
              .catch(() => log('deployment pressure wake failed'));
          }
        },
        Math.max(0, at - Date.now())
      );
      timer.unref();
      pressure_timers.set(at, timer);
    },
    store: runtime.queueStore,
    locks: runtime.locks,
    timeline,
    // The manual 배포 실행 path pins its target through the SAME base resolver
    // every other dispatch uses (UI-s582 §3.1) — remote, base and fetched tip
    // in one resolution, so nothing there assumes `origin`.
    resolveBase: async (request) => {
      // A fetch started before a deployment won its turn can be stale.
      if (request?.force && base_inflight) {
        await base_inflight;
      }
      return resolveBase(request);
    },
    manualOperationAllowed: () => {
      const attachment = ATTACHMENTS.get(keyFor(workspace_root));
      return (
        attachment?.repo === repo &&
        attachment.repoOperationCoordinator === repoOperationCoordinator
      );
    },
    readDeployIssue: (bead_id) => bd.readIssue(bead_id),
    repairHandoff: createOperationRepairHandoff(bd),
    gitRun,
    notify,
    // The one wait comment of a `[deploy]` condition-wait chain
    // (dotfiles-rnyd9), through the workspace's one bd writer.
    ...(typeof bd.comment === 'function'
      ? {
          comment: (
            /** @type {string} */ bead_id,
            /** @type {string} */ text
          ) => bd.comment(bead_id, text)
        }
      : {}),
    // The automatic failure conversation of a manual deploy (UI-jbl1 §3.1).
    failureConversation: runtime.failureConversation,
    runtime_identity: options.runtime_identity,
    ...options.repoOperationDeps
  });
  const quickfixLanding =
    options.quickfixLanding ||
    createQuickfixLanding(
      // UI-5ym8: `readPushLog` enters the landing dep contract with the
      // `session-outcome` unit (spec §5); the cast keeps this wiring type-clean
      // until that typedef lands.
      /** @type {any} */ ({
        workspace: keyFor(workspace_root),
        repo,
        store: runtime.queueStore,
        bd,
        gitRun,
        worktree,
        repoOperations: {
          ...repoOperationCoordinator,
          ensureDeploy: (/** @type {any} */ subject) => {
            const force_request = landingRequests.get(
              subject.subjects?.[0]?.bead_id
            );
            return repoOperationCoordinator.ensureDeploy(
              force_request ? { ...subject, force_request } : subject
            );
          }
        },
        wakeDeploy: repoOperationCoordinator.wakeDeploy,
        // Direct landing shares the scheduler and merge notifier instance.
        notifier: notify,
        // The same local base sync the PR cleanup runs after a merge.
        baseSync: createBaseSync({ repo, gitRun, worktree }),
        // The attempt's OWN pre-push record (2026-08-28 worker-failure-tiers spec
        // §5): the lane's landing is judged from the ref/SHA the record-mode hook
        // wrote, not from the session's self-report. Bound here because the
        // landing module has no workspace of its own.
        readPushLog: (/** @type {{ attempt_id: string }} */ input) =>
          readPushLog({ workspace: keyFor(workspace_root), ...input }),
        // The installed dotfiles checker that judges a self-improvement auto
        // landing's changed paths (UI-jlov); the root is resolved per call.
        checkProtectedPaths: async (
          /** @type {{ paths: string[], rig: string }} */ input
        ) => {
          const dotfiles_root = await resolveDotfilesRoot({
            run: baseGitRun,
            homeDir: os.homedir()
          });
          return checkProtectedPaths({
            ...input,
            cwd: repo,
            dotfiles_root,
            python: resolveWorkflowPython(dotfiles_root) ?? 'python3'
          });
        },
        // The workspace's ONE bead-history writer (§5), not a second instance.
        timeline,
        notifyChanged: (/** @type {string} */ ws_key) =>
          emitQueueChanged(ws_key)
      })
    );
  // The observation verdict + the worker's `pr_url`/`resolved` back-fill: the
  // bd writer is the same metadata adapter the scheduler uses (extended with
  // the status pair), so both write through one confirmed argv encoding.
  const verify =
    options.verify ||
    createVerifier({
      gh,
      // The foreign_base branch-name check of a pinned Bead (UI-k467 §3.2).
      gitRun,
      bd: createBdMetadata({ cwd: workspace_root })
    });

  // Custom process seams identify unit-test attachments. Production supplies
  // none of them and therefore always gets verified process-group control.
  const processController =
    options.processController ||
    (options.spawn_impl || options.makeRunner || options.probePid
      ? null
      : createProcessController({ signal: options.kill_impl }));

  const makeRunner =
    options.makeRunner ||
    ((name) =>
      createRunner(name, {
        spawn_impl: options.spawn_impl || ((c, a, o) => spawn(c, a, o)),
        kill_impl: options.kill_impl,
        ...(processController ? { process_controller: processController } : {})
      }));
  const accountCatalog =
    options.accountCatalog ||
    createAccountCatalog({
      listClaude: listClaudeAccounts,
      listClaudeFresh: listClaudeAccountsFresh,
      listCodex: listCodexAccounts,
      listCodexFresh: listCodexAccountsFresh
    });

  // The disposition actions need the scheduler and the scheduler needs their
  // completion verdict, so the dep is a late-bound indirection rather than a
  // constructor argument. Before the binding lands (it does, one statement
  // later) the verdict fails closed, which is also what an attachment built
  // without disposition wiring reports.
  /** @type {ReturnType<typeof createReviseDisposition>|null} */
  let reviseDisposition = null;
  // Same late-bound indirection as the disposition dep above, and for the same
  // reason: the coordinator needs the scheduler to dispatch, and the scheduler
  // needs the coordinator's verdict when the session exits (UI-d7fy §5.4).
  /** @type {ReturnType<typeof createReviewSession>|null} */
  let reviewSession = null;
  /** @type {ReturnType<typeof createPrActions>|null} */
  let prActions = null;
  /** @type {ReturnType<typeof createCompletionIntentCoordinator>|null} */
  let completionIntent = null;
  /** @type {ReturnType<typeof createCompletionActionDriver>|null} */
  let completionActionDriver = null;

  const probePid = options.probePid || defaultProbePid;

  // Detached-session monitors (UI-o2yt §3.3). Built here, started by
  // `initWorkerRuntime` for the sessions that outlived the previous process:
  // constructing one reaches nothing, so a test that only builds an attachment
  // still tails no file and signals no process.
  const sessionMonitors =
    options.sessionMonitors ||
    createSessionMonitors({
      store: runtime.queueStore,
      onCodexLimit: (workspace, attempt_id) => {
        void scheduler
          .observeCodexRejection(workspace, attempt_id)
          .catch(() => log('Codex rejection observation unavailable'));
      },
      sessionLog: runtime.sessionLog,
      usage: runtime.usageStore,
      workerSessionObservations: runtime.workerSessionObservations,
      delegation: runtime.delegationStore,
      probePid,
      kill_impl: options.kill_impl,
      ...(processController ? { processController } : {}),
      notifyChanged: (ws_key) => emitQueueChanged(ws_key)
    });

  /** @type {ReturnType<typeof createProviderHealth>|null} */
  let providerHealth = null;

  const scheduler = createScheduler({
    runHub: runSessionHub,
    workerDelivery,
    getResultConfig: getConfig,
    async recoverSubmittedPlacements(workspace) {
      const requests = runtime.queueStore.snapshot(workspace).followup_requests;
      if (
        !Object.values(requests || {}).some(
          (request) => request.state === 'pending'
        )
      ) {
        return;
      }
      // Queue placement imports the WS handlers, which consume this attachment.
      const { recoverSubmittedPlacements } = await import('./queue-place.js');
      await recoverSubmittedPlacements(
        workspace,
        runtime.queueStore,
        (_workspace, id) => admission.check(id, true),
        (_workspace, id) => bd.readIssue(id)
      );
    },
    store: runtime.queueStore,
    workspace: workspace_root,
    interactiveLauncher: runtime.interactiveLauncher,
    interactiveTmuxSession: () => interactiveTmuxSessionName(getConfig, log),
    externalWait: {
      ...runtime.externalWaitStore,
      onCompletion: (ws, record) =>
        EXTERNAL_WAIT_HOOKS.get(runtime)?.get(ws)?.onCompletion(record),
      // The SAME [관찰 중단] the card button runs, so a ✕ withdrawal of an
      // external-job attempt also unsets the bead's `external_wait` key —
      // through the bead id when the wait record itself is gone.
      stop: (ws, wait_id, bead_id) =>
        runtime.externalWait.stop(ws, wait_id, bead_id)
    },
    // The workspace's ONE bead-history writer (record-timeline-retention §5) —
    // the same instance the queue store was registered with above, never a
    // second one.
    timeline,
    execPresetCoordinator: runtime.execPresetCoordinator,
    // The account default layer lives in `bd kv`, which the preset
    // coordinator's synchronous workspace resolution cannot reach (UI-d3cb
    // §5.1). Bound the same way `runtime.js` binds the coordinator's own pair,
    // and overridable on the SAME seam as `options.bd`: a stubbed bd would
    // otherwise leave this one channel talking to the real CLI.
    kvGet:
      options.kvGet ||
      ((/** @type {string} */ workspace, /** @type {string} */ key) =>
        kvGetJson(key, { cwd: workspace })),
    makeRunner,
    accountCatalog,
    // The agy-auth slots an exhausted Gemini quota may switch to between runs
    // (agy-runtime §3.5); the switch takes the credential-change flag.
    agyPolicy: agyActiveAccount,
    // The last Claude switch, so an accountless attempt's error settled right
    // after it lands on the account it ran on (UI-btp3 §4.1).
    recentClaudeSwitch,
    // The server-global credit settings the Codex switch's credit pass reads
    // (UI-9y1k §4.2).
    codexCredit: options.codexCredit || codexCreditStore(),
    recoverCodexLimit: options.recoverCodexLimit,
    providerHealth: {
      /**
       * Forward a durable hold transition after the controller is bound.
       *
       * @param {string} workspace
       */
      sync(workspace) {
        providerHealth?.sync(workspace);
      },
      /** @param {string} target_id */
      async probeClaudeReviews(target_id) {
        await providerHealth?.probeClaudeReviews(target_id);
      }
    },
    // The WHOLE bd surface, `createBdMetadata`'s readers included. `readIssue`
    // rides it as the scheduler's only reader of a bead's outgoing `blocks`
    // edges (2026-08-28 worker-prerequisite-wait-tier spec §4.2); an injected
    // stub without it simply cannot prove that ending, which is the optional
    // dep's contract.
    bd,
    worktree,
    verify,
    quickfixLanding,
    observeRetryPr: (input) => prPoller.observeRetryPr(input),
    sessionLog: runtime.sessionLog,
    usage: runtime.usageStore,
    workerSessionObservations: runtime.workerSessionObservations,
    delegation: runtime.delegationStore,
    admission,
    // Dispatch-time re-resolution (worker-base-scope-alignment §1): the cut and
    // the admission pin are taken from a base read HERE, not one captured at
    // attachment construction.
    resolveBase,
    // The DETECTION layer's git runner (UI-8mvc §3, UI-1xcd §4). The post-hoc
    // base invariant asks its reachability question with the SAME git runner
    // the base resolver uses, so the observation can never disagree with the
    // base it is judging, and unwiring it here is what turns the detection
    // layer back into unit-test-only code. The `gh` adapter is no longer part
    // of that judgment: a landing is proven by the attempt's own push record.
    gitRun,
    // The dotfiles root for the dispatch facts card (harness-reduction spec
    // D1). Resolved through the INSTALLED skill's git root rather than a
    // path-depth guess, because the deployed layout
    // (`dotfiles/.worktrees/.repo-ops-deploy/src/shared/skills/flow/workflow`)
    // and a development checkout sit at different depths. Reading nothing from
    // the repo keeps ADR 0012 intact — only its location is observed.
    resolveDotfilesRoot: () =>
      resolveDotfilesRoot({ run: baseGitRun, homeDir: os.homedir() }),
    notify,
    // The direction-conflict park trigger (UI-7uid §3.1). Process-wide, like
    // every other runtime singleton: its duplicate guard is a tmux pane marker,
    // which is one truth for the whole machine.
    directionInquiry: runtime.directionInquiry,
    // The automatic failure conversation of a terminal dispatch residue
    // disposition failure (UI-68r5 §3.2) — the same launcher every other
    // failure conversation goes through.
    failureConversation: runtime.failureConversation,
    // The fix-Bead observation (UI-8ufc): discovered-from dependents of a
    // failed row's Bead across every registered rig, read-only.
    observeDiscoveredFrom: (targets, ws) =>
      queryDiscoveredFromDependents(targets, ws),
    // The Worker exits a failure conversation's `인계` runs (UI-18a5 §3.4):
    // the SAME owners the row's `[워커로 이어가기]` and `[머지]` clicks reach,
    // bound late because both are built after the scheduler.
    conversationExits: {
      retryCleanup: (_ws, bead_id, options) =>
        prActions
          ? prActions.retryCleanup(bead_id, options)
          : Promise.resolve({ ok: false, reason: 'no_attachment' }),
      // The coverage resume (UI-8ufc): a cleanup row whose failed deploy a
      // later success covered closes through the closure half, with no retry
      // authority and no new deploy run.
      resumeCoveredCleanup: (_ws, bead_id, operation_id) =>
        prActions
          ? prActions.resumeCoveredCleanup(bead_id, operation_id)
          : Promise.resolve({ ok: false, reason: 'no_attachment' }),
      retryDiscard: (_ws, operation_id) =>
        discardCoordinator.retry(operation_id),
      enqueueMerge: async (ws, bead_id, reverify) => {
        if (!reverify) {
          return enqueueWorkerManualMerge(ws, {
            bead_id,
            expected_revision: runtime.queueStore.snapshot(ws).revision
          });
        }
        if (!prActions) {
          return { ok: false, reason: 'no_attachment' };
        }
        return prActions.enqueueAutoReverify(bead_id, reverify);
      },
      // A repo-operation conversation's `인계` (UI-jbl1 §3.3): the SAME entry
      // as the `[배포 실행]` re-click, which reads the declaration at the
      // fetched base tip.
      rerunManualDeploy: async (_ws, options) => {
        const result = await repoOperationCoordinator.runManualDeploy(options);
        return result.ok
          ? { ok: true, reason: null }
          : { ok: false, reason: result.reason };
      },
      // A manual verify's fix wait repeats the same `[검증 실행]` entry. One
      // request id names one run, so asking again starts nothing new. Nobody
      // clicked it, so a verify opt-out refuses it as it does the deploy rerun.
      rerunManualVerify: async (ws, { request_id }) => {
        if (runtime.queueStore.snapshot(ws).repo_ops_opt_out?.verify) {
          return { ok: false, reason: 'verify_opted_out' };
        }
        const result =
          await repoOperationCoordinator.requestManualVerify(request_id);
        return result.ok
          ? { ok: true, reason: null }
          : { ok: false, reason: result.reason };
      }
    },
    backupFreshResidue: (identity, input) =>
      discardCoordinator.backupFreshResidue(identity, input),
    // The external-row evidence the attempt-less conflict dispatch stands on
    // (UI-w0hi §1) — the SAME registry the poller refreshes and the merge click
    // reads, so a dispatch can never disagree with the row that was clicked.
    externalPrs: {
      get: (/** @type {string} */ ws_key, /** @type {string} */ bead_id) =>
        runtime.externalPrs.get(ws_key, bead_id)
    },
    disposition: {
      /**
       * @param {{ workspace: string, attempt_id: string, bead_id: string, kind: string, prior_receipt?: string|null, target_base?: string|null }} input
       */
      complete(input) {
        return reviseDisposition
          ? reviseDisposition.complete(input)
          : Promise.resolve({ ok: false, reason: 'no_disposition_dep' });
      },
      /**
       * @param {string} bead_id
       */
      release(bead_id) {
        reviseDisposition?.release(bead_id);
      }
    },
    reviewSession: {
      /**
       * @param {{ workspace: string, attempt_id: string, bead_id: string, session_ok: boolean, reason?: string|null }} input
       */
      complete(input) {
        return reviewSession
          ? reviewSession.complete(input)
          : Promise.resolve({ ok: false, reason: 'no_review_session_dep' });
      }
    },
    onCompletionAttemptSettled(input) {
      return completionIntent
        ? completionIntent.attemptSettled(input)
        : Promise.resolve();
    },
    recoverConflict: (root) =>
      completionActionDriver?.recoverConflict?.(root) ??
      Promise.resolve('wait'),
    verifyRepair: {
      readPr: (bead_id, pr_url, head) =>
        prActions?.readRepairTarget(bead_id, pr_url, head) ??
        Promise.resolve({ pr: null, reason: 'pr_observation_unavailable' }),
      hold: (pr_url, repair, reason) =>
        completionActionDriver?.holdVerifyRepair(pr_url, repair, reason)
    },
    probePid,
    ...(processController ? { processController } : {}),
    sessionMonitors,
    notifyQueueChanged: (ws_key) => emitQueueChanged(ws_key)
  });

  const stopExternalWaitHooks = bindExternalWaitHooks({
    runtime,
    workspace: keyFor(workspace_root),
    repo,
    scheduler,
    notifier: notify
  });

  // The process's ONE probe controller (UI-3v1h §5.4); this attachment only
  // registers the collaborators a release runs for its own workspace.
  providerHealth =
    options.providerHealth ||
    sharedProviderHealth(runtime, {
      accountCatalog,
      spawn_impl: options.spawn_impl
    });
  if (typeof providerHealth.register === 'function') {
    providerHealth.register(keyFor(workspace_root), {
      repo,
      timeline,
      notify,
      onPending: (workspace) => scheduler.consumeProviderAutoResume(workspace),
      canResumeClaudeReview: scheduler.canResumeClaudeReview,
      onSwitchReady: (workspace, accounts) =>
        scheduler.reevaluateProviderSwitches(workspace, accounts),
      tick: (workspace) => scheduler.tick(workspace)
    });
  }
  // A global hold change is a queue change for every attached workspace
  // (UI-3v1h §5.5): the Worker fanout, the monitor, and the wait judge all
  // re-read the effective hold. Deferred so a hold entry's global write is
  // not announced before its queue write lands.
  const stopProviderHoldFanout = runtime.queueStore.providerHolds.onChange(
    () => {
      queueMicrotask(() => emitQueueChanged(keyFor(workspace_root)));
    }
  );

  /** @type {(() => void)|null} */
  let leaveProviderNotices = null;
  function stopProviderNotices() {
    leaveProviderNotices?.();
    leaveProviderNotices = null;
  }
  /**
   * Let the provider posts follow this workspace (UI-r7q6). They read its queue,
   * so this comes after the record migration. The scheduler and the prober tell
   * them of each hold and resume; the queue event covers what a person does.
   */
  function startProviderNotices() {
    stopProviderNotices();
    const key = keyFor(workspace_root);
    const leave = runtime.providerNotices.register(key, {
      queue: () => runtime.queueStore.snapshot(workspace_root),
      notifier: notify,
      title: (bead_id) =>
        runtime.titleCache.ensureTitle(workspace_root, bead_id),
      accounts: async (runner) => {
        const listed =
          runner === 'claude'
            ? await accountCatalog.listClaude()
            : runner === 'codex'
              ? await accountCatalog.listCodex()
              : null;
        return listed?.ok ? listed.accounts : null;
      },
      // Only a repository with issue threads puts a question there.
      asked: async (bead_id) =>
        noticeOwner.getCutover().continuity
          ? threadQuestions.ofIssue(bead_id)
          : null
    });
    const unsubscribe = onQueueChanged((changed) => {
      if (keyFor(changed) === key) {
        runtime.providerNotices.changed(key);
      }
    });
    leaveProviderNotices = () => {
      unsubscribe();
      leave();
    };
  }

  const discardCoordinator =
    options.discardCoordinator ||
    createDiscardCoordinator(
      {
        workspace: keyFor(workspace_root),
        repo,
        store: runtime.queueStore,
        gh,
        bd,
        worktree,
        gitRun,
        scheduler,
        archive: recoveryArchive,
        processController,
        notify,
        // The automatic failure conversation (UI-jbl1 §3.1).
        failureConversation: runtime.failureConversation,
        sessionLog: runtime.sessionLog,
        revertBuilder: createRevertBuilder({ gitRun }),
        verifyRevert: async (
          /** @type {{ worktree: string, base_sha: string }} */ input
        ) => {
          const resolved = await resolveVerify({ sha: input.base_sha });
          if (resolved.state === 'absent') {
            return { ok: true };
          }
          if (resolved.state !== 'resolved') {
            return {
              ok: false,
              reason: resolved.reason || 'repo_ops_config_invalid'
            };
          }
          const result = await runShell(
            resolved.value.cmd[0],
            resolved.value.cmd.slice(1),
            {
              cwd: input.worktree,
              timeout_ms: resolved.value.timeout_ms
            }
          );
          return result.code === 0
            ? { ok: true }
            : { ok: false, reason: 'verify_cmd_failed' };
        },
        rollbackBaseSync: (
          /** @type {Parameters<NonNullable<typeof prActions>['rollbackBaseSync']>[0]} */ refs
        ) =>
          prActions
            ? prActions.rollbackBaseSync(refs)
            : Promise.resolve({
                ok: false,
                reason: 'rollback_cleanup_unwired'
              }),
        rollbackVerify: (
          /** @type {string} */ bead_id,
          /** @type {string} */ base_sha
        ) =>
          prActions
            ? prActions.rollbackVerify(bead_id, base_sha)
            : Promise.resolve({
                ok: false,
                reason: 'rollback_cleanup_unwired'
              }),
        external: {
          get: (/** @type {string} */ ws_key, /** @type {string} */ bead_id) =>
            runtime.externalPrs.get(ws_key, bead_id)
        },
        actionInFlight: (/** @type {string} */ bead_id) =>
          prActions?.isInFlight(bead_id) === true,
        notifyChanged: (/** @type {string} */ ws_key) =>
          emitQueueChanged(ws_key)
      },
      { resolveBase }
    );

  // REVISE-parking disposition (UI-hs11 §3.2–§3.4): the two human clicks that
  // dispose of a bead parked at `awaiting_user=spec_review_stale:revise`.
  // Wired with the SAME queue store, parking-observation cache, lock manager
  // and scheduler the decoration and dispatch use, so a click can never act on
  // a different view of the world than the badge it followed.
  reviseDisposition =
    options.reviseDisposition ||
    createReviseDisposition({
      workspace: keyFor(workspace_root),
      repo,
      store: runtime.queueStore,
      bd: createBdMetadata({ cwd: workspace_root }),
      parked: runtime.reviseParked,
      scheduler,
      locks: runtime.locks,
      gitRun,
      notifyChanged: (/** @type {string} */ ws_key) => emitQueueChanged(ws_key)
    });

  // The `[리뷰 후 머지]` click (UI-d7fy §5). It reads the SAME queue store the
  // gate holds the row in and re-observes through the SAME `prActions` the
  // click bound its authority with, so the verdict can never describe a
  // different PR than the button did.
  reviewSession =
    options.reviewSession ||
    createReviewSession({
      workspace: keyFor(workspace_root),
      store: runtime.queueStore,
      bd: createBdMetadata({ cwd: workspace_root }),
      scheduler,
      observeReviewReceipt: (/** @type {string} */ bead_id) =>
        prActions
          ? prActions.observeReviewReceipt(bead_id)
          : Promise.resolve({ ok: false, reason: 'no_attachment' }),
      // The attempt's own pre-push record, which the completion verdict reads
      // to tell a head THIS session moved from one that moved under it
      // (2026-08-28 auto-review-dispatch spec §5.2). Read here rather than in
      // the scheduler because the verdict, not the launcher, owns the question.
      guardHook: { readPushLog },
      kick: () => kickWorkerMergeQueue(workspace_root),
      onSharedReview: async (bead_id) => {
        await completionActionDriver?.onSharedReview(bead_id);
      },
      resumeAcceptance: async (bead_id) => {
        await prActions?.resumeMigratedClosure(bead_id);
      },
      notifyChanged: (/** @type {string} */ ws_key) => emitQueueChanged(ws_key)
    });

  const auto_advance_restore = createAutoAdvanceRestoreController({
    runtime_identity: options.runtime_identity,
    workspace: keyFor(workspace_root),
    repo,
    store: runtime.queueStore,
    locks: runtime.locks,
    notifyChanged: emitQueueChanged,
    tick: (workspace) => scheduler.tick(workspace),
    log
  });

  // The periodic reconcile pass. `createPoller` is reused for the unref'd
  // interval and its double-start guard, but its gate is a SUBSCRIBER gate and
  // reconcile must run without one: the state needing recovery most is a
  // just-restarted workspace with auto_advance OFF and nobody watching the
  // Worker tab (worker-detached-session-reconcile §2). Hence the constant 1.
  const reconciler = createPoller({
    intervalSeconds: RECONCILE_INTERVAL_SECONDS,
    getClientCount: () => 1,
    onTick: () => {
      const ws_key = keyFor(workspace_root);
      // Ahead of the delivery, which carries what this writes to the hub.
      noticeOwner.observe();
      void workerDelivery
        .refresh()
        .catch(() => log('Worker delivery status unavailable'));
      void scheduler
        .checkDirectPrerequisites(ws_key)
        .catch(() => log('direct prerequisite scan unavailable'));
      Promise.resolve(scheduler.reconcile(ws_key)).catch((err) => {
        log('reconcile pass failed for %s: %o', ws_key, err);
      });
      Promise.resolve(repoOperationCoordinator.reconcile(ws_key))
        .then(() => {
          scheduler.observeQuickfixDeployWaits(ws_key);
          return auto_advance_restore.restore();
        })
        .catch((err) => {
          log('repo-operation reconcile pass failed for %s: %o', ws_key, err);
        });
    }
  });
  const verification_poller = createPoller({
    intervalSeconds: 5,
    getClientCount: () => 1,
    onTick: () => {
      void scheduler
        .pollVerification(keyFor(workspace_root))
        .catch(() => log('verification handoff unavailable'));
    }
  });
  // The session-owned human-needed rows of this workspace (UI-gske §3.2):
  // observed on the conversation pass below, resumed with the same session id.
  const sessionInquiry =
    options.sessionInquiry ||
    createSessionInquiryRuntime({
      workspace: keyFor(workspace_root),
      store: runtime.queueStore,
      launcher: runtime.interactiveLauncher,
      ownerLiveness: createOwnerLiveness({
        fs: nodeFs,
        run: (argv, run_options) =>
          runShell(argv[0], argv.slice(1), run_options),
        sessionsDir: path.join(os.homedir(), '.claude', 'sessions'),
        log
      }),
      autoLaunchEnabled: () =>
        runtime.failureConversation?.autoLaunchEnabled?.() === true,
      tmuxSession: () => interactiveTmuxSessionName(getConfig, log),
      run: (argv, run_options) => runShell(argv[0], argv.slice(1), run_options),
      notifyChanged: (ws_key) => emitQueueChanged(ws_key),
      notify,
      discordUrlOf: (session_id) =>
        runtime.interactiveLauncher?.readBridgeThreads?.()?.get(session_id)
          ?.url || null
    });

  // The interactive-session pass (UI-6pif §3.4) on its own 30 s cadence, with
  // the same subscriber-less gate: a settled bead's window must close whether
  // or not anyone is watching the Worker tab. The session-inquiry rows ride
  // the same tick but not the same pass: a failed tmux listing ends that pass
  // early, and the ref observation must not stop with it.
  const interactive_reconciler = createPoller({
    intervalSeconds: INTERACTIVE_RECONCILE_INTERVAL_SECONDS,
    getClientCount: () => 1,
    onTick: () => {
      const ws_key = keyFor(workspace_root);
      repoOperationCoordinator.refreshNotices();
      Promise.resolve(scheduler.reconcileInteractiveSessions(ws_key))
        .catch((err) => {
          log('interactive reconcile pass failed for %s: %o', ws_key, err);
        })
        .then(() => sessionInquiry.reconcile())
        .catch((err) => {
          log('session-inquiry reconcile pass failed for %s: %o', ws_key, err);
        });
    }
  });

  // Keep runtime.status()'s running_count in sync with THIS scheduler.
  runtime.setRunningCountProvider(() => scheduler.runningCount());

  /**
   * Which exact commit a compatibility resolution reads from.
   *
   * @typedef {Object} OpsPin
   * @property {string|null} [sha] - The exact repository commit whose
   * declaration authorizes a compatibility run. Omission is inert.
   * @property {boolean} [force] - Retained caller shape; ignored.
   */

  /**
   * Compatibility runner input from one exact pinned repository declaration.
   * Pre-merge poll/click paths use RepoOperationCoordinator directly.
   *
   * @param {OpsPin} [pin]
   * @returns {Promise<any>}
   */
  const resolveVerify = async (pin = {}) => {
    if (typeof pin.sha !== 'string') {
      return { state: 'absent' };
    }
    try {
      const policy = /** @type {any} */ (
        await repoOperationCoordinator.hasConfig(pin.sha)
      );
      if (!policy.ok) {
        return { state: 'invalid', reason: policy.code };
      }
      if (typeof policy.verify_script_path !== 'string') {
        return { state: 'absent' };
      }
      return {
        state: 'resolved',
        source: 'repo_ops',
        value: {
          cmd: [policy.verify_script_path],
          timeout_ms: policy.verify_timeout_ms
        }
      };
    } catch (err) {
      log('verify resolution failed for %s: %o', repo, err);
      return { state: 'invalid', reason: 'repo_ops_config_invalid' };
    }
  };

  /**
   * Monotonic counter ordering overlapping {@link refreshExternalPrs} calls:
   * only the newest scan in flight may apply its result.
   */
  let external_scan_generation = 0;
  // A running review can hide a session PR from the registry. Only a fresh
  // scan before that filter can confirm that it left PR wait.
  /** @type {{ started_at: number, waiting_ids: Set<string> }|null} */
  let session_pr_scan = null;

  /**
   * The beads the worker itself is running, which the external scan must never
   * register (UI-b8n8). `null` means the set could not be read at all — the
   * caller treats that as fail-closed, not as an empty set.
   *
   * @returns {Set<string>|null}
   */
  function externalProtectedIds() {
    try {
      return scheduler.externalProtectedBeadIds(keyFor(workspace_root));
    } catch (err) {
      log(
        'external protection set unreadable for %s: %o',
        keyFor(workspace_root),
        err
      );
      return null;
    }
  }

  /**
   * The receipt fields ONE scanned external row carries into the registry
   * (UI-17mj §2.2).
   *
   * An external bead has no worker attempt, so nothing ever recorded a
   * `receipt_check` for it — the badge only appeared once a conflict-resolution
   * attempt happened to finish, and then kept showing that attempt's verdict
   * even after the metadata was corrected. The scan is the observation that has
   * always been missing, and it is cheap: `head: null` means no git probe, and
   * the metadata came along with the scan the poller already made.
   *
   * `receipt_key` is what keeps it cheap ACROSS ticks — a re-check happens only
   * when one of the nine backing keys actually changed, so a steady lane costs
   * one string compare per row per tick.
   *
   * DISPLAY ONLY. The merge gate re-checks live on the click, and never reads
   * this.
   *
   * @param {import('./bd-metadata.js').ExternalPrScanRow} row
   * @returns {Promise<{ receipt_key: string|null, receipt_check?: import('./receipt-check.js').ReceiptCheckResult|null }>}
   */
  async function observedReceiptFor(row) {
    const metadata =
      row.metadata && typeof row.metadata === 'object' ? row.metadata : null;
    if (!metadata) {
      // The legacy `scanBeads` shape carries no metadata at all. Nothing was
      // observed, so nothing is claimed.
      return { receipt_key: null, receipt_check: null };
    }
    const receipt_key = JSON.stringify(
      RECEIPT_METADATA_KEYS.map((key) => metadata[key] ?? null)
    );
    const prior = runtime.externalPrs.get(keyFor(workspace_root), row.bead_id);
    if (prior && prior.receipt_key === receipt_key) {
      // Unchanged backing: `undefined` tells the registry to carry the previous
      // observation over rather than blank it.
      return { receipt_key };
    }
    try {
      return {
        receipt_key,
        receipt_check: await checkReceipts({
          metadata,
          baseline: null,
          lineage: null,
          defaults: receiptDefaultsFrom(loadExecutionDefaults()),
          head: null
        })
      };
    } catch (err) {
      log('external receipt check threw for %s: %o', row.bead_id, err);
      return { receipt_key, receipt_check: receiptProbeError('check_threw') };
    }
  }

  /**
   * The closed-bead scan rows whose bead still sits in this workspace's durable
   * `pr_wait` lane.
   *
   * @param {import('./bd-metadata.js').ExternalPrScanRow[]|undefined} rows
   * @returns {import('./bd-metadata.js').ExternalPrScanRow[]}
   */
  function closedPrWaitRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
      return [];
    }
    const waiting = new Set(
      runtime.queueStore
        .snapshot(keyFor(workspace_root))
        .pr_wait.map((entry) => entry.bead_id)
    );
    return rows.filter((row) => waiting.has(row.bead_id));
  }

  /**
   * Re-derive the workspace's EXTERNAL PR rows from bd (UI-7agi §1): every
   * `resolved` bead still carrying a `metadata.pr_url`. Memory only — nothing
   * is written into `queue.json`, because none of these beads ran here.
   *
   * A bd that cannot be read THROWS out of `scanBeads`; the caller (the poller
   * pass) logs and keeps the previous rows, so a transient bd failure does not
   * blank the lane.
   *
   * The same scan also carries every bead's status, which this pass hands to
   * the scheduler's closed-queue sweep (UI-m6bg §확정 트리거). That is the
   * `auto_advance`-independent cleanup trigger: it rides the poller's existing
   * subscriber gate and cadence and spends no `bd` process of its own, so an
   * idle server sweeps exactly as often as it scans bd — never.
   *
   * The sweep is fenced in its own try/catch. The registry has already been
   * replaced successfully by then, and a sweep failure escaping here would read
   * to the poller's catch as an external-scan failure it should keep stale rows
   * for.
   *
   * The scan's `resolved` + `pr_url` condition matches a bead THIS worker is
   * still running: a session writes both keys at PR Delivery, while its process
   * is alive and its attempt unfinished. Registering it would put a live bead in
   * the merge lane — auto-merge takes it, post-merge `branch_cleanup` deletes a
   * worktree the session is still using, and the session's own verify then finds
   * no OPEN PR and records the finished work as `pr_missing` (UI-b8n8 §접근 A).
   * So worker-owned beads are filtered out before the registry is replaced; the
   * protected set is the scheduler's, including the stop-teardown fence.
   *
   * The judgment is a SYNCHRONOUS read of the queue snapshot, for the same
   * reason `sweepClosedQueue` is synchronous: nothing can dispatch between the
   * exclusion and the registration. The receipt observation (UI-17mj §2.2) is
   * the one awaited step inside the pass, so the protection set is read a
   * SECOND time after it — the deciding read is the one with no await left
   * between itself and `replace`.
   *
   * Overlapping calls are ordered by generation, not by completion. The poller
   * releases its own re-entrancy fence only AFTER this await, and the manual
   * refresh paths (`prepare`, {@link refreshWorkspaceExternalPrs}) are outside
   * it entirely, so an older scan can settle last. Applying its result would
   * publish stale rows — and, now that the sweep rides the same response, would
   * move a REOPENED bead to `done` off a `closed` reading a newer scan already
   * superseded. `done` is not draggable back, so that mistake is not recoverable
   * from the UI. A superseded `prepare` therefore returns with the registry one
   * generation behind its own scan; the worst that costs is a conflict dispatch
   * refused as a non-member, which is the fail-closed side.
   *
   * @returns {Promise<void>}
   */
  async function refreshExternalPrs() {
    if (typeof bd.scanBeads !== 'function') {
      return;
    }
    const generation = ++external_scan_generation;
    const started_at = Date.now();
    const {
      pr_rows,
      deferred_pr_rows,
      closed_pr_rows,
      delivery_rows,
      statuses,
      fresh
    } = await bd.scanBeads();
    if (generation !== external_scan_generation) {
      return;
    }
    if (fresh === false) {
      return;
    }
    const waiting_rows =
      /** @type {import('./bd-metadata.js').ExternalPrScanRow[]} */ (pr_rows);
    session_pr_scan = {
      started_at,
      waiting_ids: new Set(waiting_rows.map((row) => row.bead_id))
    };
    // The foreign target of EVERY scanned PR Bead (UI-k467 §3.1): the rows
    // registered below exclude a Bead the Worker owns, but a Worker-delivered
    // `pr_wait` row is observed through the same pins. A deferred PR Bead
    // keeps its target too — its PR stays observed while the row is hidden
    // (UI-0d9i §3.4) — but never enters the registry below.
    runtime.externalPrs.replaceTargets(keyFor(workspace_root), [
      ...waiting_rows,
      ...(Array.isArray(deferred_pr_rows) ? deferred_pr_rows : []),
      // A closed bead still holding a durable `pr_wait` row keeps its target,
      // so the poller can read its PR before retiring the row (UI-26du).
      ...closedPrWaitRows(closed_pr_rows)
    ]);
    // The same generation's statuses are the PR 대기 projection's material
    // (UI-0d9i §3.4): a row whose Bead reads `deferred` is hidden on the wire.
    runtime.externalPrs.replaceStatuses(keyFor(workspace_root), statuses);
    const protected_ids = externalProtectedIds();
    if (protected_ids === null) {
      // Fail-closed: with no protection set the exclusion cannot be decided, and
      // registering the whole scan is exactly the unsafe side. The previous rows
      // stay for one pass. The sweep below is independent of the registry and
      // still runs — it is the caller's own `statuses` read.
      log(
        'external registry left stale for %s (no protection set)',
        keyFor(workspace_root)
      );
    } else {
      /** @type {string[]} */
      const excluded = [];
      /** @type {{ bead_id: string, pr_url: string, pr_number: number|null, receipt_key?: string|null, receipt_check?: import('./receipt-check.js').ReceiptCheckResult|null, foreign_pins?: Record<string, unknown>|null }[]} */
      const rows = [];
      for (const row of waiting_rows) {
        if (protected_ids.has(row.bead_id)) {
          excluded.push(row.bead_id);
          continue;
        }
        rows.push({
          bead_id: row.bead_id,
          pr_url: row.pr_url,
          pr_number: parsePrNumber(row.pr_url),
          foreign_pins: row.metadata || null,
          ...(await observedReceiptFor(row))
        });
      }
      if (generation !== external_scan_generation) {
        // The receipt observations above are awaited, so a newer scan can have
        // overtaken this one meanwhile. The generation fence has to be re-read
        // AFTER them for the same reason it exists at all: an older scan may
        // never publish its rows, and it may not run the sweep below off them
        // either.
        return;
      }
      // The exclusion is re-decided here, against a set read with NOTHING
      // awaited between it and the replace. The observations above are the only
      // awaits in this pass, but they are enough for a dispatch to land
      // meanwhile, and registering a bead the worker just claimed is exactly
      // the accident UI-b8n8 closed.
      // The origin slug the foreign-repository mark compares against
      // (UI-lpg1). Resolved with the receipt observations, before the fence:
      // it is one cached `git remote get-url` read, and an unresolvable origin
      // (null) marks nothing — the PR read fails closed on its own then.
      /** @type {string|null} */
      let origin_slug = null;
      if (typeof gh.repoSlug === 'function') {
        try {
          origin_slug = await gh.repoSlug(repo);
        } catch {
          origin_slug = null;
        }
      }
      if (generation !== external_scan_generation) {
        return;
      }
      const owned_now = externalProtectedIds();
      if (owned_now === null) {
        log(
          'external registry left stale for %s (no protection set)',
          keyFor(workspace_root)
        );
      } else {
        const registered = rows.filter((row) => {
          if (owned_now.has(row.bead_id)) {
            excluded.push(row.bead_id);
            return false;
          }
          // A row a person took down stays down until the Bead is placed
          // again or names another PR (worker-force-api §3 `remove`).
          return !runtime.queueStore.prStaysDropped(
            keyFor(workspace_root),
            row
          );
        });
        if (excluded.length > 0) {
          // Normal operation, not an anomaly — logged only so the lane's
          // absence is explainable.
          log(
            'external scan skipped worker-owned beads for %s: %s',
            keyFor(workspace_root),
            excluded.join(', ')
          );
        }
        runtime.externalPrs.replace(keyFor(workspace_root), registered, {
          origin_slug
        });
        // A registration emits nothing, and without demand no pass follows it
        // (UI-yvny §3).
        void prPoller
          .settleEntries()
          .catch((err) =>
            log('merge decision of a session PR not settled: %o', err)
          );
      }
    }
    try {
      scheduler.sweepClosedQueue(keyFor(workspace_root), statuses);
    } catch (err) {
      log('closed-queue sweep failed for %s: %o', keyFor(workspace_root), err);
    }
    // Past every generation fence, and not awaited: this pass waits for neither
    // the notices' lookups nor their posts.
    if (delivery_rows) {
      void directSessionNotices.observe(delivery_rows);
    }
  }

  const directSessionNotices = createDirectSessionNotices({
    workspace: keyFor(workspace_root),
    repo,
    store: runtime.queueStore,
    notices: runtime.channelNotices,
    notify,
    gh,
    gitRun,
    mergeInFlight: (bead_id) => prActions?.isInFlight(bead_id) === true
  });

  // The PR-wait actions (worker-phase2 §6): the authoritative [머지] click, the
  // single post-merge cleanup, and [폐기]. Built with the SAME gh adapter,
  // observation cache, worktree manager and scheduler the poller and dispatch
  // use, so a click can never act on a different view of the world than the
  // badges it followed.
  const landing_turns = createLandingTurns(keyFor(workspace_root));
  prActions = createPrActions({
    landingTurns: landing_turns,
    reviewSharedCompletion: (bead_id, landing, key) =>
      reviewSession
        ? reviewSession.startAcceptance(bead_id, landing, key)
        : Promise.resolve({ ok: false, reason: 'no_attachment' }),
    workspace: keyFor(workspace_root),
    repo,
    store: runtime.queueStore,
    gh,
    observations: runtime.prObservations,
    activity: runtime.activityStore,
    bd,
    // The SAME lock manager the WS defer/revive handlers hold the Bead's defer
    // lock in, so an observed-merge cleanup and a [보류로 전환] serialize
    // (UI-0d9i §3.4).
    locks: runtime.locks,
    // The external row lookup the relaxed `pr_wait` guard stands on (UI-7agi §4).
    external: {
      get: (/** @type {string} */ ws_key, /** @type {string} */ bead_id) =>
        runtime.externalPrs.get(ws_key, bead_id),
      // Retiring the row at cleanup success (UI-wwby §1) closes the stale window
      // in which a merged bead could be re-enrolled as an external candidate.
      drop: (/** @type {string} */ ws_key, /** @type {string} */ bead_id) =>
        runtime.externalPrs.drop(ws_key, bead_id)
    },
    worktree,
    gitRun,
    scheduler,
    // The merge gate's EXPECTED base (worker-base-scope-alignment §5). The gate
    // compares an expectation against GitHub's observed `baseRefName`, so the
    // expectation may never be derived from an observation.
    resolveBase,
    resolveVerify,
    runVerify: (/** @type {any} */ input) =>
      runVerifyAtSha({ ...input, worktree, git: gitRun }),
    repoOperations: repoOperationCoordinator,
    notifyChanged: (/** @type {string} */ ws_key) => emitQueueChanged(ws_key),
    // The SAME notifier the scheduler pushes attempt transitions through, so
    // the merge that closes a bead lands in the same channel as its start and
    // its PR (UI-9rrk).
    notify,
    // The workspace's ONE timeline writer, for the line a post-merge cleanup
    // that backed up leftover content leaves (UI-w2ou §3.4).
    timeline,
    // The once-recorded `foreign_handoff` push of a pinned foreign PR the
    // click, the queue or the post-merge tail hands to a person (UI-k467 §3.7).
    announceForeignHandoff: (input) => foreignHandoff.announce(input),
    announceCleanupInterruption: (bead_id) =>
      cleanupInterruption.announce(bead_id)
  });

  // The one-shot legacy-state migration (master spec §11). It converts durable
  // state only; the lane resume that follows it at startup is what asks the
  // coordinator for the operations that conversion implies.
  const repoOperationMigration =
    options.repoOperationMigration ||
    createRepoOperationMigration({
      workspace: keyFor(workspace_root),
      repo,
      store: runtime.queueStore,
      gitRun,
      cleanupFacts: (/** @type {string} */ bead_id) =>
        prActions.cleanupFacts(bead_id),
      repoOperations: repoOperationCoordinator,
      resumeClosure: (/** @type {string} */ bead_id) =>
        prActions.resumeMigratedClosure(bead_id)
    });

  // The one push of a merge-queue GitHub hold (UI-aui8 §3.6, §3.8). The merge
  // queue and the completion driver write the same hold record and its
  // marker, so both send through this one sender. A hold entered on the first
  // PR read has no observed PR yet, so the PR the queue itself records names it.
  const announceGithubHold = (
    /** @type {import('./merge-queue.js').GithubHoldNotice} */ notice
  ) => {
    const ws_key = keyFor(workspace_root);
    const observed_url =
      runtime.prObservations.get(ws_key, notice.bead_id)?.pr?.url || null;
    return notify.githubHold({
      ...notice,
      pr_url:
        observed_url ||
        resolvePrRef(
          runtime.queueStore.snapshot(ws_key),
          notice.bead_id,
          runtime.externalPrs.get(ws_key, notice.bead_id)
        )?.url ||
        null,
      repo
    });
  };

  // The sequential merge driver (UI-5v7d §2). It is the ONLY caller of
  // `prActions.merge()` for a queued item, so it is built with the same actions
  // instance every click routes into — a click queues, this merges. Started by
  // `initWorkerRuntime` (not here) so a constructed-but-uninitialized attachment
  // in a test never reaches `gh`.
  const mergeQueue =
    options.mergeQueue ||
    createMergeQueue({
      workspace: keyFor(workspace_root),
      store: runtime.queueStore,
      activity: runtime.activityStore,
      timeline,
      merge: (
        /** @type {string} */ bead_id,
        /** @type {{ retry_failed_cleanup?: boolean }} */ merge_options = {}
      ) =>
        prActions.merge(bead_id, {
          ...merge_options,
          allow_conflict_resolution: false
        }),
      probeMergeability: (/** @type {string} */ bead_id) =>
        prActions.probeMergeability(bead_id),
      completionGate: (/** @type {string} */ bead_id) =>
        prActions.completionGate(bead_id),
      applyMetadataGate: (root_bead_id, intent, gated) =>
        completionActionDriver?.applyMetadataGate?.(
          root_bead_id,
          intent,
          gated
        ),
      dispatchConflict: (
        /** @type {string} */ bead_id,
        /** @type {{ head_sha: string, base_ref: string|null, head_ref: string|null }} */ approved,
        /** @type {{ queue_bead_id: string, wait_ms: number, manual_authority?: boolean, dispatch_head_sha: string, base_ref: string, head_ref: string }} */ resolution_wait,
        /** @type {{ continuation: 'prior_session'|'fresh_current', decision_token: Record<string, unknown> }|undefined} */ continuation,
        /** @type {(() => boolean)|undefined} */ decided
      ) =>
        prActions.dispatchConflict(
          bead_id,
          approved,
          resolution_wait,
          continuation,
          decided
        ),
      // Whether a still-dirty head already contains its base tip (UI-p49g
      // §4.1) — the evidence that separates a session's failed resolution from
      // one the queue re-conflicted. The production queue picks its deps
      // explicitly, so an unwired seam would charge EVERY re-conflict.
      baseContained: (
        /** @type {string} */ bead_id,
        /** @type {{ base_ref: string, head_ref: string, head_sha: string }} */ input
      ) => prActions.baseContained(bead_id, input),
      observePr: (/** @type {string} */ bead_id) => prActions.prState(bead_id),
      legacySessionSeed: (bead_id) => prActions.legacySessionSeed(bead_id),
      // The head an auto-merge exclusion is pinned to (UI-yk55 §3.3). A cache
      // read only — `observePr` returns `{state, error}` and cannot serve it.
      headSha: (/** @type {string} */ bead_id) =>
        observedHeadSha(keyFor(workspace_root), bead_id),
      verifiedOperation: (/** @type {string} */ bead_id) => {
        const workspace = keyFor(workspace_root);
        const entry = runtime.prObservations.get(workspace, bead_id);
        const receipt = entry?.verify;
        if (
          !receipt ||
          receipt.state !== 'succeeded' ||
          !receipt.operation_id
        ) {
          return null;
        }
        const policy = observationVerifyPolicy(
          entry,
          effectiveVerifyPolicy(
            repoOpsDisplayFor(workspace),
            runtime.queueStore.snapshot(workspace)
          )
        );
        if (
          policy.declaration_state !== 'present' ||
          entry.pr?.state !== 'OPEN'
        ) {
          return null;
        }
        const gate = evaluateMergeGate(entry, {
          review_receipt_state: observedReviewReceiptState(entry),
          verify_receipt_state: repoOpsVerifyReceiptState(policy, receipt),
          receipt_state: { state: 'undecidable', codes: [] }
        });
        // Advisory wake only: the existing merge path rechecks all authority.
        return gate.enabled ? receipt.operation_id : null;
      },
      // Whether the PR poller still OBSERVES this bead (UI-wwby §3). The driver
      // has no other route to the registry, and without it a halt on a head the
      // poller never looks at can never end.
      isExternalRow: (/** @type {string} */ bead_id) =>
        !!runtime.externalPrs.get(keyFor(workspace_root), bead_id),
      conflictDispatchBlocked: (
        /** @type {string} */ queue_bead_id,
        /** @type {string} */ subject_bead_id
      ) =>
        scheduler.queueConflictBlocked(
          keyFor(workspace_root),
          queue_bead_id,
          subject_bead_id
        ),
      // The SAME slot fence, reused for the automatic review dispatch
      // (2026-08-28 auto-review-dispatch spec §4 5번, ADR 0015). The subject is
      // this bead itself: it sits in `pr_wait` and spends no slot of its own,
      // so excusing it is what makes the predicate answer "is there a free
      // slot for one more session".
      reviewDispatchBlocked: (/** @type {string} */ bead_id) =>
        scheduler.queueConflictBlocked(
          keyFor(workspace_root),
          bead_id,
          bead_id
        ),
      // The queue's once-per-head dispatch of the review lineage the
      // `[리뷰 후 머지]` click otherwise has to start by hand (§4 6번).
      reviewSession: {
        startShared: (
          /** @type {Parameters<ReturnType<typeof createReviewSession>['startShared']>[0]} */ input
        ) =>
          reviewSession
            ? reviewSession.startShared(input)
            : Promise.resolve({ ok: false, reason: 'no_attachment' }),
        startAuto: (
          /** @type {{ bead_id: string, head_sha: string, head_ref: string|null, reason: string }} */ input
        ) =>
          reviewSession
            ? reviewSession.startAuto(input)
            : Promise.resolve({ ok: false, reason: 'no_attachment' })
      },
      // Preserve the mutation response as one object: `result_head_sha` is
      // authoritative only at this effect boundary (UI-vkk8 §4).
      updateBase: (/** @type {string} */ bead_id) =>
        prActions.updateBase(bead_id),
      onCompletionResult: (
        /** @type {string} */ root_bead_id,
        /** @type {string} */ subject_bead_id,
        /** @type {any} */ result
      ) =>
        completionActionDriver
          ? completionActionDriver.onMergeResult(
              root_bead_id,
              subject_bead_id,
              result
            )
          : Promise.resolve(),
      // Re-derive the EXTERNAL rows once before the resumed queue's first item
      // (UI-5v7d §2): at boot the registry is empty until something scans bd,
      // and a restored external head would otherwise be refused as a non-member.
      prepare: refreshExternalPrs,
      subscribeQueueChanged: onQueueChanged,
      notifyChanged: (/** @type {string} */ ws_key) => emitQueueChanged(ws_key),
      announceGithubHold,
      log
    });

  // The automatic enroller (UI-yk55 §4). Same lifetime as the driver it feeds,
  // and it never merges anything itself — it only decides what takes a place in
  // the driver's queue. Started by `initWorkerRuntime`, like the driver.
  const autoMerge =
    options.autoMerge ||
    createAutoMerge({
      workspace: keyFor(workspace_root),
      store: runtime.queueStore,
      sessionPrLeftWait: (bead_id, cancelled_at) =>
        session_pr_scan !== null &&
        session_pr_scan.started_at > cancelled_at &&
        !session_pr_scan.waiting_ids.has(bead_id),
      // The enrollment scan is synchronous, so it reads the ladder through the
      // cached projection (UI-kfl4): advisory shortlisting only — every item it
      // queues is re-gated by `gateNow` against a fresh pin before it merges.
      // Opt-out aware (UI-lsti §3): a workspace that skips its declared
      // `[verify]` lane never produces a receipt, so the raw declaration would
      // hold every row at `verify_missing` and auto-merge would never enroll.
      verifyState: () =>
        effectiveVerifyPolicy(
          repoOpsDisplayFor(keyFor(workspace_root)),
          runtime.queueStore.snapshot(keyFor(workspace_root))
        ),
      notifyChanged: (/** @type {string} */ ws_key) => emitQueueChanged(ws_key),
      // Persist alone leaves items in a queue nobody drains (UI-yk55 §4.2).
      kick: () => mergeQueue.kick(),
      subscribeQueueChanged: onQueueChanged,
      log
    });

  const resolvedCompletionActionDriver =
    options.completionActionDriver ||
    createCompletionActionDriver({
      workspace: keyFor(workspace_root),
      store: runtime.queueStore,
      timeline,
      prActions,
      ownerRefusal: (id) =>
        scheduler.sessionOwnerRefusal(keyFor(workspace_root), id),
      bd,
      notifyChanged: (/** @type {string} */ ws_key) => emitQueueChanged(ws_key),
      kickMerge: () => mergeQueue.kick(),
      verifyRepair: {
        headRef: async (bead_id, pr_url) =>
          (await prActions.readVerifyRepairPr(bead_id, pr_url)).pr?.head_ref ??
          null,
        refusal: async (bead_id, pr_url, head_ref, head_sha) =>
          (await prActions.sameRepositoryPr(bead_id, pr_url))
            ? scheduler.verifyRepairRefusal(bead_id, head_ref, head_sha)
            : '다른 저장소 PR 또는 저장소 확인 실패',
        kick: () =>
          scheduler.tick(keyFor(workspace_root)).catch((err) => {
            log('verify repair tick failed: %o', err);
          })
      },
      repo,
      // The red-base wait re-fetches the base once its follow-ups settled
      // (UI-ty6k §4.2), through the one repo-declaration resolver.
      resolveBase,
      notify,
      // The automatic failure conversation (UI-jbl1 §3.1).
      failureConversation: runtime.failureConversation,
      announceGithubHold,
      log
    });
  completionActionDriver = resolvedCompletionActionDriver;

  // Durable completion-intent lifecycle. Phase-specific effects stay injected;
  // the attachment owns only startup, queue-event wakeups, and shutdown.
  const resolvedCompletionIntent =
    options.completionIntent ||
    createCompletionIntentCoordinator({
      workspace: keyFor(workspace_root),
      store: runtime.queueStore,
      subscribeQueueChanged: onQueueChanged,
      observe: resolvedCompletionActionDriver.observe,
      onAction: resolvedCompletionActionDriver.onAction,
      adoptLegacy: resolvedCompletionActionDriver.adoptLegacyTimeout,
      recoverConflict: resolvedCompletionActionDriver.recoverConflict,
      onAttemptSettled: resolvedCompletionActionDriver.onAttemptSettled,
      log
    });
  completionIntent = resolvedCompletionIntent;

  // The bd issue-change subscription §5's re-observation trigger rides
  // (UI-hk74). It is the SAME primitive the server already watches the beads
  // database with — a debounced filesystem signal, NOT a poller — bound here
  // per workspace so a `waiting_metadata` root is re-checked exactly when a
  // human's `bd update` lands and never on a cadence. The coordinator pass
  // covers only the restart case, where an event could have been missed while
  // nothing was listening.
  const beadsChanges = (() => {
    /** @type {{ close: () => void }|null} */
    let handle = null;
    /** @type {(() => void)|null} */
    let activity_unsubscribe = null;
    const watch = options.watchBeads || watchDb;
    const key = keyFor(workspace_root);

    /**
     * Whether this attachment holds a waiting attempt on the active root.
     * Prefix uncertainty is a match: missing a release is worse than one
     * bounded false-positive ready scan.
     *
     * @param {string} root
     */
    function holdsWaitingOn(root) {
      /** @type {any} */
      let queue;
      try {
        queue = runtime.queueStore.snapshot(key);
      } catch (err) {
        log('waiting activity snapshot failed for %s: %o', key, err);
        return false;
      }
      const prefix = cachedIssuePrefixFor(root);
      for (const id of Object.keys(queue.direct_prerequisites || {})) {
        const row = activeDirectWait(queue, id);
        if (
          row &&
          (row.prerequisites.some((need) => need.root_dir === root) ||
            row.reasons.some(
              (reason) =>
                prefix === null || reason.bead_id.startsWith(prefix + '-')
            ))
        ) {
          return true;
        }
      }
      for (const attempt of Object.values(queue.attempts || {})) {
        const record = /** @type {any} */ (attempt);
        if (
          record.status !== 'waiting' ||
          !record.cause_detail ||
          !Array.isArray(record.cause_detail.blockers)
        ) {
          continue;
        }
        if (
          record.cause_detail.blockers.some(
            (/** @type {any} */ blocker) =>
              blocker.rig !== null &&
              (prefix === null || blocker.rig === prefix)
          )
        ) {
          return true;
        }
      }
      // attempt가 없는 선행 대기 (UI-d3i1 §6.1): admission이 `prerequisite_unmet`
      // 으로 기록한 foreign blocker의 rig가 방금 움직인 레포와 같으면 후보다.
      // 같은 rig 선행(`rig === null`)은 자기 `fire()`가 이미 재스캔을 부른다.
      for (const record of Object.values(queue.admission || {})) {
        const admission = /** @type {any} */ (record);
        if (
          !admission ||
          admission.reason !== 'prerequisite_unmet' ||
          !Array.isArray(admission.blockers)
        ) {
          continue;
        }
        if (
          admission.blockers.some(
            (/** @type {any} */ blocker) =>
              blocker &&
              blocker.rig !== null &&
              blocker.rig !== undefined &&
              (prefix === null || blocker.rig === prefix)
          )
        ) {
          return true;
        }
      }
      return false;
    }

    const fire = () => {
      void refreshWorkerWaitReasons(key);
      Promise.resolve(resolvedCompletionActionDriver.onIssuesChanged?.()).catch(
        (err) => {
          log(
            'bd issue-change metadata check failed for %s: %o',
            keyFor(workspace_root),
            err
          );
        }
      );
      // The parked-resume trigger rides the SAME signal (2026-08-28
      // worker-failure-tiers spec §3.1): a bead parked on `awaiting_user`
      // resumes exactly when the human's `bd update` clears the key, not on a
      // cadence of its own.
      Promise.resolve(
        scheduler.onIssuesChanged?.(keyFor(workspace_root))
      ).catch((err) => {
        log(
          'bd issue-change parked resume failed for %s: %o',
          keyFor(workspace_root),
          err
        );
      });
      // A gate hold's exit is an `impl_review` receipt written to the BEAD
      // (UI-d7fy §3.3), which this is the signal for. Gated on a hold actually
      // standing so an ordinary `bd update` costs no merge pass: without a hold
      // there is nothing here for the queue to re-judge, and with one the PR
      // observation pass would otherwise be the upper bound on how long the row
      // waits after the receipt lands. A GitHub hold (UI-aui8 §3.3) waits on
      // GitHub, not on the Bead, so it is the poller pass's to re-judge.
      try {
        const held = (
          runtime.queueStore.snapshot(keyFor(workspace_root)).merge_queue || []
        ).some(
          (/** @type {any} */ entry) =>
            !!entry.hold && !isGithubHold(entry.hold)
        );
        if (held) {
          Promise.resolve(mergeQueue.kick()).catch((err) => {
            log(
              'bd issue-change merge kick failed for %s: %o',
              keyFor(workspace_root),
              err
            );
          });
        }
      } catch (err) {
        log(
          'bd issue-change hold check failed for %s: %o',
          keyFor(workspace_root),
          err
        );
      }
      Promise.resolve(scheduler.rescanWaiting(key)).catch((err) => {
        log('bd issue-change waiting rescan failed for %s: %o', key, err);
      });
      Promise.resolve(publishWorkspaceActivity(key)).catch((err) => {
        log('bd issue-change activity publish failed for %s: %o', key, err);
      });
    };
    return {
      start() {
        prewarmIssuePrefix(key);
        if (activity_unsubscribe === null) {
          activity_unsubscribe = onWorkspaceActivity((root) => {
            if (
              root !== key &&
              peekWorkspaceSnapshot(key)?.shared_peers?.has(root)
            ) {
              void requestWorkspaceSnapshot(root, 'shared-peer')
                .then(async (result) => {
                  if (!result.ok || result.stale) {
                    return;
                  }
                  runtime.runnableCache.invalidate(key);
                  runtime.runnableCache.refresh(key);
                  const { scheduleListRefresh } =
                    await import('../ws/refresh.js');
                  scheduleListRefresh('shared-peer', key);
                  await scheduler.rescanWaiting(key);
                  await mergeQueue.kick();
                })
                .catch((error) =>
                  log('shared source refresh failed for %s: %o', key, error)
                );
            }
            if (root === key || !holdsWaitingOn(root)) {
              return;
            }
            void scheduler.rescanWaiting(key).catch((err) => {
              log(
                'foreign activity waiting rescan failed for %s: %o',
                key,
                err
              );
            });
          });
        }
        if (handle) {
          return;
        }
        try {
          handle = watch(workspace_root, fire);
        } catch (err) {
          log(
            'bd issue-change watch failed for %s: %o',
            keyFor(workspace_root),
            err
          );
          handle = null;
        }
      },
      stop() {
        if (handle) {
          try {
            handle.close();
          } catch {
            // A watcher that cannot be closed must not break teardown.
          }
          handle = null;
        }
        if (activity_unsubscribe !== null) {
          activity_unsubscribe();
          activity_unsubscribe = null;
        }
      }
    };
  })();

  // PR poller (worker-phase2 §4): watches this workspace's `pr_wait` PRs. It is
  // BUILT here but started by `initWorkerRuntime`. Its default subscriber count
  // is 0, while durable auto-merge/merge-queue/deployment demand can still wake
  // it after restart.
  const prPoller = createPrPoller({
    retryDelivery: (bead_id) =>
      scheduler.observeRetryDelivery(keyFor(workspace_root), bead_id),
    landingTurns: landing_turns,
    workspace: keyFor(workspace_root),
    repo,
    store: runtime.queueStore,
    gh,
    observations: runtime.prObservations,
    readIssue:
      typeof bd.readIssue === 'function'
        ? (/** @type {string} */ bead_id) => bd.readIssue(bead_id)
        : undefined,
    // The receipt/head ancestry probe needs git: the observed PR head is a
    // GitHub fact this repository may not carry yet (UI-vzyh §2).
    gitRun,
    activity: runtime.activityStore,
    getSubscriberCount: options.getSubscriberCount || (() => 0),
    resolveBase,
    repoOperations: repoOperationCoordinator,
    // The externally-observed MERGED trigger routes into the SAME cleanup the
    // button runs — one implementation, two triggers (worker-phase2 §6).
    onMerged: (bead_id, merge_sha, refs) =>
      prActions.cleanupObservedMerge(bead_id, merge_sha, refs),
    onDiscardObservation: (bead_id) => discardCoordinator.observeBead(bead_id),
    // The external registry rides the poller's own subscriber gate and cadence
    // (UI-7agi §1) — an idle server scans bd exactly as often as it queries gh:
    // never.
    external: {
      refresh: refreshExternalPrs,
      accept: (input) =>
        runtime.externalPrs.accept(keyFor(workspace_root), input),
      list: () => runtime.externalPrs.list(keyFor(workspace_root)),
      // The scan's statuses, read before a PR read (UI-26du closed seats).
      statusOf: (bead_id) =>
        runtime.externalPrs.statusOf(keyFor(workspace_root), bead_id)
    },
    actionInFlight: (bead_id) => prActions?.isInFlight(bead_id) === true,
    // The shelf of a PR whose merge the user decides (UI-yvny §3): the SAME
    // lock manager the defer transitions use, the driver's own active item, and
    // the submitted-PR notice, whose record keeps one PR to one post.
    locks: runtime.locks,
    mergeActive: (bead_id) => mergeQueue.state?.()?.active === bead_id,
    stopReviewSessions: (attempt_ids) => {
      for (const attempt_id of attempt_ids) {
        stopWorkerReviewSessionProcess(workspace_root, attempt_id).catch(
          (err) => log('review session %s not stopped: %o', attempt_id, err)
        );
      }
    },
    announceMergeDecision: ({ bead_id, pr_url, reason }) => {
      Promise.resolve(
        notify.prWaitEntered?.({
          bead_id,
          pr_url,
          repo,
          merge_decision_wait: true,
          merge_decision_reason: reason
        })
      ).catch((err) =>
        log('merge decision wait of %s not announced: %o', bead_id, err)
      );
    },
    // The pinned foreign target of every scanned PR Bead (UI-k467 §3.3) and
    // the once-recorded `foreign_handoff` push (§3.7).
    foreignTargetOf: (bead_id) =>
      runtime.externalPrs.targetOf(keyFor(workspace_root), bead_id),
    announceForeignHandoff: (input) => foreignHandoff.announce(input),
    notifyChanged: (ws_key) => emitQueueChanged(ws_key)
  });

  const waitJudge = createWaitJudge({
    workspace: keyFor(workspace_root),
    repo,
    store: runtime.queueStore,
    listRecords: runtime.externalWait.listRecords,
    readFacts: async (queue, workspace) => {
      const ids = [
        ...new Set(
          [
            ...queue.queue,
            ...queue.serial_lanes.flatMap(
              (/** @type {any} */ lane) => lane.entries
            ),
            ...Object.values(queue.attempts)
          ].map((/** @type {any} */ entry) => entry.bead_id)
        )
      ];
      const projected = {
        bead_blocked_by: runtime.titleCache.blockedByFor(workspace_root, ids),
        /** @type {Record<string, string>} */
        blocker_workspaces: {}
      };
      applyForeignBlockerCleanup(projected, workspace_root);
      /** @type {Record<string, any>} */
      const foreign_readback = {};
      for (const [id, owner] of Object.entries(projected.blocker_workspaces)) {
        foreign_readback[id] = {
          rig: path.basename(owner),
          status: foreignBlockerStatusFor(id, owner, workspace_root)
        };
      }
      /** @type {Record<string, any>} */
      const blocker_facts = {};
      if (workspace.snapshot?.id_index) {
        for (const [id, issue] of workspace.snapshot.id_index) {
          blocker_facts[id] = {
            status: issue.status,
            title: issue.title,
            labels: issue.labels,
            ...(Object.hasOwn(issue.metadata || {}, 'external_wait')
              ? { external_wait: issue.metadata.external_wait }
              : {})
          };
        }
      }
      /** @type {Record<string, any>} */
      const account_catalog = {};
      if (Object.keys(queue.provider_hold).length > 0) {
        const lists = await Promise.allSettled([
          accountCatalog.listClaude(),
          accountCatalog.listCodex()
        ]);
        for (const listed of lists) {
          if (listed.status === 'fulfilled' && listed.value.ok) {
            for (const account of listed.value.accounts) {
              account_catalog[account.key] = account;
              if (account.email) {
                account_catalog[account.email] = account;
              }
            }
          }
        }
      }
      return {
        bead_blocked_by: projected.bead_blocked_by,
        blocker_facts,
        foreign_readback,
        account_catalog
      };
    }
  });

  return {
    runtime,
    scheduler,
    stopExternalWaitHooks,
    waitJudge,
    reconciler,
    verificationPoller: verification_poller,
    interactiveReconciler: interactive_reconciler,
    sessionInquiry,
    prPoller,
    prActions,
    discardCoordinator,
    mergeQueue,
    autoMerge,
    completionIntent: resolvedCompletionIntent,
    completionActionDriver: resolvedCompletionActionDriver,
    beadsChanges,
    refreshExternalPrs,
    reviseDisposition,
    reviewSession,
    sessionMonitors,
    processController,
    bd,
    // Exposed so the ws snapshot decoration can ask whether a bead's worktree
    // still exists (UI-w0hi §3); the manager itself stays attachment-owned.
    worktree,
    admission,
    auto_advance_restore,
    repoOperationCoordinator,
    repoOperationMigration,
    recordRetention,
    repoOperationArchive: repo_operation_archive,
    recordRetentionPoller,
    providerHealth,
    stopProviderHoldFanout,
    startProviderNotices,
    stopProviderNotices,
    historyFeed,
    noticeOwner,
    workerDelivery,
    landingRequests,
    timeline,
    repo,
    resolveBase,
    // Exposed so pinned-blob readers use the attachment's own runner rather
    // than constructing a second git seam.
    gitRun,
    workspace: workspace_root
  };
}

/** @param {string} workspace_root */
export function getHistoryFeed(workspace_root) {
  return ATTACHMENTS.get(keyFor(workspace_root))?.historyFeed;
}

/** @param {string} workspace_root */
export function getNoticeOwner(workspace_root) {
  return ATTACHMENTS.get(keyFor(workspace_root))?.noticeOwner;
}

/** @param {string} workspace_root */
export function getWorkerDelivery(workspace_root) {
  return ATTACHMENTS.get(keyFor(workspace_root))?.workerDelivery;
}

/**
 * Registry of per-workspace attachments keyed by resolved workspace root. Only
 * populated by {@link initWorkerRuntime} (or a test hook) — never lazily.
 *
 * @type {Map<string, ReturnType<typeof createWorkerAttachment>>}
 */
const ATTACHMENTS = new Map();

/** @type {WeakMap<object, Map<string, { onRecordChanged: (record?: import('./external-wait/store.js').WaitRecord) => Promise<void>, onCompletion: (record: import('./external-wait/store.js').WaitRecord) => Promise<void>, resume: import('./external-wait/service.js').ResumeHook, stop: () => void }>>} */
const EXTERNAL_WAIT_HOOKS = new WeakMap();

/**
 * The provider probe controller of each runtime — one per process (UI-3v1h
 * §5.4), because a global target has one probe whichever workspace waits.
 *
 * @type {WeakMap<object, ReturnType<typeof createProviderHealth>>}
 */
const SHARED_PROVIDER_HEALTH = new WeakMap();

/**
 * The runtime's one provider probe controller, built on first use. The first
 * attachment's catalog and spawn seam construct it; every production
 * attachment passes the same process-wide defaults, so which one comes first
 * does not matter there.
 *
 * @param {ReturnType<typeof getWorkerRuntime>} runtime
 * @param {{ accountCatalog: ReturnType<typeof createAccountCatalog>, spawn_impl?: (command: string, args: string[], options: any) => any }} seed
 * @returns {ReturnType<typeof createProviderHealth>}
 */
function sharedProviderHealth(runtime, seed) {
  let health = SHARED_PROVIDER_HEALTH.get(runtime);
  if (!health) {
    health = createProviderHealth({
      confirmAgyModel,
      store: runtime.queueStore,
      accountCatalog: seed.accountCatalog,
      resolveCswapPath,
      spawnImpl: seed.spawn_impl
    });
    SHARED_PROVIDER_HEALTH.set(runtime, health);
  }
  return health;
}

/**
 * Route singleton runtime hooks to their workspace. Queue changes after the
 * scheduler's settlement finally block are the attempt-termination signal.
 *
 * @param {{ runtime: Pick<import('./runtime.js').WorkerRuntime, 'setExternalWaitHooks'|'queueStore'>, workspace: string, repo: string, scheduler: Pick<ReturnType<typeof createScheduler>, 'resumeExternalWait'>, notifier: Pick<ReturnType<typeof createNotifier>, 'externalWaitCompleted'> }} input
 */
export function bindExternalWaitHooks({
  runtime,
  workspace,
  repo,
  scheduler,
  notifier
}) {
  let bindings = EXTERNAL_WAIT_HOOKS.get(runtime);
  if (!bindings) {
    bindings = new Map();
    EXTERNAL_WAIT_HOOKS.set(runtime, bindings);
  }
  bindings.get(workspace)?.stop();
  /** @type {Map<string, () => void>} */
  const subscriptions = new Map();
  const binding = {
    /** @param {import('./external-wait/store.js').WaitRecord} [record] */
    async onRecordChanged(record) {
      if (record && ['resumed', 'stopped', 'done'].includes(record.stage)) {
        runtime.queueStore.recordExternalWaitFeedback(
          workspace,
          record.wait_id,
          null
        );
      }
      await refreshWorkerWaitReasons(workspace);
    },
    /** @param {import('./external-wait/store.js').WaitRecord} record */
    async onCompletion(record) {
      if (record.owner.kind === 'session') {
        await notifyExternalWaitCompleted({
          workspace,
          repo,
          record,
          store: runtime.queueStore,
          notifier
        });
        return;
      }
      if (subscriptions.has(record.wait_id)) {
        return;
      }
      let busy = false;
      let rerun = false;
      const retry = async () => {
        if (busy) {
          rerun = true;
          return;
        }
        busy = true;
        try {
          const result = await scheduler.resumeExternalWait(
            workspace,
            record.wait_id,
            { mode: 'fork', automatic: true }
          );
          if (result.ok || result.reason !== 'origin_running') {
            subscriptions.get(record.wait_id)?.();
            subscriptions.delete(record.wait_id);
            await binding.onRecordChanged();
          }
        } finally {
          busy = false;
          if (rerun && subscriptions.has(record.wait_id)) {
            rerun = false;
            void retry().catch((err) =>
              log('external wait retry failed: %o', err)
            );
          }
        }
      };
      subscriptions.set(
        record.wait_id,
        onQueueChanged((changed) => {
          if (changed === workspace) {
            void retry().catch((err) =>
              log('external wait retry failed: %o', err)
            );
          }
        })
      );
      await retry();
    },
    /**
     * @param {string} ws
     * @param {string} wait_id
     * @param {'fork'|'fresh'|'session'} mode
     * @param {{ refused: 'resume_reserved' }} [refusal]
     */
    resume(ws, wait_id, mode, refusal) {
      return scheduler.resumeExternalWait(ws, wait_id, { mode, ...refusal });
    },
    stop() {
      for (const unsubscribe of subscriptions.values()) {
        unsubscribe();
      }
      subscriptions.clear();
    }
  };
  bindings.set(workspace, binding);
  const by_workspace = bindings;
  runtime.setExternalWaitHooks({
    onRecordChanged: async (ws, record) => {
      await by_workspace.get(ws)?.onRecordChanged(record);
    },
    onCompletion: async (ws, record) => {
      await by_workspace.get(ws)?.onCompletion(record);
    },
    resume: (ws, wait_id, mode, refusal) =>
      by_workspace.get(ws)?.resume(ws, wait_id, mode, refusal) ||
      Promise.resolve({ ok: false, reason: 'workspace_not_attached' })
  });
  return () => {
    binding.stop();
    if (by_workspace.get(workspace) === binding) {
      by_workspace.delete(workspace);
    }
  };
}

/**
 * One fail-closed startup sequence per attachment. The promise remains in the
 * map after completion so repeated runtime initialization cannot interleave a
 * second recovery pass with already-started drivers.
 *
 * @type {Map<string, Promise<void>>}
 */
const ATTACHMENT_STARTUPS = new Map();

/**
 * @param {string} workspace_root
 * @returns {string}
 */
function keyFor(workspace_root) {
  return path.resolve(String(workspace_root || ''));
}

/**
 * Recover every persisted `running` attempt this process does not own: rebuild
 * its token tally from the session log (UI-ediw) and reattach a detached-session
 * monitor to it (UI-o2yt §3.3).
 *
 * Both halves are STARTUP-only and share ONE observation of the log — the line
 * boundary. The replay owns `[0, boundary)` and the monitor continues at
 * `boundary`, so the two readers cover the file exactly once between them:
 * computing a boundary per reader would leave the lines appended in between
 * counted twice or by nobody, and the usage and guard evidence in that window
 * are precisely what this recovery exists to preserve.
 *
 * An attempt the SCHEDULER is running is skipped entirely: its own engine
 * already reads the log, so a monitor would double-broadcast it and a replay
 * would fight a live tally. That guard is what keeps a repeat
 * `initWorkerRuntime` call harmless.
 *
 * @param {ReturnType<typeof createWorkerAttachment>} att
 * @param {string} key - Resolved workspace root.
 */
function recoverRunningAttempts(att, key) {
  try {
    const q = att.runtime.queueStore.snapshot(key);
    const usage_store = att.runtime.usageStore;
    const delegation_store = att.runtime.delegationStore;
    const session_log = att.runtime.sessionLog;
    for (const [attempt_id, attempt] of Object.entries(q.attempts || {})) {
      const a = /** @type {any} */ (attempt);
      if (!a || a.status !== 'running') {
        continue;
      }
      // `review_session` records ARE this engine's (UI-d7fy §5): the scheduler
      // dispatches them, so they have a session log to replay and a process to
      // reattach a monitor to, exactly like an implementation run. Any OTHER
      // non-implementation kind is a retired lane whose record the load-time
      // migration already terminalized, so nothing here can be `running`.
      const kind = a.kind ?? 'implementation';
      if (kind !== 'implementation' && kind !== 'review_session') {
        continue;
      }
      // A session-lane attempt has no session log or process of its own to
      // reattach (UI-lbm5 §4.5): the interactive pass re-adopts its pane.
      if (a.exec === 'session') {
        continue;
      }
      if (att.scheduler.isRunning(a.bead_id)) {
        continue;
      }
      const boundary = session_log.lineBoundaryOf(key, attempt_id);
      if (!usage_store.get(key, attempt_id)) {
        replayUsage({
          session_log,
          usage_store,
          // Rebuilds the attempt's subagent rows and receipts off the same
          // lines (UI-2mpn §5.4); the monitor started below continues at the
          // same boundary, so the two never overlap.
          delegation_store,
          workspace: key,
          attempt_id,
          // The adapter that WROTE this log, so the replay lifts usage the way
          // the dead session's live stream did.
          ...(typeof a.runner === 'string' ? { runner: a.runner } : {}),
          ...(boundary == null ? {} : { end_offset: boundary })
        });
      }
      att.sessionMonitors.start(key, a, {
        start_offset: boundary ?? 0,
        // The verdicts the dead process was holding
        // (guard-hook-bypass-result-judgment §3). The monitor re-pairs them
        // against `log_offset..boundary` once before tailing from boundary.
        ...(Array.isArray(a.guard_pending) && a.guard_pending.length > 0
          ? { guard_pending: a.guard_pending }
          : {})
      });
    }
  } catch (err) {
    log('running-attempt recovery failed for %s: %o', key, err);
  }
}

/**
 * Settle the `[리뷰 후 머지]` sessions a restart orphaned (UI-d7fy §5.2/§5.4).
 *
 * A `review_session` attempt is dispatched by the SCHEDULER, so a crash can
 * leave one of two records behind, and the §5.2 per-Bead in-flight guard reads
 * both as live forever — which permanently disables the one button that is the
 * hold's only exit:
 *
 *   - `pending`: the click's CAS committed and the process never launched.
 *   - `running`: the session was launched and did not outlive the restart.
 *
 * A record whose process IS still alive is left exactly as it is — the monitor
 * reattaches to it in {@link recoverRunningAttempts} below. An ambiguous probe
 * (`unknown`, no controller identity on a record that has one) counts as alive
 * for the same reason: terminalizing a live reviewer would re-enable the button
 * and buy a SECOND reviewer on the same head, which is worse than a button that
 * stays disabled until the next restart proves the process gone.
 *
 * The settlement is {@link createQueueStore.settleReviewSession}, so the row
 * keeps its hold and its authority and only the attempt ends. When the binding
 * is already gone (the entry was cancelled or re-authorized while the server
 * was down) that write refuses by design — and the attempt still has to leave
 * `pending`/`running`, or the guard outlives the authority it was taken under.
 * The direct patch is that case and only that case.
 *
 * @param {ReturnType<typeof createWorkerAttachment>} att
 * @param {string} key
 */
function recoverReviewSessions(att, key) {
  const store = att.runtime.queueStore;
  /** @type {Array<{ attempt_id: string, cause: string, attempt: any }>} */
  const doomed = [];
  try {
    const q = store.snapshot(key);
    for (const [attempt_id, attempt] of Object.entries(q.attempts || {})) {
      const a = /** @type {any} */ (attempt);
      if (!a || a.kind !== 'review_session' || a.transport === 'hub') {
        continue;
      }
      if (a.status !== 'pending' && a.status !== 'running') {
        continue;
      }
      if (att.scheduler.isRunning(a.bead_id)) {
        continue;
      }
      if (a.status === 'pending') {
        doomed.push({
          attempt_id,
          cause: 'session_lost:never_launched',
          attempt: a
        });
        continue;
      }
      const identity = attemptProcessIdentity(a);
      const state =
        identity && att.processController
          ? att.processController.probe(identity).state
          : 'gone';
      if (state === 'gone' || state === 'recycled') {
        doomed.push({
          attempt_id,
          cause: 'session_lost:process_gone',
          attempt: a
        });
      }
    }
  } catch (err) {
    log('review-session recovery plan failed for %s: %o', key, err);
    return;
  }
  if (doomed.length === 0) {
    return;
  }
  for (const plan of doomed) {
    try {
      att.sessionMonitors?.stop(key, plan.attempt_id);
    } catch (err) {
      log(
        'review-session monitor stop failed for %s: %o',
        plan.attempt_id,
        err
      );
    }
    // A launched session's guard evidence, settled before the record leaves
    // `running` — no monitor reattaches to it below (UI-zoig §3.5).
    if (plan.cause === 'session_lost:process_gone') {
      att.sessionMonitors?.settleDead?.(key, plan.attempt);
    }
    try {
      const settled = store.settleReviewSession(key, {
        attempt_id: plan.attempt_id,
        outcome: 'failed',
        cause: plan.cause,
        hold_reason: null,
        at: Date.now()
      });
      if (!settled.ok) {
        store.updateAttempt(key, {
          attempt_id: plan.attempt_id,
          patch: {
            status: 'failed',
            cause: plan.cause,
            control: null,
            finished_at: Date.now()
          }
        });
      }
    } catch (err) {
      log(
        'review-session recovery write failed for %s: %o',
        plan.attempt_id,
        err
      );
    }
  }
  emitQueueChanged(key);
}

/**
 * The identity a detached attempt's process control needs. Mirrors the readers
 * in `scheduler.js` and `session-monitor.js`: a legacy record may only know its
 * `pid`, and a session leader's `pgid` equals it.
 *
 * @param {any} attempt
 * @returns {{ pid: number, pgid: number, started_at: number }|null}
 */
function attemptProcessIdentity(attempt) {
  const identity = attempt?.process_identity;
  if (
    identity &&
    Number.isInteger(identity.pid) &&
    Number.isInteger(identity.pgid) &&
    Number.isFinite(identity.started_at)
  ) {
    return identity;
  }
  if (
    attempt &&
    Number.isInteger(attempt.pid) &&
    Number.isFinite(attempt.started_at)
  ) {
    return {
      pid: attempt.pid,
      pgid: attempt.pid,
      started_at: attempt.started_at
    };
  }
  return null;
}

/**
 * Kill one repair session this server did not spawn, and say whether the kill
 * is CONFIRMED. A session that outlived the restart is NOT in the scheduler's
 * running map, so `scheduler.stop` cannot reach it — the verified process-group
 * controller is the path that can.
 *
 * Confirmed means "no live process of this attempt is left": an attempt that is
 * not `running`, a record with no controller or no process identity (§2: 살아
 * 있는 PID가 없으면 종단만 기록), or a `terminate` that reports `ok`.
 *
 * NOT confirmed means the pid may still be running — `terminate` refused
 * (`{ ok: false }`) or threw. The caller must then leave the record alone: the
 * retirement writes a terminal status and drops the keys that name the process,
 * so recording it over a live session would strand that session unidentifiable.
 *
 * @param {ReturnType<typeof createWorkerAttachment>} att
 * @param {string} key
 * @param {string} attempt_id
 * @param {{ running_only?: boolean }} [options] - `running_only: false` asks by
 * process identity instead of by status, for the §3.8 caller whose records the
 * STORE already settled at load while their processes are still alive.
 * @returns {Promise<boolean>} Whether the stop is confirmed.
 */
async function stopRetiredRepairSession(att, key, attempt_id, options = {}) {
  const attempt = att.runtime.queueStore.snapshot(key).attempts?.[attempt_id];
  if (!attempt) {
    return true;
  }
  if (options.running_only !== false && attempt.status !== 'running') {
    return true;
  }
  try {
    att.sessionMonitors?.stop(key, attempt_id);
  } catch (err) {
    log('repair-lane monitor stop failed for %s: %o', attempt_id, err);
  }
  const identity = attemptProcessIdentity(attempt);
  if (!att.processController || !identity) {
    return true;
  }
  try {
    const stopped = await att.processController.terminate(identity);
    if (stopped?.ok === true) {
      return true;
    }
    log(
      'repair-lane session stop refused for %s: %o',
      attempt_id,
      stopped ?? null
    );
    return false;
  } catch (err) {
    log('repair-lane session stop failed for %s: %o', attempt_id, err);
    return false;
  }
}

/**
 * Retire every persisted post-merge repair saga (UI-8w4t §2) FIRST, before any
 * other startup pass can observe its records. The order is the whole point:
 * the cold load withheld these intents with their `repair_*` keys intact, this
 * pass kills the surviving session processes, and only then does the store
 * write the attempt terminals, the `repair_lane_retired` reason, and the
 * rewritten record that no longer has the keys. Dropping the keys first would
 * leave a live repair session with nothing left to name it — and
 * {@link recoverRunningAttempts}, which runs below, would reattach a monitor to
 * exactly that process.
 *
 * The repair Beads the lane already created are left alone; a human closes
 * them.
 *
 * @param {ReturnType<typeof createWorkerAttachment>} att
 * @param {string} key
 */
async function retireRepairLanes(att, key) {
  const store = att.runtime.queueStore;
  let pending = [];
  try {
    pending = store.pendingRepairLaneRetirements(key);
  } catch (err) {
    log('repair-lane retirement plan failed for %s: %o', key, err);
    return;
  }
  if (pending.length === 0) {
    return;
  }
  for (const plan of pending) {
    let stopped = true;
    for (const attempt_id of plan.attempt_ids) {
      // Every attempt, not until the first refusal: a root may own more than
      // one session, and the ones that CAN be stopped should be.
      stopped =
        (await stopRetiredRepairSession(att, key, attempt_id)) && stopped;
    }
    if (!stopped) {
      // Ordering over progress (§2). The record keeps its phase and its keys,
      // so the next startup replans this root from disk and tries again; the
      // alternative is a terminal record whose process is still running.
      log(
        'repair-lane retirement deferred for %s: session still alive',
        plan.root_bead_id
      );
      continue;
    }
    try {
      store.retireRepairLane(key, {
        root_bead_id: plan.root_bead_id,
        at: Date.now()
      });
    } catch (err) {
      log('repair-lane retirement failed for %s: %o', plan.root_bead_id, err);
    }
  }
  emitQueueChanged(key);
}

/**
 * Stop and settle every attempt of a RETIRED lane, once per boot (UI-d7fy
 * §3.8).
 *
 * The store already terminalized these records as it read them — an unknown
 * `kind` must never come back as an implementation attempt holding a 실행중
 * slot — so the ordering this function owns is the other half: the PROCESS the
 * record named is still running, and a pure store cannot kill a pid. The
 * migration is written back once, after the stops, so the file on disk stops
 * naming a lane this build no longer has.
 *
 * Best-effort per attempt: a refused stop still leaves a terminal record whose
 * every late write fails, which is the property the retirement needs.
 *
 * @param {ReturnType<typeof createWorkerAttachment>} att
 * @param {string} key
 */
async function retireKindAttempts(att, key) {
  const store = att.runtime.queueStore;
  let pending = [];
  try {
    pending = store.pendingRetiredKindAttempts(key);
  } catch (err) {
    log('retired-kind attempt plan failed for %s: %o', key, err);
    return;
  }
  if (pending.length === 0) {
    return;
  }
  for (const plan of pending) {
    log(
      'retiring %s attempt %s of kind %s',
      plan.bead_id,
      plan.attempt_id,
      plan.kind
    );
    await stopRetiredRepairSession(att, key, plan.attempt_id, {
      running_only: false
    });
  }
  try {
    store.commitRetiredKindAttempts(key);
  } catch (err) {
    log('retired-kind attempt commit failed for %s: %o', key, err);
  }
  emitQueueChanged(key);
}

/**
 * Recover persisted control before any monitor or ordinary driver can observe
 * the same attempt. A recovery failure leaves the attachment constructed but
 * inert; starting reconcile/poll/merge after an ambiguous signal would let a
 * second subsystem consume the attempt under a contradictory state.
 *
 * @param {ReturnType<typeof createWorkerAttachment>} att
 * @param {string} key
 * @param {boolean} start_pr_poller
 */
async function startWorkerAttachment(att, key, start_pr_poller) {
  // FIRST, before anything can read `queue.json` (record-timeline-retention
  // §8.3): the one-time record migration reduces that very file, so a reader
  // that loaded it earlier would cache the pre-migration queue for the life of
  // the process and then persist it back over the reduced one. It also lands
  // ahead of the detached monitor reattach and both reconciles for the same
  // reason — those are the first readers.
  //
  // FAIL-CLOSED: §8.3 puts the migration before every reader, so a pass that
  // did not finish stops the startup sequence here. The workspace keeps the
  // layout it already had and the next start retries; going on would start the
  // very readers that cache a pre-migration `queue.json` and persist it back
  // over the reduced one. The attachment stays constructed but inert, and the
  // health gate stays not-ready.
  try {
    const migration = att.recordRetention?.migrate();
    if (migration && migration.ok !== true) {
      log('record migration did not finish for %s: %o', key, migration);
      return;
    }
  } catch (err) {
    log('record migration failed for %s: %o', key, err);
    return;
  }
  try {
    await startMigratedAttachment(att, key, start_pr_poller);
  } finally {
    // However far the start came: no cleanup of it finishes the row of a Bead a
    // stopped request had closed any more. After a whole start this is under way
    // already.
    void forceEntryOf(key).handler.reopenCutOffs();
  }
}

/**
 * The start of an attachment whose records are in their present layout.
 *
 * @param {ReturnType<typeof createWorkerAttachment>} att
 * @param {string} key
 * @param {boolean} start_pr_poller
 */
async function startMigratedAttachment(att, key, start_pr_poller) {
  // Right after the record migration — the queue's first cacher — and before
  // anything reads or writes a provider hold (UI-3v1h §5.6). A run that does
  // not finish leaves the remaining per-repository targets gating this
  // workspace as before; the next start moves them.
  try {
    const moved = att.runtime.queueStore.migrateProviderHolds(key);
    if (!moved.ok) {
      log('provider hold migration did not finish for %s', key);
    }
  } catch (err) {
    log('provider hold migration failed for %s: %o', key, err);
  }
  // After both migrations above (the layout one writes queue.json directly,
  // the hold one must see the raw holds first) and before recovery can
  // transfer or launch any attempt. Uses the store mutation path.
  try {
    att.runtime.queueStore.migrateAttemptPrompts(key);
  } catch (err) {
    log('prompt migration failed for %s: %o', key, err);
  }
  // Before anything below can hold or resume an attempt.
  att.startProviderNotices?.();
  // The halts are read off the migrated queue (UI-n22x).
  att.noticeOwner?.start((listener) =>
    onQueueChanged((changed) => {
      if (keyFor(changed) === key) {
        listener();
      }
    })
  );
  await retireRepairLanes(att, key);
  await retireKindAttempts(att, key);
  try {
    await att.discardCoordinator.recoverFences();
  } catch (err) {
    log('discard fence recovery failed for %s: %o', key, err);
    return;
  }

  try {
    await att.scheduler.recoverControls(key);
  } catch (err) {
    log('control recovery failed for %s: %o', key, err);
    return;
  }

  // Before the monitor reattach below, which is what the surviving records are
  // owed and the orphaned ones must not get.
  recoverReviewSessions(att, key);
  recoverRunningAttempts(att, key);
  try {
    await att.discardCoordinator.recover();
  } catch (err) {
    log('discard operation recovery failed for %s: %o', key, err);
    return;
  }
  try {
    await att.scheduler.reconcile(key);
  } catch (err) {
    log('startup reconcile failed for %s: %o', key, err);
    return;
  }
  try {
    await att.providerHealth.start(key);
  } catch (err) {
    log('provider health startup failed for %s: %o', key, err);
    return;
  }
  let repo_reconciled = false;
  try {
    await att.repoOperationCoordinator.reconcile(key);
    att.scheduler.observeQuickfixDeployWaits(key);
    repo_reconciled = true;
  } catch (err) {
    log('repo-operation startup reconcile failed for %s: %o', key, err);
  }
  // Fill the declaration DISPLAY cache once at the base tip this attachment
  // already resolved (UI-q0uy §4.6-1 (a)). Non-fatal: an unfilled cache reads as
  // 선언 확인 중 in the settings dialog without claiming policy is absent.
  try {
    const base = await att.resolveBase();
    await att.repoOperationCoordinator.refreshDisplay({
      base: base.base,
      sha: base.ok ? base.base_oid : null
    });
  } catch (err) {
    log('repo-ops display refresh failed for %s: %o', key, err);
  }
  // Before the lane resumes: the legacy records must already be converted, or
  // the resume would skip exactly the rows the migration exists for. A failure
  // here is not fatal — an unconverted row keeps its legacy failure record and
  // the resume passes it by, which is the state we started from.
  try {
    await att.repoOperationMigration?.run();
  } catch (err) {
    log('repo-operation legacy migration failed for %s: %o', key, err);
  }
  try {
    await att.prActions.resumeRepoOperations?.();
  } catch (err) {
    log('repo-operation cleanup resume failed for %s: %o', key, err);
    return;
  }
  if (repo_reconciled) {
    void att.auto_advance_restore.restore();
  }
  if (start_pr_poller) {
    try {
      att.prPoller.start();
    } catch (err) {
      log('pr poller start failed for %s: %o', key, err);
    }
  }
  try {
    att.reconciler.start();
    att.verificationPoller?.start();
  } catch (err) {
    log('reconcile timer start failed for %s: %o', key, err);
  }
  try {
    att.interactiveReconciler?.start();
  } catch (err) {
    log('interactive reconcile timer start failed for %s: %o', key, err);
  }
  att.waitJudge?.start();
  // The startup retention pass and its daily timer (§8.2). Fire-and-forget:
  // archiving a month-old transcript is never on the path of anything a client
  // is waiting for, and a failed pass simply runs again tomorrow.
  // A sibling pass shares the cadence without waiting on per-bead bd reads or
  // letting transcript retention failure block queue compaction.
  att.repoOperationArchive?.sweep();
  Promise.resolve(att.recordRetention?.sweep()).catch((err) => {
    log('startup record retention pass failed for %s: %o', key, err);
  });
  try {
    att.recordRetentionPoller?.start();
  } catch (err) {
    log('record retention timer start failed for %s: %o', key, err);
  }
  try {
    att.mergeQueue.start();
  } catch (err) {
    log('merge queue start failed for %s: %o', key, err);
  }
  try {
    att.autoMerge.start();
    const queue = att.runtime.queueStore.snapshot(key);
    if (queue.auto_merge === true) {
      Promise.resolve(att.prPoller.tick()).catch((err) => {
        log('worker boot PR observation failed for %s: %o', key, err);
      });
    }
  } catch (err) {
    log('auto-merge start failed for %s: %o', key, err);
  }
  try {
    att.completionIntent.start();
  } catch (err) {
    log('completion-intent start failed for %s: %o', key, err);
  }
  try {
    att.beadsChanges?.start();
  } catch (err) {
    log('bd issue-change subscription start failed for %s: %o', key, err);
  }
  void att.scheduler.rescanWaiting(key).catch((err) => {
    log('startup waiting rescan failed for %s: %o', key, err);
  });
  // The switch may have come on just before the server stopped.
  void reopenWorkerSpecAuthoring(key);
  // A forced request saved behind a running script outlives the restart. The
  // repository operations it waits on were reconciled above.
  void forceHandlerOf(key)
    .drain()
    .catch((err) => {
      log('startup force requests failed for %s: %o', key, err);
    });
}

/**
 * Create + register attachments for each active workspace, then reconcile the
 * `running` attempts persisted from a prior run and arm the periodic reconcile
 * timer (worker-detached-session-reconcile §2). Idempotent per workspace.
 *
 * `getSubscriberCount` is what turns the PR poller on (worker-phase2 §4): the
 * caller supplies the live worker-queue subscriber count for a workspace. The
 * poller also honors durable auto-merge/merge-queue/deployment demand; omitting
 * the provider stays silent only when none of those internal consumers exist.
 *
 * @param {{ workspaces: string[], getSubscriberCount?: (workspace: string) => number, runtime_identity?: any,recoverCodexLimit?: import('../codex-active-limit.js').RecoverLimit }} input
 * @returns {ReturnType<typeof createWorkerAttachment>[]}
 */
export function initWorkerRuntime(input) {
  /** @type {ReturnType<typeof createWorkerAttachment>[]} */
  const built = [];
  const countFor = input.getSubscriberCount;
  /** @type {Map<string, { att: ReturnType<typeof createWorkerAttachment>, created: boolean }>} */
  const starts = new Map();
  for (const ws of input.workspaces || []) {
    if (!ws) {
      continue;
    }
    const key = keyFor(ws);
    let att = ATTACHMENTS.get(key);
    let created = false;
    if (!att) {
      att = createWorkerAttachment(key, {
        recoverCodexLimit: input.recoverCodexLimit,
        runtime_identity: input.runtime_identity,
        getSubscriberCount:
          typeof countFor === 'function' ? () => countFor(key) : undefined
      });
      ATTACHMENTS.set(key, att);
      created = true;
    }
    if (!ATTACHMENT_STARTUPS.has(key) && !starts.has(key)) {
      starts.set(key, { att, created });
    }
    built.push(att);
  }
  // Before any attachment starts (UI-3v1h §5.6): the global generation
  // counter begins above every hold or receipt generation the queues already
  // handed out. Read-only, so the record migration stays each queue's first
  // cacher.
  for (const [key, { att }] of starts) {
    try {
      const store = att.runtime.queueStore;
      store.providerHolds.seedGeneration(store.providerGenerationFloor(key));
    } catch (err) {
      log('provider hold generation seed failed for %s: %o', key, err);
    }
  }
  for (const [key, { att, created }] of starts) {
    ATTACHMENT_STARTUPS.set(
      key,
      startWorkerAttachment(att, key, created && typeof countFor === 'function')
    );
  }
  return built;
}

/**
 * Tick the auto-advance loop for a workspace, IF an attachment is registered.
 * No-op (resolved) otherwise — this is what keeps ws-handler tests hermetic.
 *
 * @param {string} workspace_root
 * @param {import('../../app/protocol.js').LaunchRequest} [request]
 * @returns {Promise<void>}
 */
export async function tickWorkerQueue(workspace_root, request) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return;
  }
  const key = keyFor(workspace_root);
  if (request) {
    await att.scheduler.tick(key, request);
  } else {
    await att.scheduler.tick(key);
  }
}

/** @param {string} workspace_root
 * @param {Record<string,any>} queue */
export function workerLaunchFeedback(workspace_root, queue) {
  const key = keyFor(workspace_root);
  return ATTACHMENTS.get(key)?.scheduler?.launchFeedback?.(
    key,
    /** @type {import('./queue-store.js').Queue} */ (queue)
  );
}

/**
 * @param {string} workspace_root
 * @param {string} bead_id
 */
export async function recheckWorkerExecAccount(workspace_root, bead_id) {
  const key = keyFor(workspace_root);
  await ATTACHMENTS.get(key)?.scheduler.recheckExecAccount(key, bead_id);
}

/**
 * Reconsider held usage-limit attempts after the workspace's switch policy
 * changed, so a policy saved while they wait applies to them now. The tick
 * after it does the same for queued rows the provider gate turned away: the
 * policy decides the preemptive switch the gate judges (UI-lu1b). No-op
 * without an attachment.
 *
 * @param {string} workspace_root
 */
export async function reevaluateWorkerProviderSwitches(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return;
  }
  await att.scheduler.reevaluateProviderSwitches(keyFor(workspace_root));
  await att.scheduler.tick(keyFor(workspace_root));
}

/**
 * Open the spec windows a workspace's own switch kept closed while it was off.
 * Without an attachment the next server start does it. Never throws.
 *
 * @param {string} workspace_root
 * @returns {Promise<void>}
 */
export async function reopenWorkerSpecAuthoring(workspace_root) {
  const key = keyFor(workspace_root);
  try {
    await ATTACHMENTS.get(key)?.scheduler.reopenDisabledSpecs(key);
  } catch (err) {
    log('spec authoring reopening failed for %s: %o', key, err);
  }
}

/**
 * Run every attached workspace's full provider pass — the wait-mode follow
 * pass with it — after the active login of a runner changed through bdui's
 * own switch (UI-np4t §4.4-1). Each workspace runs on its own; one failing
 * pass never stops the others.
 *
 * @param {import('../routes/account-switch.js').SwitchProvider} [provider]
 * @returns {Promise<void>}
 */
export async function followWorkerActiveAccounts(provider) {
  if (provider === 'claude') {
    // Production attachments share one controller across workspaces.
    const controllers = new Set(
      [...ATTACHMENTS.values()].map((att) => att.providerHealth)
    );
    for (const health of controllers) {
      void health?.probeClaudeReviews?.().catch((err) => {
        log('Claude review switch check failed: %o', err);
      });
    }
  }
  await Promise.all(
    [...ATTACHMENTS].map(([key, att]) =>
      Promise.resolve()
        .then(() => att.scheduler.reevaluateProviderSwitches(key))
        .catch((err) => {
          log('account switch follow pass failed for %s: %o', key, err);
        })
    )
  );
}

subscribeAccountSwitched(followWorkerActiveAccounts);

/**
 * Confirm the Bead is readable when a workspace has no live scheduler
 * attachment. This keeps direct queue mutations fail-closed without
 * constructing runners, git probes, or timers for an inactive workspace.
 * `worker-ineligible` is no longer refused here (UI-lbm5 §4.2): such a Bead
 * runs in the session lane once dispatched.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @param {boolean} [include_issue]
 * @returns {Promise<import('./admission.js').AdmissionResult>}
 */
async function checkUnattachedWorkerAdmission(
  workspace_root,
  bead_id,
  include_issue = false
) {
  const shown = await runBdJsonProjected('show', ['show', bead_id, '--json'], {
    cwd: keyFor(workspace_root),
    expected_id: bead_id
  });
  if (!shown || shown.ok !== true) {
    return { ok: false, reason: 'bd_snapshot_failed' };
  }
  if (sharedMarked(shown.data.metadata)) {
    return { ok: false, reason: 'shared_spec_unavailable', issue: shown.data };
  }
  return {
    ok: true,
    ...(include_issue
      ? { issue: /** @type {Record<string,any>} */ (shown.data) }
      : {})
  };
}

/** @type {typeof checkUnattachedWorkerAdmission} */
let unattachedAdmissionCheck = checkUnattachedWorkerAdmission;

/**
 * Pre-check auto-run admission for a queue placement. A live attachment owns
 * the full route/spec/git admission. Without one, an authoritative `bd show`
 * still has to read the Bead before queue mutation.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @param {boolean} [include_issue]
 * @returns {Promise<import('./admission.js').AdmissionResult>}
 */
export async function checkWorkerQueueAdmission(
  workspace_root,
  bead_id,
  include_issue = false
) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.admission) {
    return unattachedAdmissionCheck(workspace_root, bead_id, include_issue);
  }
  return att.admission.check(bead_id, include_issue);
}

/**
 * The read-only inputs a pinned-base reader needs from a live attachment: the
 * base resolver and the git runner it reads blobs with. Null without an
 * attachment — an inactive workspace has no base to pin, and the caller must
 * refuse rather than read an unpinned tree. The declared-scope cache behind the
 * Monitor overlap chips is the surviving reader.
 *
 * @param {string} workspace_root
 * @returns {{ repo: string, resolveBase: (options?: { force?: boolean }) => Promise<import('./target-base.js').TargetBaseResult>, gitRun: (args: string[], options?: any) => Promise<any> }|null}
 */
export function workerAnalysisContext(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || typeof att.resolveBase !== 'function') {
    return null;
  }
  return {
    repo: att.repo,
    resolveBase: att.resolveBase,
    gitRun: att.gitRun
  };
}

/**
 * The workspace's concurrency cap, or null when no attachment is registered.
 *
 * The value is the STORE's (`queue.slots`, user-editable via
 * `worker-queue-set-slots` — worker-phase2 §3), not a construction-time option:
 * the attachment is built once at startup, so reading it live is what lets a
 * cap edit reach the display without a restart. Read-only display input: the
 * Worker tab flags a manual resume that pushed live sessions past the cap
 * (worker-phase1 §2.3).
 *
 * @param {string} workspace_root
 * @returns {number|null}
 */
export function workerSlots(workspace_root) {
  const key = keyFor(workspace_root);
  const att = ATTACHMENTS.get(key);
  if (!att) {
    return null;
  }
  const slots = att.runtime.queueStore.snapshot(key).slots;
  return typeof slots === 'number' ? slots : null;
}

/**
 * The canonical repository path this workspace's attachment operates on, or
 * null when none is registered (UI-s582 §3). Projected onto the snapshot so a
 * client that has never seen an operation record can still NAME the repository
 * it is acting on — the mismatch guard on 배포 실행 is worth nothing if the
 * client is allowed to say nothing.
 *
 * @param {string} workspace_root
 * @returns {string|null}
 */
export function workerRepoId(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  return att && typeof att.repo === 'string' && att.repo ? att.repo : null;
}

/**
 * Whether a bead's worktree still exists in the workspace's repo (UI-w0hi §3).
 *
 * READ-ONLY and fail-quiet: no attachment, no worktree manager, or a manager
 * without the probe all answer `false`, which the lane renders as a disabled
 * [충돌 해소] with a reason tooltip. Guessing `true` would offer a click whose
 * dispatch could only refuse.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @returns {boolean}
 */
export function workerWorktreeExists(workspace_root, bead_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.worktree || typeof att.worktree.exists !== 'function') {
    return false;
  }
  return att.worktree.exists(att.repo, bead_id) === true;
}

/**
 * The bead's worktree path under the attached repo, or null without an
 * attachment that can name one. A path, not a probe — pair it with
 * {@link workerWorktreeExists}.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @returns {string|null}
 */
export function workerWorktreePath(workspace_root, bead_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.worktree || typeof att.worktree.pathFor !== 'function') {
    return null;
  }
  return att.worktree.pathFor(att.repo, bead_id);
}

/**
 * @param {import('./human-wait-store.js').HumanWaitRecord} request
 * @param {ReturnType<typeof createProcessController>} controller
 */
export async function stopHumanWaitExecution(request, controller) {
  const att = ATTACHMENTS.get(keyFor(request.root_dir));
  if (!att) {
    throw new Error('worker_attachment_unavailable');
  }
  return att.scheduler.quiesceHumanWait(
    request.root_dir,
    request.owner,
    controller
  );
}

/**
 * Discard an attempt (tile ■), IF an attachment is registered.
 *
 * @param {string} workspace_root
 * @param {string} attempt_id
 * @returns {Promise<boolean>}
 */
export async function stopWorkerAttempt(workspace_root, attempt_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return false;
  }
  return att.scheduler.stop(keyFor(workspace_root), attempt_id);
}

/**
 * Stop a cancelled `[리뷰 후 머지]` session's PROCESS (UI-d7fy §5.6), IF an
 * attachment is registered.
 *
 * Deliberately NOT {@link stopWorkerAttempt}: that path is the tile's ■, which
 * writes a `stopped` record, reverts the attempt's metadata stamps and reopens
 * the bead's claim. Against a cancelled review session all three are wrong —
 * the cancel's CAS already wrote `failed: cancelled`, the session stamped
 * nothing, and the bead's claim belongs to a PR that is still open.
 *
 * @param {string} workspace_root
 * @param {string} attempt_id
 */
export async function stopWorkerReviewSessionProcess(
  workspace_root,
  attempt_id
) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return false;
  }
  return att.scheduler.stopReviewSessionProcess(
    keyFor(workspace_root),
    attempt_id
  );
}

/**
 * Read one bead's permanent history (record-timeline-retention §5/§9), IF an
 * attachment is registered.
 *
 * The timeline writer is per WORKSPACE and lives on the attachment, while the
 * ws layer holds only a workspace key — so the registry is the seam, exactly as
 * it is for every other per-workspace capability here. A workspace with no
 * attachment (a ws-handler test, an inactive repo) has no history rather than
 * an error: every §9 surface is fail-quiet and draws nothing on an empty list.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @param {{ limit?: number }} [options]
 * @returns {import('./bead-timeline.js').TimelineEvent[]}
 */
export function readBeadTimeline(workspace_root, bead_id, options = {}) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || typeof bead_id !== 'string' || bead_id.length === 0) {
    return [];
  }
  /** @type {import('./bead-timeline.js').TimelineEvent[]} */
  let events = [];
  try {
    events = att.timeline.readTimeline(bead_id, options);
  } catch {
    // Exclusion events can still be reconstructed from the atomic queue write.
  }
  if (att.repoOperationCoordinator && att.runtime?.queueStore) {
    const queue = att.runtime.queueStore.snapshot(keyFor(workspace_root));
    const excluded = exclusionHistory(queue, bead_id);
    if (excluded.length) {
      const all = [...events, ...excluded].sort((a, b) => a.at - b.at);
      return options.limit ? all.slice(-options.limit) : all;
    }
  }
  return events;
}

/**
 * Pause a running attempt (tile ⏸, worker-phase1 §2.1), IF an attachment is
 * registered. Inert (`{ ok: false, reason: 'no_attachment' }`) without one.
 *
 * `require_durable` is the instructions-restart entry's request (UI-qce9 §4):
 * confirmed termination and a settled parent, or a refusal — never the legacy
 * signal-and-answer path.
 *
 * @param {string} workspace_root
 * @param {string} attempt_id
 * @param {{ require_durable?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function pauseWorkerAttempt(workspace_root, attempt_id, options) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return { ok: false, reason: 'no_attachment' };
  }
  return att.scheduler.pause(keyFor(workspace_root), attempt_id, {
    require_durable: options?.require_durable === true
  });
}

/**
 * @param {string} workspace_root
 * @param {string} attempt_id
 * @returns {Promise<import('../../app/protocol.js').WorkerAttemptPrRecheckResult>}
 */
export async function recheckWorkerAttemptPr(workspace_root, attempt_id) {
  const key = keyFor(workspace_root);
  const att = ATTACHMENTS.get(key);
  return att
    ? att.scheduler.recheckAttemptPr(key, attempt_id)
    : { status: 'out_of_scope', reason: 'no_attachment' };
}

/**
 * Withdraw an attempt with ✕ (Worker에서 내리기, 2026-10-01 stall-reconcile
 * D7), IF an attachment is registered. Inert (`no_attachment`) without one.
 *
 * @param {string} workspace_root
 * @param {string} attempt_id
 * @returns {Promise<{ ok: boolean, reason?: string, already_settled?: boolean }>}
 */
export async function withdrawWorkerAttempt(workspace_root, attempt_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return { ok: false, reason: 'no_attachment' };
  }
  return att.scheduler.withdraw(keyFor(workspace_root), attempt_id);
}

/**
 * Pull one bead's retry rung to now ([지금 재시도], 2026-10-01
 * stall-reconcile D9), IF an attachment is registered. Inert
 * (`no_attachment`) without one.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @param {string} [feedback_id]
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function retryWorkerBeadNow(workspace_root, bead_id, feedback_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return { ok: false, reason: 'no_attachment' };
  }
  return feedback_id
    ? att.scheduler.retryNow(
        keyFor(workspace_root),
        bead_id,
        undefined,
        feedback_id
      )
    : att.scheduler.retryNow(keyFor(workspace_root), bead_id);
}

/**
 * Manually resume a paused/failed/orphaned attempt (spec §1), IF an attachment
 * is registered. Inert (`{ ok: false, reason: 'no_attachment' }`) without one —
 * ws-handler tests and inactive workspaces stay hermetic.
 *
 * This is the person's `worker-attempt-resume` click and nothing else, so it
 * is where `job_retry_authorized` is set (UI-1eag §3.1) — the quick_fix
 * mirror of the PR row's `retryCleanupLocked`, whose callers are clicks too.
 * Every automatic resume calls the scheduler directly and never crosses here.
 *
 * @param {string} workspace_root
 * @param {string} attempt_id
 * @param {{ continuation?: 'auto'|'prior_session'|'fresh_current'|'prior_attempt', decision_token?: any, instructions?: string, exec_override?: { exec?: string, runner?: string, model?: string, effort?: string, claude_account?: string, codex_account?: string }, hub_account_handoff?: boolean }} [continuation]
 * @returns {Promise<{ ok: boolean, reason?: string, answered?: true, attempt_id?: string, continuation_mismatch?: any, fallback?: string|null }>}
 */
export async function resumeWorkerAttempt(
  workspace_root,
  attempt_id,
  continuation
) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return { ok: false, reason: 'no_attachment' };
  }
  const key = keyFor(workspace_root);
  return besideHaltActions(
    key,
    att.runtime?.queueStore.snapshot(key).attempts[attempt_id]?.bead_id,
    () =>
      att.scheduler.resume(key, attempt_id, {
        ...continuation,
        job_retry_authorized: true
      })
  );
}

/**
 * Whether a person's Worker operation on this Bead must be refused because a
 * newer session owns its failed attempt (UI-68r5 §3.4·§3.5):
 * `session_owned`, `session_owner_unobservable` (fail-closed), or null. The
 * attachment's scheduler reads the material. Without that judgment nothing
 * can read it, so a Bead whose latest implementation attempt is a failed seat
 * or a waiting ladder rung is refused as unobservable; any other Bead has no
 * failure for a session to have taken over.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @returns {Promise<'session_owned'|'session_owner_unobservable'|null>}
 */
export async function workerSessionOwnerRefusal(workspace_root, bead_id) {
  const key = keyFor(workspace_root);
  const att = ATTACHMENTS.get(key);
  if (att && typeof att.scheduler?.sessionOwnerRefusal === 'function') {
    return att.scheduler.sessionOwnerRefusal(key, bead_id);
  }
  /** @type {Record<string, any>} */
  let attempts;
  try {
    attempts = getWorkerRuntime().queueStore.snapshot(key).attempts || {};
  } catch (err) {
    log('session owner queue read failed for %s/%s: %o', key, bead_id, err);
    return 'session_owner_unobservable';
  }
  return sessionGuardedAttempt(attempts, bead_id)
    ? 'session_owner_unobservable'
    : null;
}

/**
 * `[워커로 이어가기]` for a conversation stop (UI-nuwy §3.6), IF an attachment
 * is registered. Inert (`{ ok: false, reason: 'no_attachment' }`) without one.
 *
 * @param {string} workspace_root
 * @param {{ bead_id: string, attempt_id: string|null }} input
 * @returns {Promise<{ ok: boolean, reason: string|null, pending?: boolean }>}
 */
export async function conversationHandoffWorker(workspace_root, input) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att) {
    return { ok: false, reason: 'no_attachment' };
  }
  return att.scheduler.conversationHandoff(keyFor(workspace_root), input);
}

/** @param {string} root
 * @param {import('./scheduler.js').ReentryClick} input
 */
export async function reenterWorkerConversation(root, input) {
  const key = keyFor(root);
  return ATTACHMENTS.get(key)?.scheduler.reenterConversation(key, input);
}

/**
 * Pull one runner's provider recovery probes forward (`↻ 지금 프로브`, release
 * spec §3.3). `since` is a CAS on the hold the button was drawn against, but
 * here it only filters a click from a stale screen — a probe removes nothing,
 * so the same `since` twice is legal and the controller's in-flight set is what
 * makes it a no-op. Nothing is awaited: the reply reports that probes were
 * armed and the outcome flows through the existing recovery path.
 *
 * The probes fired are the GLOBAL hold's (UI-3v1h §5.4): the workspace's
 * effective hold carries the global hold's `since` whenever one stands, and
 * the workspace itself only decides whether the click is allowed.
 *
 * @param {string} workspace_root
 * @param {{ runner: string, since: number }} input
 * @returns {Promise<{ ok: boolean, reason?: string, armed?: number }>}
 */
export async function probeProviderNow(workspace_root, input) {
  const key = keyFor(workspace_root);
  const att = ATTACHMENTS.get(key);
  if (!att || !att.providerHealth) {
    return { ok: false, reason: 'no_attachment' };
  }
  const hold =
    att.runtime.queueStore.snapshot(key).provider_hold?.[input.runner];
  if (!hold || hold.since !== input.since) {
    return { ok: false, reason: 'hold_changed' };
  }
  const fired = att.providerHealth.probeNow(input.runner);
  if (fired.eligible === 0) {
    return { ok: false, reason: 'probe_ineligible' };
  }
  if (fired.armed === 0) {
    return { ok: false, reason: 'probe_in_flight' };
  }
  return { ok: true, armed: fired.armed };
}

/**
 * @param {string} runner
 * @param {string} [account]
 */
export function probeProviderAfterLogin(runner, account) {
  for (const [workspace, attachment] of ATTACHMENTS) {
    if (
      attachment.providerHealth &&
      attachment.runtime.queueStore.snapshot(workspace).provider_hold[runner]
    ) {
      if (account === undefined) {
        attachment.providerHealth.probeNow(runner);
      } else {
        attachment.providerHealth.probeNow(runner, account);
      }
      return;
    }
  }
}

/** @param {string} workspace_root */
export function workerRepoOperationCoordinator(workspace_root) {
  return (
    ATTACHMENTS.get(keyFor(workspace_root))?.repoOperationCoordinator ?? null
  );
}

/**
 * @param {string} workspace_root
 * @param {import('./repo-operation-coordinator.js').DeploymentConfirmation} input
 */
export async function confirmWorkerDeployment(workspace_root, input) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att?.repoOperationCoordinator) {
    return { ok: false, code: 'no_attachment' };
  }
  return att.repoOperationCoordinator.confirmDeployment(input);
}

/**
 * Acknowledge one FAILED RepoOperation row (UI-q0uy §4.6-2). The row stays
 * failed and auditable; only the 해결 필요 tally and its action buttons drop it.
 *
 * @param {string} workspace_root
 * @param {{ operation_id: string }} input
 * @returns {Promise<{ ok: boolean, code?: string, operation_id?: string }>}
 */
export async function dismissWorkerRepoOperation(workspace_root, input) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.repoOperationCoordinator) {
    return { ok: false, code: 'no_attachment' };
  }
  return att.repoOperationCoordinator.dismiss(input.operation_id);
}

/**
 * Route a manual action only to the registered repository.
 *
 * @param {string} workspace_root
 * @param {{kind?:'verify'|'deploy',repo_id?:string|null,placement?:'front'|'normal',request_id?:string}} [input]
 * @returns {Promise<{ok:boolean,operation_id?:string,reason?:string}>}
 */
export async function startWorkerRepoOperationRun(workspace_root, input = {}) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.repoOperationCoordinator) {
    return { ok: false, reason: 'target_unresolved' };
  }
  if (
    typeof input.repo_id !== 'string' ||
    input.repo_id.length === 0 ||
    input.repo_id !== att.repo
  ) {
    return { ok: false, reason: 'target_unresolved' };
  }
  if (input.kind === 'verify') {
    return att.repoOperationCoordinator.requestManualVerify(
      input.request_id ?? ''
    );
  }
  const result = await att.repoOperationCoordinator.requestManualDeploy({
    placement: input.placement,
    request_id: input.request_id
  });
  if (result.ok) {
    void reconcileWorkerRepoOperations(workspace_root).catch((err) => {
      log('manual deployment wake failed for %s: %o', workspace_root, err);
    });
  }
  return result;
}

/**
 * Reconcile the RepoOperation lane now, instead of waiting for the periodic
 * pass.
 *
 * @param {string} workspace_root
 * @returns {Promise<void>}
 */
export async function reconcileWorkerRepoOperations(workspace_root) {
  const key = keyFor(workspace_root);
  const att = ATTACHMENTS.get(key);
  if (!att || !att.repoOperationCoordinator) {
    return;
  }
  await att.repoOperationCoordinator.reconcile(key);
  att.scheduler.observeQuickfixDeployWaits(key);
}

/**
 * Kick the sequential merge driver after a queue placement (UI-5v7d §2), IF an
 * attachment is registered. Inert without one — nothing could have merged there
 * anyway, and the item stays durably queued for whenever one appears.
 *
 * Fire-and-forget by the caller, exactly like the dispatch tick: the returned
 * promise settles when the whole QUEUE drains, not when one merge does.
 *
 * @param {string} workspace_root
 * @returns {Promise<void>}
 */
export async function kickWorkerMergeQueue(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.mergeQueue) {
    return;
  }
  await att.mergeQueue.kick();
}

/**
 * Whether a queue item's [머지] click may NOT be cancelled right now. Only an
 * actual merge effect in flight (the GitHub API window) locks the item; the
 * review/repair continuation phases are cancellable — that is exactly what
 * discards the authority and makes their late results no-ops (UI-58w8 §1).
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 */
export function workerMergeEffectInFlight(workspace_root, bead_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.prActions) {
    return false;
  }
  try {
    return att.prActions.isInFlight(bead_id) === true;
  } catch {
    return true;
  }
}

/**
 * Whether a click-time probe was decided by a permanent GitHub failure
 * (UI-aui8 §3.10): such a click is refused with its class even when the
 * first read pinned the PR identity.
 *
 * @param {any} probe - The click-time mergeability probe, or null.
 * @returns {boolean}
 */
function permanentGithubProbe(probe) {
  return (
    !!probe &&
    typeof probe.reason === 'string' &&
    typeof probe.failure_class === 'string' &&
    !isTransientGithubFailure(probe.failure_class)
  );
}

/**
 * The refusal of a `[머지]` click whose probe pinned no PR identity, or that
 * a permanent GitHub failure decided. A probe a GitHub failure decided
 * carries that failure's reason, class and wait point (UI-aui8 §3.10); any
 * other unreadable identity is the plain `pr_identity_unreadable`.
 *
 * @param {any} probe - The click-time mergeability probe, or null.
 * @returns {{ reason: string, failure_class?: string, wait_point?: string }}
 */
function unreadableIdentityRefusal(probe) {
  if (
    !probe ||
    typeof probe.reason !== 'string' ||
    typeof probe.failure_class !== 'string'
  ) {
    return { reason: 'pr_identity_unreadable' };
  }
  return {
    reason: probe.reason,
    failure_class: probe.failure_class,
    ...(typeof probe.wait_point === 'string'
      ? { wait_point: probe.wait_point }
      : {})
  };
}

/**
 * Queue a manual [머지] click as a durable per-item continuation authority
 * (UI-58w8 §1). The authority binds the head/base THIS click observed, so the
 * identity comes from one fresh authoritative probe — never a cached badge —
 * and an unreadable identity makes NO queue effect at all. A blocked probe
 * (stale receipt, conflict) still queues: resolving those is exactly what the
 * authority authorizes. Without an attachment there is nothing to observe
 * through, which is the same unreadable-identity refusal.
 *
 * A probe GitHub could not answer keeps its own reason and class (UI-aui8
 * §3.10): the connection wait when the failure was transient and no identity
 * was read, the class-named reason for a permanent failure. A transient
 * failure after the identity was read queues like any blocked probe.
 *
 * @param {string} workspace_root
 * @param {{ bead_id: string, expected_revision: number }} input
 * @returns {Promise<import('./queue-store.js').QueueOpResult & { reason?: string, failure_class?: string, wait_point?: string }>}
 */
export async function enqueueWorkerManualMerge(workspace_root, input) {
  const key = keyFor(workspace_root);
  const store = getWorkerRuntime().queueStore;
  const att = ATTACHMENTS.get(key);
  if (!att || !att.prActions) {
    return {
      ok: false,
      conflict: false,
      reason: 'no_attachment',
      queue: store.snapshot(key)
    };
  }
  // The CAS judges the snapshot the person clicked on, so it is taken HERE,
  // at click arrival. The probe below can take a verify's whole runtime, and
  // that verify's own record (plus background observation) advances the
  // revision meanwhile — checking the click-time revision after the probe
  // conflicted every click during base movement. Lane membership is judged
  // again inside the write, so applying at the post-probe revision loses no
  // safety.
  const at_click = store.snapshot(key);
  // Taken before the probe too (UI-6i6ws): a verify the probe itself runs and
  // fails ends AFTER this, so the click does not run that failure a second
  // time — only a failure the person could already see is re-run.
  const clicked_at = Date.now();
  if (input.expected_revision !== at_click.revision) {
    return { ok: false, conflict: true, queue: at_click };
  }
  const status = resolutionStatus(key, at_click, input.bead_id);
  if (status) {
    if (!status.allowed) {
      return {
        ok: false,
        conflict: false,
        reason: 'resolution_owner_busy',
        queue: at_click
      };
    }
    const result = await att.scheduler.retryNow(
      key,
      input.bead_id,
      input.expected_revision
    );
    return {
      ...result,
      conflict: result.reason === 'continuation_source_stale',
      queue: store.snapshot(key)
    };
  }
  /** @type {any} */
  let probe = null;
  try {
    probe = await att.prActions.probeMergeability(input.bead_id);
  } catch (err) {
    log('manual merge probe failed for %s: %o', input.bead_id, err);
  }
  const head_sha =
    probe && typeof probe.head_sha === 'string' && probe.head_sha.length > 0
      ? probe.head_sha
      : null;
  const target_base =
    probe && typeof probe.base_ref === 'string' && probe.base_ref.length > 0
      ? probe.base_ref
      : null;
  if (
    head_sha === null ||
    target_base === null ||
    permanentGithubProbe(probe)
  ) {
    return {
      ok: false,
      conflict: false,
      ...unreadableIdentityRefusal(probe),
      queue: store.snapshot(key)
    };
  }
  // No click on this path passes these holds (UI-yvny §1), so queuing would only
  // undo a shelf or an exclusion for a merge that cannot run. The decision of
  // the user is made by the forced merge alone.
  if (isPrHoldReason(probe.reason)) {
    return {
      ok: false,
      conflict: false,
      reason: probe.reason,
      queue: store.snapshot(key)
    };
  }
  // `[리뷰 후 머지]` (UI-d7fy §5.1–§5.2). The gate reason THIS probe just took
  // decides it, not the badge the person clicked: the same authority is granted
  // either way, and the only difference is that a held row also gets a review
  // session registered in the same write and dispatched after it.
  if (
    store
      .snapshot(key)
      .merge_queue.some(
        (item) => item.bead_id === input.bead_id && item.authority?.direct
      )
  ) {
    return {
      ok: false,
      conflict: false,
      reason: 'direct_merge_pending',
      queue: store.snapshot(key)
    };
  }
  if (att.reviewSession && isReviewAfterMergeReason(probe.reason)) {
    return att.reviewSession.start({
      bead_id: input.bead_id,
      expected_revision: store.snapshot(key).revision,
      probe: {
        head_sha,
        target_base,
        head_ref: probe.head_ref ?? null,
        pr_url: probe.pr_url ?? null,
        external: probe.external === true,
        reason: probe.reason
      }
    });
  }
  return store.enqueueMergeManual(key, {
    expected_revision: store.snapshot(key).revision,
    entries: [
      {
        bead_id: input.bead_id,
        head_sha,
        target_base,
        external: probe.external === true,
        clicked_at
      }
    ]
  });
}

/**
 * Run the SHARED enrollment step (UI-yk55 §4.2): judge the lane, apply the
 * exclusion filter, persist, fan out, and wake the driver. Both the lane's
 * toggle and `worker-merge-queue-add-all` come through here, which is what keeps
 * one eligibility rule for one queue.
 *
 * A workspace with no attachment still enrolls: the queue store and the
 * observation cache are runtime-wide, so the judgment is just as valid there —
 * only the driver kick lands on nothing, which is what an unattached workspace
 * means. A transient enroller is built for that case rather than refusing, so
 * the ws path behaves identically with and without a live attachment. It
 * subscribes to nothing, so it leaves no listener behind.
 *
 * @param {string} workspace_root
 * @param {{ expected_revision?: number|null, targets?:string[] }} [input]
 * @returns {{ applied: boolean, conflict: boolean, queued: number, queue: import('./queue-store.js').Queue|null }}
 */
export function enrollWorkerMergeCandidates(workspace_root, input = {}) {
  const key = keyFor(workspace_root);
  const att = ATTACHMENTS.get(key);
  const enroller =
    (att && att.autoMerge) ||
    createAutoMerge({
      workspace: key,
      store: getWorkerRuntime().queueStore,
      verifyState: () =>
        effectiveVerifyPolicy(
          repoOpsDisplayFor(key),
          getWorkerRuntime().queueStore.snapshot(key)
        ),
      notifyChanged: (/** @type {string} */ ws_key) => emitQueueChanged(ws_key),
      kick: () => kickWorkerMergeQueue(key),
      log
    });
  return enroller.enroll(input);
}

/**
 * Observe this workspace's PRs ONCE, IF an attachment is registered — the
 * immediate pass §4.4 requires when `auto_merge` flips OFF→ON, so the enroll
 * that follows judges against a fresh cache instead of an empty one.
 *
 * @param {string} workspace_root
 * @returns {Promise<void>}
 */
export async function observeWorkerPrs(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.prPoller) {
    return;
  }
  await att.prPoller.tick();
}

/**
 * The merge driver's non-durable view (active item + per-item failure reasons)
 * for the queue-snapshot decoration. Null without an attachment, which the
 * decoration reads as "nothing is running", the same fail-quiet default the
 * other projections use.
 *
 * @param {string} workspace_root
 * @returns {import('./merge-queue.js').MergeQueueState|null}
 */
export function workerMergeQueueState(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.mergeQueue) {
    return null;
  }
  return att.mergeQueue.state();
}

/**
 * Whether a Worker attachment runs for this workspace. A session-inquiry row
 * of an unattached workspace is stored only (UI-gske §4): no display, push or
 * resume.
 *
 * @param {string} workspace_root
 * @returns {boolean}
 */
export function workerAttached(workspace_root) {
  return ATTACHMENTS.has(keyFor(workspace_root));
}

/**
 * Send a new session-inquiry row's once-only push through the attachment's
 * notifier. Inert without an attachment.
 *
 * @param {string} workspace_root
 * @param {import('./session-inquiry/contract.js').SessionInquiry} row
 * @returns {Promise<void>}
 */
export async function announceWorkerSessionInquiry(workspace_root, row) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att?.sessionInquiry) {
    return;
  }
  await att.sessionInquiry.announce(row);
}

/**
 * The `[세션에서 이어가기]` of a session-inquiry row (UI-gske §3.3), or null
 * without an attachment to run it.
 *
 * @param {string} workspace_root
 * @param {string} inquiry_id
 * @returns {Promise<import('./session-inquiry/service.js').InquiryResumeOutcome|null>}
 */
export async function clickWorkerSessionInquiry(workspace_root, inquiry_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att?.sessionInquiry) {
    return null;
  }
  return att.sessionInquiry.click(inquiry_id);
}

/**
 * Cached internal wait contract for the next snapshot-decoration unit.
 *
 * @param {string} workspace_root
 */
export function workerWaitState(workspace_root) {
  const key = keyFor(workspace_root);
  const att = ATTACHMENTS.get(key);
  return {
    wait_reasons: att?.waitJudge ? att.waitJudge.get().wait_reasons : [],
    external_waits: getWorkerRuntime()
      .externalWaitStore.list(key)
      .map((record) =>
        projectExternalWait(
          record,
          getWorkerRuntime().queueStore.snapshot(key),
          peekWorkspaceSnapshot(key)?.id_index.get(record.bead_id)?.metadata
        )
      )
  };
}

/**
 * Explicit owner check/focus shared by all card surfaces.
 *
 * @param {string} workspace_root
 * @param {string} wait_id
 * @param {{ bead_id: string, version: number, action: 'recheck'|'focus' }} input
 */
export async function inspectWorkerExternalWaitOwner(
  workspace_root,
  wait_id,
  input
) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  return att
    ? att.scheduler.inspectExternalWaitOwner(
        keyFor(workspace_root),
        wait_id,
        input
      )
    : { ok: false, reason: 'workspace_unattached' };
}

/**
 * Refresh the attached cache after an explicit observation operation.
 *
 * @param {string} workspace_root
 */
export async function refreshWorkerWaitReasons(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att?.waitJudge) {
    return false;
  }
  await att.waitJudge.refresh(undefined, true);
  return true;
}

/**
 * Re-scan a workspace's external PR rows (UI-7agi §1), IF an attachment is
 * registered. Inert without one — an unattached workspace renders no lane.
 *
 * Called on `subscribe-worker-queue` so the first snapshot a client receives
 * already carries the external rows instead of waiting up to a poll interval
 * for them.
 *
 * @param {string} workspace_root
 * @returns {Promise<boolean>} Whether a scan actually ran.
 */
export async function refreshWorkerExternalPrs(workspace_root) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || typeof att.refreshExternalPrs !== 'function') {
    return false;
  }
  await att.refreshExternalPrs();
  return true;
}

/**
 * Discard a `pr_wait` bead's PR, worktree and branch ([폐기], discard spec §1),
 * IF an attachment is registered. Inert without one.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @returns {Promise<import('./pr-actions.js').DiscardResult>}
 */
export async function discardWorkerPr(workspace_root, bead_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.prActions) {
    return { ok: false, reason: 'no_attachment' };
  }
  if (att.workerDelivery?.windows?.blocked({ bead_id })) {
    return { ok: false, reason: 'other_operation' };
  }
  return att.prActions.discard(bead_id);
}

/**
 * Discard a PR row that no attempt of the Worker stands behind. Every other
 * discard is the force handler's (worker-force-api §3).
 *
 * @param {string} workspace_root
 * @param {{ bead_id: string, expected_revision: number }} input
 */
export async function discardWorkerBead(workspace_root, input) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.discardCoordinator) {
    return { ok: false, reason: 'no_attachment' };
  }
  if (att.workerDelivery?.windows?.blocked(input)) {
    return { ok: false, reason: 'other_operation' };
  }
  return att.discardCoordinator.discard(input);
}

/**
 * Run the [finding 수용·수정] disposition click for a parked bead (UI-hs11
 * §3.3), IF an attachment is registered. Inert without one — a ws-handler test
 * never reaches bd or a spawn, and an unattached workspace could not have
 * dispatched the parking session in the first place.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @param {{ continuation?: 'auto'|'prior_session'|'fresh_current'|'prior_attempt', decision_token?: any }} [continuation]
 * @returns {Promise<{ ok: boolean, reason?: string, attempt_id?: string, continuation_mismatch?: any }>}
 */
export async function reviseFixWorkerBead(
  workspace_root,
  bead_id,
  continuation = {}
) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.reviseDisposition) {
    return { ok: false, reason: 'no_attachment' };
  }
  return continuation.continuation !== undefined
    ? att.reviseDisposition.fix(bead_id, continuation)
    : att.reviseDisposition.fix(bead_id);
}

/**
 * Run the [승인하고 진행] disposition click for a parked bead (UI-hs11 §3.4),
 * IF an attachment is registered. Inert without one.
 *
 * @param {string} workspace_root
 * @param {string} bead_id
 * @returns {Promise<{ ok: boolean, reason?: string, sha?: string }>}
 */
export async function reviseApproveWorkerBead(workspace_root, bead_id) {
  const att = ATTACHMENTS.get(keyFor(workspace_root));
  if (!att || !att.reviseDisposition) {
    return { ok: false, reason: 'no_attachment' };
  }
  return att.reviseDisposition.approve(bead_id);
}

/** @type {Map<string, import('./halt-actions-gate.js').HaltGate>} */
const HALT_GATES = new Map();

/**
 * The gate everything enters that acts on a halted issue of one workspace
 * (UI-n22x), whichever way it came.
 *
 * @param {string} key
 */
export function haltGateOf(key) {
  let gate = HALT_GATES.get(key);
  if (!gate) {
    gate = createHaltGate();
    HALT_GATES.set(key, gate);
  }
  return gate;
}

/**
 * Do what a click on a card asks for, but never between the last look at a halt
 * and the start of the action an issue thread chose for it. Clicks go on beside
 * each other as ever.
 *
 * @template T
 * @param {string} workspace_root
 * @param {string|null|undefined} bead_id
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
export function besideHaltActions(workspace_root, bead_id, work) {
  return haltGateOf(keyFor(workspace_root)).beside(
    new Set(bead_id ? [bead_id] : []),
    work
  );
}

/**
 * One force handler per workspace (worker-force-api §1). Unlike the actions
 * above it also answers a workspace with no attachment: the exits that only
 * touch the queue store work there, and one that needs a missing part fails
 * naming the step. Rebuilt when the runtime's store is.
 *
 * `drains` is whether a change of the queue runs the requests whose turn came.
 * It stays off until a whole start or a person's request: a start that ended
 * early leaves the attachment inert, and only puts back what was cut off.
 *
 * @typedef {{ store: unknown, handler: import('./force/handler.js').ForceHandler, drains: boolean, stop: () => void }} ForceEntry
 */

/** @type {Map<string, ForceEntry>} */
const FORCE_HANDLERS = new Map();

/**
 * @param {string} key
 * @returns {ForceEntry}
 */
function forceEntryOf(key) {
  const runtime = getWorkerRuntime();
  const store = runtime.queueStore;
  const cached = FORCE_HANDLERS.get(key);
  if (cached?.store === store) {
    return cached;
  }
  cached?.stop();
  const handler = createForceHandler({
    workspace: key,
    store,
    runtime: () => runtime,
    attachment: () => ATTACHMENTS.get(key) ?? null,
    // A Worker run of one repository can reach any repository's address.
    runningSessions: () =>
      [...new Set([key, ...ATTACHMENTS.keys()])].flatMap((root) =>
        unattendedSessions(store.snapshot(root))
      ),
    ports: () => ({
      externalPr: (bead_id) => !!runtime.externalPrs.get(key, bead_id),
      externalWait: (wait_id) => {
        const record = runtime.externalWait.get(key, wait_id);
        return 'bead_id' in record ? { bead_id: record.bead_id } : null;
      }
    }),
    startup: () => ATTACHMENT_STARTUPS.get(key),
    notifyChanged: emitQueueChanged,
    gate: haltGateOf(key)
  });
  const drain = () => {
    handler.drain().catch((err) => {
      log('queued force requests failed for %s: %o', key, err);
    });
  };
  /** @type {ForceEntry} */
  const entry = {
    store,
    handler,
    drains: cached?.drains ?? false,
    stop: onQueueChanged((changed) => {
      if (entry.drains && keyFor(changed) === key) {
        queueMicrotask(drain);
      }
    })
  };
  FORCE_HANDLERS.set(key, entry);
  return entry;
}

/** @param {string} root
 * @param {Record<string,any>} body */
export async function workerDirectPrerequisite(root, body) {
  const key = keyFor(root);
  return ATTACHMENTS.get(key)?.scheduler.directPrerequisite?.(key, body);
}

/** @param {string} root */
export async function checkWorkerDirectPrerequisites(root) {
  const key = keyFor(root);
  await ATTACHMENTS.get(key)?.scheduler.checkDirectPrerequisites?.(key);
}

/** @param {string} key */
function forceHandlerOf(key) {
  const entry = forceEntryOf(key);
  entry.drains = true;
  return entry.handler;
}

/**
 * Handle one forced request (worker-force-api §1).
 *
 * @param {string} workspace_root
 * @param {unknown} body
 * @param {'rest'|'ws'} channel
 * @returns {Promise<import('./force/handler.js').ForceAnswer>}
 */
export function forceWorker(workspace_root, body, channel) {
  return forceHandlerOf(keyFor(workspace_root)).request(body, channel);
}

/**
 * What the 강제 조작 창 shows of one workspace (worker-force-api §4): the
 * operations of one row, or the targets no row is drawn for.
 *
 * @param {string} workspace_root
 * @param {import('./force/window.js').ForceSubject|null} subject
 */
export function forceWindowOf(workspace_root, subject) {
  const workspace = keyFor(workspace_root);
  return forceWindow(
    {
      workspace,
      runtime: getWorkerRuntime(),
      att: ATTACHMENTS.get(workspace) ?? null
    },
    subject
  );
}

/**
 * Test hook: register a (fake) attachment so the ws-handler wiring can be
 * exercised without a real spawn.
 *
 * @param {string} workspace_root
 * @param {ReturnType<typeof createWorkerAttachment>} attachment
 */
export function __registerWorkerAttachmentForTest(workspace_root, attachment) {
  const key = keyFor(workspace_root);
  ATTACHMENT_STARTUPS.delete(key);
  ATTACHMENTS.set(key, attachment);
}

/**
 * Test hook: replace the unattached label reader so ws tests never reach a real
 * Beads database.
 *
 * @param {typeof checkUnattachedWorkerAdmission} reader
 */
export function __setUnattachedAdmissionCheckForTest(reader) {
  unattachedAdmissionCheck = reader;
}

/**
 * Test hook: drop all registered attachments, stopping their PR pollers and
 * timers so no armed timer or queue-changed hook outlives the test
 * that built it.
 */
export function __resetWorkerAttachmentsForTest() {
  for (const att of ATTACHMENTS.values()) {
    att.noticeOwner?.stop();
    att.stopExternalWaitHooks?.();
    att.waitJudge?.stop();
    att.discardCoordinator?.stop?.();
    try {
      att.prPoller?.stop();
    } catch {
      /* ignore */
    }
    try {
      att.autoMerge?.stop();
    } catch {
      /* ignore */
    }
    try {
      att.completionIntent?.stop();
    } catch {
      // ignore
    }
    try {
      att.beadsChanges?.stop();
    } catch {
      /* ignore */
    }
    try {
      att.sessionMonitors?.stopAll();
    } catch {
      /* ignore */
    }
    try {
      att.recordRetentionPoller?.stop();
    } catch {
      /* ignore */
    }
    try {
      att.providerHealth?.stop(att.workspace);
    } catch {
      /* ignore */
    }
    att.stopProviderHoldFanout?.();
    att.stopProviderNotices?.();
  }
  ATTACHMENTS.clear();
  ATTACHMENT_STARTUPS.clear();
  for (const { stop } of FORCE_HANDLERS.values()) {
    stop();
  }
  FORCE_HANDLERS.clear();
  HALT_GATES.clear();
  __resetRecordMigrationPendingForTest();
  unattachedAdmissionCheck = checkUnattachedWorkerAdmission;
}
