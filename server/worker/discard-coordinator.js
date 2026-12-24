/**
 * Restart-safe unified Worker discard orchestration.
 *
 * The queue operation is the authority. Every external side effect is followed
 * by an authoritative readback before the next phase is persisted, so startup
 * recovery can repeat observations without repeating completed mutations.
 */
import fs from 'node:fs';
import path from 'node:path';
import { debug } from '../logging.js';
import { discardOperationActive } from './discard-phase.js';
import {
  bindForeignTarget,
  cleanupForeignResidue,
  foreignPrRefOf,
  foreignTargetFromMetadata,
  parsePrUrlStrict
} from './foreign-target.js';
import { hubWindowPending } from './hub-attempt.js';
import { isImplementationSource } from './implementation-attempt.js';
import { resolvePrRef } from './pr-poller.js';
import { archiveDiscardSource } from './recovery-archive.js';
import { createRevertBuilder } from './revert-builder.js';
import { staleResidueIntact } from './stale-work.js';
import { discardRevertWorktreeDir } from './state-paths.js';

const default_log = debug('worker:discard');
const HUB_CLOSE_WAIT_MS = 60_000;
const HUB_CLOSE_POLL_MS = 5_000;
/** How long a forced discard waits for whoever acts on the Bead right now. */
const FORCE_WAIT_MS = 10_000;
const FORCE_WAIT_TRIES = 20;

/**
 * @param {number} started_at
 */
function startHubCloseWait(started_at) {
  return {
    started_at,
    deadline_at: started_at + HUB_CLOSE_WAIT_MS,
    stage: null
  };
}

const DISCARDABLE_ATTEMPT_STATUSES = new Set([
  'running',
  'paused',
  'failed',
  'orphaned',
  'done',
  // 2026-08-29 worker-held-tile-discard spec §3 D3 (정합 원칙): this set is the
  // union of the statuses at the two places that draw a `폐기` button — the
  // running-lane Worker attempt tile and the PR 대기 row's `done` attempt — so
  // that no drawn button can answer `attempt_not_discardable`.
  //
  // That is why `waiting` is here (2026-08-28 worker-prerequisite-wait-tier
  // §5.2: `폐기` is the ONLY action that tile has), and why the other two held
  // statuses joined it.
  'waiting',
  'parked',
  'retry_wait'
]);

/**
 * @param {{ workspace: string, repo: string, store: any, gh: any, bd: any, worktree: any, gitRun: (args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>, scheduler: any, archive: any, processController: any, sessionLog: any, revertBuilder?: any, verifyRevert?: (input: any) => Promise<any>, rollbackBaseSync?: (refs: any) => Promise<any>, rollbackVerify?: (bead_id: string, base_sha: string) => Promise<any>, external?: { get: (workspace: string, bead_id: string) => any }, actionInFlight?: (bead_id: string) => boolean, makeOperationId?: () => string, now?: () => number, setTimer?: (callback: () => void, delay_ms: number) => ReturnType<typeof setTimeout>, clearTimer?: (timer: ReturnType<typeof setTimeout>) => void, notifyChanged?: (workspace: string) => void, notify?: { needsHuman: (input: any) => Promise<void> }|null, failureConversation?: { launchForBead: (input: { workspace: string, repo: string|null, bead_id: string }) => Promise<any> }|null, log?: (...args: any[]) => void }} deps
 * @param {{ hubClosePollMs?: number, resolveBase?: (options?: { force?: boolean }) => Promise<{ ok: boolean, base?: string|null, base_oid?: string|null, step?: string }> }} [options]
 */
export function createDiscardCoordinator(deps, options = {}) {
  const resolve_base = options.resolveBase;
  const now = deps.now || (() => Date.now());
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const hub_close_poll_ms = options.hubClosePollMs ?? HUB_CLOSE_POLL_MS;
  const makeOperationId =
    deps.makeOperationId ||
    (() => `discard-${now()}-${Math.random().toString(16).slice(2, 10)}`);
  const notifyChanged = deps.notifyChanged || (() => {});
  const log = deps.log || default_log;
  // Optional so every existing construction site (and test) keeps working with
  // no notifier at all — a missing one is silence, never a discard failure.
  const notify = deps.notify || null;
  // The automatic failure conversation (UI-jbl1 §3.1), optional on the same
  // rule: without it the failure is only announced.
  const failure_conversation = deps.failureConversation || null;
  const revertBuilder =
    deps.revertBuilder || createRevertBuilder({ gitRun: deps.gitRun });
  /** @type {Map<string, Promise<any>>} */
  const driving = new Map();
  /**
   * Operations a forced abandon is about to close: the drive stops at the next
   * phase boundary instead of going on to another destructive one.
   *
   * @type {Set<string>}
   */
  const abandoning = new Set();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const hub_close_timers = new Map();
  let stopped = false;

  /**
   * The scheduler's session ownership refusal for one Bead (UI-68r5 §3.4),
   * or null — also when the scheduler offers no such judgment.
   *
   * @param {unknown} bead_id
   * @returns {Promise<string|null>}
   */
  async function sessionOwnerRefusalOf(bead_id) {
    if (
      typeof bead_id !== 'string' ||
      typeof deps.scheduler?.sessionOwnerRefusal !== 'function'
    ) {
      return null;
    }
    return (
      (await deps.scheduler.sessionOwnerRefusal(deps.workspace, bead_id)) ??
      null
    );
  }

  /**
   * @param {string} operation_id
   */
  function operationOf(operation_id) {
    return deps.store.snapshot(deps.workspace).discard_operations?.[
      operation_id
    ];
  }

  /**
   * Announce one durable discard failure (UI-jw27 §2) and, under the shared
   * switch, open its failure conversation first (UI-jbl1 §3.1). The discard
   * ladder has no retry step, so the FIRST failure is already terminal and
   * every `failDiscardOperation` write announces — including the one a
   * re-click produces, which is a new terminal record and a new fact. The
   * landed write is the once-mark: a restart re-reads the record and never
   * writes it again.
   *
   * Fire-and-forget and guarded: the launch and the notifier are no-throw by
   * contract, and this guard keeps that true for injected fakes.
   *
   * @param {unknown} bead_id
   * @param {string} reason
   */
  function announceDiscardFailure(bead_id, reason) {
    if (
      (!notify && !failure_conversation) ||
      typeof bead_id !== 'string' ||
      bead_id.length === 0
    ) {
      return;
    }
    const run = async () => {
      const conversation = failure_conversation
        ? await failure_conversation.launchForBead({
            workspace: deps.workspace,
            repo: deps.repo,
            bead_id
          })
        : null;
      await notify?.needsHuman({
        bead_id,
        failure_class: '폐기 실패',
        reason,
        next_action: '[세션에서 이어가기]·[워커로 이어가기]·[폐기 포기]',
        conversation,
        repo: deps.repo
      });
    };
    run().catch((err) => {
      log('discard failure notify failed: %o', err);
    });
  }

  /**
   * @param {any} operation
   * @param {string} reason
   */
  function fail(operation, reason) {
    if (operation.kind === 'stale_work_backup_fresh') {
      const written = advance(operation, 'abandoned', {
        receipts: { automatic_failure: { at: now(), reason } }
      });
      return {
        ok: false,
        operation_id: operation.operation_id,
        reason: written ? reason : 'failure_persist_failed'
      };
    }
    const written = deps.store.failDiscardOperation(deps.workspace, {
      operation_id: operation.operation_id,
      expected_phase: operation.phase,
      reason
    });
    // Only a write that LANDED is a terminal fact. `failDiscardOperation` is a
    // CAS on the observed phase, so a refused write (`phase_mismatch`,
    // `operation_not_found`) left no record for a push to be about (UI-jw27
    // §2); announcing it anyway would report a failure the board never shows.
    if (written.ok) {
      announceDiscardFailure(operation.bead_id, reason);
    }
    notifyChanged(deps.workspace);
    return {
      ok: false,
      operation_id: operation.operation_id,
      phase: operation.phase,
      reason
    };
  }

  /**
   * @param {any} operation
   * @param {import('./discard-phase.js').DiscardPhase} next_phase
   * @param {any} [patch]
   */
  function advance(operation, next_phase, patch = {}) {
    const result = deps.store.advanceDiscardOperation(deps.workspace, {
      operation_id: operation.operation_id,
      expected_phase: operation.phase,
      next_phase,
      patch
    });
    if (!result.ok) {
      return null;
    }
    notifyChanged(deps.workspace);
    return result.queue.discard_operations[operation.operation_id];
  }

  /**
   * @param {string} operation_id
   */
  function clearHubCloseTimer(operation_id) {
    const timer = hub_close_timers.get(operation_id);
    if (timer !== undefined) {
      clearTimer(timer);
      hub_close_timers.delete(operation_id);
    }
  }

  function stop() {
    stopped = true;
    for (const operation_id of hub_close_timers.keys()) {
      clearHubCloseTimer(operation_id);
    }
  }

  /**
   * @param {any} operation
   * @param {'runner_stopping'|'window_closing'} stage
   * @param {number} started_at
   */
  function waitForHubClose(operation, stage, started_at) {
    const { operation_id, phase } = operation;
    const saved_wait = operation.receipts?.hub_close_wait;
    const wait = { ...(saved_wait ?? startHubCloseWait(started_at)), stage };
    const observed_at = now();
    if (
      saved_wait?.stage !== stage &&
      !advance(operation, phase, { receipts: { hub_close_wait: wait } })
    ) {
      return fail(operation, 'hub_close_wait_persist_failed');
    }
    if (observed_at >= wait.deadline_at) {
      return fail(
        operation,
        stage === 'runner_stopping'
          ? 'hub_close_timeout_runner'
          : 'hub_close_timeout_window'
      );
    }
    if (!stopped) {
      const timer = setTimer(
        () => {
          hub_close_timers.delete(operation_id);
          return drive(operation_id).catch((err) => {
            log('hub close observation failed for %s: %o', operation_id, err);
          });
        },
        Math.max(0, Math.min(hub_close_poll_ms, wait.deadline_at - now()))
      );
      timer.unref?.();
      hub_close_timers.set(operation_id, timer);
    }
    return { ok: true, operation_id, pending: 'hub_close_wait', phase };
  }

  /**
   * @param {string} repo
   * @param {string} branch
   */
  async function localRef(repo, branch) {
    const result = await deps.gitRun(
      ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      { cwd: repo }
    );
    if (result.code === 0) {
      const sha = result.stdout.trim();
      return sha.length > 0
        ? { ok: true, sha }
        : { ok: false, reason: 'local_ref_bad_output' };
    }
    return result.code === 1
      ? { ok: true, sha: null }
      : { ok: false, reason: 'local_ref_observe_failed' };
  }

  /**
   * @param {string} repo
   * @param {string} branch
   */
  async function remoteRef(repo, branch) {
    const result = await deps.gitRun(
      ['ls-remote', '--heads', 'origin', branch],
      { cwd: repo }
    );
    if (result.code !== 0) {
      return { ok: false, reason: 'remote_ref_observe_failed' };
    }
    const line = result.stdout.trim();
    if (line.length === 0) {
      return { ok: true, sha: null };
    }
    const sha = line.split(/\s+/)[0];
    return /^[0-9a-f]{40}$/i.test(sha)
      ? { ok: true, sha }
      : { ok: false, reason: 'remote_ref_bad_output' };
  }

  /**
   * Materialize the exact PR head before archiving a merged cleanup failure
   * whose worker worktree and branch are already gone. The attempt's
   * `head_oid` is its dispatch starting point, not the delivered implementation.
   *
   * @param {string} repo
   * @param {{ number?: number, head_sha?: string }} pr
   * @returns {Promise<{ ok: true, sha: string }|{ ok: false, reason: string }>}
   */
  async function fetchPinnedPrHead(repo, pr) {
    if (
      !Number.isFinite(pr.number) ||
      typeof pr.head_sha !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(pr.head_sha)
    ) {
      return { ok: false, reason: 'pr_head_identity_unknown' };
    }
    const pull_ref = `refs/pull/${pr.number}/head`;
    const fetched_pull = await deps.gitRun(['fetch', 'origin', pull_ref], {
      cwd: repo
    });
    if (fetched_pull.code === 0) {
      const fetched_head = await deps.gitRun(['rev-parse', 'FETCH_HEAD'], {
        cwd: repo
      });
      if (
        fetched_head.code !== 0 ||
        fetched_head.stdout.trim() !== pr.head_sha
      ) {
        return { ok: false, reason: 'pull_ref_head_mismatch' };
      }
    } else {
      const fetched_head = await deps.gitRun(['fetch', 'origin', pr.head_sha], {
        cwd: repo
      });
      if (fetched_head.code !== 0) {
        return { ok: false, reason: 'pull_ref_head_unavailable' };
      }
    }
    const observed_head = await deps.gitRun(
      ['cat-file', '-e', `${pr.head_sha}^{commit}`],
      { cwd: repo }
    );
    return observed_head.code === 0
      ? { ok: true, sha: pr.head_sha }
      : { ok: false, reason: 'pull_ref_head_unavailable' };
  }

  /**
   * Every attempt of one bead, oldest first — the queue's own rows PLUS the
   * records §7 moved to `beads/<bead>/attempts/` (record-timeline-retention).
   *
   * A bead settles before it is discarded far more often than not: the `done`
   * lane is exactly where a merged PR is reverted from, and by then the bead's
   * whole attempt set is processed-terminal and has left `queue.json`. Reading
   * the queue alone would answer `attempt_not_found` for precisely the discards
   * that matter most.
   *
   * The queue snapshot is the fallback for a store without the query API, so
   * the existing test doubles keep working unchanged.
   *
   * @param {any} queue
   * @param {string} bead_id
   * @returns {any[]}
   */
  function beadAttempts(queue, bead_id) {
    if (typeof deps.store.readAttemptsForBead === 'function') {
      try {
        return deps.store.readAttemptsForBead(deps.workspace, bead_id);
      } catch {
        // Fall through: an unreadable record tree still has a live queue.
      }
    }
    return Object.values(queue.attempts || {}).filter(
      (attempt) => /** @type {any} */ (attempt)?.bead_id === bead_id
    );
  }

  /**
   * @param {string} bead_id
   * @param {string|null} attempt_id
   * @param {boolean} [force] - A person's forced discard (worker-force-api
   * §2): the state of the record refuses nothing. A process nobody can
   * identify is left out of the operation and marked instead, and a source
   * that no longer exists has nothing to archive or remove.
   * @returns {Promise<{ ok: true, attempt: any, source_snapshot: Record<string, unknown> }|{ ok: false, reason: string }>}
   */
  async function captureSource(bead_id, attempt_id, force = false) {
    const queue = deps.store.snapshot(deps.workspace);
    // The discard source is the bead's own IMPLEMENTATION lineage (UI-hk74 §7):
    // a review session runs against a PR this bead already opened, so letting
    // one take the "last attempt" slot would point the rollback at the
    // reviewer's session instead of the work being discarded.
    const bead_attempts = beadAttempts(queue, bead_id);
    const attempts = bead_attempts.filter(isImplementationSource);
    const attempt = attempt_id
      ? attempts.find(
          (candidate) =>
            /** @type {any} */ (candidate).attempt_id === attempt_id
        )
      : attempts.at(-1);
    if (!attempt) {
      // A session-registered row behind a pinned foreign PR has no Worker
      // attempt at all; its discard is built from the target PR and the pins
      // (UI-k467 §3.9). Every other attempt-less request stays refused.
      return attempt_id
        ? { ok: false, reason: 'attempt_not_found' }
        : captureAttemptlessForeign(queue, bead_id);
    }
    const record = /** @type {any} */ (attempt);
    if (!force && !DISCARDABLE_ATTEMPT_STATUSES.has(record.status)) {
      return { ok: false, reason: 'attempt_not_discardable' };
    }
    // The successor may itself have been transferred (§7), so the bead's own
    // records join the queue-wide scan: a resume this discard would strand is
    // no less a successor for having settled.
    if (
      !force &&
      [...Object.values(queue.attempts || {}), ...bead_attempts].some(
        (candidate) => {
          // A settled verify repair borrowed the session without taking over
          // the implementation. A live repair still needs the worktree.
          const settled_repair =
            candidate.bead_id === bead_id &&
            candidate.verify_repair === true &&
            (candidate.status === 'done' || candidate.status === 'stopped');
          return (
            candidate.resumed_from === record.attempt_id && !settled_repair
          );
        }
      )
    ) {
      return { ok: false, reason: 'attempt_not_leaf' };
    }
    if (!force && attempt_id && attempts.at(-1) !== attempt) {
      return { ok: false, reason: 'attempt_not_latest' };
    }
    const forced = force ? forcedIdentityOf(record) : null;
    const process_identity = forced
      ? forced.identity
      : record.process_identity &&
          Number.isInteger(record.process_identity.pid) &&
          Number.isInteger(record.process_identity.pgid) &&
          Number.isFinite(record.process_identity.started_at)
        ? record.process_identity
        : Number.isInteger(record.pid) && Number.isFinite(record.started_at)
          ? {
              pid: record.pid,
              pgid: record.pid,
              started_at: record.started_at
            }
          : null;
    // A session-lane attempt (UI-lbm5 §4.5) has no process this server
    // spawned: its identity is its marker pane, and `finalizeDiscardAttempt`
    // closes that window and confirms it gone before the attempt settles.
    if (
      !force &&
      process_identity === null &&
      record.exec !== 'session' &&
      (record.status === 'running' ||
        record.control?.phase === 'requested' ||
        record.control?.phase === 'signaled')
    ) {
      return { ok: false, reason: 'identity_unknown' };
    }
    const repo =
      typeof record.repo === 'string' && record.repo.length > 0
        ? record.repo
        : deps.repo;
    // The Bead is read FIRST: its pins decide which repository the PR is read
    // in (UI-k467 §3.9), and the same read is the parent authority snapshot.
    /** @type {Record<string, any>} */
    let parent_issue;
    try {
      parent_issue = await deps.bd.readIssue(bead_id);
    } catch {
      return { ok: false, reason: 'phase_child_snapshot_failed' };
    }
    const parent_md =
      parent_issue &&
      parent_issue.metadata &&
      typeof parent_issue.metadata === 'object'
        ? parent_issue.metadata
        : {};
    const judged = foreignTargetFromMetadata(parent_md, parent_md.pr_url);
    if (judged.state === 'invalid') {
      return { ok: false, reason: judged.reason };
    }
    const foreign_target = judged.state === 'ok' ? judged.target : null;
    const gh =
      foreign_target && typeof deps.gh.forSlug === 'function'
        ? deps.gh.forSlug(foreign_target.slug)
        : deps.gh;
    const ref = resolvePrRef(queue, bead_id);
    /** @type {number|null} */
    let pr_number = ref ? ref.number : null;
    if (foreign_target) {
      // The slug and the number come from ONE parse of the pinned `pr_url`;
      // an attempt recording another PR is refused before any gh call.
      const agreed = foreignPrRefOf(foreign_target, ref);
      if (!agreed.ok) {
        return { ok: false, reason: agreed.reason };
      }
      pr_number = agreed.number;
    }
    let pr = null;
    if (pr_number !== null) {
      const observed = await gh.prDetail(repo, pr_number);
      if (observed.state !== 'ok') {
        return {
          ok: false,
          reason: `pr_state_unknown:${observed.reason || 'gh_empty'}`
        };
      }
      pr = observed.data;
    }
    // A merged foreign PR is never reverted here (spec §3.9, §6): refused
    // before anything changes, for a person to revert in the target.
    if (foreign_target && pr?.state === 'MERGED') {
      return { ok: false, reason: 'foreign_merged_discard_unsupported' };
    }
    const topology = await deps.worktree.observeOwnedByBead({
      repo,
      bead_id
    });
    if (!topology.ok) {
      return {
        ok: false,
        reason: topology.reason || 'worktree_observe_failed'
      };
    }
    if (force && !topology.present && pr?.state !== 'MERGED') {
      // The worktree is already gone, so there is nothing to archive and
      // nothing of the rig left to remove. The PR, the attempt and the Bead
      // still go through their own phases.
      const children = await snapshotPhaseChildren(bead_id);
      return children.ok
        ? {
            ok: true,
            attempt: { ...record, process_identity },
            source_snapshot: {
              repo,
              workspace: deps.workspace,
              worktree: null,
              branch: null,
              residue_absent: true,
              forced: true,
              ...(forced?.unconfirmed
                ? { process_unconfirmed: forced.unconfirmed }
                : {}),
              attempt_status: record.status,
              session_id: record.session_id,
              process_identity,
              pr,
              ...(foreign_target ? { foreign_target } : {}),
              bead_status:
                typeof parent_issue.status === 'string'
                  ? parent_issue.status
                  : null,
              phase_children: children.phase_children,
              parent_authority: parentAuthoritySnapshot(parent_issue),
              membership: membershipOf(queue, bead_id)
            }
          }
        : children;
    }
    const cleanup_failed = Object.hasOwn(queue.cleanup_failed || {}, bead_id);
    const branch = topology.present
      ? topology.branch
      : (cleanup_failed || force) &&
          pr?.state === 'MERGED' &&
          typeof pr.head_ref === 'string' &&
          pr.head_ref.length > 0
        ? pr.head_ref
        : null;
    if (branch === null) {
      return { ok: false, reason: 'source_branch_unknown' };
    }
    const local = await localRef(repo, branch);
    if (!local.ok) {
      return { ok: false, reason: local.reason || 'local_ref_observe_failed' };
    }
    if (topology.present && local.sha === null) {
      return { ok: false, reason: 'local_ref_missing' };
    }
    if (topology.present && topology.head_sha !== local.sha) {
      return { ok: false, reason: 'source_ref_mismatch' };
    }
    const remote = await remoteRef(repo, branch);
    if (!remote.ok) {
      return {
        ok: false,
        reason: remote.reason || 'remote_ref_observe_failed'
      };
    }
    if (!topology.present && !cleanup_failed && !force) {
      return { ok: false, reason: 'worktree_missing' };
    }
    if (!topology.present && pr?.state !== 'MERGED') {
      return { ok: false, reason: 'cleanup_failed_pr_not_merged' };
    }
    let absent_source_head = null;
    if (!topology.present) {
      if (
        typeof pr?.head_sha !== 'string' ||
        (local.sha !== null && local.sha !== pr.head_sha) ||
        (remote.sha !== null && remote.sha !== pr.head_sha)
      ) {
        return { ok: false, reason: 'source_residue_identity_changed' };
      }
      const fetched_head = await fetchPinnedPrHead(repo, pr || {});
      if (fetched_head.ok === false) {
        return { ok: false, reason: fetched_head.reason };
      }
      absent_source_head = fetched_head.sha;
    }
    const source_head =
      topology.head_sha || local.sha || absent_source_head || null;
    if (!/^[0-9a-f]{40}$/i.test(source_head || '')) {
      return { ok: false, reason: 'source_head_unknown' };
    }
    if (remote.sha !== null && remote.sha !== source_head) {
      return { ok: false, reason: 'source_remote_ref_mismatch' };
    }
    const children = await snapshotPhaseChildren(bead_id);
    if (!children.ok) {
      return children;
    }
    const phase_children = children.phase_children;
    const parent_metadata =
      parent_issue.metadata && typeof parent_issue.metadata === 'object'
        ? parent_issue.metadata
        : {};
    const parent_authority = parentAuthoritySnapshot(parent_issue);
    return {
      ok: true,
      attempt: { ...record, process_identity },
      source_snapshot: {
        repo,
        workspace: deps.workspace,
        worktree: topology.path,
        branch,
        target_base: record.target_base,
        base_oid: record.base_oid,
        source_head,
        attempt_status: record.status,
        attempt_head: record.head_oid,
        session_id: record.session_id,
        process_identity,
        ...(force ? { forced: true } : {}),
        ...(forced?.unconfirmed
          ? { process_unconfirmed: forced.unconfirmed }
          : {}),
        local_branch_sha: local.sha,
        remote_branch_sha: remote.sha,
        ...(topology.present ? {} : { preexisting_absent: true }),
        pr,
        // The pinned foreign PR target (UI-k467 §3.9): the close and the
        // owned residue cleanup run there.
        ...(foreign_target ? { foreign_target } : {}),
        bead_status:
          typeof parent_issue.status === 'string' ? parent_issue.status : null,
        bead_pr_url:
          typeof parent_metadata.pr_url === 'string'
            ? parent_metadata.pr_url
            : null,
        phase_children,
        parent_authority,
        membership: membershipOf(queue, bead_id)
      }
    };
  }

  /**
   * The process a forced discard may end: one the attempt's own records prove
   * (the scheduler's rule, which never goes by the work folder). When there is
   * none, or its state cannot be read, the discard goes on without it and says
   * so (worker-force-api §2).
   *
   * @param {any} record
   * @returns {{ identity: { pid: number, pgid: number, started_at: number }|null, unconfirmed: string|null }}
   */
  function forcedIdentityOf(record) {
    const running =
      record.status === 'running' ||
      record.control?.phase === 'requested' ||
      record.control?.phase === 'signaled';
    const proven = deps.scheduler.provenIdentityOf?.(deps.workspace, record);
    if (!proven || !deps.processController) {
      // A window attempt is closed and confirmed gone by its own finalizer.
      const windowed = record.exec === 'session' || record.transport === 'hub';
      return {
        identity: null,
        unconfirmed: running && !windowed ? 'identity_unknown' : null
      };
    }
    const seen = deps.processController.probe(proven.identity);
    if (
      seen.state === 'unknown' ||
      (seen.state === 'recycled' && !proven.exact)
    ) {
      return {
        identity: null,
        unconfirmed: running ? seen.reason || `identity_${seen.state}` : null
      };
    }
    return { identity: proven.identity, unconfirmed: null };
  }

  /**
   * The discard source of a session-registered row behind a pinned foreign PR
   * (UI-k467 §3.9): no Worker attempt, no rig worktree, no session log — only
   * the target PR, read by the number of the same `pr_url` its slug came from,
   * and the Bead's parent authority. A MERGED PR is refused here, before any
   * write. Anything that is not such a row keeps `attempt_not_found`.
   *
   * @param {any} queue
   * @param {string} bead_id
   * @returns {Promise<{ ok: true, attempt: null, source_snapshot: Record<string, unknown> }|{ ok: false, reason: string }>}
   */
  async function captureAttemptlessForeign(queue, bead_id) {
    const row = deps.external?.get(deps.workspace, bead_id) || null;
    if (!row) {
      return { ok: false, reason: 'attempt_not_found' };
    }
    /** @type {Record<string, any>} */
    let parent_issue;
    try {
      parent_issue = await deps.bd.readIssue(bead_id);
    } catch {
      return { ok: false, reason: 'phase_child_snapshot_failed' };
    }
    const parent_metadata =
      parent_issue &&
      parent_issue.metadata &&
      typeof parent_issue.metadata === 'object'
        ? parent_issue.metadata
        : {};
    const judged = foreignTargetFromMetadata(
      parent_metadata,
      parent_metadata.pr_url
    );
    if (judged.state === 'none') {
      return { ok: false, reason: 'attempt_not_found' };
    }
    if (judged.state === 'invalid') {
      return { ok: false, reason: judged.reason };
    }
    const foreign_target = judged.target;
    const row_url = typeof row.pr_url === 'string' ? row.pr_url : '';
    const row_parsed = parsePrUrlStrict(row_url);
    const row_number =
      typeof row.pr_number === 'number'
        ? row.pr_number
        : row_parsed === null
          ? null
          : row_parsed.number;
    const agreed = foreignPrRefOf(
      foreign_target,
      row_number === null ? null : { number: row_number, url: row_url }
    );
    if (!agreed.ok) {
      return { ok: false, reason: agreed.reason };
    }
    if (typeof deps.gh.forSlug !== 'function') {
      return { ok: false, reason: 'foreign_slug_unsupported' };
    }
    const observed = await deps.gh
      .forSlug(foreign_target.slug)
      .prDetail(deps.repo, agreed.number);
    if (observed.state !== 'ok') {
      return {
        ok: false,
        reason: `pr_state_unknown:${observed.reason || 'gh_empty'}`
      };
    }
    const pr = observed.data;
    if (pr?.state === 'MERGED') {
      return { ok: false, reason: 'foreign_merged_discard_unsupported' };
    }
    const children = await snapshotPhaseChildren(bead_id);
    if (!children.ok) {
      return children;
    }
    return {
      ok: true,
      attempt: null,
      source_snapshot: {
        repo: deps.repo,
        workspace: deps.workspace,
        worktree: null,
        branch: null,
        // No rig residue exists to archive or remove: the phases skip the
        // archive and the three rig-ref removals for this source.
        attemptless_foreign: true,
        pr,
        foreign_target,
        bead_status:
          typeof parent_issue.status === 'string' ? parent_issue.status : null,
        bead_pr_url:
          typeof parent_metadata.pr_url === 'string'
            ? parent_metadata.pr_url
            : null,
        phase_children: children.phase_children,
        parent_authority: parentAuthoritySnapshot(parent_issue),
        membership: membershipOf(queue, bead_id)
      }
    };
  }

  /**
   * The phase-child snapshot a discard deletes and then proves gone.
   *
   * @param {string} bead_id
   * @returns {Promise<{ ok: true, phase_children: Record<string, any>[] }|{ ok: false, reason: string }>}
   */
  async function snapshotPhaseChildren(bead_id) {
    try {
      const listed_children = await deps.bd.listChildren(bead_id);
      if (!Array.isArray(listed_children)) {
        return { ok: false, reason: 'phase_child_snapshot_failed' };
      }
      /** @type {Record<string, any>[]} */
      const children = [];
      /** @type {Set<string>} */
      const child_ids = new Set();
      for (const listed of listed_children) {
        const child_id = listed?.id;
        if (
          typeof child_id !== 'string' ||
          child_id.length === 0 ||
          child_id === bead_id ||
          child_ids.has(child_id)
        ) {
          return { ok: false, reason: 'phase_child_snapshot_failed' };
        }
        child_ids.add(child_id);
        const child = await deps.bd.readIssue(child_id);
        if (
          !child ||
          child.id !== child_id ||
          child.metadata?.parent !== bead_id ||
          typeof child.metadata?.plan_task_anchor !== 'string' ||
          child.metadata.plan_task_anchor.length === 0
        ) {
          return { ok: false, reason: 'phase_child_snapshot_failed' };
        }
        const descendants = await deps.bd.listChildren(child_id);
        if (!Array.isArray(descendants)) {
          return { ok: false, reason: 'phase_child_snapshot_failed' };
        }
        if (descendants.length > 0) {
          return { ok: false, reason: 'phase_child_nested' };
        }
        children.push(child);
      }
      return {
        ok: true,
        phase_children: children.sort((left, right) =>
          left.id.localeCompare(right.id)
        )
      };
    } catch {
      return { ok: false, reason: 'phase_child_snapshot_failed' };
    }
  }

  /**
   * The parent authority keys `resetParent` proves unchanged.
   *
   * @param {Record<string, any>} parent_issue
   * @returns {Record<string, { present: boolean, value?: unknown }>}
   */
  function parentAuthoritySnapshot(parent_issue) {
    const parent_metadata =
      parent_issue.metadata && typeof parent_issue.metadata === 'object'
        ? parent_issue.metadata
        : {};
    /** @type {Record<string, { present: boolean, value?: unknown }>} */
    const parent_authority = {};
    for (const key of [
      'spec_id',
      'plan_path',
      'spec_review',
      'plan_review',
      'plan_approval',
      'shared_spec',
      'shared_source',
      'shared_registration',
      'shared_result',
      'planned_execution'
    ]) {
      const source = key === 'spec_id' ? parent_issue : parent_metadata;
      parent_authority[key] = Object.hasOwn(source, key)
        ? { present: true, value: source[key] }
        : { present: false };
    }
    return parent_authority;
  }

  /**
   * @param {any} queue
   * @param {string} bead_id
   */
  function membershipOf(queue, bead_id) {
    return {
      queue: queue.queue.some(
        (/** @type {any} */ entry) => entry.bead_id === bead_id
      ),
      pr_wait: queue.pr_wait.some(
        (/** @type {any} */ entry) => entry.bead_id === bead_id
      ),
      cleanup_failed: Object.hasOwn(queue.cleanup_failed, bead_id),
      merge_queue: queue.merge_queue.some(
        (/** @type {any} */ entry) => entry.bead_id === bead_id
      )
    };
  }

  /**
   * The session transcript this archive should copy, resolved through the §4
   * read ladder rather than the flat derivation.
   *
   * A log is no longer necessarily at the legacy flat path: a new session is
   * written straight into `beads/<bead>/sessions/`, and the one-time record
   * migration renamed the historical ones there without rewriting the stored
   * `log_path`. `pathFor` answers only the flat location, so it would hand the
   * archiver a name that does not exist and the copy would silently skip.
   * `readPathFor` walks the same candidates every other reader does; the bead
   * is passed because it is what makes the bead-scoped candidate reachable.
   *
   * @param {{ attempt_id?: string|null, bead_id?: string|null }} operation
   * @returns {string|null}
   */
  function sessionLogPathOf(operation) {
    if (!operation.attempt_id) {
      return null;
    }
    if (typeof deps.sessionLog.readPathFor === 'function') {
      return deps.sessionLog.readPathFor(deps.workspace, operation.attempt_id, {
        bead_id: operation.bead_id ?? null
      });
    }
    return deps.sessionLog.pathFor(deps.workspace, operation.attempt_id);
  }

  /**
   * @param {any} operation
   */
  async function archive(operation) {
    const source = operation.source_snapshot;
    deps.scheduler.fenceDiscardAttempt?.(operation.attempt_id);
    if (operation.process_identity && !deps.processController) {
      return fail(operation, 'process_controller_missing');
    }
    return archiveDiscardSource({
      workspace: deps.workspace,
      operation,
      store: deps.store,
      processController: deps.processController,
      // The archive seam writes its own `failDiscardOperation` records, so it
      // gets the same announce path `fail()` uses (UI-e98l).
      announceFailure:
        operation.kind === 'stale_work_backup_fresh'
          ? undefined
          : announceDiscardFailure,
      withTopologyLock: (work) =>
        deps.worktree.withTopologyLock(source.repo, async () => work()),
      createArchive: () =>
        source.residue === 'branch'
          ? typeof deps.archive.createBranch === 'function'
            ? deps.archive.createBranch({
                workspace: deps.workspace,
                archive_id: operation.operation_id,
                repo: source.repo,
                ref: `refs/heads/${source.branch}`,
                base_oid: source.base_oid,
                branch_head_sha: source.branch_head_sha
              })
            : { ok: false, reason: 'branch_archive_unwired' }
          : source.preexisting_absent === true
            ? typeof deps.archive.createCommittedSource === 'function'
              ? deps.archive.createCommittedSource({
                  workspace: deps.workspace,
                  operation_id: operation.operation_id,
                  source_snapshot: source,
                  session_log_path: sessionLogPathOf(operation)
                })
              : { ok: false, reason: 'committed_source_archive_unwired' }
            : deps.archive.create({
                workspace: deps.workspace,
                operation_id: operation.operation_id,
                repo: source.repo,
                worktree: source.worktree,
                target_base: source.base_oid || source.target_base,
                source_head: source.source_head,
                source_snapshot: source,
                session_log_path: sessionLogPathOf(operation)
              })
    });
  }

  /**
   * @param {any} operation
   */
  async function terminateRunner(operation) {
    const identity = operation.process_identity;
    /** @type {string|null} */
    let unconfirmed =
      typeof operation.source_snapshot?.process_unconfirmed === 'string'
        ? operation.source_snapshot.process_unconfirmed
        : null;
    if (identity) {
      if (!deps.processController) {
        return { ok: false, reason: 'process_controller_missing' };
      }
      const observed = deps.processController.probe(identity);
      if (observed.state === 'unknown') {
        const reason = observed.reason || 'identity_unknown';
        if (!forcedOperation(operation)) {
          return { ok: false, reason };
        }
        unconfirmed = reason;
      }
      if (observed.state === 'owned') {
        const term = deps.processController.signal(identity, 'SIGTERM');
        if (!term.ok) {
          return {
            ok: false,
            reason: term.reason || `identity_${term.state}`
          };
        }
        const continued = deps.processController.signal(identity, 'SIGCONT');
        if (!continued.ok && continued.state !== 'gone') {
          return {
            ok: false,
            reason: continued.reason || `identity_${continued.state}`
          };
        }
        const terminated = await deps.processController.terminate(identity);
        if (!terminated.ok && terminated.state !== 'recycled') {
          return {
            ok: false,
            reason: terminated.reason || `identity_${terminated.state}`
          };
        }
      }
    }
    if (operation.attempt_id) {
      const attempt = deps.store.snapshot(deps.workspace).attempts?.[
        operation.attempt_id
      ];
      // Persist the clock before the scheduler can write stop.json or
      // release.json, so a crash during that first request keeps the deadline.
      if (
        !operation.receipts?.hub_close_wait &&
        hubWindowPending(attempt) &&
        !advance(operation, operation.phase, {
          receipts: { hub_close_wait: startHubCloseWait(now()) }
        })
      ) {
        return { ok: false, reason: 'hub_close_wait_persist_failed' };
      }
      // 정산 전 status는 `captureSource`가 포착한 것을 넘긴다 (2026-08-29
      // held-tile-discard §4.2): 이 단계는 `runner_terminated`가 저장되기 전에
      // 죽으면 recovery가 다시 돌리는데, 그때 attempt 레코드는 이미 `discarded`라
      // 스스로는 자기가 무엇이었는지 답하지 못한다.
      const settled = await deps.scheduler.finalizeDiscardAttempt(
        deps.workspace,
        operation.attempt_id,
        operation.bead_id,
        typeof operation.source_snapshot?.attempt_status === 'string'
          ? operation.source_snapshot.attempt_status
          : null
      );
      if (!settled.ok) {
        return { ok: false, reason: settled.reason || 'attempt_settle_failed' };
      }
      if (unconfirmed !== null) {
        deps.store.markProcessUnconfirmed(deps.workspace, {
          bead_id: operation.bead_id,
          attempt_id: operation.attempt_id,
          reason: unconfirmed
        });
      }
    }
    return { ok: true };
  }

  /**
   * Whether a person's forced request drives this operation.
   *
   * @param {any} operation
   */
  function forcedOperation(operation) {
    return (
      operation.source_snapshot?.forced === true ||
      !!operation.receipts?.forced_finish
    );
  }

  /**
   * @param {any} operation
   */
  async function observeAndClosePr(operation) {
    const number = operation.source_snapshot.pr?.number;
    if (!Number.isFinite(number)) {
      return advance(operation, 'pr_closed', { mode: 'unmerged' });
    }
    // A pinned foreign PR is read and closed with `--repo <pinned slug>`
    // (UI-k467 §3.9), and a merge observed here is refused, never reverted.
    const foreign_target = operation.source_snapshot.foreign_target || null;
    const gh =
      foreign_target && typeof deps.gh.forSlug === 'function'
        ? deps.gh.forSlug(foreign_target.slug)
        : deps.gh;
    let observed = await gh.prDetail(operation.source_snapshot.repo, number);
    if (observed.state !== 'ok') {
      return fail(
        operation,
        `pr_state_unknown:${observed.reason || 'gh_empty'}`
      );
    }
    if (observed.data.state === 'MERGED') {
      if (foreign_target) {
        return fail(operation, 'foreign_merged_discard_unsupported');
      }
      return advance(operation, 'merged_revert', {
        mode: 'merged_revert',
        original_pr: observed.data
      });
    }
    if (observed.data.state === 'OPEN') {
      const closed = await gh.closePr(operation.source_snapshot.repo, number);
      observed = await gh.prDetail(operation.source_snapshot.repo, number);
      if (observed.state !== 'ok') {
        return fail(
          operation,
          `pr_close_readback_failed:${observed.reason || 'gh_empty'}`
        );
      }
      if (observed.data.state === 'MERGED') {
        if (foreign_target) {
          return fail(operation, 'foreign_merged_discard_unsupported');
        }
        return advance(operation, 'merged_revert', {
          mode: 'merged_revert',
          original_pr: observed.data
        });
      }
      if (observed.data.state !== 'CLOSED') {
        return fail(
          operation,
          `pr_close_failed:${closed.reason || 'unconfirmed'}`
        );
      }
    }
    if (observed.data.state !== 'CLOSED') {
      return fail(operation, `pr_state_invalid:${observed.data.state}`);
    }
    return advance(operation, 'pr_closed', {
      mode: 'unmerged',
      original_pr: observed.data,
      receipts: { pr_closed: { number, at: now() } }
    });
  }

  /** @param {string} value */
  function safeBranchPart(value) {
    return value.replace(/[^A-Za-z0-9._-]/g, '-');
  }

  /** @param {any} operation */
  async function observeMergedSource(operation) {
    if (typeof deps.gh.revertSource !== 'function') {
      return fail(operation, 'merged_revert_unwired');
    }
    const number = operation.source_snapshot.pr?.number;
    if (!Number.isFinite(number)) {
      return fail(operation, 'original_pr_missing');
    }
    const original = await deps.gh.revertSource(
      operation.source_snapshot.repo,
      number
    );
    if (original.state !== 'ok') {
      return fail(
        operation,
        `original_pr_observe_failed:${original.reason || 'unknown'}`
      );
    }
    const target_base = original.data.base_ref;
    const captured_pr = operation.source_snapshot.pr;
    if (
      target_base !== operation.source_snapshot.target_base ||
      !captured_pr ||
      original.data.number !== captured_pr.number ||
      original.data.base_ref !== captured_pr.base_ref ||
      original.data.head_ref !== captured_pr.head_ref ||
      original.data.head_sha !== captured_pr.head_sha
    ) {
      return fail(operation, 'original_pr_target_base_changed');
    }
    const fetched = await deps.gitRun(['fetch', 'origin', target_base], {
      cwd: operation.source_snapshot.repo
    });
    if (fetched.code !== 0) {
      return fail(operation, 'revert_target_base_fetch_failed');
    }
    const target = await deps.gitRun(
      ['rev-parse', `refs/remotes/origin/${target_base}`],
      { cwd: operation.source_snapshot.repo }
    );
    const target_sha = target.stdout.trim();
    if (target.code !== 0 || !/^[0-9a-f]{40}$/i.test(target_sha)) {
      return fail(operation, 'revert_target_base_unavailable');
    }
    return advance(operation, 'revert_source_observed', {
      mode: 'merged_revert',
      original_pr: original.data,
      receipts: {
        revert_source_observed: { at: now(), target_base, target_sha }
      }
    });
  }

  /**
   * Remove only a deterministic, pre-persist local preparation residue. The
   * private path, branch, pinned base HEAD, and absent remote ref must all agree;
   * anything else may be user or concurrent work and is preserved.
   *
   * @param {string} repo
   * @param {string} worktree
   * @param {string} branch
   * @param {string} target_sha
   */
  async function clearPreparedResidue(repo, worktree, branch, target_sha) {
    return deps.worktree.withTopologyLock(repo, async () => {
      const remote = await remoteRef(repo, branch);
      if (!remote.ok || remote.sha !== null) {
        return {
          ok: false,
          reason: remote.reason || 'revert_remote_ref_exists'
        };
      }
      const listed = await deps.gitRun(['worktree', 'list', '--porcelain'], {
        cwd: repo
      });
      if (listed.code !== 0) {
        return { ok: false, reason: 'revert_worktree_observe_failed' };
      }
      const path_present = listed.stdout.includes(`worktree ${worktree}`);
      if (path_present) {
        if (
          !hasExactRevertWorktree(listed.stdout, worktree, branch, target_sha)
        ) {
          return { ok: false, reason: 'revert_worktree_identity_changed' };
        }
        const removed = await deps.gitRun(
          ['worktree', 'remove', '--force', worktree],
          { cwd: repo }
        );
        if (removed.code !== 0) {
          return { ok: false, reason: 'revert_worktree_remove_failed' };
        }
      } else if (fs.existsSync(worktree)) {
        return { ok: false, reason: 'revert_worktree_unregistered' };
      }
      const local = await localRef(repo, branch);
      if (!local.ok || (local.sha !== null && local.sha !== target_sha)) {
        return {
          ok: false,
          reason: local.reason || 'revert_branch_identity_changed'
        };
      }
      if (local.sha !== null) {
        const deleted = await deps.gitRun(
          ['update-ref', '-d', `refs/heads/${branch}`, target_sha],
          { cwd: repo }
        );
        if (deleted.code !== 0) {
          return { ok: false, reason: 'revert_branch_remove_failed' };
        }
      }
      const readback = await localRef(repo, branch);
      return readback.ok && readback.sha === null
        ? { ok: true }
        : { ok: false, reason: 'revert_branch_remove_readback_failed' };
    });
  }

  /** @param {any} operation */
  async function prepareRevertLocal(operation) {
    if (!operation.original_pr || typeof deps.verifyRevert !== 'function') {
      return fail(operation, 'merged_revert_unwired');
    }
    const target_base = operation.original_pr.base_ref;
    const branch = `revert-${safeBranchPart(operation.bead_id)}-${safeBranchPart(operation.operation_id).slice(0, 12)}`;
    const parent = discardRevertWorktreeDir(
      deps.workspace,
      operation.operation_id
    );
    fs.mkdirSync(parent, { recursive: true });
    const worktree = path.join(parent, branch);
    const target_sha = operation.receipts?.revert_source_observed?.target_sha;
    if (typeof target_sha !== 'string') {
      return fail(operation, 'revert_target_base_unavailable');
    }
    const cleared = await clearPreparedResidue(
      operation.source_snapshot.repo,
      worktree,
      branch,
      target_sha
    );
    if (!cleared.ok) {
      return fail(operation, cleared.reason || 'revert_local_residue_unknown');
    }
    const built = await revertBuilder.prepare({
      repo: operation.source_snapshot.repo,
      worktree,
      branch,
      target_base,
      target_sha,
      original: operation.original_pr
    });
    if (!built.ok) {
      return fail(operation, built.reason || 'revert_build_failed');
    }
    return advance(operation, 'revert_local_prepared', {
      revert_pr: {
        branch,
        worktree,
        worktree_parent: parent,
        base_sha: built.base_sha,
        tree_sha: built.tree_sha,
        target_base
      },
      receipts: {
        revert_local_prepared: { at: now(), base_sha: built.base_sha }
      }
    });
  }

  /** @param {any} operation */
  async function commitRevert(operation) {
    const revert_pr = operation.revert_pr;
    const verifyRevert = deps.verifyRevert;
    if (
      !revert_pr ||
      typeof revert_pr.worktree !== 'string' ||
      typeof revert_pr.branch !== 'string' ||
      typeof revert_pr.base_sha !== 'string' ||
      typeof revert_pr.tree_sha !== 'string' ||
      typeof verifyRevert !== 'function'
    ) {
      return fail(operation, 'revert_worktree_identity_missing');
    }
    const branch = await deps.gitRun(['symbolic-ref', '--short', 'HEAD'], {
      cwd: revert_pr.worktree
    });
    const before = await deps.gitRun(['rev-parse', 'HEAD'], {
      cwd: revert_pr.worktree
    });
    if (
      branch.code !== 0 ||
      branch.stdout.trim() !== revert_pr.branch ||
      before.code !== 0 ||
      !/^[0-9a-f]{40}$/i.test(before.stdout.trim())
    ) {
      return fail(operation, 'revert_worktree_identity_changed');
    }
    const already_committed = before.stdout.trim() !== revert_pr.base_sha;
    if (already_committed) {
      const parent = await deps.gitRun(['rev-parse', 'HEAD^'], {
        cwd: revert_pr.worktree
      });
      const tree = await deps.gitRun(['rev-parse', 'HEAD^{tree}'], {
        cwd: revert_pr.worktree
      });
      const status = await deps.gitRun(['status', '--porcelain'], {
        cwd: revert_pr.worktree
      });
      const message = await deps.gitRun(['log', '-1', '--format=%B'], {
        cwd: revert_pr.worktree
      });
      if (
        parent.code !== 0 ||
        parent.stdout.trim() !== revert_pr.base_sha ||
        tree.code !== 0 ||
        tree.stdout.trim() !== revert_pr.tree_sha ||
        status.code !== 0 ||
        status.stdout.trim().length > 0 ||
        message.code !== 0 ||
        !message.stdout.includes(`Discard operation: ${operation.operation_id}`)
      ) {
        return fail(operation, 'revert_commit_identity_changed');
      }
    }
    const verified = await verifyRevert({
      repo: operation.source_snapshot.repo,
      worktree: revert_pr.worktree,
      base_sha: revert_pr.base_sha,
      bead_id: operation.bead_id
    });
    if (!verified?.ok) {
      return fail(
        operation,
        `revert_verify_failed:${verified?.reason || 'unknown'}`
      );
    }
    if (!already_committed) {
      const staged = await deps.gitRun(['add', '-A'], {
        cwd: revert_pr.worktree
      });
      if (staged.code !== 0) {
        return fail(operation, 'revert_stage_failed');
      }
      const tree = await deps.gitRun(['write-tree'], {
        cwd: revert_pr.worktree
      });
      if (tree.code !== 0 || tree.stdout.trim() !== revert_pr.tree_sha) {
        return fail(operation, 'revert_tree_changed_after_verify');
      }
      const committed = await deps.gitRun(
        [
          'commit',
          '-m',
          `Revert ${operation.bead_id}`,
          '-m',
          `Discard operation: ${operation.operation_id}`
        ],
        { cwd: revert_pr.worktree }
      );
      if (committed.code !== 0) {
        return fail(operation, 'revert_commit_failed');
      }
    }
    const local_head = await deps.gitRun(['rev-parse', 'HEAD'], {
      cwd: revert_pr.worktree
    });
    const revert_head_sha = local_head.stdout.trim();
    if (local_head.code !== 0 || !/^[0-9a-f]{40}$/i.test(revert_head_sha)) {
      return fail(operation, 'revert_head_observe_failed');
    }
    return advance(operation, 'revert_local_ready', {
      revert_pr: { ...revert_pr, head_sha: revert_head_sha },
      receipts: { revert_local_ready: { at: now(), head_sha: revert_head_sha } }
    });
  }

  /** @param {any} operation */
  async function pushRevert(operation) {
    const revert_pr = operation.revert_pr;
    if (
      !revert_pr ||
      typeof revert_pr.branch !== 'string' ||
      typeof revert_pr.worktree !== 'string' ||
      typeof revert_pr.head_sha !== 'string'
    ) {
      return fail(operation, 'revert_push_identity_missing');
    }
    const existing = await remoteRef(
      operation.source_snapshot.repo,
      revert_pr.branch
    );
    if (!existing.ok) {
      return fail(operation, existing.reason || 'revert_push_readback_failed');
    }
    if (existing.sha !== revert_pr.head_sha && existing.sha !== null) {
      return fail(operation, 'revert_remote_ref_changed');
    }
    const pushed =
      existing.sha === revert_pr.head_sha
        ? { code: 0 }
        : await deps.gitRun(
            ['push', 'origin', `${revert_pr.branch}:${revert_pr.branch}`],
            { cwd: revert_pr.worktree }
          );
    if (pushed.code !== 0) {
      return fail(operation, 'revert_push_failed');
    }
    const remote = await remoteRef(
      operation.source_snapshot.repo,
      revert_pr.branch
    );
    if (!remote.ok || remote.sha !== revert_pr.head_sha) {
      return fail(operation, remote.reason || 'revert_push_readback_failed');
    }
    return advance(operation, 'revert_remote_pushed', {
      receipts: {
        revert_remote_pushed: { at: now(), head_sha: revert_pr.head_sha }
      }
    });
  }

  /** @param {any} operation */
  async function openRevertPr(operation) {
    const revert_pr = operation.revert_pr;
    if (
      !revert_pr ||
      typeof revert_pr.branch !== 'string' ||
      typeof revert_pr.head_sha !== 'string' ||
      typeof operation.original_pr?.url !== 'string'
    ) {
      return fail(operation, 'revert_pr_identity_missing');
    }
    if (typeof deps.gh.createRevertPr !== 'function') {
      return fail(operation, 'merged_revert_unwired');
    }
    const revert = await deps.gh.createRevertPr(
      operation.source_snapshot.repo,
      {
        base: revert_pr.target_base,
        head: revert_pr.branch,
        head_sha: revert_pr.head_sha,
        title: `Revert ${operation.bead_id}`,
        body: `Rollback of ${operation.original_pr.url}\n\nDiscard operation: ${operation.operation_id}\nArchive: ${operation.backup?.path || 'unavailable'}`
      }
    );
    if (revert.state !== 'ok') {
      return fail(
        operation,
        `revert_pr_create_failed:${revert.reason || 'unknown'}`
      );
    }
    if (
      revert.data.base_ref !== revert_pr.target_base ||
      revert.data.head_ref !== revert_pr.branch ||
      revert.data.head_sha !== revert_pr.head_sha ||
      !Number.isFinite(revert.data.number) ||
      typeof revert.data.url !== 'string' ||
      revert.data.url.length === 0
    ) {
      return fail(operation, 'revert_pr_readback_mismatch');
    }
    return advance(operation, 'revert_pr_created', {
      mode: 'merged_revert',
      original_pr: operation.original_pr,
      revert_pr: {
        ...revert_pr,
        ...revert.data,
        branch: revert_pr.branch,
        head_sha: revert_pr.head_sha
      },
      receipts: {
        revert_pr_created: {
          at: now(),
          base_sha: revert_pr.base_sha,
          head_sha: revert_pr.head_sha
        }
      }
    });
  }

  /**
   * @param {string} output
   * @param {string} expected_path
   * @param {string} branch
   * @param {string} sha
   */
  function hasExactRevertWorktree(output, expected_path, branch, sha) {
    const blocks = output.trim().split('\n\n');
    return blocks.some((block) => {
      const lines = block.split('\n');
      return (
        lines.includes(`worktree ${expected_path}`) &&
        lines.includes(`HEAD ${sha}`) &&
        lines.includes(`branch refs/heads/${branch}`)
      );
    });
  }

  /** @param {any} operation */
  async function removeRevertWorktree(operation) {
    const revert_pr = operation.revert_pr;
    const repo = operation.source_snapshot.repo;
    if (
      !revert_pr ||
      typeof revert_pr.worktree !== 'string' ||
      typeof revert_pr.branch !== 'string' ||
      typeof revert_pr.head_sha !== 'string'
    ) {
      return fail(operation, 'revert_worktree_identity_missing');
    }
    const result = await deps.worktree.withTopologyLock(repo, async () => {
      const listed = await deps.gitRun(['worktree', 'list', '--porcelain'], {
        cwd: repo
      });
      if (listed.code !== 0) {
        return { ok: false, reason: 'revert_worktree_observe_failed' };
      }
      if (
        !hasExactRevertWorktree(
          listed.stdout,
          revert_pr.worktree,
          revert_pr.branch,
          revert_pr.head_sha
        )
      ) {
        const missing = !listed.stdout.includes(
          `worktree ${revert_pr.worktree}`
        );
        return missing
          ? { ok: true, already_removed: true }
          : { ok: false, reason: 'revert_worktree_identity_changed' };
      }
      const branch_ref = await deps.gitRun(
        ['rev-parse', '--verify', '--quiet', `refs/heads/${revert_pr.branch}`],
        { cwd: repo }
      );
      if (
        branch_ref.code !== 0 ||
        branch_ref.stdout.trim() !== revert_pr.head_sha
      ) {
        return { ok: false, reason: 'revert_branch_identity_changed' };
      }
      const removed = await deps.gitRun(
        ['worktree', 'remove', '--force', revert_pr.worktree],
        { cwd: repo }
      );
      if (removed.code !== 0) {
        return { ok: false, reason: 'revert_worktree_remove_failed' };
      }
      const readback = await deps.gitRun(['worktree', 'list', '--porcelain'], {
        cwd: repo
      });
      return readback.code === 0 &&
        !readback.stdout.includes(`worktree ${revert_pr.worktree}`)
        ? { ok: true }
        : { ok: false, reason: 'revert_worktree_remove_readback_failed' };
    });
    if (!result.ok) {
      return fail(operation, result.reason || 'revert_worktree_remove_failed');
    }
    return advance(operation, 'revert_worktree_removed', {
      receipts: { revert_worktree_removed: { at: now() } }
    });
  }

  /** @param {any} operation */
  async function resolveRevertBead(operation) {
    try {
      if ((await deps.bd.readStatus(operation.bead_id)) !== 'resolved') {
        await deps.bd.setStatus(operation.bead_id, 'resolved');
      }
      if ((await deps.bd.readStatus(operation.bead_id)) !== 'resolved') {
        return fail(operation, 'revert_bd_status_readback_failed');
      }
    } catch {
      return fail(operation, 'revert_bd_status_write_failed');
    }
    return advance(operation, 'revert_bead_resolved', {
      receipts: { revert_bead_resolved: { at: now() } }
    });
  }

  /** @param {any} operation */
  async function bindRevertPrUrl(operation) {
    if (typeof deps.bd.setMetadata !== 'function') {
      return fail(operation, 'revert_bd_metadata_unwired');
    }
    try {
      if (
        (await deps.bd.readMetadata(operation.bead_id, 'pr_url')) !==
        operation.revert_pr.url
      ) {
        await deps.bd.setMetadata(
          operation.bead_id,
          'pr_url',
          operation.revert_pr.url
        );
      }
      if (
        (await deps.bd.readMetadata(operation.bead_id, 'pr_url')) !==
        operation.revert_pr.url
      ) {
        return fail(operation, 'revert_bd_pr_url_readback_failed');
      }
    } catch {
      return fail(operation, 'revert_bd_pr_url_write_failed');
    }
    return advance(operation, 'revert_pr_url_bound', {
      receipts: { revert_pr_url_bound: { at: now() } }
    });
  }

  /** @param {any} operation */
  function recordRevertWait(operation) {
    return advance(operation, 'revert_pr_wait', {
      receipts: { revert_pr_wait: { at: now() } }
    });
  }

  /** @param {any} operation */
  async function observeRevertPr(operation) {
    const number = operation.revert_pr?.number;
    if (!Number.isFinite(number)) {
      return fail(operation, 'revert_pr_missing');
    }
    const observed = await deps.gh.prDetail(
      operation.source_snapshot.repo,
      number
    );
    if (observed.state !== 'ok') {
      return fail(
        operation,
        `revert_pr_observe_failed:${observed.reason || 'unknown'}`
      );
    }
    const expected = operation.revert_pr;
    if (
      observed.data.number !== expected.number ||
      observed.data.url !== expected.url ||
      observed.data.base_ref !== expected.target_base ||
      observed.data.head_ref !== (expected.head_ref || expected.branch) ||
      observed.data.head_sha !== expected.head_sha
    ) {
      return fail(operation, 'revert_pr_identity_changed');
    }
    if (observed.data.state === 'OPEN') {
      return {
        ok: true,
        operation_id: operation.operation_id,
        pending: 'revert_pr_wait'
      };
    }
    const observed_revert_pr = {
      ...expected,
      state: observed.data.state,
      merged_sha: observed.data.merged_sha || null
    };
    if (observed.data.state === 'CLOSED') {
      const persisted = advance(operation, operation.phase, {
        revert_pr: observed_revert_pr
      });
      return persisted
        ? fail(persisted, 'revert_pr_closed_unmerged')
        : fail(operation, 'revert_pr_state_persist_failed');
    }
    if (observed.data.state !== 'MERGED') {
      return fail(operation, 'revert_pr_state_invalid');
    }
    if (!/^[0-9a-f]{40}$/i.test(observed.data.merged_sha || '')) {
      return fail(operation, 'revert_pr_merge_sha_missing');
    }
    return advance(operation, 'rollback_base_sync', {
      revert_pr: observed_revert_pr,
      receipts: {
        revert_pr_merged: { at: now(), merge_sha: observed.data.merged_sha }
      }
    });
  }

  /** @param {any} operation */
  async function rollbackBaseSync(operation) {
    if (typeof deps.rollbackBaseSync !== 'function') {
      return fail(operation, 'rollback_base_sync_unwired');
    }
    const synced = await deps.rollbackBaseSync({
      base_ref: operation.original_pr?.base_ref
    });
    if (!synced?.ok || typeof synced.sha !== 'string') {
      return fail(
        operation,
        `rollback_base_sync_failed:${synced?.reason || 'unknown'}`
      );
    }
    const merge_sha = operation.receipts?.revert_pr_merged?.merge_sha;
    const integrated = await deps.gitRun(
      ['merge-base', '--is-ancestor', merge_sha, synced.sha],
      { cwd: operation.source_snapshot.repo }
    );
    if (integrated.code !== 0) {
      return fail(operation, 'rollback_merge_not_on_target_base');
    }
    return advance(operation, 'rollback_verified', {
      receipts: { rollback_base_sync: { at: now(), base_sha: synced.sha } }
    });
  }

  /** @param {any} operation */
  async function rollbackVerify(operation) {
    if (typeof deps.rollbackVerify !== 'function') {
      return fail(operation, 'rollback_verify_unwired');
    }
    const base_sha = operation.receipts?.rollback_base_sync?.base_sha;
    const verified = await deps.rollbackVerify(operation.bead_id, base_sha);
    if (!verified?.ok) {
      return fail(
        operation,
        `rollback_verify_failed:${verified?.reason || 'unknown'}`
      );
    }
    return advance(operation, 'rollback_source_cleanup', {
      receipts: { rollback_verified: { at: now(), base_sha } }
    });
  }

  /** @param {any} operation */
  async function rollbackRemoveSourceWorktree(operation) {
    const source = operation.source_snapshot;
    if (source.preexisting_absent === true) {
      const observed = await deps.worktree.observeOwnedByBead({
        repo: source.repo,
        bead_id: operation.bead_id
      });
      if (!observed.ok || observed.present) {
        return fail(
          operation,
          observed.reason || 'rollback_source_worktree_reappeared'
        );
      }
      return advance(operation, 'rollback_source_local_removed', {
        receipts: {
          rollback_source_worktree_removed: {
            at: now(),
            already_absent: true
          }
        }
      });
    }
    const removed = await deps.worktree.removeByBranch({
      repo: source.repo,
      branch: source.branch,
      expected_path: source.worktree,
      expected_head: source.source_head
    });
    if (!removed.ok) {
      return fail(
        operation,
        `rollback_source_worktree_failed:${removed.reason || 'unknown'}`
      );
    }
    return advance(operation, 'rollback_source_local_removed', {
      receipts: { rollback_source_worktree_removed: { at: now() } }
    });
  }

  /**
   * @param {any} operation
   * @param {string} branch
   * @param {string|null} expected_sha
   * @param {import('./discard-phase.js').DiscardPhase} next_phase
   * @param {string} receipt
   */
  async function rollbackRemoveLocalRef(
    operation,
    branch,
    expected_sha,
    next_phase,
    receipt
  ) {
    const result = await deps.worktree.withTopologyLock(
      operation.source_snapshot.repo,
      async () => {
        const before = await localRef(operation.source_snapshot.repo, branch);
        if (
          !before.ok ||
          (before.sha !== null && before.sha !== expected_sha)
        ) {
          return { ok: false, reason: before.reason || 'local_ref_changed' };
        }
        if (before.sha !== null) {
          const deleted = await deps.gitRun(
            ['update-ref', '-d', `refs/heads/${branch}`, before.sha],
            { cwd: operation.source_snapshot.repo }
          );
          if (deleted.code !== 0) {
            return { ok: false, reason: 'local_ref_delete_failed' };
          }
        }
        const after = await localRef(operation.source_snapshot.repo, branch);
        return after.ok && after.sha === null
          ? { ok: true }
          : { ok: false, reason: after.reason || 'local_ref_delete_failed' };
      }
    );
    if (!result.ok) {
      return fail(
        operation,
        `rollback_${receipt}_failed:${result.reason || 'unknown'}`
      );
    }
    return advance(operation, next_phase, {
      receipts: { [receipt]: { at: now() } }
    });
  }

  /**
   * @param {any} operation
   * @param {string} branch
   * @param {string|null} expected_sha
   * @param {import('./discard-phase.js').DiscardPhase} next_phase
   * @param {string} receipt
   */
  async function rollbackRemoveRemoteRef(
    operation,
    branch,
    expected_sha,
    next_phase,
    receipt
  ) {
    const result = await deps.worktree.withTopologyLock(
      operation.source_snapshot.repo,
      async () => {
        const before = await remoteRef(operation.source_snapshot.repo, branch);
        if (
          !before.ok ||
          (before.sha !== null && before.sha !== expected_sha)
        ) {
          return { ok: false, reason: before.reason || 'remote_ref_changed' };
        }
        if (before.sha !== null) {
          const deleted = await deps.gitRun(
            [
              'push',
              `--force-with-lease=refs/heads/${branch}:${before.sha}`,
              'origin',
              `:refs/heads/${branch}`
            ],
            { cwd: operation.source_snapshot.repo }
          );
          if (deleted.code !== 0) {
            return { ok: false, reason: 'remote_ref_delete_failed' };
          }
        }
        const after = await remoteRef(operation.source_snapshot.repo, branch);
        return after.ok && after.sha === null
          ? { ok: true }
          : { ok: false, reason: after.reason || 'remote_ref_delete_failed' };
      }
    );
    if (!result.ok) {
      return fail(
        operation,
        `rollback_${receipt}_failed:${result.reason || 'unknown'}`
      );
    }
    return advance(operation, next_phase, {
      receipts: { [receipt]: { at: now() } }
    });
  }

  /**
   * @param {any} operation
   */
  async function removeWorktree(operation) {
    const source = operation.source_snapshot;
    const result = await deps.worktree.removeByBranch({
      repo: source.repo,
      branch: source.branch,
      expected_path: source.worktree,
      expected_head: source.source_head,
      ...(operation.kind === 'stale_work_backup_fresh'
        ? {
            expected_base_oid: source.base_oid,
            expected_status_digest: source.status_digest
          }
        : {})
    });
    if (!result.ok) {
      if (result.reason === 'identity_changed') {
        return fail(operation, 'worktree_identity_changed');
      }
      return fail(
        operation,
        `worktree_remove_failed:${result.reason || 'unknown'}`
      );
    }
    return advance(
      operation,
      operation.kind === 'stale_work_backup_fresh'
        ? 'stale_worktree_removed'
        : 'worktree_removed',
      {
        receipts: { worktree_removed: { at: now() } }
      }
    );
  }

  /**
   * Re-observe the complete archived identity immediately before the first
   * cleanup mutation. A matching HEAD alone is insufficient because dirty or
   * untracked content may have changed after the archive was verified.
   *
   * @param {NonNullable<ReturnType<typeof operationOf>>} operation
   */
  async function verifyStaleCleanupSource(operation) {
    const source = operation.source_snapshot;
    if (deps.external?.get(deps.workspace, operation.bead_id)) {
      return { ok: false, reason: 'external_pr_owner' };
    }
    const remote = await remoteRef(source.repo, source.branch);
    if (!remote.ok || remote.sha !== null) {
      return {
        ok: false,
        reason: remote.reason || 'remote_branch_owner'
      };
    }
    if (source.residue === 'branch') {
      const local = await localRef(source.repo, source.branch);
      if (!local.ok) {
        return {
          ok: false,
          reason: local.reason || 'local_ref_observe_failed'
        };
      }
      if (local.sha === null) {
        return { ok: true };
      }
      if (local.sha !== source.branch_head_sha) {
        return { ok: false, reason: 'local_ref_changed' };
      }
    }
    let observed;
    try {
      observed = await deps.worktree.removeIfDiscardable({
        repo: source.repo,
        bead_id: operation.bead_id,
        base: source.base_oid,
        preserve: true
      });
    } catch {
      return { ok: false, reason: 'source_observe_failed' };
    }
    const expected = {
      worktree_realpath: source.worktree,
      branch: source.branch,
      head_sha: source.source_head,
      branch_head_sha: source.branch_head_sha,
      base_oid: source.base_oid,
      status_digest: source.status_digest
    };
    if (source.residue === 'branch') {
      if (!staleResidueIntact(expected, observed)) {
        return { ok: false, reason: 'worktree_identity_changed' };
      }
      return { ok: true };
    }
    const worktree_already_removed =
      observed.owned === true &&
      observed.identity?.worktree_realpath === null &&
      observed.identity.head_sha === null &&
      observed.identity.base_oid === source.base_oid &&
      (observed.identity.branch === null ||
        observed.identity.branch === source.branch);
    if (worktree_already_removed) {
      return { ok: true };
    }
    if (!staleResidueIntact(expected, observed)) {
      return { ok: false, reason: 'worktree_identity_changed' };
    }
    return { ok: true };
  }

  /**
   * @param {any} operation
   */
  async function removeLocalRef(operation) {
    const { repo, branch } = operation.source_snapshot;
    const result = await deps.worktree.withTopologyLock(repo, async () => {
      const before = await localRef(repo, branch);
      if (!before.ok) {
        return before;
      }
      const before_sha = typeof before.sha === 'string' ? before.sha : null;
      if (
        before_sha !== null &&
        before_sha !== operation.source_snapshot.local_branch_sha
      ) {
        return { ok: false, reason: 'local_ref_changed' };
      }
      if (before_sha !== null) {
        const deleted = await deps.gitRun(
          ['update-ref', '-d', `refs/heads/${branch}`, before_sha],
          { cwd: repo }
        );
        if (deleted.code !== 0) {
          return { ok: false, reason: 'local_ref_delete_failed' };
        }
      }
      const after = await localRef(repo, branch);
      return after.ok && after.sha === null
        ? { ok: true }
        : { ok: false, reason: 'local_ref_delete_failed' };
    });
    if (!result.ok) {
      return fail(operation, result.reason || 'local_ref_delete_failed');
    }
    return advance(
      operation,
      operation.kind === 'stale_work_backup_fresh'
        ? 'stale_local_ref_removed'
        : 'local_ref_removed',
      {
        receipts: { local_ref_removed: { at: now() } }
      }
    );
  }

  /**
   * @param {any} operation
   */
  async function removeRemoteRef(operation) {
    const { repo, branch } = operation.source_snapshot;
    const result = await deps.worktree.withTopologyLock(repo, async () => {
      const before = await remoteRef(repo, branch);
      if (!before.ok) {
        return before;
      }
      if (
        before.sha !== null &&
        before.sha !== operation.source_snapshot.remote_branch_sha
      ) {
        return { ok: false, reason: 'remote_ref_changed' };
      }
      if (before.sha !== null) {
        const deleted = await deps.gitRun(
          [
            'push',
            `--force-with-lease=refs/heads/${branch}:${before.sha}`,
            'origin',
            `:refs/heads/${branch}`
          ],
          { cwd: repo }
        );
        if (deleted.code !== 0) {
          return { ok: false, reason: 'remote_ref_delete_failed' };
        }
      }
      const after = await remoteRef(repo, branch);
      return after.ok && after.sha === null
        ? { ok: true }
        : {
            ok: false,
            reason: after.reason || 'remote_ref_delete_failed'
          };
    });
    if (!result.ok) {
      return fail(operation, result.reason || 'remote_ref_delete_failed');
    }
    return advance(operation, 'remote_ref_removed', {
      receipts: { remote_ref_removed: { at: now() } }
    });
  }

  /**
   * @param {unknown} value
   * @returns {value is { present: boolean, value?: unknown }}
   */
  function isAuthorityValue(value) {
    if (value === null || typeof value !== 'object') {
      return false;
    }
    const candidate = /** @type {{ present?: unknown }} */ (value);
    return (
      typeof candidate.present === 'boolean' &&
      (!candidate.present || Object.hasOwn(candidate, 'value'))
    );
  }

  /**
   * @param {Record<string, any>} issue
   * @returns {Record<string, { present: boolean, value?: unknown }>|null}
   */
  function parentAuthorityOf(issue) {
    if (!issue || typeof issue !== 'object') {
      return null;
    }
    const metadata =
      issue.metadata && typeof issue.metadata === 'object'
        ? issue.metadata
        : {};
    /** @type {Record<string, { present: boolean, value?: unknown }>} */
    const authority = {};
    for (const key of [
      'spec_id',
      'plan_path',
      'spec_review',
      'plan_review',
      'plan_approval',
      'shared_spec',
      'shared_source',
      'shared_registration',
      'shared_result',
      'planned_execution'
    ]) {
      const source = key === 'spec_id' ? issue : metadata;
      authority[key] = Object.hasOwn(source, key)
        ? { present: true, value: source[key] }
        : { present: false };
    }
    return authority;
  }

  /**
   * @param {Record<string, { present: boolean, value?: unknown }>} left
   * @param {Record<string, { present: boolean, value?: unknown }>} right
   */
  function hasSameAuthority(left, right) {
    for (const key of [
      'spec_id',
      'plan_path',
      'spec_review',
      'plan_review',
      'plan_approval',
      'shared_spec',
      'shared_source',
      'shared_registration',
      'shared_result',
      'planned_execution'
    ]) {
      if (
        !Object.hasOwn(left, key) &&
        right?.[key]?.present === false &&
        (key.startsWith('shared_') || key === 'planned_execution')
      ) {
        continue;
      }
      if (!isAuthorityValue(left?.[key]) || !isAuthorityValue(right?.[key])) {
        return false;
      }
      if (left[key].present !== right[key].present) {
        return false;
      }
      if (
        left[key].present &&
        JSON.stringify(left[key].value) !== JSON.stringify(right[key].value)
      ) {
        return false;
      }
    }
    return true;
  }

  /**
   * @param {any} operation
   * @param {import('./discard-phase.js').DiscardPhase} next_phase
   */
  async function deletePhaseChildren(operation, next_phase) {
    const snapshot = operation.source_snapshot?.phase_children;
    if (!Array.isArray(snapshot)) {
      return fail(operation, 'phase_child_snapshot_missing');
    }
    /** @type {Set<string>} */
    const snapshot_ids = new Set();
    for (const child of snapshot) {
      if (
        !child ||
        typeof child.id !== 'string' ||
        child.id.length === 0 ||
        child.id === operation.bead_id ||
        snapshot_ids.has(child.id)
      ) {
        return fail(operation, 'phase_child_snapshot_invalid');
      }
      snapshot_ids.add(child.id);
    }
    let current_children;
    try {
      current_children = await deps.bd.listChildren(operation.bead_id);
      if (!Array.isArray(current_children)) {
        return fail(operation, 'phase_children_delete_failed');
      }
      /** @type {Set<string>} */
      const current_ids = new Set();
      for (const listed of current_children) {
        const child_id = listed?.id;
        if (
          typeof child_id !== 'string' ||
          child_id.length === 0 ||
          current_ids.has(child_id) ||
          !snapshot_ids.has(child_id)
        ) {
          return fail(operation, 'phase_child_set_changed');
        }
        current_ids.add(child_id);
        const child = await deps.bd.readIssue(child_id);
        if (
          !child ||
          child.id !== child_id ||
          child.metadata?.parent !== operation.bead_id ||
          typeof child.metadata?.plan_task_anchor !== 'string' ||
          child.metadata.plan_task_anchor.length === 0
        ) {
          return fail(operation, 'phase_children_delete_failed');
        }
        const descendants = await deps.bd.listChildren(child_id);
        if (!Array.isArray(descendants)) {
          return fail(operation, 'phase_children_delete_failed');
        }
        if (descendants.length > 0) {
          return fail(operation, 'phase_child_nested');
        }
      }
      /** @type {string[]} */
      const remaining_ids = [];
      for (const child_id of snapshot_ids) {
        const found = await deps.bd.findIssue(child_id);
        if (found === null) {
          continue;
        }
        if (!current_ids.has(child_id)) {
          return fail(operation, 'phase_child_set_changed');
        }
        remaining_ids.push(child_id);
      }
      if (remaining_ids.length > 0) {
        await deps.bd.deleteIssues(remaining_ids);
      }
    } catch {
      return fail(operation, 'phase_children_delete_failed');
    }
    try {
      for (const child_id of snapshot_ids) {
        if ((await deps.bd.findIssue(child_id)) !== null) {
          return fail(operation, 'phase_children_readback_failed');
        }
      }
      const remaining_children = await deps.bd.listChildren(operation.bead_id);
      if (
        !Array.isArray(remaining_children) ||
        remaining_children.length !== 0
      ) {
        return fail(operation, 'phase_children_readback_failed');
      }
    } catch {
      return fail(operation, 'phase_children_readback_failed');
    }
    return advance(operation, next_phase, {
      receipts: { phase_children_deleted: { at: now() } }
    });
  }

  /**
   * @param {any} operation
   * @param {import('./discard-phase.js').DiscardPhase} next_phase
   */
  async function resetParent(operation, next_phase) {
    const baseline = operation.source_snapshot?.parent_authority;
    if (!baseline || typeof baseline !== 'object') {
      return fail(operation, 'parent_authority_snapshot_missing');
    }
    try {
      const before = await deps.bd.readIssue(operation.bead_id);
      const current_authority = parentAuthorityOf(before);
      if (
        !current_authority ||
        !hasSameAuthority(baseline, current_authority)
      ) {
        return fail(operation, 'bd_parent_authority_changed');
      }
      await deps.bd.updateFields(operation.bead_id, {
        status: 'open',
        unset: ['pr_url', 'impl_review', 'last_checked_sha']
      });
      const after = await deps.bd.readIssue(operation.bead_id);
      const after_authority = parentAuthorityOf(after);
      if (
        after.status !== 'open' ||
        Object.hasOwn(after.metadata || {}, 'pr_url') ||
        Object.hasOwn(after.metadata || {}, 'impl_review') ||
        Object.hasOwn(after.metadata || {}, 'last_checked_sha') ||
        !after_authority ||
        !hasSameAuthority(baseline, after_authority)
      ) {
        return fail(operation, 'bd_parent_reset_readback_failed');
      }
    } catch {
      return fail(operation, 'bd_parent_reset_failed');
    }
    return advance(operation, next_phase, {
      receipts: { parent_reset: { at: now() } }
    });
  }

  /**
   * The owned residue a discarded foreign PR leaves in its target (UI-k467
   * §3.9 → §3.6 step 4): the target worktree, local branch and remote head
   * branch at the PR head the discard pinned. Dirty or unknown state is kept;
   * a failure is a warning that never blocks the reset.
   *
   * @param {any} operation
   */
  async function cleanupForeignTargetResidue(operation) {
    const target = operation.source_snapshot?.foreign_target || null;
    if (!target) {
      return;
    }
    try {
      const bound = await bindForeignTarget(target, deps.gitRun);
      if (!bound.ok) {
        log('foreign residue kept for %s: %s', operation.bead_id, bound.reason);
        return;
      }
      const pr = operation.source_snapshot.pr || null;
      const result = await cleanupForeignResidue({
        target: bound.target,
        bead_id: operation.bead_id,
        head_sha: typeof pr?.head_sha === 'string' ? pr.head_sha : null,
        head_ref: typeof pr?.head_ref === 'string' ? pr.head_ref : null,
        gitRun: deps.gitRun
      });
      if (result.kept.length > 0) {
        log(
          'foreign residue kept for %s: %s',
          operation.bead_id,
          result.kept.join(', ')
        );
      }
    } catch (err) {
      log('foreign residue cleanup failed for %s: %o', operation.bead_id, err);
    }
  }

  /**
   * @param {string} operation_id
   */
  async function driveOperation(operation_id) {
    for (let count = 0; count < 20; count += 1) {
      const operation = operationOf(operation_id);
      if (!operation) {
        return { ok: false, reason: 'operation_not_found' };
      }
      if (!discardOperationActive(operation)) {
        return operation.phase === 'abandoned'
          ? { ok: false, reason: 'operation_abandoned' }
          : { ok: true, operation_id };
      }
      if (abandoning.has(operation_id)) {
        return { ok: false, operation_id, reason: 'operation_abandoned' };
      }
      if (operation.last_error) {
        return {
          ok: false,
          operation_id,
          phase: operation.phase,
          reason: operation.last_error
        };
      }
      if (operation.phase === 'merged_revert') {
        if (typeof deps.gh.revertSource !== 'function') {
          return { ok: true, operation_id, pending: 'merged_revert' };
        }
        const result = await observeMergedSource(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_phase_persist_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_source_observed') {
        const result = await prepareRevertLocal(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_prepare_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_local_prepared') {
        const result = await commitRevert(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_commit_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_local_ready') {
        const result = await pushRevert(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_push_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_remote_pushed') {
        const result = await openRevertPr(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_pr_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_pr_wait') {
        const result = await observeRevertPr(operation);
        if (!result || result.ok === false || result.pending) {
          return result || fail(operation, 'rollback_observe_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_pr_created') {
        const result = await removeRevertWorktree(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_worktree_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_worktree_removed') {
        const result = await resolveRevertBead(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_bead_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_bead_resolved') {
        const result = await bindRevertPrUrl(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_pr_url_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'revert_pr_url_bound') {
        const result = recordRevertWait(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'revert_pr_wait_persist_failed');
        }
        continue;
      }
      if (operation.phase === 'rollback_base_sync') {
        const result = await rollbackBaseSync(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'rollback_base_sync_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'rollback_verified') {
        const result = await rollbackVerify(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'rollback_verify_phase_failed');
        }
        continue;
      }
      if (operation.phase === 'rollback_source_cleanup') {
        const result = await rollbackRemoveSourceWorktree(operation);
        if (!result || result.ok === false) {
          return (
            result || fail(operation, 'rollback_source_worktree_phase_failed')
          );
        }
        continue;
      }
      if (operation.phase === 'rollback_source_local_removed') {
        const result = await rollbackRemoveLocalRef(
          operation,
          operation.source_snapshot.branch,
          operation.source_snapshot.local_branch_sha,
          'rollback_source_remote_removed',
          'rollback_source_local_removed'
        );
        if (!result || result.ok === false) {
          return (
            result || fail(operation, 'rollback_source_local_phase_failed')
          );
        }
        continue;
      }
      if (operation.phase === 'rollback_source_remote_removed') {
        const result = await rollbackRemoveRemoteRef(
          operation,
          operation.source_snapshot.branch,
          operation.source_snapshot.remote_branch_sha,
          'rollback_revert_local_removed',
          'rollback_source_remote_removed'
        );
        if (!result || result.ok === false) {
          return (
            result || fail(operation, 'rollback_source_remote_phase_failed')
          );
        }
        continue;
      }
      if (operation.phase === 'rollback_revert_local_removed') {
        const result = await rollbackRemoveLocalRef(
          operation,
          operation.revert_pr.branch,
          operation.revert_pr.head_sha,
          'rollback_revert_remote_removed',
          'rollback_revert_local_removed'
        );
        if (!result || result.ok === false) {
          return (
            result || fail(operation, 'rollback_revert_local_phase_failed')
          );
        }
        continue;
      }
      if (operation.phase === 'rollback_revert_remote_removed') {
        const result = await rollbackRemoveRemoteRef(
          operation,
          operation.revert_pr.branch,
          operation.revert_pr.head_sha,
          'rollback_phase_children_deleting',
          'rollback_revert_remote_removed'
        );
        if (!result || result.ok === false) {
          return (
            result || fail(operation, 'rollback_revert_remote_phase_failed')
          );
        }
        continue;
      }
      if (operation.phase === 'rollback_bead_opened') {
        return fail(operation, 'phase_child_snapshot_missing');
      }
      if (operation.phase === 'rollback_pr_url_cleared') {
        return fail(operation, 'phase_child_snapshot_missing');
      }
      if (
        operation.phase === 'bead_opened' ||
        operation.phase === 'bead_pr_url_cleared'
      ) {
        return fail(operation, 'phase_child_snapshot_missing');
      }
      if (operation.phase === 'rollback_finalized') {
        await deps.scheduler.tick(deps.workspace);
        const completed = deps.store.completeDiscardOperation(deps.workspace, {
          operation_id,
          expected_phase: operation.phase
        });
        if (!completed.ok) {
          return fail(operation, 'rollback_finalize_persist_failed');
        }
        notifyChanged(deps.workspace);
        return { ok: true, operation_id };
      }
      if (operation.phase === 'rollback_phase_children_deleting') {
        const result = await deletePhaseChildren(
          operation,
          'rollback_phase_children_deleted'
        );
        if (!result || result.ok === false) {
          return result || fail(operation, 'rollback_phase_children_failed');
        }
        continue;
      }
      if (operation.phase === 'rollback_phase_children_deleted') {
        const result = await resetParent(operation, 'rollback_finalized');
        if (!result || result.ok === false) {
          return result || fail(operation, 'rollback_parent_reset_failed');
        }
        continue;
      }
      if (
        operation.phase === 'requested' &&
        operation.source_snapshot.attemptless_foreign === true
      ) {
        // Nothing of the rig to archive and no runner to stop (UI-k467 §3.9):
        // the first effect is the target PR's close.
        if (!advance(operation, 'runner_terminated')) {
          return fail(operation, 'runner_phase_persist_failed');
        }
        continue;
      }
      if (
        operation.phase === 'requested' &&
        operation.source_snapshot.residue_absent === true
      ) {
        // Nothing to archive, but the attempt still has to be ended and
        // settled (worker-force-api §2).
        deps.scheduler.fenceDiscardAttempt?.(operation.attempt_id);
        if (!advance(operation, 'backup_verified')) {
          return fail(operation, 'backup_phase_persist_failed');
        }
        continue;
      }
      if (operation.phase === 'requested') {
        const result = await archive(operation);
        if (!result.ok) {
          if (operation.kind === 'stale_work_backup_fresh') {
            return fail(
              operationOf(operation_id),
              result.reason || 'backup_failed'
            );
          }
          return {
            ok: false,
            operation_id,
            phase: operation.phase,
            reason: result.reason
          };
        }
        continue;
      }
      if (
        operation.kind === 'stale_work_backup_fresh' &&
        operation.phase === 'backup_verified'
      ) {
        const verified = await verifyStaleCleanupSource(operation);
        if (!verified.ok) {
          return fail(operation, verified.reason || 'source_verify_failed');
        }
        const result =
          operation.source_snapshot.residue === 'branch'
            ? await removeLocalRef(operation)
            : await removeWorktree(operation);
        if (!result || result.ok === false) {
          return (
            result ||
            fail(
              operation,
              operation.source_snapshot.residue === 'branch'
                ? 'local_ref_phase_persist_failed'
                : 'worktree_phase_persist_failed'
            )
          );
        }
        continue;
      }
      if (
        operation.kind === 'stale_work_backup_fresh' &&
        operation.phase === 'stale_worktree_removed'
      ) {
        const result = await removeLocalRef(operation);
        if (!result || result.ok === false) {
          return result || fail(operation, 'local_ref_phase_persist_failed');
        }
        continue;
      }
      if (
        operation.kind === 'stale_work_backup_fresh' &&
        operation.phase === 'stale_local_ref_removed'
      ) {
        const completed = deps.store.completeDiscardOperation(deps.workspace, {
          operation_id,
          expected_phase: operation.phase
        });
        if (!completed.ok) {
          return fail(operation, 'stale_work_finalize_failed');
        }
        notifyChanged(deps.workspace);
        return {
          ok: true,
          operation_id,
          backup_path: operation.backup?.path || null
        };
      }
      if (operation.phase === 'backup_verified') {
        const started_at = now();
        const result = await terminateRunner(operation);
        if (!result.ok) {
          if (
            result.reason === 'hub_runner_stopping' ||
            result.reason === 'hub_window_closing'
          ) {
            const stage =
              result.reason === 'hub_runner_stopping'
                ? 'runner_stopping'
                : 'window_closing';
            return waitForHubClose(
              operationOf(operation_id),
              stage,
              started_at
            );
          }
          return fail(operation, result.reason);
        }
        if (!advance(operation, 'runner_terminated')) {
          return fail(operation, 'runner_phase_persist_failed');
        }
        continue;
      }
      if (operation.phase === 'runner_terminated') {
        const next = await observeAndClosePr(operation);
        if (!next || next.ok === false) {
          return next || fail(operation, 'pr_phase_persist_failed');
        }
        continue;
      }
      /** @type {Record<string, (operation: any) => Promise<any>>} */
      const handlers = {
        // An attempt-less pinned foreign source has no rig worktree or branch;
        // its owned residue lives in the target and is removed just before
        // the parent reset (UI-k467 §3.9 → §3.6 step 4).
        pr_closed: async (operation) =>
          operation.source_snapshot.attemptless_foreign === true ||
          operation.source_snapshot.residue_absent === true
            ? advance(operation, 'remote_ref_removed', {
                receipts: { rig_residue_absent: { at: now() } }
              })
            : removeWorktree(operation),
        worktree_removed: removeLocalRef,
        local_ref_removed: removeRemoteRef,
        remote_ref_removed: (operation) =>
          deletePhaseChildren(operation, 'phase_children_deleted'),
        phase_children_deleted: async (operation) => {
          await cleanupForeignTargetResidue(operation);
          return resetParent(operation, 'parent_reset');
        }
      };
      if (operation.phase === 'parent_reset') {
        const completed = deps.store.completeDiscardOperation(deps.workspace, {
          operation_id,
          expected_phase: operation.phase
        });
        if (!completed.ok) {
          return fail(operation, 'discard_finalize_failed');
        }
        if (operation.kind !== 'stale_work_backup_fresh') {
          deps.store.markInteractiveSessionsSettled?.(
            deps.workspace,
            operation.bead_id,
            'discard'
          );
          try {
            await deps.scheduler.reconcileInteractiveSessions?.(deps.workspace);
          } catch (err) {
            log(
              'interactive discard reconcile failed for %s: %o',
              operation.bead_id,
              err
            );
          }
        }
        notifyChanged(deps.workspace);
        await deps.scheduler.tick(deps.workspace);
        continue;
      }
      const handler = handlers[operation.phase];
      if (!handler) {
        return fail(operation, 'phase_unknown');
      }
      const next = await handler(operation);
      if (!next || next.ok === false) {
        return next || fail(operation, 'phase_persist_failed');
      }
    }
    return { ok: false, operation_id, reason: 'phase_limit' };
  }

  /**
   * Serialize every wake-up for one operation inside this server process.
   *
   * @param {string} operation_id
   */
  function drive(operation_id) {
    const active = driving.get(operation_id);
    if (active) {
      return active;
    }
    clearHubCloseTimer(operation_id);
    if (operationOf(operation_id)?.last_error) {
      return driveOperation(operation_id);
    }
    const running = Promise.resolve()
      .then(() => driveOperation(operation_id))
      .catch(() => {
        const operation = operationOf(operation_id);
        return operation
          ? fail(operation, 'discard_driver_error')
          : { ok: false, operation_id, reason: 'operation_not_found' };
      })
      .finally(() => {
        if (driving.get(operation_id) === running) {
          driving.delete(operation_id);
        }
      });
    driving.set(operation_id, running);
    return running;
  }

  /**
   * Archive an identity verified by the scheduler, without a UI admission.
   *
   * @param {import('./queue-store.js').StaleWorkIdentity} identity
   * @param {{ bead_id: string }} input
   */
  async function backupFreshResidue(identity, input) {
    if (
      Object.values(
        deps.store.snapshot(deps.workspace).discard_operations || {}
      ).some(
        (operation) =>
          operation.bead_id === input.bead_id &&
          discardOperationActive(operation)
      ) ||
      deps.actionInFlight?.(input.bead_id)
    ) {
      return { ok: false, reason: 'action_in_flight' };
    }
    if (deps.external?.get(deps.workspace, input.bead_id)) {
      return { ok: false, conflict: true, reason: 'external_pr_owner' };
    }
    if (typeof resolve_base !== 'function') {
      return { ok: false, conflict: false, reason: 'base_resolver_missing' };
    }
    let resolved;
    try {
      resolved = await resolve_base({ force: true });
    } catch {
      return { ok: false, conflict: false, reason: 'base_observe_failed' };
    }
    // Only the base NAME is needed here (it labels the operation's
    // `target_base`). The recorded `base_oid` is the residue's own identity:
    // every later phase archives, re-observes, and removes against it, so a
    // base that moved on since observation changes nothing the backup depends on.
    if (!resolved.ok) {
      return { ok: false, conflict: true, reason: 'base_identity_changed' };
    }
    const branch = identity.branch;
    if (typeof branch !== 'string' || branch.length === 0) {
      return { ok: false, conflict: true, reason: 'worktree_identity_changed' };
    }
    const remote = await remoteRef(deps.repo, branch);
    if (!remote.ok) {
      return { ok: false, conflict: false, reason: remote.reason };
    }
    if (remote.sha !== null) {
      return { ok: false, conflict: true, reason: 'remote_branch_owner' };
    }
    let observed;
    try {
      observed = await deps.worktree.removeIfDiscardable({
        repo: deps.repo,
        bead_id: input.bead_id,
        base: identity.base_oid,
        preserve: true
      });
    } catch {
      return { ok: false, conflict: false, reason: 'source_observe_failed' };
    }
    if (!staleResidueIntact(identity, observed)) {
      return { ok: false, conflict: true, reason: 'worktree_identity_changed' };
    }
    const residue = identity.worktree_realpath === null ? 'branch' : 'worktree';
    const branch_head_sha = identity.branch_head_sha;
    if (
      residue === 'branch' &&
      (typeof branch_head_sha !== 'string' || branch_head_sha.length === 0)
    ) {
      return { ok: false, conflict: true, reason: 'worktree_identity_changed' };
    }
    const operation_id = makeOperationId();
    if (
      deps.actionInFlight?.(input.bead_id) ||
      deps.external?.get(deps.workspace, input.bead_id)
    ) {
      return { ok: false, reason: 'action_in_flight' };
    }
    const created = deps.store.createDiscardOperation(deps.workspace, {
      expected_revision: deps.store.snapshot(deps.workspace).revision,
      operation: {
        operation_id,
        bead_id: input.bead_id,
        attempt_id: null,
        kind: 'stale_work_backup_fresh',
        process_identity: null,
        source_snapshot: {
          repo: deps.repo,
          residue,
          worktree: identity.worktree_realpath,
          branch,
          source_head: identity.head_sha,
          branch_head_sha,
          base_oid: identity.base_oid,
          target_base: resolved.base,
          local_branch_sha:
            residue === 'branch' ? branch_head_sha : identity.head_sha,
          remote_branch_sha: null,
          status_digest: identity.status_digest
        }
      }
    });
    if (!created.ok) {
      return {
        ok: false,
        conflict: created.conflict,
        reason: created.reason || 'operation_create_failed'
      };
    }
    notifyChanged(deps.workspace);
    return drive(operation_id);
  }

  /**
   * @param {{ bead_id: string, attempt_id?: string|null, expected_revision: number }} input
   */
  async function discard(input) {
    const snapshot = deps.store.snapshot(deps.workspace);
    const existing = Object.values(snapshot.discard_operations || {}).find(
      (operation) =>
        /** @type {any} */ (operation).bead_id === input.bead_id &&
        discardOperationActive(/** @type {any} */ (operation))
    );
    if (existing) {
      return {
        ok: true,
        reused: true,
        operation_id: /** @type {any} */ (existing).operation_id,
        phase: /** @type {any} */ (existing).phase
      };
    }
    if (snapshot.revision !== input.expected_revision) {
      return { ok: false, conflict: true, reason: 'revision_conflict' };
    }
    if (deps.actionInFlight?.(input.bead_id)) {
      return { ok: false, conflict: false, reason: 'action_in_flight' };
    }
    // A newer session owns the Bead its failed attempt sits on (UI-68r5
    // §3.4): discarding would delete that session's worktree, so the request
    // is refused and nothing is recorded.
    const owner_refusal = await sessionOwnerRefusalOf(input.bead_id);
    if (owner_refusal !== null) {
      return { ok: false, conflict: false, reason: owner_refusal };
    }
    let captured;
    try {
      captured = await captureSource(input.bead_id, input.attempt_id || null);
    } catch {
      return { ok: false, conflict: false, reason: 'source_observe_failed' };
    }
    if (!captured.ok) {
      return { ok: false, conflict: false, reason: captured.reason };
    }
    // `captureSource` spans git/GitHub/Beads awaits. Recheck immediately before
    // the synchronous queue CAS so a merge/cleanup that started in that window
    // wins cleanly instead of racing destructive discard phases.
    if (deps.actionInFlight?.(input.bead_id)) {
      return { ok: false, conflict: false, reason: 'action_in_flight' };
    }
    // An attempt-less pinned foreign source (UI-k467 §3.9) has no attempt to
    // settle, fence or terminate.
    const source_attempt = captured.attempt;
    if (
      source_attempt !== null &&
      deps.scheduler.canDiscardAttempt?.(source_attempt.attempt_id) === false
    ) {
      return { ok: false, conflict: false, reason: 'attempt_settling' };
    }
    const operation_id = makeOperationId();
    const created = deps.store.createDiscardOperation(deps.workspace, {
      expected_revision: input.expected_revision,
      operation: {
        operation_id,
        bead_id: input.bead_id,
        attempt_id: source_attempt === null ? null : source_attempt.attempt_id,
        process_identity:
          source_attempt === null ? null : source_attempt.process_identity,
        source_snapshot: captured.source_snapshot
      }
    });
    if (!created.ok) {
      const concurrent = Object.values(
        deps.store.snapshot(deps.workspace).discard_operations || {}
      ).find(
        (operation) =>
          /** @type {any} */ (operation).bead_id === input.bead_id &&
          discardOperationActive(/** @type {any} */ (operation))
      );
      if (concurrent) {
        return {
          ok: true,
          reused: true,
          operation_id: /** @type {any} */ (concurrent).operation_id,
          phase: /** @type {any} */ (concurrent).phase
        };
      }
      return {
        ok: false,
        conflict: created.conflict,
        reason: created.reason || 'operation_create_failed'
      };
    }
    if (
      source_attempt !== null &&
      typeof source_attempt.attempt_id === 'string' &&
      !deps.scheduler.fenceDiscardAttempt?.(source_attempt.attempt_id)
    ) {
      const settled = deps.store.failDiscardOperation(deps.workspace, {
        operation_id,
        expected_phase: 'requested',
        reason: 'attempt_settling'
      });
      if (settled.ok) {
        announceDiscardFailure(input.bead_id, 'attempt_settling');
      }
      notifyChanged(deps.workspace);
      return {
        ok: false,
        operation_id,
        phase: 'requested',
        reason: 'attempt_settling'
      };
    }
    notifyChanged(deps.workspace);
    return drive(operation_id);
  }

  async function recover() {
    const operations = Object.values(
      deps.store.snapshot(deps.workspace).discard_operations || {}
    );
    for (const operation of operations) {
      const record = /** @type {any} */ (operation);
      if (discardOperationActive(record) && !record.last_error) {
        await drive(record.operation_id);
      }
    }
  }

  /** Rebuild scheduler-local exit fences before any other startup recovery. */
  function recoverFences() {
    const operations = Object.values(
      deps.store.snapshot(deps.workspace).discard_operations || {}
    );
    for (const operation of operations) {
      const record = /** @type {any} */ (operation);
      if (discardOperationActive(record)) {
        deps.scheduler.fenceDiscardAttempt?.(record.attempt_id);
      }
    }
  }

  /**
   * Treat a poller observation only as a wake-up; the phase driver performs
   * its own authoritative PR read before any mutation.
   *
   * @param {string} bead_id
   */
  async function observeBead(bead_id) {
    const operation = Object.values(
      deps.store.snapshot(deps.workspace).discard_operations || {}
    ).find(
      (candidate) =>
        /** @type {any} */ (candidate).bead_id === bead_id &&
        discardOperationActive(/** @type {any} */ (candidate))
    );
    return operation
      ? drive(/** @type {any} */ (operation).operation_id)
      : { ok: false, reason: 'operation_not_found' };
  }

  /**
   * @param {string} operation_id
   */
  async function retry(operation_id) {
    const operation = operationOf(operation_id);
    if (!discardOperationActive(operation)) {
      return { ok: false, reason: 'operation_not_retryable' };
    }
    const owner_refusal = await sessionOwnerRefusalOf(operation.bead_id);
    if (owner_refusal !== null) {
      return { ok: false, reason: owner_refusal };
    }
    const active = driving.get(operation_id);
    if (active) {
      return active;
    }
    const current = operationOf(operation_id);
    if (!discardOperationActive(current)) {
      return { ok: false, reason: 'operation_not_retryable' };
    }
    if (current.last_error) {
      const patch = current.receipts?.hub_close_wait
        ? { receipts: { hub_close_wait: null } }
        : {};
      if (!advance(current, current.phase, patch)) {
        return { ok: false, reason: 'retry_persist_failed' };
      }
    }
    return drive(operation_id);
  }

  /**
   * Resume a quiesced runner, persist terminal abandonment, then release fence.
   *
   * @param {string} operation_id
   */
  async function abandon(operation_id) {
    const operation = operationOf(operation_id);
    if (!operation) {
      return { ok: false, reason: 'operation_not_found' };
    }
    if (operation.phase !== 'requested') {
      return { ok: false, reason: 'phase_not_abandonable' };
    }
    if (typeof operation.last_error !== 'string') {
      return { ok: false, reason: 'operation_not_failed' };
    }

    /** @type {'continued'|'gone'|'recycled'|null} */
    let resume = null;
    const identity = operation.process_identity;
    if (identity) {
      if (!deps.processController) {
        return { ok: false, reason: 'process_controller_missing' };
      }
      const observed = deps.processController.probe(identity);
      if (observed.state === 'unknown') {
        return {
          ok: false,
          reason: `identity_unknown:${observed.reason || 'unknown'}`
        };
      }
      if (observed.state === 'owned') {
        const continued = deps.processController.signal(identity, 'SIGCONT');
        if (!continued.ok) {
          return {
            ok: false,
            reason: continued.reason || `identity_${continued.state}`
          };
        }
        resume = 'continued';
      } else if (observed.state === 'gone' || observed.state === 'recycled') {
        resume = observed.state;
      } else {
        return {
          ok: false,
          reason: `identity_unknown:${observed.reason || observed.state}`
        };
      }
    }

    const written = deps.store.abandonDiscardOperation(deps.workspace, {
      operation_id,
      resume
    });
    if (!written.ok) {
      return { ok: false, reason: written.reason };
    }
    deps.scheduler.unfenceDiscardAttempt?.(operation.attempt_id);
    notifyChanged(deps.workspace);
    return {
      ok: true,
      operation_id,
      phase: 'abandoned',
      resume
    };
  }

  /**
   * Wait for a person's forced discard to be allowed to start: a merge or a
   * cleanup acting on the Bead, or an attempt still writing its ending, owns
   * it for a moment (worker-force-api §2).
   *
   * @param {string} bead_id
   * @param {string|null} attempt_id
   * @returns {Promise<string|null>} What still holds it, or null.
   */
  async function waitUntilFree(bead_id, attempt_id) {
    const deadline = now() + FORCE_WAIT_MS;
    for (let tries = 0; ; tries += 1) {
      const held = deps.actionInFlight?.(bead_id)
        ? 'action_in_flight'
        : deps.scheduler.canDiscardAttempt?.(attempt_id) === false
          ? 'attempt_settling'
          : null;
      if (held === null || tries >= FORCE_WAIT_TRIES || now() >= deadline) {
        return held;
      }
      await new Promise((resolve) => {
        setTimer(() => resolve(undefined), FORCE_WAIT_MS / FORCE_WAIT_TRIES);
      });
    }
  }

  /**
   * Discard a Bead a person forced (worker-force-api §2). The record's state
   * refuses nothing: an attempt with no process identity, one that is not the
   * newest, or a source that is already gone goes through the same recorded
   * phases as any other discard.
   *
   * @param {{ bead_id: string, attempt_id: string }} input
   */
  async function forceDiscard(input) {
    const { bead_id } = input;
    const existing = Object.values(
      deps.store.snapshot(deps.workspace).discard_operations || {}
    ).find(
      (operation) =>
        /** @type {any} */ (operation).bead_id === bead_id &&
        discardOperationActive(/** @type {any} */ (operation))
    );
    if (existing) {
      return forceFinish(/** @type {any} */ (existing).operation_id);
    }
    const held = await waitUntilFree(bead_id, input.attempt_id);
    if (held !== null) {
      return { ok: false, reason: held };
    }
    /** @type {Awaited<ReturnType<typeof captureSource>>} */
    let captured;
    try {
      captured = await captureSource(bead_id, input.attempt_id, true);
    } catch (error) {
      log('forced discard capture failed for %s: %o', bead_id, error);
      return { ok: false, reason: 'source_observe_failed' };
    }
    if (!captured.ok) {
      return { ok: false, reason: captured.reason };
    }
    const operation_id = makeOperationId();
    const created = deps.store.createDiscardOperation(deps.workspace, {
      expected_revision: deps.store.snapshot(deps.workspace).revision,
      operation: {
        operation_id,
        bead_id,
        attempt_id: input.attempt_id,
        process_identity: captured.attempt?.process_identity ?? null,
        source_snapshot: captured.source_snapshot
      }
    });
    if (!created.ok) {
      return {
        ok: false,
        reason: created.reason || 'operation_create_failed'
      };
    }
    deps.scheduler.fenceDiscardAttempt?.(input.attempt_id);
    notifyChanged(deps.workspace);
    return drive(operation_id);
  }

  /**
   * Go on with a discard from the phase after the last finished one, because a
   * person asked (worker-force-api §2). Finished phases are not repeated.
   *
   * @param {string} operation_id
   */
  async function forceFinish(operation_id) {
    const active = driving.get(operation_id);
    if (active) {
      return active;
    }
    const current = operationOf(operation_id);
    if (!current) {
      return { ok: false, reason: 'operation_not_found' };
    }
    if (!discardOperationActive(current)) {
      return { ok: true, operation_id, already: current.phase };
    }
    // Clears `last_error` too, which is what the driver stops at.
    if (
      !advance(current, current.phase, {
        receipts: { forced_finish: { at: now() }, hub_close_wait: null }
      })
    ) {
      return { ok: false, reason: 'retry_persist_failed' };
    }
    return drive(operation_id);
  }

  /**
   * Give up a discard at any phase (worker-force-api §2). A step already under
   * way is let finish, no further one starts, and the record keeps which
   * destructive steps were done. A process it had only frozen goes on.
   *
   * @param {string} operation_id
   */
  async function forceAbandon(operation_id) {
    if (!discardOperationActive(operationOf(operation_id))) {
      return { ok: true, operation_id, already: true };
    }
    abandoning.add(operation_id);
    try {
      clearHubCloseTimer(operation_id);
      await driving.get(operation_id);
      const operation = operationOf(operation_id);
      if (!discardOperationActive(operation)) {
        return { ok: true, operation_id, already: true };
      }
      /** @type {'continued'|'gone'|'recycled'|null} */
      let resume = null;
      const identity = operation.process_identity;
      if (identity && deps.processController) {
        const observed = deps.processController.probe(identity);
        if (observed.state === 'owned') {
          deps.processController.signal(identity, 'SIGCONT');
          resume = 'continued';
        } else if (observed.state !== 'unknown') {
          resume = observed.state;
        }
      }
      const done = Object.entries(operation.receipts ?? {})
        .filter(
          ([name, receipt]) =>
            receipt !== null &&
            name !== 'forced_finish' &&
            name !== 'hub_close_wait'
        )
        .map(([name]) => name);
      const written = deps.store.forceAbandonDiscardOperation(deps.workspace, {
        operation_id,
        resume,
        done
      });
      if (!written.ok) {
        return { ok: false, reason: 'abandon_persist_failed' };
      }
      deps.scheduler.unfenceDiscardAttempt?.(operation.attempt_id);
      notifyChanged(deps.workspace);
      return { ok: true, operation_id, phase: operation.phase, resume, done };
    } finally {
      abandoning.delete(operation_id);
    }
  }

  return {
    discard,
    forceDiscard,
    forceFinish,
    forceAbandon,
    backupFreshResidue,
    recoverFences,
    recover,
    stop,
    retry,
    abandon,
    drive,
    observeBead
  };
}
