/**
 * Durable completion-intent coordinator kernel.
 *
 * This module decides the next owner/action from durable state. It does not
 * spawn sessions, create Beads, merge PRs, or run cleanup. Those effects stay
 * behind injected owners and must prerecord their operation in queue-store
 * before executing.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
// The one shared cause vocabulary (UI-8w4t §4): a dependency-free leaf both
// this comment and the client card read, so one failure never gets two
// sentences. `attach.js` already imports `app/utils` the same way.
import {
  FAILURE_SENTENCES,
  RECOVERY_WAIT_SENTENCES,
  SEAT_WAIT_EXPIRED
} from '../../app/utils/failure-sentences.js';
import {
  GITHUB_HEAD_UNREADABLE,
  GITHUB_UNREACHABLE,
  VERIFY_CANDIDATE_MOVED
} from '../../app/utils/github-wait.js';
import { runShell } from '../bd.js';
import { timingLadder } from '../timing-settings.js';
import { parseExecReceipt, parsePrNumber } from '../workflow-enrich.js';
import { peekWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
import { ADMISSION_RECEIPT_RE } from './admission.js';
import { isMetadataWaitVerdict } from './completion-wait-reason.js';
import { EXTERNAL_WAIT_KEY } from './external-wait/contract.js';
import { scriptSummary } from './failure-class.js';
import { commentHeading, logRow, summaryRow } from './failure-comment.js';
import {
  FOREIGN_HANDOFF_NEXT_ACTION,
  FOREIGN_HANDOFF_NOTIFY_LABEL,
  foreignHandoffCauseOf,
  foreignHandoffCauseWithin,
  foreignHandoffReason
} from './foreign-handoff.js';
import { FOREIGN_HANDOFF_CLASS } from './foreign-target.js';
import { GH_CALL_TIMEOUT_MS } from './gh.js';
import {
  failedPersonRerun,
  passedPersonRerun,
  personRanAgain
} from './halt-actions-rerun.js';
import { hubWindowPending } from './hub-attempt.js';
import { isPrHoldReason, prHoldOf } from './merge-gate.js';
import { VERIFY_REPAIR_CAP } from './merge-queue.js';
import {
  MOVED_CANDIDATE_LIMIT,
  RESOLUTION_REBASE_CAP,
  RESOLUTION_ROUND_CAP,
  endGithubHold,
  queuedGithubHold,
  resolutionLineage,
  resolutionWaitSettingMs,
  writeGithubHold
} from './merge-queue.js';
import {
  classifyOperationRecovery,
  confirmedFailureKey,
  failureReproduced,
  retriedAlone,
  retriedScriptFailureIn
} from './operation-recovery.js';
import {
  hasCurrentVerification,
  originalRepair,
  resolverHistory
} from './pr-resolution.js';
import {
  AUTO_REVERIFY_CANCELLED,
  COMPLETION_AUTO_RESOLUTION_PHASE,
  COMPLETION_RETRY_MAX,
  MERGE_RETRY_ROUND_MS,
  activeFollowupRecheck,
  completionHoldReturnState,
  completionReviewWaitReason,
  conflictConversationOwns,
  conflictRetryValid,
  exhaustedMergeRetry,
  followupRecheckPassed,
  heldForSeat,
  mergeOutcomeOpen,
  mergeTurnDeferred,
  reverifyAuthority,
  untouchedFollowup
} from './queue-store.js';
import { judgeQuickFixHandoff } from './quick-fix-handoff.js';
import { RECEIPT_HOLD_RESOLUTION } from './receipt-check.js';
import { conditionWaitPolicy } from './repo-operation-policy.js';
import { repoOpsDisplayFor } from './repo-ops-display.js';
import { resolveRepoOps } from './repo-ops-resolver.js';
import {
  cleanupConditionWait,
  cleanupFailureRetryClass,
  cleanupRetryParked,
  cleanupRetryWaitUntil,
  conditionWaitState,
  isCleanupResolutionFailure
} from './resolution-ladder.js';
import { verificationStop } from './verification-progress.js';
import { workRecoveryClassification } from './work-recovery-policy.js';
import { branchForBead } from './worktree.js';

const OUTPUT_TAIL_MAX = 4_000;
const REASON_MAX = 500;
const LOG_SUFFIX = '.log';
const CONFLICT_RESOLUTION_FAILURES = new Set([
  'resolution_wait_invalid',
  'resolution_attempt_missing',
  'resolution_lineage_ambiguous',
  'resolution_subject_mismatch',
  'resolution_attempt_not_conflict',
  'resolution_attempt_status_invalid',
  'resolution_ready_lineage_active'
]);

/**
 * The only seven causes a completion saga is allowed to stop a human with
 * (UI-5ym8 §7). The kernel used to name 25 terminal tokens, none of which ever
 * fired, and roughly ten of which said the same thing — "a durable write did
 * not land" — in ten different words. A surface cannot build a sentence, a hold
 * decision, or an operator habit on a vocabulary that wide, so every raw cause
 * folds into one of these and carries its original token as detail.
 *
 * @type {readonly string[]}
 */
export const NEEDS_HUMAN_FAMILIES = Object.freeze([
  'verify_red',
  'cleanup_failed',
  'retry_exhausted',
  'conflict_unresolved',
  'internal_record_failed',
  // A receipt hold no automatic observation can lift (spec §4.2). It is a
  // family rather than a detail of `internal_record_failed` because the record
  // landed fine — what failed is the backing the contract demands — and the
  // sibling contract's `causes` list names this token.
  'receipt_unresolvable',
  // A foreign PR the Worker hands to a person (UI-gsba §3.1). The notification
  // owner is the foreign-handoff announcer, not this saga.
  FOREIGN_HANDOFF_CLASS
]);

/**
 * Post-merge cleanup causes that used to be their own terminal token. Each one
 * answers "why did cleanup stop", not "which lane stopped", so they become the
 * detail of `cleanup_failed` rather than siblings of it.
 *
 * @type {Set<string>}
 */
const CLEANUP_FAILURE_TOKENS = new Set([
  'cleanup_incomplete',
  'cleanup_journal_conflict',
  'cleanup_completion_unrecorded',
  'cleanup_replay_unavailable'
]);

/**
 * The two retired-lane residues (UI-d7fy §3.5, UI-8w4t §2). Nothing running
 * produces them any more, but a saga persisted before those upgrades can still
 * name one, so the fold keeps a `migration:` infix: a record read later has to
 * say it stopped because its owner was removed, not because a write failed.
 *
 * @type {Set<string>}
 */
const RETIRED_LANE_TOKENS = new Set([
  'auto_review_retired',
  'repair_lane_retired'
]);

/**
 * Fold one raw terminal cause into its §7 family.
 *
 * Pure and IDEMPOTENT by design: a reason already in a family is returned
 * unchanged, which is what lets the fold sit at the producer (`decide*`) and
 * again at the persistence boundary (`terminalize`) without building
 * `cleanup_failed:cleanup_failed:...` on the second pass.
 *
 * The residual default is `internal_record_failed` and that is deliberate: the
 * tokens that fall through are the ones a durable write or a state check
 * produced, and folding them anywhere else would claim knowledge about the
 * merge, the cleanup, or the conflict that the failure never had.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function foldNeedsHumanReason(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text.length === 0) {
    return 'internal_record_failed:reason_missing';
  }
  // Before the family passthrough: a `foreign_handoff:` head only counts as the
  // family when its tail is one of the contract's causes, and the same token
  // behind another family prefix (`cleanup_failed:foreign_handoff:<cause>`)
  // folds to the handoff, not to the prefix.
  const handoff_cause = foreignHandoffCauseWithin(text);
  if (handoff_cause !== null) {
    return foreignHandoffReason(handoff_cause);
  }
  const head = text.split(':', 1)[0];
  if (head !== FOREIGN_HANDOFF_CLASS && NEEDS_HUMAN_FAMILIES.includes(head)) {
    return text;
  }
  if (CLEANUP_FAILURE_TOKENS.has(text)) {
    return `cleanup_failed:${text}`;
  }
  // Membership, NOT a `resolution_` prefix. `resolution_timeout` shares the
  // prefix but is not a conflict verdict at all — it is the retired time-only
  // terminal that `adoptLegacyTimeout` still matches EXACTLY to decide whether
  // an old saga may resume. A prefix rule would rename that key and silently
  // strand every record it is the only handle for.
  if (
    CONFLICT_RESOLUTION_FAILURES.has(text) ||
    text === 'resolution_round_cap'
  ) {
    return `conflict_unresolved:${text}`;
  }
  if (RETIRED_LANE_TOKENS.has(text)) {
    return `internal_record_failed:migration:${text}`;
  }
  return `internal_record_failed:${text}`;
}

/**
 * The cold-load read of a terminal cause persisted before UI-5ym8 §7.
 *
 * Only the two retired-lane residues are rewritten, and that is the whole
 * migration the spec asks for: they are the only stored causes with no owner
 * left, and §1 counted ZERO real occurrences of the other 23 tokens. Folding
 * every stored cause instead would rename live durable keys — `resolution_
 * timeout` is matched exactly by `adoptLegacyTimeout` and by the store's own
 * resume guard — so a migration that "just normalizes everything" would strand
 * exactly the sagas it was meant to carry forward.
 *
 * @param {unknown} raw
 * @returns {string} The raw cause unchanged, unless it is a retired-lane
 * residue.
 */
export function migrateStoredNeedsHumanReason(raw) {
  return typeof raw === 'string' && RETIRED_LANE_TOKENS.has(raw)
    ? foldNeedsHumanReason(raw)
    : /** @type {string} */ (raw);
}

/**
 * Build the stable identity of one failure observed at pinned subject/base
 * SHAs. The digest input is bounded and normalized so line endings cannot
 * manufacture distinct completion operations for the same result.
 *
 * @param {{
 *   stage: string,
 *   reason: string,
 *   subject_sha: string,
 *   base_sha: string,
 *   evidence?: { output_tail?: unknown }
 * }} input
 */
export function createCompletionFailureKey(input) {
  const evidence = input.evidence || {};
  const output_tail =
    typeof evidence.output_tail === 'string'
      ? evidence.output_tail.replace(/\r\n?/g, '\n').slice(-OUTPUT_TAIL_MAX)
      : '';
  const normalized = JSON.stringify({
    reason: String(input.reason || '').slice(0, REASON_MAX),
    output_tail
  });
  return {
    stage: input.stage,
    reason: input.reason,
    subject_sha: input.subject_sha,
    base_sha: input.base_sha,
    result_digest: createHash('sha256').update(normalized).digest('hex')
  };
}

/**
 * How long a failed operation waits before each delayed re-run (UI-hk74 §3).
 * The ladder widens because the failures it covers are environmental: a second
 * immediate attempt would land in the same broken minute the first one did.
 *
 * @type {number[]}
 */
export const COMPLETION_RETRY_DELAYS_MS = [60_000, 300_000, 900_000];

/**
 * The delay before re-run number `attempts`, from the server-global timing
 * setting `completion_retry_delays_seconds` (UI-ny0h) read at scheduling time.
 * {@link COMPLETION_RETRY_DELAYS_MS} is that setting's default.
 *
 * @param {number} attempts
 * @returns {number}
 */
function completionRetryDelayMs(attempts) {
  return timingLadder('completion_retry_delays_seconds')[attempts] * 1000;
}

/**
 * The §3 policy table: which class of automatic resolution — if any — owns a
 * terminal reason. Matching is on the token before the first `:`, so a reason
 * that carries detail (`receipt_unbacked:unit_plan_mismatch`) classifies by its
 * family. Every `human` entry is listed explicitly even though it is also the
 * default: the table is the contract, and a reader must be able to see that
 * `reconciliation_ambiguous` is a deliberate human case rather than an
 * oversight that happened to fall through.
 *
 * All THREE review reasons are `metadata_watch` and NOT terminal (UI-d7fy
 * §3.3/§3.5). The automatic-review lane that used to own them is gone, and the
 * reason they are not simply `human` instead is that the exit really is a
 * metadata write: the `[리뷰 후 머지]` session writes an `impl_review` receipt
 * to the Bead, the bd issue-change trigger re-runs the gate on it, and the row
 * resumes. Ending the saga on `needs_human` would take that resume away for a
 * state that is a pre-merge hold, not a completion failure.
 *
 * `review_receipt_undetermined` is the same class for a stricter reason: it is
 * not a verdict at all but an ancestry probe that could not be taken, so the
 * next observation re-takes it. Hardening a saga to `needs_human` on a probe
 * error would make a transient `git` failure terminal.
 *
 * @type {Readonly<Record<string, 'metadata_watch'|'retry'|'human'>>}
 */
export const COMPLETION_FAILURE_POLICY = Object.freeze({
  receipt_unbacked: 'metadata_watch',
  spec_id_missing: 'metadata_watch',
  shared_spec_unavailable: 'metadata_watch',
  shared_spec_changed: 'metadata_watch',
  review_receipt_missing: 'metadata_watch',
  review_receipt_stale: 'metadata_watch',
  // A malformed receipt joins the other three (2026-08-28 auto-review-dispatch
  // spec §4 1번): the queue HOLDS on it now instead of refusing, and a hold
  // that terminalized as `needs_human` would take the row out of the very
  // judgment the automatic review lineage exists to re-run.
  review_receipt_invalid: 'metadata_watch',
  review_receipt_undetermined: 'metadata_watch',
  continuation_persist_failed: 'retry',
  cleanup_prerecord_failed: 'retry',
  cleanup_settlement_record_failed: 'retry',
  completion_gate_spawn_failed: 'retry',
  verify_cmd_failed: 'retry',
  verify_cmd_spawn_error: 'retry',
  verify_cmd_timeout: 'retry',
  reconciliation_ambiguous: 'human',
  resolution_lineage_ambiguous: 'human',
  cleanup_journal_conflict: 'human',
  cleanup_completion_unrecorded: 'human',
  intent_state_invalid: 'human'
});

const VERIFY_ENV_REASONS = new Set([
  'verify_cmd_spawn_error',
  'verify_cmd_timeout'
]);

/**
 * @typedef {'gate'|'verify'|'retry_cleanup'} CompletionRetryEffect
 */
/**
 * @typedef {Object} CompletionRetryPolicy
 * @property {string} return_phase - Where a confirmed success returns the saga.
 * @property {CompletionRetryEffect} effect - Which existing owner re-runs.
 * @property {string[]} inputs - Durable `auto_resolution.op` keys the re-run
 * reads. A key listed here and absent at re-run time is not fatal on its own —
 * the effect owner decides — but it is what the record exists to carry.
 * @property {string[]} optional_inputs
 * @property {string} success - The readback that ends the resolution.
 */
/**
 * The §3 second table: what each retryable reason actually re-runs, on which
 * durable inputs, and what counts as success. Kept as data because the
 * families differ in all three and a single "just try again" would declare
 * success on a spawn that never ran.
 *
 * @type {Readonly<Record<string, CompletionRetryPolicy>>}
 */
export const COMPLETION_RETRY_POLICY = Object.freeze({
  completion_gate_spawn_failed: {
    return_phase: 'gating',
    effect: 'gate',
    inputs: ['head_sha', 'base_sha'],
    optional_inputs: [],
    success: 'verify_operation_created'
  },
  verify_cmd_failed: {
    return_phase: 'gating',
    effect: 'verify',
    inputs: ['operation_id', 'head_sha', 'base_sha'],
    optional_inputs: [],
    success: 'verify_settled'
  },
  verify_cmd_spawn_error: {
    return_phase: 'gating',
    effect: 'gate',
    inputs: ['head_sha', 'base_sha'],
    optional_inputs: [],
    success: 'verify_operation_created'
  },
  verify_cmd_timeout: {
    return_phase: 'gating',
    effect: 'gate',
    inputs: ['head_sha', 'base_sha'],
    optional_inputs: [],
    success: 'verify_operation_created'
  },
  cleanup_prerecord_failed: {
    return_phase: 'cleaning',
    effect: 'retry_cleanup',
    inputs: ['merged_sha', 'cleanup_cursor'],
    optional_inputs: [],
    success: 'cleanup_step_recorded'
  },
  cleanup_settlement_record_failed: {
    return_phase: 'cleaning',
    effect: 'retry_cleanup',
    inputs: ['merged_sha', 'cleanup_cursor'],
    optional_inputs: [],
    success: 'cleanup_step_recorded'
  }
});

/**
 * @typedef {Object} CompletionFailureClass
 * @property {'metadata_watch'|'retry'|'human'} class
 * @property {string|null} phase - Non-terminal phase that owns the resolution.
 * @property {string} return_phase
 * @property {CompletionRetryPolicy|null} retry
 */
/**
 * Classify one terminal reason against the §3 tables. Anything the tables do
 * not name is `human` — the fail-closed default this Bead exists to make
 * narrower, not to remove.
 *
 * @param {unknown} reason
 * @returns {CompletionFailureClass}
 */
export function classifyCompletionFailure(reason) {
  const text = typeof reason === 'string' ? reason : '';
  const token = text.split(':', 1)[0];
  const resolution_class = Object.hasOwn(COMPLETION_FAILURE_POLICY, token)
    ? COMPLETION_FAILURE_POLICY[token]
    : 'human';
  if (resolution_class === 'human') {
    return { class: 'human', phase: null, return_phase: 'gating', retry: null };
  }
  const retry =
    resolution_class === 'retry' &&
    Object.hasOwn(COMPLETION_RETRY_POLICY, token)
      ? COMPLETION_RETRY_POLICY[token]
      : null;
  if (resolution_class === 'retry' && !retry) {
    return { class: 'human', phase: null, return_phase: 'gating', retry: null };
  }
  return {
    class: resolution_class,
    phase: COMPLETION_AUTO_RESOLUTION_PHASE[resolution_class],
    return_phase: retry ? retry.return_phase : 'gating',
    retry
  };
}

/**
 * The red-base wait's bound, copied from dotfiles
 * docs/contracts/workflow-state.yaml `failure_classes.pre_merge_wait.
 * wait_limit_hours` (UI-ty6k, ADR UI-u6ud-2 replica).
 *
 * @type {number}
 */
export const PRE_MERGE_WAIT_LIMIT_MS = 48 * 60 * 60 * 1000;

/**
 * The Bead metadata key that names a verify failure's follow-ups, copied from
 * the same contract's `metadata_keys.base_red_followup`: comma-separated
 * same-rig native Bead ids, no spaces, not self.
 */
const BASE_RED_FOLLOWUP_KEY = 'base_red_followup';

/**
 * Statuses a linked follow-up still counts as live in (UI-ty6k §4.1 3단계).
 *
 * @type {ReadonlySet<string>}
 */
const FOLLOWUP_LIVE_STATUSES = new Set([
  'open',
  'in_progress',
  'blocked',
  'resolved'
]);

/** One native Bead id with no spaces: a rig prefix, a dash, then the id. */
const FOLLOWUP_ID_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9.]+)+$/;

/**
 * The follow-up ids among `values` a root may link to (UI-ty6k §4.1 3단계):
 * same rig, not the root itself, well-formed, each once, in order.
 *
 * @param {string} root_bead_id
 * @param {unknown[]} values
 * @returns {string[]}
 */
function followupLinkIds(root_bead_id, values) {
  const rig = root_bead_id.slice(0, root_bead_id.lastIndexOf('-'));
  /** @type {string[]} */
  const ids = [];
  for (const bead_id of values) {
    if (
      typeof bead_id === 'string' &&
      FOLLOWUP_ID_RE.test(bead_id) &&
      bead_id !== root_bead_id &&
      bead_id.slice(0, bead_id.lastIndexOf('-')) === rig &&
      !ids.includes(bead_id)
    ) {
      ids.push(bead_id);
    }
  }
  return ids;
}

/**
 * The links a held root declares (UI-nqbx §4.1): only the root's
 * `base_red_followup` metadata value, never an operation's repair handoff.
 *
 * @param {string} root_bead_id
 * @param {unknown} declared - The raw `base_red_followup` metadata value.
 * @returns {string[]}
 */
export function holdLinkIds(root_bead_id, declared) {
  return followupLinkIds(
    root_bead_id,
    typeof declared === 'string' ? declared.split(',') : []
  );
}

/**
 * Classify one linked follow-up of a held root (UI-nqbx §4.1): `live` while
 * its status is a live one, `settled` when it closed at or after the hold was
 * entered, and `other` for everything else — an unparsable `closed_at` is
 * never counted as settled.
 *
 * @param {any} issue - The Bead as `bd` read it; null when missing.
 * @param {number} hold_entry_at - `hold.comment_at ?? hold.at`.
 * @returns {'live'|'settled'|'other'}
 */
export function classifyHoldLink(issue, hold_entry_at) {
  if (typeof issue?.status !== 'string') {
    return 'other';
  }
  if (FOLLOWUP_LIVE_STATUSES.has(issue.status)) {
    return 'live';
  }
  const closed_at =
    issue.status === 'closed' && typeof issue.closed_at === 'string'
      ? Date.parse(issue.closed_at)
      : Number.NaN;
  return Number.isFinite(closed_at) && closed_at >= hold_entry_at
    ? 'settled'
    : 'other';
}

/**
 * When the hold of a held intent was entered (UI-nqbx §4.1): the first
 * announcement's time, else the record's own `at`.
 *
 * @param {{ comment_at: number|null, at: number }} hold
 * @returns {number}
 */
export function holdEntryAt(hold) {
  return typeof hold.comment_at === 'number' ? hold.comment_at : hold.at;
}

/**
 * @typedef {{operation_id:string, creator:string, id:string, key:string, receipt:string, pr_url:string, head_sha:string}} RepairOrigin
 * @typedef {Map<string,Promise<any>>} FollowupScan
 */

/**
 * @param {string} operation_id
 * @param {any} op
 * @param {string} repo
 */
function registeredRepair(operation_id, op, repo) {
  const handoff = op?.recovery?.handoff;
  if (
    handoff?.state !== 'bead_recorded' ||
    op.target ||
    handoff.error ||
    !handoff.placement ||
    !handoff.placement.receipt.startsWith('worker@') ||
    op.recovery.code_defect !== true ||
    op.recovery.disposition !== 'repair' ||
    op.recovery.policy_supported === false ||
    op.recovery.prover !== 'deterministic_owned_script_failure'
  ) {
    return null;
  }
  const creator = op.subjects[0]?.bead_id;
  const binding = op.pr_verifications?.[creator];
  const group = confirmedFailureKey(op, repo);
  if (
    !group ||
    !creator ||
    !binding ||
    binding.head_sha !== op.target_sha ||
    binding.pr_number !== parsePrNumber(binding.pr_url) ||
    op.subjects[0].merged_sha !== binding.head_sha ||
    !followupLinkIds(creator, [handoff.handoff_bead_id]).length ||
    classifyOperationRecovery({
      operation: op,
      policy_supported: true,
      classify: workRecoveryClassification
    })?.handoff_key !== handoff.key
  ) {
    return null;
  }
  return {
    group,
    origin: {
      operation_id,
      creator,
      id: handoff.handoff_bead_id,
      key: handoff.key,
      receipt: handoff.placement.receipt,
      pr_url: binding.pr_url,
      head_sha: binding.head_sha
    }
  };
}

/**
 * @param {any} queue
 * @param {string} repo
 */
function repairOrigins(queue, repo) {
  /** @type {Map<string,RepairOrigin[]>} */
  const groups = new Map();
  for (const [operation_id, op] of Object.entries(queue.repo_operations)) {
    const repair = registeredRepair(operation_id, op, repo);
    if (!repair) {
      continue;
    }
    const { group, origin } = repair;
    const rows = groups.get(group) || [];
    rows.push(origin);
    groups.set(group, rows);
  }
  return groups;
}

/**
 * @param {RepairOrigin} origin
 * @param {any} issue
 * @param {any} edges
 */
function matchesOrigin(origin, issue, edges) {
  const md = issue?.metadata;
  return (
    issue?.id === origin.id &&
    md?.route === 'quick_fix' &&
    md.repair_of === origin.operation_id &&
    md.repair_key === origin.key &&
    md.worker_created_from === origin.creator &&
    !Object.hasOwn(md, 'awaiting_user') &&
    !Object.hasOwn(md, EXTERNAL_WAIT_KEY) &&
    !md.foreign_repo &&
    !md.foreign_base &&
    !md.foreign_path &&
    edges?.length === 1 &&
    ((edges[0].id === origin.creator &&
      edges[0].dependency_type === 'discovered-from') ||
      (edges[0].issue_id === origin.id &&
        edges[0].depends_on_id === origin.creator &&
        edges[0].type === 'discovered-from'))
  );
}

/**
 * @param {any} issue
 */
function untouchedIssue(issue) {
  return (
    issue?.status === 'open' &&
    issue.started_at == null &&
    (issue.comment_count ?? 0) === 0 &&
    !issue.comments?.length &&
    !issue.assignee &&
    !issue.labels?.length &&
    !issue.acceptance_criteria &&
    !issue.design &&
    !issue.notes &&
    !issue.defer_until &&
    !issue.metadata?.session_ref &&
    !issue.metadata?.impl_review &&
    !issue.metadata?.exec_receipt &&
    !issue.metadata?.pr_url
  );
}

/**
 * An uncached bd show at each effect boundary includes the dependency rows.
 *
 * @param {((id:string)=>Promise<Record<string,any>>)|undefined} readIssue
 * @param {import('./queue-store.js').Queue} queue
 * @param {string} root_id
 * @param {string} duplicate
 * @param {string} operation_id
 * @param {string} repo
 */
export async function duplicateStillUntouched(
  readIssue,
  queue,
  root_id,
  duplicate,
  operation_id,
  repo
) {
  const origin = registeredRepair(
    operation_id,
    queue.repo_operations[operation_id],
    repo
  )?.origin;
  const intent = queue.completion_intents[root_id];
  if (
    !readIssue ||
    !origin ||
    origin.id !== duplicate ||
    origin.creator !== root_id ||
    origin.pr_url !== intent?.subject.pr_url ||
    origin.head_sha !== intent.subject.head_sha ||
    !untouchedFollowup(queue, duplicate)
  ) {
    return false;
  }
  const [root, issue] = await Promise.all([
    readIssue(root_id),
    readIssue(duplicate)
  ]);
  const judgment = judgeQuickFixHandoff(issue);
  return (
    root?.id === root_id &&
    !!root.metadata &&
    !root.metadata[BASE_RED_FOLLOWUP_KEY] &&
    !Object.hasOwn(root.metadata, 'awaiting_user') &&
    !Object.hasOwn(root.metadata, EXTERNAL_WAIT_KEY) &&
    ['resolved', 'open', 'in_progress'].includes(root.status) &&
    untouchedIssue(issue) &&
    issue.issue_type === 'bug' &&
    issue.metadata?.quick_fix_review === origin.receipt &&
    judgment?.state === 'reviewed' &&
    !judgment.missing.length &&
    matchesOrigin(origin, issue, issue.dependencies)
  );
}

/**
 * @template T
 * @param {FollowupScan} scan
 * @param {string} key
 * @param {()=>Promise<T>} read
 * @returns {Promise<T>}
 */
function scanOnce(scan, key, read) {
  const cached = scan.get(key);
  if (cached) {
    return cached;
  }
  const result = read();
  scan.set(key, result);
  return result;
}

/**
 * The current head is held on this workspace's retried `script_failed`
 * verify while automatic merge is enabled.
 *
 * @param {any} queue
 * @param {string} root_bead_id
 * @param {string} repo_id - The workspace's own repo id.
 * @returns {{ intent: any, hold: any, operation: any }|null}
 */
export function heldVerifyFailure(queue, root_bead_id, repo_id) {
  const intent = queue?.completion_intents?.[root_bead_id];
  const hold = intent?.hold;
  if (
    queue?.auto_merge !== true ||
    !intent ||
    intent.phase !== 'holding' ||
    !hold ||
    hold.cause !== 'verify_failure' ||
    typeof hold.head_sha !== 'string' ||
    hold.head_sha !== intent.subject?.head_sha ||
    typeof hold.operation_id !== 'string'
  ) {
    return null;
  }
  const operation = queue.repo_operations?.[hold.operation_id];
  return retriedScriptFailureIn(operation, repo_id) ||
    (intent.worker_decision &&
      verificationStop(queue, root_bead_id)?.op.repo_id === repo_id)
    ? { intent, hold, operation }
    : null;
}

/**
 * @param {any} queue
 * @param {string} root_bead_id
 * @param {string} repo_id
 */
export function holdWaitTarget(queue, root_bead_id, repo_id) {
  const target = heldVerifyFailure(queue, root_bead_id, repo_id);
  if (!target) {
    return null;
  }
  const { intent, hold } = target;
  const pr_url = intent.subject.pr_url ?? null;
  return typeof hold.base_sha === 'string' &&
    /^[0-9a-f]{40,64}$/i.test(hold.base_sha) &&
    !(intent.followup_waits || []).some(
      (/** @type {any} */ item) =>
        item.pr_url === pr_url && item.head_sha === hold.head_sha
    )
    ? target
    : null;
}

/**
 * Decide for an intent parked in the red-base wait (UI-ty6k §4.2). The wait
 * decides from its own record — never `hold` or `needs_human` from an
 * observation, which would end it or overwrite its resolution. The one
 * observation it answers is the stale rule for a NEW head (or PR): that row is
 * re-gated, which ends the wait; a base move under the same head is the wait's
 * own business.
 *
 * @param {any} intent
 * @param {ObservedCompletionFact} fact
 * @returns {CompletionAction}
 */
function decideFollowupWait(intent, fact) {
  if (intent.auto_resolution?.class !== 'base_red_followup') {
    return needsHuman('auto_resolution_invalid');
  }
  const gated = fact.gated?.subject;
  if (
    fact.state === 'stale' &&
    (!gated ||
      gated.head_sha !== intent.subject.head_sha ||
      gated.pr_url !== intent.subject.pr_url)
  ) {
    return { kind: 'gate' };
  }
  return { kind: 'check_followup' };
}

/**
 * `github_wait` is a completion gate that could not reach GitHub (UI-aui8
 * §3.7): not a verdict, so it keeps the phase and the execution record.
 *
 * @typedef {'green'|'conflict'|'pr_hold'|'verify_hold'|'cleanup_repairable'|'cleanup_pending'|'completed'|'stale'|'undecidable'|'waiting'|'github_wait'} CompletionFactState
 */
/**
 * @typedef {{ state: CompletionFactState, reason?: string }} CompletionFact
 */
/**
 * @typedef {CompletionFact & { gated?: any, source?: string, failure_key?: any, evidence?: any, op_id?: string|null, terminal?: boolean, condition_wait?: import('./resolution-ladder.js').ConditionWaitSchedule, failure_class?: string, wait_point?: string }} ObservedCompletionFact
 * `condition_wait` is the recheck schedule of a cleanup stopped at its deploy
 * on a `[deploy]` condition wait (dotfiles-rnyd9), read from the durable
 * deploy chain; absent for every other stop and under a pin without it.
 * `failure_class`/`wait_point` name a `github_wait` fact's failure.
 */
/**
 * `terminal` marks a `needs_human` the KERNEL itself judged terminal (UI-8w4t
 * §1) rather than a refusal code handed up from the gate. Only the former
 * bypasses the §3 policy tables; a gate refusal still classifies, because
 * `receipt_unbacked`/`review_receipt_missing` are exactly how the surviving
 * metadata-watch and automatic-review lanes are entered.
 *
 * @typedef {{ kind: 'gate'|'hold'|'enter_cleanup'|'resume_intent'|'merge_subject'|'retry_cleanup'|'reconcile_op'|'resume_metadata_check'|'retry_failed_op'|'check_followup'|'observe_hold_links'|'launch_hold_return'|'hold_rerun'|'hold_release'|'cancel_reverify'|'pause'|'needs_human'|'announce_end'|'end_retries'|'complete'|'github_wait'|'leave_queue', fact?: ObservedCompletionFact, reason?: string, terminal?: boolean }} CompletionAction
 */

/**
 * The ONE constructor for a `needs_human` decision (UI-5ym8 §7).
 *
 * A `terminal` decision is the kernel's own judgment and stops the saga, so its
 * cause is folded here, at the point it is decided. A NON-terminal one is only
 * a proposal: `settleFailure` still offers it to the §3 policy tables, whose
 * keys are the RAW codes (`review_receipt_undetermined`, `verify_cmd_failed`,
 * …). Folding those at the producer would hide the key behind a family prefix
 * and turn every metadata watch and every retry into an immediate stop. What
 * survives the tables is folded by `terminalize`, which is where it actually
 * becomes a terminal.
 *
 * @param {string} reason
 * @param {boolean} [terminal]
 * @returns {CompletionAction}
 */
function needsHuman(reason, terminal = false) {
  return terminal
    ? {
        kind: 'needs_human',
        reason: foldNeedsHumanReason(reason),
        terminal: true
      }
    : { kind: 'needs_human', reason };
}

/**
 * Decide the next action for an intent parked in one of the three
 * auto-resolution phases (UI-hk74 §4).
 *
 * @param {any} intent
 * @param {number} now
 * @returns {CompletionAction|null}
 */
function decideAutoResolution(intent, now) {
  const resolution = intent.auto_resolution;
  if (
    !resolution ||
    !Object.hasOwn(COMPLETION_AUTO_RESOLUTION_PHASE, resolution.class) ||
    COMPLETION_AUTO_RESOLUTION_PHASE[
      /** @type {'metadata_watch'|'retry'} */ (resolution.class)
    ] !== intent.phase
  ) {
    return needsHuman('auto_resolution_invalid');
  }
  if (intent.phase === 'retrying') {
    // Waiting out a LIVE operation IS the first step of the retry, and deciding
    // it before the generic reconcile is what keeps the delay and the 3-attempt
    // cap on the path.
    //
    // "Live" is exactly "not the operation this record was opened on" (review
    // F1). `settleFailure` deliberately preserves the failing op, so treating
    // every `active_op` as live sent the retry straight back through the
    // generic reconcile — which RE-RUNS the failing effect (`retry_cleanup`
    // replays) immediately, before `next_at` and
    // without spending an attempt. That is the bypass the ordering was
    // supposed to close. The retried op is retired by the same write that
    // spends the budget, so anything found here afterwards is genuinely new.
    if (
      intent.active_op &&
      intent.active_op.op_id !== resolution.op.completion_op_id
    ) {
      return { kind: 'reconcile_op' };
    }
    if (resolution.attempts >= COMPLETION_RETRY_MAX) {
      return needsHuman(`retry_exhausted:${resolution.origin_reason}`);
    }
    if (typeof resolution.next_at === 'number' && now < resolution.next_at) {
      return null;
    }
    return { kind: 'retry_failed_op' };
  }
  if (intent.phase === 'waiting_metadata') {
    return { kind: 'resume_metadata_check' };
  }
  // `reviewing` is a RETIRED phase (UI-d7fy §3.5): nothing creates one any
  // more, and the lane that used to drive it — the automatic reviewer and its
  // bounded repair — is gone. A record still parked here survived the upgrade,
  // and there is no owner left to re-drive it, so it stops for a human with
  // the retirement as its cause rather than waiting on a dispatch that will
  // never come. This is a migration terminal, not a review verdict: a review
  // reason never terminalizes an intent this deploy created.
  return needsHuman('auto_review_retired', true);
}

/**
 * The cause a terminal `needs_human` records for an observed failure (UI-8w4t
 * §1). The order is what the RECORDS actually carry: a cleanup entry names its
 * contract token in `failure_code`, falls back to its own raw `reason`, and
 * only then to the reason the failure key was built from. Reading `failure.code`
 * — the RepoOperation card's field — would have found nothing on any of them.
 *
 * The winner is carried as the DETAIL of `cleanup_failed` (UI-5ym8 §7) instead
 * of standing alone: `verify_cmd_failed` observed here means "cleanup stopped
 * on a failed verify", and read bare it is indistinguishable from the gate's
 * own retryable `verify_cmd_failed`.
 *
 * @param {any} fact
 * @returns {string}
 */
function completionFailureReason(fact) {
  const evidence = fact?.evidence;
  const candidates = [
    evidence?.failure_code,
    evidence?.reason,
    fact?.failure_key?.reason
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      return foldNeedsHumanReason(`cleanup_failed:${candidate}`);
    }
  }
  return 'cleanup_failed:unrecorded';
}

/**
 * Decide one next action from an already-normalized durable intent and one
 * authoritative fact. The function is pure so reconciliation and live paths
 * share the same judgment.
 *
 * @param {{ auto_merge: boolean, intent: any, fact?: ObservedCompletionFact|null, now?: number }} input
 * @returns {CompletionAction|null}
 */
export function decideCompletionAction(input) {
  const intent = input.intent;
  const fact = input.fact || { state: 'waiting' };
  if (!intent || typeof intent !== 'object') {
    return needsHuman('intent_state_invalid');
  }
  if (intent.phase === 'needs_human' || intent.phase === 'completed') {
    return null;
  }
  if (input.auto_merge !== true) {
    return intent.active_op || intent.phase === 'paused'
      ? null
      : { kind: 'pause' };
  }
  if (
    intent.phase === 'retrying' ||
    intent.phase === 'waiting_metadata' ||
    intent.phase === 'reviewing'
  ) {
    return decideAutoResolution(
      intent,
      typeof input.now === 'number' ? input.now : 0
    );
  }
  if (intent.phase === 'waiting_followup') {
    return decideFollowupWait(intent, fact);
  }
  if (intent.active_op) {
    return { kind: 'reconcile_op' };
  }
  if (intent.phase === 'paused') {
    return { kind: 'resume_intent' };
  }
  // A gate that could not reach GitHub decides nothing (UI-aui8 §3.7): the
  // row waits on its connection, and the next observation judges again.
  if (fact.state === 'github_wait') {
    return { kind: 'github_wait', fact };
  }
  // A held PR (UI-yvny §1) is not a failure: the root keeps its phase and only
  // gives up its place until enrollment finds the PR eligible again.
  if (fact.state === 'pr_hold') {
    return { kind: 'leave_queue', fact };
  }
  if (fact.state === 'undecidable') {
    return needsHuman(
      fact.reason || 'ownership_undecidable',
      fact.terminal === true
    );
  }
  if (fact.state === 'completed') {
    return { kind: 'complete' };
  }
  if (intent.phase === 'cleaning') {
    if (fact.state === 'cleanup_repairable') {
      if (intent.worker_decision && fact.evidence?.verify_operation_id) {
        return { kind: 'retry_cleanup', fact };
      }
      // A `[deploy]` condition wait (dotfiles-rnyd9) is no failure before its
      // deadline: it waits for its recheck time, then replays the cleanup —
      // the deploy coordinator alone grants the `retry_of` successor — and
      // stops for a person once the deadline passed. None of it spends the
      // transient cleanup retry budget.
      if (fact.condition_wait) {
        const state = conditionWaitState(
          fact.condition_wait,
          typeof input.now === 'number' ? input.now : 0
        );
        if (state === 'waiting') {
          return null;
        }
        if (state === 'due') {
          return { kind: 'retry_cleanup' };
        }
        return needsHuman(completionFailureReason(fact), true);
      }
      if (cleanupFailureRetryClass(fact.evidence) === 'transient') {
        const { retry_count } = fact.evidence;
        if (Number.isInteger(retry_count) && retry_count >= 3) {
          return needsHuman(
            `retry_exhausted:${completionFailureReason(fact)}`,
            true
          );
        }
        // Legacy or malformed scheduling evidence must not wait forever.
        const until = cleanupRetryWaitUntil(fact.evidence);
        if (until !== null) {
          return typeof input.now === 'number' && input.now >= until
            ? { kind: 'retry_cleanup' }
            : null;
        }
      }
      return needsHuman(completionFailureReason(fact), true);
    }
    if (fact.state === 'cleanup_pending') {
      return { kind: 'retry_cleanup' };
    }
    return null;
  }
  if (intent.phase === 'merging') {
    return { kind: 'merge_subject' };
  }
  if (intent.phase !== 'gating' && intent.phase !== 'holding') {
    return needsHuman('intent_state_invalid');
  }
  if (fact.state === 'cleanup_repairable' || fact.state === 'cleanup_pending') {
    return { kind: 'enter_cleanup' };
  }
  if (fact.state === 'green' || fact.state === 'conflict') {
    // The refusals of this commit can have used up its deadline while the
    // server was down (UI-yvny §4), and then no round starts for it.
    const exhausted = exhaustedMergeRetry(
      intent,
      (fact.gated?.subject ?? intent.subject)?.head_sha,
      typeof input.now === 'number' ? input.now : 0
    );
    return exhausted === null
      ? { kind: 'merge_subject' }
      : { kind: 'end_retries', reason: `retry_exhausted:${exhausted}` };
  }
  if (fact.state === 'verify_hold') {
    // A held head is observed again only when a row for it is back in the
    // merge queue (a `[머지]` re-click, spec §4.5). The `hold` action is
    // idempotent for the same head — the store refreshes the record and drops
    // the row, and the driver emits no second handoff — so returning it here
    // is what keeps a held row from parking at the queue head and halting
    // every later PR (spec §4.1, r1 blocking 1). Returning `null` would leave
    // that row in place as `completion_waiting:holding`.
    return { kind: 'hold', fact };
  }
  return { kind: 'gate' };
}

/**
 * Build a lifecycle wrapper that coalesces queue events and invokes injected
 * effect owners with a pure decision. One pass re-reads the full queue snapshot;
 * an event arriving mid-pass schedules exactly one additional pass.
 *
 * @param {{
 *   workspace: string,
 *   store: { snapshot: (workspace: string) => any },
 *   subscribeQueueChanged?: (fn: (workspace: string) => void) => (() => void),
 *   observe?: (root_bead_id: string, intent: any, queue: any) => Promise<CompletionFact>|CompletionFact,
 *   onAction?: (root_bead_id: string, action: CompletionAction, intent: any, scan?:FollowupScan) => Promise<void|'cleanup_busy'>|void,
 *   adoptLegacy?: (root_bead_id: string, intent: any, queue: any) => Promise<boolean>|boolean,
 *   recoverConflict?: (root: string) => Promise<string>,
 *   onAttemptSettled?: (input: any) => Promise<void>|void,
 *   now?: () => number,
 *   conditionWaitPolicy?: () => import('./resolution-ladder.js').ConditionWaitPolicy|null,
 *   retryWakeMs?: number,
 *   log?: (...args: any[]) => void
 * }} deps
 */
export function createCompletionIntentCoordinator(deps) {
  const workspace = deps.workspace;
  const observe = deps.observe || (() => ({ state: 'waiting' }));
  const onAction = deps.onAction || (() => {});
  const adoptLegacy = deps.adoptLegacy || (() => false);
  const now = deps.now || (() => Date.now());
  // A cleanup waiting on a `[deploy]` condition (dotfiles-rnyd9) is parked
  // like a scheduled cleanup retry; null under a pin that predates it.
  const conditionWait =
    deps.conditionWaitPolicy || (() => conditionWaitPolicy());
  const log = deps.log || (() => {});
  // A delayed retry is the one transition no queue event announces: its due
  // time passes in silence. One coarse timer covers every waiting row, which is
  // why the ladder's shortest step is a minute (UI-hk74 §5).
  const retry_wake_ms =
    typeof deps.retryWakeMs === 'number' ? deps.retryWakeMs : 60_000;
  let stopped = true;
  let pending = false;
  let running = false;
  /** @type {Promise<void>} */
  let current = Promise.resolve();
  /** @type {(() => void)|null} */
  let unsubscribe = null;
  /** @type {ReturnType<typeof setInterval>|null} */
  let retry_timer = null;

  /**
   * The off-queue pass over red-base waits (UI-ty6k §3 결정 3). A wait has no
   * merge-queue row, so the queue-head step below never reaches it; this pass
   * is what lets the wait limit and a restart's recovery run with an empty
   * queue and no bd event. It rides the existing wakeups (the retry timer,
   * `start()`, queue events) and observes nothing — each wait decides from its
   * own record.
   *
   * @param {any} queue
   * @param {Record<string, any>} intents
   * @returns {Promise<boolean>} Whether any wait was handed to its owner.
   */
  async function reconcileFollowupWaits(queue, intents) {
    /** @type {FollowupScan} */
    const scan = new Map();
    const queued = new Set(
      Array.isArray(queue.merge_queue)
        ? queue.merge_queue.map((/** @type {any} */ entry) => entry?.bead_id)
        : []
    );
    let handed = false;
    for (const [root_bead_id, intent] of Object.entries(intents)) {
      // A held root is observed off-queue too (UI-nqbx §4.1, §4.3): a
      // pending return conversation, then its linked follow-ups once per
      // process. The driver applies the target conditions.
      if (
        intent?.phase === 'holding' &&
        intent.hold?.cause === 'verify_failure' &&
        !queued.has(root_bead_id)
      ) {
        const revision = deps.store.snapshot(workspace).revision;
        if (intent.hold_return) {
          await onAction(root_bead_id, { kind: 'launch_hold_return' }, intent);
        }
        await onAction(root_bead_id, { kind: 'observe_hold_links' }, intent);
        if (deps.store.snapshot(workspace).revision !== revision) {
          handed = true;
        }
        continue;
      }
      if (intent?.phase !== 'waiting_followup' || queued.has(root_bead_id)) {
        continue;
      }
      const action = decideCompletionAction({
        auto_merge: true,
        intent,
        fact: { state: 'waiting' },
        now: now()
      });
      if (action) {
        await onAction(root_bead_id, action, intent, scan);
        handed = true;
      }
    }
    return handed;
  }

  /**
   * @returns {Promise<void>}
   */
  async function reconcile() {
    let queue = deps.store.snapshot(workspace);
    let intents =
      queue.completion_intents && typeof queue.completion_intents === 'object'
        ? queue.completion_intents
        : {};
    // A merge confirmed not landed ended its root in the queue's own write
    // (UI-yvny §4), whoever confirmed it and whether merging is on or off. What
    // is still owed is the announcement.
    for (const [root_bead_id, intent] of Object.entries(intents)) {
      const end =
        intent?.phase === 'needs_human' ? intent.terminal_reason : null;
      if (
        end?.comment_at === null &&
        end.stage === 'merge_subject' &&
        String(end.reason).startsWith('retry_exhausted:')
      ) {
        await onAction(root_bead_id, { kind: 'announce_end' }, intent);
      }
      // A check a person ran again for a held head, whether merging is on or
      // off (UI-n22x). A root in the queue has its gate for this.
      const operations = queue.repo_operations ?? {};
      const rerun =
        (intent?.phase !== 'holding' && intent?.phase !== 'paused') ||
        queue.merge_queue?.some(
          (/** @type {any} */ entry) => entry.bead_id === root_bead_id
        )
          ? null
          : passedPersonRerun(operations, intent.hold) !== null
            ? /** @type {const} */ ('hold_release')
            : !intent.worker_decision &&
                failedPersonRerun(operations, intent.hold?.operation_id) !==
                  null
              ? /** @type {const} */ ('hold_rerun')
              : null;
      if (rerun) {
        await onAction(root_bead_id, { kind: rerun }, intent);
        queue = deps.store.snapshot(workspace);
        intents = queue.completion_intents;
      }
    }
    if (deps.recoverConflict) {
      const candidates = new Set(
        (queue.merge_queue || [])
          .filter((/** @type {any} */ entry) => entry.resolution)
          .map((/** @type {any} */ entry) => entry.bead_id)
      );
      for (const [root, intent] of Object.entries(intents)) {
        if (interruptedConflict(intent)) {
          candidates.add(root);
        }
      }
      for (const root of candidates) {
        if ((await deps.recoverConflict(String(root))) === 'recovered') {
          return;
        }
      }
    }
    if (queue.auto_merge !== true) {
      for (const [root_bead_id, intent] of Object.entries(intents)) {
        if (queue.verify_repairs?.[intent?.subject?.pr_url]?.reservation) {
          continue;
        }
        const entry = queue.merge_queue?.find(
          (/** @type {any} */ item) => item.bead_id === root_bead_id
        );
        if (entry?.authority?.direct) {
          continue;
        }
        if (reverifyAuthority(queue, root_bead_id)) {
          if (!intent.active_op) {
            await onAction(
              root_bead_id,
              {
                kind: 'cancel_reverify',
                reason: `${AUTO_REVERIFY_CANCELLED} · auto_merge_disabled`
              },
              intent
            );
          }
          continue;
        }
        if (
          intent.phase === 'holding' &&
          intent.hold_return &&
          intent.reverify_results?.some(
            (/** @type {any} */ item) =>
              item.pr_url === intent.hold_return.pr_url &&
              item.head_sha === intent.hold_return.head_sha
          )
        ) {
          await onAction(root_bead_id, { kind: 'launch_hold_return' }, intent);
          continue;
        }
        if (
          intent.phase === 'holding' &&
          intent.reverify_results?.some(
            (/** @type {any} */ item) =>
              item.outcome !== 'merged' &&
              item.pr_url === intent.subject.pr_url &&
              item.head_sha === intent.hold?.head_sha
          )
        ) {
          continue;
        }
        const action = decideCompletionAction({
          auto_merge: false,
          intent,
          fact: { state: 'waiting' }
        });
        if (action) {
          await onAction(root_bead_id, action, intent);
        }
      }
      return;
    }
    for (const [root_bead_id, intent] of Object.entries(intents)) {
      if (
        intent?.phase === 'needs_human' &&
        (await adoptLegacy(root_bead_id, intent, queue))
      ) {
        return;
      }
    }
    if (await reconcileFollowupWaits(queue, intents)) {
      // A wait that ended here may have put its row back in the queue.
      queue = deps.store.snapshot(workspace);
      intents =
        queue.completion_intents && typeof queue.completion_intents === 'object'
          ? queue.completion_intents
          : {};
    }
    const runnable = Array.isArray(queue.merge_queue)
      ? queue.merge_queue.filter(
          (/** @type {any} */ entry) =>
            entry?.resolution?.state !== 'yielded' &&
            (intents[entry.bead_id]?.phase !== 'merging' ||
              !conflictConversationOwns(
                workspace,
                queue,
                intents[entry.bead_id]?.subject?.bead_id || entry.bead_id,
                entry.bead_id,
                entry.resolution?.dispatch_head_sha ||
                  intents[entry.bead_id]?.subject?.head_sha ||
                  entry.authority?.requested_head_sha
              )) &&
            !cleanupRetryParked(queue, entry?.bead_id, now(), conditionWait())
        )
      : [];
    for (const head of runnable) {
      const root_bead_id =
        head && typeof head.bead_id === 'string' ? head.bead_id : null;
      if (!root_bead_id || !Object.hasOwn(intents, root_bead_id)) {
        // A held plain row keeps its slot while the merge drain goes past it
        // (UI-d7fy §3.3, UI-aui8 §3.3), so the completion behind it is the
        // one the drain reaches next and is judged now.
        if (head?.hold) {
          continue;
        }
        return;
      }
      // The merge drain goes past such a root as well (UI-yvny §4).
      if (mergeTurnDeferred(queue, root_bead_id, now())) {
        continue;
      }
      if (head.authority?.direct) {
        return;
      }
      const intent = intents[root_bead_id];
      // A row parked on metadata or a retry delay decides from its own durable
      // record alone, so observing it would spend a `gh` round trip on a fact
      // the judgment discards.
      const fact =
        intent?.phase === 'waiting_metadata' || intent?.phase === 'retrying'
          ? /** @type {CompletionFact} */ ({ state: 'waiting' })
          : await observe(root_bead_id, intent, queue);
      if (
        reverifyAuthority(queue, root_bead_id) &&
        (fact.state === 'undecidable' ||
          (fact.state === 'waiting' && !intent.active_op))
      ) {
        const reason = ('reason' in fact && fact.reason) || 'verify_not_run';
        await onAction(
          root_bead_id,
          {
            kind: 'cancel_reverify',
            reason: reason.startsWith(AUTO_REVERIFY_CANCELLED)
              ? reason
              : `${AUTO_REVERIFY_CANCELLED} · ${reason}`
          },
          intent
        );
        return;
      }
      const action = decideCompletionAction({
        auto_merge: queue.auto_merge === true,
        intent,
        fact,
        now: now()
      });
      if (
        action &&
        (await onAction(root_bead_id, action, intent)) === 'cleanup_busy'
      ) {
        continue;
      }
      // Read the new phase: this action can park a gating root on review
      // metadata, or clear an existing wait after the receipt changed.
      if (
        action?.kind !== 'github_wait' &&
        !completionReviewWaitReason(
          deps.store.snapshot(workspace).completion_intents?.[root_bead_id]
        )
      ) {
        return;
      }
    }
  }

  /**
   * Coalesce one or more wakeups onto a serial reconciliation loop.
   */
  function wake() {
    if (stopped) {
      return;
    }
    pending = true;
    if (running) {
      return;
    }
    running = true;
    current = Promise.resolve()
      .then(async () => {
        while (pending && !stopped) {
          pending = false;
          try {
            await reconcile();
          } catch (err) {
            log(
              'completion-intent reconcile failed for %s: %o',
              workspace,
              err
            );
          }
        }
      })
      .finally(() => {
        running = false;
      });
  }

  return {
    reconcile,
    wake,

    /**
     * Scheduler handoff after its ordinary attempt settlement is durable.
     * The optional consumer may validate the SHA/digest immediately; every
     * settlement also wakes a full reconciliation from persisted state.
     *
     * @param {any} input
     */
    async attemptSettled(input) {
      if (typeof deps.onAttemptSettled === 'function') {
        await deps.onAttemptSettled(input);
      }
      wake();
    },

    start() {
      stopped = false;
      if (
        unsubscribe === null &&
        typeof deps.subscribeQueueChanged === 'function'
      ) {
        unsubscribe = deps.subscribeQueueChanged((ws_key) => {
          if (ws_key === workspace) {
            wake();
          }
        });
      }
      if (retry_timer === null && retry_wake_ms > 0) {
        retry_timer = setInterval(() => {
          wake();
        }, retry_wake_ms);
        if (typeof retry_timer.unref === 'function') {
          retry_timer.unref();
        }
      }
      wake();
    },

    stop() {
      stopped = true;
      pending = false;
      if (retry_timer !== null) {
        clearInterval(retry_timer);
        retry_timer = null;
      }
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {
          // ignore
        }
        unsubscribe = null;
      }
    },

    /**
     * Test and shutdown seam: wait for the currently coalesced pass.
     */
    idle() {
      return current;
    }
  };
}

/**
 * The RepoOperation a preserved log belongs to. `repo-operation-runner` writes
 * exactly one log per operation at `repoOperationLogDir(workspace)/<id>.log`,
 * and that name is the only operation identity the verify observation and the
 * `cleanup_failed` record both carry — neither keeps the id in a field of its
 * own. A failure that stopped BEFORE any script ran has no log and therefore no
 * operation, which is the null this returns.
 *
 * @param {unknown} log_path
 * @returns {string|null}
 */
function operationIdFromLogPath(log_path) {
  if (typeof log_path !== 'string' || log_path.length === 0) {
    return null;
  }
  const name = path.basename(log_path);
  return name.length > LOG_SUFFIX.length && name.endsWith(LOG_SUFFIX)
    ? name.slice(0, -LOG_SUFFIX.length)
    : null;
}

/**
 * The class word of a stopped post-merge cleanup (UI-gske §3.5): the completion
 * terminal of a cleanup stage (`post_merge_environment`) and a cleanup stop no
 * completion intent drives (`cleanup_interruption`) say the same word in the
 * push and in the conversation's first input.
 */
export const CLEANUP_INTERRUPTION_NOTIFY_LABEL = '정리 중단';

/**
 * Stage token → the `클래스:` word of the `needs_human` push (UI-jw27 §2). A
 * CLOSED map on purpose: this call site owns the announcement of exactly the
 * classes listed here, and a stage outside it sends NOTHING. A quietly
 * misfiled class reads as a fact about the failure and is worse than the card
 * the operator already has.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const NEEDS_HUMAN_NOTIFY_CLASSES = Object.freeze({
  post_merge_jobs: 'post-merge 잡 실패',
  repo_operations: '배포 실패',
  deploy: '배포 실패',
  deployment_request: '배포 실패',
  // The cleanup stages (`post_merge_environment`, UI-gske §3.5).
  base_containment: CLEANUP_INTERRUPTION_NOTIFY_LABEL,
  branch_cleanup: CLEANUP_INTERRUPTION_NOTIFY_LABEL,
  parent_close: CLEANUP_INTERRUPTION_NOTIFY_LABEL,
  post_merge_cleanup: CLEANUP_INTERRUPTION_NOTIFY_LABEL,
  // Copied byte-for-byte from the contract's `failure_classes.receipt_hold`
  // notify_label (spec §5.2, D5).
  merge_gate: '머지 게이트 보류',
  // Copied byte-for-byte from the contract's
  // `failure_classes.foreign_handoff.notify_label` (UI-k467 §3.7).
  foreign_handoff: FOREIGN_HANDOFF_NOTIFY_LABEL
});

/**
 * The `다음:` line of a `needs_human` push for one stage token: the exits the
 * row really has. A merge-gate hold has the `[머지]` waiver; a foreign handoff
 * has only `[세션에서 이어가기]` — `[머지]` does not release it and there is no
 * `[정리 재시도]` (UI-k467 §3.7); the post-merge classes have both exits, the
 * conversation and the cleanup retry (UI-btsr §3.5).
 *
 * @param {string} token
 * @returns {string}
 */
export function needsHumanNextAction(token) {
  if (token === 'merge_gate') {
    return '[머지] 재클릭 또는 [세션에서 이어가기]';
  }
  if (token === 'foreign_handoff') {
    return FOREIGN_HANDOFF_NEXT_ACTION;
  }
  return '[세션에서 이어가기] 또는 [정리 재시도]';
}

/**
 * Whether a completion intent drives this Bead's cleanup — i.e. whether a
 * cleanup stop recorded now still reaches the completion terminal, the one
 * announcement source for such a Bead. An intent stopped at `needs_human` or
 * `completed`, or paused because auto-merge is off, runs no further cleanup.
 *
 * @param {any} queue
 * @param {string} bead_id
 * @returns {boolean}
 */
function completionDrivesCleanup(queue, bead_id) {
  const intent = queue.completion_intents[bead_id];
  return (
    queue.auto_merge === true &&
    Boolean(intent) &&
    intent.phase !== 'needs_human' &&
    intent.phase !== 'completed'
  );
}

/**
 * Whether a completion terminal settles on the very `cleanup_failed` record the
 * `정리 중단` announcer already pushed and opened: same Bead, same step, same
 * recorded `at`, carrying `interruption_notified_at`. That record was announced
 * while no completion intent drove it (auto-merge off); a terminal that later
 * adopts it is the same failure identity and announces nothing again.
 *
 * @param {any} queue
 * @param {string} bead_id
 * @param {unknown} evidence - The raw cleanup record the terminal settled on.
 * @returns {boolean}
 */
function cleanupStopAlreadyAnnounced(queue, bead_id, evidence) {
  const record = queue?.cleanup_failed?.[bead_id];
  if (
    !record ||
    typeof record.interruption_notified_at !== 'number' ||
    evidence === null ||
    typeof evidence !== 'object'
  ) {
    return false;
  }
  const settled_on = /** @type {any} */ (evidence);
  return settled_on.at === record.at && settled_on.step === record.step;
}

/**
 * Build the `정리 중단` announcer (UI-gske §3.5, contract
 * `cleanup_interruption`): a `cleanup_failed` record no completion intent
 * drives is terminal the moment it is recorded, even with a `next_retry_at`,
 * because nothing would run that retry. Each such record gets one
 * `🙋 확인 필요 · 정리 중단` push and, under the shared switch, one failure
 * conversation. The record's recorded time is its identity and the once-mark
 * is written on the record before anything is sent, so a re-observation or a
 * restart sends nothing.
 *
 * A record of the external-PR handoff class is left to its own announcer
 * (`announceHandoff`), which already pushes and opens it once, and a verify
 * held for a seat to the one notice of its operation.
 *
 * @param {{
 *   workspace: string,
 *   repo?: string|null,
 *   store: { snapshot: (workspace: string) => any, markCleanupInterruptionNotified: (workspace: string, input: { bead_id: string, at: number }) => { ok: boolean } },
 *   notify?: { needsHuman: (input: any) => Promise<void> }|null,
 *   failureConversation?: { launchForBead: (input: { workspace: string, repo: string|null, bead_id: string, cleanup_at?: number }) => Promise<any> }|null,
 *   prUrlOf?: (bead_id: string) => string|null,
 *   log?: (...args: any[]) => void
 * }} deps
 */
export function createCleanupInterruptionAnnouncer(deps) {
  const log = deps.log || (() => {});
  const failure_notify = deps.notify || null;
  const failure_conversation = deps.failureConversation || null;

  return {
    /**
     * Announce the Bead's current cleanup stop if it is an undriven one not
     * announced yet. Returns whether THIS call claimed it.
     *
     * @param {string} bead_id
     * @returns {boolean}
     */
    announce(bead_id) {
      if (!failure_notify && !failure_conversation) {
        return false;
      }
      const queue = deps.store.snapshot(deps.workspace);
      const record = queue.cleanup_failed[bead_id];
      if (
        queue.completion_intents?.[bead_id]?.worker_decision ||
        !record ||
        typeof record.interruption_notified_at === 'number' ||
        foreignHandoffCauseOf(record.reason) !== null ||
        record.reason === SEAT_WAIT_EXPIRED ||
        completionDrivesCleanup(queue, bead_id)
      ) {
        return false;
      }
      if (
        !deps.store.markCleanupInterruptionNotified(deps.workspace, {
          bead_id,
          at: record.at
        }).ok
      ) {
        return false;
      }
      /** @type {string|null} */
      let pr_url = null;
      try {
        pr_url = deps.prUrlOf?.(bead_id) ?? null;
      } catch (err) {
        log('cleanup interruption pr read failed for %s: %o', bead_id, err);
      }
      const run = async () => {
        // The conversation opens on THIS record, not on an older completion
        // terminal of the same Bead the default selection would pick first.
        const conversation = failure_conversation
          ? await failure_conversation.launchForBead({
              workspace: deps.workspace,
              repo: deps.repo ?? null,
              bead_id,
              cleanup_at: record.at
            })
          : null;
        await failure_notify?.needsHuman({
          bead_id,
          failure_class: CLEANUP_INTERRUPTION_NOTIFY_LABEL,
          reason: record.reason,
          reason_detail:
            typeof record.summary === 'string' ? record.summary : null,
          next_action: needsHumanNextAction(record.step),
          conversation,
          pr_url,
          repo: deps.repo ?? null
        });
      };
      run().catch((err) => {
        log('cleanup interruption notify failed for %s: %o', bead_id, err);
      });
      return true;
    }
  };
}

// Copied byte-for-byte from dotfiles docs/contracts/workflow-state.yaml
// `failure_classes.pre_merge_hold.notify_label` (pre-merge verify hold §6.2).
export const PRE_MERGE_HOLD_NOTIFY_LABEL = '머지 전 검증 실패';

/**
 * Internal stage token → the three public stage words the comment format fixes
 * (UI-8w4t §4). The internal tokens are coordinates of THIS server's saga
 * (`merge_gate`, the cleanup cursor steps); the comment is read by a person who
 * only needs to know which of the three things failed.
 *
 * `repo_operations` folds into `cleanup` because it IS a cleanup-cursor step
 * (AGENTS.md 정리 cursor); which repo operation ran inside it is what the 원인
 * line below says.
 *
 * A token in none of the three travels through RAW (`merge_subject`,
 * `coordinator`, `state`, and anything a later contract adds): losing the
 * coordinate is worse than stepping outside the format, and the raw token is
 * still greppable in this server's own records.
 *
 * @type {Readonly<Record<string, string>>}
 */
const PUBLIC_FAILURE_STAGES = Object.freeze({
  merge_gate: 'verify',
  post_merge_verify: 'verify',
  verify: 'verify',
  deploy: 'deploy',
  deployment_request: 'deploy',
  post_merge_cleanup: 'cleanup',
  base_containment: 'cleanup',
  base_sync: 'cleanup',
  repo_operations: 'cleanup',
  post_merge_jobs: 'cleanup',
  branch_cleanup: 'cleanup',
  parent_close: 'cleanup',
  cleanup: 'cleanup'
});

/**
 * The public stage word for one terminal, or the raw token when it maps to none.
 *
 * @param {any} terminal
 * @returns {string}
 */
function publicFailureStage(terminal) {
  const token = terminal.failure_key?.stage || terminal.stage;
  return Object.hasOwn(PUBLIC_FAILURE_STAGES, token)
    ? PUBLIC_FAILURE_STAGES[token]
    : token;
}

/**
 * The 재시도 line of the failure comment: what the ONE automatic step
 * (`script_retry`) did for this operation, read from the durable record.
 *
 * @param {any} operation
 * @returns {string}
 */
function retryOutcomeText(operation) {
  const retry = operation?.retry;
  if (!retry || typeof retry !== 'object') {
    return '없음';
  }
  if (typeof retry.blocked_reason === 'string' && retry.blocked_reason) {
    return `자동 재시도 못 함 — ${retry.blocked_reason}`;
  }
  if (retry.outcome === 'absorbed') {
    return '자동 재시도로 해소됨';
  }
  if (retry.outcome === 'not_applicable') {
    return '재시도 대상 아님 — 스크립트 실행 전 실패';
  }
  if (retriedAlone(operation)) {
    return (
      '실패한 파일만 단독으로 1회 다시 실행 — ' +
      (failureReproduced(operation) ? '같은 실패' : '단독에서도 실패')
    );
  }
  return retry.outcome === 'consumed' ? '자동 재시도 1회' : '없음';
}

/**
 * The cause sentence for a folded terminal reason, matched the way the client
 * card matches (`app/views/worker/failure-labels.js failureSentence`): by colon
 * segment, LAST match wins. Exact-key lookup stopped being enough once every
 * cause carries a family prefix — `cleanup_failed:cleanup_journal_conflict`
 * would otherwise render no sentence at all, and the comment and the card would
 * disagree about the same record.
 *
 * @param {unknown} reason
 * @returns {string|null}
 */
function completionFailureSentence(reason) {
  if (typeof reason !== 'string') {
    return null;
  }
  /** @type {string|null} */
  let found = null;
  for (const segment of reason.split(':')) {
    if (segment.length > 0 && Object.hasOwn(FAILURE_SENTENCES, segment)) {
      found = FAILURE_SENTENCES[segment];
    }
  }
  return found;
}

/**
 * The one line a completion failure is summarized by (2026-08-28
 * worker-record-timeline spec §6 row 2). The evidence a `verify_red` or a
 * repairable cleanup carries is the verify/deploy run itself, so its
 * `output_tail` — the SAME tail {@link createCompletionFailureKey} digests — is
 * what says why the script failed.
 *
 * Extracted ONCE, here, so the hand-off comment quotes the same string the
 * record was settled on rather than re-deriving its own. Null when the failure
 * ran no command at all, which is fail-quiet: the comment then carries only the
 * cause sentence it already had.
 *
 * @param {unknown} evidence - The fact's own evidence object, when it has one.
 * @returns {string | null}
 */
export function completionFailureSummary(evidence) {
  if (evidence === null || typeof evidence !== 'object') {
    return null;
  }
  return scriptSummary(
    /** @type {{ output_tail?: unknown }} */ (evidence).output_tail
  );
}

/**
 * The failure hand-off comment (UI-8w4t §4). The log is POINTED at, never
 * inlined: a verify log is large and can carry secrets, and the path is what a
 * human opens anyway.
 *
 * @param {any} intent
 * @param {any} queue
 * @param {any} terminal
 * @param {string|null} [summary] - The failing script's own line (spec §6 row
 * 2), extracted once by the caller. Omitted from the comment when the failure
 * ran no command, so the reader is never shown an empty field.
 * @returns {string}
 */
export function completionFailureComment(
  intent,
  queue,
  terminal,
  summary = null
) {
  const sentence = completionFailureSentence(terminal.reason);
  const subject = intent?.subject || {};
  const target_sha =
    terminal.failure_key?.subject_sha ||
    subject.merged_sha ||
    subject.head_sha ||
    '(없음)';
  const target_base =
    intent?.target_base || terminal.failure_key?.base_sha || '(없음)';
  const operation =
    typeof terminal.op_id === 'string'
      ? queue?.repo_operations?.[terminal.op_id]
      : null;
  const recovery = operation?.recovery;
  const handoff_bead_id = recovery?.handoff?.handoff_bead_id;
  const recovery_reason = recovery?.reason || recovery?.disposition;
  const next = handoff_bead_id
    ? `- 다음: 수정 Bead ${handoff_bead_id}의 PR·배포 뒤 [정리 재시도] · 원본 실패 기록은 보존됨`
    : recovery
      ? `- 다음: ${RECOVERY_WAIT_SENTENCES[recovery_reason] || recovery_reason} — 조건 확인 뒤 [정리 재시도]`
      : '- 다음: [머지] 재클릭 · 설정 카드 배포 실행 · 코드 수정은 새 Bead';
  // 헤딩·요약·로그 세 행은 `failure-comment.js`가 소유한다
  // (record-timeline-retention §9): 세션 실패·파킹 댓글이 같은 형식을 써야
  // 하므로, 형식은 한 곳에 있고 이 함수는 완료 saga 고유의 행만 더한다.
  return [
    commentHeading('완료 실패 기록'),
    `- 단계: ${publicFailureStage(terminal)}`,
    `- 원인: ${terminal.reason}${sentence ? ` — ${sentence}` : ''}`,
    ...summaryRow(summary),
    `- 대상: ${target_sha} (base ${target_base})`,
    logRow(terminal.log_path),
    `- 재시도: ${retryOutcomeText(operation)}`,
    ...(recovery
      ? [
          `- 복구: ${recovery.disposition}:${recovery.reason || recovery.disposition}`
        ]
      : []),
    next
  ].join('\n');
}

/**
 * Describe the held verify failure using the shared comment row grammar.
 *
 * @param {any} intent
 * @param {any} queue
 * @param {import('./queue-store.js').CompletionHold} hold
 * @returns {string}
 */
export function completionHoldComment(intent, queue, hold) {
  const sentence =
    completionFailureSentence(hold.reason) || '머지 전 검증이 실패했습니다.';
  const operation =
    hold.operation_id === null
      ? null
      : queue.repo_operations?.[hold.operation_id];
  const summary = hold.summary ?? operation?.failure?.summary ?? null;
  return [
    commentHeading('완료 보류 기록'),
    '- 단계: verify',
    `- 원인: ${hold.reason}${sentence ? ` — ${sentence}` : ''}`,
    ...summaryRow(summary),
    `- 대상: ${hold.head_sha || intent.subject.head_sha} (base ${hold.base_sha || intent.subject.base_sha})`,
    ...(hold.log_path ? [logRow(hold.log_path)] : []),
    ...(hold.verify_repair ? [hold.verify_repair] : []),
    '- 다음: 수정 커밋을 같은 브랜치에 push → 자동 재검증·머지 · 또는 [세션에서 이어가기]'
  ].join('\n');
}

/**
 * The stable identity of one completion operation. The retired repair round
 * survives ONLY as the `null` placeholder in the digest input: the surviving
 * kinds always passed `null`, so keeping the key keeps every operation id a
 * live intent already journaled equal to the one recomputed after this change.
 *
 * @param {string} root_bead_id
 * @param {string} kind
 * @param {any} failure_key
 */
function operationIdentity(root_bead_id, kind, failure_key) {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        root_bead_id,
        kind,
        repair_round: null,
        stage: failure_key.stage,
        reason: failure_key.reason,
        subject_sha: failure_key.subject_sha,
        base_sha: failure_key.base_sha,
        result_digest: failure_key.result_digest
      })
    )
    .digest('hex')
    .slice(0, 24);
  return `completion-${digest}`;
}

/** @param {any} intent */
function interruptedConflict(intent) {
  return (
    intent?.phase === 'needs_human' &&
    intent.terminal_reason?.stage === 'conflict_resolution' &&
    intent.terminal_reason.reason ===
      'conflict_unresolved:resolution_attempt_status_invalid'
  );
}

/**
 * Live effect owner for the coordinator kernel. The kernel decides one action;
 * this adapter pins gate evidence, journals external effects, and returns every
 * merge/session result to the same durable root intent.
 *
 * `resolveBase` is the base re-fetch the red-base wait reads once its linked
 * follow-ups settled (UI-ty6k §4.2); the two `prActions` base-verify methods
 * and `bd.findIssue` are its other inputs. A driver built without them never
 * enters the wait: every verify failure holds as before.
 *
 * @param {{
 *   workspace: string,
 *   store: any,
 *   ownerRefusal?: (bead_id:string)=>Promise<string|null>,
 *   prActions: { isInFlight?: (bead_id: string) => boolean, observeConflict?: (bead_id:string,url:string,head:string)=>Promise<any>, completionGate: (bead_id: string, role?: 'root') => Promise<any>, resumeCompletionCleanup?: (root_bead_id: string) => Promise<any>, startCompletionBaseVerify?: (root_bead_id: string, input: { target_base: string, base_sha: string }) => Promise<any>, awaitCompletionBaseVerify?: (operation_id: string, input: { base_sha: string, timeout_ms?: number|null }) => Promise<any> },
 *   bd?: { comment?: (bead_id: string, text: string) => Promise<unknown>, findIssue?: (bead_id: string) => Promise<Record<string, any>|null>, readIssue?:(bead_id:string)=>Promise<Record<string,any>>, listDeps?:(bead_id:string)=>Promise<Record<string,any>[]>, scanBeads?:()=>Promise<{statuses:Record<string,string>,generation?:number}> },
 *   gitRun?:(args:string[],options:{cwd:string,timeout_ms:number})=>Promise<{code:number,stdout:string,stderr:string}>,
 *   timeline?: { append: (input: any) => unknown },
 *   notifyChanged?: (workspace: string) => void,
 *   kickMerge?: () => Promise<unknown>|unknown,
 *   verifyRepair?: {
 *     refusal: (bead_id: string, pr_url: string, head_ref: string, head_sha: string) => Promise<string|null>,
 *     headRef?: (bead_id: string, pr_url: string) => Promise<string|null>,
 *     kick: () => unknown
 *   },
 *   repo?: string,
 *   resolveBase?: (options?: { force?: boolean }) => Promise<any>,
 *   notify?: { needsHuman: (input: any) => Promise<void>, hold?: (input: any) => Promise<void> }|null,
 *   failureConversation?: { launchForBead: (input: { workspace: string, repo: string|null, bead_id: string }) => Promise<any> }|null,
 *   conditionWaitPolicy?: () => import('./resolution-ladder.js').ConditionWaitPolicy|null,
 *   announceGithubHold?: (notice: import('./merge-queue.js').GithubHoldNotice) => unknown,
 *   now?: () => number,
 *   log?: (...args: any[]) => void
 * }} deps
 */
export function createCompletionActionDriver(deps) {
  const facts = new Map();
  const now = deps.now || (() => Date.now());
  // The pinned `[deploy]` exit-75 condition wait (dotfiles-rnyd9). Null under a
  // pin that predates it, which leaves every cleanup stop as it was.
  const conditionWait =
    deps.conditionWaitPolicy || (() => conditionWaitPolicy());
  const log = deps.log || (() => {});
  // The outward push (UI-jw27). Optional so every existing construction site
  // (and test) keeps working with no notifier at all — a missing one is
  // silence, never a terminalization failure. Named apart from the local
  // `notify()`, which is this driver's queue-event wakeup.
  const failure_notify = deps.notify || null;
  // The automatic failure conversation (UI-jbl1 §3.1), optional on the same
  // rule: without it the terminal is only announced.
  const failure_conversation = deps.failureConversation || null;

  /**
   * Put one completion-saga fact on the root bead's permanent history
   * (record-timeline-retention §5).
   *
   * The writer is the workspace's ONE instance, injected by `attach.js`; a
   * driver built without it — every existing unit test — records nothing and
   * behaves identically. The result is ignored, because the saga's next step
   * must never depend on whether its history line survived.
   *
   * @param {string} bead_id
   * @param {'merge_step'|'needs_human'} kind
   * @param {string|number} seq
   * @param {string} summary
   * @param {string} [detail] - The full value a capped summary may cut.
   */
  function recordTimeline(bead_id, kind, seq, summary, detail) {
    if (!deps.timeline || typeof bead_id !== 'string' || bead_id.length === 0) {
      return;
    }
    deps.timeline.append(
      detail === undefined
        ? { bead_id, kind, seq, summary }
        : { bead_id, kind, seq, summary, detail }
    );
  }
  /**
   * Serialized best-effort Bead comments. Terminalization is synchronous and
   * durable on its own; the chain only keeps two terminals from interleaving
   * their comments and gives shutdown and tests one thing to wait on.
   *
   * @type {Promise<void>}
   */
  let comment_chain = Promise.resolve();
  /**
   * Roots whose metadata re-check is running. The check is driven by bd issue
   * events and by every reconciliation pass, both of which can arrive while a
   * `gh`-backed gate is still in flight.
   *
   * @type {Set<string>}
   */
  const metadata_checks = new Set();
  /**
   * Roots a COORDINATOR PASS has already re-checked since this process started
   * (UI-hk74 §5). The re-observation trigger is the bd issue-change event; a
   * pass covers only the restart case, where an event may have been missed
   * while nothing was listening. Without this set every pass — and the retry
   * lane's 1-minute wake is enough to produce one a minute — would spend a
   * `gh`-backed completion gate on a row that is waiting for a human edit.
   *
   * A root leaves the set when it leaves `waiting_metadata`, so a later
   * re-entry gets its own single reconcile check.
   *
   * @type {Set<string>}
   */
  const metadata_pass_checked = new Set();
  /**
   * Roots whose red-base wait is being judged right now (UI-ty6k §4): its
   * entry, base-only verify, or a follow-up check. bd events and coordinator
   * passes arrive independently, so a second judgment of the same wait is
   * refused rather than raced.
   *
   * @type {Set<string>}
   */
  const followup_checks = new Set();
  /**
   * Roots a bd event reached while their wait was being judged. The event may
   * be the very close the running judgment read too early, so it is re-run
   * once the judgment ends.
   *
   * @type {Set<string>}
   */
  const followup_rechecks = new Set();
  /**
   * Last set of repair states inspected per root. A changed status in the
   * shared snapshot also catches a missed issue notification.
   *
   * @type {Map<string,{marker:string,generation?:number,missing_at?:string}>}
   */
  const followup_pass_checked = new Map();
  /** @type {Map<string,string>} */
  const followup_skip = new Map();
  /**
   * Held roots whose linked follow-ups a COORDINATOR PASS already read since
   * this process started (UI-nqbx §4.1) — the restart case, like
   * {@link followup_pass_checked}. A root is added only after a read that
   * fully succeeded, so a failed read is retried by the next pass.
   *
   * @type {Set<string>}
   */
  const hold_pass_checked = new Set();
  /**
   * Roots whose hold-return launch is in flight in this process (UI-nqbx
   * §4.3). The persisted request stays until the launch is confirmed, so this
   * only keeps a second pass from launching it again meanwhile.
   *
   * @type {Set<string>}
   */
  const hold_return_flights = new Set();

  function notify() {
    if (typeof deps.notifyChanged === 'function') {
      try {
        deps.notifyChanged(deps.workspace);
      } catch {
        // Durable state is authoritative even when fanout fails.
      }
    }
  }

  /**
   * The root's connection wait (UI-aui8 §3.7) lives on its merge-queue entry,
   * in the one record the merge queue writes too: one identity, one `since`
   * and one notification marker whichever side observed the failure. The
   * push and its notify setting are the merge queue's too (§3.8).
   *
   * @type {import('./merge-queue.js').GithubHoldContext}
   */
  const github_hold_ctx = {
    workspace: deps.workspace,
    store: deps.store,
    timeline: deps.timeline ?? null,
    now,
    log,
    announce: deps.announceGithubHold ?? null
  };
  /**
   * Consecutive moved-candidate merge results per root (UI-aui8 §3.7); any
   * other merge result, and a yield to a GitHub hold, resets the count.
   *
   * @type {Map<string, number>}
   */
  const moved_streaks = new Map();

  /**
   * Put the root on the connection wait for one transient `false` gate or
   * merge read, or on the permanent-failure hold for a gate that never read
   * the head (UI-aui8 §3.6). Phase and execution record stay as they are; a
   * hold write that fails is retried by the next observation.
   *
   * @param {string} root_bead_id
   * @param {{ reason?: string, failure_class?: string|null, wait_point?: string|null }} failed
   * @param {string|null|undefined} head_sha
   * @returns {boolean} false when the root has no queue row to hold, so no
   * observation would ever judge it again.
   */
  function holdRootOnGithub(root_bead_id, failed, head_sha) {
    // Yielding to GitHub ends the merge turn's run of moved candidates, as
    // the merge queue's per-turn count ends with its turn (UI-aui8 §3.4).
    moved_streaks.delete(root_bead_id);
    const unreadable = failed.reason === GITHUB_HEAD_UNREADABLE;
    const failure_class =
      failed.failure_class ?? (unreadable ? 'unknown' : 'network');
    const outcome = writeGithubHold(github_hold_ctx, root_bead_id, {
      reason: unreadable ? GITHUB_HEAD_UNREADABLE : GITHUB_UNREACHABLE,
      head_sha: unreadable ? null : (head_sha ?? null),
      failure_class,
      wait_point: failed.wait_point ?? 'gate_read'
    });
    log(
      'completion intent %s waits for GitHub (%s at %s): %s',
      root_bead_id,
      failure_class,
      failed.wait_point ?? 'gate_read',
      outcome
    );
    if (outcome === 'written') {
      notify();
    }
    return isQueued(root_bead_id);
  }

  /**
   * @param {string} root_bead_id
   * @returns {boolean}
   */
  function isQueued(root_bead_id) {
    try {
      const lane = deps.store.snapshot(deps.workspace).merge_queue;
      return (
        Array.isArray(lane) &&
        lane.some((/** @type {any} */ entry) => entry?.bead_id === root_bead_id)
      );
    } catch {
      return false;
    }
  }

  /**
   * End the root's connection wait at a disposition that is not a transient
   * GitHub failure (UI-aui8 §3.7); a root on no GitHub hold is untouched.
   *
   * @param {string} root_bead_id
   */
  function endGithubWait(root_bead_id) {
    if (endGithubHold(github_hold_ctx, root_bead_id, null) === 'released') {
      notify();
    }
  }

  /**
   * @param {any} left
   * @param {any} right
   */
  function sameFailure(left, right) {
    return (
      left &&
      right &&
      left.stage === right.stage &&
      left.reason === right.reason &&
      left.subject_sha === right.subject_sha &&
      left.base_sha === right.base_sha &&
      left.result_digest === right.result_digest
    );
  }

  /**
   * @param {string} root_bead_id
   * @param {any} intent
   * @param {any} fact
   */
  function mergeFailureKey(root_bead_id, intent, fact) {
    const subject = fact?.gated?.subject || intent.subject;
    return createCompletionFailureKey({
      stage: 'merge_subject',
      reason: 'merge_ready',
      subject_sha: subject.head_sha,
      base_sha: subject.base_sha,
      evidence: { output_tail: root_bead_id }
    });
  }

  /**
   * A handoff, a poll and boot can recover a clean successor. Only the
   * scheduler can launch or refuse a queued retry on the other verdicts.
   *
   * @param {string} root
   * @returns {Promise<'recovered'|'retry'|'wait'|'resolution_subject_mismatch'|'resolution_history_replaced'>}
   */
  async function recoverConflict(root) {
    const workspace = deps.workspace;
    /** @type {import('./queue-store.js').Queue} */
    const queue = deps.store.snapshot(workspace);
    const intent = queue.completion_intents[root];
    const entry = queue.merge_queue.find((row) => row.bead_id === root);
    const legacy = interruptedConflict(intent);
    const wait = entry?.resolution;
    if (
      (!legacy && (!wait || !['waiting', 'yielded'].includes(wait.state))) ||
      wait?.state === 'invalid' ||
      (legacy && entry) ||
      (intent && !legacy && intent.phase !== 'merging') ||
      (!queue.auto_merge && entry?.authority?.source !== 'manual') ||
      entry?.hold ||
      entry?.authority?.source === 'auto_reverify'
    ) {
      return 'wait';
    }
    const id = wait?.subject_bead_id || intent?.subject.bead_id;
    const attempts = Object.values(queue.attempts);
    const pending = attempts.filter(
      (a) =>
        a.bead_id === id && a.conflict_resolution && a.status === 'retry_wait'
    );
    const [attempt] = pending;
    const trace = attempt && resolverHistory(queue, attempt);
    if (
      pending.length !== 1 ||
      !trace ||
      !conflictRetryValid(queue, attempt) ||
      !attempt.retry ||
      attempts.some(
        (a) =>
          (a.bead_id === root || a.bead_id === id) &&
          (a.status === 'running' ||
            (a.status === 'paused' && !trace.seen.has(a.attempt_id)) ||
            hubWindowPending(a))
      ) ||
      attempt.repo !== (deps.repo || workspace) ||
      !attempt.target_base ||
      (intent &&
        (intent.subject.bead_id !== id ||
          intent.subject.merged_sha ||
          intent.target_base !== attempt.target_base)) ||
      (entry?.authority &&
        entry.authority.target_base !== attempt.target_base) ||
      [root, id].some(
        (key) => queue.merge_shelved[key] || queue.auto_merge_skips[key]
      )
    ) {
      return 'wait';
    }
    const origin = attempt.retry.origin_attempt_id;
    const lineage = resolutionLineage(
      queue,
      entry || { resolution: { attempt_id: origin, subject_bead_id: id } }
    );
    const url = intent?.subject.pr_url || attempt.pr_url;
    const head_ref = wait?.head_ref || branchForBead(id);
    const request =
      url && trace.first.verify_repair
        ? originalRepair(queue, trace.first, url, head_ref)
        : null;
    const bound_head = wait?.dispatch_head_sha || intent?.subject.head_sha;
    const head = request?.head_sha || bound_head;
    const subject_head = intent?.subject.head_sha;
    const op = intent?.active_op;
    const failure = op?.failure_key;
    const terminal = intent?.terminal_reason;
    if (
      lineage.state !== 'retry' ||
      (trace.first.verify_repair &&
        (!request ||
          !intent ||
          (!trace.first.pr_url && head_ref !== branchForBead(id)))) ||
      queue.attempt_failure_resumes?.[id]?.reservation ||
      lineage.leaf.attempt_id !== attempt.attempt_id ||
      !url ||
      queue.verify_repairs[url]?.reservation ||
      !head ||
      !/^[0-9a-f]{40}$/i.test(head) ||
      (attempt.pr_url && attempt.pr_url !== url) ||
      (attempt.conflict_queue_bead_id &&
        attempt.conflict_queue_bead_id !== root) ||
      (wait && wait.base_ref !== attempt.target_base) ||
      (intent &&
        ((subject_head !== head && subject_head !== bound_head) ||
          (intent.hold &&
            intent.hold.head_sha !== head &&
            intent.hold.head_sha !== subject_head))) ||
      (op &&
        (op.kind !== 'merge_subject' ||
          op.status !== 'prepared' ||
          op.attempt_id !== null ||
          failure?.stage !== 'merge_subject' ||
          failure.reason !== 'merge_ready' ||
          failure.subject_sha !== subject_head ||
          failure.base_sha !== intent.subject.base_sha ||
          op.op_id !== operationIdentity(root, 'merge_subject', failure))) ||
      (legacy &&
        (!op ||
          !terminal ||
          !sameFailure(terminal.failure_key, failure) ||
          (terminal.op_id && terminal.op_id !== op.op_id) ||
          !attempt.finished_at ||
          attempt.finished_at > terminal.at ||
          attempt.head_oid !== head ||
          (intent.hold && intent.hold.at > attempt.finished_at) ||
          (intent.session_pr && !attempt.external_conflict))) ||
      conflictConversationOwns(workspace, queue, id, root, head, url)
    ) {
      return 'wait';
    }
    try {
      const pr = await deps.prActions.observeConflict?.(id, url, head);
      const merged =
        pr?.state === 'MERGED' && /^[0-9a-f]{40}$/i.test(pr.merge_sha);
      if (
        !pr ||
        !pr.url ||
        (pr.state !== 'OPEN' && !merged) ||
        !pr.head_ref ||
        !pr.base_ref ||
        !/^[0-9a-f]{40}$/i.test(pr.head_sha) ||
        !/^[0-9a-f]{40}$/i.test(pr.base_sha) ||
        (await deps.ownerRefusal?.(id)) ||
        (id !== root && (await deps.ownerRefusal?.(root))) ||
        deps.store.snapshot(workspace).revision !== queue.revision
      ) {
        return 'wait';
      }
      if (
        pr.url !== url ||
        (request && bound_head !== head && bound_head !== pr.head_sha) ||
        pr.head_ref !== head_ref ||
        pr.base_ref !== attempt.target_base
      ) {
        return legacy ? 'wait' : 'resolution_subject_mismatch';
      }
      const same_head = pr.head_sha === head;
      if (!same_head && pr.ancestry !== 'ancestor') {
        return !legacy && pr.ancestry === 'non_ancestor'
          ? 'resolution_history_replaced'
          : 'wait';
      }
      if (prHoldOf(pr, pr.merge_decision)) {
        return 'wait';
      }
      const dirty =
        pr.mergeable === 'CONFLICTING' || pr.merge_state_status === 'DIRTY';
      if (!merged && !dirty && pr.mergeable !== 'MERGEABLE') {
        return 'wait';
      }
      // A base-only change or a partial conflict fix belongs to the same
      // bounded retry. A dropped row has no such authority.
      if (
        !merged &&
        (dirty ||
          (same_head &&
            (!request || !hasCurrentVerification(queue, request, id, pr))))
      ) {
        return legacy ? 'wait' : 'retry';
      }
      const subject = {
        role: /** @type {const} */ ('root'),
        bead_id: id,
        pr_url: url,
        head_sha: pr.head_sha,
        base_sha: pr.base_sha,
        merged_sha: null
      };
      // A manual seat keeps its queue turn even with automation off. Its
      // receipt waiver stays pinned to the click's original head.
      const manual = entry?.authority?.source === 'manual';
      const failure_key = mergeFailureKey(root, intent, { gated: { subject } });
      const result = deps.store.resumeResolvedConflict(workspace, {
        expected_revision: queue.revision,
        root,
        attempt_id: attempt.attempt_id,
        ...(request && { request }),
        subject,
        manual_op:
          manual && intent
            ? {
                op_id: operationIdentity(root, 'merge_subject', failure_key),
                kind: 'merge_subject',
                status: 'prepared',
                attempt_id: null,
                failure_key
              }
            : null,
        legacy_rounds: RESOLUTION_ROUND_CAP,
        legacy_rebases: RESOLUTION_REBASE_CAP
      });
      if (result.ok) {
        notify();
        if (!intent || manual) {
          void deps.kickMerge?.();
        }
        return 'recovered';
      }
    } catch (error) {
      log('conflict observation failed for %s: %o', root, error);
    }
    return 'wait';
  }

  /**
   * Find the only live conflict-resolution leaf for a historical subject. A
   * fork anywhere on that leaf's resume chain is ambiguous even when only one
   * child remains running.
   *
   * @param {any} queue
   * @param {string} subject_bead_id
   * @returns {{ attempt_id: string|null, reason: string|null }}
   */
  function legacyResolutionLeaf(queue, subject_bead_id) {
    const attempts = Object.values(queue.attempts || {});
    const live = attempts.filter(
      (/** @type {any} */ attempt) =>
        attempt?.bead_id === subject_bead_id &&
        attempt.conflict_resolution === true &&
        (attempt.status === 'running' || attempt.status === 'paused') &&
        !attempts.some(
          (/** @type {any} */ child) =>
            child?.resumed_from === attempt.attempt_id
        )
    );
    if (live.length !== 1) {
      return { attempt_id: null, reason: 'resolution_lineage_ambiguous' };
    }
    let current = live[0];
    const visited = new Set();
    while (typeof current.resumed_from === 'string') {
      if (visited.has(current.attempt_id)) {
        return { attempt_id: null, reason: 'resolution_lineage_ambiguous' };
      }
      visited.add(current.attempt_id);
      const siblings = attempts.filter(
        (/** @type {any} */ attempt) =>
          attempt?.resumed_from === current.resumed_from
      );
      const parent = queue.attempts?.[current.resumed_from];
      if (
        siblings.length !== 1 ||
        !parent ||
        parent.bead_id !== subject_bead_id ||
        parent.conflict_resolution !== true
      ) {
        return { attempt_id: null, reason: 'resolution_lineage_ambiguous' };
      }
      current = parent;
    }
    return { attempt_id: current.attempt_id, reason: null };
  }

  /**
   * Strict one-time startup adoption for the retired time-only resolution
   * terminal. Current authoritative mergeability decides whether the old saga
   * can safely resume; a DIRTY PR receives no fresh budget without one exact
   * live resolver leaf.
   *
   * @param {string} root_bead_id
   * @param {any} intent
   * @param {any} queue
   * @returns {Promise<boolean>}
   */
  async function adoptLegacyTimeout(root_bead_id, intent, queue) {
    if (
      intent?.phase !== 'needs_human' ||
      intent.terminal_reason?.reason !== 'resolution_timeout' ||
      intent.terminal_reason.stage !== 'conflict_resolution'
    ) {
      return false;
    }
    const active_failure = intent.active_op?.failure_key;
    if (
      intent.active_op !== null &&
      (intent.active_op?.kind !== 'merge_subject' ||
        intent.active_op.attempt_id !== null ||
        intent.active_op.status === 'consumed' ||
        active_failure?.stage !== 'merge_subject' ||
        active_failure.subject_sha !== intent.subject.head_sha ||
        active_failure.base_sha !== intent.subject.base_sha ||
        intent.active_op.op_id !==
          operationIdentity(root_bead_id, 'merge_subject', active_failure))
    ) {
      return false;
    }
    let gated;
    try {
      gated = await deps.prActions.completionGate(
        intent.subject.bead_id,
        intent.subject.role
      );
    } catch {
      return false;
    }
    if (gated?.ok !== true) {
      return false;
    }
    const verdict = gated.verdict || {};
    const merged = typeof gated.subject?.merged_sha === 'string';
    const clean = verdict.enabled === true;
    const behind = verdict.base_badge === 'base 뒤처짐';
    const dirty = verdict.base_badge === '충돌';
    if (!merged && !clean && !behind && !dirty) {
      return false;
    }
    const failure_key = mergeFailureKey(root_bead_id, intent, { gated });
    const op = {
      op_id: operationIdentity(root_bead_id, 'merge_subject', failure_key),
      kind: 'merge_subject',
      failure_key,
      attempt_id: null,
      status: 'prepared'
    };
    let resolution_attempt_id = null;
    let resolution_rounds = 0;
    if (dirty) {
      const leaf = legacyResolutionLeaf(queue, intent.subject.bead_id);
      if (!leaf.attempt_id) {
        settleFailure(
          root_bead_id,
          leaf.reason || 'resolution_lineage_ambiguous',
          'conflict_resolution',
          failure_key,
          gated
        );
        return true;
      }
      resolution_attempt_id = leaf.attempt_id;
      resolution_rounds = Math.max(0, RESOLUTION_ROUND_CAP - 1);
    }
    if (typeof deps.store.adoptLegacyResolutionTimeout !== 'function') {
      return false;
    }
    const adopted = deps.store.adoptLegacyResolutionTimeout(deps.workspace, {
      root_bead_id,
      subject: gated.subject,
      op,
      resolution_attempt_id,
      resolution_rounds,
      wait_ms: resolutionWaitSettingMs()
    });
    if (!adopted.ok) {
      return false;
    }
    notify();
    return true;
  }

  /**
   * @param {string} root_bead_id
   * @param {any} fact
   */
  async function startCleanupReplay(root_bead_id, fact) {
    // Preparing and clearing a refused replay would wake this same pass forever.
    if (deps.prActions.isInFlight?.(root_bead_id)) {
      return /** @type {const} */ ('cleanup_busy');
    }
    if (typeof deps.prActions.resumeCompletionCleanup !== 'function') {
      settleFailure(
        root_bead_id,
        'cleanup_replay_unavailable',
        'post_merge_cleanup',
        fact?.failure_key,
        fact?.evidence
      );
      return;
    }
    let current = deps.store.snapshot(deps.workspace).completion_intents?.[
      root_bead_id
    ];
    if (!current) {
      return;
    }
    const failure_key =
      fact?.failure_key ||
      createCompletionFailureKey({
        stage: 'post_merge_cleanup',
        reason: 'cleanup_incomplete',
        subject_sha: current.subject.merged_sha || current.subject.head_sha,
        base_sha: current.subject.base_sha,
        evidence: {}
      });
    const recovering = current.active_op !== null;
    if (current.active_op === null) {
      const op_id = operationIdentity(
        root_bead_id,
        'retry_cleanup',
        failure_key
      );
      const prepared = deps.store.prepareCompletionOp(deps.workspace, {
        root_bead_id,
        phase: 'cleaning',
        op: {
          op_id,
          kind: 'retry_cleanup',
          failure_key,
          attempt_id: null,
          status: 'prepared'
        }
      });
      if (!prepared.ok) {
        settleFailure(
          root_bead_id,
          'cleanup_prerecord_failed',
          'post_merge_cleanup',
          failure_key
        );
        return;
      }
      current = prepared.queue.completion_intents[root_bead_id];
      notify();
    }
    const op = current.active_op;
    if (op?.kind !== 'retry_cleanup') {
      settleFailure(
        root_bead_id,
        'cleanup_journal_conflict',
        'post_merge_cleanup',
        failure_key
      );
      return;
    }
    const settled_queue = deps.store.snapshot(deps.workspace);
    const cleanup_failure = settled_queue.cleanup_failed?.[root_bead_id];
    const until = cleanupRetryWaitUntil(cleanup_failure);
    const condition_wait = cleanupConditionWait(
      settled_queue,
      root_bead_id,
      conditionWait()
    );
    // Preparation only happens after the deadline. A newer wait or exhausted
    // budget therefore proves this recovered operation already failed. A
    // condition wait is prepared only once its recheck time came, so one not
    // due now is the successor's own exit 75 (or a deadline that passed
    // meanwhile): the replay is over and the row decides again in `cleaning`.
    if (
      recovering &&
      ((cleanupFailureRetryClass(cleanup_failure) === 'transient' &&
        (cleanup_failure.retry_count >= 3 ||
          (until !== null && now() < until))) ||
        (condition_wait !== null &&
          conditionWaitState(condition_wait, now()) !== 'due'))
    ) {
      const advanced = deps.store.advanceCompletionOp(deps.workspace, {
        root_bead_id,
        op_id: op.op_id,
        status: 'consumed',
        next_phase: 'cleaning',
        clear: true
      });
      if (!advanced.ok) {
        settleFailure(
          root_bead_id,
          'cleanup_settlement_record_failed',
          'post_merge_cleanup',
          failure_key,
          cleanup_failure
        );
        return;
      }
      notify();
      return;
    }
    if (
      cleanupFailureRetryClass(cleanup_failure) === 'transient' &&
      Number.isInteger(cleanup_failure.retry_count) &&
      cleanup_failure.retry_count < 3
    ) {
      const retry_number = cleanup_failure.retry_count + 1;
      recordTimeline(
        root_bead_id,
        'merge_step',
        `cleanup_retry:${retry_number}`,
        `머지 후 정리 자동 재시도 ${retry_number}/3`
      );
    }
    const result = await deps.prActions.resumeCompletionCleanup(root_bead_id);
    const after = deps.store.snapshot(deps.workspace);
    if (result?.ok === true) {
      if (
        after.completion_intents?.[root_bead_id]?.phase !== 'completed' &&
        !after.done.some(
          (/** @type {any} */ entry) => entry.bead_id === root_bead_id
        )
      ) {
        settleFailure(
          root_bead_id,
          'cleanup_completion_unrecorded',
          'post_merge_cleanup',
          failure_key
        );
      }
      notify();
      return;
    }
    const advanced = deps.store.advanceCompletionOp(deps.workspace, {
      root_bead_id,
      op_id: op.op_id,
      status: 'consumed',
      next_phase: 'cleaning',
      clear: true
    });
    if (!advanced.ok) {
      settleFailure(
        root_bead_id,
        'cleanup_settlement_record_failed',
        'post_merge_cleanup',
        failure_key,
        result
      );
      return;
    }
    notify();
  }

  /**
   * The `human` branch of {@link settleFailure} (UI-hk74 §4) and the kernel's
   * own terminal judgment (UI-8w4t §1). Reaching it means no automatic owner
   * is left for this failure, so `needs_human` again means what it says.
   *
   * The Bead comment rides the SAME write (UI-8w4t §4): `comment_at` is durable
   * before the call goes out, so a comment lost to a crash is never rewritten —
   * zero comments is a gap the card already covers, a duplicate is not.
   *
   * @param {string} root_bead_id
   * @param {string} reason
   * @param {string} stage
   * @param {any} [failure_key]
   * @param {any} [evidence]
   * @param {string|null} [op_id] - The RepoOperation this failure belongs to,
   * when one ran at all.
   */
  function terminalize(
    root_bead_id,
    reason,
    stage,
    failure_key = null,
    evidence = null,
    op_id = null
  ) {
    // The single persistence boundary for a `needs_human` cause (UI-5ym8 §7).
    // `settleFailure` deliberately classifies the RAW token against the §3
    // policy tables first — those keys are the retryable/metadata contract and
    // must not see a family prefix — and only what actually stops here is
    // folded. Folding at the write also means the de-dup below compares folded
    // to folded, so a re-observation of the same failure still finds its
    // earlier comment.
    const folded = foldNeedsHumanReason(reason);
    // A terminal is a disposition: the connection wait ends before the store
    // takes the row (UI-aui8 §3.7).
    endGithubWait(root_bead_id);
    const text =
      evidence === null
        ? null
        : typeof evidence === 'string'
          ? evidence
          : JSON.stringify(evidence);
    const log_path =
      typeof evidence?.log_path === 'string' ? evidence.log_path : null;
    const resolved_op_id =
      typeof op_id === 'string' && op_id.length > 0
        ? op_id
        : operationIdFromLogPath(log_path);
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[root_bead_id] || null;
    const commented_at = priorCommentAt(
      intent,
      resolved_op_id,
      failure_key,
      folded
    );
    const at = now();
    const terminal = {
      reason: folded,
      stage,
      failure_key,
      evidence: typeof text === 'string' ? text.slice(-4000) : null,
      log_path,
      op_id: resolved_op_id,
      comment_at: commented_at === null ? at : commented_at,
      at
    };
    const written = deps.store.terminalizeCompletionIntent(deps.workspace, {
      root_bead_id,
      terminal
    });
    if (intent?.worker_decision) {
      recordTimeline(
        root_bead_id,
        'merge_step',
        'technical:' + folded,
        '후속 단계 대기 · ' + folded + ' · 원인과 기존 권한 대조 필요'
      );
      notify();
      return;
    }
    // §5: the same folded reason the terminal and the `bd comment` carry, never
    // a second sentence for the same fact.
    recordTimeline(
      root_bead_id,
      'needs_human',
      // The FOLDED family. One `확인 필요` per cause per bead: a re-settlement
      // of the same wall is the same fact, and a different wall is a new line.
      folded,
      `확인 필요 — ${folded}`
    );
    notify();
    if (
      written.ok &&
      commented_at === null &&
      // The held operation sent the one notice of its hold, and nothing failed.
      failure_key?.reason !== SEAT_WAIT_EXPIRED
    ) {
      const summary = completionFailureSummary(evidence);
      // Extracted from the evidence this terminal was settled on, not
      // re-derived inside the comment builder (spec §6: one extraction, one
      // string).
      postFailureComment(root_bead_id, intent, queue, terminal, summary);
      // Same condition, same reason (UI-jw27 §2): `commented_at === null` means
      // THIS pass is what first made the terminal durable. A re-observation of
      // the same wall finds its earlier `comment_at` and is therefore silent,
      // which is what keeps a restart from replaying the whole board as pushes.
      // A cleanup record the `정리 중단` announcer already claimed is the same
      // failure identity: its push and conversation were already sent.
      if (!cleanupStopAlreadyAnnounced(queue, root_bead_id, evidence)) {
        announceNeedsHuman(root_bead_id, intent, terminal, summary);
      }
    }
  }

  /**
   * Push one `needs_human` terminal (UI-jw27 §2) and, under the shared
   * switch, open its failure conversation first (UI-jbl1 §3.1). This call
   * site SOLELY owns the deploy, post-merge-job, cleanup-stage and merge-gate
   * classes: the same failure also writes a `cleanup_failed` record on the
   * way here, and announcing there too would mean an early push mid-ladder
   * and a second one at the wall. The caller's once-guard (`comment_at`) is already durable, so
   * a restart or re-observation reaches neither the launch nor the push.
   *
   * Fire-and-forget and guarded: the launch and the notifier are no-throw by
   * contract, and this guard keeps that true for injected fakes.
   *
   * @param {string} root_bead_id
   * @param {any} intent
   * @param {any} terminal
   * @param {string|null} summary
   */
  function announceNeedsHuman(root_bead_id, intent, terminal, summary) {
    if (intent?.worker_decision || (!failure_notify && !failure_conversation)) {
      return;
    }
    // The foreign-handoff announcer owns this class's one push (UI-gsba §3.2).
    if (String(terminal.reason).split(':', 1)[0] === FOREIGN_HANDOFF_CLASS) {
      return;
    }
    const token = terminal.failure_key?.stage || terminal.stage;
    const failure_class = Object.hasOwn(NEEDS_HUMAN_NOTIFY_CLASSES, token)
      ? NEEDS_HUMAN_NOTIFY_CLASSES[token]
      : null;
    if (failure_class === null) {
      return;
    }
    const run = async () => {
      const conversation = failure_conversation
        ? await failure_conversation.launchForBead({
            workspace: deps.workspace,
            repo: deps.repo ?? null,
            bead_id: root_bead_id
          })
        : null;
      await failure_notify?.needsHuman({
        bead_id: root_bead_id,
        failure_class,
        reason: terminal.reason,
        reason_detail: summary,
        // The cleanup retry (`[정리 재시도]`, UI-btsr §3.5) is a
        // post-merge cleanup button that does not exist yet at the merge
        // gate, so that class names the two exits it really has (spec §5.2).
        next_action: needsHumanNextAction(token),
        conversation,
        pr_url: intent?.subject?.pr_url ?? null,
        repo: deps.repo ?? null
      });
    };
    run().catch((err) => {
      log('needs_human notify failed for %s: %o', root_bead_id, err);
    });
  }

  /**
   * Whether this exact failure — same operation, same failure identity — was
   * already commented on. Both terminals are read: a `[머지]` re-click moves the
   * previous `terminal_reason` to `resumed_terminal`, and reading only the
   * current one would comment the same failure again on every re-click.
   *
   * The reason joins the `(op_id, failure_key)` pair the spec names because a
   * stop BEFORE any operation ran has neither of them: without it, the first
   * such terminal would silently swallow the comment of every later one.
   *
   * @param {any} intent
   * @param {string|null} op_id
   * @param {any} failure_key
   * @param {string} reason
   * @returns {number|null}
   */
  function priorCommentAt(intent, op_id, failure_key, reason) {
    for (const terminal of [
      intent?.terminal_reason,
      intent?.resumed_terminal
    ]) {
      if (!terminal || typeof terminal.comment_at !== 'number') {
        continue;
      }
      if (
        (terminal.op_id ?? null) !== (op_id ?? null) ||
        terminal.reason !== reason
      ) {
        continue;
      }
      const both_absent = !terminal.failure_key && !failure_key;
      if (both_absent || sameFailure(terminal.failure_key, failure_key)) {
        return terminal.comment_at;
      }
    }
    return null;
  }

  /**
   * Hand the failure to the Bead a human will open (UI-8w4t §4). Best-effort by
   * contract: the terminal is already durable, so a refused or absent `bd`
   * adapter is a log line, never a blocked completion.
   *
   * @param {string} root_bead_id
   * @param {any} intent
   * @param {any} queue
   * @param {any} terminal
   * @param {string|null} summary - The failing script's own line (spec §6),
   * already extracted by the caller from the evidence this terminal settled on.
   */
  function postFailureComment(root_bead_id, intent, queue, terminal, summary) {
    postCompletionComment(
      root_bead_id,
      completionFailureComment(intent, queue, terminal, summary)
    );
  }

  /**
   * @param {string} root_bead_id
   * @param {string} text
   */
  function postCompletionComment(root_bead_id, text) {
    if (typeof deps.bd?.comment !== 'function') {
      return;
    }
    const comment = deps.bd.comment;
    comment_chain = comment_chain
      .then(() => comment(root_bead_id, text))
      .then(
        () => undefined,
        (err) => {
          log(
            'completion failure comment failed for %s: %o',
            root_bead_id,
            err
          );
        }
      );
  }

  /**
   * Snapshot the durable inputs a re-run of the failed effect needs (UI-hk74
   * §3/§4). Read from the failing operation and the pinned subject rather than
   * from the caller, so a re-run after a restart works from the same evidence
   * the first run had.
   *
   * @param {any} intent
   * @param {any} queue
   * @param {{ failure_key?: any, continuation?: any, continuation_mismatch?: unknown, operation_id?: unknown }} extras
   */
  function autoResolutionOp(intent, queue, extras) {
    const op = intent?.active_op || null;
    const subject = intent?.subject || {};
    const cleanup = queue?.cleanup_failed?.[subject.bead_id] || null;
    return {
      completion_op_id: op?.op_id ?? null,
      failure_key: op?.failure_key ?? extras.failure_key ?? null,
      continuation: extras.continuation ?? null,
      continuation_mismatch:
        typeof extras.continuation_mismatch === 'string'
          ? extras.continuation_mismatch
          : null,
      operation_id:
        typeof extras.operation_id === 'string' ? extras.operation_id : null,
      head_sha: subject.head_sha ?? null,
      base_sha: subject.base_sha ?? null,
      merged_sha: subject.merged_sha ?? null,
      cleanup_cursor: typeof cleanup?.step === 'string' ? cleanup.step : null
    };
  }

  /**
   * The single entry point for "this completion effect failed" (UI-hk74 §4).
   * The §3 tables decide whether the saga stops for a human or parks in a
   * non-terminal phase that tries to resolve itself; `terminalize` is now only
   * this function's `human` branch.
   *
   * @param {string} root_bead_id
   * @param {string} reason
   * @param {string} stage
   * @param {any} [failure_key]
   * @param {any} [evidence]
   * @param {{ continuation?: any, continuation_mismatch?: unknown, operation_id?: unknown, observed_head_sha?: unknown }} [extras] - Re-run
   * inputs, plus `observed_head_sha`: the head THIS observation just read. The
   * automatic review lane binds its authority to that head (UI-hk74 §6.1), not
   * to the intent's pinned subject, which an undecidable gate never updates.
   */
  function settleFailure(
    root_bead_id,
    reason,
    stage,
    failure_key = null,
    evidence = null,
    extras = {}
  ) {
    // Every settled failure is a disposition that is not a transient GitHub
    // failure, so it ends the connection wait (UI-aui8 §3.7).
    endGithubWait(root_bead_id);
    const policy = classifyCompletionFailure(reason);
    if (policy.class === 'human') {
      terminalize(root_bead_id, reason, stage, failure_key, evidence);
      return;
    }
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[root_bead_id];
    if (!intent) {
      terminalize(root_bead_id, reason, stage, failure_key, evidence);
      return;
    }
    const existing = intent.auto_resolution;
    if (policy.class === 'retry') {
      // A re-run that fails again continues the SAME ladder. Reading the count
      // back from the record is what makes the cap survive the re-run leaving
      // `retrying` while its operation is in flight.
      const carried = existing?.class === 'retry' ? existing : null;
      const attempts = carried ? carried.attempts : 0;
      if (attempts >= COMPLETION_RETRY_MAX) {
        terminalize(
          root_bead_id,
          `retry_exhausted:${carried ? carried.origin_reason : reason}`,
          stage,
          failure_key,
          evidence
        );
        return;
      }
      const started = deps.store.startCompletionAutoResolution(deps.workspace, {
        root_bead_id,
        resolution: {
          class: 'retry',
          origin_reason: carried ? carried.origin_reason : reason,
          origin_stage: carried ? carried.origin_stage : stage,
          return_phase: policy.return_phase,
          attempts,
          next_at:
            now() +
            (VERIFY_ENV_REASONS.has(reason)
              ? 300_000
              : completionRetryDelayMs(attempts)),
          last_error: reason,
          op: carried
            ? carried.op
            : autoResolutionOp(intent, queue, { ...extras, failure_key })
        }
      });
      if (!started.ok) {
        terminalize(root_bead_id, reason, stage, failure_key, evidence);
        return;
      }
      notify();
      return;
    }
    const started = deps.store.startCompletionAutoResolution(deps.workspace, {
      root_bead_id,
      resolution: {
        class: policy.class,
        origin_reason: reason,
        origin_stage: stage,
        return_phase: policy.return_phase,
        attempts: 0,
        next_at: null,
        last_error: null,
        op: autoResolutionOp(intent, queue, { ...extras, failure_key })
      }
    });
    if (!started.ok) {
      terminalize(root_bead_id, reason, stage, failure_key, evidence);
      return;
    }
    if (policy.class === 'metadata_watch') {
      metadata_pass_checked.delete(root_bead_id);
    }
    notify();
  }

  /**
   * @param {any} gated
   * @param {any} [intent]
   * @returns {ObservedCompletionFact}
   */
  function factFromGate(gated, intent = null) {
    if (!gated || gated.ok !== true) {
      const reason = gated?.reason || 'completion_gate_unreadable';
      if (reason === GITHUB_UNREACHABLE) {
        return {
          state: 'github_wait',
          reason,
          failure_class: gated.failure_class ?? 'network',
          wait_point: gated.wait_point ?? 'gate_read'
        };
      }
      // A permanent failure of the first PR read pinned no head, so it holds
      // the root alone instead of ending the intent (UI-aui8 §3.6).
      if (gated?.head_unread === true) {
        return {
          state: 'github_wait',
          reason: GITHUB_HEAD_UNREADABLE,
          failure_class: gated.failure_class ?? 'unknown',
          wait_point: gated.wait_point ?? 'gate_read'
        };
      }
      return reason === 'pr_ref_unknown'
        ? { state: 'waiting', reason }
        : { state: 'undecidable', reason };
    }
    const verdict = gated.verdict || {};
    if (verdict.tier === 'merged') {
      return { state: 'completed', gated };
    }
    if (verdict.enabled === true) {
      return { state: 'green', gated };
    }
    const reason = verdict.reason;
    if (isPrHoldReason(reason)) {
      return { state: 'pr_hold', reason, gated };
    }
    if (verdict.base_badge === '충돌') {
      return { state: 'conflict', gated };
    }
    if (
      reason === 'verify_cmd_failed' ||
      VERIFY_ENV_REASONS.has(reason) ||
      (verdict.tier === 'verify' && verdict.gate_badge === '검증 실패')
    ) {
      const verify = gated.evidence?.verify;
      const retried =
        intent?.auto_resolution?.class === 'retry' &&
        intent.auto_resolution.attempts >= 1 &&
        intent.auto_resolution.op.head_sha === gated.subject.head_sha;
      const held = intent?.hold?.head_sha === gated.subject.head_sha;
      return {
        state:
          VERIFY_ENV_REASONS.has(reason) && !retried && !held
            ? 'undecidable'
            : 'verify_hold',
        reason,
        failure_key: createCompletionFailureKey({
          stage: 'verify',
          reason,
          subject_sha: gated.subject.head_sha,
          base_sha: gated.base_sha,
          evidence: { output_tail: verify?.output_tail }
        }),
        evidence: verify,
        op_id: verify?.operation_id ?? operationIdFromLogPath(verify?.log_path),
        gated
      };
    }
    if (typeof reason === 'string' && reason.startsWith('receipt_unbacked:')) {
      const code = reason.slice('receipt_unbacked:'.length);
      if (RECEIPT_HOLD_RESOLUTION.unresolvable.includes(code)) {
        // Nothing this server can observe later will change the baseline
        // difference (spec §4.1), so waiting is silence rather than patience:
        // the saga stops now, with the moved key as the evidence a person acts
        // on. The gate's own `receipt_unbacked:<code>` string is untouched.
        const detail = gated.evidence?.receipt?.details?.[0];
        const evidence =
          typeof detail === 'string' && detail.length > 0 ? detail : reason;
        return {
          state: 'undecidable',
          reason: `receipt_unresolvable:${code}`,
          terminal: true,
          failure_key: createCompletionFailureKey({
            stage: 'merge_gate',
            reason,
            subject_sha: gated.subject.head_sha,
            base_sha: gated.base_sha,
            evidence: { output_tail: evidence }
          }),
          evidence,
          gated
        };
      }
    }
    if (
      reason === 'verify_missing' ||
      reason === 'verify_sha_stale' ||
      reason === 'not_observed'
    ) {
      return { state: 'waiting', reason, gated };
    }
    return {
      state: 'undecidable',
      reason: reason || 'completion_gate_refused',
      gated
    };
  }

  /**
   * @param {string} root_bead_id
   * @param {any} intent
   * @param {any} queue
   * @returns {ObservedCompletionFact}
   */
  function cleanupFact(root_bead_id, intent, queue) {
    if (
      Array.isArray(queue.done) &&
      queue.done.some(
        (/** @type {any} */ entry) => entry?.bead_id === root_bead_id
      )
    ) {
      return { state: 'completed' };
    }
    const failure = queue.cleanup_failed?.[root_bead_id];
    if (!failure) {
      return { state: 'cleanup_pending', reason: 'cleanup_incomplete' };
    }
    const subject_sha = intent.subject.merged_sha || intent.subject.head_sha;
    const failure_key = createCompletionFailureKey({
      stage: failure.step || 'post_merge_cleanup',
      reason: failure.reason,
      subject_sha,
      base_sha: intent.subject.base_sha,
      evidence: { output_tail: failure.output_tail }
    });
    if (isCleanupResolutionFailure(failure)) {
      const condition_wait = cleanupConditionWait(
        queue,
        root_bead_id,
        conditionWait()
      );
      return {
        state: 'cleanup_repairable',
        source: 'verify',
        failure_key,
        evidence: failure,
        op_id: operationIdFromLogPath(failure.log_path),
        ...(condition_wait === null ? {} : { condition_wait })
      };
    }
    return { state: 'cleanup_pending', reason: 'cleanup_incomplete' };
  }

  /**
   * @param {string} root_bead_id
   * @param {any} intent
   * @returns {Promise<ObservedCompletionFact>}
   */
  async function observe(root_bead_id, intent) {
    if (
      intent.phase === 'retrying' &&
      VERIFY_ENV_REASONS.has(intent.auto_resolution?.origin_reason)
    ) {
      const fact = {
        state: /** @type {const} */ ('waiting'),
        reason: 'verify_retry_scheduled'
      };
      facts.set(root_bead_id, fact);
      return fact;
    }
    if (intent.active_op) {
      /** @type {ObservedCompletionFact} */
      const fact = { state: 'waiting', reason: 'completion_op_in_flight' };
      facts.set(root_bead_id, fact);
      return fact;
    }
    if (intent.phase === 'cleaning') {
      const fact = cleanupFact(
        root_bead_id,
        intent,
        deps.store.snapshot(deps.workspace)
      );
      facts.set(root_bead_id, fact);
      return fact;
    }
    const subject_bead_id = intent.subject.bead_id;
    if (typeof subject_bead_id !== 'string' || subject_bead_id.length === 0) {
      const fact = {
        state: /** @type {const} */ ('undecidable'),
        reason: 'completion_subject_missing'
      };
      facts.set(root_bead_id, fact);
      return fact;
    }
    let gated;
    const recheck = intent.followup_wait?.recheck;
    if (
      recheck &&
      !activeFollowupRecheck(
        deps.store.snapshot(deps.workspace),
        root_bead_id,
        now()
      )
    ) {
      return { state: 'undecidable', reason: 'followup_recheck_stopped' };
    }
    try {
      if (recheck?.operation_id === null) {
        const refreshed = await followupAtTurn(root_bead_id, intent);
        if (!refreshed) {
          return { state: 'undecidable', reason: 'followup_base_unconfirmed' };
        }
        intent = refreshed;
      }
      gated = await deps.prActions.completionGate(subject_bead_id, 'root');
    } catch (err) {
      log('completion gate failed for %s: %o', root_bead_id, err);
      gated = { ok: false, reason: 'completion_gate_spawn_failed' };
    }
    let fact = factFromGate(gated, intent);
    if (recheck && fact.state === 'green') {
      const verify = gated.evidence?.verify;
      const queue = deps.store.snapshot(deps.workspace);
      if (
        gated.target_base !== intent.target_base ||
        gated.base_sha !== intent.subject.base_sha ||
        !isDeepStrictEqual(gated.subject, intent.subject) ||
        verify?.ok !== true ||
        verify.head_sha !== intent.subject.head_sha ||
        !followupRecheckPassed(queue, root_bead_id, verify.operation_id, now())
      ) {
        fact = {
          state: 'verify_hold',
          reason: 'verify_not_run',
          failure_key: { reason: 'verify_not_run' },
          gated: { subject: intent.subject, base_sha: intent.subject.base_sha }
        };
      }
    }
    if (
      gated.ok === true &&
      !(
        fact.state === 'verify_hold' &&
        !recheck &&
        reverifyAuthority(deps.store.snapshot(deps.workspace), root_bead_id)
      ) &&
      (intent.subject.head_sha !== gated.subject.head_sha ||
        intent.subject.base_sha !== gated.subject.base_sha ||
        intent.subject.pr_url !== gated.subject.pr_url)
    ) {
      fact = { state: 'stale', gated };
    }
    if (
      fact.state === 'completed' &&
      !deps.store
        .snapshot(deps.workspace)
        .done.some((/** @type {any} */ entry) => entry.bead_id === root_bead_id)
    ) {
      fact = cleanupFact(
        root_bead_id,
        { ...intent, subject: gated.subject },
        deps.store.snapshot(deps.workspace)
      );
      fact.gated = gated;
    }
    facts.set(root_bead_id, fact);
    return fact;
  }

  /**
   * Re-read the gate for a root whose metadata was said to be corrected
   * (UI-hk74 §3/§5). The completion gate re-runs `checkReceipts` and the native
   * `spec_id` read, so "did the human fix it" needs no second reader.
   *
   * An unreadable gate — the bd read failing, most of all — leaves the phase
   * exactly where it is (§10). The wait is unbounded by design: nothing is
   * being consumed while it holds.
   *
   * @param {string} root_bead_id
   * @param {'pass'|'event'} source - `event` is the bd issue-change trigger
   * §5 names; `pass` is the coordinator's own reconciliation, capped at one
   * check per root per process.
   */
  async function runMetadataCheck(root_bead_id, source) {
    if (metadata_checks.has(root_bead_id)) {
      return;
    }
    if (source === 'pass') {
      if (metadata_pass_checked.has(root_bead_id)) {
        return;
      }
      metadata_pass_checked.add(root_bead_id);
    }
    metadata_checks.add(root_bead_id);
    try {
      const intent = deps.store.snapshot(deps.workspace).completion_intents?.[
        root_bead_id
      ];
      const resolution = intent?.auto_resolution;
      if (
        !intent ||
        intent.phase !== 'waiting_metadata' ||
        resolution?.class !== 'metadata_watch'
      ) {
        return;
      }
      // The merge driver can also re-open a review wait during this gate read.
      const stillWaiting = () => {
        const current = deps.store.snapshot(deps.workspace)
          .completion_intents?.[root_bead_id];
        return (
          current?.phase === 'waiting_metadata' &&
          current.auto_resolution?.origin_reason === resolution.origin_reason &&
          current.auto_resolution?.last_error === resolution.last_error &&
          current.subject.pr_url === intent.subject.pr_url &&
          current.subject.head_sha === intent.subject.head_sha
        );
      };
      let gated = null;
      try {
        gated = await deps.prActions.completionGate(
          intent.subject.bead_id,
          intent.subject.role
        );
      } catch (err) {
        log('metadata check failed for %s: %o', root_bead_id, err);
      }
      if (stillWaiting()) {
        applyMetadataGate(root_bead_id, intent, gated);
      }
    } finally {
      metadata_checks.delete(root_bead_id);
    }
  }

  /**
   * Apply an identity-checked gate result from the coordinator or merge queue.
   *
   * @param {string} root_bead_id
   * @param {import('./queue-store.js').CompletionIntent} intent
   * @param {any} gated
   */
  function applyMetadataGate(root_bead_id, intent, gated) {
    const resolution = intent.auto_resolution;
    if (
      intent.phase !== 'waiting_metadata' ||
      resolution?.class !== 'metadata_watch'
    ) {
      return;
    }
    if (gated?.ok !== true || gated.authority_unreadable === true) {
      if (
        !isMetadataWaitVerdict(resolution.last_error) &&
        resolution.last_error !== 'metadata_check_unreadable'
      ) {
        recordResolutionError(root_bead_id, 'metadata_check_unreadable');
      }
      return;
    }
    const fact = factFromGate(gated, intent);
    if (fact.state === 'undecidable') {
      if (fact.reason === 'mergeability_unknown') {
        return;
      }
      const again = classifyCompletionFailure(fact.reason);
      if (again.class === 'metadata_watch') {
        if (
          fact.reason !== (resolution.last_error ?? resolution.origin_reason)
        ) {
          recordResolutionError(root_bead_id, fact.reason || 'unknown');
        }
        return;
      }
      metadata_pass_checked.delete(root_bead_id);
      settleFailure(
        root_bead_id,
        fact.reason || 'ownership_undecidable',
        resolution.origin_stage,
        fact.failure_key,
        fact.evidence
      );
      return;
    }
    const cleared = deps.store.clearCompletionAutoResolution(deps.workspace, {
      root_bead_id,
      phase: 'gating'
    });
    if (cleared.ok) {
      metadata_pass_checked.delete(root_bead_id);
      notify();
    }
  }

  /**
   * @param {string} root_bead_id
   * @param {string} last_error
   */
  function recordResolutionError(root_bead_id, last_error) {
    const updated = deps.store.updateCompletionAutoResolution(deps.workspace, {
      root_bead_id,
      patch: { last_error }
    });
    if (updated.ok) {
      notify();
    }
  }

  /**
   * Re-run the gate for a retry whose original failure was a gate/verify spawn.
   *
   * The §3 durable inputs for this family are `head_sha` and `base_sha`, and
   * the gate re-runs on the subject they were copied from. A subject that has
   * MOVED since makes the pinned spawn moot — there is nothing left to re-run
   * for that commit — and the answer for it is the same `gating` the retry
   * would return to anyway, so it settles as success rather than burning the
   * remaining budget on a failure about a commit nobody is merging.
   *
   * @param {string} root_bead_id
   * @param {any} op - The pinned `auto_resolution.op`.
   * @returns {Promise<boolean>} Whether the gate produced a verdict at all.
   */
  async function retryGate(root_bead_id, op) {
    const intent = deps.store.snapshot(deps.workspace).completion_intents?.[
      root_bead_id
    ];
    if (!intent) {
      return false;
    }
    if (
      (typeof op?.head_sha === 'string' &&
        intent.subject.head_sha !== op.head_sha) ||
      (typeof op?.base_sha === 'string' &&
        intent.subject.base_sha !== op.base_sha)
    ) {
      return true;
    }
    try {
      const gated = await deps.prActions.completionGate(
        intent.subject.bead_id,
        intent.subject.role
      );
      const fact = factFromGate(gated, intent);
      if (fact.state === 'verify_hold') {
        await onAction(root_bead_id, { kind: 'hold', fact }, intent);
        return false;
      }
      return gated?.ok === true;
    } catch (err) {
      log('retry gate failed for %s: %o', root_bead_id, err);
      return false;
    }
  }

  /**
   * Read back the §3 success condition of one retry family. Each family names
   * a different durable record, so "it did not throw" is never the test.
   *
   * @param {CompletionRetryPolicy} policy
   * @param {any} before - Intent as it stood before the re-run.
   * @param {any} after_queue
   * @param {string} root_bead_id
   * @param {boolean} gate_ok
   */
  function retrySucceeded(policy, before, after_queue, root_bead_id, gate_ok) {
    const after = after_queue.completion_intents?.[root_bead_id];
    if (!after) {
      return false;
    }
    if (policy.effect === 'retry_cleanup') {
      return (
        after.active_op?.kind === 'retry_cleanup' ||
        after.phase === 'completed' ||
        (Array.isArray(after_queue.done) &&
          after_queue.done.some(
            (/** @type {any} */ entry) => entry?.bead_id === root_bead_id
          ))
      );
    }
    return gate_ok;
  }

  /**
   * Spend one delayed retry (UI-hk74 §3/§4). The budget is consumed BEFORE the
   * effect runs: a crash between the two must cost an attempt, or a re-run that
   * kills the process would loop forever at no charge.
   *
   * @param {string} root_bead_id
   */
  async function runRetry(root_bead_id) {
    const before_queue = deps.store.snapshot(deps.workspace);
    const before = before_queue.completion_intents?.[root_bead_id];
    const resolution = before?.auto_resolution;
    if (
      !before ||
      before.phase !== 'retrying' ||
      resolution?.class !== 'retry'
    ) {
      return;
    }
    // The failing operation is still journaled — `settleFailure` preserves it —
    // and retiring it is part of spending the attempt (review F1). Only the
    // exact op the record names may go; anything else is a live operation this
    // retry has no claim on, and the caller waits for it instead.
    const stale_op_id = before.active_op ? before.active_op.op_id : null;
    if (
      stale_op_id !== null &&
      stale_op_id !== resolution.op.completion_op_id
    ) {
      return;
    }
    const policy = classifyCompletionFailure(resolution.origin_reason).retry;
    if (!policy || policy.return_phase !== resolution.return_phase) {
      terminalize(
        root_bead_id,
        'auto_resolution_invalid',
        resolution.origin_stage,
        resolution.op.failure_key
      );
      return;
    }
    if (
      policy.effect === 'retry_cleanup' &&
      deps.prActions.isInFlight?.(root_bead_id)
    ) {
      return /** @type {const} */ ('cleanup_busy');
    }
    const attempts = resolution.attempts + 1;
    const bumped = deps.store.updateCompletionAutoResolution(deps.workspace, {
      root_bead_id,
      patch: {
        attempts,
        next_at:
          attempts < COMPLETION_RETRY_MAX
            ? now() + completionRetryDelayMs(attempts)
            : null,
        last_error: null
      },
      supersede_op_id: stale_op_id
    });
    if (!bumped.ok) {
      terminalize(
        root_bead_id,
        'auto_resolution_invalid',
        resolution.origin_stage,
        resolution.op.failure_key
      );
      return;
    }
    notify();
    // Every re-run reads the §3 durable inputs, never a fresh observation: the
    // record is what makes a retry after a restart repeat the SAME effect.
    const fact = { failure_key: resolution.op.failure_key, evidence: null };
    let gate_ok = false;
    if (policy.effect === 'retry_cleanup') {
      await startCleanupReplay(root_bead_id, fact);
    } else {
      gate_ok = await retryGate(root_bead_id, resolution.op);
    }
    const after_queue = deps.store.snapshot(deps.workspace);
    const after = after_queue.completion_intents?.[root_bead_id];
    if (!after || after.auto_resolution === null) {
      return;
    }
    if (
      retrySucceeded(policy, before, after_queue, root_bead_id, gate_ok) &&
      deps.store.clearCompletionAutoResolution(deps.workspace, {
        root_bead_id,
        phase: policy.return_phase
      }).ok
    ) {
      notify();
    }
  }

  /**
   * @typedef {{ head_sha: string, base_sha: string|null, reason: string, operation_id: string|null, log_path: string|null, summary: string|null, verify_repair?: string, reverify_cancelled?: boolean, rerun?: boolean }} HoldInput
   * `rerun` renews the hold of a root that is out of the queue, paused ones
   * included.
   */

  /**
   * Send the one `⏸️ 머지 보류` push of a hold. Fire-and-forget: the hold is
   * already written.
   *
   * @param {string} root_bead_id
   * @param {any} intent
   * @param {any} hold
   */
  function pushHold(root_bead_id, intent, hold) {
    if (typeof failure_notify?.hold !== 'function') {
      return;
    }
    try {
      Promise.resolve(
        failure_notify.hold({
          bead_id: root_bead_id,
          failure_class: PRE_MERGE_HOLD_NOTIFY_LABEL,
          reason: hold.reason,
          reason_detail: hold.summary,
          next_action: '수정 커밋 push(자동 재검증) 또는 [세션에서 이어가기]',
          pr_url: intent.subject.pr_url,
          repo: deps.repo ?? null
        })
      ).catch((err) => log('hold notify failed for %s: %o', root_bead_id, err));
    } catch (err) {
      log('hold notify failed for %s: %o', root_bead_id, err);
    }
  }

  /**
   * Write one verify-failure hold and, the first time for its head, announce
   * it: one timeline line, one Bead comment, one `⏸️ 머지 보류` push and the
   * conversation (UI-gske §3.5). Every hold goes through here — a gate
   * verdict and each end of a red-base wait alike — so the hold-entry
   * announcement stays exactly what it was (UI-ty6k §3, `first_hold`). The same
   * head held again by a check a person ran again gets the push alone.
   *
   * @param {string} root_bead_id
   * @param {HoldInput} input
   * @param {string} [repair_attempt_id]
   */
  function writeHold(root_bead_id, input, repair_attempt_id) {
    const queue = deps.store.snapshot(deps.workspace);
    const current = queue.completion_intents?.[root_bead_id];
    if (!current) {
      return;
    }
    const head_sha = input.head_sha;
    const no_seat = input.reason === SEAT_WAIT_EXPIRED;
    // A hold without a seat announced no failure, so the first real one on the
    // same head still has to.
    const first_hold =
      !current.hold ||
      current.hold.head_sha !== head_sha ||
      current.hold.comment_at === null;
    const at = now();
    // A check a person ran again can fail while the root waits elsewhere. The
    // hold names that last run, so it is not announced apart from this one. A
    // Worker that decides for itself tells nobody and counts its own runs.
    const rerun_id = current.worker_decision
      ? null
      : failedPersonRerun(queue.repo_operations ?? {}, input.operation_id);
    const operation_id = rerun_id ?? input.operation_id;
    const hold = {
      class: /** @type {const} */ ('pre_merge_hold'),
      cause: /** @type {const} */ ('verify_failure'),
      reason: input.reason,
      summary:
        (operation_id === null
          ? null
          : queue.repo_operations?.[operation_id]?.failure?.summary) ??
        input.summary,
      operation_id,
      log_path: rerun_id
        ? queue.repo_operations[rerun_id].log_path
        : input.log_path,
      head_sha,
      base_sha: input.base_sha,
      ...(input.verify_repair ? { verify_repair: input.verify_repair } : {}),
      at,
      comment_at: !first_hold ? current.hold.comment_at : no_seat ? null : at
    };
    const written = deps.store.holdCompletionIntent(deps.workspace, {
      root_bead_id,
      hold,
      repair_attempt_id,
      reverify_cancelled: input.reverify_cancelled,
      rerun: input.rerun
    });
    if (!written.ok) {
      return;
    }
    followup_pass_checked.delete(root_bead_id);
    notify();
    if (no_seat) {
      // The held operation wrote its line and sent its one notice.
      return;
    }
    if (current.worker_decision) {
      if (current.hold?.operation_id !== operation_id) {
        recordTimeline(
          root_bead_id,
          'merge_step',
          'verify:' + operation_id,
          '검증 중단 · ' + hold.reason + ' · 원인 수정과 관련 검사 통과 대기'
        );
      }
      return;
    }
    if (written.noticed === true) {
      announceHoldExit(
        root_bead_id,
        current,
        queue,
        hold,
        written.reverified === true
      );
      return;
    }
    if (!first_hold) {
      if (
        personRanAgain(
          queue.repo_operations ?? {},
          current.hold.operation_id,
          operation_id
        )
      ) {
        // What a person asked for stopped again (UI-n22x). The hold names this
        // run from now on, so the next look at it says nothing.
        recordTimeline(
          root_bead_id,
          'merge_step',
          `hold-rerun:${operation_id}`,
          `머지 보류 — 다시 실행한 검증 실패 · ${hold.reason}`
        );
        pushHold(root_bead_id, current, hold);
      }
      return;
    }
    recordTimeline(
      root_bead_id,
      'merge_step',
      `hold:${head_sha}`,
      `머지 보류 — 검증 실패 · ${hold.reason}`
    );
    postCompletionComment(
      root_bead_id,
      completionHoldComment(current, queue, hold)
    );
    pushHold(root_bead_id, current, hold);
    if (hold.cause === 'verify_failure') {
      launchHoldReturn(root_bead_id).catch((err) => {
        log('hold conversation launch failed for %s: %o', root_bead_id, err);
      });
    }
  }

  /**
   * Hold a root again on the failed check a person had asked for (UI-n22x). The
   * root left the merge queue with its first hold, so no gate looks at it and
   * only the operation says that the rerun is over.
   *
   * @param {string} root_bead_id
   */
  function holdFailedRerun(root_bead_id) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents[root_bead_id];
    const operation_id = failedPersonRerun(
      queue.repo_operations,
      intent?.hold?.operation_id
    );
    const operation = operation_id && queue.repo_operations[operation_id];
    if (
      !operation ||
      !operation.verify_head_shas.includes(intent.hold.head_sha)
    ) {
      return;
    }
    writeHold(root_bead_id, {
      head_sha: intent.hold.head_sha,
      base_sha: operation.effective_base_sha,
      reason: operation.failure?.code || 'verify_failed',
      operation_id,
      log_path: operation.log_path,
      summary: null,
      rerun: true
    });
  }

  /**
   * Let a held commit go once the check a person asked for again passed
   * (UI-n22x). Nothing is granted with it: the ordinary enrollment brings the
   * root back while merging is on, and the merge gate judges it from the start.
   *
   * @param {string} root_bead_id
   */
  function releasePassedRerun(root_bead_id) {
    const { completion_intents, repo_operations } = deps.store.snapshot(
      deps.workspace
    );
    const hold = completion_intents[root_bead_id]?.hold;
    const operation_id = passedPersonRerun(repo_operations, hold);
    if (
      operation_id === null ||
      !deps.store.releaseCompletionHold(deps.workspace, {
        root_bead_id,
        head_sha: hold.head_sha
      }).ok
    ) {
      return;
    }
    recordTimeline(
      root_bead_id,
      'merge_step',
      `hold-release:${operation_id}`,
      '머지 보류 해제 — 다시 실행한 검증 통과'
    );
    notify();
  }

  /**
   * @param {string} root_bead_id
   * @param {string} reason
   */
  function cancelReverify(root_bead_id, reason) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents[root_bead_id];
    const hold = intent?.followup_wait?.recheck
      ? holdFromWait(queue, intent, null)
      : intent?.hold;
    if (hold && reverifyAuthority(queue, root_bead_id)) {
      writeHold(root_bead_id, { ...hold, reason, reverify_cancelled: true });
    }
  }

  /**
   * Take the root of a held PR out of the queue (UI-yvny §1), in a phase
   * enrollment brings back.
   *
   * @param {string} root_bead_id
   */
  function leaveQueue(root_bead_id) {
    endGithubWait(root_bead_id);
    if (deps.store.leaveMergeQueue(deps.workspace, root_bead_id).ok) {
      notify();
    }
  }

  /**
   * Announce that a wait entered from a hold went back to the hold (UI-nqbx
   * §4.3): the hold-entry bundle — timeline, comment, push — once per (PR,
   * head), claimed by the hold write itself, then the return conversation the
   * same write requested.
   *
   * @param {string} root_bead_id
   * @param {any} current - The intent before the hold write.
   * @param {any} queue
   * @param {any} hold
   * @param {boolean} reverified
   */
  function announceHoldExit(root_bead_id, current, queue, hold, reverified) {
    recordTimeline(
      root_bead_id,
      'merge_step',
      `${reverified ? 'reverify-exit' : 'hold-exit'}:${current.subject.pr_url ?? '-'}:${hold.head_sha}`,
      hold.reason.startsWith(AUTO_REVERIFY_CANCELLED)
        ? hold.reason
        : `머지 보류 — 검증 실패 · ${hold.reason}`
    );
    postCompletionComment(
      root_bead_id,
      completionHoldComment(current, queue, hold)
    );
    pushHold(root_bead_id, current, hold);
    launchHoldReturn(root_bead_id).catch((err) => {
      log('hold return launch failed for %s: %o', root_bead_id, err);
    });
  }

  /**
   * Launch the pending hold-return conversation once (UI-nqbx §4.3). The
   * request stays on the record until a launch is confirmed: a conversation
   * of the row opened since the request spends it, a window still open defers
   * it, and a launch that did not happen leaves it for a later pass without
   * any write.
   *
   * @param {string} root_bead_id
   * @returns {Promise<void>}
   */
  async function launchHoldReturn(root_bead_id) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents[root_bead_id];
    if (
      // A conversation has no failure to look at, and may not submit the check.
      intent?.hold?.reason === SEAT_WAIT_EXPIRED ||
      (intent?.worker_decision && !verificationStop(queue, root_bead_id))
    ) {
      return;
    }
    if (
      typeof failure_conversation?.launchForBead !== 'function' ||
      typeof deps.store.spendCompletionHoldReturn !== 'function' ||
      hold_return_flights.has(root_bead_id)
    ) {
      return;
    }
    const { request, state } = completionHoldReturnState(
      deps.store.snapshot(deps.workspace),
      root_bead_id
    );
    if (!request || state === 'deferred') {
      return;
    }
    if (state === 'due') {
      hold_return_flights.add(root_bead_id);
      /** @type {any} */
      let outcome = null;
      try {
        outcome = await failure_conversation.launchForBead({
          workspace: deps.workspace,
          repo: deps.repo ?? null,
          bead_id: root_bead_id
        });
      } catch (err) {
        log('hold return launch failed for %s: %o', root_bead_id, err);
      } finally {
        hold_return_flights.delete(root_bead_id);
      }
      const spent =
        outcome?.session === 'launched' ||
        outcome?.launched === true ||
        (outcome?.session === 'not_launched' &&
          (outcome.reason === 'disabled' ||
            outcome.reason === 'no_terminal_failure'));
      if (!spent) {
        return;
      }
    }
    if (
      deps.store.spendCompletionHoldReturn(deps.workspace, {
        root_bead_id,
        requested_at: request.requested_at
      }).ok
    ) {
      notify();
    }
  }

  /**
   * @param {string} root_bead_id
   * @param {HoldInput} plain
   * @param {string|null} head_ref
   */
  async function repairOrHold(root_bead_id, plain, head_ref) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[root_bead_id];
    if (!intent || intent.subject.head_sha !== plain.head_sha) {
      return;
    }
    const pr_url = intent.subject.pr_url;
    const repair = queue.verify_repairs?.[pr_url];
    if (repair?.reservation) {
      return;
    }
    if (!deps.verifyRepair || intent.hold?.head_sha === plain.head_sha) {
      writeHold(root_bead_id, plain);
      return;
    }
    const operation =
      plain.operation_id === null
        ? null
        : queue.repo_operations?.[plain.operation_id];
    const failed_candidate =
      operation?.effective_base_sha === plain.base_sha &&
      operation.verify_head_shas.includes(plain.head_sha);
    const count = repair?.count ?? 0;
    let reason =
      count >= VERIFY_REPAIR_CAP
        ? '한도 도달'
        : queue.auto_merge !== true
          ? '띄우지 못함: 자동 머지 꺼짐'
          : !failed_candidate || !retriedScriptFailure(operation)
            ? `띄우지 못함: ${operation?.failure?.code || plain.reason}`
            : !head_ref || !pr_url
              ? '띄우지 못함: PR 브랜치 확인 실패'
              : null;
    if (reason === null && head_ref) {
      const refusal = await deps.verifyRepair.refusal(
        root_bead_id,
        pr_url,
        head_ref,
        plain.head_sha
      );
      if (refusal === null) {
        const reserved = deps.store.reserveVerifyRepair(deps.workspace, {
          pr_url,
          repo: deps.repo ?? deps.workspace,
          bead_id: root_bead_id,
          attempt_id: `${root_bead_id}-verify-${randomUUID()}`,
          head_sha: plain.head_sha,
          head_ref,
          hold: {
            ...plain,
            summary: operation?.failure?.summary || plain.summary,
            log_path: plain.log_path || operation?.log_path || null,
            class: 'pre_merge_hold',
            cause: 'verify_failure',
            at: now(),
            comment_at: null
          },
          cap: VERIFY_REPAIR_CAP
        });
        if (reserved.ok) {
          notify();
          deps.verifyRepair.kick();
          return;
        }
      }
      reason = `띄우지 못함: ${refusal || '예약 상태 변경'}`;
    }
    writeHold(root_bead_id, {
      ...plain,
      verify_repair: `무인 수리: ${count}회 시도 — ${reason}`
    });
  }

  /**
   * @param {string} pr_url
   * @param {import('./queue-store.js').VerifyRepair} repair
   * @param {string|null} refusal
   */
  function holdVerifyRepair(pr_url, repair, refusal) {
    const reservation = repair.reservation;
    if (!reservation || !reservation.hold.head_sha) {
      return;
    }
    const current = deps.store.snapshot(deps.workspace).verify_repairs?.[
      pr_url
    ];
    if (current?.reservation?.attempt_id !== reservation.attempt_id) {
      return;
    }
    const reason =
      refusal === null
        ? '수정 없음 · 정식 검증 대기'
        : reservation.launched
          ? refusal
          : `띄우지 못함: ${refusal}`;
    writeHold(
      repair.bead_id,
      {
        ...reservation.hold,
        head_sha: reservation.head_sha,
        verify_repair: `무인 수리: ${current.count}회 시도 — ${reason}`
      },
      reservation.attempt_id
    );
  }

  /**
   * The hold a gate verdict names. A head whose red-base wait ended on a moved
   * base carries the one re-verify's tail (UI-ty6k §4.2): that verdict is the
   * re-verify.
   *
   * @param {any} intent
   * @param {any} fact
   * @returns {HoldInput}
   */
  function holdFromFact(intent, fact) {
    const head_sha = fact.gated.subject.head_sha;
    const wait = intent?.followup_wait;
    const reverified =
      wait?.outcome === 'base_moved' && wait.head_sha === head_sha;
    return {
      head_sha,
      base_sha: fact.gated.base_sha,
      reason: !reverified
        ? fact.failure_key.reason
        : wait.from_hold === true
          ? `${fact.failure_key.reason}:${holdExitTail('reverify_failed')}`
          : `${fact.failure_key.reason}:후속 ${wait.links.join(',')} 착지 뒤 재검증 실패`,
      operation_id: fact.op_id ?? null,
      log_path: fact.evidence?.log_path ?? null,
      summary: completionFailureSummary(fact.evidence)
    };
  }

  /**
   * The reason tail a wait entered from a hold ends with (UI-nqbx §4.3).
   *
   * @param {'reverify_failed'|'linked_followups_settled_base_unchanged'|'wait_limit'|'base_verify_not_script_failed'} token
   * @returns {string}
   */
  function holdExitTail(token) {
    return `대기 종료: ${token}`;
  }

  /**
   * The hold a red-base wait ends in when no fresh gate verdict stands behind
   * it (UI-ty6k §4.2): the PR's own failed verify the wait was opened on, with
   * the exit's `tail` after its reason.
   *
   * @param {any} queue
   * @param {any} intent
   * @param {string|null} tail
   * @returns {HoldInput}
   */
  function holdFromWait(queue, intent, tail) {
    const resolution = intent.auto_resolution;
    const operation_id =
      typeof resolution?.op?.operation_id === 'string'
        ? resolution.op.operation_id
        : null;
    const operation =
      operation_id === null ? null : queue.repo_operations?.[operation_id];
    const origin =
      typeof resolution?.origin_reason === 'string' &&
      resolution.origin_reason.length > 0
        ? resolution.origin_reason
        : 'script_failed';
    return {
      head_sha: intent.followup_wait?.head_sha ?? intent.subject.head_sha,
      base_sha: intent.followup_wait?.base_sha ?? intent.subject.base_sha,
      reason: tail === null ? origin : `${origin}:${tail}`,
      operation_id,
      log_path:
        typeof operation?.log_path === 'string' ? operation.log_path : null,
      summary: null
    };
  }

  /**
   * @param {any} operation
   * @returns {boolean}
   */
  function retriedScriptFailure(operation) {
    return retriedScriptFailureIn(operation, deps.repo ?? deps.workspace);
  }

  /**
   * Whether one linked follow-up is still live. An unreadable Bead counts as
   * settled (UI-ty6k §4.4) — the wait never outlives what it cannot read.
   *
   * @param {string} bead_id
   * @returns {Promise<boolean>}
   */
  async function followupLive(bead_id) {
    if (typeof deps.bd?.findIssue !== 'function') {
      return false;
    }
    try {
      const issue = await deps.bd.findIssue(bead_id);
      return (
        typeof issue?.status === 'string' &&
        FOLLOWUP_LIVE_STATUSES.has(issue.status)
      );
    } catch (err) {
      log('follow-up read failed for %s: %o', bead_id, err);
      return false;
    }
  }

  /**
   * The live follow-ups a failed verify links to (UI-ty6k §4.1 3단계): the
   * root's `base_red_followup` ids — same rig, not itself, malformed ones
   * dropped — and the operation's own repair handoff Bead.
   *
   * @param {string} root_bead_id
   * @param {any} operation
   * @returns {Promise<{links:string[],declared:boolean}>}
   */
  async function liveFollowupLinks(root_bead_id, operation) {
    /** @type {Record<string, any>|null} */
    let root_issue = null;
    if (typeof deps.bd?.findIssue === 'function') {
      try {
        root_issue = await deps.bd.findIssue(root_bead_id);
      } catch (err) {
        log('follow-up link read failed for %s: %o', root_bead_id, err);
      }
    }
    const declared = root_issue?.metadata?.[BASE_RED_FOLLOWUP_KEY];
    const candidates = followupLinkIds(root_bead_id, [
      ...(typeof declared === 'string' ? declared.split(',') : []),
      operation?.recovery?.handoff?.handoff_bead_id
    ]);
    /** @type {string[]} */
    const live = [];
    for (const bead_id of candidates) {
      if (await followupLive(bead_id)) {
        live.push(bead_id);
      }
    }
    return {
      links: live,
      declared:
        !root_issue ||
        holdLinkIds(root_bead_id, declared).some((id) => live.includes(id))
    };
  }

  /**
   * Move a live red-base wait's follow-ups out of serial lanes (UI-5gf9): the
   * root's `pr_wait` row holds its lane, so a follow-up waiting there could
   * never start. Idempotent — a wait with nothing to move writes nothing —
   * so the wait's start and every re-read may call it.
   *
   * @param {string} root_bead_id
   */
  function moveFollowupsOutOfSerialLanes(root_bead_id) {
    if (typeof deps.store.moveFollowupsToParallel !== 'function') {
      return;
    }
    const result = deps.store.moveFollowupsToParallel(deps.workspace, {
      root_bead_id
    });
    if (!result.ok || result.moved.length === 0) {
      return;
    }
    const moved = result.moved
      .map(
        (/** @type {{ bead_id: string, lane_id: string }} */ item) =>
          `${item.bead_id}(${item.lane_id})`
      )
      .join(', ');
    // The summary is capped, so the direction and count lead and the full
    // list also rides in `detail`.
    recordTimeline(
      root_bead_id,
      'merge_step',
      `lane:${now()}`,
      `머지 대기 — 후속 ${result.moved.length}건 직렬 레인 → 병렬 레인으로 옮김: ${moved}`,
      moved
    );
    notify();
  }

  /**
   * Start the base-only verify for one wait, or null when nothing started.
   *
   * @param {string} root_bead_id
   * @param {string} target_base
   * @param {string} base_sha
   * @returns {Promise<{ operation_id: string, timeout_ms: number|null }|null>}
   */
  async function startBaseVerify(root_bead_id, target_base, base_sha) {
    if (typeof deps.prActions.startCompletionBaseVerify !== 'function') {
      return null;
    }
    try {
      const started = await deps.prActions.startCompletionBaseVerify(
        root_bead_id,
        { target_base, base_sha }
      );
      return started?.ok === true && typeof started.operation_id === 'string'
        ? {
            operation_id: started.operation_id,
            timeout_ms:
              typeof started.timeout_ms === 'number' ? started.timeout_ms : null
          }
        : null;
    } catch (err) {
      log('base-only verify start failed for %s: %o', root_bead_id, err);
      return null;
    }
  }

  /**
   * Apply the base-only verify's result to a wait still at `base_verifying`
   * for `head_sha` (UI-ty6k §4.1 5단계): the base failing too opens the wait
   * proper, with its 48-hour deadline; anything else — a pass, a timeout, no
   * result — is the hold the failure would have been without it.
   *
   * @param {string} root_bead_id
   * @param {string} head_sha
   * @param {{ state?: string, reason?: string }|null} verdict
   * @param {HoldInput|null} plain - The fact's own hold, when the caller has it.
   */
  async function settleBaseVerify(root_bead_id, head_sha, verdict, plain) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[root_bead_id];
    const wait = intent?.followup_wait;
    if (
      !intent ||
      intent.phase !== 'waiting_followup' ||
      !wait ||
      wait.head_sha !== head_sha ||
      wait.stage !== 'base_verifying'
    ) {
      return;
    }
    if (verdict?.state === 'failed' && verdict.reason === 'script_failed') {
      const updated = deps.store.updateCompletionFollowupWait(deps.workspace, {
        root_bead_id,
        head_sha,
        from_stage: 'base_verifying',
        patch: {
          stage: 'waiting',
          deadline_at: now() + PRE_MERGE_WAIT_LIMIT_MS
        }
      });
      if (updated.ok) {
        recordTimeline(
          root_bead_id,
          'merge_step',
          `wait:${head_sha}`,
          updated.queue.completion_intents[root_bead_id]?.followup_wait
            ?.from_hold === true
            ? `머지 대기 — 보류 중 후속 ${wait.links.join(', ')} 연결 · base도 검증 실패 · 착지 대기`
            : `머지 대기 — base도 검증 실패 · 후속 ${wait.links.join(', ')} 착지 대기`
        );
        notify();
      }
      return;
    }
    const hold =
      plain ??
      holdFromWait(
        queue,
        intent,
        wait.from_hold === true
          ? holdExitTail('base_verify_not_script_failed')
          : null
      );
    if (verdict?.reason === 'repo_operation_cancelled') {
      writeHold(root_bead_id, { ...hold, reason: verdict.reason });
      return;
    }
    if (wait.from_hold === true || !deps.verifyRepair) {
      writeHold(root_bead_id, hold);
      return;
    }
    const head_ref = await deps.verifyRepair.headRef?.(
      root_bead_id,
      intent.subject.pr_url
    );
    await repairOrHold(root_bead_id, hold, head_ref ?? null);
  }

  /**
   * Judge one verify-failure hold against the red-base wait (UI-ty6k §4.1),
   * in the contract's order: a retried `script_failed` → a (PR, head) not yet
   * spent → at least one live linked follow-up → the pinned base failing on
   * its own. The first step that fails is the hold this failure always was.
   *
   * @param {string} root_bead_id
   * @param {any} fact - The `verify_hold` fact.
   */
  async function enterFollowupWait(root_bead_id, fact) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[root_bead_id];
    if (!intent) {
      return;
    }
    const plain = holdFromFact(intent, fact);
    if (fact.failure_key?.reason === SEAT_WAIT_EXPIRED) {
      // Nothing ran, so there is neither a failure to repair nor a red base.
      writeHold(root_bead_id, { ...plain, reason: SEAT_WAIT_EXPIRED });
      return;
    }
    if (intent.followup_wait?.recheck) {
      writeHold(root_bead_id, plain);
      return;
    }
    const operation =
      typeof fact.op_id === 'string'
        ? queue.repo_operations?.[fact.op_id]
        : null;
    const head_sha = plain.head_sha;
    const base_sha = plain.base_sha;
    const spent = (intent.followup_waits || []).some(
      (/** @type {any} */ item) =>
        item.pr_url === intent.subject.pr_url && item.head_sha === head_sha
    );
    if (
      fact.failure_key?.reason !== 'script_failed' ||
      !retriedScriptFailure(operation) ||
      spent ||
      typeof base_sha !== 'string' ||
      head_sha !== intent.subject.head_sha
    ) {
      await repairOrHold(root_bead_id, plain, fact.gated.head_ref ?? null);
      return;
    }
    const { links, declared } = await liveFollowupLinks(
      root_bead_id,
      operation
    );
    if (links.length === 0) {
      await repairOrHold(root_bead_id, plain, fact.gated.head_ref ?? null);
      return;
    }
    const begun = deps.store.beginCompletionFollowupWait(deps.workspace, {
      root_bead_id,
      wait: {
        head_sha,
        base_sha,
        links,
        ...(declared ? { declared: true } : {}),
        base_op_id: null,
        at: now(),
        deadline_at: null,
        stage: 'base_verifying',
        outcome: null
      },
      resolution: {
        class: 'base_red_followup',
        origin_reason: fact.failure_key.reason,
        origin_stage: fact.failure_key.stage || 'verify',
        return_phase: 'gating',
        attempts: 0,
        next_at: null,
        last_error: null,
        op: autoResolutionOp(intent, queue, {
          failure_key: fact.failure_key,
          operation_id: fact.op_id
        })
      }
    });
    if (!begun.ok) {
      await repairOrHold(root_bead_id, plain, fact.gated.head_ref ?? null);
      return;
    }
    followup_pass_checked.delete(root_bead_id);
    notify();
    moveFollowupsOutOfSerialLanes(root_bead_id);
    const started = await startBaseVerify(
      root_bead_id,
      intent.target_base,
      base_sha
    );
    if (started === null) {
      // §4.4: a base checkout that cannot run is the hold.
      await repairOrHold(root_bead_id, plain, fact.gated.head_ref ?? null);
      return;
    }
    // Durable before the wait: a restart adopts this operation instead of
    // starting the base-only verify again.
    const recorded = deps.store.updateCompletionFollowupWait(deps.workspace, {
      root_bead_id,
      head_sha,
      from_stage: 'base_verifying',
      patch: { base_op_id: started.operation_id }
    });
    if (!recorded.ok) {
      return;
    }
    notify();
    /** @type {any} */
    let verdict = null;
    if (typeof deps.prActions.awaitCompletionBaseVerify === 'function') {
      try {
        verdict = await deps.prActions.awaitCompletionBaseVerify(
          started.operation_id,
          { base_sha, timeout_ms: started.timeout_ms }
        );
      } catch (err) {
        log('base-only verify read failed for %s: %o', root_bead_id, err);
      }
    }
    await settleBaseVerify(root_bead_id, head_sha, verdict, plain);
  }

  /**
   * Pick a `base_verifying` wait back up (UI-ty6k §4.2 재시작): a result the
   * ledger already holds settles it; an operation still running is left to
   * the operation coordinator, whose settlement the next pass reads; a wait
   * that never recorded its operation starts it again, and the ledger adopts
   * one of the same identity.
   *
   * @param {string} root_bead_id
   * @param {any} queue
   * @param {any} intent
   */
  async function resumeBaseVerify(root_bead_id, queue, intent) {
    const wait = intent.followup_wait;
    const operation =
      typeof wait.base_op_id === 'string'
        ? queue.repo_operations?.[wait.base_op_id]
        : null;
    if (
      typeof wait.base_op_id === 'string' &&
      (!operation ||
        operation.execution_hold ||
        operation.kind !== 'verify' ||
        operation.target !== 'base_only' ||
        operation.target_sha !== wait.base_sha ||
        operation.effective_base_sha !== wait.base_sha)
    ) {
      endWaitInHold(root_bead_id, '기준 커밋 검증 결과 미확인');
      return;
    }
    if (operation?.state === 'cancelled') {
      await settleBaseVerify(
        root_bead_id,
        wait.head_sha,
        {
          state: 'failed',
          reason: heldForSeat(operation)
            ? SEAT_WAIT_EXPIRED
            : 'repo_operation_cancelled'
        },
        null
      );
      return;
    }
    if (operation?.state === 'succeeded' || operation?.state === 'failed') {
      await settleBaseVerify(
        root_bead_id,
        wait.head_sha,
        {
          state: operation.state,
          reason:
            operation.state === 'failed'
              ? operation.failure?.code || 'verify_failed'
              : operation.state
        },
        null
      );
      return;
    }
    if (operation) {
      return;
    }
    const started = await startBaseVerify(
      root_bead_id,
      intent.target_base,
      wait.base_sha
    );
    if (started === null) {
      await settleBaseVerify(root_bead_id, wait.head_sha, null, null);
      return;
    }
    if (
      deps.store.updateCompletionFollowupWait(deps.workspace, {
        root_bead_id,
        head_sha: wait.head_sha,
        from_stage: 'base_verifying',
        patch: { base_op_id: started.operation_id }
      }).ok
    ) {
      notify();
    }
  }

  /**
   * End a red-base wait in the hold, with the exit's reason tail.
   *
   * @param {string} root_bead_id
   * @param {string|null} tail
   */
  function endWaitInHold(root_bead_id, tail) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[root_bead_id];
    if (!intent || intent.phase !== 'waiting_followup') {
      return;
    }
    writeHold(root_bead_id, holdFromWait(queue, intent, tail));
  }

  const repo = deps.repo ?? deps.workspace;
  /** @param {string[]} args */
  function gitRun(args) {
    const options = { cwd: repo, timeout_ms: GH_CALL_TIMEOUT_MS };
    return deps.gitRun
      ? deps.gitRun(args, options)
      : runShell('git', args, options);
  }

  /**
   * The accepted tip already contains the repair. Advancing only to a
   * descendant preserves that proof even after a preceding PR has merged.
   *
   * @param {string} bead_id
   * @param {any} intent
   */
  async function followupAtTurn(bead_id, intent) {
    const pinned = await deps.resolveBase?.({ force: true });
    if (
      !pinned?.ok ||
      pinned.base !== intent.target_base ||
      !/^[a-f0-9]{40}$/i.test(pinned.base_oid)
    ) {
      return null;
    }
    const base_sha = pinned.base_oid.toLowerCase();
    const prior = intent.subject.base_sha;
    if (base_sha === prior) {
      return intent;
    }
    if (
      !/^[a-f0-9]{40}$/.test(prior) ||
      (await gitRun(['merge-base', '--is-ancestor', prior, base_sha])).code !==
        0
    ) {
      return null;
    }
    const policy = await resolveRepoOps({ repo, sha: base_sha, gitRun });
    if (!policy.verify || policy.base !== pinned.base) {
      return null;
    }
    const changed = deps.store.advanceFollowupBase(deps.workspace, {
      bead_id,
      expect: intent,
      base_sha,
      script_path: policy.verify.script,
      script_blob_sha: policy.verify.blob_sha
    });
    return changed.ok ? changed.queue.completion_intents[bead_id] : null;
  }

  /**
   * @param {FollowupScan} scan
   * @param {string} id
   */
  function readLink(scan, id) {
    return scanOnce(scan, 'issue:' + id, async () => deps.bd?.findIssue?.(id));
  }

  /**
   * @param {FollowupScan} scan
   * @param {RepairOrigin} origin
   * @param {string} before
   * @param {string} current
   */
  async function landedRepair(scan, origin, before, current) {
    const issue = await readLink(scan, origin.id);
    if (
      !issue ||
      issue.status !== 'closed' ||
      !matchesOrigin(
        origin,
        issue,
        await scanOnce(scan, 'deps:' + origin.id, async () =>
          deps.bd?.listDeps?.(origin.id)
        )
      )
    ) {
      return null;
    }
    const md = issue.metadata;
    const receipt = parseExecReceipt(md.exec_receipt);
    if (
      !receipt ||
      !ADMISSION_RECEIPT_RE.test(md.impl_review) ||
      md.impl_review.startsWith('skipped@') ||
      md.impl_review.split('@')[1].toLowerCase() !== receipt.sha ||
      receipt.sha === before ||
      (issue.close_reason &&
        /cancel|discard|no.change|wontfix|폐기|취소|수정 없/i.test(
          issue.close_reason
        ))
    ) {
      return null;
    }
    const queue = deps.store.snapshot(deps.workspace);
    if (
      Object.values(queue.discard_operations).some(
        (/** @type {any} */ op) => op.bead_id === origin.id
      )
    ) {
      return null;
    }
    const sha = receipt.sha;
    return scanOnce(scan, `landed:${before}:${sha}:${current}`, async () => {
      for (const [ancestor, descendant] of [
        [before, sha],
        [sha, current]
      ]) {
        const { code } = await gitRun([
          'merge-base',
          '--is-ancestor',
          ancestor,
          descendant
        ]);
        if (code === 1) {
          return descendant === current ? false : null;
        }
        if (code !== 0) {
          throw new Error('ancestry_unavailable');
        }
      }
      return sha;
    });
  }

  /**
   * @param {string} root_bead_id
   * @param {'pass'|'event'} source
   * @param {FollowupScan} [scan]
   */
  async function checkFollowupWait(root_bead_id, source, scan = new Map()) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[root_bead_id];
    const wait = intent?.followup_wait;
    if (
      !intent ||
      intent.phase !== 'waiting_followup' ||
      intent.auto_resolution?.class !== 'base_red_followup' ||
      !wait
    ) {
      followup_pass_checked.delete(root_bead_id);
      return;
    }
    // Only the script supervisor can expire an active progress verification.
    const progress_verify =
      wait.stage === 'base_verifying' &&
      typeof wait.base_op_id === 'string' &&
      queue.repo_operations?.[wait.base_op_id]?.timeout_mode === 'progress';
    const deadline_at =
      typeof wait.deadline_at === 'number'
        ? wait.deadline_at
        : wait.at + PRE_MERGE_WAIT_LIMIT_MS;
    if (!progress_verify && now() >= deadline_at) {
      endWaitInHold(
        root_bead_id,
        wait.from_hold === true
          ? holdExitTail('wait_limit')
          : '대기 상한 48시간'
      );
      return;
    }
    if (wait.stage === 'base_verifying') {
      moveFollowupsOutOfSerialLanes(root_bead_id);
      await resumeBaseVerify(root_bead_id, queue, intent);
      return;
    }
    /**
     * @param {string} reason
     * @param {boolean} [retry]
     */
    function skip(reason, retry = false) {
      if (retry) {
        followup_pass_checked.delete(root_bead_id);
      }
      const seq = `wait-skip:${wait.at}:${reason}`;
      if (followup_skip.get(root_bead_id) === seq) {
        return;
      }
      followup_skip.set(root_bead_id, seq);
      recordTimeline(
        root_bead_id,
        'merge_step',
        seq,
        `후속 대기 유지 · ${reason}`
      );
    }
    if (
      !queue.auto_merge ||
      queue.repo_ops_opt_out.verify ||
      queue.merge_shelved[root_bead_id] ||
      intent.active_op ||
      intent.subject.merged_sha ||
      wait.stage !== 'waiting' ||
      wait.outcome !== null ||
      queue.merge_queue.some(
        (/** @type {any} */ row) => row.bead_id === root_bead_id
      )
    ) {
      skip(
        !queue.auto_merge
          ? '자동 머지 중지'
          : queue.repo_ops_opt_out.verify
            ? '자동 검증 제외'
            : '대기 상태 변경',
        true
      );
      return;
    }
    const failed_id = intent.auto_resolution.op.operation_id;
    const failed = queue.repo_operations[failed_id];
    const base = queue.repo_operations[wait.base_op_id];
    const key = confirmedFailureKey(failed, repo);
    const group =
      key &&
      !wait.declared &&
      !wait.from_hold &&
      base?.target === 'base_only' &&
      base.target_sha === wait.base_sha &&
      key === confirmedFailureKey(base, repo) &&
      failed.target_base === intent.target_base &&
      failed.effective_base_sha === wait.base_sha
        ? ((
            await scanOnce(scan, 'origins', async () =>
              repairOrigins(queue, repo)
            )
          ).get(key) ?? [])
        : [];
    // A direct wait still owns the serial-lane deadlock rule (UI-5gf9).
    // Matching an untouched duplicate must not itself move that issue.
    if (group.length < 2) {
      moveFollowupsOutOfSerialLanes(root_bead_id);
    }
    const statuses = deps.bd?.scanBeads
      ? await scanOnce(scan, 'statuses', async () =>
          deps.bd?.scanBeads?.().catch(() => null)
        )
      : null;
    // Generations count scans, including those with no edits. Prefer the
    // matching snapshot's per-issue stamp and receipts when available.
    const snapshot =
      group.length > 1 ? peekWorkspaceSnapshot(deps.workspace) : null;
    /** @param {string} id */
    function repairStamp(id) {
      if (statuses?.statuses[id] !== 'closed') {
        return null;
      }
      const row =
        snapshot?.generation === statuses.generation
          ? snapshot?.id_index.get(id)
          : null;
      const md = /** @type {Record<string,unknown>|undefined} */ (
        row?.metadata
      );
      return row
        ? [row.updated_at, md?.impl_review, md?.exec_receipt]
        : statuses.generation;
    }
    const marker = JSON.stringify([
      wait.at,
      group.length > 1 && repoOpsDisplayFor(deps.workspace).base_sha,
      statuses?.statuses[root_bead_id],
      wait.links.map((/** @type {string} */ id) => [
        id,
        statuses?.statuses[id],
        group.length > 1 &&
          deps.store.followupBlocked(deps.workspace, root_bead_id, id),
        group.length > 1 && untouchedFollowup(queue, id)
      ]),
      group.map((row) => [
        row.operation_id,
        row.id,
        statuses?.statuses[row.id],
        repairStamp(row.id),
        queue.done.some((/** @type {any} */ item) => item.bead_id === row.id)
      ])
    ]);
    const previous = followup_pass_checked.get(root_bead_id);
    const readBase = () =>
      scanOnce(scan, 'base', async () => deps.resolveBase?.({ force: true }));
    if (
      (source === 'pass' || (statuses && group.length > 1)) &&
      previous?.marker === marker &&
      (group.length < 2 || statuses)
    ) {
      if (
        !previous.missing_at ||
        source !== 'event' ||
        previous.generation === statuses?.generation
      ) {
        return;
      }
      const tip = await readBase();
      if (tip?.ok && tip.base_oid === previous.missing_at) {
        previous.generation = statuses?.generation;
        return;
      }
    }
    /** @type {{marker:string,generation?:number,missing_at?:string}} */
    const checked = { marker, generation: statuses?.generation };
    followup_pass_checked.set(root_bead_id, checked);
    /** @type {string[]} */
    const open = [];
    for (const id of wait.links) {
      const issue = await readLink(scan, id);
      if (!issue || issue.id !== id || !issue.status) {
        skip('후속 조회 실패', true);
        return;
      }
      if (issue.status !== 'closed') {
        open.push(id);
      }
    }
    const duplicate = open[0];
    if (duplicate) {
      if (wait.declared || wait.from_hold) {
        skip('수동 후속 연결');
        return;
      }
      const origin = group.find(
        (row) =>
          row.operation_id === failed_id &&
          row.creator === root_bead_id &&
          row.id === duplicate &&
          row.pr_url === intent.subject.pr_url &&
          row.head_sha === wait.head_sha
      );
      if (
        open.length !== 1 ||
        !origin ||
        group.length < 2 ||
        !untouchedFollowup(queue, duplicate)
      ) {
        skip('동일 원인의 미착수 자동 후속 미확인');
        return;
      }
      const issue = await readLink(scan, duplicate);
      if (
        !untouchedIssue(issue) ||
        deps.store.followupBlocked(deps.workspace, root_bead_id, duplicate)
      ) {
        skip('수동 연결 또는 별도 작업');
        return;
      }
      if (
        statuses &&
        group.every((row) => statuses.statuses[row.id] === 'open')
      ) {
        skip('수정 완료 대기');
        return;
      }
    }
    const pinned = await readBase();
    if (
      pinned?.ok !== true ||
      pinned.base !== intent.target_base ||
      typeof pinned.base_oid !== 'string' ||
      !/^[0-9a-f]{40}$/i.test(pinned.base_oid)
    ) {
      skip('기준 조회 실패', true);
      return;
    }
    const ids = wait.links.join(',');
    const base_oid = pinned.base_oid.toLowerCase();
    if (base_oid === wait.base_sha.toLowerCase()) {
      if (duplicate) {
        checked.missing_at = base_oid;
        skip('수정 미반영');
        return;
      }
      if (
        !isDeepStrictEqual(
          deps.store.snapshot(deps.workspace).completion_intents[root_bead_id],
          intent
        )
      ) {
        return;
      }
      endWaitInHold(
        root_bead_id,
        wait.from_hold === true
          ? holdExitTail('linked_followups_settled_base_unchanged')
          : `후속 ${ids} 끝남·base 그대로`
      );
      return;
    }
    let proof = '직접 연결';
    if (duplicate) {
      proof = '';
      let unreadable = false;
      for (const other of group) {
        if (
          other.id === duplicate ||
          other.creator === root_bead_id ||
          other.pr_url === intent.subject.pr_url
        ) {
          continue;
        }
        try {
          const sha = await landedRepair(scan, other, wait.base_sha, base_oid);
          if (sha === false) {
            checked.missing_at = base_oid;
          }
          if (sha) {
            proof = `${other.id} (${other.creator}) @ ${sha.slice(0, 12)}`;
            break;
          }
        } catch {
          // An unreadable repair cannot invalidate another independent proof.
          unreadable = true;
        }
      }
      if (!proof) {
        skip('검토된 수정 반영 미확인', unreadable);
        return;
      }
    }
    const policy = await scanOnce(scan, 'verify', () =>
      resolveRepoOps({ repo, sha: base_oid, gitRun })
    );
    if (!policy.verify || policy.base !== intent.target_base) {
      skip('검증 선언 미확인', true);
      return;
    }
    const pr_url = intent.subject.pr_url;
    const pr = await deps.prActions.observeConflict?.(
      root_bead_id,
      pr_url,
      wait.head_sha
    );
    if (
      pr?.state !== 'OPEN' ||
      pr.url !== pr_url ||
      pr.number !== parsePrNumber(pr_url) ||
      pr.head_sha !== wait.head_sha ||
      pr.base_ref !== intent.target_base ||
      pr.base_sha !== base_oid ||
      pr.is_cross_repository !== false ||
      deps.prActions.isInFlight?.(root_bead_id) ||
      (await deps.ownerRefusal?.(root_bead_id))
    ) {
      skip('PR 또는 작업 권한 불일치', true);
      return;
    }
    if (
      duplicate &&
      !(await duplicateStillUntouched(
        deps.bd?.readIssue,
        deps.store.snapshot(deps.workspace),
        root_bead_id,
        duplicate,
        failed_id,
        repo
      ))
    ) {
      skip('수동 연결 또는 별도 작업');
      return;
    }
    const finished = deps.store.finishCompletionFollowupWait(deps.workspace, {
      root_bead_id,
      head_sha: wait.head_sha,
      base_sha: base_oid,
      expect: intent,
      repo_id: repo,
      checked_at: now(),
      pr_number: pr.number,
      script_path: policy.verify.script,
      script_blob_sha: policy.verify.blob_sha,
      duplicate
    });
    if (finished.ok) {
      followup_pass_checked.delete(root_bead_id);
      followup_skip.delete(root_bead_id);
      recordTimeline(
        root_bead_id,
        'merge_step',
        `wait-return:${wait.at}`,
        `후속 ${ids} · ${proof} · ${base_oid.slice(0, 12)}에서 재검증`
      );
      notify();
    } else {
      skip('대기 상태 변경', true);
    }
  }

  /**
   * Read a held root's declared links and classify each (UI-nqbx §4.1). Any
   * read failure — no reader, a throw, an unreadable root — is `ok: false`,
   * so the caller writes nothing and a later pass or event reads again.
   *
   * @param {string} root_bead_id
   * @param {any} hold
   * @returns {Promise<{ ok: false }|{ ok: true, live: string[], settled: string[] }>}
   */
  async function readHoldLinks(root_bead_id, hold) {
    if (typeof deps.bd?.findIssue !== 'function') {
      return { ok: false };
    }
    try {
      const root_issue = await deps.bd.findIssue(root_bead_id);
      if (!root_issue) {
        return { ok: false };
      }
      const entry_at = holdEntryAt(hold);
      /** @type {string[]} */
      const live = [];
      /** @type {string[]} */
      const settled = [];
      for (const bead_id of holdLinkIds(
        root_bead_id,
        root_issue.metadata?.[BASE_RED_FOLLOWUP_KEY]
      )) {
        const verdict = classifyHoldLink(
          await deps.bd.findIssue(bead_id),
          entry_at
        );
        if (verdict === 'live') {
          live.push(bead_id);
        } else if (verdict === 'settled') {
          settled.push(bead_id);
        }
      }
      return { ok: true, live, settled };
    } catch (err) {
      log('hold link read failed for %s: %o', root_bead_id, err);
      return { ok: false };
    }
  }

  /**
   * Observe one held root's linked follow-ups (UI-nqbx §4.1). A root that
   * meets the target conditions and links a live follow-up — or one that
   * settled after the hold — joins the red-base wait: the wait is written
   * with the hold's own head, base, and operation (spending the pair), the
   * base-only verify runs once, and a base that does not fail on its own
   * ends the wait in the hold again. With only settled links the exit
   * judgment follows the base verify at once.
   *
   * @param {string} root_bead_id
   * @param {'pass'|'event'} source
   */
  async function observeHoldLinks(root_bead_id, source) {
    const repo_id = deps.repo ?? deps.workspace;
    const queue = deps.store.snapshot(deps.workspace);
    const target = holdWaitTarget(queue, root_bead_id, repo_id);
    if (!target) {
      hold_pass_checked.delete(root_bead_id);
      return;
    }
    if (
      (queue.merge_queue || []).some(
        (/** @type {any} */ entry) => entry?.bead_id === root_bead_id
      )
    ) {
      // A row back in the queue is the queue head's to judge.
      return;
    }
    if (source === 'pass' && hold_pass_checked.has(root_bead_id)) {
      return;
    }
    const read = await readHoldLinks(root_bead_id, target.hold);
    if (!read.ok) {
      return;
    }
    hold_pass_checked.add(root_bead_id);
    const links = [...read.live, ...read.settled];
    if (links.length === 0) {
      return;
    }
    const { intent, hold, operation } = target;
    const reason = operation.failure.code;
    const begun = deps.store.beginCompletionFollowupWait(deps.workspace, {
      root_bead_id,
      wait: {
        head_sha: hold.head_sha,
        base_sha: hold.base_sha,
        links,
        base_op_id: null,
        at: now(),
        deadline_at: null,
        stage: 'base_verifying',
        outcome: null,
        from_hold: true
      },
      resolution: {
        class: 'base_red_followup',
        origin_reason: reason,
        origin_stage: 'verify',
        return_phase: 'gating',
        attempts: 0,
        next_at: null,
        last_error: null,
        op: autoResolutionOp(intent, queue, {
          failure_key: createCompletionFailureKey({
            stage: 'verify',
            reason,
            subject_sha: hold.head_sha,
            base_sha: hold.base_sha,
            evidence: { output_tail: operation.failure?.output_tail }
          }),
          operation_id: hold.operation_id
        })
      },
      expect: { pr_url: intent.subject.pr_url ?? null, hold }
    });
    if (!begun.ok) {
      return;
    }
    hold_pass_checked.delete(root_bead_id);
    followup_pass_checked.delete(root_bead_id);
    notify();
    moveFollowupsOutOfSerialLanes(root_bead_id);
    const started = await startBaseVerify(
      root_bead_id,
      intent.target_base,
      hold.base_sha
    );
    if (started === null) {
      endWaitInHold(
        root_bead_id,
        holdExitTail('base_verify_not_script_failed')
      );
      return;
    }
    const recorded = deps.store.updateCompletionFollowupWait(deps.workspace, {
      root_bead_id,
      head_sha: hold.head_sha,
      from_stage: 'base_verifying',
      patch: { base_op_id: started.operation_id }
    });
    if (!recorded.ok) {
      return;
    }
    notify();
    /** @type {any} */
    let verdict = null;
    if (typeof deps.prActions.awaitCompletionBaseVerify === 'function') {
      try {
        verdict = await deps.prActions.awaitCompletionBaseVerify(
          started.operation_id,
          { base_sha: hold.base_sha, timeout_ms: started.timeout_ms }
        );
      } catch (err) {
        log('base-only verify read failed for %s: %o', root_bead_id, err);
      }
    }
    await settleBaseVerify(root_bead_id, hold.head_sha, verdict, null);
    if (read.live.length === 0) {
      await checkFollowupWait(root_bead_id, 'event');
    }
  }

  /**
   * One judgment of a root the red-base wait may concern: a held root's link
   * observation, or a standing wait's re-read.
   *
   * @param {string} root_bead_id
   * @param {'pass'|'event'} source
   * @param {FollowupScan} [scan]
   */
  async function checkRoot(root_bead_id, source, scan) {
    const phase = deps.store.snapshot(deps.workspace).completion_intents?.[
      root_bead_id
    ]?.phase;
    if (phase === 'holding') {
      await observeHoldLinks(root_bead_id, source);
      return;
    }
    try {
      await checkFollowupWait(root_bead_id, source, scan);
    } catch {
      followup_pass_checked.delete(root_bead_id);
      recordTimeline(
        root_bead_id,
        'merge_step',
        'wait-skip:unavailable',
        '후속 대기 유지 · 조회 실패'
      );
    }
  }

  /**
   * Run one judgment of a root's red-base wait, one at a time per root. A bd
   * event that lands while one runs is replayed after it (see
   * {@link followup_rechecks}).
   *
   * @param {string} root_bead_id
   * @param {() => Promise<void>} judge
   */
  async function guardFollowup(root_bead_id, judge) {
    followup_checks.add(root_bead_id);
    try {
      await judge();
    } finally {
      followup_checks.delete(root_bead_id);
    }
    if (followup_rechecks.delete(root_bead_id)) {
      await runFollowupCheck(root_bead_id, 'event');
    }
  }

  /**
   * @param {string} root_bead_id
   * @param {'pass'|'event'} source
   * @param {FollowupScan} [scan]
   */
  async function runFollowupCheck(root_bead_id, source, scan) {
    if (followup_checks.has(root_bead_id)) {
      if (source === 'event') {
        followup_rechecks.add(root_bead_id);
      }
      return;
    }
    await guardFollowup(root_bead_id, () =>
      checkRoot(root_bead_id, source, scan)
    );
  }

  /**
   * @param {string} root_bead_id
   * @param {CompletionAction} action
   * @param {any} intent
   * @param {FollowupScan} [scan]
   */
  async function onAction(root_bead_id, action, intent, scan) {
    if (intent?.followup_wait?.recheck) {
      const current = deps.store.snapshot(deps.workspace).completion_intents[
        root_bead_id
      ];
      if (
        current?.followup_wait?.recheck?.authority_id !==
        intent.followup_wait.recheck.authority_id
      ) {
        return;
      }
      intent = current;
    }
    if (action.kind === 'announce_end') {
      const end = intent.terminal_reason;
      terminalize(
        root_bead_id,
        end.reason,
        end.stage,
        end.failure_key,
        end.evidence
      );
      return;
    }
    if (
      deps.store
        .snapshot(deps.workspace)
        .merge_queue?.some(
          (/** @type {any} */ entry) =>
            entry.bead_id === root_bead_id && entry.authority?.direct
        )
    ) {
      return;
    }
    if (action.kind === 'cancel_reverify') {
      cancelReverify(root_bead_id, action.reason ?? AUTO_REVERIFY_CANCELLED);
      return;
    }
    if (action.kind === 'hold_rerun') {
      holdFailedRerun(root_bead_id);
      return;
    }
    if (action.kind === 'hold_release') {
      releasePassedRerun(root_bead_id);
      return;
    }
    const fact = action.fact || facts.get(root_bead_id) || { state: 'waiting' };
    if (action.kind === 'github_wait') {
      holdRootOnGithub(root_bead_id, fact, intent?.subject?.head_sha);
      return;
    }
    if (action.kind === 'leave_queue') {
      leaveQueue(root_bead_id);
      return;
    }
    if (action.kind === 'end_retries') {
      terminalize(
        root_bead_id,
        action.reason ?? 'retry_exhausted',
        'merge_subject'
      );
      return;
    }
    // A gate verdict that reached GitHub ends the connection wait (UI-aui8
    // §3.7). A moved candidate is re-gated first, the way the merge queue
    // re-gates one within its turn, so it does not.
    if (
      action.kind === 'hold' ||
      action.kind === 'enter_cleanup' ||
      (action.kind === 'gate' && fact.state !== 'stale')
    ) {
      endGithubWait(root_bead_id);
    }
    if (action.kind === 'hold') {
      if (followup_checks.has(root_bead_id)) {
        return;
      }
      await guardFollowup(root_bead_id, () =>
        enterFollowupWait(root_bead_id, fact)
      );
      return;
    }
    if (action.kind === 'observe_hold_links') {
      if (
        intent.worker_decision &&
        intent.hold?.operation_id &&
        deps.store.reserveVerificationProgress(
          deps.workspace,
          root_bead_id,
          intent.hold.operation_id
        ).ok
      ) {
        notify();
        return;
      }
      await runFollowupCheck(root_bead_id, 'pass', scan);
      return;
    }
    if (action.kind === 'launch_hold_return') {
      await launchHoldReturn(root_bead_id);
      return;
    }
    if (action.kind === 'check_followup') {
      // The wait is observed off-queue. A row for its own head would halt the
      // merge queue behind it, so it goes; a new head's row is re-gated by the
      // stale rule and never reaches here.
      if (
        (deps.store.snapshot(deps.workspace).merge_queue || []).some(
          (/** @type {any} */ entry) => entry?.bead_id === root_bead_id
        ) &&
        deps.store.dequeueMerge(deps.workspace, root_bead_id).ok
      ) {
        notify();
      }
      await runFollowupCheck(root_bead_id, 'pass', scan);
      return;
    }
    if (action.kind === 'reconcile_op') {
      const current = deps.store.snapshot(deps.workspace).completion_intents?.[
        root_bead_id
      ];
      const op = current?.active_op;
      if (!current || !op) {
        return;
      }
      if (op.kind === 'merge_subject') {
        // A merge turn that is waiting on GitHub is re-judged by the merge
        // queue's own pass-driven drain (UI-aui8 §3.7). Kicking it from here
        // would loop: every drain notifies, every notify wakes this
        // coordinator, and every kick spends a GitHub round trip.
        if (queuedGithubHold(github_hold_ctx, root_bead_id)) {
          return;
        }
        if (typeof deps.kickMerge === 'function') {
          await deps.kickMerge();
        }
        return;
      }
      if (op.kind === 'retry_cleanup') {
        return startCleanupReplay(root_bead_id, {
          failure_key: op.failure_key,
          evidence: fact.evidence
        });
      }
      settleFailure(
        root_bead_id,
        'reconciliation_ambiguous',
        'reconciliation',
        op.failure_key
      );
      return;
    }
    if (action.kind === 'gate') {
      // A stale receipt from the old base cannot replace the new pin.
      if (intent.followup_wait?.recheck && fact.state === 'stale') {
        return;
      }
      const parked = deps.store.snapshot(deps.workspace).completion_intents?.[
        root_bead_id
      ]?.auto_resolution;
      if (
        parked &&
        deps.store.clearCompletionAutoResolution(deps.workspace, {
          root_bead_id,
          phase: 'gating'
        }).ok
      ) {
        notify();
      }
      if (fact.gated?.subject) {
        const recorded = deps.store.setCompletionSubject(deps.workspace, {
          root_bead_id,
          phase: 'gating',
          subject: fact.gated.subject
        });
        if (recorded.ok) {
          recordTimeline(
            root_bead_id,
            'merge_step',
            // The PHASE, per gated subject: a saga that re-gates the same
            // subject records one line, a new subject records its own.
            `gating:${fact.gated.subject.bead_id}`,
            `머지 게이트 통과 · ${fact.gated.subject.bead_id}`
          );
          notify();
        }
      }
      return;
    }
    if (action.kind === 'resume_intent') {
      const resumed = deps.store.resumeCompletionIntent(deps.workspace, {
        root_bead_id
      });
      if (resumed.ok) {
        notify();
      }
      return;
    }
    if (action.kind === 'enter_cleanup') {
      if (
        !fact.gated?.subject ||
        typeof fact.gated.subject.merged_sha !== 'string'
      ) {
        settleFailure(
          root_bead_id,
          'root_cleanup_pin_missing',
          'post_merge_cleanup',
          fact.failure_key,
          fact.evidence
        );
        return;
      }
      const cleaning = deps.store.setCompletionSubject(deps.workspace, {
        root_bead_id,
        phase: 'cleaning',
        subject: fact.gated.subject
      });
      if (cleaning.ok) {
        recordTimeline(
          root_bead_id,
          'merge_step',
          // The phase. One entry into cleanup per saga.
          'cleaning',
          '머지 후 정리 시작'
        );
      }
      if (!cleaning.ok) {
        settleFailure(
          root_bead_id,
          'root_cleanup_transition_failed',
          'post_merge_cleanup',
          fact.failure_key,
          fact.evidence
        );
        return;
      }
      notify();
      return;
    }
    if (action.kind === 'merge_subject') {
      if (intent.followup_wait?.recheck) {
        const queue = deps.store.snapshot(deps.workspace);
        if (
          fact.state !== 'green' ||
          !followupRecheckPassed(
            queue,
            root_bead_id,
            fact.gated?.evidence?.verify?.operation_id,
            now()
          )
        ) {
          cancelReverify(root_bead_id, 'verify_not_run');
          return;
        }
        recordTimeline(
          root_bead_id,
          'merge_step',
          `wait-verified:${intent.followup_wait.at}`,
          '후속 대기 종료 · 새 기준과 PR 검증 통과'
        );
      }
      const subject = fact.gated?.subject || intent.subject;
      if (
        intent.subject.head_sha !== subject.head_sha ||
        intent.subject.base_sha !== subject.base_sha ||
        intent.subject.pr_url !== subject.pr_url
      ) {
        const pinned = deps.store.setCompletionSubject(deps.workspace, {
          root_bead_id,
          phase: 'gating',
          subject
        });
        if (!pinned.ok) {
          settleFailure(
            root_bead_id,
            'merge_subject_pin_failed',
            'merge_subject',
            mergeFailureKey(root_bead_id, intent, fact),
            `setCompletionSubject conflict=${pinned.conflict === true} phase=${intent.phase} subject=${subject.head_sha}`
          );
          return;
        }
        notify();
      }
      const current = deps.store.snapshot(deps.workspace).completion_intents?.[
        root_bead_id
      ];
      if (!current) {
        return;
      }
      if (current.active_op === null) {
        const failure_key = mergeFailureKey(root_bead_id, current, fact);
        const op_id = operationIdentity(
          root_bead_id,
          'merge_subject',
          failure_key
        );
        const prepared = deps.store.prepareCompletionOp(deps.workspace, {
          root_bead_id,
          phase: 'merging',
          op: {
            op_id,
            kind: 'merge_subject',
            failure_key,
            attempt_id: null,
            status: 'prepared'
          }
        });
        if (!prepared.ok) {
          settleFailure(
            root_bead_id,
            'merge_prerecord_failed',
            'merge_subject',
            failure_key,
            `prepareCompletionOp conflict=${prepared.conflict === true} active_op=${current.active_op ?? null}`
          );
          return;
        }
        recordTimeline(
          root_bead_id,
          'merge_step',
          // The prepared operation's own id: one line per merge operation, and
          // a replayed prepare re-appends the same id.
          `merging:${op_id}`,
          'squash 머지 시작'
        );
        notify();
      }
      if (typeof deps.kickMerge === 'function') {
        await deps.kickMerge();
      }
      return;
    }
    if (action.kind === 'retry_cleanup') {
      const current = deps.store.snapshot(deps.workspace);
      const failed =
        current.cleanup_failed?.[root_bead_id]?.verify_operation_id;
      const grant = current.completion_intents[
        root_bead_id
      ]?.verification_progress?.find(
        (/** @type {any} */ row) =>
          row.operation_id === failed && row.stage === 'post_merge'
      );
      if (grant?.completion_op_id) {
        return;
      }
      if (intent.worker_decision && failed && !grant) {
        if (
          !deps.store.reserveVerificationProgress(
            deps.workspace,
            root_bead_id,
            failed
          ).ok
        ) {
          if (
            verificationStop(current, root_bead_id) &&
            deps.store.reserveVerificationDiagnosis(
              deps.workspace,
              root_bead_id,
              failed
            ).ok
          ) {
            await failure_conversation?.launchForBead({
              workspace: deps.workspace,
              repo: deps.repo ?? null,
              bead_id: root_bead_id
            });
          }
          return;
        }
      }
      return startCleanupReplay(root_bead_id, fact);
    }
    if (action.kind === 'resume_metadata_check') {
      await runMetadataCheck(root_bead_id, 'pass');
      return;
    }
    if (action.kind === 'retry_failed_op') {
      return runRetry(root_bead_id);
    }
    if (action.kind === 'pause') {
      const paused = deps.store.pauseCompletionIntent(deps.workspace, {
        root_bead_id
      });
      if (paused.ok) {
        notify();
      }
      return;
    }
    if (action.kind === 'needs_human') {
      // A missing reason is a kernel bug, not a state: it becomes
      // `internal_record_failed:reason_missing` rather than a sixth token that
      // says only "a human is needed" (UI-5ym8 §7). Anything present is passed
      // on RAW — `terminalize` folds, and `settleFailure` must still see the
      // policy-table key.
      const reason =
        typeof action.reason === 'string' && action.reason.length > 0
          ? action.reason
          : 'internal_record_failed:reason_missing';
      if (action.terminal === true) {
        // A kernel-judged terminal does NOT consult the §3 tables (UI-8w4t
        // §1). A cleanup cause is often `verify_cmd_failed`, which the surviving
        // retry policy would have parked in `retrying` and re-run automatically
        // — the exact automation this lane exists to stop.
        if (fact.condition_wait) {
          // A condition wait past its deadline (dotfiles-rnyd9): this terminal
          // is the chain's one announcement, so the chain head's once-mark is
          // spent too and the cleanup lane's own deadline notice stays silent
          // for the same chain, whoever stops it later.
          deps.store.consumeRepoOperationFailureNotice?.(deps.workspace, {
            operation_id: fact.condition_wait.head_id
          });
        }
        terminalize(
          root_bead_id,
          reason,
          'coordinator',
          fact.failure_key,
          fact.evidence,
          fact.op_id ?? null
        );
        return;
      }
      settleFailure(
        root_bead_id,
        reason,
        fact.failure_key?.stage || 'coordinator',
        fact.failure_key,
        fact.evidence,
        { observed_head_sha: fact.gated?.subject?.head_sha }
      );
    }
  }

  /**
   * @param {any} input
   */
  async function onAttemptSettled(input) {
    const queue = deps.store.snapshot(deps.workspace);
    const intent = queue.completion_intents?.[input.root_bead_id];
    const op = intent?.active_op;
    if (
      !intent ||
      !op ||
      op.op_id !== input.op_id ||
      op.attempt_id !== input.attempt?.attempt_id ||
      !sameFailure(op.failure_key, input.failure_key) ||
      input.attempt?.status === 'running' ||
      input.attempt?.status === 'paused'
    ) {
      return;
    }
    let gated;
    try {
      gated = await deps.prActions.completionGate(
        input.attempt?.bead_id,
        'root'
      );
    } catch {
      gated = null;
    }
    const advanced = deps.store.advanceCompletionOp(deps.workspace, {
      root_bead_id: input.root_bead_id,
      op_id: input.op_id,
      status: 'consumed',
      next_phase: queue.auto_merge === true ? 'gating' : 'paused',
      ...(gated?.ok === true ? { subject: gated.subject } : {}),
      clear: true
    });
    if (!advanced.ok) {
      settleFailure(
        input.root_bead_id,
        'completion_settlement_record_failed',
        'completion_settlement',
        input.failure_key
      );
      return;
    }
    notify();
  }

  /**
   * @param {any} queue
   * @param {string} root_bead_id
   * @returns {import('./queue-store.js').MergeAuthority|null}
   */
  function queuedAuthority(queue, root_bead_id) {
    return (
      queue.merge_queue?.find(
        (/** @type {any} */ entry) => entry.bead_id === root_bead_id
      )?.authority ?? null
    );
  }

  /**
   * Count one refused round against the root's deadline for its commit, and
   * end the root once that is over (UI-yvny §4). The gate a refused root goes
   * back to can pass every time, so the end cannot come from there.
   *
   * @param {string} root_bead_id
   * @param {any} result
   * @param {boolean} moved - The candidate moved under the merge, which is
   * gated again at once and has its own limit.
   * @returns {boolean} Whether the root ended.
   */
  function endedByRefusal(root_bead_id, result, moved) {
    const reason = result?.reason || 'completion_merge_failed';
    const { exhausted } = deps.store.noteMergeRefusal(deps.workspace, {
      root_bead_id,
      reason,
      next_at: moved ? now() : now() + MERGE_RETRY_ROUND_MS
    });
    if (exhausted) {
      terminalize(
        root_bead_id,
        `retry_exhausted:${reason}`,
        'merge_subject',
        null,
        result
      );
    }
    return exhausted;
  }

  /**
   * Settle a merge no further round can help: one the shared turn has no write
   * left for, and one already sent whose outcome is still open.
   *
   * @param {string} root_bead_id
   * @param {any} intent - The root as the merge turn left it.
   * @param {any} result
   * @returns {boolean} Whether nothing is left to judge for this result.
   */
  function settledWithoutRound(root_bead_id, intent, result) {
    const reason = result?.reason;
    // The shared turn has no write left for this commit, so every further
    // round would end the same way.
    if (reason === 'landing_write_exhausted') {
      terminalize(
        root_bead_id,
        `retry_exhausted:${reason}`,
        'merge_subject',
        null,
        result
      );
      return true;
    }
    // Whoever confirms the outcome settles the root, so nothing is judged
    // before that. A closed PR has its own end, below.
    const queue = deps.store.snapshot(deps.workspace);
    if (
      reason !== 'pr_closed_unmerged' &&
      mergeOutcomeOpen(queue, intent.subject.pr_url)
    ) {
      if (intent.phase !== 'gating') {
        deps.store.setCompletionSubject(deps.workspace, {
          root_bead_id,
          phase: 'gating',
          subject: intent.subject
        });
      }
      // A person's merge had its one turn; its request stays open with the
      // send. Any other row keeps its place, behind those that can go on.
      if (queuedAuthority(queue, root_bead_id)?.direct) {
        deps.store.leaveMergeQueue(deps.workspace, root_bead_id);
      } else {
        deps.store.yieldMergeTurn(deps.workspace, root_bead_id);
      }
      notify();
      return true;
    }
    return false;
  }

  /**
   * @param {string} root_bead_id
   * @param {string} subject_bead_id
   * @param {any} result
   */
  async function onMergeResult(root_bead_id, subject_bead_id, result) {
    let queue = deps.store.snapshot(deps.workspace);
    let intent = queue.completion_intents?.[root_bead_id];
    if (!intent) {
      return;
    }
    if (intent.subject.bead_id !== subject_bead_id) {
      return;
    }
    if (result?.reason === 'resolution_timeout') {
      return;
    }
    // The confirmation that the merge did not land already ended this root in
    // the queue (UI-yvny §4); the reconciliation this wakes announces it.
    if (
      intent.phase === 'needs_human' &&
      String(result?.reason).startsWith('retry_exhausted:')
    ) {
      notify();
      return;
    }
    // A merge turn that could not reach GitHub settles nothing (UI-aui8
    // §3.7): the merge operation stays prepared and the phase stays put, and
    // the merge queue re-judges it on the connection wait.
    if (
      result?.reason === GITHUB_UNREACHABLE &&
      holdRootOnGithub(root_bead_id, result, result.head_sha)
    ) {
      return;
    }
    if (CONFLICT_RESOLUTION_FAILURES.has(result?.reason)) {
      settleFailure(
        root_bead_id,
        result.reason,
        'conflict_resolution',
        intent.active_op?.failure_key ?? null,
        result
      );
      return;
    }
    // A person's merge refused before its command was sent ends with that
    // refusal (UI-yvny §4). Its row would otherwise stay queued under a root
    // that is back in `gating`, where nothing takes it up again.
    const authority = queuedAuthority(queue, root_bead_id);
    if (
      authority?.direct &&
      result?.action === 'refused' &&
      !queue.merge_sends?.[authority.direct.pr_url] &&
      queue.direct_merges?.[root_bead_id]?.state !== 'calling'
    ) {
      const ended = deps.store.recordDirectMerge(
        deps.workspace,
        authority,
        'refused',
        null,
        result.reason ?? 'refused'
      );
      if (ended.ok) {
        queue = ended.queue;
        intent = queue.completion_intents[root_bead_id];
      }
    }
    const merged =
      result &&
      (result.action === 'merged' ||
        result.action === 'updated_and_merged' ||
        result.action === 'already_merged');
    if (
      merged &&
      result.ok === true &&
      subject_bead_id === root_bead_id &&
      intent.phase === 'completed'
    ) {
      return;
    }
    // Three consecutive moved candidates end the intent on the merge queue's
    // own exclusion reason (UI-aui8 §3.4, §3.7); any other result resets it.
    const moved =
      result?.action === 'refused' && result.reason === VERIFY_CANDIDATE_MOVED;
    const moved_streak = moved ? (moved_streaks.get(root_bead_id) ?? 0) + 1 : 0;
    if (moved_streak === 0 || moved_streak >= MOVED_CANDIDATE_LIMIT) {
      moved_streaks.delete(root_bead_id);
    } else {
      moved_streaks.set(root_bead_id, moved_streak);
    }
    if (intent.active_op?.kind === 'merge_subject') {
      const consumed = deps.store.advanceCompletionOp(deps.workspace, {
        root_bead_id,
        op_id: intent.active_op.op_id,
        status: 'consumed',
        next_phase: 'gating',
        clear: true
      });
      if (!consumed.ok) {
        settleFailure(
          root_bead_id,
          'merge_settlement_record_failed',
          'merge_subject',
          intent.active_op.failure_key,
          result
        );
        return;
      }
      queue = consumed.queue;
      intent = queue.completion_intents[root_bead_id];
    }
    if (isPrHoldReason(result?.reason)) {
      leaveQueue(root_bead_id);
      return;
    }
    // The deadline of the commit ran out in this round, before its send.
    if (String(result?.reason).startsWith('retry_exhausted:')) {
      terminalize(root_bead_id, result.reason, 'merge_subject', null, result);
      return;
    }
    // Fetching the gate again after yielding the turn only sees a deferred
    // check. Preserve the exact failure that the merge driver observed, and a
    // check without a seat for every root: it waits for a person.
    const id = result?.verify_operation_id;
    const op = id && queue.repo_operations[id];
    if (
      result?.action === 'verify_blocked' &&
      (intent.worker_decision || heldForSeat(op))
    ) {
      if (
        op?.kind === 'verify' &&
        op.verify_stage === 'pre_merge' &&
        op.source === 'automatic' &&
        (op.state === 'failed' || heldForSeat(op)) &&
        op.target_sha === intent.subject.head_sha &&
        result.head_sha === op.target_sha &&
        op.pr_verifications?.[root_bead_id]?.pr_url === intent.subject.pr_url &&
        op.target_base === intent.target_base &&
        !op.superseded_by
      ) {
        const reason = heldForSeat(op)
          ? SEAT_WAIT_EXPIRED
          : op.failure?.code || 'verify_failed';
        await onAction(
          root_bead_id,
          {
            kind: 'hold',
            fact: {
              state: 'verify_hold',
              reason,
              op_id: id,
              failure_key: { stage: 'verify', reason },
              evidence: { log_path: op.log_path },
              gated: {
                subject: intent.subject,
                base_sha: op.effective_base_sha,
                head_ref: result.head_ref
              }
            }
          },
          intent
        );
        return;
      }
      if (intent.worker_decision) {
        writeHold(root_bead_id, {
          head_sha: intent.subject.head_sha,
          base_sha: intent.subject.base_sha,
          reason: 'verify_result_unconfirmed',
          operation_id: null,
          log_path: null,
          summary: null,
          reverify_cancelled: true
        });
        return;
      }
    }
    if (reverifyAuthority(queue, root_bead_id)) {
      if (merged) {
        deps.store.recordAutoReverifyMerge(deps.workspace, root_bead_id);
      } else if (result?.action === 'verify_blocked') {
        const gated = await deps.prActions.completionGate(
          subject_bead_id,
          'root'
        );
        const fact = factFromGate(gated, intent);
        if (fact.state === 'verify_hold') {
          await onAction(root_bead_id, { kind: 'hold', fact }, intent);
        } else if (fact.state === 'github_wait') {
          await onAction(root_bead_id, { kind: 'github_wait', fact }, intent);
        } else {
          const reason = gated?.reason ?? result.reason ?? 'verify_not_run';
          cancelReverify(
            root_bead_id,
            reason.startsWith(AUTO_REVERIFY_CANCELLED)
              ? reason
              : `${AUTO_REVERIFY_CANCELLED} · ${reason}`
          );
        }
        return;
      } else {
        const reason = result?.reason || 'merge_refused';
        cancelReverify(
          root_bead_id,
          reason.startsWith(AUTO_REVERIFY_CANCELLED)
            ? reason
            : `${AUTO_REVERIFY_CANCELLED} · ${reason}`
        );
        return;
      }
    }
    if (moved_streak >= MOVED_CANDIDATE_LIMIT) {
      terminalize(
        root_bead_id,
        `retry_exhausted:${VERIFY_CANDIDATE_MOVED}`,
        'merge_subject',
        null,
        result
      );
      return;
    }
    if (merged && subject_bead_id === root_bead_id) {
      // A connection-wait rejudge reports the poller's earlier cleanup
      // failure without rerunning it (UI-aui8 §3.3): that record belongs to
      // its banner and a person, so the intent does not enter a cleanup that
      // would retry it.
      if (result.prior_cleanup_failure === true) {
        terminalize(
          root_bead_id,
          `cleanup_failed:${result.reason || 'unrecorded'}`,
          'post_merge_cleanup',
          null,
          result
        );
        return;
      }
      let root_gate;
      try {
        root_gate = await deps.prActions.completionGate(root_bead_id, 'root');
      } catch {
        root_gate = null;
      }
      // The merge landed and only the read that pins its cleanup could not
      // reach GitHub: the root waits in `gating`, and the next observation
      // sees MERGED and enters the cleanup (UI-aui8 §3.7).
      if (
        root_gate?.reason === GITHUB_UNREACHABLE &&
        holdRootOnGithub(root_bead_id, root_gate, intent.subject.head_sha)
      ) {
        return;
      }
      if (root_gate?.ok !== true) {
        settleFailure(
          root_bead_id,
          root_gate?.reason || 'root_cleanup_pin_failed',
          'post_merge_cleanup'
        );
        return;
      }
      const cleaning = deps.store.setCompletionSubject(deps.workspace, {
        root_bead_id,
        phase: 'cleaning',
        subject: root_gate.subject
      });
      if (!cleaning.ok) {
        settleFailure(
          root_bead_id,
          'root_cleanup_transition_failed',
          'post_merge_cleanup'
        );
        return;
      }
      endGithubWait(root_bead_id);
      notify();
      return;
    }
    if (result?.reason === 'resolution_round_cap') {
      settleFailure(root_bead_id, result.reason, 'conflict_resolution');
      return;
    }
    if (settledWithoutRound(root_bead_id, intent, result)) {
      return;
    }
    // A failed verification, a review and the shared spec each have a wait of
    // their own, which the gate finds.
    const waits =
      result?.action !== 'refused' ||
      classifyCompletionFailure(result.reason).class === 'metadata_watch';
    if (!waits && endedByRefusal(root_bead_id, result, moved)) {
      return;
    }
    let gated;
    try {
      gated = await deps.prActions.completionGate(subject_bead_id, 'root');
    } catch {
      gated = null;
    }
    if (gated?.ok === true) {
      // It found none, so the next round starts from the same place and this
      // refusal counts like any other.
      if (
        waits &&
        gated.verdict?.enabled === true &&
        endedByRefusal(root_bead_id, result, moved)
      ) {
        return;
      }
      deps.store.setCompletionSubject(deps.workspace, {
        root_bead_id,
        phase: 'gating',
        subject: gated.subject
      });
      notify();
      return;
    }
    // The refused merge's re-judgment could not reach GitHub: the connection
    // wait, never a failure (UI-aui8 §3.7).
    if (
      gated?.reason === GITHUB_UNREACHABLE &&
      holdRootOnGithub(root_bead_id, gated, result?.head_sha)
    ) {
      return;
    }
    settleFailure(
      root_bead_id,
      result?.reason || gated?.reason || 'completion_merge_failed',
      'merge_subject',
      null,
      null,
      { observed_head_sha: result?.head_sha }
    );
  }

  /**
   * The bd issue-change trigger (UI-hk74 §5). Every `waiting_metadata` root is
   * re-checked when — and only when — the beads database actually changed;
   * there is no timer behind this, which is what keeps a row that is waiting
   * for a human edit from spending a completion gate on a cadence.
   *
   * Fail-quiet per root: an unreadable gate leaves the phase alone and waits
   * for the next event (§10).
   */
  async function onIssuesChanged() {
    /** @type {FollowupScan} */
    const scan = new Map();
    /** @type {Record<string, any>} */
    let intents;
    try {
      intents = deps.store.snapshot(deps.workspace).completion_intents || {};
    } catch (err) {
      log('issue-change metadata scan failed for %s: %o', deps.workspace, err);
      return;
    }
    const entries = Object.entries(intents);
    await Promise.all(
      entries
        .filter(
          ([, intent]) =>
            intent?.phase === 'waiting_followup' &&
            intent.auto_resolution?.class === 'base_red_followup'
        )
        .map(([id]) => runFollowupCheck(id, 'event', scan))
    );
    for (const [root_bead_id, intent] of entries) {
      // A red-base wait's exit is a linked follow-up settling, which is a bd
      // change too (UI-ty6k §3 결정 3).
      if (
        intent?.phase === 'waiting_followup' &&
        intent.auto_resolution?.class === 'base_red_followup'
      ) {
        continue;
      }
      // A held root's link appearing or settling is a bd change too
      // (UI-nqbx §4.1); the observation applies the target conditions.
      if (
        intent?.phase === 'holding' &&
        intent.hold?.cause === 'verify_failure'
      ) {
        await runFollowupCheck(root_bead_id, 'event');
        continue;
      }
      if (
        intent?.phase !== 'waiting_metadata' ||
        intent.auto_resolution?.class !== 'metadata_watch'
      ) {
        continue;
      }
      await runMetadataCheck(root_bead_id, 'event');
    }
  }

  return {
    observe,
    holdVerifyRepair,
    onAction,
    recoverConflict,
    adoptLegacyTimeout,
    onAttemptSettled,
    onIssuesChanged,
    /** @param {string} bead_id */
    async onSharedReview(bead_id) {
      const intent = deps.store.snapshot(deps.workspace).completion_intents?.[
        bead_id
      ];
      if (completionReviewWaitReason(intent)?.startsWith('shared_spec_')) {
        await runMetadataCheck(bead_id, 'event');
      }
    },
    applyMetadataGate,
    onMergeResult,

    /**
     * Test and shutdown seam: wait for the best-effort failure comments this
     * driver has already handed to `bd`.
     */
    commentsIdle() {
      return comment_chain;
    }
  };
}
