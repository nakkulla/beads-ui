/**
 * Worker-owned landing for one dispatched quick_fix attempt.
 *
 * The workflow contract forbids expanding automatic deployment from an
 * unreviewed push. A Worker-dispatched quick_fix is different: its session
 * must complete one implementation review before pushing, so the pushed head
 * is reviewed and the Worker can own deployment evidence and closure. The
 * canonical rule remains in dotfiles `docs/contracts/workflow.md`; this module
 * only consumes it.
 *
 * No `pr_wait`, merge gate, or merge driver participates. This lane pushes the
 * base directly, then proves containment and settles the attempt itself. The
 * landed head is the review receipt SHA, proven by containment in the fetched
 * base; the preserved worktree is never a head witness, because the session
 * lands through a detached candidate and leaves that worktree at the dispatch
 * base (UI-fiei). The durable cursor is a resume input, not display-only
 * state: it carries the head binding across restarts, and a `parent_close`
 * record makes an already-closed bead a successful resume.
 * `premature_close` applies only without that Worker-owned close record and
 * outside the contract's no-change close, which has two kinds: a session that
 * refuted the Bead's root-cause hypothesis, or that passed the approved
 * verification bundle with no tracked delta and nothing pushed, closes the Bead
 * itself with `close_reason` `refuted: ...` or `no-delta: ...`
 * (`workflow-state.yaml no_change_close`), and the Worker then removes residue
 * only — no push containment, review receipt, deployment, or close.
 *
 * This module judges only what happens AFTER a session delivered. A session
 * that refused to start on an unmet prerequisite never reaches it: the
 * scheduler settles that attempt as `waiting` ahead of the call (2026-08-28
 * worker-prerequisite-wait-tier spec §4.1·§4.6). So `QuickfixLandingReason`
 * gains no token for it — `waiting` is not an outcome of landing settlement but
 * an ending in front of one, and reading the absent push record as
 * `delivery_unproven:push_log_absent` is exactly the confusion that spec removes.
 *
 * @import { Attempt } from './queue-store.js'
 */
import path from 'node:path';
import {
  LANDING_STEP_LABELS,
  failureSummaryWords
} from '../../app/utils/failure-sentences.js';
import { debug } from '../logging.js';
import { parseExecReceipt } from '../workflow-enrich.js';
import { ADMISSION_RECEIPT_RE } from './admission.js';
import { closeAfterLanding } from './bd-metadata.js';
import { hasSkippedDeployment } from './deploy-exclusion.js';
import {
  fetchForeignBase as fetchSharedForeignBase,
  judgeForeignPinShape,
  readForeignPins,
  resolveForeignRemote as resolveSharedForeignRemote
} from './foreign-target.js';
import {
  foreignPublication,
  remoteContains,
  remoteRef,
  reviewSha,
  sameDeliveryTarget
} from './hub-delivery.js';
import { createPostMergeJobRunner } from './post-merge-job.js';
import { collectChangedPaths } from './protected-paths.js';
import { parseUnitReceipts } from './receipt-check.js';
import { resolveRepoOps } from './repo-ops-resolver.js';
import { parseSessionRef } from './session-ref.js';
import { observeQuickFixTurn } from './verification-handoff.js';
import { branchForBead } from './worktree.js';

const log = debug('worker:quickfix-landing');

/**
 * A missing hook log can be replaced only by a new, unbroken publication
 * history rooted at the original checkout and extending the input boundary.
 *
 * @param {Attempt} attempt
 * @param {Record<string,any>} metadata
 * @param {{anchor:string|null,exec_receipt:string|null}} before
 */
export function threadCommit(attempt, metadata, before) {
  const review = reviewSha(metadata.impl_review);
  const history = metadata.review_authorship;
  const revisions = history?.implementation;
  if (
    !review ||
    review === attempt.hub_initial_delivery?.receipt_sha ||
    attempt.hub_initial_delivery?.target ||
    review === before.anchor ||
    !Object.hasOwn(before, 'exec_receipt') ||
    before.exec_receipt === metadata.exec_receipt ||
    recordedLandingCommits(metadata.exec_receipt, null)?.at(-1) !== review ||
    history?.version !== 1 ||
    !Array.isArray(revisions) ||
    !attempt.base_oid ||
    !/^[a-f0-9]{40}$/.test(attempt.base_oid) ||
    (metadata.route &&
      (metadata.route === 'quick_fix') !== !!attempt.quickfix_lane)
  ) {
    return null;
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string|null} */
  let previous = null;
  for (const row of revisions) {
    if (
      row?.gate !== 'implementation' ||
      row.base !== attempt.base_oid ||
      row.previous !== previous ||
      typeof row.anchor !== 'string' ||
      !/^[a-f0-9]{40}$/.test(row.anchor) ||
      seen.has(row.anchor)
    ) {
      return null;
    }
    seen.add(row.anchor);
    previous = row.anchor;
  }
  return previous === review &&
    (before.anchor === null || seen.has(before.anchor))
    ? review
    : null;
}

/**
 * The commits a Bead records as landed: its `exec_receipt`, which the landing
 * tool binds to the pushed commit, else the `착지 <sha>` of its close line. Any
 * other hash in free text may name a base or a rejected candidate. A receipt
 * that is not wholly well-formed proves nothing, so it answers null.
 *
 * @param {unknown} exec_receipt
 * @param {unknown} close_reason
 * @returns {string[]|null}
 */
export function recordedLandingCommits(exec_receipt, close_reason) {
  // Squash merges record the target commit separately from unit receipts.
  const landing =
    typeof close_reason === 'string'
      ? /^(?:merged|landed): ([0-9a-f]{40})$/u.exec(close_reason.trim())
      : null;
  if (landing) {
    return [landing[1]];
  }
  if (typeof exec_receipt === 'string' && exec_receipt.trim()) {
    const receipts = parseUnitReceipts(exec_receipt)?.map(
      (item) => item.receipt
    ) ?? [exec_receipt];
    /** @type {string[]} */
    const commits = [];
    for (const receipt of receipts) {
      const sha = parseExecReceipt(receipt)?.sha;
      if (!sha || !/^[0-9a-f]{40}$/.test(sha)) {
        return null;
      }
      commits.push(sha);
    }
    return commits;
  }
  return [
    ...String(close_reason ?? '').matchAll(/착지 ([0-9a-f]{40})(?![0-9a-f])/g)
  ].map((match) => match[1]);
}

// Consumed verbatim from dotfiles `workflow-state.yaml no_change_close`
// (`close_reason.regex`, `lines: single_line_only`); not redefined here.
export const NO_CHANGE_CLOSE_REASON_RE = /^(?:refuted|no-delta): \S/;

/**
 * The durable cursors bound to the head they recorded (UI-1eag §3.1): a
 * resume at one of them uses that head, and a receipt that moved since stops
 * on `head_mismatch`.
 *
 * @type {ReadonlySet<string>}
 */
const HEAD_BOUND_CURSORS = Object.freeze(
  new Set(['post_merge_jobs', 'branch_cleanup', 'parent_close'])
);

/**
 * The head-bound durable cursor a resumed settlement pass started from,
 * with the 40-hex head it is bound to.
 *
 * @typedef {{ cursor: 'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close', head_sha: string }} BoundPosition
 */

/**
 * The cursor and head one landing record stores.
 *
 * A pass that resumes a head-bound cursor re-checks the earlier steps on the
 * stored head. Every record it writes at a step that is not itself head-bound
 * — a precondition failure, the evidence resolve, `head_mismatch`, a base or
 * deploy re-check and its failure — keeps the bound cursor and head, so no
 * stop on the way frees the next resume to adopt a receipt head that moved.
 * A record at a head-bound step stores that step as before: in a bound pass
 * its head is the bound head, so the binding holds, and a job failure on a
 * `branch_cleanup`-bound row still reaches the `post_merge_jobs` cursor that
 * the person's `job_retry` is gated on. The step that actually ran always
 * names the timeline line and the returned failure.
 *
 * @param {'base_containment'|'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close'|'no_change_close'|null} step
 * @param {string|null} head_sha
 * @param {BoundPosition|null} bound
 * @returns {{ cursor: 'base_containment'|'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close'|'no_change_close'|null, head_sha: string|null }}
 */
function storedPosition(step, head_sha, bound) {
  if (bound === null || (step !== null && HEAD_BOUND_CURSORS.has(step))) {
    return { cursor: step, head_sha };
  }
  return { cursor: bound.cursor, head_sha: bound.head_sha };
}

/**
 * Which of the contract's two no-change close kinds this `close_reason`
 * declares. `null` for anything else — a non-string, a prefix the contract
 * does not name, or a multi-line reason.
 *
 * @type {Readonly<Record<string, 'refuted'|'no_delta'>>}
 */
const NO_CHANGE_CLOSE_KINDS = Object.freeze({
  refuted: 'refuted',
  'no-delta': 'no_delta'
});

/**
 * @param {unknown} close_reason
 * @returns {'refuted'|'no_delta'|null}
 */
export function noChangeCloseKind(close_reason) {
  if (typeof close_reason !== 'string') {
    return null;
  }
  if (!NO_CHANGE_CLOSE_REASON_RE.test(close_reason)) {
    return null;
  }
  if (/[\r\n]/.test(close_reason)) {
    return null;
  }
  const prefix = close_reason.slice(0, close_reason.indexOf(':'));
  return NO_CHANGE_CLOSE_KINDS[prefix] ?? null;
}

/**
 * The self-improvement facts a landing notice carries (UI-jlov §4.2); the
 * shape `notify.js` `selfImprovementLines` reads.
 *
 * @typedef {{ changed: boolean, changed_count?: number|null, protected?: string[]|null, reason?: string|null }} SelfImprovementFacts
 */

/**
 * Whether the bead's own `self_improvement_tier` is exactly `auto`, read off
 * the issue `settle` already holds so no second bd read can fail silently.
 *
 * @param {Record<string, any>} issue
 * @returns {boolean}
 */
function isSelfImprovementAuto(issue) {
  const metadata = issue.metadata;
  return (
    metadata !== null &&
    typeof metadata === 'object' &&
    metadata.self_improvement_tier === 'auto'
  );
}

/**
 * Whether the bead carries a non-empty `hygiene_kind` metadata marker — the
 * self-improvement hygiene session's Bead, whose idle close the notifier keeps
 * quiet (dotfiles-yn6rw).
 *
 * @param {Record<string, any>} issue
 * @returns {boolean}
 */
function isHygieneBead(issue) {
  const metadata = issue.metadata;
  return (
    metadata !== null &&
    typeof metadata === 'object' &&
    typeof metadata.hygiene_kind === 'string' &&
    metadata.hygiene_kind.trim().length > 0
  );
}

/**
 * The four contract failures named by design §11 are the central cases. The
 * remaining values distinguish an unobservable judgment from the exact lower
 * settlement step that failed, instead of reporting false success.
 *
 * `not_resolved` is retired (worker-failure-tiers §5): a session's own status
 * write is no longer the only admissible proof that its work landed. What
 * replaces it names which EVIDENCE was missing — the push record, the review
 * receipt, or the binding between them — plus the two record failures that were
 * previously reported as if the bead had simply not been resolved.
 *
 * @typedef {'premature_close'|'invalid_impl_review'|'head_mismatch'|'push_not_contained'|'containment_unobservable'|'repo_ops_config_invalid'|'repo_operation_failed'|'repo_operation_pending'|'worktree_remove_failed'|'local_branch_delete_failed'|'bd_close_failed'|'bd_read_failed'|'bd_record_failed'|'delivery_unproven:push_log_absent'|'delivery_unproven:impl_review_missing'|'delivery_unproven:impl_review_sha_mismatch'|'foreign_landing_unpinned:foreign_repo'|'foreign_landing_unpinned:foreign_path'|'foreign_landing_unpinned:foreign_base'|'foreign_checkout_unavailable'|'foreign_deploy_unsupported'} QuickfixLandingReason
 */

/**
 * The receipt of the backup a completed cleanup made of leftover worktree
 * content before deleting it (UI-w2ou §3.3).
 *
 * @typedef {{ path: string, manifest_sha256: string, file_count: number }} CleanupBackupReceipt
 */

/**
 * Extra fields a landing record keeps across every later write. `resolved_by`
 * names the Worker's own evidence-based resolve (§5.3) so a reader can tell it
 * from a session's status write; `cleanup_backup` keeps where a cleanup's
 * backup went (UI-w2ou §3.4), so a rerun whose worktree is already gone does
 * not lose it. `deploy_operation_id` is set only on the write that records a
 * terminal deploy failure: the failed run's id (UI-1fss §4.2). `incident` is
 * set only by a failing write: the id that ties this failure's timeline lines
 * into one 경위 line (UI-lx9o §4.2) — the failed repo operation's id when one
 * ran (the deploy, or the post-merge job run), else one fresh per settlement
 * run. `failed_step` is set only by a failing write too: the step the landing
 * actually stopped at, which the head-bound `cursor` may not name.
 *
 * @typedef {{ resolved_by?: string, cleanup_backup?: CleanupBackupReceipt, cleanup_detail?: { manager_reason: string|null, worktree_removed: boolean, branch_removed: boolean, backup?: CleanupBackupReceipt }, deploy_operation_id?: string, deploy_skip_request_id?:string, deploy_wait?: import('./queue-store.js').QuickfixDeployWait, incident?: string, failed_step?: string }|null|undefined} LandingExtra
 */

/**
 * @typedef {{ attempt_id: string, bead_id: string, target_base: string, job_retry?: boolean, automatic_retry?: boolean, confirmed_push?: import('./hub-delivery.js').ConfirmedPush, observe_current?: () => boolean, before_effect?: () => Promise<boolean>, ended_attempt?: Attempt, keep_worktree?: () => boolean }} QuickfixLandingInput
 * `keep_worktree` says a person's window still works in the folder. The
 * landing then stops short of its cleanup and goes on once the window is gone.
 * @typedef {{ ok: true, pending?: true }|{ ok: false, reason: string, step: string|null, incident?: string, detail?: any }} QuickfixLandingResult
 */

/**
 * A well-formed backup receipt, or null for anything else (an absent field,
 * a legacy record, a fake without one).
 *
 * @param {unknown} value
 * @returns {CleanupBackupReceipt|null}
 */
function cleanupBackupReceipt(value) {
  const receipt = /** @type {any} */ (value);
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    typeof receipt.path !== 'string' ||
    receipt.path.length === 0 ||
    typeof receipt.manifest_sha256 !== 'string' ||
    typeof receipt.file_count !== 'number'
  ) {
    return null;
  }
  return {
    path: receipt.path,
    manifest_sha256: receipt.manifest_sha256,
    file_count: receipt.file_count
  };
}

/**
 * Create the quick_fix landing settlement for one workspace.
 *
 * @param {{
 *   workspace: string,
 *   repo: string,
 *   store: {
 *     updateAttempt: (workspace: string, input: { attempt_id: string, patch: Partial<Attempt> }) => unknown,
 *     moveToDone: (workspace: string, input: { bead_id: string, attempt_id: string, patch: Partial<Attempt>, delivered_attempt?: Attempt }) => {ok:boolean},
 *     snapshot: (workspace: string) => unknown,
 *     recordPostMergeJobIntent?: (workspace: string, input: any) => unknown,
 *     applyPostMergeJob?: (workspace: string, input: any) => unknown
 *   },
 *   bd: {
 *     readIssue: (bead_id: string) => Promise<Record<string, any>>,
 *     readStatus: (bead_id: string) => Promise<string|null>,
 *     setStatus: (bead_id: string, status: string) => Promise<void>,
 *     listDeps?: import('./bd-metadata.js').LandingCloser['listDeps'],
 *     closeForced?: import('./bd-metadata.js').LandingCloser['closeForced'],
 *     readMetadata: (bead_id: string, key: string) => Promise<string|null>
 *   },
 *   gitRun: (args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   worktree: {
 *     removeIfDiscardable: (input: { repo: string, bead_id: string, base: string }) => Promise<{ ok: boolean, removed: boolean, reason: string|null }>,
 *     removeCompleted: (input: { repo: string, branch: string, expected_path: string, expected_head: string, delivered_sha: string }) => Promise<{ ok: boolean, removed: boolean, reason: string|null, worktree_removed?: boolean, branch_removed?: boolean, backup?: CleanupBackupReceipt|null }>,
 *     exists?: (repo: string, bead_id: string) => boolean,
 *     observeOwnedByBead?: (input: { repo: string, bead_id: string }) => Promise<{ ok: boolean, present: boolean }>,
 *     pathFor: (repo: string, bead_id: string) => string,
 *     withTopologyLock: <T>(repo: string, fn: () => Promise<T>) => Promise<T>
 *   },
 *   wakeDeploy?: (operation_id: string) => Promise<void>,
 *   repoOperations: {
 *     hasConfig: (sha: string, options?: { current_target_base?: boolean }) => Promise<any>,
 *     ensureDeploy: (subject: any) => Promise<any>,
 *     waitForDeployTerminal?: (operation_id: string, input: any) => Promise<any>,
 *     findDeployForSubject?: (subject: { target_base: string, bead_id: string, merged_sha: string }, automatic_only: boolean) => string|null,
 *     findExactDeployOperation?: (subject: any) => Promise<any>,
 *     deploymentEvidence?: (operation_id: string, subject: any) => Promise<any>,
 *     eligibleJobHead?: (input: { target_base: string, merge_sha: string }) => Promise<string|null>,
 *     prepareJob?: (input: any) => Promise<any>,
 *     launchJob?: (input: { operation_id: string, before_effect?: () => Promise<boolean> }) => Promise<any>,
 *     reconcileJob?: (operation_id: string) => Promise<any>,
 *     waitForJobTerminal?: (operation_id: string, input?: any) => Promise<any>
 *   }|null,
 *   readPushLog?: (input: { attempt_id: string, strict?: boolean }) => { ok: true, entries: Record<string, unknown>[] } | { ok: false, reason: string },
 *   checkProtectedPaths?: (input: { paths: string[], rig: string }) => Promise<{ ok: true, protected: string[] }|{ ok: false, reason: string }>,
 *   timeline?: { append: (input: any) => unknown },
 *   notifier?: { quickfixLanded: (input: any) => Promise<void> }|null,
 *   baseSync?: { syncBase: (target_base: string, candidate_sha?: string|null) => Promise<import('./base-sync.js').BaseSyncResult> }|null,
 *   notifyChanged?: (workspace: string) => void,
 *   now?: () => number
 * }} deps
 * `readPushLog` is the attempt's own pre-push record (`guard-hook.js`, record
 * mode) — the delivery evidence §5.3 judges. An absent dep reads exactly like
 * an absent log: unproven, never innocent.
 * `baseSync` is the shared local base sync the PR cleanup also uses
 * (`base-sync.js`); without it a landing leaves the human checkout alone.
 * `checkProtectedPaths` judges the changed paths of a self-improvement auto
 * landing (UI-jlov); an absent dep reads as `checker_missing`.
 */
export function createQuickfixLanding(deps) {
  const workspace = deps.workspace;
  const repo = deps.repo;
  const repo_operations = deps.repoOperations || null;
  const notifier = deps.notifier || null;
  const base_sync = deps.baseSync || null;
  const notifyChanged = deps.notifyChanged || (() => {});
  const now = deps.now || (() => Date.now());
  // The `post_merge_jobs` step is the SAME runner the PR cleanup uses
  // (UI-1eag §3.1): this landing only hands it the receipt-bound head, the
  // person's retry authority and its own failure record.
  /** @param {QuickfixLandingInput['before_effect']} before_effect */
  function jobsFor(before_effect) {
    const { prepareJob, launchJob } = repo_operations || {};
    return createPostMergeJobRunner({
      workspace,
      repo,
      store: deps.store,
      gitRun: deps.gitRun,
      repoOperations:
        before_effect && prepareJob && launchJob
          ? {
              ...repo_operations,
              prepareJob: (/** @type {any} */ input) =>
                prepareJob({ ...input, before_effect }),
              launchJob: (/** @type {{ operation_id:string }} */ input) =>
                launchJob({ ...input, before_effect })
            }
          : repo_operations
    });
  }

  /**
   * Announce only a newly durable terminal success. The notifier is no-throw by
   * contract; this guard also protects settlement from a broken injected fake.
   *
   * @param {{ bead_id: string, head_sha?: string|null, close_kind?: string|null, close_reason?: string, hygiene?: boolean, self_improvement?: SelfImprovementFacts }} input
   */
  async function announceLanded(input) {
    if (!notifier || typeof notifier.quickfixLanded !== 'function') {
      return;
    }
    try {
      await notifier.quickfixLanded({ repo, ...input });
    } catch (err) {
      log('quick_fix landed notify failed: %o', err);
    }
  }

  /**
   * The self-improvement facts of a delta landing (UI-jlov §4.3-§4.4): which
   * paths the attempt changed on the base and which of them are protected. It
   * never throws and never changes the settlement; a failed judgment is a
   * reason token the notice prints as `확인 못 함`. The worktree is already
   * gone here, so every git call runs in the rig repo.
   *
   * @param {string} attempt_id
   * @param {string} target_base
   * @param {{ repo: string, path: string, base: string }|null} foreign - A
   * foreign landing has no push record in this repository's hook, so its range
   * is unknown without reading the log.
   * @returns {Promise<SelfImprovementFacts>}
   */
  async function selfImprovementFacts(attempt_id, target_base, foreign) {
    /** @type {number|null} */
    let changed_count = null;
    try {
      if (foreign) {
        return {
          changed: true,
          changed_count: null,
          protected: null,
          reason: 'range_unknown'
        };
      }
      const read = deps.readPushLog
        ? deps.readPushLog({ attempt_id })
        : { ok: /** @type {const} */ (false), reason: 'absent' };
      if (!read.ok) {
        return {
          changed: true,
          changed_count: null,
          protected: null,
          reason: 'range_unknown'
        };
      }
      const collected = await collectChangedPaths({
        entries: read.entries,
        base_ref: `refs/heads/${target_base}`,
        gitRun: deps.gitRun,
        cwd: repo
      });
      if (!collected.ok) {
        return {
          changed: true,
          changed_count: null,
          protected: null,
          reason: collected.reason
        };
      }
      changed_count = collected.paths.length;
      const checked = deps.checkProtectedPaths
        ? await deps.checkProtectedPaths({
            paths: collected.paths,
            rig: path.basename(repo)
          })
        : { ok: /** @type {const} */ (false), reason: 'checker_missing' };
      return {
        changed: true,
        changed_count,
        protected: checked.ok ? checked.protected : null,
        reason: checked.ok ? null : checked.reason
      };
    } catch (err) {
      log('quick_fix self-improvement facts failed: %o', err);
      return {
        changed: true,
        changed_count,
        protected: null,
        reason: changed_count === null ? 'git_error' : 'checker_missing'
      };
    }
  }

  /**
   * Bring the human checkout up to the landed head after a delta close, the
   * same helper the PR cleanup runs after a merge. The local checkout is not
   * part of the completion judgment (`human_local_checkout_sync`), so the
   * outcome only reaches the log and the bead timeline and never changes the
   * settled close.
   *
   * @param {string} attempt_id
   * @param {string} bead_id
   * @param {string} target_base
   * @param {string} head_sha
   */
  async function syncLocalBase(attempt_id, bead_id, target_base, head_sha) {
    if (!base_sync) {
      return;
    }
    /** @type {string} */
    let outcome;
    try {
      const synced = await base_sync.syncBase(target_base, head_sha);
      outcome = synced.ok ? synced.outcome : `failed:${synced.reason}`;
    } catch (err) {
      log('quick_fix local base sync threw for %s: %o', bead_id, err);
      outcome = 'failed:sync_error';
    }
    log('quick_fix local base sync for %s: %s', bead_id, outcome);
    if (!deps.timeline) {
      return;
    }
    try {
      deps.timeline.append({
        bead_id,
        attempt_id,
        kind: 'landing_step',
        seq: 'base_sync',
        summary: `로컬 base 동기화 — ${outcome}`
      });
    } catch (err) {
      log(
        'quick_fix base sync timeline record failed for %s: %o',
        bead_id,
        err
      );
    }
  }

  /**
   * One landing record, plus whatever this attempt has to keep carrying.
   *
   * Every step rewrites `quickfix_landing` whole, so a fact recorded once — the
   * Worker's own evidence-based resolve (§5.3) — must ride along with each
   * later write or the next one erases it.
   *
   * @param {{ cursor: 'base_containment'|'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close'|'no_change_close'|null, head_sha: string|null, reason: string|null }} record
   * @param {LandingExtra} extra
   * @returns {Attempt['quickfix_landing']}
   */
  function landingRecord(record, extra) {
    return /** @type {Attempt['quickfix_landing']} */ ({
      ...record,
      ...(extra || {})
    });
  }

  /**
   * Put one landing step on the bead's permanent history
   * (record-timeline-retention §5).
   *
   * The bead is read back off the attempt record rather than threaded through
   * every step: `markStep` and `fail` are called from more than a dozen places,
   * and a parameter added to all of them is a dozen chances to pass the wrong
   * one. An attempt the store cannot name has no bead, so it records nothing.
   *
   * The result is ignored — history must never decide whether a landing
   * continues — and the whole thing is wrapped, because a diagnostic may not
   * end a settlement that broke no invariant.
   *
   * @param {string} attempt_id
   * @param {'base_containment'|'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close'|'no_change_close'|null} step
   * @param {string|null} reason - The failure token, or null for a step reached.
   * @param {string|null} [incident] - The failure's incident id (UI-lx9o §4.2).
   */
  function recordLandingStep(attempt_id, step, reason, incident = null) {
    if (!deps.timeline) {
      return;
    }
    try {
      const snapshot = /** @type {any} */ (deps.store.snapshot(workspace));
      const bead_id = snapshot?.attempts?.[attempt_id]?.bead_id;
      if (typeof bead_id !== 'string' || bead_id.length === 0) {
        return;
      }
      const label = step === null ? null : LANDING_STEP_LABELS[step];
      const condition_wait = reason === 'condition_wait';
      deps.timeline.append({
        bead_id,
        attempt_id,
        kind: 'landing_step',
        // The STEP is the fact, so a resumed landing that re-runs a step
        // re-appends the same id and the reader keeps one line. A failure is a
        // different fact than reaching the step, hence the suffix; each
        // failure incident is its own fact, so a cleanup retry that fails
        // again keeps its own line (UI-lx9o §4.2). A `[deploy]` condition wait
        // (dotfiles-rnyd9) is a wait the Worker rechecks, not a failed
        // landing; its repeats share one seq.
        seq:
          reason === null
            ? step
            : `${step ?? 'precondition'}:failed${
                condition_wait || incident === null ? '' : `:${incident}`
              }`,
        summary:
          reason === null
            ? `착지 단계: ${label ?? step}`
            : `${condition_wait ? '배포 조건 대기' : '착지 실패'} — ${failureSummaryWords(reason)}${
                label === undefined || label === null ? '' : ` (${label})`
              }`,
        ...(reason === null ? {} : { code: reason }),
        ...(reason === null || incident === null ? {} : { incident })
      });
    } catch (err) {
      log(
        'quick_fix landing timeline record failed for %s: %o',
        attempt_id,
        err
      );
    }
  }

  /**
   * Put the one line a cleanup that backed up leftover content leaves on the
   * bead's history (UI-w2ou §3.4), whether or not it then removed the
   * worktree. Like {@link recordLandingStep} it never decides the landing.
   * The seq names the backup and the outcome, so a rerun that reuses the
   * backup keeps one line per outcome and a later removal still shows.
   *
   * @param {string} attempt_id
   * @param {{ backup: CleanupBackupReceipt|null, worktree_removed: boolean }} cleaned
   */
  function recordCleanupBackup(attempt_id, cleaned) {
    if (!deps.timeline || !cleaned.backup) {
      return;
    }
    const removed = cleaned.worktree_removed === true;
    try {
      const snapshot = /** @type {any} */ (deps.store.snapshot(workspace));
      const bead_id = snapshot?.attempts?.[attempt_id]?.bead_id;
      if (typeof bead_id !== 'string' || bead_id.length === 0) {
        return;
      }
      deps.timeline.append({
        bead_id,
        attempt_id,
        kind: 'landing_step',
        seq: `branch_cleanup:backup:${path.basename(cleaned.backup.path)}:${removed ? 'removed' : 'kept'}`,
        summary: removed
          ? `정리 — 커밋 안 된 변경 ${cleaned.backup.file_count}개를 백업하고 워크트리를 지움`
          : `정리 — 커밋 안 된 변경 ${cleaned.backup.file_count}개를 백업함(워크트리는 남김)`,
        detail: cleaned.backup.path
      });
    } catch (err) {
      log(
        'quick_fix cleanup backup timeline record failed for %s: %o',
        attempt_id,
        err
      );
    }
  }

  /**
   * @param {string} attempt_id
   * @param {'base_containment'|'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close'} cursor
   * @param {string} head_sha
   * @param {LandingExtra} [extra]
   * @param {BoundPosition|null} [bound] - The head-bound cursor this pass
   * resumed from; see {@link storedPosition}.
   */
  function markStep(attempt_id, cursor, head_sha, extra = null, bound = null) {
    const result = deps.store.updateAttempt(workspace, {
      attempt_id,
      patch: {
        quickfix_landing: landingRecord(
          { ...storedPosition(cursor, head_sha, bound), reason: null },
          extra
        )
      }
    });
    if (
      extra?.deploy_wait ||
      /** @type {any} */ (deps.store.snapshot(workspace)).attempts?.[attempt_id]
        ?.late_delivery
    ) {
      assertLandingSaved(result);
    }
    recordLandingStep(attempt_id, cursor, null);
    notifyChanged(workspace);
  }

  /** @param {string} operation_id */
  async function wakeDeploy(operation_id) {
    try {
      await deps.wakeDeploy?.(operation_id);
    } catch (err) {
      // The periodic pass still owns recovery of the saved operation.
      log('quick_fix deploy wake failed for %s: %o', operation_id, err);
    }
  }

  /** @param {unknown} result */
  function assertLandingSaved(result) {
    if (/** @type {{ ok?: boolean }|null} */ (result)?.ok !== true) {
      throw new Error('quick_fix landing progress could not be saved');
    }
  }

  /**
   * @param {QuickfixLandingInput} input
   * @param {string} head_sha
   * @param {string} operation_id
   * @param {import('./queue-store.js').QuickfixDeployWait|undefined} prior
   */
  async function readDeployWait(input, head_sha, operation_id, prior) {
    const { attempt_id, bead_id, target_base } = input;
    const subject = { bead_id, target_base, merged_sha: head_sha };
    if (
      prior &&
      (prior.repo !== repo ||
        prior.attempt_id !== attempt_id ||
        prior.bead_id !== bead_id ||
        prior.target_base !== target_base ||
        prior.merged_sha !== head_sha ||
        !prior.operation_id ||
        !['queued', 'running', 'retry_pending', 'succeeded'].includes(
          prior.state
        ))
    ) {
      return { ok: false, code: 'repo_operation_subject_not_contained' };
    }
    if (!repo_operations?.deploymentEvidence) {
      return { ok: false, code: 'repo_operation_missing' };
    }
    let evidence;
    try {
      evidence = await repo_operations.deploymentEvidence(
        operation_id,
        subject
      );
    } catch (err) {
      log('quick_fix deploy evidence unavailable for %s: %o', bead_id, err);
      if (prior) {
        return { ok: true, wait: prior };
      }
    }
    if (evidence?.state === 'failed') {
      return {
        ok: false,
        code: evidence.code,
        failed_run: evidence.operation_id
      };
    }
    /** @type {import('./queue-store.js').QuickfixDeployWait} */
    const wait = {
      ...subject,
      repo,
      attempt_id,
      operation_id,
      state: ['running', 'retry_pending', 'succeeded'].includes(evidence?.state)
        ? evidence.state
        : 'queued',
      started_at:
        evidence?.state === 'running' && Number.isFinite(evidence.started_at)
          ? evidence.started_at
          : null
    };
    return { ok: true, wait };
  }

  /**
   * @param {QuickfixLandingInput} input
   * @param {import('./queue-store.js').QuickfixDeployWait} wait
   * @param {LandingExtra} extra
   * @param {Attempt|undefined} attempt
   */
  function saveDeployWait(input, wait, extra, attempt) {
    const cursor =
      wait.state === 'succeeded' ? 'post_merge_jobs' : 'repo_operations';
    const current = attempt?.quickfix_landing;
    if (
      attempt?.status === 'waiting' &&
      current?.cursor === cursor &&
      current.reason === null &&
      current.deploy_wait?.operation_id === wait.operation_id &&
      current.deploy_wait.state === wait.state &&
      current.deploy_wait.started_at === wait.started_at
    ) {
      return;
    }
    assertLandingSaved(
      deps.store.updateAttempt(workspace, {
        attempt_id: input.attempt_id,
        patch: {
          status: 'waiting',
          cause: 'landing_deploy_wait',
          cause_detail: null,
          ...(attempt?.late_delivery &&
          (input.job_retry || input.automatic_retry)
            ? { late_delivery: undefined }
            : {}),
          finished_at: attempt?.finished_at ?? now(),
          quickfix_landing: landingRecord(
            { cursor, head_sha: wait.merged_sha, reason: null },
            { ...extra, deploy_wait: wait }
          )
        }
      })
    );
    notifyChanged(workspace);
  }

  /**
   * @param {QuickfixLandingInput} input
   * @param {QuickfixLandingReason|string} reason
   * @param {'base_containment'|'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close'|'no_change_close'|null} step
   * @param {string|null} head_sha
   * @param {LandingExtra} [extra]
   * @param {BoundPosition|null} [bound] - The head-bound cursor this pass
   * resumed from; see {@link storedPosition}.
   * @returns {{ ok: false, reason: string, step: string|null, incident?: string, detail?: { manager_reason: string|null, worktree_removed: boolean, branch_removed: boolean, backup?: CleanupBackupReceipt } }}
   */
  function fail(input, reason, step, head_sha, extra = null, bound = null) {
    if (input.ended_attempt && step === null) {
      // A failed lookup has no new landing to attach to the ended attempt.
      return { ok: false, reason, step };
    }
    const { attempt_id } = input;
    // One incident per failure (UI-lx9o §4.2): a failure a repo operation
    // settled — a post-merge job run, a deploy — joins that operation's lines
    // through its id; any other failure gets an id of its own for this
    // settlement run.
    const incident =
      typeof extra?.incident === 'string' && extra.incident.length > 0
        ? extra.incident
        : typeof extra?.deploy_operation_id === 'string' &&
            extra.deploy_operation_id.length > 0
          ? extra.deploy_operation_id
          : `${attempt_id}:landing:${now()}`;
    // Existing needs_human/attemptFailed lanes own failure notifications.
    const saved = deps.store.updateAttempt(workspace, {
      attempt_id,
      patch: {
        quickfix_landing: landingRecord(
          { ...storedPosition(step, head_sha, bound), reason },
          {
            ...(extra || {}),
            incident,
            ...(step === null ? {} : { failed_step: step })
          }
        )
      }
    });
    if (extra?.deploy_wait || step === 'repo_operations') {
      assertLandingSaved(saved);
    }
    recordLandingStep(attempt_id, step, reason, incident);
    notifyChanged(workspace);
    return {
      ok: false,
      reason,
      step,
      incident,
      ...(extra?.cleanup_detail ? { detail: extra.cleanup_detail } : {})
    };
  }

  /**
   * Read and validate the `impl_review` receipt. Shared by the ordinary
   * `resolved` path and the delivery-evidence path (§5.3), so the two can never
   * disagree about which receipt is admissible.
   *
   * @param {string} bead_id
   * @returns {Promise<{ ok: true, sha: string }|{ ok: false, reason: 'invalid_impl_review'|'impl_review_missing'|'bd_read_failed' }>}
   */
  async function readReceipt(bead_id) {
    /** @type {string|null} */
    let receipt;
    try {
      receipt = await deps.bd.readMetadata(bead_id, 'impl_review');
    } catch (err) {
      log('quick_fix impl_review readback failed for %s: %o', bead_id, err);
      // A read OUTAGE is environmental, not a malformed receipt (UI-8h1x
      // §3.1.1). Recording it as `invalid_impl_review` would send a transient
      // bd failure down the session re-run branch; only a FORMAT error keeps
      // that token.
      return { ok: false, reason: 'bd_read_failed' };
    }
    const trimmed = typeof receipt === 'string' ? receipt.trim() : '';
    if (trimmed.length === 0) {
      return { ok: false, reason: 'impl_review_missing' };
    }
    const separator = trimmed.lastIndexOf('@');
    if (!ADMISSION_RECEIPT_RE.test(trimmed)) {
      return { ok: false, reason: 'invalid_impl_review' };
    }
    return { ok: true, sha: trimmed.slice(separator + 1) };
  }

  /**
   * Prove that this attempt's reviewed work actually reached the base, for a
   * bead whose status the session never wrote (§5.2–§5.3).
   *
   * The evidence is the attempt's OWN pre-push record plus the review receipt
   * bound to the pushed head. That pair is strictly stronger than the status
   * write it replaces: a session could set `resolved` without pushing anything,
   * while it cannot forge a hook record git itself produced, and an unreviewed
   * head still fails because the receipt SHA has to equal the pushed one.
   *
   * Only after the pair matches does the Worker write `resolved` itself, with a
   * confirming readback — an unconfirmed write is a record failure, not a
   * landing.
   *
   * @param {{ attempt_id: string, bead_id: string, target_base: string, expected_sha?:string, before_effect?: () => Promise<boolean> }} input
   * @returns {Promise<{ ok: true, receipt_sha: string }|{ ok: false, reason: QuickfixLandingReason }|null>}
   */
  async function proveDelivery(input) {
    const { attempt_id, bead_id, target_base } = input;
    const base_ref = `refs/heads/${target_base}`;
    const read = deps.readPushLog
      ? deps.readPushLog({ attempt_id })
      : { ok: /** @type {const} */ (false), reason: 'absent' };
    const base_pushes = read.ok
      ? read.entries.filter(
          (entry) =>
            typeof entry.remote_ref === 'string' &&
            entry.remote_ref === base_ref
        )
      : [];
    if (base_pushes.length === 0) {
      return { ok: false, reason: 'delivery_unproven:push_log_absent' };
    }
    const receipt = await readReceipt(bead_id);
    if (!receipt.ok) {
      return {
        ok: false,
        reason:
          receipt.reason === 'impl_review_missing'
            ? 'delivery_unproven:impl_review_missing'
            : // A read outage keeps its own token so the resume judgment sees
              // an environmental failure, not a malformed receipt (§3.1.1).
              receipt.reason
      };
    }
    // The LAST base-destined line is the landing: a lane that pushed twice
    // landed the second one, and the receipt has to bind to what is on the base
    // now, not to an intermediate head.
    const landed = base_pushes[base_pushes.length - 1].local_oid;
    if (
      typeof landed !== 'string' ||
      landed.toLowerCase() !== receipt.sha.toLowerCase() ||
      (input.expected_sha !== undefined &&
        input.expected_sha !== receipt.sha.toLowerCase())
    ) {
      return {
        ok: false,
        reason: 'delivery_unproven:impl_review_sha_mismatch'
      };
    }
    if (input.before_effect && !(await input.before_effect())) {
      return null;
    }
    try {
      await deps.bd.setStatus(bead_id, 'resolved');
      if ((await deps.bd.readStatus(bead_id)) !== 'resolved') {
        return { ok: false, reason: 'bd_record_failed' };
      }
    } catch (err) {
      log('quick_fix worker resolve failed for %s: %o', bead_id, err);
      return { ok: false, reason: 'bd_record_failed' };
    }
    return { ok: true, receipt_sha: receipt.sha };
  }

  /**
   * Fetch and resolve the exact remote base without moving a local base branch.
   *
   * @param {string} target_base
   * @returns {Promise<{ ok: true, sha: string }|{ ok: false }>}
   */
  async function fetchBase(target_base) {
    try {
      return await deps.worktree.withTopologyLock(repo, async () => {
        const fetched = await deps.gitRun(
          ['fetch', '--no-tags', 'origin', target_base],
          { cwd: repo }
        );
        if (fetched.code !== 0) {
          return { ok: /** @type {const} */ (false) };
        }
        const rev = await deps.gitRun(['rev-parse', `origin/${target_base}`], {
          cwd: repo
        });
        const sha = rev.stdout.trim();
        if (rev.code !== 0 || !/^[0-9a-f]{40}$/i.test(sha)) {
          return { ok: /** @type {const} */ (false) };
        }
        return { ok: /** @type {const} */ (true), sha };
      });
    } catch (err) {
      log('quick_fix base observation failed for %s: %o', target_base, err);
      return { ok: false };
    }
  }

  /**
   * Read the enclosed foreign landing pins (dotfiles `workflow-state.yaml
   * enclosed_foreign_landing`). `foreign_repo` alone decides whether this
   * Bead's landing is foreign at all; once it is, every pin is required and a
   * missing or malformed one names itself instead of surfacing later as an
   * unobservable containment in the wrong repository (UI-jf33).
   *
   * @param {string} bead_id
   * @returns {Promise<{ ok: true, foreign: { repo: string, path: string, base: string }|null }|{ ok: false, reason: QuickfixLandingReason }>}
   */
  async function readForeignLanding(bead_id) {
    return /** @type {Promise<{ ok: true, foreign: { repo: string, path: string, base: string }|null }|{ ok: false, reason: QuickfixLandingReason }>} */ (
      readForeignPins(
        {
          readMetadata: deps.bd.readMetadata,
          gitRun: deps.gitRun,
          cwd: repo,
          log
        },
        bead_id
      )
    );
  }

  /**
   * Bind the pinned foreign checkout: it must be a git checkout, and one of its
   * remotes must carry exactly the pinned URL — that remote, not `origin`, is
   * what the base is fetched from. The push delivery keeps its verbatim URL
   * match (`match: 'exact'`).
   *
   * @param {{ repo: string, path: string, base: string }} foreign
   * @returns {Promise<{ ok: true, remote: string }|{ ok: false, reason: 'foreign_checkout_unavailable' }>}
   */
  async function resolveForeignRemote(foreign) {
    return resolveSharedForeignRemote(foreign, deps.gitRun, {
      match: 'exact',
      log
    });
  }

  /**
   * Fetch and resolve the foreign base tip in the foreign checkout. The rig's
   * topology lock guards the rig's own worktree graph and says nothing about
   * this checkout, so none is taken here; a fetch moves no local branch.
   *
   * @param {{ repo: string, path: string, base: string }} foreign
   * @param {string} remote
   * @returns {Promise<{ ok: true, sha: string }|{ ok: false }>}
   */
  async function fetchForeignBase(foreign, remote) {
    return fetchSharedForeignBase(foreign, remote, deps.gitRun);
  }

  /**
   * Whether the landed commit's own `repo-ops/config.toml` declares `[deploy]`,
   * read through the same resolver the rig uses (TOML parse, absent-by-ls-tree
   * proof, declaration validity). The rig coordinator can only deploy the rig,
   * so a foreign declaration is a fail-closed stop rather than a skipped step.
   *
   * @param {{ repo: string, path: string, base: string }} foreign
   * @param {string} head_sha
   * @returns {Promise<{ ok: true, declared: boolean }|{ ok: false }>}
   */
  async function foreignDeclaresDeploy(foreign, head_sha) {
    try {
      const resolved = await resolveRepoOps({
        repo: foreign.path,
        sha: head_sha,
        gitRun: deps.gitRun
      });
      if ('ok' in resolved && resolved.ok === false) {
        return { ok: false };
      }
      return { ok: true, declared: resolved.deploy !== null };
    } catch (err) {
      log('quick_fix foreign deploy declaration read failed: %o', err);
      return { ok: false };
    }
  }

  /**
   * Remove the owned worktree and local branch as one proven manager action. Base-direct push creates
   * no remote topic branch, so this cleanup deliberately performs no remote
   * branch deletion.
   *
   * The worktree is judged against the fetched base that now contains the
   * landed head, not against the head itself: its HEAD is the dispatch base,
   * everything it holds is already on the base, and an absent worktree is
   * nothing left to remove. Only unique work refuses (`unique`/`unknown`).
   *
   * A backup the manager made of leftover content (UI-w2ou) comes back as
   * `backup` on either outcome, and inside `detail` on a failure.
   *
   * @param {string} bead_id
   * @param {string} base_sha
   * @param {QuickfixLandingInput} input
   * @param {boolean} [recovering]
   * @returns {Promise<{ ok: true, backup: CleanupBackupReceipt|null, worktree_removed: boolean }|{ ok: false, reason: QuickfixLandingReason, detail?: { manager_reason: string|null, worktree_removed: boolean, branch_removed: boolean, backup?: CleanupBackupReceipt }, backup: CleanupBackupReceipt|null, worktree_removed: boolean }|null>}
   */
  async function cleanupBranch(bead_id, base_sha, input, recovering = false) {
    const branch = branchForBead(bead_id);
    try {
      const head = await deps.gitRun(
        ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
        { cwd: repo }
      );
      if (head.code !== 0 && head.code !== 1) {
        return {
          ok: false,
          reason: 'worktree_remove_failed',
          backup: null,
          worktree_removed: false
        };
      }
      // Cleanup can succeed before saving parent_close. A missing branch
      // alone does not prove that its checkout and registration are gone.
      const observed =
        recovering && head.code === 1
          ? await deps.worktree.observeOwnedByBead?.({ repo, bead_id })
          : null;
      if (
        (input.before_effect && !(await input.before_effect())) ||
        input.observe_current?.() === false ||
        input.keep_worktree?.()
      ) {
        return null;
      }
      if (
        observed?.ok &&
        !observed.present &&
        deps.worktree.exists?.(repo, bead_id) === false
      ) {
        return { ok: true, backup: null, worktree_removed: false };
      }
      const removed = await deps.worktree.removeCompleted({
        repo,
        branch,
        expected_path: deps.worktree.pathFor(repo, bead_id),
        expected_head: head.code === 0 ? head.stdout.trim() : '0'.repeat(40),
        delivered_sha: base_sha
      });
      const backup = cleanupBackupReceipt(removed.backup);
      const worktree_removed = removed.worktree_removed === true;
      if (!removed.ok) {
        log('quick_fix worktree preserved for %s: %s', bead_id, removed.reason);
        return {
          ok: false,
          reason:
            removed.reason === 'ref_delete_failed'
              ? 'local_branch_delete_failed'
              : 'worktree_remove_failed',
          detail: {
            manager_reason: removed.reason,
            worktree_removed,
            branch_removed: removed.branch_removed === true,
            ...(backup ? { backup } : {})
          },
          backup,
          worktree_removed
        };
      }
      return { ok: true, backup, worktree_removed };
    } catch (err) {
      log('quick_fix worktree removal failed for %s: %o', bead_id, err);
      return {
        ok: false,
        reason: 'worktree_remove_failed',
        backup: null,
        worktree_removed: false
      };
    }
  }

  /**
   * Preserve delivery facts that already exist when the session itself reports
   * a business failure. This is observation only: it neither resolves the
   * Bead nor starts a deployment, so the reported failure remains authoritative
   * while a push that already landed does not disappear with hook cleanup.
   *
   * @param {{ attempt_id: string, bead_id: string, target_base: string }} input
   * @returns {Promise<Record<string, unknown>>}
   */
  async function observeFailureFacts(input) {
    const { attempt_id, bead_id, target_base } = input;
    const receipt = await readReceipt(bead_id);
    const foreign_binding = await readForeignLanding(bead_id);
    const landing_base =
      foreign_binding.ok && foreign_binding.foreign
        ? foreign_binding.foreign.base
        : target_base;
    let read;
    try {
      read = deps.readPushLog
        ? deps.readPushLog({ attempt_id })
        : { ok: /** @type {const} */ (false), reason: 'absent' };
    } catch (err) {
      log('quick_fix failure push observation failed for %s: %o', bead_id, err);
      read = { ok: /** @type {const} */ (false), reason: 'read_failed' };
    }
    const pushes = read.ok
      ? read.entries.filter(
          (entry) => entry.remote_ref === `refs/heads/${landing_base}`
        )
      : [];
    const raw_head = pushes.at(-1)?.local_oid;
    const head_sha =
      typeof raw_head === 'string' && /^[0-9a-f]{40}$/i.test(raw_head)
        ? raw_head.toLowerCase()
        : null;
    /** @type {Record<string, unknown>} */
    const facts = {
      push: {
        observed: head_sha !== null,
        head_sha,
        ...(head_sha === null
          ? { reason: read.ok ? 'base_push_absent' : read.reason }
          : {})
      },
      verification: receipt.ok
        ? {
            observed: true,
            head_sha: receipt.sha,
            matches_push:
              head_sha !== null && receipt.sha.toLowerCase() === head_sha
          }
        : { observed: false, reason: receipt.reason },
      remote: { state: 'unobserved', base_sha: null },
      deployment: { state: 'unobserved' }
    };
    if (!foreign_binding.ok) {
      facts.remote = { state: 'unobservable', reason: foreign_binding.reason };
      return facts;
    }
    if (head_sha === null) {
      return facts;
    }

    const foreign = foreign_binding.foreign;
    let base;
    let containment_cwd = repo;
    if (foreign) {
      const remote = await resolveForeignRemote(foreign);
      if (!remote.ok) {
        facts.remote = { state: 'unobservable', reason: remote.reason };
        return facts;
      }
      base = await fetchForeignBase(foreign, remote.remote);
      containment_cwd = foreign.path;
    } else {
      base = await fetchBase(target_base);
    }
    if (!base.ok) {
      facts.remote = { state: 'unobservable', reason: 'fetch_failed' };
      return facts;
    }
    let containment;
    try {
      containment = await deps.gitRun(
        ['merge-base', '--is-ancestor', head_sha, base.sha],
        { cwd: containment_cwd }
      );
    } catch (err) {
      log(
        'quick_fix failure containment observation failed for %s: %o',
        bead_id,
        err
      );
      containment = { code: 2 };
    }
    facts.remote = {
      state:
        containment.code === 0
          ? 'contained'
          : containment.code === 1
            ? 'not_contained'
            : 'unobservable',
      base_sha: base.sha
    };

    if (foreign) {
      const declared = await foreignDeclaresDeploy(foreign, head_sha);
      facts.deployment = !declared.ok
        ? { state: 'unobservable', reason: 'repo_ops_config_invalid' }
        : declared.declared
          ? { state: 'unsupported', reason: 'foreign_deploy_unsupported' }
          : { state: 'not_required' };
      return facts;
    }
    if (!repo_operations) {
      facts.deployment = { state: 'unavailable' };
      return facts;
    }
    let config;
    try {
      config = await repo_operations.hasConfig(head_sha, {
        current_target_base: true
      });
    } catch (err) {
      log(
        'quick_fix failure config observation failed for %s: %o',
        bead_id,
        err
      );
      facts.deployment = {
        state: 'unobservable',
        reason: 'repo_ops_config_invalid'
      };
      return facts;
    }
    if (!config.ok) {
      facts.deployment = {
        state: 'unobservable',
        reason: config.code || 'repo_ops_config_invalid'
      };
      return facts;
    }
    if (!config.present) {
      facts.deployment = { state: 'not_required' };
      return facts;
    }
    if (
      typeof repo_operations.findExactDeployOperation !== 'function' ||
      typeof repo_operations.deploymentEvidence !== 'function'
    ) {
      facts.deployment = {
        state: 'unobservable',
        reason: 'observation_unavailable'
      };
      return facts;
    }
    try {
      const exact = await repo_operations.findExactDeployOperation({
        target_base,
        bead_id,
        merged_sha: head_sha
      });
      if (!exact || typeof exact.operation_id !== 'string') {
        facts.deployment = {
          state: 'absent',
          ...(exact?.code ? { reason: exact.code } : {})
        };
        return facts;
      }
      const evidence = await repo_operations.deploymentEvidence(
        exact.operation_id,
        { target_base, merged_sha: head_sha, link_bead_id: bead_id }
      );
      facts.deployment = {
        state:
          typeof evidence?.state === 'string' ? evidence.state : 'unobservable',
        operation_id:
          typeof evidence?.operation_id === 'string'
            ? evidence.operation_id
            : exact.operation_id,
        ...(typeof evidence?.covered_operation_id === 'string'
          ? { covered_operation_id: evidence.covered_operation_id }
          : {}),
        ...(evidence?.code ? { reason: evidence.code } : {})
      };
    } catch (err) {
      log(
        'quick_fix failure deploy observation failed for %s: %o',
        bead_id,
        err
      );
      facts.deployment = {
        state: 'unobservable',
        reason: 'observation_failed'
      };
    }
    return facts;
  }

  /**
   * Close with confirming readback. A write that returned before readback
   * failure may have landed, so its caller restores `resolved` on failure.
   *
   * @param {string} bead_id
   * @param {string|null} head_sha
   * @param {QuickfixLandingInput} input
   * @returns {Promise<{ ok: boolean, wrote: boolean }|null>}
   */
  async function closeBead(bead_id, head_sha, input) {
    let wrote = false;
    try {
      // The dependency read in closeAfterLanding can outlive a window claim.
      let blocked = false;
      /** @param {() => Promise<void>} write */
      const guarded = async (write) => {
        if (
          (input.before_effect && !(await input.before_effect())) ||
          input.observe_current?.() === false
        ) {
          blocked = true;
          return;
        }
        await write();
      };
      const bd = deps.bd;
      const closeForced = bd.closeForced?.bind(bd);
      await closeAfterLanding(
        {
          listDeps: bd.listDeps?.bind(bd),
          setStatus: (id, status) => guarded(() => bd.setStatus(id, status)),
          closeForced: closeForced
            ? (id, reason) => guarded(() => closeForced(id, reason))
            : undefined
        },
        bead_id,
        'landed',
        head_sha
      );
      if (blocked) {
        return null;
      }
      wrote = true;
      return { ok: (await deps.bd.readStatus(bead_id)) === 'closed', wrote };
    } catch (err) {
      log('quick_fix bd close failed for %s: %o', bead_id, err);
      if (input.before_effect) {
        // A lost reply can follow a successful close. Leave parent_close
        // intact until a read can distinguish it from a refused write.
        try {
          if ((await deps.bd.readStatus(bead_id)) === 'closed') {
            return { ok: true, wrote: true };
          }
        } catch {
          return null;
        }
      }
      return { ok: false, wrote };
    }
  }

  /** @param {string} bead_id */
  async function restoreResolved(bead_id) {
    // Restoration repairs a failed close; it is not a terminal success.
    try {
      await deps.bd.setStatus(bead_id, 'resolved');
      return (await deps.bd.readStatus(bead_id)) === 'resolved';
    } catch (err) {
      log('quick_fix bd resolved restore failed for %s: %o', bead_id, err);
      return false;
    }
  }

  /**
   * Settle a contract no-change close: the worktree, cut from base and holding
   * no unique commit or working delta, is the only residue. Removal is
   * fail-closed by construction — anything that would be lost stays, and the
   * attempt records that instead of forcing.
   *
   * @param {QuickfixLandingInput} input
   * @param {Attempt|undefined} delivered_attempt
   * @param {'refuted'|'no_delta'} kind
   * @param {LandingExtra} [extra] - What every record of this attempt carries
   * (a backup receipt restored from an earlier run, UI-w2ou §3.4).
   * @param {boolean} [self_improvement_auto] - The bead's tier is `auto`, so
   * the notice says so.
   * @param {string|null} [hygiene_close_reason] - The `close_reason` of a
   * hygiene Bead, handed to the notifier so it can keep an idle close quiet;
   * `null` for every other bead.
   * @returns {Promise<QuickfixLandingResult>}
   */
  async function settleNoChangeClose(
    input,
    delivered_attempt,
    kind,
    extra = null,
    self_improvement_auto = false,
    hygiene_close_reason = null
  ) {
    const { attempt_id, bead_id, target_base } = input;
    const fetched = await fetchBase(target_base);
    if (!fetched.ok) {
      return fail(
        input,
        'containment_unobservable',
        'no_change_close',
        null,
        extra
      );
    }
    let residue;
    try {
      residue = await cleanupBranch(bead_id, fetched.sha, input);
      if (!residue) {
        return { ok: true, pending: true };
      }
    } catch (err) {
      log(
        'quick_fix no-change residue removal failed for %s: %o',
        bead_id,
        err
      );
      return fail(
        input,
        'worktree_remove_failed',
        'no_change_close',
        null,
        extra
      );
    }
    recordCleanupBackup(attempt_id, residue);
    if (!residue.ok) {
      log(
        'quick_fix no-change residue preserved for %s: %s',
        bead_id,
        residue.reason
      );
      return fail(
        input,
        residue.reason,
        'no_change_close',
        null,
        residue.detail
          ? { ...(extra || {}), cleanup_detail: residue.detail }
          : extra
      );
    }
    const done_extra = residue.backup
      ? { ...(extra || {}), cleanup_backup: residue.backup }
      : extra;
    if (
      input.ended_attempt &&
      ((input.before_effect && !(await input.before_effect())) ||
        input.observe_current?.() === false)
    ) {
      return { ok: true, pending: true };
    }
    const moved = deps.store.moveToDone(workspace, {
      bead_id,
      attempt_id,
      ...(delivered_attempt ? { delivered_attempt } : {}),
      patch: {
        status: 'done',
        finished_at: now(),
        done_kind: kind,
        quickfix_landing: landingRecord(
          { cursor: 'no_change_close', head_sha: null, reason: null },
          done_extra
        )
      }
    });
    if (input.ended_attempt && !moved.ok) {
      return { ok: true, pending: true };
    }
    notifyChanged(workspace);
    const close_kind = kind === 'no_delta' ? 'no-delta' : 'refuted';
    await announceLanded({
      bead_id,
      close_kind,
      ...(self_improvement_auto
        ? { self_improvement: { changed: false } }
        : {}),
      ...(hygiene_close_reason === null
        ? {}
        : { hygiene: true, close_reason: hygiene_close_reason })
    });
    return { ok: true };
  }

  /**
   * The durable landing cursor participates in resume judgment. A recorded
   * cleanup/close step can outlive its worktree, while the receipt must still
   * bind to the cursor's exact reviewed SHA. Only an unrecorded close is a
   * `premature_close`.
   *
   * `post_merge_jobs` joins that binding (UI-1eag §3.1): the step's merge SHA
   * is the landed head, so a resume runs the jobs of the head the cursor
   * recorded, and a receipt that moved since stops on `head_mismatch` before
   * any job runs.
   *
   * `job_retry` is a person's authority to re-run what a recorded failure
   * stopped on, read only for the step that failure was recorded at — the
   * same boundaries the PR cleanup draws on its `resume_step`. At
   * `post_merge_jobs` it re-runs an outcome-unknown job; at `repo_operations`
   * it lets the coordinator record one `retry_of` successor of a failed
   * deploy tip (UI-btsr §3.2) instead of adopting the failure. Every other
   * pass ignores it. A pass without it that resumes a `repo_operations`
   * failure is the automatic recheck of a `condition_wait` tip
   * (dotfiles-rnyd9): the coordinator alone decides whether its time came,
   * and the same pending record follows when it records a successor.
   *
   * @param {QuickfixLandingInput} input
   * @returns {Promise<QuickfixLandingResult>}
   */
  async function settle(input) {
    const { attempt_id, bead_id, target_base } = input;
    const pending = {
      ok: /** @type {const} */ (true),
      pending: /** @type {const} */ (true)
    };
    if (
      (input.before_effect && !(await input.before_effect())) ||
      input.observe_current?.() === false
    ) {
      return pending;
    }
    const snapshot = /** @type {any} */ (deps.store.snapshot(workspace));
    /** @type {Attempt|undefined} */
    const live = snapshot.attempts?.[attempt_id];
    const delivered_attempt = live ? undefined : input.ended_attempt;
    const attempt = live ?? delivered_attempt;
    const durable_landing = attempt?.quickfix_landing;
    const saved_wait = durable_landing?.deploy_wait;
    const saved_deploy_cursor = durable_landing?.cursor === 'repo_operations';
    /** @type {BoundPosition['cursor']|null} */
    const durable_cursor =
      durable_landing?.cursor && HEAD_BOUND_CURSORS.has(durable_landing.cursor)
        ? /** @type {BoundPosition['cursor']} */ (durable_landing.cursor)
        : null;
    const resumes_failure =
      typeof durable_landing?.reason === 'string' &&
      durable_landing.reason.length > 0;
    const job_retry =
      input.job_retry === true &&
      resumes_failure &&
      durable_cursor === 'post_merge_jobs';
    // Any pass resuming a failure recorded at the deploy step may see the
    // coordinator record one `retry_of` successor: a person's retry always
    // (UI-btsr §3.2), and the automatic recheck of a `condition_wait` tip
    // whose time came (dotfiles-rnyd9), which the coordinator alone judges.
    const resumes_deploy_failure = resumes_failure && saved_deploy_cursor;
    const old_pending =
      resumes_deploy_failure &&
      durable_landing?.reason === 'repo_operation_pending' &&
      (!durable_landing.failed_step ||
        durable_landing.failed_step === 'repo_operations');
    const missing_deploy_proof =
      resumes_deploy_failure &&
      [
        'repo_operation_missing',
        'repo_operation_subject_not_contained'
      ].includes(durable_landing.reason ?? '');
    const deploy_retry =
      input.job_retry === true && resumes_deploy_failure && !old_pending;
    const adopted =
      attempt?.late_delivery?.state === 'adopted' &&
      attempt.late_delivery.kind === 'push' &&
      !!input.confirmed_push;
    const durable_head_sha =
      typeof durable_landing?.head_sha === 'string'
        ? durable_landing.head_sha
        : adopted
          ? (input.confirmed_push?.sha ?? null)
          : null;
    const observe_admission = adopted && !durable_cursor && !resumes_failure;
    const recorded_deploy =
      (saved_deploy_cursor || observe_admission) &&
      !saved_wait &&
      durable_head_sha !== null
        ? repo_operations?.findDeployForSubject?.(
            { bead_id, target_base, merged_sha: durable_head_sha },
            true
          )
        : null;
    const bind_deploy =
      saved_deploy_cursor &&
      (durable_landing.deploy_submitting === true ||
        Boolean(
          saved_wait || recorded_deploy || durable_landing.deploy_operation_id
        ) ||
        durable_landing.reason === 'condition_wait' ||
        missing_deploy_proof);
    const binding_cursor =
      durable_cursor ?? (bind_deploy ? 'repo_operations' : null);
    // The binding outlives this pass whatever it stops on: every record below
    // at a step that is not itself head-bound stores this cursor and head
    // (see storedPosition). A bound cursor without a well-formed head is not a
    // binding; it stops on `head_mismatch` as before.
    /** @type {BoundPosition|null} */
    let bound =
      binding_cursor !== null &&
      durable_head_sha !== null &&
      /^[0-9a-f]{40}$/i.test(durable_head_sha)
        ? { cursor: binding_cursor, head_sha: durable_head_sha }
        : null;
    // Fields every later landing record must carry, read at each write — a
    // step that rewrites `quickfix_landing` whole would otherwise erase them.
    // A backup an earlier run of this settlement recorded comes back first
    // (UI-w2ou §3.4): a rerun whose worktree is already gone gets no new
    // receipt from the manager and must not lose the old one. A failed
    // cleanup's own receipt is the newer of the two when both are present.
    const durable_backup =
      cleanupBackupReceipt(durable_landing?.cleanup_detail?.backup) ||
      cleanupBackupReceipt(durable_landing?.cleanup_backup);
    /** @type {LandingExtra} */
    let landing_extra = {
      ...(durable_backup ? { cleanup_backup: durable_backup } : {}),
      ...(durable_landing?.resolved_by
        ? { resolved_by: durable_landing.resolved_by }
        : {})
    };
    if (
      attempt?.status === 'waiting' &&
      attempt.cause === 'landing_deploy_wait' &&
      resumes_failure
    ) {
      return {
        ok: false,
        reason: durable_landing.reason ?? 'repo_operation_failed',
        step: durable_landing.failed_step ?? durable_landing.cursor,
        incident: durable_landing.incident,
        detail: durable_landing.cleanup_detail
      };
    }
    const find_admitted =
      saved_deploy_cursor &&
      (old_pending ||
        missing_deploy_proof ||
        durable_landing.deploy_submitting === true ||
        !resumes_failure);
    const admitted_id =
      saved_wait?.operation_id ??
      (find_admitted || observe_admission ? recorded_deploy : null);
    if (adopted && durable_landing?.deploy_submitting && !admitted_id) {
      return { ok: false, reason: 'deploy_unknown', step: null };
    }
    if (
      (!admitted_id &&
        (old_pending ||
          missing_deploy_proof ||
          attempt?.cause === 'landing_deploy_wait' ||
          (durable_landing?.deploy_submitting &&
            attempt?.status === 'failed'))) ||
      ((admitted_id || saved_wait) &&
        (durable_head_sha === null ||
          !/^[0-9a-f]{40}$/i.test(durable_head_sha)))
    ) {
      return fail(
        input,
        'repo_operation_missing',
        'repo_operations',
        durable_head_sha,
        landing_extra,
        bound
      );
    }
    const skipped = !!(
      attempt &&
      saved_wait &&
      hasSkippedDeployment(
        attempt,
        snapshot.repo_operations?.[saved_wait.operation_id],
        workspace,
        repo
      )
    );
    if (admitted_id && durable_head_sha !== null) {
      if (
        skipped &&
        saved_wait &&
        durable_landing &&
        attempt_id === saved_wait.attempt_id &&
        bead_id === saved_wait.bead_id &&
        target_base === saved_wait.target_base
      ) {
        landing_extra.deploy_wait = saved_wait;
        landing_extra.deploy_skip_request_id =
          durable_landing.deploy_skip_request_id;
        bound = {
          cursor: durable_cursor ?? 'post_merge_jobs',
          head_sha: durable_head_sha
        };
      } else if (
        saved_wait?.state === 'succeeded' &&
        !durable_landing?.deploy_skip_request_id
      ) {
        if (
          saved_wait.repo !== repo ||
          saved_wait.attempt_id !== attempt_id ||
          saved_wait.bead_id !== bead_id ||
          saved_wait.target_base !== target_base ||
          saved_wait.merged_sha !== durable_head_sha
        ) {
          return fail(
            input,
            'repo_operation_subject_not_contained',
            'repo_operations',
            durable_head_sha,
            { ...landing_extra, deploy_wait: saved_wait },
            bound
          );
        }
        landing_extra.deploy_wait = saved_wait;
      } else {
        const observed = await readDeployWait(
          input,
          durable_head_sha,
          admitted_id,
          saved_wait
        );
        if (input.observe_current?.() === false) {
          return { ok: true, pending: true };
        }
        if (!observed.wait) {
          return fail(
            input,
            observed.code || 'repo_operation_failed',
            'repo_operations',
            durable_head_sha,
            observed.failed_run
              ? { ...landing_extra, deploy_operation_id: observed.failed_run }
              : saved_wait
                ? { ...landing_extra, deploy_wait: saved_wait }
                : landing_extra,
            bound
          );
        }
        saveDeployWait(input, observed.wait, landing_extra, attempt);
        if (observed.wait.state !== 'succeeded') {
          return { ok: true, pending: true };
        }
        landing_extra.deploy_wait = observed.wait;
        bound = {
          cursor: 'post_merge_jobs',
          head_sha: observed.wait.merged_sha
        };
      }
    }
    const resumed_deploy =
      !!landing_extra.deploy_skip_request_id ||
      landing_extra.deploy_wait?.state === 'succeeded';
    const reached_jobs =
      resumed_deploy ||
      !!(input.ended_attempt && input.confirmed_push && durable_cursor);
    const cleanup_done = reached_jobs && durable_cursor === 'parent_close';
    const jobs_done =
      cleanup_done || (reached_jobs && durable_cursor === 'branch_cleanup');
    // One `bd show` supplies status and close_reason from the same moment, so
    // the no-change judgment below cannot straddle a status change.
    /** @type {Record<string, any>} */
    let issue;
    try {
      issue = await deps.bd.readIssue(bead_id);
    } catch (err) {
      log('quick_fix status readback failed for %s: %o', bead_id, err);
      // An unreadable bead says nothing about the landing; naming the read is
      // what lets the classifier treat it as the environment failure it is.
      return fail(input, 'bd_read_failed', null, null, landing_extra, bound);
    }
    const status = typeof issue.status === 'string' ? issue.status : null;
    if (
      skipped &&
      ((status !== 'resolved' &&
        !(status === 'closed' && durable_cursor === 'parent_close')) ||
        issue.metadata?.shared_spec ||
        issue.metadata?.shared_result ||
        issue.metadata?.foreign_repo)
    ) {
      return fail(
        input,
        'repo_operation_subject_not_contained',
        null,
        durable_head_sha,
        landing_extra,
        bound
      );
    }
    const self_improvement_auto = isSelfImprovementAuto(issue);
    // A restart between closing the issue and moving its row finds both done
    // by this very landing.
    const closed_here =
      !!input.ended_attempt &&
      durable_cursor === 'parent_close' &&
      durable_head_sha?.toLowerCase() === input.confirmed_push?.sha;
    if (input.confirmed_push && status === 'closed' && !closed_here) {
      return fail(
        input,
        'head_mismatch',
        null,
        input.confirmed_push.sha,
        landing_extra,
        bound
      );
    }
    if (
      status === 'closed' &&
      durable_cursor === 'parent_close' &&
      durable_head_sha !== null &&
      /^[0-9a-f]{40}$/i.test(durable_head_sha)
    ) {
      if (
        (input.before_effect && !(await input.before_effect())) ||
        input.observe_current?.() === false
      ) {
        return pending;
      }
      const moved = deps.store.moveToDone(workspace, {
        bead_id,
        attempt_id,
        ...(delivered_attempt ? { delivered_attempt } : {}),
        patch: {
          status: 'done',
          ...(resumed_deploy ? { cause: null } : {}),
          finished_at: now(),
          quickfix_landing: landingRecord(
            {
              cursor: 'parent_close',
              head_sha: durable_head_sha,
              reason: null
            },
            landing_extra
          )
        }
      });
      if (input.ended_attempt && !moved.ok) {
        return pending;
      }
      if (resumed_deploy) {
        assertLandingSaved(moved);
      }
      notifyChanged(workspace);
      // The execution that wrote parent_close already announced the landing;
      // a restart only resumes the durable record and must not duplicate it.
      return { ok: true };
    }
    if (status === 'closed') {
      const no_change_kind = noChangeCloseKind(issue.close_reason);
      if (
        no_change_kind === null ||
        (input.before_effect && !input.ended_attempt)
      ) {
        return fail(input, 'premature_close', null, null, landing_extra, bound);
      }
      if (
        input.ended_attempt &&
        ((input.before_effect && !(await input.before_effect())) ||
          input.observe_current?.() === false)
      ) {
        return pending;
      }
      return settleNoChangeClose(
        input,
        delivered_attempt,
        no_change_kind,
        landing_extra,
        self_improvement_auto,
        isHygieneBead(issue) ? issue.close_reason : null
      );
    }

    /** @type {string|null} */
    let receipt_head_sha = null;
    if (status !== 'resolved') {
      if (adopted) {
        return pending;
      }
      // §5.2–§5.3: the session did not write `resolved`. That is not a verdict
      // about the work — it is a missing self-report, and the attempt's own
      // push record plus the review receipt answer the question the report was
      // standing in for.
      if (input.confirmed_push?.target) {
        return fail(
          input,
          'delivery_unproven:push_log_absent',
          null,
          input.confirmed_push.sha,
          landing_extra,
          bound
        );
      }
      const proven = await proveDelivery({
        attempt_id,
        bead_id,
        target_base,
        expected_sha:
          input.confirmed_push?.sha ??
          (input.before_effect ? (durable_head_sha ?? undefined) : undefined),
        before_effect: input.before_effect
      });
      if (!proven) {
        return pending;
      }
      if (!proven.ok) {
        return fail(input, proven.reason, null, null, landing_extra, bound);
      }
      receipt_head_sha = proven.receipt_sha;
      landing_extra = {
        ...(landing_extra || {}),
        resolved_by: 'worker:evidence'
      };
      deps.store.updateAttempt(workspace, {
        attempt_id,
        patch: {
          quickfix_landing: landingRecord(
            {
              ...storedPosition(null, receipt_head_sha, bound),
              reason: null
            },
            landing_extra
          )
        }
      });
      notifyChanged(workspace);
    } else {
      const receipt = await readReceipt(bead_id);
      if (!receipt.ok) {
        // The ordinary path keeps ONE receipt reason: on a bead the session
        // itself resolved, an absent receipt and a malformed one are the same
        // contract failure, and splitting them now would rename a token the
        // failure vocabulary already carries. A read OUTAGE is not one of the
        // two — it keeps `bd_read_failed` so the resume judgment reads it as
        // environmental (§3.1.1).
        return fail(
          input,
          receipt.reason === 'bd_read_failed'
            ? 'bd_read_failed'
            : 'invalid_impl_review',
          null,
          null,
          landing_extra,
          bound
        );
      }
      receipt_head_sha = receipt.sha;
    }
    const checks_recorded_head = binding_cursor !== null || resumed_deploy;
    const head_sha = checks_recorded_head ? durable_head_sha : receipt_head_sha;

    if (
      head_sha === null ||
      !/^[0-9a-f]{40}$/i.test(head_sha) ||
      (checks_recorded_head && receipt_head_sha !== head_sha) ||
      (input.confirmed_push &&
        head_sha.toLowerCase() !== input.confirmed_push.sha)
    ) {
      return fail(input, 'head_mismatch', null, head_sha, landing_extra, bound);
    }

    // The landed head is the receipt-bound SHA, not the owned worktree's HEAD:
    // `land-quick-fix.py` pushes a detached candidate and never commits in
    // that worktree, so its HEAD stays at the dispatch base (UI-fiei). The
    // proof that the reviewed bytes landed is base containment below.

    if (!resumed_deploy && !resumes_deploy_failure && !find_admitted) {
      markStep(attempt_id, 'base_containment', head_sha, landing_extra, bound);
    }
    const foreign_read = await readForeignLanding(bead_id);
    if (!foreign_read.ok) {
      return fail(
        input,
        foreign_read.reason,
        'base_containment',
        head_sha,
        landing_extra,
        bound
      );
    }
    const foreign = foreign_read.foreign;
    if (resumed_deploy && foreign) {
      return fail(
        input,
        'repo_operation_subject_not_contained',
        'repo_operations',
        head_sha,
        landing_extra,
        bound
      );
    }
    if (
      input.confirmed_push &&
      !sameDeliveryTarget(input.confirmed_push.target, foreign)
    ) {
      return fail(
        input,
        'head_mismatch',
        'base_containment',
        head_sha,
        landing_extra,
        bound
      );
    }
    // The rig base is always fetched: it is the discard judgment for the rig
    // worktree below. For a foreign landing the containment question is asked
    // in the pinned checkout instead, because the landed SHA does not exist in
    // the rig at all (UI-jf33).
    const fetched = await fetchBase(target_base);
    if (!fetched.ok) {
      return fail(
        input,
        'containment_unobservable',
        'base_containment',
        head_sha,
        landing_extra,
        bound
      );
    }
    /** @type {string} */
    let containment_cwd = repo;
    /** @type {string} */
    let containment_tip = fetched.sha;
    if (foreign) {
      const remote = await resolveForeignRemote(foreign);
      if (!remote.ok) {
        return fail(
          input,
          remote.reason,
          'base_containment',
          head_sha,
          landing_extra,
          bound
        );
      }
      const foreign_fetched = await fetchForeignBase(foreign, remote.remote);
      if (!foreign_fetched.ok) {
        return fail(
          input,
          'containment_unobservable',
          'base_containment',
          head_sha,
          landing_extra,
          bound
        );
      }
      containment_cwd = foreign.path;
      containment_tip = foreign_fetched.sha;
    }
    let containment;
    try {
      containment = await deps.gitRun(
        ['merge-base', '--is-ancestor', head_sha, containment_tip],
        { cwd: containment_cwd }
      );
    } catch (err) {
      log('quick_fix containment check failed for %s: %o', bead_id, err);
      return fail(
        input,
        'containment_unobservable',
        'base_containment',
        head_sha,
        landing_extra,
        bound
      );
    }
    if (containment.code === 1) {
      return fail(
        input,
        'push_not_contained',
        'base_containment',
        head_sha,
        landing_extra,
        bound
      );
    }
    if (containment.code !== 0) {
      return fail(
        input,
        'containment_unobservable',
        'base_containment',
        head_sha,
        landing_extra,
        bound
      );
    }

    // Only the existing receipt and remote containment prove delivery.
    // A recovered turn may still need that observation after a lost reply.
    if (
      adopted &&
      ((input.before_effect && !(await input.before_effect())) ||
        input.observe_current?.() === false)
    ) {
      return pending;
    }
    if (!foreign) {
      await observeQuickFixTurn(attempt_id, head_sha, target_base).catch(() =>
        log('quick_fix landing turn observation unavailable')
      );
    }

    if (foreign) {
      markStep(attempt_id, 'repo_operations', head_sha, landing_extra, bound);
      const declared = await foreignDeclaresDeploy(foreign, head_sha);
      if (!declared.ok) {
        return fail(
          input,
          'repo_ops_config_invalid',
          'repo_operations',
          head_sha,
          landing_extra,
          bound
        );
      }
      if (declared.declared) {
        return fail(
          input,
          'foreign_deploy_unsupported',
          'repo_operations',
          head_sha,
          landing_extra,
          bound
        );
      }
    } else if (repo_operations && !reached_jobs) {
      if (!resumes_deploy_failure) {
        markStep(attempt_id, 'repo_operations', head_sha, landing_extra, bound);
      }
      let config;
      try {
        config = await repo_operations.hasConfig(head_sha, {
          current_target_base: true
        });
      } catch (err) {
        log('quick_fix repo config read failed for %s: %o', bead_id, err);
        return fail(
          input,
          'repo_ops_config_invalid',
          'repo_operations',
          head_sha,
          landing_extra,
          bound
        );
      }
      if (!config.ok) {
        return fail(
          input,
          config.code || 'repo_ops_config_invalid',
          'repo_operations',
          head_sha,
          landing_extra,
          bound
        );
      }
      if (config.present) {
        if (
          (input.before_effect && !(await input.before_effect())) ||
          input.observe_current?.() === false
        ) {
          return pending;
        }

        if (bound === null || bound.cursor === 'repo_operations') {
          assertLandingSaved(
            deps.store.updateAttempt(workspace, {
              attempt_id,
              patch: {
                quickfix_landing: {
                  ...landing_extra,
                  cursor: 'repo_operations',
                  head_sha,
                  reason: null,
                  ...(resumes_deploy_failure ? durable_landing : {}),
                  deploy_submitting: true
                }
              }
            })
          );
        }
        let deployed;
        try {
          deployed = await repo_operations.ensureDeploy({
            target_base,
            // Only the reviewed SHA is authorized for automatic deployment in
            // this attempt. Later unreviewed base commits are excluded; an
            // already-deployed descendant is covered by the coordinator's
            // existing descendant_success_covers_ancestor_rows monotonicity.
            target_sha: head_sha,
            subjects: [{ bead_id, merged_sha: head_sha }],
            enqueue_only: true,
            ...(input.automatic_retry ? { automatic_retry: true } : {}),
            ...(deploy_retry ? { retry_authorized: true } : {})
          });
        } catch (err) {
          if (adopted) {
            // Keep deploy_submitting intact until the coordinator can be read.
            return pending;
          }
          log('quick_fix deploy start failed for %s: %o', bead_id, err);
          return fail(
            input,
            'repo_operation_failed',
            'repo_operations',
            head_sha,
            landing_extra,
            bound
          );
        }
        if (!deployed.ok) {
          // A pre-spawn failure settles its prerecorded run and names it; that
          // run is this row's handoff target like a script failure (UI-1fss
          // §4.1-4.2), and the reader re-checks that it is a failed tip.
          const failed_run = /** @type {{ operation_id?: unknown }} */ (
            deployed
          ).operation_id;
          return fail(
            input,
            deployed.code || 'repo_operation_failed',
            'repo_operations',
            head_sha,
            typeof failed_run === 'string'
              ? { ...landing_extra, deploy_operation_id: failed_run }
              : landing_extra,
            bound
          );
        }
        if (
          !deployed.inert &&
          (typeof deployed.operation_id !== 'string' || !deployed.operation_id)
        ) {
          return fail(
            input,
            'repo_operation_missing',
            'repo_operations',
            head_sha,
            landing_extra,
            bound
          );
        }
        if (!deployed.inert) {
          const observed = await readDeployWait(
            input,
            head_sha,
            deployed.operation_id,
            undefined
          );
          if (input.observe_current?.() === false) {
            return pending;
          }
          if (!observed.wait) {
            return fail(
              input,
              observed.code || 'repo_operation_failed',
              'repo_operations',
              head_sha,
              typeof observed.failed_run === 'string'
                ? {
                    ...landing_extra,
                    deploy_operation_id: observed.failed_run
                  }
                : landing_extra,
              bound
            );
          }
          saveDeployWait(input, observed.wait, landing_extra, attempt);
          if (observed.wait.state === 'queued') {
            void wakeDeploy(observed.wait.operation_id);
          }
          if (observed.wait.state !== 'succeeded') {
            return { ok: true, pending: true };
          }
          landing_extra.deploy_wait = observed.wait;
          bound = {
            cursor: 'post_merge_jobs',
            head_sha: observed.wait.merged_sha
          };
        }
      }
    }

    // A foreign landing never runs jobs: the rig Worker owns neither the
    // target's deploy worktree nor its ledger (UI-1eag §3.1, UI-k467 §3.6).
    if (
      (input.before_effect && !(await input.before_effect())) ||
      input.observe_current?.() === false
    ) {
      return pending;
    }
    if (!foreign && !jobs_done) {
      if (
        (!skipped && !input.before_effect) ||
        durable_cursor !== 'post_merge_jobs' ||
        resumes_failure
      ) {
        markStep(attempt_id, 'post_merge_jobs', head_sha, landing_extra, bound);
      }
      // The next deployment can already own the execution slot. No job was
      // admitted on a busy refusal. Leave the same wait for the next pass.
      const observe_job =
        adopted ||
        ((skipped || !!input.before_effect) && attempt?.status === 'waiting');
      // The job step's merge SHA is the receipt-bound landed head — the same
      // SHA the deploy above was asked for. It is never written to the row.
      let jobs;
      try {
        jobs = await jobsFor(input.before_effect).run({
          bead_id,
          merge_sha: head_sha,
          job_retry,
          resolveTargetBase: async () => ({
            ok: /** @type {const} */ (true),
            base: target_base
          }),
          // The landing record has no log field; a failing run's log stays on
          // its own repo operation record, whose id is this failure's incident
          // so the job's failure line and the landing's are one 경위 line.
          onFailure: (reason, evidence) =>
            observe_job && reason === 'repo_operation_busy'
              ? pending
              : fail(
                  input,
                  reason,
                  'post_merge_jobs',
                  head_sha,
                  typeof evidence.operation_id === 'string' &&
                    evidence.operation_id.length > 0
                    ? {
                        ...(landing_extra || {}),
                        incident: evidence.operation_id
                      }
                    : landing_extra,
                  bound
                ),
          // The job ledger owns its existing pending and retry rules.
          onPending: () =>
            observe_job
              ? pending
              : fail(
                  input,
                  'repo_operation_pending',
                  'post_merge_jobs',
                  head_sha,
                  landing_extra,
                  bound
                )
        });
      } catch (err) {
        if (!landing_extra?.deploy_wait) {
          throw err;
        }
        log('quick_fix post-merge jobs threw for %s: %o', bead_id, err);
        return fail(
          input,
          'post_merge_job_failed',
          'post_merge_jobs',
          head_sha,
          landing_extra,
          bound
        );
      }
      if (jobs !== null) {
        return jobs;
      }
    }

    if (!cleanup_done) {
      if (input.observe_current?.() === false) {
        return pending;
      }
      if (!jobs_done || resumes_failure) {
        markStep(attempt_id, 'branch_cleanup', head_sha, landing_extra, bound);
      }
      const cleaned = await cleanupBranch(
        bead_id,
        fetched.sha,
        input,
        adopted && durable_cursor === 'branch_cleanup'
      );
      if (!cleaned) {
        return pending;
      }
      recordCleanupBackup(attempt_id, cleaned);
      if (!cleaned.ok) {
        return fail(
          input,
          cleaned.reason,
          'branch_cleanup',
          head_sha,
          cleaned.detail
            ? { ...(landing_extra || {}), cleanup_detail: cleaned.detail }
            : landing_extra,
          bound
        );
      }
      if (cleaned.backup) {
        landing_extra = {
          ...(landing_extra || {}),
          cleanup_backup: cleaned.backup
        };
      }
    }

    if (!cleanup_done || resumes_failure) {
      // A completed removal is a fact even when a window becomes busy
      // during it. Only advance the original, still-bound wait.
      if (input.observe_current?.() === false) {
        const latest = /** @type {any} */ (deps.store.snapshot(workspace))
          .attempts?.[attempt_id];
        if (
          input.before_effect &&
          latest?.status === 'waiting' &&
          latest.bead_id === bead_id &&
          latest.quickfix_landing?.cursor === 'branch_cleanup' &&
          latest.quickfix_landing.head_sha === head_sha &&
          latest.quickfix_landing.deploy_wait?.operation_id ===
            saved_wait?.operation_id
        ) {
          markStep(attempt_id, 'parent_close', head_sha, landing_extra, bound);
        }
        return pending;
      }
      markStep(attempt_id, 'parent_close', head_sha, landing_extra, bound);
    }
    const closed = await closeBead(bead_id, head_sha, input);
    if (!closed) {
      return pending;
    }
    if (!closed.ok) {
      if (closed.wrote && !input.before_effect) {
        await restoreResolved(bead_id);
      }
      return fail(
        input,
        'bd_close_failed',
        'parent_close',
        head_sha,
        landing_extra,
        bound
      );
    }

    if (
      (input.before_effect && !(await input.before_effect())) ||
      input.observe_current?.() === false
    ) {
      return pending;
    }
    const moved = deps.store.moveToDone(workspace, {
      bead_id,
      attempt_id,
      ...(delivered_attempt ? { delivered_attempt } : {}),
      patch: {
        status: 'done',
        ...(landing_extra?.deploy_wait ? { cause: null } : {}),
        finished_at: now(),
        quickfix_landing: landingRecord(
          { cursor: 'parent_close', head_sha, reason: null },
          landing_extra
        )
      }
    });
    if (input.ended_attempt && !moved.ok) {
      return pending;
    }
    if (landing_extra?.deploy_wait) {
      assertLandingSaved(moved);
    }
    notifyChanged(workspace);
    await announceLanded(
      self_improvement_auto
        ? {
            bead_id,
            head_sha,
            self_improvement: await selfImprovementFacts(
              attempt_id,
              target_base,
              foreign
            )
          }
        : { bead_id, head_sha }
    );
    // A foreign landing moved another repository's base, not this checkout's.
    if (!foreign) {
      await syncLocalBase(attempt_id, bead_id, target_base, head_sha);
    }
    return { ok: true };
  }

  /**
   * A strict log read distinguishes a missing file from an unreadable file.
   * Only the former can use the original session and publication history.
   *
   * @param {Attempt} attempt
   * @param {Record<string,any>} metadata
   * @returns {Promise<import('./hub-delivery.js').ConfirmedPush|{reason:string}>}
   */
  async function observeLateDelivery(attempt, metadata) {
    const {
      attempt_id,
      bead_id,
      target_base,
      base_oid,
      hub_initial_delivery: initial
    } = attempt;
    const sha = reviewSha(metadata.impl_review);
    const pins = judgeForeignPinShape(metadata);
    if (
      !target_base ||
      attempt.repo !== repo ||
      !attempt.quickfix_lane ||
      metadata.route !== 'quick_fix' ||
      metadata.pr_url ||
      !pins.ok ||
      !sameDeliveryTarget(initial?.target, pins.foreign)
    ) {
      return { reason: 'target_mismatch' };
    }
    if (!sha) {
      return { reason: 'review_missing' };
    }
    if (sha === initial?.receipt_sha || sha === base_oid) {
      return { reason: 'previous_result' };
    }
    let read;
    if (!pins.foreign) {
      try {
        read = deps.readPushLog?.({ attempt_id, strict: true });
      } catch {
        return { reason: 'push_unknown' };
      }
      if (!read || (!read.ok && read.reason !== 'absent')) {
        return { reason: 'push_unknown' };
      }
    }
    try {
      if (pins.foreign || read?.ok) {
        if (read?.ok) {
          const push = read.entries
            .filter((entry) => entry.remote_ref === 'refs/heads/' + target_base)
            .at(-1);
          if (
            !push ||
            push.local_oid !== sha ||
            push.remote_oid === sha ||
            push.exempt
          ) {
            return { reason: 'push_mismatch' };
          }
          if (
            typeof push.remote_oid !== 'string' ||
            !/^[a-f0-9]{40}$/i.test(push.remote_oid)
          ) {
            return { reason: 'push_unknown' };
          }
        }
        const observed = await observeDelivery({
          attempt_id,
          bead_id,
          target_base,
          strict: true,
          late_sha: sha,
          initial_delivery: initial,
          started_at: attempt.started_at,
          expected_target: pins.foreign
        });
        if (observed !== sha) {
          return { reason: observed ? 'push_mismatch' : 'not_contained' };
        }
      } else {
        const baseline = attempt.receipt_baseline;
        const owner = parseSessionRef(metadata.session_ref).at(-1);
        if (
          !attempt.session_id ||
          !owner ||
          owner.session_id !== attempt.session_id ||
          owner.provider !== attempt.runner ||
          owner.index !== metadata.session_ref.split('; ').length - 1
        ) {
          return { reason: 'session_mismatch' };
        }
        if (
          !initial ||
          !Object.hasOwn(initial, 'receipt_sha') ||
          (initial.receipt_sha !== null &&
            !/^[a-f0-9]{40}$/.test(initial.receipt_sha)) ||
          initial.target !== null ||
          !base_oid ||
          !baseline ||
          !Object.hasOwn(baseline, 'exec_receipt') ||
          baseline.exec_receipt === metadata.exec_receipt ||
          recordedLandingCommits(metadata.exec_receipt, null)?.at(-1) !== sha
        ) {
          return { reason: 'receipt_mismatch' };
        }
        if (
          !threadCommit(attempt, metadata, {
            anchor: null,
            exec_receipt: baseline.exec_receipt
          })
        ) {
          return { reason: 'history_mismatch' };
        }
        const tip = await remoteRef(
          deps.gitRun,
          repo,
          'origin',
          'refs/heads/' + target_base
        );
        if (!tip) {
          return { reason: 'remote_unknown' };
        }
        if (
          !tip.sha ||
          !(await remoteContains(
            deps.gitRun,
            repo,
            'origin',
            sha,
            tip.sha,
            true
          ))
        ) {
          return { reason: 'not_contained' };
        }
      }
      if (
        !pins.foreign &&
        base_oid &&
        (await remoteContains(deps.gitRun, repo, 'origin', sha, base_oid, true))
      ) {
        return { reason: 'previous_result' };
      }
      return { sha, target: pins.foreign };
    } catch {
      return { reason: 'remote_unknown' };
    }
  }

  /**
   * Check the actual remote without moving a ref or releasing the claim.
   * A pre-push hook alone also records pushes the remote subsequently rejected.
   *
   * @param {{ attempt_id: string, bead_id: string, target_base: string, strict?: boolean, late_sha?: string } & import('./hub-delivery.js').DeliveryContext} input
   */
  async function observeDelivery(input) {
    const pins = await readForeignLanding(input.bead_id);
    if (input.strict && !pins.ok && pins.reason === 'bd_read_failed') {
      throw new Error(pins.reason);
    }
    if (
      !pins.ok ||
      (input.expected_target !== undefined &&
        !sameDeliveryTarget(input.expected_target, pins.foreign)) ||
      (input.initial_delivery?.target &&
        !sameDeliveryTarget(input.initial_delivery.target, pins.foreign))
    ) {
      return null;
    }
    const receipt = await readReceipt(input.bead_id);
    if (!receipt.ok) {
      if (input.strict && receipt.reason === 'bd_read_failed') {
        throw new Error(receipt.reason);
      }
      return null;
    }
    const sha = receipt.sha.toLowerCase();
    if (pins.foreign) {
      const status = await deps.bd.readStatus(input.bead_id);
      if (status !== 'resolved') {
        if (status !== 'closed' || input.late_sha !== sha) {
          return null;
        }
        // The attempt passed into settlement predates closeBead. Only the
        // durable step of this adoption can authorize its final readback.
        const snapshot = /** @type {{attempts:Record<string,Attempt>}} */ (
          deps.store.snapshot(workspace)
        );
        const live = snapshot.attempts[input.attempt_id];
        if (
          live?.attempt_id !== input.attempt_id ||
          live.bead_id !== input.bead_id ||
          live.late_delivery?.state !== 'adopted' ||
          live.late_delivery.kind !== 'push' ||
          live.late_delivery.target !== sha ||
          live.quickfix_landing?.cursor !== 'parent_close' ||
          live.quickfix_landing.head_sha !== sha
        ) {
          return null;
        }
      }
      const published = await foreignPublication({
        gitRun: deps.gitRun,
        foreign: pins.foreign,
        initial: input.initial_delivery,
        started_at: input.started_at,
        branch: pins.foreign.base,
        sha,
        fresh: input.initial_delivery?.receipt_sha !== sha,
        quickfix: true,
        strict: input.strict
      });
      return published ? sha : null;
    }
    const read = deps.readPushLog?.({
      attempt_id: input.attempt_id,
      strict: input.strict
    });
    const ref = 'refs/heads/' + input.target_base;
    const push = read?.ok
      ? read.entries.filter((entry) => entry.remote_ref === ref).at(-1)
      : null;
    if (push?.local_oid !== sha || push.remote_oid === sha) {
      return null;
    }
    const tip = await remoteRef(deps.gitRun, repo, 'origin', ref);
    if (input.strict && !tip) {
      throw new Error('remote_ref_unconfirmed');
    }
    return tip?.sha &&
      (await remoteContains(
        deps.gitRun,
        repo,
        'origin',
        sha,
        tip.sha,
        input.strict
      ))
      ? sha
      : null;
  }
  return {
    settle,
    observeFailureFacts,
    observeDelivery,
    observeLateDelivery,
    deploymentEvidence: repo_operations?.deploymentEvidence
  };
}
