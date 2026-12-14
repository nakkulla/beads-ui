/**
 * Per-workspace cache of monitor-runnable beads (UI-qrfo §4).
 *
 * The monitor aggregation ships each visible repo's worker lanes, but a bead
 * that has never been queued is in NO lane — so "spec 리뷰가 끝나 지금 실행할 수
 * 있는 이슈" was invisible there. This cache is what puts those candidates on
 * the wire.
 *
 * Cached PER WORKSPACE, not per bead (unlike `title-cache.js`): one shared
 * workspace snapshot carries every row and its metadata, so every 판정 condition
 * below is decidable without a separate `bd list --status open` process.
 *
 * The read is SYNCHRONOUS, exactly like the title cache, because the snapshot
 * assembly is synchronous. A miss is therefore not an error and not a wait: it
 * is an empty lane for THIS snapshot, queued for an async fill, and arrives on
 * the NEXT snapshot, which the fill callback triggers.
 *
 * This is a DISPLAY-ONLY pre-filter — it never looks at git. Whether the spec
 * file exists at the base commit, whether the receipt SHA is reachable, whether
 * `gh` is usable: all of that stays with `validateAdmission()` at placement
 * time. 표시 통과 → 적재 거부 is the normal path, and the refusal renders as the
 * existing `⛔ 사유` badge.
 *
 * NON-PERSISTED, like `title-cache.js`/`pr-observations.js`: process memory and
 * the wire only.
 */
/**
 * @import { SessionRefView } from './session-ref.js'
 * @import { WorkflowProbeContext } from '../workflow-enrich.js'
 */
import path from 'node:path';
import { awaitingUserReason } from '../../app/utils/awaiting-user-reason.js';
import { complexReason } from '../../app/utils/complex-judgement.js';
import { sharedSpecState } from '../../app/utils/plan-group.js';
import { sessionPreferredReason } from '../../app/utils/session-preferred.js';
import { specAfterBlockerActive } from '../../app/utils/spec-after-blocker.js';
import {
  execLaneOf,
  isWorkerIneligible,
  workerLabels
} from '../../app/utils/worker-eligibility.js';
import { deferredRows } from '../../app/views/worker/deferred-rows.js';
import {
  createDecorationContext,
  dependentsInfoFor,
  planGroupIndexFor,
  releaseInfoFor
} from '../list-adapters.js';
import { debug } from '../logging.js';
import { resolveSpecEvidence, resolveSpecId } from '../spec-id.js';
import {
  classifyPlanReviewRecord,
  enrichIssueWorkflow,
  parsePlanApprovalReceipt,
  parsePlanReceipt,
  parsePlanReviewReceipt,
  warmWorkflowProbes
} from '../workflow-enrich.js';
import { requestWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
import { ADMISSION_RECEIPT_RE } from './admission.js';
import { parseDescriptionScope } from './artifact-scope.js';
import {
  ACCOUNT_KEYS,
  APPLIED_EXEC_PRESET_KEY,
  BEAD_PIN_KEYS,
  CHIP_PRESET_SOURCE_KEY
} from './exec-enums.js';
import { WORKFLOW_ROUTES } from './routes.js';
import { createSessionObservationStore } from './session-observation.js';
import {
  parseSessionRef,
  resolveSessionFile,
  sessionRefViews
} from './session-ref.js';

const log = debug('worker:runnable-cache');

/**
 * How long a SUCCESSFUL scan stays fresh.
 *
 * 30 s is the same tick as the server's default `poll_interval_seconds`, which
 * is also the monitor's refresh driver cadence (§4 갱신 driver): a shorter TTL
 * would only make the driver's own refill re-read what it just read, a longer
 * one would leave a freshly pinned `spec_review` invisible past a full tick.
 */
const POSITIVE_TTL_MS = 30_000;

/**
 * How long a FAILED scan is remembered before another `bd list` is allowed.
 *
 * A workspace that cannot be read (bad checkout, bd unavailable) is in every
 * subsequent snapshot too, so without this each push would spawn a fresh `bd`
 * process per broken repo. Deliberately double the success TTL — the failure is
 * the case where retrying is least likely to pay.
 */
const NEGATIVE_TTL_MS = 60_000;

/**
 * The routes worker admission accepts. Derived from the import-free canonical
 * enum so server and browser consumers share one vocabulary.
 *
 * @type {ReadonlySet<string>}
 */
export const RUNNABLE_ROUTES = new Set(WORKFLOW_ROUTES);

/**
 * One display-runnable bead. Deliberately a PROJECTION of the `bd list` row, not
 * the row itself: the monitor lane renders an id, a title and the 생성·수정 meta
 * line, and shipping whole bead records for every open issue in every repo would
 * put the entire backlog on the wire on every push.
 *
 * @typedef {Object} RunnableItem
 * @property {string} bead_id
 * @property {string} title
 * @property {string} route - The projected `metadata.route`, or `''`.
 * @property {boolean} admitted - Whether the row satisfies the legacy narrow
 * runnable qualification.
 * @property {'published'|'draft'|'none'|'conflict'|'n/a'|'shared_unavailable'} spec_state
 * @property {string} [shared_error]
 * @property {boolean} has_description
 * @property {boolean} awaiting_user
 * @property {string} [awaiting_user_reason]
 * @property {string} session_preferred_reason
 * @property {boolean} spec_after_blocker
 * @property {import('../list-adapters.js').ReleaseInfo} [release_info]
 * @property {import('../list-adapters.js').DependentsInfo} [dependents_info]
 * @property {boolean} worker_ineligible
 * @property {'worker'|'session'} exec_lane - How the row would run (UI-lbm5
 * §4.1), by the shared `execLaneOf` predicate.
 * @property {string} spec_id - The native-first resolved spec path. ADMISSION
 * semantics: a quick_fix row carries `''` even when a spec resolves, because a
 * quick_fix is admitted without one. NEVER read this to choose a scope source —
 * that is what `scope_spec_id` is for (UI-f1qy §4.4).
 * @property {boolean} published - Whether this bead carries a PUBLISHED spec:
 * a resolved spec path plus a format-valid `spec_review` receipt (2026-08-24
 * spec-evidence consumer spec §2). Route-agnostic on purpose — that predicate
 * carries no route condition, and `spec_id` above is blanked for a quick_fix
 * row by admission semantics, so a consumer asking "does this bead have a
 * published spec?" must read THIS field instead. Consequence: a quick_fix row
 * that really does carry a published spec answers `true` here, where the
 * monitor's older `!!spec_id` reading answered false.
 * @property {string} scope_spec_id - The resolved artifact path this row's
 * SCOPE is declared in, `''` when none resolves or the two spec surfaces
 * conflict. Decided for every route alike, so a quick_fix bead that does have a
 * spec still obeys the artifact-first rule instead of falling back to its
 * description.
 * @property {string[]|null} [description_scope] - The `## scope` section of the
 * row's description, carried ONLY when `scope_spec_id` is empty (one bead, one
 * scope source). `null` means the description declares no section. Internal to
 * the server: the monitor push strips it and ships `scope` alone.
 * @property {string|null} plan_path - `metadata.plan_path` when it is a
 * non-empty string (UI-qm12 §4.4). Carried so a runnable bead's declared scope
 * is read from the SAME artifact set as the queued beads' — loading it into a
 * lane must not change the overlap verdict. Pairs with the artifact source.
 * @property {import('../../app/utils/plan-group.js').PlanGroup} [plan_group] -
 * The plan 묶음 this row belongs to (UI-ruwu §1), projected from the same
 * workspace snapshot. Absent when the row is in no valid group.
 * @property {string[]} [scope] - The declared scope, attached ADDITIVELY by the
 * monitor pipeline: at the pinned base on a scope-cache hit, or copied straight
 * off `description_scope`. Absent means 판정 불가 (not yet read, unreadable, or
 * no declaration at all), never "no scope".
 * @property {string} spec_reviewer - Reviewer token from `spec_review`.
 * @property {'approved'|'authored'|'review_incomplete'|'none'} plan_state
 * @property {boolean} blocked - Membership in `ready_explain.blocked`.
 * @property {string[]} blocked_by - Direct `blocks` blocker ids.
 * @property {true} [blocked_without_ids] - A blocked candidate has no known blocker ids.
 * @property {string[]} labels - Labels carried for display.
 * @property {number} [priority] - The bd `priority` of the same snapshot row
 * (UI-f2sy §6.1): the monitor's priority filter and sort chain read it. Absent
 * when the row carries no finite number — never defaulted.
 * @property {string} [issue_type] - The bd `issue_type` of the same snapshot
 * row, for the monitor's type filter. Absent when empty.
 * @property {number|string|null} created_at
 * @property {number|string|null} updated_at
 * @property {Record<string, unknown>|null} workflow - The stepper projection for
 * this row (UI-eey2 §9.1), or null when the enrich could not be computed.
 * @property {Record<string, string>} exec_pins - Only the bead's EXECUTION
 * metadata pins, so the card can resolve its orchestration/worker chips without
 * the whole backlog's metadata riding the wire.
 * @property {string} [complex_reason] - The contract's 복잡 판정 signals joined
 * by `+` (UI-7nhi §2), judged by the server from label `complex` plus metadata
 * `complex_reason`. Absent when either half is missing or no signal survives the
 * enum — fail-quiet, like `spec_after_blocker`. Kept apart from `exec_pins`: a
 * pin is what the worker applies, a judgement is display only, and the worker
 * never reads this field.
 * @property {string} [hygiene_kind] - Non-empty metadata marker for the Worker
 * inspection shelf. Display only; unknown kinds are preserved.
 */

/**
 * One bead an interactive SESSION is working on (UI-yrzu §4.1) — a row the
 * runnable projection above rejects because its status is `in_progress`, not
 * `open`.
 *
 * The 자격 conditions of `RunnableItem` deliberately do NOT apply: a session
 * claims whatever issue it likes, so `worker-ineligible`, the route enum, the
 * `spec_review` receipt and phase-child parentage are all irrelevant here. The
 * only question this projection answers is "지금 누가 무엇을 하고 있나".
 *
 * The lane exclusion (활성 Worker attempt · queue · serial · pr_wait) belongs to
 * the CALLER's current state, exactly like `runnableFor`'s, so it is applied at
 * read time.
 *
 * @typedef {Object} SessionActiveItem
 * @property {string} bead_id
 * @property {string} title
 * @property {'in_progress'|'open'} status - The row's actual status; `open`
 * only for a bead holding a non-empty `external_wait` key (UI-l48z §4.1).
 * @property {string} route - `metadata.route`, or `''` when unpinned.
 * @property {string} spec_id - Resolved spec path; `''` when absent or in
 * conflict. Also the SCOPE source pointer for this row (UI-anna §3.1): a
 * session row has no admission semantics to blank it, so `RunnableItem`'s
 * separate `scope_spec_id` has no counterpart here.
 * @property {string|null} plan_path - `metadata.plan_path` when it is a
 * non-empty string, in the same shape and for the same reason as
 * `RunnableItem`'s (UI-qm12 §4.4): the session-held bead's declared scope is
 * read from the SAME artifact set (`[spec_id, plan_path?]`) a queued bead's is,
 * so 세션 착수 → 큐 적재 never changes the overlap verdict.
 * @property {string[]} [scope] - The declared scope, attached ADDITIVELY from
 * that artifact set on a scope-cache hit. Absent means 판정 불가 (not read yet,
 * unreadable, or nothing declared), never "no scope" — the same reading as
 * `RunnableItem.scope`.
 * @property {string[]} labels - Non-policy labels, same normalization as
 * `RunnableItem`.
 * @property {number|string|null} created_at
 * @property {number|string|null} updated_at
 * @property {number|string|null} started_at
 * @property {Record<string, unknown>|null} workflow - Stepper projection for
 * this row, or null when the enrich could not be computed.
 * @property {boolean} blocked - Membership in `ready_explain.blocked`.
 * @property {string[]} blocked_by - Direct `blocks` blocker ids.
 * @property {SessionRefView[]} session_refs - `metadata.session_ref` projected
 * for display (UI-4xzk §4.1), read from THIS scan's row so the bucket still
 * costs no extra `bd` process. Empty when the key is absent, every item is
 * malformed, or the projection failed.
 * @property {boolean} has_external_wait - Whether the row carries an
 * `external_wait` key at all, whatever its value (UI-lxxf §3.1). An
 * `in_progress` row keeps the key without the item's status saying so; the
 * `[마무리]` button reads this.
 * @property {Record<string, unknown>} [session_observation] - Prepared local
 * usage and delegation facts for the current reference.
 */

/**
 * The metadata keys an execution chip may be resolved from: the 17 per-Bead
 * execution pins (session keys AND the orchestration keys) plus the two
 * account pins. Anything else in `metadata` stays off the wire. The
 * orchestration keys ride along because the monitor lane resolves its
 * execution chips from these pins: without `orchestration_model` here a pinned
 * card would read as unpinned on that surface.
 *
 * `applied_exec_preset` and `chip_preset_source` ride along for the SAME
 * reason at one remove (UI-wg68 §5.1): the chip-binding state judgment reads
 * those two identity keys BESIDE the 17 pins, in one object, to decide whether
 * a bound chip is `applied`, `diverged` or `unapplied`. Splitting them off the
 * pin projection would leave a candidate card able to compare pins it cannot
 * attribute, so the card would draw no state at all. Neither key is a pin: the
 * apply path writes them in the same argv but they stand outside
 * `BEAD_PIN_KEYS` and outside every profile's preset vocabulary (design §4.6).
 *
 * The quick_fix storage keys are deliberately not here: they live in workspace
 * kv and the queue, never in a Bead's metadata (design §5).
 *
 * @type {ReadonlyArray<string>}
 */
const EXEC_PIN_KEYS = [
  ...BEAD_PIN_KEYS,
  ...ACCOUNT_KEYS,
  APPLIED_EXEC_PRESET_KEY,
  CHIP_PRESET_SOURCE_KEY
];

/**
 * Project the execution pins of one row's metadata (UI-eey2 §9.1). Non-string
 * values are dropped rather than coerced: a pin is an enum token, and a number
 * where one belongs is a malformed record, not a selection.
 *
 * @param {Record<string, unknown>} meta
 * @returns {Record<string, string>}
 */
function execPinsOf(meta) {
  /** @type {Record<string, string>} */
  const pins = {};
  for (const key of EXEC_PIN_KEYS) {
    const value = meta[key];
    if (typeof value === 'string' && value.length > 0) {
      pins[key] = value;
    }
  }
  return pins;
}

/**
 * Keep a timestamp only in the shapes the client can format; anything else
 * becomes null so the row simply renders no meta line (same rule as
 * `title-cache.js`).
 *
 * @param {unknown} value
 * @returns {number|string|null}
 */
function stampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The bead's metadata bag from a `bd list --json` row, or an empty object.
 * `bd list` nests the durable workflow keys under `metadata` (same field
 * `bd-metadata.js` `scanBeads()` reads for `pr_url`).
 *
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown>}
 */
function metadataOf(row) {
  const md = row.metadata;
  return md && typeof md === 'object'
    ? /** @type {Record<string, unknown>} */ (md)
    : {};
}

/**
 * Whether a row is a full_plan phase child (`UI-xxxx.N`).
 *
 * Same predicate as `app/views/worker/index.js` `isPhaseChild()`: a phase child
 * is a sub-unit of its parent plan's execution, never a standalone worker
 * candidate. Judged by the flattened `parent` edge OR a dotted id suffix,
 * because a list row may omit `parent`.
 *
 * @param {Record<string, unknown>} row
 * @returns {boolean}
 */
function isPhaseChild(row) {
  const raw = row.parent;
  const has_parent =
    typeof raw === 'string'
      ? raw.length > 0
      : !!(raw && typeof raw === 'object' && /** @type {any} */ (raw).id);
  return has_parent || /\.\d+$/.test(typeof row.id === 'string' ? row.id : '');
}

/**
 * Derive the display-only plan state using the workflow consumer's receipt
 * parsers. New keys win without malformed-key fallback, matching
 * `workflow-enrich.js` `planStage()`; legacy keys remain read-only compatibility.
 *
 * @param {Record<string, unknown>} meta
 * @param {string} route
 * @returns {'approved'|'authored'|'review_incomplete'|'none'}
 */
function planState(meta, route) {
  if (route !== 'full_plan') {
    return 'none';
  }
  const plan_path =
    typeof meta.plan_path === 'string' ? meta.plan_path.trim() : '';
  if (plan_path.length === 0) {
    return 'none';
  }

  const has_new_approval = Object.hasOwn(meta, 'plan_approval');
  // Same D7 discrimination as `workflow-enrich.js` `planStage()` (UI-y9hl U3):
  // a 40hex review pair is a review, so the legacy approval reading of the same
  // `plan_review` string is skipped for it.
  const plan_record = classifyPlanReviewRecord(meta);
  const legacy_approval =
    has_new_approval || plan_record.kind !== 'none'
      ? null
      : parsePlanReceipt(meta.plan_review);
  const approval = has_new_approval
    ? parsePlanApprovalReceipt(meta.plan_approval)
    : legacy_approval;
  if (approval) {
    return 'approved';
  }
  if (plan_record.kind !== 'none') {
    return plan_record.kind === 'review' ? 'authored' : 'review_incomplete';
  }

  const review = Object.hasOwn(meta, 'plan_review')
    ? parsePlanReviewReceipt(meta.plan_review)
    : null;
  return review ? 'authored' : 'none';
}

/**
 * Adopt one open non-phase row, then project its narrow admission judgment as
 * facts. Lane exclusion stays read-time because it depends on caller state.
 *
 * @param {Record<string, unknown>} row
 * @param {string[]|null} blocked_by - Null means no `ready_explain` source.
 * @param {import('../list-adapters.js').DecorationContext} context
 * @returns {RunnableItem|null}
 */
function qualify(row, blocked_by, context) {
  const bead_id = typeof row.id === 'string' ? row.id : '';
  if (bead_id.length === 0) {
    return null;
  }
  if (row.status !== 'open') {
    return null;
  }
  if (isPhaseChild(row)) {
    return null;
  }
  const meta = metadataOf(row);
  const route = typeof meta.route === 'string' ? meta.route : '';
  const is_quick_fix = route === 'quick_fix';
  const spec = resolveSpecId(row);
  const evidence = resolveSpecEvidence(row);
  const shared = sharedSpecState(row);
  const spec_state = is_quick_fix
    ? 'n/a'
    : spec.conflict
      ? 'conflict'
      : shared || evidence.evidence;
  const has_description =
    typeof row.description === 'string' && row.description.trim().length > 0;
  const awaiting_user = Object.hasOwn(meta, 'awaiting_user');
  const worker_ineligible = isWorkerIneligible(row.labels);
  const awaiting_user_reason = awaitingUserReason(meta);
  const release_info = releaseInfoFor(bead_id, context);
  const dependents_info = dependentsInfoFor(bead_id, context);
  const plan_group = planGroupIndexFor(context.snapshot).get(bead_id);
  // `worker-ineligible` no longer keeps a row out (UI-lbm5 §4.2): it is
  // admitted and runs in the session lane.
  const admitted =
    RUNNABLE_ROUTES.has(route) &&
    (is_quick_fix ? has_description : spec_state === 'published');
  const normalized_spec_review =
    plan_group?.spec_review ||
    (typeof meta.spec_review === 'string' ? meta.spec_review.trim() : '');
  const spec_id = !is_quick_fix && spec_state === 'published' ? spec.path : '';
  const spec_reviewer =
    !is_quick_fix &&
    spec_state === 'published' &&
    ADMISSION_RECEIPT_RE.test(normalized_spec_review)
      ? normalized_spec_review.slice(0, normalized_spec_review.indexOf('@'))
      : '';
  const plan_path =
    typeof meta.plan_path === 'string' ? meta.plan_path.trim() : '';
  // scope 원천은 admission `spec_id`와 무관하게 `resolveSpecId`로 판정한다
  // (UI-f1qy §4.4): quick_fix 행의 `spec_id`는 admission 의미상 언제나 빈
  // 문자열이라, 그것을 재사용하면 스펙이 실제로 해석되는 quick_fix bead가
  // 아티팩트-우선 규칙을 어기고 description으로 떨어진다.
  const scope_spec_id = spec.conflict || shared ? '' : spec.path;
  // 발행 여부도 route와 무관하게 판정한다 (UI-vb7u §2·§3): 위 `spec_id`는
  // quick_fix 행에서 admission 의미상 비어 있으므로, "이 bead에 발행된 spec이
  // 있는가"를 묻는 소비자가 그것을 읽으면 안 된다.
  const published = (shared || evidence.evidence) === 'published';
  const complex_reason = complexReason(row.labels, meta);
  const hygiene_kind =
    typeof meta.hygiene_kind === 'string' ? meta.hygiene_kind.trim() : '';
  /** @type {RunnableItem} */
  const item = {
    bead_id,
    title: typeof row.title === 'string' ? row.title : '',
    route,
    admitted,
    spec_state,
    ...(typeof row.shared_error === 'string'
      ? { shared_error: row.shared_error }
      : {}),
    has_description,
    awaiting_user,
    ...(awaiting_user_reason ? { awaiting_user_reason } : {}),
    session_preferred_reason: worker_ineligible
      ? ''
      : sessionPreferredReason(row.labels, meta),
    spec_after_blocker: specAfterBlockerActive(row.labels, blocked_by || []),
    ...(release_info ? { release_info } : {}),
    ...(dependents_info ? { dependents_info } : {}),
    worker_ineligible,
    exec_lane: execLaneOf(row.labels, meta),
    spec_id,
    published,
    scope_spec_id,
    plan_path: plan_path.length > 0 ? plan_path : null,
    ...(plan_group ? { plan_group } : {}),
    spec_reviewer,
    plan_state:
      is_quick_fix || spec_state !== 'published'
        ? 'none'
        : shared && plan_group?.plan_path
          ? 'approved'
          : planState(meta, route),
    blocked: blocked_by !== null,
    blocked_by: blocked_by || [],
    ...(blocked_by !== null && blocked_by.length === 0
      ? { blocked_without_ids: true }
      : {}),
    labels: workerLabels(row.labels),
    ...(typeof row.priority === 'number' && Number.isFinite(row.priority)
      ? { priority: row.priority }
      : {}),
    ...(typeof row.issue_type === 'string' && row.issue_type.length > 0
      ? { issue_type: row.issue_type }
      : {}),
    created_at: stampOf(row.created_at),
    updated_at: stampOf(row.updated_at),
    workflow: null,
    exec_pins: execPinsOf(meta),
    ...(complex_reason ? { complex_reason } : {}),
    ...(hygiene_kind ? { hygiene_kind } : {})
  };
  if (shared) {
    item.scope = plan_group?.scope;
  } else if (scope_spec_id.length === 0) {
    item.description_scope = parseDescriptionScope(row.description);
  }
  return item;
}

/**
 * A session row's timestamp, with the shared snapshot's "unparseable" sentinel
 * removed (UI-yrzu §5·§10).
 *
 * `list-adapters.js normalizeIssueList()` turns a missing or unparseable
 * `created_at`/`updated_at` into `0` before this cache ever sees the row. The
 * session tile's 경과 줄 falls back from `started_at` to `updated_at` through
 * `validTime`, which reads that `0` as a real 1970 timestamp and renders "56년
 * 전" where the spec asks for no line at all (§5·§10). The other readers of
 * these fields go through `formatRelativeTime`, which already answers `''` for
 * `0`, so only this lane needed the sentinel removed.
 *
 * @param {unknown} value
 * @returns {number|string|null}
 */
function sessionStamp(value) {
  const stamp = stampOf(value);
  return stamp === 0 ? null : stamp;
}

/**
 * The 판정 for a SESSION-held bead (UI-yrzu §3), minus the lane exclusion, which
 * the caller applies at read time exactly like the runnable one.
 *
 * Only two things disqualify a row here: no id, and a status that is neither
 * `in_progress` nor `open` with a non-empty `external_wait` key (UI-l48z §4.1).
 * Everything `qualify()` additionally demands — the route enum,
 * the `spec_review` receipt, `worker-ineligible`, phase-child parentage — is a
 * WORKER admission condition, and a session is not the worker.
 *
 * @param {Record<string, unknown>} row
 * @param {string[]|null} blocked_by - Null means no `ready_explain` source.
 * @returns {SessionActiveItem|null}
 */
function qualifySession(row, blocked_by = null) {
  const bead_id = typeof row.id === 'string' ? row.id : '';
  if (bead_id.length === 0) {
    return null;
  }
  /** @type {'in_progress'|'open'} */
  let status;
  if (row.status === 'in_progress') {
    status = 'in_progress';
  } else if (row.status === 'open' && hasExternalWait(row)) {
    status = 'open';
  } else {
    return null;
  }
  const meta = metadataOf(row);
  const spec = resolveSpecId(row);
  const plan_path =
    typeof meta.plan_path === 'string' ? meta.plan_path.trim() : '';
  return {
    bead_id,
    title: typeof row.title === 'string' ? row.title : '',
    status,
    route: typeof meta.route === 'string' ? meta.route : '',
    spec_id: spec.conflict ? '' : spec.path,
    plan_path: plan_path.length > 0 ? plan_path : null,
    labels: workerLabels(row.labels),
    created_at: sessionStamp(row.created_at),
    updated_at: sessionStamp(row.updated_at),
    started_at: sessionStamp(row.started_at),
    workflow: null,
    blocked: blocked_by !== null,
    blocked_by: blocked_by || [],
    session_refs: sessionRefsOf(meta),
    has_external_wait: hasExternalWaitKey(row)
  };
}

/**
 * Whether the row carries a non-empty string `external_wait` metadata key.
 *
 * @param {Record<string, unknown>} row
 * @returns {boolean}
 */
function hasExternalWait(row) {
  const value = metadataOf(row).external_wait;
  return typeof value === 'string' && value.length > 0;
}

/**
 * Whether the row's metadata holds an `external_wait` key, even an empty or
 * non-string one (UI-lxxf §3.1, §3.4 — the `[마무리]` gate reads key presence).
 *
 * @param {Record<string, unknown>} row
 * @returns {boolean}
 */
export function hasExternalWaitKey(row) {
  return Object.prototype.hasOwnProperty.call(metadataOf(row), 'external_wait');
}

/**
 * Project one row's `session_ref` metadata, swallowing a projection failure to
 * an empty list — the same convention `workflow: null` follows, because a
 * filesystem fault while locating a transcript must not drop the whole row.
 *
 * @param {Record<string, unknown>} meta
 * @returns {SessionRefView[]}
 */
function sessionRefsOf(meta) {
  try {
    return sessionRefViews(meta);
  } catch (err) {
    log('session_ref projection failed: %o', err);
    return [];
  }
}

/**
 * Read direct blocker ids from one `bd ready --explain` blocked row using the
 * same string-or-`{ id }` convention as `list-adapters.js` (UI-2gi1 §6.1).
 *
 * @param {Record<string, unknown>} row
 * @returns {string[]}
 */
function blockerIds(row) {
  if (!Array.isArray(row.blocked_by)) {
    return [];
  }
  /** @type {string[]} */
  const ids = [];
  for (const entry of row.blocked_by) {
    const id =
      entry && typeof entry === 'object'
        ? String(/** @type {Record<string, unknown>} */ (entry).id ?? '')
        : String(entry ?? '');
    if (id.length > 0) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Direct `blocks` blocker ids embedded in the bead's own `bd list` row — the
 * second source spec §6.1 names for when the explain row carries membership but
 * no blocker ids of its own.
 *
 * Both edge shapes this codebase already reads are accepted: the `bd show`
 * shape (`dependency_type` + `id`, `title-cache.js`) and the embedded `bd list`
 * shape (`type` + `depends_on_id`, `list-adapters.js`). Neither is guessed at —
 * an unrecognized row simply contributes nothing.
 *
 * @param {Record<string, unknown>} row
 * @returns {string[]}
 */
function embeddedBlockerIds(row) {
  if (!Array.isArray(row.dependencies)) {
    return [];
  }
  /** @type {string[]} */
  const ids = [];
  for (const dep of row.dependencies) {
    if (!dep || typeof dep !== 'object' || Array.isArray(dep)) {
      continue;
    }
    const edge = /** @type {Record<string, unknown>} */ (dep);
    if ((edge.dependency_type ?? edge.type) !== 'blocks') {
      continue;
    }
    const id =
      typeof edge.depends_on_id === 'string' && edge.depends_on_id.length > 0
        ? edge.depends_on_id
        : typeof edge.id === 'string'
          ? edge.id
          : '';
    if (id.length > 0) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Create a runnable-candidate cache. One instance is held process-wide by the
 * worker runtime, next to the title cache, so every monitor push shares one
 * fill queue.
 *
 * Everything the cache depends on is injectable so the unit stays a pure test:
 * `now` for the TTL clock, `requestSnapshot` for the shared generation, and
 * `subscriberCount` for the "nobody is watching" gate.
 *
 * @param {{
 *   now?: () => number,
 *   positive_ttl_ms?: number,
 *   negative_ttl_ms?: number,
 *   requestSnapshot?: (workspace: string, cause: string) => Promise<{ ok: boolean, stale?: boolean, snapshot?: { generation?: number, all?: unknown[], ready_explain?: { blocked?: unknown[] } } }>,
 *   subscriberCount?: () => number,
 *   enrichWorkflow?: (issue: unknown, workspace: string, probes: WorkflowProbeContext|null) => Record<string, unknown>|null
 * }} [options]
 */
export function createRunnableCache(options = {}) {
  const now = options.now || (() => Date.now());
  const positive_ttl_ms =
    typeof options.positive_ttl_ms === 'number'
      ? options.positive_ttl_ms
      : POSITIVE_TTL_MS;
  const negative_ttl_ms =
    typeof options.negative_ttl_ms === 'number'
      ? options.negative_ttl_ms
      : NEGATIVE_TTL_MS;
  const enrichWorkflow =
    options.enrichWorkflow ||
    ((
      /** @type {any} */ issue,
      /** @type {string} */ workspace,
      /** @type {WorkflowProbeContext|null} */ probes
    ) => enrichIssueWorkflow(issue, workspace, undefined, probes));
  const requestSnapshot =
    typeof options.requestSnapshot === 'function'
      ? options.requestSnapshot
      : requestWorkspaceSnapshot;

  /**
   * How many clients are watching the monitor. The LIVE wiring replaces this
   * with `monitorPipelineSubscriberCount` (ws/monitor-handlers.js) — the module
   * cannot import that itself without an import cycle. A directly constructed
   * cache with no wiring counts as watched, so a unit test asking for candidates
   * gets them; the "0 subscribers" contract is exercised by injecting 0.
   *
   * @type {() => number}
   */
  let subscriberCount =
    typeof options.subscriberCount === 'function'
      ? options.subscriberCount
      : () => 1;

  /**
   * Candidate, session and deferred rows share one workspace snapshot and
   * timestamp, so refresh and failure handling apply to them together.
   *
   * @type {Map<string, { items: RunnableItem[], session_active: SessionActiveItem[], deferred: ReturnType<typeof deferredRows>, at: number }>}
   */
  const records = new Map();
  /** @type {Map<string, number>} */
  const failed = new Map();
  /**
   * Scans currently running, keyed by resolved workspace. A workspace already
   * being scanned is NOT queued again — the in-flight run's completion is what
   * delivers it, so a burst of pushes collapses to one `bd list`.
   *
   * @type {Map<string, Promise<boolean>>}
   */
  const in_flight = new Map();
  /** @type {((workspace: string) => void)|null} */
  let onFilled = null;

  /**
   * Workspace keys are RESOLVED like the queue store's, so the aggregation's
   * root and the invalidation's root address the same repo.
   *
   * @param {string} workspace
   * @returns {string}
   */
  function keyOf(workspace) {
    return path.resolve(String(workspace || ''));
  }

  const observation_store = createSessionObservationStore({
    onChange(workspace, bead_id, observation) {
      const hit = records.get(keyOf(workspace));
      const row = hit?.session_active.find(
        (candidate) => candidate.bead_id === bead_id
      );
      if (!row) {
        return;
      }
      row.session_observation = observation;
      announceFilled(keyOf(workspace));
    }
  });

  /**
   * The workflow projector for one workspace and ONE fill's probe context. The
   * `bd list` row already carries everything `enrichIssueWorkflow` reads, so the
   * stepper costs NO extra bd call (UI-eey2 §9.1), and the context passed here
   * is the one this fill warmed (UI-hhn9 §4.1): no row re-reads HEAD, and a
   * newer generation never swaps the context of a fill already running.
   * Fail-quiet per row: an enrich that throws leaves that one card with no
   * stepper instead of dropping it from the lane.
   *
   * @param {string} root - Already-resolved workspace key.
   * @param {WorkflowProbeContext} probes
   * @returns {(issue: unknown) => Record<string, unknown>|null}
   */
  function enrichFor(root, probes) {
    return (issue) => {
      try {
        return enrichWorkflow(issue, root, probes) || null;
      } catch (err) {
        log('workflow enrich failed in %s: %o', root, err);
        return null;
      }
    };
  }

  /**
   * The probe context a fill uses when the async warm produced none. Every git
   * fact reads as undetermined, which is what §4.2 asks for: a probe failure
   * leaves freshness undecided, and NEVER falls back to a synchronous `git`
   * child process the way a `null` context would.
   *
   * @returns {WorkflowProbeContext}
   */
  function undecidedProbes() {
    return {
      head: null,
      branch_tips: new Map(),
      dirty_paths: new Set(),
      checked_paths: new Set(),
      undetermined: new Set()
    };
  }

  /**
   * Warm the shared git facts for one fill, fail-quiet.
   *
   * The mutable facts are warmed from `snapshot.all` through the generation
   * context, the immutable cursors only for the rows that will be projected.
   *
   * @param {string} root
   * @param {Array<Record<string, unknown>>} selected
   * @param {{ generation?: number, all?: unknown[] }} snapshot
   * @returns {Promise<WorkflowProbeContext>}
   */
  async function warmProbes(root, selected, snapshot) {
    try {
      const context = await warmWorkflowProbes(
        /** @type {any} */ (selected),
        root,
        /** @type {any} */ (snapshot)
      );
      return context || undecidedProbes();
    } catch (err) {
      log('workflow probe warm failed in %s: %o', root, err);
      return undecidedProbes();
    }
  }

  /**
   * Read one workspace's shared snapshot and keep the rows that qualify. Every
   * failure mode — not ok, stale, unreadable payload, non-array rows — collapses
   * to null, because the caller treats them identically: negative-cache and move
   * on.
   *
   * The shared `--all` generation supplies all three buckets.
   *
   * The rows are qualified FIRST without a workflow projection, so the async
   * git warm runs once for exactly the rows the projection will cover, and the
   * `workflow` field is filled afterwards from that one context (UI-hhn9 §4.1).
   * The eligibility 판정 is never duplicated here — it stays `qualify`'s and
   * `qualifySession`'s alone.
   *
   * @param {string} root - Already-resolved workspace key.
   * @returns {Promise<{ items: RunnableItem[]|null, session_active: SessionActiveItem[], deferred: ReturnType<typeof deferredRows> }>}
   */
  async function fetchRunnable(root) {
    const result = await requestSnapshot(root, 'monitor-runnable');
    const snapshot =
      /** @type {{ generation?: number, all?: unknown[], ready_explain?: { blocked?: unknown[] } }|undefined} */ (
        /** @type {any} */ (result).snapshot
      );
    const rows = Array.isArray(snapshot?.all) ? snapshot.all : null;
    if (!result.ok || result.stale || !snapshot || !rows) {
      return { items: null, session_active: [], deferred: [] };
    }
    /** @type {Map<string, string[]>|null} */
    let blockers_by_id = null;
    const blocked = snapshot.ready_explain?.blocked;
    if (Array.isArray(blocked)) {
      blockers_by_id = new Map();
      for (const raw of blocked) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          continue;
        }
        const row = /** @type {Record<string, unknown>} */ (raw);
        const id = typeof row.id === 'string' ? row.id : String(row.id ?? '');
        if (id.length > 0) {
          blockers_by_id.set(id, blockerIds(row));
        }
      }
    }
    /** @type {RunnableItem[]} */
    const items = [];
    /** @type {SessionActiveItem[]} */
    const session_active = [];
    /** @type {Record<string, unknown>[]} */
    const deferred_issues = [];
    /** @type {Array<{ row: Record<string, unknown>, item: RunnableItem|SessionActiveItem }>} */
    const projected = [];
    const decoration_context = createDecorationContext(
      /** @type {import('../workspace-snapshot-coordinator.js').WorkspaceSnapshot} */ (
        snapshot
      ),
      root
    );
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') {
        continue;
      }
      if (/** @type {any} */ (raw).issue_type === 'gate') {
        continue;
      }
      const row = /** @type {Record<string, unknown>} */ (raw);
      if (row.status === 'deferred' && typeof row.id === 'string') {
        deferred_issues.push(row);
        continue;
      }
      const explained = blockers_by_id?.get(
        typeof row.id === 'string' ? row.id : String(row.id ?? '')
      );
      // Membership stays the explain row's alone; only the ids fall back, so a
      // bead the explain source never called blocked can never gain a chip here.
      const blocked_by =
        explained === undefined
          ? null
          : explained.length > 0
            ? explained
            : embeddedBlockerIds(row);
      // A bead parked on an external job is held by its session, not runnable:
      // it skips the runnable 판정 and goes straight to the session bucket.
      const item = hasExternalWait(row)
        ? null
        : qualify(row, blocked_by, decoration_context);
      if (item) {
        items.push(item);
        projected.push({ row, item });
        continue;
      }
      // The second bucket of the SAME pass: a row the runnable 판정 rejected is
      // still a fact about the repo when a session holds it (UI-yrzu §4.1).
      const session_item = qualifySession(row, blocked_by);
      if (session_item) {
        session_active.push(session_item);
        projected.push({ row, item: session_item });
      }
    }
    /** @type {ReturnType<typeof deferredRows>} */
    let deferred = [];
    if (projected.length > 0 || deferred_issues.length > 0) {
      const probes = await warmProbes(
        root,
        [...projected.map((entry) => entry.row), ...deferred_issues],
        snapshot
      );
      const enrich = enrichFor(root, probes);
      for (const entry of projected) {
        entry.item.workflow = enrich(entry.row);
      }
      const plan_groups = planGroupIndexFor(decoration_context.snapshot);
      deferred = deferredRows(
        deferred_issues.map((row) => {
          const id = String(row.id);
          return {
            ...row,
            workflow: enrich(row),
            release_info: releaseInfoFor(id, decoration_context),
            dependents_info: dependentsInfoFor(id, decoration_context),
            plan_group: plan_groups.get(id)
          };
        })
      );
    }
    /** @type {Array<{ bead_id: string, provider: 'claude'|'codex', session_id: string, file: string }>} */
    const observation_targets = [];
    for (const entry of projected) {
      if (
        !session_active.includes(/** @type {SessionActiveItem} */ (entry.item))
      ) {
        continue;
      }
      const refs = parseSessionRef(metadataOf(entry.row).session_ref);
      const current = refs[refs.length - 1];
      if (
        !current ||
        current.provider === 'hermes' ||
        current.provider === 'agy'
      ) {
        continue;
      }
      const location = resolveSessionFile(current);
      if (location.locality === 'local' && location.file) {
        observation_targets.push({
          bead_id: entry.item.bead_id,
          provider: current.provider,
          session_id: current.session_id,
          file: location.file
        });
      }
    }
    if (subscriberCount() <= 0) {
      observation_store.clear();
      return { items, session_active, deferred };
    }
    observation_store.reconcile(root, observation_targets);
    for (const item of session_active) {
      const observation = observation_store.get(root, item.bead_id);
      if (observation) {
        item.session_observation = observation;
      }
    }
    return { items, session_active, deferred };
  }

  /**
   * @param {string} key
   */
  function announceFilled(key) {
    if (!onFilled) {
      return;
    }
    try {
      onFilled(key);
    } catch (err) {
      log('runnable fill callback failed for %s: %o', key, err);
    }
  }

  /**
   * One shared scan for one workspace. NEVER rejects: every failure is a
   * negative-cache entry and a log line.
   *
   * A failed refresh must NOT evict what is already cached (same rule as
   * `title-cache.js`): dropping candidates the reader already sees because `bd`
   * hiccupped is a regression. Only the retry is suppressed.
   *
   * @param {string} workspace
   */
  function startFill(workspace) {
    const key = keyOf(workspace);
    const run = (async () => {
      try {
        const fetched = await fetchRunnable(key);
        if (subscriberCount() <= 0) {
          observation_store.clear();
          return false;
        }
        if (fetched.items) {
          records.set(key, {
            items: fetched.items,
            session_active: fetched.session_active,
            deferred: fetched.deferred,
            at: now()
          });
          failed.delete(key);
          return true;
        }
        failed.set(key, now() + negative_ttl_ms);
        log('runnable list unreadable for %s', key);
        return false;
      } catch (err) {
        failed.set(key, now() + negative_ttl_ms);
        log('runnable scan failed for %s: %o', key, err);
        return false;
      } finally {
        in_flight.delete(key);
      }
    })();
    in_flight.set(key, run);
    void run.then((ok) => {
      if (ok) {
        announceFilled(key);
      }
    });
  }

  /**
   * The gate every fill passes through: no watchers, an in-flight scan, or a
   * live negative-cache entry each mean "do not spawn `bd` right now".
   *
   * @param {string} workspace
   */
  function queueFill(workspace) {
    if (subscriberCount() <= 0) {
      // Nobody is watching the monitor, so there is no snapshot for a fill to
      // land on — spawning `bd` per repo here would be pure waste (spec §4).
      return;
    }
    const key = keyOf(workspace);
    if (in_flight.has(key)) {
      return;
    }
    const until = failed.get(key);
    if (typeof until === 'number') {
      if (until > now()) {
        return;
      }
      failed.delete(key);
    }
    startFill(workspace);
  }

  /**
   * The fill-free half of the read path: what the cache holds RIGHT NOW, minus
   * the excluded ids. Written apart from {@link readBucket} so a snapshot
   * decoration can consume the bucket without side effects (UI-0a2m) — the
   * worker channel's `decorateQueue` runs on every reply and fanout, and a read
   * that spawned `bd` from there would fire on paths that never asked for a
   * scan (unit tests included). Freshness for that consumer is owned by the
   * subscribe-time `refresh` and the periodic driver.
   *
   * @template {'items'|'session_active'} B
   * @param {string} workspace
   * @param {B} bucket
   * @param {Iterable<string>} [exclude_ids]
   * @returns {B extends 'items' ? RunnableItem[] : SessionActiveItem[]}
   */
  function peekBucket(workspace, bucket, exclude_ids) {
    const hit = records.get(keyOf(workspace));
    if (!hit) {
      return /** @type {any} */ ([]);
    }
    const rows = /** @type {Array<{ bead_id: string }>} */ (hit[bucket]);
    const excluded = exclude_ids ? new Set(exclude_ids) : null;
    return /** @type {any} */ (
      excluded
        ? rows.filter((item) => !excluded.has(item.bead_id))
        : rows.slice()
    );
  }

  /**
   * @param {string} key
   */
  function recordExpired(key) {
    const hit = records.get(key);
    return !hit || now() - hit.at >= positive_ttl_ms;
  }

  /**
   * The shared read path of both buckets: one TTL check, one refill trigger,
   * one exclusion filter. Written once so `runnableFor` and `sessionActiveFor`
   * cannot drift apart in freshness or in what "already in a lane" means.
   *
   * @template {'items'|'session_active'} B
   * @param {string} workspace
   * @param {B} bucket
   * @param {Iterable<string>} [exclude_ids]
   * @returns {B extends 'items' ? RunnableItem[] : SessionActiveItem[]}
   */
  function readBucket(workspace, bucket, exclude_ids) {
    if (recordExpired(keyOf(workspace))) {
      queueFill(workspace);
    }
    return peekBucket(workspace, bucket, exclude_ids);
  }

  /**
   * Apply the legacy narrow runnable view without changing cached population.
   *
   * @param {RunnableItem[]} rows
   * @param {boolean} include_unadmitted
   */
  function selectRunnable(rows, include_unadmitted) {
    return include_unadmitted
      ? rows
      : rows.filter((item) => item.admitted === true);
  }

  return {
    /**
     * Register the "new candidates landed" callback. The ws layer wires this to
     * the monitor push, which is the whole delivery path for a candidate that
     * missed the snapshot that asked for it.
     *
     * @param {((workspace: string) => void)|null} fn
     */
    setOnFilled(fn) {
      onFilled = typeof fn === 'function' ? fn : null;
    },

    /**
     * Wire the live monitor subscriber count (see the field's own note for why
     * it cannot be an import).
     *
     * @param {(() => number)|null} fn
     */
    setSubscriberCount(fn) {
      subscriberCount = typeof fn === 'function' ? fn : () => 1;
    },

    /** Stop local transcript readers once neither live card channel can use them. */
    releaseObservationsIfIdle() {
      if (subscriberCount() <= 0) {
        observation_store.clear();
      }
    },

    /**
     * This workspace's runnable candidates, minus the ids the caller already has
     * in a lane. SYNCHRONOUS and side-effect-free from the caller's view: a cold
     * miss is an empty array plus a queued async fill whose completion re-pushes
     * the snapshot.
     *
     * `exclude_ids` is passed IN rather than read from the queue store here: the
     * aggregation already holds that workspace's decorated `queue`/`pr_wait`/
     * `done`, and reaching back into the store from the cache would give the
     * same bead two different lane verdicts in one snapshot.
     *
     * An EXPIRED record still answers (stale-while-revalidate) — the lane keeps
     * rendering while the refresh runs, and a failed refresh leaves the stale
     * list in place.
     *
     * @param {string} workspace
     * @param {Iterable<string>} [exclude_ids]
     * @param {{ include_unadmitted?: boolean }} [options]
     * @returns {RunnableItem[]}
     */
    runnableFor(workspace, exclude_ids, { include_unadmitted = false } = {}) {
      return selectRunnable(
        readBucket(workspace, 'items', exclude_ids),
        include_unadmitted
      );
    },

    /**
     * This workspace's SESSION-held beads, minus the ids the caller already has
     * in a lane or in an active worker attempt (UI-yrzu §3).
     *
     * Same TTL/fill/exclude contract as `runnableFor` — including the
     * stale-while-revalidate read — because both buckets are the same scan, and
     * the two lanes disagreeing about how old the repo's picture is would be a
     * bug the user reads as a flickering tile.
     *
     * @param {string} workspace
     * @param {Iterable<string>} [exclude_ids]
     * @returns {SessionActiveItem[]}
     */
    sessionActiveFor(workspace, exclude_ids) {
      return readBucket(workspace, 'session_active', exclude_ids);
    },

    /**
     * @param {string} workspace
     */
    deferredPeek(workspace) {
      return records.get(keyOf(workspace))?.deferred.slice() || [];
    },

    /**
     * The session bucket WITHOUT the refill trigger (UI-0a2m) — the worker
     * channel's snapshot decoration reads this on every reply/fanout, so the
     * read itself must stay side-effect-free. See {@link peekBucket}.
     *
     * @param {string} workspace
     * @param {Iterable<string>} [exclude_ids]
     * @returns {SessionActiveItem[]}
     */
    sessionActivePeek(workspace, exclude_ids) {
      return peekBucket(workspace, 'session_active', exclude_ids);
    },

    /**
     * The runnable bucket WITHOUT the refill trigger (UI-f3ma) — the worker
     * channel's `bead_scope` decoration reads this on every reply/fanout to
     * cover the 후보 lane, so the read itself must stay side-effect-free, the
     * same reason {@link sessionActivePeek} exists. The 실행가능 lane's own
     * freshness still comes from `runnableFor` and the periodic driver.
     *
     * @param {string} workspace
     * @param {Iterable<string>} [exclude_ids]
     * @param {{ include_unadmitted?: boolean }} [options]
     * @returns {RunnableItem[]}
     */
    runnablePeek(workspace, exclude_ids, { include_unadmitted = false } = {}) {
      return selectRunnable(
        peekBucket(workspace, 'items', exclude_ids),
        include_unadmitted
      );
    },

    /**
     * @param {string} workspace
     */
    fillState(workspace) {
      const key = keyOf(workspace);
      return {
        filled_at: records.get(key)?.at ?? null,
        in_flight: in_flight.has(key)
      };
    },

    /**
     * @param {string} workspace
     */
    needsRefresh(workspace) {
      const key = keyOf(workspace);
      const retry_at = failed.get(key);
      return (
        !in_flight.has(key) &&
        (retry_at === undefined || retry_at <= now()) &&
        recordExpired(key)
      );
    },

    /**
     * Ask for a re-scan regardless of how fresh the record is — the periodic
     * driver's entry point (spec §4 갱신 driver). Still gated on subscribers, an
     * in-flight scan and the failure TTL, so a tick can never outrun those.
     *
     * @param {string} workspace
     */
    refresh(workspace) {
      queueFill(workspace);
    },

    /**
     * Expire one workspace's record so the next read re-scans. Wired to
     * `onQueueChanged`. EXPIRE, never delete: a delete makes the next
     * synchronous read answer `[]` until the async `bd list` lands, which
     * blanks the 실행가능 lane for every push in between — with a live session
     * emitting queue events every few seconds the lane visibly flickers. The
     * stale list is safe to keep serving because the read-time `exclude_ids`
     * already removes any bead that just entered a lane, so "renders in two
     * lanes at once" cannot happen through this record.
     *
     * The negative entry is dropped too — a queue change is fresh evidence that
     * the workspace is being worked in, so holding a stale failure back would
     * only delay the recovery.
     *
     * @param {string} workspace
     */
    invalidate(workspace) {
      const key = keyOf(workspace);
      const hit = records.get(key);
      if (hit) {
        records.set(key, { ...hit, at: -Infinity });
      }
      failed.delete(key);
    },

    /**
     * Drop every cached workspace (test hook / restart semantics). The callbacks
     * are WIRING, not state, and survive — they are registered once per
     * instance, so clearing them here would silently kill the refill push.
     */
    clear() {
      observation_store.clear();
      records.clear();
      failed.clear();
      in_flight.clear();
    }
  };
}
