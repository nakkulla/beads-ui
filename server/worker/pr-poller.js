/**
 * PR poller — the server's eyes on the pull requests it is waiting on
 * (worker-phase2 §4/§5).
 *
 * Phase 1 made "the server OBSERVED an open PR" the completion verdict and
 * parked the bead in `pr_wait`. Nothing watched it after that: the tile knew a
 * PR existed and nothing else. This module closes that loop — every interval it
 * re-observes each `pr_wait` PR (state · mergeable · mergeStateStatus · head
 * SHA), writes the result into the non-persistent observation cache, and
 * emits a queue-changed so the existing `worker-queue-snapshot` push carries
 * fresh badges to every subscriber. It NEVER merges, cleans up, or moves a
 * bead — Phase 5 owns every action.
 *
 * Cost discipline (spec §4):
 *   - it runs ONLY while the workspace has worker-queue subscribers or durable
 *     `auto_merge`/merge-queue demand,
 *   - it makes ZERO `gh` calls when `pr_wait` is empty.
 * Both gates are checked before any query, so an idle server is silent. The
 * demand gate is inherited by reusing {@link createPoller}.
 *
 * `mergeable: UNKNOWN` is re-queried after a short delay rather than reported:
 * GitHub computes mergeability lazily and the first read after a base advance
 * only TRIGGERS that computation, so reporting it verbatim would show
 * "확인중" indefinitely. The delay is injected so tests never sleep.
 *
 * Optional verification runs from here too, pinned to the observed head SHA.
 * A recorded failure for the current SHA is not re-run on a timer; click-time
 * evaluation owns deliberate retries.
 *
 * @import { Queue } from './queue-store.js'
 */
import { isImplementationAttempt } from '../../app/utils/active-attempts.js';
import { debug } from '../logging.js';
import { createPoller } from '../poller.js';
import { onTimingSettingsChanged, timingSeconds } from '../timing-settings.js';
import { beadDeferLockKey } from './bead-defer.js';
import { discardOperationActive } from './discard-phase.js';
import { failureTokenSummary } from './failure-class.js';
import { judgeWaivedReview } from './force/review-waiver.js';
import { foreignHandoffReason } from './foreign-handoff.js';
import {
  bindForeignTarget,
  foreignPrRefOf,
  judgeForeignPreMerge,
  parsePrUrlStrict,
  repositorySlugOf
} from './foreign-target.js';
import { GH_CALL_TIMEOUT_MS } from './gh.js';
import { isSessionPrWaitRow } from './merge-candidates.js';
import {
  createAncestryProbe,
  implementationReviewState,
  mergeDecisionOf,
  prHoldOf,
  reviewReceiptState
} from './merge-gate.js';
import { unconfirmedWaitSettingMs } from './merge-queue.js';
import { onQueueChanged } from './queue-events.js';
import {
  COMPLETION_VERIFY_SUPPRESSED_PHASES,
  followupWaitStands,
  mergeOutcomeOpen
} from './queue-store.js';
import { resolveRepoOps as defaultResolveRepoOps } from './repo-ops-resolver.js';
import { createSendConfirmation } from './verification-turns.js';
import { branchForBead } from './worktree.js';

const log = debug('worker:pr-poller');

/**
 * Cleanup refusals that only skip THIS observation — the next pass observes
 * again, so none of them is recorded as a cleanup failure. `bead_deferred` and
 * `bead_status_unreadable` are the deferred-Bead pause (UI-0d9i §3.4).
 *
 * @type {ReadonlySet<string|null|undefined>}
 */
const CLEANUP_SKIP_REASONS = new Set([
  'action_in_flight',
  'bead_deferred',
  'bead_status_unreadable'
]);

/**
 * Poll cadence. Spec §4 fixes the band at 30–60 s; 45 s sits in the middle —
 * it halves the query volume of a 30 s cadence while keeping worst-case badge
 * staleness inside the spec ceiling, and with two `gh` calls per open PR per
 * pass a realistic `pr_wait` of a handful of PRs stays around ten calls a
 * minute, orders of magnitude under GitHub's hourly budget. The badges are
 * advisory anyway (§6 makes the click-time re-query authoritative), so buying
 * freshness below 45 s would pay a real cost for no decision quality.
 *
 * @type {number}
 */
export const DEFAULT_PR_POLL_INTERVAL_SECONDS = 45;

/**
 * How long to wait before re-reading a `mergeable: UNKNOWN`. The first query is
 * what asks GitHub to compute mergeability; a couple of seconds is the usual
 * turnaround, and a still-UNKNOWN second read simply reports as such and
 * resolves on the next pass.
 *
 * @type {number}
 */
export const DEFAULT_UNKNOWN_REQUERY_DELAY_MS = 2000;

/**
 * Pull a PR number out of a PR URL (`…/pull/304`).
 *
 * @param {unknown} url
 * @returns {number|null}
 */
function prNumberFromUrl(url) {
  if (typeof url !== 'string') {
    return null;
  }
  const m = /\/pull\/(\d+)/.exec(url);
  return m ? Number.parseInt(m[1], 10) : null;
}

/**
 * PR numbers the bead's `done` rows already record as merged and cleaned up.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {Set<number>}
 */
function retiredPrNumbers(queue, bead_id) {
  /** @type {Set<number>} */
  const retired = new Set();
  const done = Array.isArray(queue?.done) ? queue.done : [];
  for (const entry of done) {
    if (!entry || entry.bead_id !== bead_id) {
      continue;
    }
    const number = prNumberFromUrl(/** @type {any} */ (entry).pr_url);
    if (number !== null) {
      retired.add(number);
    }
  }
  return retired;
}

/**
 * Resolve which PR a `pr_wait` bead is waiting on, from the durable attempt
 * records (the verifier stored the observed url+number in `verify_result` when
 * it moved the bead into the lane). A PURE read of the queue snapshot, so it
 * survives a restart: the attempts are persisted even though the observation
 * cache is not.
 *
 * A promoted external row can retain its PR url directly in durable `pr_wait`
 * state after the bead closes and leaves the resolved-only registry. That row
 * is the restart-safe fallback after attempts and before `external`, the row
 * the registry derived from bd's own `metadata.pr_url`. Attempts still win:
 * when both exist the worker's own record is the more specific one — unless
 * that record's PR is already retired. A bead can ship more than one PR over
 * its life (a full_plan lands Phase 1, then the same bead comes back with the
 * next Phases), and the attempt that produced the FIRST PR outlives that PR's
 * merge and cleanup. Reading it again would observe a merged PR and hand the
 * bead to post-merge cleanup a second time, deleting the head branch the new
 * PR is built on (UI-6g7v). A `done` row for the bead is the durable record
 * that its PR was merged and cleaned up, so any attempt pointing at a PR a
 * `done` row already names is skipped in favour of the later sources.
 *
 * An external row marked `foreign` (its url names another repository,
 * UI-lpg1) resolves to NOTHING: the number would be read against this
 * workspace's origin as a different PR. A row whose Bead pins that repository
 * as its enclosed foreign landing target is not marked (UI-k467 §3.1): its
 * number is read through the pinned slug, never the workspace origin, so the
 * reference stands. Attempt and durable rows never carry the mark.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {{ pr_url: string, pr_number: number|null, foreign?: boolean }|null} [external]
 * @returns {{ number: number, url: string }|null}
 */
export function resolvePrRef(queue, bead_id, external = null) {
  const rollback = Object.values(queue?.discard_operations || {}).find(
    (operation) =>
      /** @type {any} */ (operation)?.bead_id === bead_id &&
      /** @type {any} */ (operation)?.phase === 'revert_pr_wait' &&
      Number.isFinite(/** @type {any} */ (operation)?.revert_pr?.number) &&
      typeof (/** @type {any} */ (operation)?.revert_pr?.url) === 'string'
  );
  if (rollback) {
    const revert_pr = /** @type {any} */ (rollback).revert_pr;
    return { number: revert_pr.number, url: revert_pr.url };
  }
  const attempts = queue && queue.attempts ? Object.values(queue.attempts) : [];
  const retired = retiredPrNumbers(queue, bead_id);
  /** @type {{ number: number, url: string, at: number }|null} */
  let best = null;
  for (const a of attempts) {
    if (!a || a.bead_id !== bead_id || !isImplementationAttempt(a)) {
      continue;
    }
    const vr = /** @type {any} */ (a.verify_result);
    if (!vr || typeof vr !== 'object') {
      continue;
    }
    const url = typeof vr.pr_url === 'string' ? vr.pr_url : '';
    const number =
      typeof vr.pr_number === 'number' ? vr.pr_number : prNumberFromUrl(url);
    if (number === null || !Number.isFinite(number)) {
      continue;
    }
    if (retired.has(number)) {
      continue;
    }
    const at = typeof a.finished_at === 'number' ? a.finished_at : 0;
    if (!best || at >= best.at) {
      best = { number, url, at };
    }
  }
  if (best) {
    return { number: best.number, url: best.url };
  }
  const durable_row = (Array.isArray(queue?.pr_wait) ? queue.pr_wait : []).find(
    (entry) => entry?.bead_id === bead_id
  );
  const durable_url =
    typeof durable_row?.pr_url === 'string' ? durable_row.pr_url : '';
  const durable_number = prNumberFromUrl(durable_url);
  if (durable_number !== null) {
    return { number: durable_number, url: durable_url };
  }
  if (!external || external.foreign === true) {
    return null;
  }
  const url = typeof external.pr_url === 'string' ? external.pr_url : '';
  const number =
    typeof external.pr_number === 'number' &&
    Number.isFinite(external.pr_number)
      ? external.pr_number
      : prNumberFromUrl(url);
  return number === null ? null : { number, url };
}

/**
 * @param {{ repoSlug?: (repo: string) => Promise<string|null> }} gh
 * @param {string} repo
 * @param {string} pr_url
 * @returns {Promise<boolean|null>}
 */
export async function prMatchesOrigin(gh, repo, pr_url) {
  const slug = repositorySlugOf(pr_url);
  try {
    const origin = await gh.repoSlug?.(repo);
    return origin && slug ? origin.toLowerCase() === slug.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * @param {(args: string[], options: { cwd: string, timeout_ms?: number }) => Promise<{ code: number, stdout: string, stderr: string }>} gitRun
 * @param {string} repo
 * @param {string} base_ref
 */
export async function observedOriginBase(gitRun, repo, base_ref) {
  const ref = `refs/heads/${base_ref}`;
  try {
    const result = await gitRun(['ls-remote', '--refs', 'origin', ref], {
      cwd: repo,
      timeout_ms: GH_CALL_TIMEOUT_MS
    });
    const [sha, name] = result.stdout.trim().split(/\s+/);
    return result.code === 0 && name === ref && /^[0-9a-f]{40}$/i.test(sha)
      ? sha
      : null;
  } catch {
    return null;
  }
}

/**
 * Create a PR poller for ONE workspace.
 *
 * @param {{
 *   workspace: string,
 *   repo: string,
 *   store: { snapshot: (workspace: string) => Queue, expireReviewWaiver?: (workspace: string, bead_id: string, head_sha: string) => void, forgetDirectRejection?: (workspace:string,bead_id:string,request_id:string)=>unknown, closeMergeSend?: (workspace: string, input: { pr_url: string }) => unknown, shelveForMergeDecision?: (workspace: string, input: { bead_id: string, pr_url: string, overlay?: boolean }) => { ok: boolean, cancelled_attempt_ids: string[] }, liftMergeDecisionShelf?: (workspace: string, bead_id: string) => unknown, reconcileExternalPrWait?: (workspace: string, input: { bead_id: string, pr_url: string, head_ref: string,external_accepted?:boolean,merge_sha?:string }) => { ok: boolean }, promoteMergedExternal?: (workspace: string, input: any) => { ok: boolean }, recordCleanupFailure?: (workspace: string, input: any) => unknown, retireClosedPrWait?: (workspace: string, bead_id: string) => { ok: boolean }, dropClosedVerifyRepair?: (workspace: string, input: { bead_id: string, pr_url: string }) => { ok: boolean } },
 *   gh: { prDetail: (repo_dir: string, number: number) => Promise<import('./gh.js').GhResult<import('./gh.js').PrDetail>>, repoSlug?: (repo_dir: string) => Promise<string|null> },
 *   observations: ReturnType<typeof import('./pr-observations.js').createPrObservationStore>,
 *   readIssue?: (bead_id: string) => Promise<Record<string, any>>,
 *   gitRun?: (args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   activity?: ReturnType<typeof import('./activity-store.js').createActivityStore>,
 *   getSubscriberCount: () => number,
 *   landingTurns?: import('./verification-turns.js').LandingTurns,
 *   resolveBase?: (options?: { force?: boolean }) => Promise<import('./target-base.js').TargetBaseResult>,
 *   repoOperations?: { hasConfig: (sha: string, options?: { current_target_base?: boolean }) => Promise<any>, ensureVerify: (candidate: any) => Promise<any>, waitForTerminal: (operation_id: string, options?: any) => Promise<any>, verifyReceipt: (operation_id: string, head_sha: string) => any, refreshDisplay?: (input: { base: string|null, sha: string|null }) => Promise<any> },
 *   onMerged?: (bead_id: string, merge_sha: string, refs?: { head_ref: string|null, pr_url: string|null }) => Promise<unknown>,
 *   onDiscardObservation?: (bead_id: string) => Promise<unknown>,
 *   external?: {
 *     accept?:(input:{bead_id:string,pr_url:string,pr_number:number})=>boolean,
 *     refresh: () => Promise<unknown>,
 *     list: () => import('./external-pr.js').ExternalPrRow[],
 *     statusOf?: (bead_id: string) => string|null
 *   },
 *   retryDelivery?:(bead_id:string)=>Promise<boolean>,
 *   notifyChanged?: (workspace: string) => void,
 *   actionInFlight?: (bead_id: string) => boolean,
 *   locks?: Pick<ReturnType<typeof import('./locks.js').createLockManager>, 'acquire'|'isLocked'>,
 *   mergeActive?: (bead_id: string) => boolean,
 *   stopReviewSessions?: (attempt_ids: string[]) => void,
 *   announceMergeDecision?: (input: { bead_id: string, pr_url: string, reason: string|null }) => unknown,
 *   foreignTargetOf?: (bead_id: string) => import('./external-pr.js').ForeignTargetJudgment|null,
 *   announceForeignHandoff?: (input: { bead_id: string, cause: string, identity: string, pr_url?: string|null, foreign_path?: string|null }) => unknown,
 *   resolveRepoOps?: (input: { repo: string, sha: string, gitRun: any }) => Promise<any>,
 *   intervalSeconds?: number,
 *   requeryDelayMs?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number
 * }} deps
 * The merge decision of the user (UI-yvny §3) needs four of them: `locks` is
 * the manager the defer transitions of a bead use, and without it no shelf is
 * lifted; `mergeActive` says the merge driver is on the bead right now;
 * `stopReviewSessions` ends the processes of sessions a shelf cancelled; and
 * `announceMergeDecision` hears once per PR that it waits.
 */
export function createPrPoller(deps) {
  const workspace = deps.workspace;
  const repo = deps.repo;
  // Absent wiring leaves the probe undefined, which `reviewReceiptState` reads
  // as fail-closed (UI-vzyh §2) — never as a silent pass.
  const probeAncestry =
    typeof deps.gitRun === 'function'
      ? createAncestryProbe({ gitRun: deps.gitRun, repo })
      : undefined;
  const sleep =
    deps.sleep ||
    ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
  const requery_delay_ms =
    typeof deps.requeryDelayMs === 'number'
      ? deps.requeryDelayMs
      : DEFAULT_UNKNOWN_REQUERY_DELAY_MS;
  const notifyChanged = deps.notifyChanged || (() => {});
  const repo_operations = deps.repoOperations || null;

  const activity = deps.activity || null;
  const external = deps.external || null;
  const resolveRepoOps = deps.resolveRepoOps || defaultResolveRepoOps;
  const now = deps.now || Date.now;
  const sends = createSendConfirmation({
    workspace,
    repo,
    store: deps.store,
    turns: deps.landingTurns,
    now,
    waitMs: unconfirmedWaitSettingMs
  });

  /**
   * Ask what became of a merge command this PR was sent (UI-yvny §4), the
   * counterpart of the `included` a merged PR settles its landing turn with.
   * It has to happen here: a PR its gate now refuses never takes that turn
   * again. A merge in flight is left to its own click.
   *
   * @param {string} bead_id
   * @param {import('./gh.js').PrDetail} pr
   * @param {number} number
   * @param {number} read_at - When the first read of this pass began.
   * @param {import('./verification-turns.js').PrReader} gh
   */
  async function settleSend(bead_id, pr, number, read_at, gh) {
    if (deps.actionInFlight?.(bead_id)) {
      return;
    }
    await sends
      .settleLeft(bead_id, pr.url)
      .catch((err) =>
        log('merge outcome of an earlier PR of %s stays open: %o', bead_id, err)
      );
    try {
      if (!sends.pending(bead_id, pr.url)) {
        return;
      }
      if (pr.state === 'MERGED') {
        deps.store.closeMergeSend?.(workspace, { pr_url: pr.url });
        return;
      }
      const { state } = await sends.confirm({
        bead_id,
        pr,
        number,
        read_at,
        gh
      });
      if (state === 'not_landed' || state === 'superseded') {
        notifyChanged(workspace);
      }
    } catch (err) {
      log('merge outcome of %s stays open: %o', bead_id, err);
    }
  }

  /** PRs whose wait for the user this process already announced. */
  const announced_waits = new Set();

  /**
   * Judge whether the user still decides the merge of an open PR, and keep its
   * shelf in step (UI-yvny §3). It runs BEFORE the pass records the PR:
   * enrollment needs an observation, so it cannot get ahead of the shelf. A
   * shelf that cannot be written costs nothing but the shelf, because the
   * judgment itself holds the gate.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   * @param {Record<string, any>|null} issue - Null when it could not be read.
   * @param {boolean} overlay - The row comes from the external registry alone.
   * @returns {Promise<import('./merge-gate.js').MergeDecision|null>}
   */
  async function settleMergeDecision(bead_id, pr_url, issue, overlay) {
    const decision = mergeDecisionOf(
      issue,
      pr_url,
      deps.store.snapshot(workspace).merge_released?.[bead_id]
    );
    if (!decision) {
      return null;
    }
    try {
      if (!decision.pending) {
        await liftDecisionShelf(bead_id, pr_url);
        return decision;
      }
      // The item the driver is on stays in line; the check right before its
      // merge command reads the issue again.
      if (!deps.mergeActive?.(bead_id)) {
        const shelved = deps.store.shelveForMergeDecision?.(workspace, {
          bead_id,
          pr_url,
          overlay
        });
        if (shelved?.ok) {
          deps.stopReviewSessions?.(shelved.cancelled_attempt_ids);
        }
      }
      const wait = `${bead_id}\u0000${pr_url}`;
      if (
        deps.store.snapshot(workspace).merge_shelved?.[bead_id] &&
        !announced_waits.has(wait)
      ) {
        announced_waits.add(wait);
        deps.announceMergeDecision?.({
          bead_id,
          pr_url,
          reason: decision.reason
        });
      }
    } catch (err) {
      log('merge decision of %s not settled: %o', bead_id, err);
    }
    return decision;
  }

  /**
   * Lift the shelf this poller wrote once the issue asks for no decision any
   * more, with the protection [보관 해제] has (UI-0d9i §3.3): the shelf is the
   * one thing keeping a deferred bead's PR out of the merge queue, so a bead
   * that is deferred, being deferred or unreadable keeps it for a later pass.
   * The lock is held from a fresh read through the write.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   */
  async function liftDecisionShelf(bead_id, pr_url) {
    const { locks, readIssue } = deps;
    const key = beadDeferLockKey(workspace, bead_id);
    const { merge_shelved } = deps.store.snapshot(workspace);
    if (
      merge_shelved?.[bead_id]?.source !== 'merge_decision' ||
      !locks ||
      !readIssue ||
      locks.isLocked(key)
    ) {
      return;
    }
    const release = await locks.acquire(key);
    try {
      const issue = await readIssue(bead_id);
      if (
        typeof issue?.status === 'string' &&
        issue.status !== 'deferred' &&
        mergeDecisionOf(issue, pr_url, null)?.pending === false
      ) {
        deps.store.liftMergeDecisionShelf?.(workspace, bead_id);
      }
    } finally {
      release();
    }
  }

  /**
   * Whether anything still NEEDS this workspace observed (UI-yk55 §4.4).
   *
   * The subscriber count alone used to answer this, and "subscriber" means an
   * open browser tab. That was right while every merge came from a click: with
   * nobody looking, nothing could act on an observation. `auto_merge` breaks
   * that equivalence — the server itself becomes a consumer, and a poller gated
   * on tabs would stop feeding it the moment the last tab closed, so the mode
   * would silently do nothing. The observation cache is non-persistent, so a
   * restart lands in the same state.
   *
   * A NON-EMPTY merge queue is demand for the same reason (UI-wwby §3): the
   * driver halts on an unreadable head and resumes on exactly one signal — an
   * observation arriving. With the toggle off and no tab open, a queue that
   * survived a restart into an empty observation cache would wait on a poller
   * that never runs, which is the permanent halt this Bead exists to remove.
   * The `auto_merge` flag cannot stand in for it: a manual [머지] click fills
   * the queue with the toggle off.
   *
   * A merge command without a known outcome is demand too (UI-yvny §4): its
   * item may have left the queue, and this poller is what settles it.
   *
   * With none of these present the old rule stands: no subscribers, no `gh`
   * traffic.
   *
   * @returns {boolean}
   */
  function pollDemand() {
    if (deps.getSubscriberCount() > 0) {
      return true;
    }
    try {
      const q = deps.store.snapshot(workspace);
      return (
        q.auto_merge === true ||
        (Array.isArray(q.merge_queue) && q.merge_queue.length > 0) ||
        // One without evidence, or on a closed PR, waits for a person.
        Object.values(q.merge_sends || {}).some(
          (send) =>
            (send.exit !== null || send.process !== null) &&
            mergeOutcomeOpen(q, send.pr_url)
        ) ||
        Object.values(q.discard_operations || {}).some(
          (operation) =>
            /** @type {any} */ (operation)?.phase === 'revert_pr_wait'
        )
      );
    } catch {
      return false;
    }
  }

  /**
   * Mark an activity transition and publish it (UI-raqh §3). The fanout is what
   * turns the flag into a badge; without it the state would only surface on the
   * next unrelated snapshot.
   *
   * @param {'beginChecking'|'endChecking'|'beginVerifying'|'endVerifying'} op
   * @param {string} bead_id
   */
  function markActivity(op, bead_id) {
    if (!activity) {
      return;
    }
    activity[op](workspace, bead_id);
    notifyChanged(workspace);
  }

  /** Guards the OBSERVATION phase so overlapping ticks never double-query. */
  let observing = false;
  /**
   * In-flight local verifications, keyed `bead_id\0sha`, so a pass that starts
   * while a 10-minute suite is still running does not launch a second one.
   *
   * @type {Set<string>}
   */
  const verifying = new Set();
  /**
   * Beads whose externally-observed post-merge cleanup is running.
   *
   * @type {Set<string>}
   */
  const cleaning = new Set();
  /** @type {Set<string>} */
  const discard_observing = new Set();
  /** @type {(() => void)|null} */
  let off_queue_changed = null;

  /**
   * Whether bd read this durable row's bead `closed` in a scan that finished
   * BEFORE the PR read about to happen (UI-26du). The tick's
   * `external.refresh()` is that scan; a PR then read as not merged was not
   * merged when the bead closed, so no post-merge work is owed to the row.
   *
   * @param {string} bead_id
   * @param {import('./external-pr.js').ExternalPrRow|null} external_row
   * @returns {boolean}
   */
  function closedBeforeRead(bead_id, external_row) {
    return (
      external_row === null &&
      typeof external?.statusOf === 'function' &&
      external.statusOf(bead_id) === 'closed'
    );
  }

  /**
   * Retire the `pr_wait` row of a bead closed before its unmerged PR was read
   * (UI-26du). The store refuses a row anything still works on.
   *
   * @param {string} bead_id
   * @returns {boolean} True when the row left the lane.
   */
  function retireClosedRow(bead_id) {
    // A [머지] click may be waiting on GitHub's answer for this very PR; its
    // cleanup needs the row the click started from.
    if (
      typeof deps.store.retireClosedPrWait !== 'function' ||
      typeof deps.actionInFlight !== 'function' ||
      deps.actionInFlight(bead_id)
    ) {
      return false;
    }
    try {
      if (deps.store.retireClosedPrWait(workspace, bead_id).ok) {
        log('closed bead %s left pr_wait (PR not merged)', bead_id);
        notifyChanged(workspace);
        return true;
      }
    } catch (err) {
      log('closed pr_wait retirement failed for %s: %o', bead_id, err);
    }
    return false;
  }

  /**
   * @param {import('./external-pr.js').ExternalPrRow|null} external_row
   * @param {{number:number,url:string}} ref
   * @param {import('./gh.js').PrDetail} pr
   */
  function acceptExternalPr(external_row, ref, pr) {
    if (!external_row || !deps.store.reconcileExternalPrWait) {
      return;
    }
    const { bead_id } = external_row;
    try {
      const registered =
        pr.url === external_row.pr_url &&
        pr.number === ref.number &&
        pr.head_ref === branchForBead(bead_id) &&
        external
          ?.list()
          .some((row) => row.bead_id === bead_id && row.pr_url === pr.url);
      deps.store.reconcileExternalPrWait(workspace, {
        bead_id,
        pr_url: pr.url || ref.url,
        head_ref: pr.head_ref || '',
        ...(registered ? { external_accepted: true } : {})
      });
    } catch (err) {
      log('external PR-wait reconcile failed for %s: %o', bead_id, err);
    }
  }

  /**
   * Observe one bead's PR. Returns true when the cache changed.
   *
   * @param {Queue} queue
   * @param {string} bead_id
   * @param {import('./external-pr.js').ExternalPrRow|null} [external_row] - The
   * registry row when this bead is an EXTERNAL lane member (UI-7agi §1).
   * @returns {Promise<{ verify: Promise<void>|null }>}
   */
  async function observeBead(queue, bead_id, external_row = null) {
    if (external_row && (await deps.retryDelivery?.(bead_id))) {
      return { verify: null };
    }
    const closed_before = closedBeforeRead(bead_id, external_row);
    // The pinned foreign target (UI-k467 §3.3), re-derived from the scan's
    // pins on every turn. A Worker-delivered row is not in the registry
    // overlay, so its judgment comes from the scan-wide map.
    const judged =
      typeof deps.foreignTargetOf === 'function'
        ? deps.foreignTargetOf(bead_id)
        : null;
    if (judged && judged.state === 'ok') {
      return observeForeign(
        queue,
        bead_id,
        external_row,
        judged.target,
        closed_before
      );
    }
    if (judged && judged.state === 'invalid') {
      // Pinned, but the detection does not hold: the contract token is the
      // refusal, re-judged every turn, and nothing reads the PR by number.
      deps.observations.record(workspace, bead_id, { error: judged.reason });
      return { verify: null };
    }
    if (
      judged === null &&
      typeof deps.foreignTargetOf === 'function' &&
      (await refUrlNamesAnotherRepo(queue, bead_id, external_row))
    ) {
      // No scan has judged this Bead yet (a failed first scan after a
      // restart), and its recorded PR is not this workspace's: reading its
      // number here would observe a different PR (UI-k467 §4-3). The next
      // scan supplies the target.
      deps.observations.record(workspace, bead_id, {
        error: 'foreign_target_unscanned'
      });
      return { verify: null };
    }
    if (external_row !== null && external_row.foreign === true) {
      // The url names another repository (UI-lpg1): reading its number here
      // would observe a different PR. Recorded as its own state so the lane
      // says why, and never handed to cleanup.
      deps.observations.record(workspace, bead_id, {
        error: 'pr_repo_foreign'
      });
      return { verify: null };
    }
    const ref = resolvePrRef(queue, bead_id, external_row);
    if (!ref) {
      // No durable PR reference: the bead is in `pr_wait` but nothing records
      // WHICH pr. Fail closed (undecidable gate) rather than guessing.
      deps.observations.record(workspace, bead_id, {
        error: 'pr_ref_unknown'
      });
      // With no PR to observe, nothing can ever merge it out of the lane.
      if (closed_before) {
        retireClosedRow(bead_id);
      }
      return { verify: null };
    }

    /** @type {import('./gh.js').GhResult<import('./gh.js').PrDetail>} */
    let detail;
    const read_at = now();
    const first_read = deps.observations.beginPrRead();
    try {
      markActivity('beginChecking', bead_id);
      detail = await deps.gh.prDetail(repo, ref.number);
      if (detail.state === 'ok') {
        first_read(detail.data);
      }
    } catch {
      detail = { state: 'error', reason: 'gh_spawn_failed' };
    } finally {
      markActivity('endChecking', bead_id);
    }
    // GitHub computes mergeability lazily: the query itself triggers it, so the
    // first read right after a base advance is meaningless. Re-read once.
    if (
      detail.state === 'ok' &&
      detail.data.state === 'OPEN' &&
      detail.data.mergeable === 'UNKNOWN'
    ) {
      await sleep(requery_delay_ms);
      try {
        const read = deps.observations.beginPrRead();
        markActivity('beginChecking', bead_id);
        const again = await deps.gh.prDetail(repo, ref.number);
        if (again.state === 'ok') {
          read(again.data);
          detail = again;
        }
      } catch {
        // Keep the first (UNKNOWN) reading; the next pass tries again.
      } finally {
        markActivity('endChecking', bead_id);
      }
    }
    if (detail.state !== 'ok') {
      deps.observations.record(workspace, bead_id, {
        error: detail.state === 'error' ? detail.reason : 'gh_empty',
        read_order: first_read.order,
        ...(detail.state === 'error' && detail.failure_class
          ? { failure_class: detail.failure_class }
          : {})
      });
      return { verify: null };
    }
    const pr = detail.data;
    const repair = queue.verify_repairs?.[pr.url];
    if (
      pr.state === 'CLOSED' &&
      pr.url === ref.url &&
      repair?.bead_id === bead_id &&
      !repair.reservation
    ) {
      deps.store.dropClosedVerifyRepair?.(workspace, {
        bead_id,
        pr_url: pr.url
      });
    }
    const session_row =
      external_row !== null || isSessionPrWaitRow(queue, bead_id);
    const intent = queue.completion_intents?.[bead_id];
    // A held session has no Worker attempt to seed the replacement head.
    const replacement =
      intent?.session_pr === true &&
      intent.phase === 'holding' &&
      intent.hold?.cause === 'verify_failure' &&
      intent.hold.head_sha !== null &&
      intent.hold.head_sha === intent.subject.head_sha &&
      intent.hold.head_sha !== pr.head_sha &&
      intent.subject.pr_url === pr.url &&
      intent.target_base === pr.base_ref &&
      pr.url === ref.url &&
      pr.state === 'OPEN' &&
      !repair?.reservation &&
      !queue.merge_shelved?.[bead_id];
    // A root a hold took out of the queue comes back through enrollment, which
    // needs its base (UI-yvny §2). A restart lost the one observed before, and
    // a commit pushed during the hold never had one.
    const returning =
      intent?.session_pr === true &&
      ['gating', 'paused'].includes(intent.phase) &&
      intent.subject.pr_url === pr.url &&
      (intent.subject.head_sha === pr.head_sha ||
        queue.merge_returns?.[bead_id] !== undefined) &&
      pr.state !== 'CLOSED' &&
      !queue.merge_queue?.some((row) => row.bead_id === bead_id);
    /** @type {string|null|undefined} */
    let session_base_sha;
    if (
      session_row &&
      queue.auto_merge &&
      (!intent || replacement || returning)
    ) {
      const prior = deps.observations.get(workspace, bead_id);
      // A deferred verification has a target before it has a receipt.
      const verification_base =
        prior?.verification_base_sha ??
        (prior?.verify?.head_sha === pr.head_sha
          ? prior.verify.effective_base_sha
          : null);
      if (
        prior?.pr?.url === pr.url &&
        prior.pr.head_sha === pr.head_sha &&
        prior.pr.base_ref === pr.base_ref &&
        typeof prior.session_base_sha === 'string' &&
        (!replacement ||
          !verification_base ||
          verification_base === prior.session_base_sha)
      ) {
        session_base_sha = prior.session_base_sha;
      } else {
        session_base_sha =
          pr.base_ref &&
          pr.url === ref.url &&
          deps.gitRun &&
          (await prMatchesOrigin(deps.gh, repo, pr.url)) === true
            ? await observedOriginBase(deps.gitRun, repo, pr.base_ref)
            : null;
      }
    }

    const active_discard = Object.values(queue.discard_operations || {}).some(
      (operation) =>
        /** @type {any} */ (operation).bead_id === bead_id &&
        discardOperationActive(/** @type {any} */ (operation))
    );
    if (active_discard) {
      deps.observations.record(workspace, bead_id, {
        error: null,
        pr,
        session_base_sha
      });
      return {
        verify:
          typeof deps.onDiscardObservation === 'function'
            ? observeDiscard(bead_id)
            : null
      };
    }

    // A merged or closed PR is classified by its state alone. MERGED hands off to
    // the SAME post-merge cleanup the [머지] button runs (worker-phase2 §6 — one
    // implementation, two triggers); CLOSED-unmerged is NOT a completion, so the
    // bead simply stays where it is awaiting a human decision (§4).
    if (pr.state !== 'OPEN') {
      if (
        pr.state === 'MERGED' &&
        pr.url &&
        pr.head_sha &&
        pr.base_ref &&
        (pr.merge_sha || pr.merged_sha)
      ) {
        await deps.landingTurns
          ?.included(pr.url, pr.head_sha, pr.base_ref)
          .catch(() => log('PR landing confirmation unavailable'));
      }
      await settleSend(bead_id, pr, ref.number, read_at, deps.gh);
      deps.observations.record(workspace, bead_id, {
        error: null,
        pr,
        session_base_sha
      });
      if (queue.verify_repairs?.[pr.url]?.reservation) {
        return { verify: null };
      }
      // A placed row a person merged on GitHub keeps the cleanup below while
      // its completion root cannot act (UI-o4po): automatic merging is off, or
      // the root itself waits for a person.
      const root_idle =
        external_row === null &&
        !queue.pr_wait.some((row) => row.bead_id === bead_id && row.external) &&
        (!queue.auto_merge || intent?.phase === 'needs_human');
      if (session_row && intent && !root_idle) {
        return { verify: null };
      }
      if (
        pr.state === 'MERGED' &&
        (!queue.cleanup_failed?.[bead_id] ||
          queue.cleanup_failed[bead_id].reason ===
            'verify_head_sha_unobserved') &&
        typeof deps.onMerged === 'function'
      ) {
        const merge_sha = pr.merge_sha || pr.merged_sha;
        if (typeof merge_sha !== 'string') {
          deps.observations.record(workspace, bead_id, {
            error: 'merge_sha_unobserved'
          });
          return { verify: null };
        }
        return {
          verify: cleanupMerged(bead_id, merge_sha, {
            head_ref: pr.head_ref || null,
            pr_url: pr.url || null,
            external: external_row !== null
          })
        };
      }
      if (pr.state !== 'MERGED' && closed_before) {
        retireClosedRow(bead_id);
      }
      return { verify: null };
    }
    await settleSend(bead_id, pr, ref.number, read_at, deps.gh);
    const rejection = queue.direct_merges?.[bead_id];
    if (
      rejection &&
      ['base_behind', 'conflict', 'refused'].includes(rejection.state) &&
      (pr.url !== rejection.pr_url ||
        pr.head_sha !== rejection.head_sha ||
        pr.base_ref !== rejection.target_base)
    ) {
      deps.store.forgetDirectRejection?.(
        workspace,
        bead_id,
        rejection.request_id
      );
    }
    if (closed_before && retireClosedRow(bead_id)) {
      return { verify: null };
    }

    acceptExternalPr(external_row, ref, pr);

    // A Bead this pass could not read is `undetermined`, not `invalid`:
    // `invalid` is what the record itself says (route off the enum), while an
    // unreadable record says nothing and the next pass re-reads it. Both hold
    // the gate; only the first is a fact worth a badge.
    /** @type {import('./merge-gate.js').CurrentState} */
    let review_receipt_state = 'undetermined';
    let implementation_review = 'undetermined';
    /** @type {Record<string, any>|null} */
    let issue = null;
    if (typeof deps.readIssue === 'function') {
      try {
        issue = await deps.readIssue(bead_id);
        implementation_review = await implementationReviewState(
          issue,
          pr.head_sha,
          probeAncestry
        );
        review_receipt_state = judgeWaivedReview(
          deps.store,
          workspace,
          bead_id,
          { pr_number: pr.number, head_sha: pr.head_sha },
          await reviewReceiptState(issue, pr.head_sha, probeAncestry, workspace)
        );
      } catch {
        review_receipt_state = 'undetermined';
      }
    }
    const merge_decision = await settleMergeDecision(
      bead_id,
      pr.url,
      issue,
      external_row !== null
    );
    deps.observations.record(workspace, bead_id, {
      error: null,
      pr,
      session_base_sha,
      implementation_review,
      merge_decision,
      review_receipt: {
        state: review_receipt_state,
        head_sha: pr.head_sha
      }
    });

    // Without a decision the issue is unread, and the user may decide this
    // merge: the PR waits for the next read instead of being verified.
    if (
      !merge_decision ||
      prHoldOf(pr, merge_decision) ||
      !repo_operations ||
      typeof deps.resolveBase !== 'function'
    ) {
      return { verify: null };
    }
    const operations = repo_operations;
    /**
     * @param {string} reason
     */
    async function failBaseResolution(reason) {
      try {
        await operations.refreshDisplay?.({ base: null, sha: null });
      } catch (err) {
        log('repo-ops display invalidation failed for %s: %o', bead_id, err);
      }
      deps.observations.record(workspace, bead_id, {
        error: reason,
        pr,
        merge_decision,
        review_receipt: {
          state: review_receipt_state,
          head_sha: pr.head_sha
        }
      });
      return { verify: null };
    }
    let pinned;
    try {
      pinned = await deps.resolveBase();
    } catch {
      return failBaseResolution('base_unresolved:git_error');
    }
    if (!pinned.ok || typeof pinned.base_oid !== 'string') {
      return failBaseResolution(
        `base_unresolved:${pinned && 'step' in pinned ? pinned.step : 'base_sha_unobserved'}`
      );
    }
    const policy = await repo_operations.hasConfig(pinned.base_oid, {
      current_target_base: true
    });
    if (!policy.ok || typeof policy.verify_script_path !== 'string') {
      return { verify: null };
    }
    deps.observations.recordVerifyTarget(
      workspace,
      bead_id,
      pr,
      pinned.base_oid
    );
    if (verifySuppressed(queue, bead_id, pr.head_sha)) {
      return { verify: null };
    }
    return {
      verify: startVerify(bead_id, ref.number, pr.head_sha, {
        target_base: pinned.base,
        base_sha: pinned.base_oid,
        pr_url: pr.url,
        script_path: policy.verify_script_path
      })
    };
  }

  /**
   * Whether the PR a row's records point at names a repository other than this
   * workspace's origin. An unresolvable origin or url answers false — the
   * ordinary read then fails closed on its own.
   *
   * @param {Queue} queue
   * @param {string} bead_id
   * @param {import('./external-pr.js').ExternalPrRow|null} external_row
   * @returns {Promise<boolean>}
   */
  async function refUrlNamesAnotherRepo(queue, bead_id, external_row) {
    const repoSlug = /** @type {any} */ (deps.gh).repoSlug;
    if (typeof repoSlug !== 'function') {
      return false;
    }
    const url_slug = repositorySlugOf(
      resolvePrRef(queue, bead_id, external_row)?.url
    );
    if (url_slug === null) {
      return false;
    }
    /** @type {string|null} */
    let origin = null;
    try {
      origin = await repoSlug.call(deps.gh, repo);
    } catch {
      origin = null;
    }
    return (
      typeof origin === 'string' &&
      origin.toLowerCase() !== url_slug.toLowerCase()
    );
  }

  /**
   * Observe one pinned foreign PR (UI-k467 §3.3–§3.5, §3.7): the PR is read
   * with `gh --repo <pinned slug>`, the review receipt's ancestry is judged in
   * `foreign_path` against the bound remote, and an OPEN PR is judged for the
   * three `foreign_handoff` causes before its target `[verify]` runs. A cause
   * is re-judged on every turn, so a fix releases it without a click.
   *
   * @param {Queue} queue
   * @param {string} bead_id
   * @param {import('./external-pr.js').ExternalPrRow|null} external_row
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @param {boolean} closed_before - {@link closedBeforeRead}, judged before
   * any PR read.
   * @returns {Promise<{ verify: Promise<void>|null }>}
   */
  async function observeForeign(
    queue,
    bead_id,
    external_row,
    target,
    closed_before
  ) {
    const ref = resolvePrRef(queue, bead_id, external_row);
    if (!ref) {
      deps.observations.record(workspace, bead_id, {
        error: 'pr_ref_unknown'
      });
      if (closed_before) {
        retireClosedRow(bead_id);
      }
      return { verify: null };
    }
    // The slug and the number come from ONE parse of the pinned `pr_url`; a
    // durable reference naming another PR is refused before any gh call.
    const agreed = foreignPrRefOf(target, ref);
    if (!agreed.ok) {
      deps.observations.record(workspace, bead_id, { error: agreed.reason });
      return { verify: null };
    }
    const number = agreed.number;
    const foreign_gh =
      typeof (/** @type {any} */ (deps.gh).forSlug) === 'function'
        ? /** @type {any} */ (deps.gh).forSlug(target.slug)
        : null;
    if (!foreign_gh) {
      deps.observations.record(workspace, bead_id, {
        error: 'foreign_slug_unsupported'
      });
      return { verify: null };
    }
    /** @type {import('./gh.js').GhResult<import('./gh.js').PrDetail>} */
    let detail;
    const read_at = now();
    const first_read = deps.observations.beginPrRead();
    try {
      markActivity('beginChecking', bead_id);
      detail = await foreign_gh.prDetail(repo, number);
      if (detail.state === 'ok') {
        first_read(detail.data);
      }
    } catch {
      detail = { state: 'error', reason: 'gh_spawn_failed' };
    } finally {
      markActivity('endChecking', bead_id);
    }
    if (
      detail.state === 'ok' &&
      detail.data.state === 'OPEN' &&
      detail.data.mergeable === 'UNKNOWN'
    ) {
      await sleep(requery_delay_ms);
      try {
        const read = deps.observations.beginPrRead();
        markActivity('beginChecking', bead_id);
        const again = await foreign_gh.prDetail(repo, number);
        if (again.state === 'ok') {
          read(again.data);
          detail = again;
        }
      } catch {
        // Keep the first (UNKNOWN) reading; the next pass tries again.
      } finally {
        markActivity('endChecking', bead_id);
      }
    }
    /** @type {import('./pr-observations.js').ForeignObservation} */
    const foreign = {
      slug: target.slug,
      repo_name: target.repo_name,
      base: target.base,
      path: target.path,
      handoff: null,
      base_sha: null,
      verify_declared: null
    };
    if (detail.state !== 'ok') {
      deps.observations.record(workspace, bead_id, {
        error: detail.state === 'error' ? detail.reason : 'gh_empty',
        read_order: first_read.order,
        ...(detail.state === 'error' && detail.failure_class
          ? { failure_class: detail.failure_class }
          : {}),
        foreign
      });
      return { verify: null };
    }
    const pr = detail.data;
    const active_discard = Object.values(queue.discard_operations || {}).some(
      (operation) =>
        /** @type {any} */ (operation).bead_id === bead_id &&
        discardOperationActive(/** @type {any} */ (operation))
    );
    if (active_discard) {
      deps.observations.record(workspace, bead_id, {
        error: null,
        pr,
        foreign
      });
      return {
        verify:
          typeof deps.onDiscardObservation === 'function'
            ? observeDiscard(bead_id)
            : null
      };
    }
    if (pr.state !== 'OPEN') {
      if (
        pr.state === 'MERGED' &&
        pr.url &&
        pr.head_sha &&
        pr.base_ref &&
        (pr.merge_sha || pr.merged_sha)
      ) {
        await deps.landingTurns
          ?.included(pr.url, pr.head_sha, pr.base_ref)
          .catch(() => log('foreign landing confirmation unavailable'));
      }
      await settleSend(bead_id, pr, number, read_at, foreign_gh);
      deps.observations.record(workspace, bead_id, {
        error: null,
        pr,
        foreign
      });
      if (
        pr.state === 'MERGED' &&
        (!queue.cleanup_failed?.[bead_id] ||
          queue.cleanup_failed[bead_id].reason ===
            'verify_head_sha_unobserved') &&
        typeof deps.onMerged === 'function'
      ) {
        const merge_sha = pr.merge_sha || pr.merged_sha;
        if (typeof merge_sha !== 'string') {
          deps.observations.record(workspace, bead_id, {
            error: 'merge_sha_unobserved',
            pr,
            foreign
          });
          return { verify: null };
        }
        return {
          verify: cleanupMerged(bead_id, merge_sha, {
            head_ref: pr.head_ref || null,
            pr_url: pr.url || null,
            external: external_row !== null
          })
        };
      }
      if (pr.state !== 'MERGED' && closed_before) {
        retireClosedRow(bead_id);
      }
      return { verify: null };
    }
    await settleSend(bead_id, pr, number, read_at, foreign_gh);
    if (closed_before && retireClosedRow(bead_id)) {
      return { verify: null };
    }
    acceptExternalPr(external_row, ref, pr);
    const git = deps.gitRun;
    if (typeof git !== 'function') {
      deps.observations.record(workspace, bead_id, {
        error: 'foreign_checkout_unavailable',
        pr,
        foreign
      });
      return { verify: null };
    }
    const bound = await bindForeignTarget(target, git);
    if (!bound.ok) {
      deps.observations.record(workspace, bead_id, {
        error: bound.reason,
        pr,
        foreign
      });
      return { verify: null };
    }
    /** @type {import('./merge-gate.js').CurrentState} */
    let review_receipt_state = 'undetermined';
    let implementation_review = 'undetermined';
    /** @type {Record<string, any>|null} */
    let issue = null;
    if (typeof deps.readIssue === 'function') {
      try {
        issue = await deps.readIssue(bead_id);
        implementation_review = await implementationReviewState(
          issue,
          pr.head_sha,
          createAncestryProbe({
            gitRun: git,
            repo: bound.target.path,
            remote: bound.target.remote
          })
        );
        review_receipt_state = judgeWaivedReview(
          deps.store,
          workspace,
          bead_id,
          { pr_number: pr.number, head_sha: pr.head_sha },
          await reviewReceiptState(
            issue,
            pr.head_sha,
            createAncestryProbe({
              gitRun: git,
              repo: bound.target.path,
              remote: bound.target.remote
            }),
            workspace
          )
        );
      } catch {
        review_receipt_state = 'undetermined';
      }
    }
    const review_receipt = {
      state: review_receipt_state,
      head_sha: pr.head_sha
    };
    const merge_decision = await settleMergeDecision(
      bead_id,
      pr.url,
      issue,
      external_row !== null
    );
    // Ahead of the handoff causes: a held PR is nobody's to fix yet, and
    // neither is one whose unread issue may leave its merge to the user.
    if (!merge_decision || prHoldOf(pr, merge_decision)) {
      deps.observations.record(workspace, bead_id, {
        error: null,
        pr,
        merge_decision,
        review_receipt,
        implementation_review,
        foreign
      });
      return { verify: null };
    }
    const judgment = await judgeForeignPreMerge({
      target: bound.target,
      pr,
      gitRun: git,
      resolveRepoOps
    });
    if (!judgment.ok) {
      deps.observations.record(workspace, bead_id, {
        error: judgment.reason,
        pr,
        merge_decision,
        review_receipt,
        implementation_review,
        foreign
      });
      return { verify: null };
    }
    foreign.base_sha = judgment.base_sha;
    if (judgment.handoff !== null) {
      foreign.handoff = judgment.handoff;
      deps.observations.record(workspace, bead_id, {
        error: foreignHandoffReason(judgment.handoff),
        pr,
        merge_decision,
        review_receipt,
        implementation_review,
        foreign
      });
      announceHandoff(bead_id, judgment.handoff, pr, target, judgment.base_sha);
      return { verify: null };
    }
    foreign.verify_declared = judgment.verify_script_path !== null;
    deps.observations.record(workspace, bead_id, {
      error: null,
      pr,
      merge_decision,
      review_receipt,
      implementation_review,
      foreign
    });
    if (
      !repo_operations ||
      judgment.verify_script_path === null ||
      judgment.base_sha === null ||
      verifySuppressed(queue, bead_id, pr.head_sha)
    ) {
      return { verify: null };
    }
    return {
      verify: startVerify(bead_id, number, pr.head_sha, {
        target_base: target.base,
        base_sha: judgment.base_sha,
        pr_url: pr.url,
        script_path: judgment.verify_script_path,
        target: bound.target
      })
    };
  }

  /**
   * Announce one `foreign_handoff` once per cause and identity (spec §3.7).
   * The announcer owns the once-record; this only names the identity the
   * cause was judged on.
   *
   * @param {string} bead_id
   * @param {string} cause
   * @param {import('./gh.js').PrDetail} pr
   * @param {import('./foreign-target.js').ForeignPrTarget} target
   * @param {string|null} base_sha
   */
  function announceHandoff(bead_id, cause, pr, target, base_sha) {
    if (typeof deps.announceForeignHandoff !== 'function') {
      return;
    }
    const identity =
      cause === 'foreign_pr_base_mismatch'
        ? `${pr.base_ref || ''}->${target.base}`
        : cause === 'foreign_conflict_needs_human'
          ? String(pr.head_sha || '')
          : `${base_sha || ''}:${pr.head_sha || ''}`;
    try {
      deps.announceForeignHandoff({
        bead_id,
        cause,
        identity,
        pr_url: pr.url || null,
        foreign_path: target.path
      });
    } catch (err) {
      log('foreign handoff announce failed for %s: %o', bead_id, err);
    }
  }

  /**
   * Whether this row's completion intent forbids a pre-merge verify run of
   * `head_sha` (UI-hk74 §8). A row that cannot merge under any observation
   * still draws a fresh verify every time the base moves, which is where the
   * five wasted runs of the originating incident came from. `reviewing` is
   * deliberately NOT suppressed: the gate demands a verify receipt the moment a
   * review is approved. A red-base wait forbids only its own head (UI-ty6k
   * §4.2): without a new head's verify the enroller never brings its row back,
   * and the wait would outlive the head it was opened for.
   *
   * @param {Queue} queue
   * @param {string} bead_id
   * @param {string} head_sha
   */
  function verifySuppressed(queue, bead_id, head_sha) {
    if (
      deps.store
        .snapshot(workspace)
        .merge_queue?.some(
          (entry) =>
            entry.bead_id === bead_id &&
            entry.authority?.direct?.head_sha === head_sha
        )
    ) {
      return true;
    }
    if (Object.hasOwn(queue.merge_shelved ?? {}, bead_id)) {
      return true;
    }
    // The merge queue must first confirm the successor and retire the
    // resolver retry in the same durable write.
    if (
      queue.merge_queue?.some(
        (row) =>
          row.resolution?.state !== 'invalid' &&
          row.resolution?.subject_bead_id === bead_id
      ) &&
      Object.values(queue.attempts || {}).some(
        (attempt) =>
          attempt.bead_id === bead_id &&
          attempt.conflict_resolution &&
          attempt.status === 'retry_wait'
      )
    ) {
      return true;
    }
    const intent = queue.completion_intents?.[bead_id];
    const pr_url = intent?.subject?.pr_url;
    if (pr_url && queue.verify_repairs?.[pr_url]?.reservation) {
      return true;
    }
    const phase = intent?.phase;
    if (
      typeof phase !== 'string' ||
      !COMPLETION_VERIFY_SUPPRESSED_PHASES.has(phase)
    ) {
      return false;
    }
    return phase !== 'waiting_followup' || followupWaitStands(intent, head_sha);
  }

  /**
   * Hand an externally-observed merge to the shared post-merge cleanup, guarded
   * against re-entry: a cleanup can outlast a poll interval, and the bead stays
   * in `pr_wait` until it finishes, so the next pass would otherwise observe
   * MERGED again and start a second one. The cleanup's own guards refuse a
   * bead with an existing `merged_cleanup_failed` record — nothing retries a
   * failed cleanup automatically (§6).
   *
   * @param {string} bead_id
   * @param {string} merge_sha
   * @param {{ head_ref?: string|null, pr_url?: string|null, external?: boolean }} [refs]
   * @returns {Promise<void>}
   */
  async function cleanupMerged(bead_id, merge_sha, refs = {}) {
    const before = deps.store.snapshot(workspace);
    if (
      cleaning.has(bead_id) ||
      (before.cleanup_failed?.[bead_id] &&
        before.cleanup_failed[bead_id].reason !== 'verify_head_sha_unobserved')
    ) {
      return;
    }
    cleaning.add(bead_id);
    try {
      if (
        refs.external === true &&
        !before.pr_wait.some((entry) => entry.bead_id === bead_id)
      ) {
        const promoted = deps.store.promoteMergedExternal?.(workspace, {
          bead_id,
          merge_sha,
          head_ref: refs.head_ref || null,
          pr_url: refs.pr_url || null
        });
        const promoted_queue = deps.store.snapshot(workspace);
        const durable = promoted_queue.pr_wait.some(
          (entry) => entry.bead_id === bead_id
        );
        if (!promoted?.ok && !durable) {
          deps.store.recordCleanupFailure?.(workspace, {
            bead_id,
            step: 'repo_operations',
            reason: 'external_deployment_promote_failed',
            // The observer holds no command output — it only watched one fail
            // — so the token's own sentence is the only thing it can say
            // (2026-08-28 worker-record-timeline spec §6 row 4). An unmapped
            // token yields null and the record simply carries no summary.
            summary: failureTokenSummary('external_deployment_promote_failed')
          });
          notifyChanged(workspace);
          return;
        }
      }
      const result = await /** @type {any} */ (deps.onMerged)(
        bead_id,
        merge_sha,
        refs
      );
      // A deferred Bead's skipped observation is no failure (UI-0d9i §3.4): a
      // `cleanup_failed` record would keep the cleanup off it after revival.
      if (
        result?.ok === false &&
        !CLEANUP_SKIP_REASONS.has(result.reason) &&
        !deps.store.snapshot(workspace).cleanup_failed?.[bead_id]
      ) {
        const reason = result.reason || 'cleanup_observer_failed';
        deps.store.recordCleanupFailure?.(workspace, {
          bead_id,
          step: result.step || 'repo_operations',
          reason,
          summary: failureTokenSummary(reason)
        });
      }
      notifyChanged(workspace);
    } catch (err) {
      if (!deps.store.snapshot(workspace).cleanup_failed?.[bead_id]) {
        deps.store.recordCleanupFailure?.(workspace, {
          bead_id,
          step: 'repo_operations',
          reason: 'cleanup_observer_failed',
          summary: failureTokenSummary('cleanup_observer_failed')
        });
      }
      log('post-merge cleanup failed for %s: %o', bead_id, err);
    } finally {
      cleaning.delete(bead_id);
    }
  }

  /**
   * Wake the durable discard driver once per bead per observation round.
   *
   * @param {string} bead_id
   */
  async function observeDiscard(bead_id) {
    if (discard_observing.has(bead_id)) {
      return;
    }
    discard_observing.add(bead_id);
    try {
      await /** @type {any} */ (deps.onDiscardObservation)(bead_id);
      notifyChanged(workspace);
    } catch (err) {
      log('discard observation failed for %s: %o', bead_id, err);
    } finally {
      discard_observing.delete(bead_id);
    }
  }

  /**
   * Run the local verification for one (bead, head SHA) pair and bind the
   * result to that SHA.
   *
   * @param {string} bead_id
   * @param {number} pr_number
   * @param {string} head_sha
   * @param {{ target_base: string, base_sha: string, pr_url: string, script_path: string, target?: import('./foreign-target.js').BoundForeignTarget }} policy
   * - `target` is the bound foreign checkout of a pinned PR: the candidate is
   * built there, under its common git dir (UI-k467 §3.5).
   * @returns {Promise<void>}
   */
  async function startVerify(bead_id, pr_number, head_sha, policy) {
    if (!repo_operations) {
      return;
    }
    // A background observation is not a prepared merge. On a shared host
    // only the authorized queue head can start final verification.
    const deferred = await deps.landingTurns
      ?.enabled(policy.pr_url)
      .catch(() => null);
    if (deferred === null) {
      log('PR verification support unconfirmed');
      return;
    }
    if (deferred) {
      const pr = deps.observations.get(workspace, bead_id)?.pr;
      if (pr?.head_sha === head_sha && pr.url === policy.pr_url) {
        deps.observations.recordVerifyTarget(
          workspace,
          bead_id,
          pr,
          policy.base_sha,
          true
        );
        notifyChanged(workspace);
      }
      return;
    }
    const key = `${bead_id}\u0000${policy.base_sha}\u0000${head_sha}\u0000${policy.script_path}`;
    if (verifying.has(key)) {
      return;
    }
    verifying.add(key);
    // A bead may hold one run per head SHA, so the display flag is a counter:
    // the first run to finish must not switch the badge off under the second.
    markActivity('beginVerifying', bead_id);
    const verify_order = deps.observations.beginVerifyRead();
    try {
      const ensured = await repo_operations.ensureVerify({
        repo: policy.target ? policy.target.path : repo,
        origin: policy.target ? policy.target.remote : 'origin',
        target_base: policy.target_base,
        base_sha: policy.base_sha,
        head_sha,
        bead_id,
        pr_number,
        pr_url: policy.pr_url,
        base_update_head_sha: activity?.baseUpdateHead(
          workspace,
          bead_id,
          policy.pr_url,
          head_sha
        ),
        script_path: policy.script_path,
        ...(policy.target
          ? {
              foreign: {
                slug: policy.target.slug,
                path: policy.target.path,
                remote: policy.target.remote
              }
            }
          : {})
      });
      if (!ensured.ok || typeof ensured.operation_id !== 'string') {
        return;
      }
      const receipt = await repo_operations.waitForTerminal(
        ensured.operation_id,
        {
          head_sha,
          bead_id,
          timeout_ms: ensured.timeout_ms
        }
      );
      if (receipt?.state === 'succeeded' || receipt?.state === 'failed') {
        deps.observations.recordVerify(
          workspace,
          bead_id,
          receipt,
          verify_order
        );
      }
      notifyChanged(workspace);
    } catch (err) {
      log('verify run failed for %s@%s: %o', bead_id, head_sha, err);
    } finally {
      verifying.delete(key);
      markActivity('endVerifying', bead_id);
    }
  }

  /**
   * One observation pass. Subscriber-gated and lane-gated: with no subscribers,
   * or with an empty lane, NOT ONE `gh` call is made. The lane is the UNION of
   * the durable `pr_wait` and the external PR registry (UI-7agi §1) — without
   * the union an overlaid external row would render forever as 관측 대기,
   * because nothing would ever observe it.
   *
   * The returned promise settles only after any verification this pass started,
   * so a test can await deterministic completion — but the overlap guard is
   * released as soon as the observations are done, so a long-running suite
   * never blocks the next pass's badge refresh.
   *
   * @returns {Promise<void>}
   */
  async function tick() {
    if (!pollDemand()) {
      return;
    }
    if (observing) {
      return;
    }
    observing = true;
    try {
      // The external registry is re-derived from bd on the SAME cadence, inside
      // the same subscriber gate, so an idle server scans nothing (UI-7agi §1).
      // A failed scan keeps the previous rows rather than emptying the lane.
      if (external) {
        try {
          await external.refresh();
        } catch (err) {
          log('external PR scan failed for %s: %o', workspace, err);
        }
      }
      /** @type {Promise<void>[]} */
      const pending = [];
      const queue = deps.store.snapshot(workspace);
      const durable = Array.isArray(queue.pr_wait) ? [...queue.pr_wait] : [];
      for (const operation of Object.values(queue.discard_operations || {})) {
        const record = /** @type {any} */ (operation);
        if (
          record?.phase === 'revert_pr_wait' &&
          typeof record.bead_id === 'string' &&
          !durable.some((entry) => entry.bead_id === record.bead_id)
        ) {
          durable.push({
            bead_id: record.bead_id,
            added_at: record.requested_at
          });
        }
      }
      const durable_ids = new Set(durable.map((e) => e.bead_id));
      /** @type {Map<string, import('./external-pr.js').ExternalPrRow>} */
      const external_rows = new Map();
      if (external) {
        for (const row of external.list()) {
          // A bead the worker itself put in `pr_wait` is a WORKER row: the
          // durable attempt is the better record, so the overlay yields.
          if (!durable_ids.has(row.bead_id)) {
            external_rows.set(row.bead_id, row);
          }
        }
      }
      const entries = [
        ...durable,
        ...[...external_rows.values()].map((row) => ({
          bead_id: row.bead_id,
          added_at: row.added_at
        }))
      ];
      const lane_ids = entries.map((e) => e.bead_id);
      // A MERGE QUEUE member keeps its observation even after it drops out of
      // the lane (UI-yk55 §3.2). An external row vanishes from the overlay with
      // no lane mutation behind it, and the driver still has to dispose of the
      // item — which it can only do by reading the head SHA this cache holds.
      // Pruning it there would leave the driver unable to record an exclusion,
      // so it would hold the item and halt, blocking every item behind it.
      const queued_ids = Array.isArray(queue.merge_queue)
        ? queue.merge_queue.map((/** @type {any} */ e) => e.bead_id)
        : [];
      // Whether anything was being observed BEFORE this pass pruned. It decides
      // the empty-lane fanout below.
      const had_observations =
        Object.keys(deps.observations.snapshot(workspace)).length > 0;
      deps.observations.prune(workspace, [...lane_ids, ...queued_ids]);
      // The activity cache describes the same lane, so it is pruned with it —
      // a bead that merged or was discarded must not keep a stale badge.
      if (activity) {
        activity.prune(workspace, lane_ids);
      }
      if (entries.length === 0) {
        // The lane just emptied. For a durable row the queue mutation that
        // emptied it already fanned out; a registry-only row has NO other
        // emitter (implementation review 2026-07-28), so without this the
        // client would keep rendering a row whose bead is gone — and every
        // later pass returns here too, so it would never self-correct. Gated on
        // there having been something to drop, which makes it fire once.
        if (had_observations) {
          notifyChanged(workspace);
        }
        return;
      }
      for (const entry of entries) {
        try {
          const r = await observeBead(
            queue,
            entry.bead_id,
            external_rows.get(entry.bead_id) || null
          );
          if (r.verify) {
            pending.push(r.verify);
          }
        } catch (err) {
          log('observation failed for %s: %o', entry.bead_id, err);
          // Record the failure so EVERY lane member ends the pass with an
          // entry: the queue-changed hook re-ticks while a bead is unobserved,
          // and a silently skipped bead would make that hook self-trigger.
          deps.observations.record(workspace, entry.bead_id, {
            error: 'observation_error'
          });
        }
      }
      notifyChanged(workspace);
      await Promise.all(pending);
    } finally {
      observing = false;
    }
  }

  /**
   * Rows whose issue already told whether the user decides the merge, by the
   * entry into PR wait it was asked for.
   *
   * @type {Set<string>}
   */
  const asked_entries = new Set();

  /**
   * Shelve the PRs the user decides about as they enter PR wait, while nothing
   * needs this workspace observed (UI-yvny §3). Without demand no pass runs, so
   * the shelf, and the serial lane it frees, would wait for the next person to
   * look. The issue and the PR the row names say enough: GitHub is not asked.
   *
   * An observed row was judged by the pass that observed it, and one whose
   * merge landed belongs to its cleanup. An issue that could not be read is
   * asked again on the next call.
   *
   * @returns {Promise<void>}
   */
  async function settleEntries() {
    if (pollDemand() || !deps.readIssue) {
      return;
    }
    const queue = deps.store.snapshot(workspace);
    const external_rows = external?.list() ?? [];
    const waiting = new Set([
      ...queue.pr_wait.map((row) => row.bead_id),
      ...external_rows.map((row) => row.bead_id)
    ]);
    for (const bead_id of waiting) {
      const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
      const external_row = row
        ? null
        : (external_rows.find((entry) => entry.bead_id === bead_id) ?? null);
      const pr_url = resolvePrRef(queue, bead_id, external_row)?.url;
      const entered = `${bead_id}\u0000${pr_url}\u0000${(row ?? external_row)?.added_at}`;
      if (
        !pr_url ||
        asked_entries.has(entered) ||
        deps.observations.get(workspace, bead_id) ||
        row?.merge_sha ||
        queue.cleanup_failed?.[bead_id] ||
        queue.completion_intents?.[bead_id]?.subject.merged_sha ||
        Object.values(queue.discard_operations || {}).some(
          (operation) =>
            operation.bead_id === bead_id && discardOperationActive(operation)
        )
      ) {
        continue;
      }
      asked_entries.add(entered);
      const issue = await deps.readIssue(bead_id).catch((err) => {
        log('merge decision of %s unread: %o', bead_id, err);
        return null;
      });
      if (
        !(await settleMergeDecision(
          bead_id,
          pr_url,
          issue,
          external_row !== null
        ))
      ) {
        asked_entries.delete(entered);
      }
    }
    // Told only about a change: this fanout comes back here.
    if (deps.store.snapshot(workspace).revision !== queue.revision) {
      notifyChanged(workspace);
    }
  }

  const fixed_interval = typeof deps.intervalSeconds === 'number';
  /** @type {(() => void) | null} */
  let off_timing_changed = null;
  const poller = createPoller({
    intervalSeconds: fixed_interval
      ? /** @type {number} */ (deps.intervalSeconds)
      : timingSeconds('pr_poll_interval_seconds'),
    // The interval carries the SAME demand rule as `tick` — the shared poller
    // gates on this count before it ever calls onTick, so gating only inside
    // `tick` would leave the timer half-armed (UI-yk55 §4.4).
    getClientCount: () => (pollDemand() ? 1 : 0),
    onTick: () => {
      void tick().catch((err) => log('pr poll tick failed: %o', err));
    }
  });

  /** Settle the entered rows without anyone waiting for it. */
  function settleEntriesSoon() {
    void settleEntries().catch((err) =>
      log('pr entry decision failed: %o', err)
    );
  }

  /**
   * Read one submission without starting a verification or a merge. The
   * scheduler confirms the owner and records adoption before the lane moves.
   *
   * @param {{bead_id:string,pr_url:string,head_sha:string,target_base:string,current?:()=>boolean,adopt:(merged:boolean)=>Promise<boolean>}} input
   * @returns {Promise<string|null>}
   */
  async function observeRetryPr(input) {
    const { bead_id, pr_url, head_sha, target_base } = input;
    const ref = parsePrUrlStrict(pr_url);
    const origin = ref && (await prMatchesOrigin(deps.gh, repo, pr_url));
    if (!ref || origin === false) {
      return 'pr_mismatch';
    }
    if (
      origin === null ||
      deps.actionInFlight?.(bead_id) ||
      cleaning.has(bead_id)
    ) {
      return 'pr_unknown';
    }
    const read = deps.observations.beginPrRead();
    const detail = await deps.gh.prDetail(repo, ref.number).catch(() => null);
    if (!detail || detail.state !== 'ok') {
      return detail?.state === 'empty' ? 'pr_missing' : 'pr_unknown';
    }
    const pr = detail.data;
    const merged = pr.state === 'MERGED';
    const merge_sha = pr.merge_sha || pr.merged_sha;
    if (
      pr.number !== ref.number ||
      pr.url !== pr_url ||
      pr.is_cross_repository === true ||
      pr.base_ref !== target_base ||
      pr.head_ref !== branchForBead(bead_id) ||
      pr.head_sha !== head_sha ||
      !/^[a-f0-9]{40}$/.test(head_sha) ||
      (merged && !/^[a-f0-9]{40}$/i.test(merge_sha ?? ''))
    ) {
      return 'pr_mismatch';
    }
    if (!merged && pr.state !== 'OPEN') {
      return 'pr_closed';
    }
    const q = deps.store.snapshot(workspace);
    if (
      q.verify_repairs?.[pr_url]?.reservation ||
      q.cleanup_failed?.[bead_id] ||
      deps.actionInFlight?.(bead_id) ||
      (merged && !deps.onMerged)
    ) {
      return 'pr_unknown';
    }
    const outside =
      !q.queue.some((row) => row.bead_id === bead_id) &&
      !q.serial_lanes?.some((lane) =>
        lane.entries.some((row) => row.bead_id === bead_id)
      );
    const registered = () =>
      external
        ?.list()
        .some(
          (row) =>
            row.bead_id === bead_id &&
            row.pr_url === pr_url &&
            !row.foreign &&
            !row.foreign_error &&
            !row.foreign_target
        );
    if (outside && !registered() && !external?.accept) {
      return 'pr_unknown';
    }
    if (
      cleaning.has(bead_id) ||
      !(await input.adopt(merged)) ||
      input.current?.() === false
    ) {
      return null;
    }
    if (
      outside &&
      !registered() &&
      !external?.accept?.({ bead_id, pr_url, pr_number: ref.number })
    ) {
      return 'pr_unknown';
    }
    const accepted = deps.store.reconcileExternalPrWait?.(workspace, {
      bead_id,
      pr_url,
      head_ref: pr.head_ref,
      external_accepted: outside,
      ...(merged && merge_sha ? { merge_sha } : {})
    });
    if (!accepted?.ok) {
      return null;
    }
    read(pr);
    if (merged && merge_sha) {
      deps.observations.record(workspace, bead_id, { pr, error: null });
      await cleanupMerged(bead_id, merge_sha, {
        pr_url,
        head_ref: pr.head_ref,
        external: outside
      });
    } else {
      const issue = await deps.readIssue?.(bead_id).catch(() => null);
      const merge_decision = await settleMergeDecision(
        bead_id,
        pr_url,
        issue ?? null,
        outside
      );
      deps.observations.record(workspace, bead_id, {
        pr,
        error: null,
        merge_decision
      });
    }
    notifyChanged(workspace);
    return null;
  }

  return {
    tick,
    observeRetryPr,
    settleEntries,

    /**
     * Arm the interval AND a queue-changed hook that observes a bead as soon as
     * it ENTERS `pr_wait` (spec §5's "pr_wait 진입 시" trigger) instead of
     * waiting up to a full interval. The hook fires a pass only when the lane
     * holds a bead with no observation yet, so ordinary queue mutations do not
     * turn into `gh` traffic. Without demand it only settles whose merge it is
     * ({@link settleEntries}), and so does the start, for a row the last server
     * did not get to.
     */
    start() {
      if (!fixed_interval) {
        // A change made while stopped (or before the first start) still lands.
        poller.setIntervalSeconds(timingSeconds('pr_poll_interval_seconds'));
      }
      poller.start();
      settleEntriesSoon();
      if (!fixed_interval && !off_timing_changed) {
        // A settings change re-arms the running interval at once (UI-ny0h §3.3).
        off_timing_changed = onTimingSettingsChanged((snapshot) => {
          poller.setIntervalSeconds(
            /** @type {number} */ (snapshot.values.pr_poll_interval_seconds)
          );
        });
      }
      if (off_queue_changed) {
        return;
      }
      off_queue_changed = onQueueChanged((ws) => {
        if (ws !== workspace) {
          return;
        }
        let unobserved = false;
        try {
          const queue = deps.store.snapshot(workspace);
          const entries = Array.isArray(queue.pr_wait) ? queue.pr_wait : [];
          /** @type {string[]} */
          const ids = entries.map((e) => e.bead_id);
          if (external) {
            for (const row of external.list()) {
              ids.push(row.bead_id);
            }
          }
          unobserved = ids.some((id) => !deps.observations.get(workspace, id));
        } catch {
          unobserved = false;
        }
        if (unobserved) {
          void tick().catch((err) => log('pr entry tick failed: %o', err));
          settleEntriesSoon();
        }
      });
    },

    stop() {
      poller.stop();
      if (off_timing_changed) {
        off_timing_changed();
        off_timing_changed = null;
      }
      if (off_queue_changed) {
        off_queue_changed();
        off_queue_changed = null;
      }
    }
  };
}
