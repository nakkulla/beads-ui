/**
 * Compare implementation tasks (one Bead = one row, its terminal attempts
 * folded in) by the models that actually ran or by the recorded preset.
 * buildCompareModel is pure; collection reads workspace-owned evidence on demand.
 *
 * @import { ResolvedCatalog } from './runner-catalog.js'
 */
import node_fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  PROBLEM_BASELINE_MIN_SAMPLE,
  PROBLEM_KEYS,
  isDefaultProblemCriteria,
  normalizeProblemCriteria
} from '../../app/utils/compare-problem-criteria.js';
import {
  projectAttemptUsage,
  sumAttemptUsage
} from '../../app/utils/token-usage.js';
import {
  DELEGATED_EFFORT_TOKENS,
  IMPL_REVIEW_FIRST_KEY,
  parseExecReceipt,
  parseImplReviewFirst,
  parseReceipt,
  parseReviewStats
} from '../workflow-enrich.js';
import {
  peekWorkspaceSnapshot,
  requestWorkspaceSnapshot
} from '../workspace-snapshot-runtime.js';
import { createBeadTimeline } from './bead-timeline.js';
import {
  directHistoryWarning,
  restoreDirectHistory,
  saveDirectHistory
} from './compare-direct-history.js';
import {
  createCompareSources,
  prepareDirectIntervals
} from './compare-direct-sessions.js';
import { evidenceKey, knownEfforts } from './compare-evidence-store.js';
import { predecessors } from './compare-implementation.js';
import {
  historicalReviewKey,
  historicalReviewStatus,
  historicalReviewerName,
  readHistoricalReviewEvidence
} from './compare-review-evidence.js';
import { REVIEW_STEP_MODELS } from './exec-enums.js';
import { visibleWorkspaceRoots } from './foreign-blocker-status.js';
import { TERMINAL_ATTEMPT_STATUSES } from './queue-store.js';
import {
  effectiveVerifyPolicy,
  repoOpsDisplayFor,
  repoOpsVerifyReceiptState
} from './repo-ops-display.js';
import { runtimeCatalog } from './runner/index.js';
import {
  normalizeModelObservations,
  observedModelId
} from './runner/model-observation.js';
import { getWorkerRuntime } from './runtime.js';
import { beadsRootDir, historicalReviewEvidencePath } from './state-paths.js';

/**
 * Attempt statuses that ended the run, read from the queue store's own set
 * rather than copied. "Did this attempt reach an end" has one answer in this
 * process, and a second list would answer it differently the first time the
 * scheduler grows a status.
 *
 * @type {ReadonlySet<string>}
 */
export const COMPARE_TERMINAL_STATUSES = TERMINAL_ATTEMPT_STATUSES;

/**
 * The two statuses the 실패 column names. `stopped`/`discarded` are human
 * dispositions and `parked`/`waiting`/`retry_wait`/`superseded` are lane
 * states, so counting any of them as a failure would charge a preset for a
 * decision a person made.
 *
 * @type {ReadonlySet<string>}
 */
export const COMPARE_FAILED_STATUSES = new Set(['failed', 'orphaned']);

/** The label a signature axis takes when the record does not carry it. */
export const UNRECORDED = '미기록';

/** The label the 검증 column takes when neither source judged the row. */
export const VERIFY_UNKNOWN = '미상';

/**
 * @typedef {Object} CompareFilters
 * @property {string[]} root_dirs - Empty means every workspace.
 * @property {'impl_model'|'preset'} group_by
 * @property {string[]} routes - Empty means every route.
 * @property {number|null} since - Lower bound on a task's last `finished_at`, or null.
 * @property {number|null} until - Exclusive upper bound on a task's last `finished_at`, or null.
 * @property {string[]} orchestrators - Orchestrator names to keep; empty means every one.
 * @property {string[]} reviewers - Reviewer names to keep; empty means every one.
 * @property {string[]} orchestrator_versions
 * @property {string[]} implementation_versions
 * @property {ReturnType<typeof normalizeProblemCriteria>} problem_criteria
 */

/** Group names that are never compared for a best marker (§4.5). */
const MISSING_VERSION = '버전 근거 부족';
const MIXED_VERSION = '혼합';
const UNCOMPARABLE_NAMES = ['관측 기록 없음', '여러 오케스트레이터'];

/** The preset group of tasks that recorded no preset (§3.2). */
export const NO_PRESET = '프리셋 기록 없음';

/** Reviewer names a task can take beyond a leg or token label (§4.2). */
export const REVIEWER_UNCONFIRMED = '리뷰어 미확인';
export const REVIEWER_NONE = '리뷰 기록 없음';

/**
 * Receipt reviewer tokens that stand for an independent review: the contract's
 * reviewer list without the non-review verbs (§4.2 rule 3). `user`,
 * `resolver-self:…` and anything else are not evidence of one.
 *
 * @type {ReadonlySet<string>}
 */
const INDEPENDENT_REVIEWERS = new Set(
  REVIEW_STEP_MODELS.filter((name) => name !== 'self' && name !== 'skip')
);

/**
 * @typedef {Object} CompareIssueInput
 * @property {string} [shared_design]
 * @property {string} title
 * @property {string|null} issue_type
 * @property {string|null} route
 * @property {string[]} labels
 * @property {string|null} [close_reason]
 * @property {string|null} [status] - The bead's own status; `closed` marks a
 * landed outcome.
 * @property {{ round: number, blocking: number, minor: number, verdict: string, anchor: string }|null} impl_review_stats
 * @property {string|null} [impl_review] - The raw `impl_review` receipt.
 * @property {boolean} [invalid_impl_review] - A present, malformed receipt.
 * @property {string|null} [impl_review_first] - The raw first-round record,
 * parsed only by `parseImplReviewFirst`.
 * @property {string|null} [session_ref]
 * @property {string|null} [exec_receipt]
 * @property {string|null} [unit_plan]
 * @property {string|null} [pr_url]
 * @property {string|null} [created_at]
 */

/**
 * @typedef {Object} CompareWorkspaceInput
 * @property {string} root_dir
 * @property {string} name
 * @property {Array<Record<string, any>>} attempts - Every attempt of every bead
 * this workspace knows, live rows and transferred records alike.
 * @property {Record<string, CompareIssueInput>} [issues]
 * @property {Record<string, any[]>} [timeline_events]
 * @property {Record<string, string>} [pr_urls]
 * @property {Record<string, any>} [pr_observations]
 * @property {Record<string, any>} [merge_observations]
 * @property {Record<string, { ok: boolean }|null>} [verify_receipts] - The
 * merge-candidate `[verify]` receipt per bead (§3.2).
 * @property {ReturnType<typeof readHistoricalReviewEvidence>} [review_evidence]
 */

/**
 * @typedef {Object} ImplActor
 * @property {'delegated'|'main'|'missing'|'mixed'} kind
 * @property {string|null} model
 * @property {string|null} effort
 * @property {string} label
 * @property {Array<{ unit: string, label: string }>} [parts] - Per-unit
 * executors in receipt order, present only on `mixed` (UI-obl0 §2.2).
 */

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function str(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function stringList(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  /** @type {string[]} */
  const out = [];
  for (const entry of value) {
    const text = str(entry);
    if (text !== null) {
      out.push(text);
    }
  }
  return out;
}

/**
 * Read one attempt's PRESERVED executor. The record keeps the completion-time
 * `checkReceipts` result, whose `checks.exec_receipt` is already parsed; a
 * legacy record that stored the raw receipt STRING is parsed here instead, so
 * both generations answer the same question.
 *
 * A multi-unit receipt (`checks.units`) whose units all name the same executor
 * resolves to that executor. Units that name DIFFERENT executors resolve to
 * `mixed` instead (UI-obl0 §2.1) — the split is a fact about the attempt, not a
 * gap in the record, so it carries a label naming only the split axis plus
 * per-unit `parts`. `missing` stays reserved for a receipt that cannot be read:
 * absent, corrupt, or a unit that fails to parse.
 *
 * @param {Record<string, any>|null|undefined} receipt_check
 * @returns {ImplActor}
 */
export function implActorOf(receipt_check) {
  /** @type {ImplActor} */
  const missing = {
    kind: 'missing',
    model: null,
    effort: null,
    label: UNRECORDED
  };
  if (!isRecord(receipt_check) || !isRecord(receipt_check.checks)) {
    return missing;
  }
  const checks = receipt_check.checks;
  const parsed = parseActorEntry(checks.exec_receipt);
  if (parsed) {
    return parsed;
  }
  if (!Array.isArray(checks.units) || checks.units.length === 0) {
    return missing;
  }
  /** @type {ImplActor[]} */
  const unit_actors = [];
  /** @type {Array<{ unit: string, label: string }>} */
  const parts = [];
  for (const unit of checks.units) {
    const unit_actor = parseActorEntry(unit);
    if (!unit_actor) {
      return missing;
    }
    unit_actors.push(unit_actor);
    parts.push({
      unit: (isRecord(unit) ? str(unit.unit) : null) ?? '',
      label: unit_actor.label
    });
  }
  const first = unit_actors[0];
  if (!first) {
    return missing;
  }
  if (unit_actors.every((actor) => actor.label === first.label)) {
    return first;
  }
  return mixedActor(unit_actors, parts);
}

/**
 * Build the `mixed` actor whose label names only the axis that split — the
 * shared model when just effort differs, otherwise a count of distinct unit
 * executors (UI-obl0 §2.2).
 *
 * @param {ImplActor[]} unit_actors
 * @param {Array<{ unit: string, label: string }>} parts
 * @returns {ImplActor}
 */
function mixedActor(unit_actors, parts) {
  const models = new Set(unit_actors.map((actor) => actor.model));
  const effort_only =
    unit_actors.every((actor) => actor.kind === 'delegated') &&
    models.size === 1;
  if (effort_only) {
    const model = unit_actors[0].model;
    return {
      kind: 'mixed',
      model,
      effort: null,
      label: `${model}/혼합`,
      parts
    };
  }
  const distinct = new Set(parts.map((part) => part.label));
  return {
    kind: 'mixed',
    model: null,
    effort: null,
    label: `혼합 ${distinct.size}종`,
    parts
  };
}

/**
 * @param {unknown} value - A parsed receipt note, or a raw receipt string.
 * @returns {ImplActor|null}
 */
function parseActorEntry(value) {
  const parsed = typeof value === 'string' ? parseExecReceipt(value) : value;
  if (!isRecord(parsed)) {
    return null;
  }
  const kind = str(parsed.kind);
  const actor = str(parsed.actor);
  if (kind === null || actor === null) {
    return null;
  }
  if (kind === 'main') {
    // The `main:` reason token varies (`bead`, `quick_fix_default`, …) and is
    // not an executor difference, so it stays out of the axis entirely.
    return { kind: 'main', model: null, effort: null, label: 'main' };
  }
  if (kind !== 'delegated') {
    return null;
  }
  const effort = str(parsed.effort);
  return {
    kind: 'delegated',
    model: actor,
    effort,
    label: effort === null ? actor : `${actor}/${effort}`
  };
}

/**
 * Normalize catalog names before ids, preserving unknown model tokens.
 *
 * @param {string|null} token
 * @param {ResolvedCatalog|null} catalog
 * @returns {string|null}
 */
function modelToken(token, catalog) {
  if (token === null || catalog === null) {
    return token;
  }
  const runner = catalog.model_index[token];
  if (runner) {
    return `${runner}:${token}`;
  }
  for (const [runner_name, entry] of Object.entries(catalog.runners)) {
    for (const [name, model] of Object.entries(entry.models)) {
      if (model.id === token) {
        return `${runner_name}:${name}`;
      }
    }
  }
  return token;
}

/**
 * @param {Record<string, any>} attempt
 * @param {CompareIssueInput|null|undefined} issue
 * @returns {string|null}
 */
function attemptRoute(attempt, issue) {
  return (
    str(attempt.exec_values?.route) ??
    str(attempt.route) ??
    str(attempt.bead_snapshot?.route) ??
    str(issue?.route)
  );
}

/**
 * Is this attempt a rung of an earlier one (§3.2)? `retry.attempts` is the
 * lineage's cumulative rung number, so summing it across rows would count one
 * retry once per surviving row; the row's own origin is the only per-row fact.
 *
 * @param {Record<string, any>} attempt
 * @returns {boolean}
 */
export function isRetryAttempt(attempt) {
  return retryKindOf(attempt) !== null;
}

/**
 * Classify retry lineage without assigning policy to it.
 *
 * @param {Record<string, any>} attempt
 * @returns {'env_ladder'|'auto_resume'|'resume'|null}
 */
export function retryKindOf(attempt) {
  const retry = isRecord(attempt.retry) ? attempt.retry : null;
  if (str(retry?.origin_attempt_id) !== null) {
    return 'env_ladder';
  }
  if (str(attempt.resumed_from) === null) {
    return null;
  }
  return ['provider_outage', 'account_switch'].includes(
    str(attempt.auto_resume_kind) ?? ''
  )
    ? 'auto_resume'
    : 'resume';
}

/**
 * The token and price summary of one attempt, priced through the SAME module
 * every other surface uses (§1.3). `null` when the record carries no usage at
 * all, so an empty cell stays an empty cell.
 *
 * @param {Record<string, any>} attempt
 * @param {ResolvedCatalog|null} catalog
 * @returns {{ tokens: number, total_cost_usd: number|null, unpriced_leg_count: number, cost_estimated: boolean, partial: boolean, partial_reasons: string[] }|null}
 */
export function attemptUsageSummary(attempt, catalog) {
  /** @type {any} */
  let projection = null;
  try {
    projection = projectAttemptUsage(attempt, catalog ?? null);
  } catch {
    projection = null;
  }
  return usageSummaryOf(projection);
}

/**
 * The usage of one task: every session handed to the shared aggregator TOGETHER
 * so a segment two resumed sessions both carry counts once (§4.1). A session
 * with no usage record, or one whose own summary is partial, marks the task
 * total partial; `null` when no session carries usage at all.
 *
 * @param {Array<Record<string, any>>} sessions - Session rows with `attempt` and `usage`.
 * @param {ResolvedCatalog|null} catalog
 * @returns {ReturnType<typeof attemptUsageSummary>}
 */
function taskUsageSummary(sessions, catalog) {
  /** @type {Record<string, any>} */
  const attempts = {};
  for (const session of sessions) {
    attempts[session.attempt_id] = { ...session.attempt, bead_id: '__task__' };
  }
  /** @type {any} */
  let projection = null;
  try {
    projection = sumAttemptUsage(attempts, '__task__', catalog ?? null);
  } catch {
    projection = null;
  }
  const summary = usageSummaryOf(projection);
  if (summary === null || sessions.every((session) => !session.usage)) {
    return null;
  }
  const incomplete = sessions.filter(
    (session) => !session.usage || session.usage.partial === true
  );
  if (incomplete.length === 0) {
    return summary;
  }
  const reasons = new Set(summary.partial_reasons);
  for (const session of incomplete) {
    for (const reason of session.usage?.partial_reasons ?? ['usage_missing']) {
      reasons.add(reason);
    }
  }
  return { ...summary, partial: true, partial_reasons: [...reasons] };
}

/**
 * Sum one usage projection's providers into the compact summary every compare
 * cell reads.
 *
 * @param {any} projection
 * @returns {{ tokens: number, total_cost_usd: number|null, unpriced_leg_count: number, cost_estimated: boolean, partial: boolean, partial_reasons: string[] }|null}
 */
function usageSummaryOf(projection) {
  if (!projection || !isRecord(projection.providers)) {
    return null;
  }
  let tokens = 0;
  let cost = 0;
  let priced = false;
  let unpriced = 0;
  let estimated = false;
  let partial = false;
  const partial_reasons = new Set();
  for (const summary of Object.values(projection.providers)) {
    if (!isRecord(summary)) {
      continue;
    }
    tokens += num(summary.subtotal) ?? 0;
    const summary_cost = num(summary.total_cost_usd);
    if (summary_cost !== null) {
      cost += summary_cost;
      priced = true;
    }
    unpriced += num(summary.unpriced_leg_count) ?? 0;
    if (summary.cost_estimated === true) {
      estimated = true;
    }
    if (summary.partial === true) {
      partial = true;
      for (const reason of Array.isArray(summary.partial_reasons)
        ? summary.partial_reasons
        : []) {
        partial_reasons.add(reason);
      }
    }
  }
  return {
    tokens,
    total_cost_usd: priced ? cost : null,
    unpriced_leg_count: unpriced,
    cost_estimated: estimated,
    partial,
    partial_reasons: [...partial_reasons]
  };
}

/**
 * The median of the values that exist, with the sample it was taken over
 * (§3.4). `total` is the row count the column COULD have used, so a reader can
 * see `n=3/5` rather than a number standing in for missing rows.
 *
 * @param {Array<number|null|undefined>} values
 * @returns {{ median: number|null, sample: number, total: number }}
 */
export function medianOf(values) {
  const list = values
    .map((value) => num(value))
    .filter((value) => value !== null)
    .sort(
      (left, right) =>
        /** @type {number} */ (left) - /** @type {number} */ (right)
    );
  const total = values.length;
  if (list.length === 0) {
    return { median: null, sample: 0, total };
  }
  const middle = Math.floor(list.length / 2);
  const median =
    list.length % 2 === 1
      ? /** @type {number} */ (list[middle])
      : /** @type {number} */ (
          list[middle - 1] + /** @type {number} */ (list[middle])
        ) / 2;
  return { median, sample: list.length, total };
}

/**
 * `pass^k` over the judged rows of one group (§4.7): the share of beads whose
 * FIRST `k` judged attempts all passed, where `k` is the smallest judged count
 * any bead in the group has. A group where some bead was run once has no `k`
 * above one to speak of, so it reports null rather than degrading to the plain
 * success rate.
 *
 * @param {Array<{ bead_id: string, verify: 'pass'|'fail'|null, finished_at: number|null }>} rows
 * @returns {{ k: number, value: number }|null}
 */
export function passCaret(rows) {
  /** @type {Map<string, Array<{ verify: 'pass'|'fail'|null, finished_at: number|null }>>} */
  const by_bead = new Map();
  for (const row of rows) {
    if (row.verify !== 'pass' && row.verify !== 'fail') {
      continue;
    }
    const list = by_bead.get(row.bead_id) || [];
    list.push(row);
    by_bead.set(row.bead_id, list);
  }
  if (by_bead.size === 0) {
    return null;
  }
  let k = Infinity;
  for (const list of by_bead.values()) {
    k = Math.min(k, list.length);
  }
  if (!Number.isFinite(k) || k < 2) {
    return null;
  }
  let all_passed = 0;
  for (const list of by_bead.values()) {
    const ordered = [...list].sort(
      (left, right) => (left.finished_at ?? 0) - (right.finished_at ?? 0)
    );
    if (ordered.slice(0, k).every((row) => row.verify === 'pass')) {
      all_passed += 1;
    }
  }
  return { k, value: all_passed / by_bead.size };
}

/**
 * Normalize a client filter payload. Everything is optional and an unreadable
 * value falls back to "no restriction", and an unknown key is ignored so a
 * request from an older open tab still gets its normal answer. Only
 * `impl_model` and `preset` mean a view; every other `group_by`, the retired
 * `setting`/`orchestration`/`impl_actor`/`reviewer` included, reads as
 * `impl_model` (§4.4).
 *
 * @param {unknown} raw
 * @returns {CompareFilters}
 */
export function normalizeCompareFilters(raw) {
  const input = isRecord(raw) ? raw : {};
  return {
    root_dirs: stringList(input.root_dirs).map((value) => path.resolve(value)),
    group_by: input.group_by === 'preset' ? 'preset' : 'impl_model',
    routes: stringList(input.routes),
    since: num(input.since),
    until: num(input.until),
    orchestrators: [...new Set(stringList(input.orchestrators))],
    reviewers: [...new Set(stringList(input.reviewers))],
    orchestrator_versions: stringList(input.orchestrator_versions),
    implementation_versions: stringList(input.implementation_versions),
    problem_criteria: normalizeProblemCriteria(input.problem_criteria)
  };
}

/**
 * Every terminal implementation attempt of one workspace, as unfiltered rows.
 * Review stats and the merge-candidate `[verify]` receipt are Bead-level facts,
 * so they land on the bead's LAST successful attempt and nowhere else (§3.2).
 *
 * @param {CompareWorkspaceInput} workspace
 * @param {ResolvedCatalog|null} catalog
 * @returns {Array<Record<string, any>>}
 */
function workspaceRows(workspace, catalog) {
  const issues = isRecord(workspace.issues) ? workspace.issues : {};
  const verify_receipts = isRecord(workspace.verify_receipts)
    ? workspace.verify_receipts
    : {};
  /** @type {Array<Record<string, any>>} */
  const rows = [];
  for (const attempt of Array.isArray(workspace.attempts)
    ? workspace.attempts
    : []) {
    if (!isSessionAttempt(attempt)) {
      continue;
    }
    const status = /** @type {string} */ (str(attempt.status));
    const bead_id = /** @type {string} */ (str(attempt.bead_id));
    const attempt_id = /** @type {string} */ (str(attempt.attempt_id));
    const issue = isRecord(issues[bead_id])
      ? /** @type {CompareIssueInput} */ (issues[bead_id])
      : null;
    const started_at = num(attempt.started_at);
    const finished_at = num(attempt.finished_at);
    const check = linkedCheck(attempt);
    const impl_actor = implActorOf(checkedEntries(check).length ? check : null);
    const model = str(attempt.model);
    const effort = str(attempt.effort);
    rows.push({
      attempt_id,
      bead_id,
      root_dir: workspace.root_dir,
      workspace_name: workspace.name,
      title: issue ? (str(issue.title) ?? '') : '',
      issue_type: issue ? str(issue.issue_type) : null,
      route: attemptRoute(attempt, issue),
      ...(issue?.shared_design ? { shared_design: issue.shared_design } : {}),
      started_at,
      finished_at,
      duration_ms:
        started_at !== null && finished_at !== null && finished_at >= started_at
          ? finished_at - started_at
          : null,
      status,
      cause: str(attempt.cause),
      failed: COMPARE_FAILED_STATUSES.has(status),
      is_retry: isRetryAttempt(attempt),
      retry_kind: retryKindOf(attempt),
      verify: null,
      verify_source: null,
      review: null,
      usage: attemptUsageSummary(attempt, catalog),
      orchestration: { model, effort },
      impl_actor,
      composition: `${model ?? UNRECORDED}/${effort ?? UNRECORDED} → ${impl_actor.label}`,
      attempt,
      representative: false
    });
  }
  attachBeadLevelFacts(rows, issues, verify_receipts);
  const human_events = humanEventsByAttempt(workspace);
  for (const row of rows) {
    row.outcome = outcomeOf(
      row,
      issues[row.bead_id],
      workspace.pr_urls?.[row.bead_id]
    );
    row.human_summaries = human_events.get(row.attempt_id) || {
      human: [],
      env: []
    };
  }
  return rows;
}

/**
 * Put the Bead-level columns on each bead's LAST successful attempt. Done
 * BEFORE any filter runs so a period filter cannot move the attribution to a
 * different row than the one the whole history elects.
 *
 * @param {Array<Record<string, any>>} rows
 * @param {Record<string, any>} issues
 * @param {Record<string, any>} verify_receipts
 */
function attachBeadLevelFacts(rows, issues, verify_receipts) {
  /** @type {Map<string, Record<string, any>>} */
  const last_success = new Map();
  for (const row of rows) {
    if (row.status !== 'done') {
      continue;
    }
    const current = last_success.get(row.bead_id);
    if (
      !current ||
      (row.finished_at ?? 0) > (current.finished_at ?? 0) ||
      ((row.finished_at ?? 0) === (current.finished_at ?? 0) &&
        row.attempt_id > current.attempt_id)
    ) {
      last_success.set(row.bead_id, row);
    }
  }
  for (const [bead_id, row] of last_success) {
    row.representative = true;
    const issue = isRecord(issues[bead_id]) ? issues[bead_id] : null;
    const stats =
      issue && isRecord(issue.impl_review_stats)
        ? issue.impl_review_stats
        : null;
    if (stats) {
      row.review = {
        round: num(stats.round),
        blocking: num(stats.blocking),
        minor: num(stats.minor),
        verdict: str(stats.verdict),
        anchor: str(stats.anchor)
      };
    }
    const receipt = verify_receipts[bead_id];
    if (isRecord(receipt) && typeof receipt.ok === 'boolean') {
      row.verify = receipt.ok ? 'pass' : 'fail';
      row.verify_source = 'merge_verify';
    }
  }
}

/**
 * The two facts a task is SELECTED by (§4.1): the finish of its last terminal
 * session, and one route — the Bead's current route, else the route the latest
 * session recorded. Shared by the projection and by `prepareCompareSnapshot`
 * so both pick the same tasks.
 *
 * @param {Array<Record<string, any>>} sessions - Rows carrying `attempt_id`,
 * `finished_at` and `route`.
 * @param {CompareIssueInput|null|undefined} issue
 * @returns {{ finished_at: number|null, route: string|null, latest: Record<string, any>|null }}
 */
function taskScopeOf(sessions, issue) {
  /** @type {Record<string, any>|null} */
  let latest = null;
  for (const session of sessions) {
    if (
      latest === null ||
      (session.finished_at ?? -Infinity) > (latest.finished_at ?? -Infinity) ||
      ((session.finished_at ?? -Infinity) ===
        (latest.finished_at ?? -Infinity) &&
        session.attempt_id > latest.attempt_id)
    ) {
      latest = session;
    }
  }
  return {
    finished_at: sessions.some(
      (session) =>
        (session.direct_sha || session.attempt?.direct_sha) &&
        session.finished_at === null
    )
      ? null
      : (latest?.finished_at ?? null),
    route: str(issue?.route) ?? latest?.route ?? null,
    latest
  };
}

/**
 * Repo, period and route — the scope filters, applied to a folded task in
 * that order (§4.1). The orchestrator and reviewer filters are NOT here: they
 * read prepared observations and narrow the selection after scope (§4.4).
 *
 * @param {string} root_dir
 * @param {{ finished_at: number|null, route: string|null }} scope
 * @param {CompareFilters} filters
 * @param {{ ignore_route?: boolean }} [options]
 * @returns {boolean}
 */
function taskInScope(root_dir, scope, filters, options = {}) {
  if (
    filters.root_dirs.length > 0 &&
    !filters.root_dirs.includes(path.resolve(String(root_dir || '')))
  ) {
    return false;
  }
  const finished_at = scope.finished_at;
  if (filters.since !== null) {
    if (finished_at === null || finished_at < filters.since) {
      return false;
    }
  }
  if (filters.until !== null) {
    if (finished_at === null || finished_at >= filters.until) {
      return false;
    }
  }
  if (
    options.ignore_route !== true &&
    filters.routes.length > 0 &&
    (scope.route === null || !filters.routes.includes(scope.route))
  ) {
    return false;
  }
  return true;
}

/**
 * Is this attempt a session row (§4.1): an implementation attempt that ended?
 *
 * @param {unknown} attempt
 * @returns {attempt is Record<string, any>}
 */
function isSessionAttempt(attempt) {
  if (!isRecord(attempt)) {
    return false;
  }
  const status = str(attempt.status);
  return (
    (str(attempt.kind) ?? 'implementation') === 'implementation' &&
    status !== null &&
    COMPARE_TERMINAL_STATUSES.has(status) &&
    str(attempt.bead_id) !== null &&
    str(attempt.attempt_id) !== null
  );
}

/**
 * @param {Record<string, any>} row
 * @param {CompareIssueInput|undefined} issue
 * @param {string|undefined} pr_url
 * @returns {Record<string, any>}
 */
function outcomeOf(row, issue, pr_url) {
  const status = row.status;
  if (COMPARE_FAILED_STATUSES.has(status)) {
    return {
      kind: 'failed',
      evidence: row.cause ?? (status === 'orphaned' ? 'orphaned' : null)
    };
  }
  if (status === 'discarded' || status === 'stopped') {
    return { kind: 'aborted', evidence: status };
  }
  if (status === 'parked' || status === 'waiting') {
    return { kind: status, evidence: null };
  }
  if (status === 'retry_wait' || status === 'superseded') {
    return { kind: 'superseded', evidence: status };
  }
  if (!row.representative) {
    return { kind: 'superseded', evidence: 'later_done' };
  }
  if (row.attempt.direct_outcome) {
    return row.attempt.direct_outcome;
  }
  if (
    row.attempt.done_kind === 'no_delta' ||
    /^(refuted:|no-delta:)/u.test(issue?.close_reason ?? '')
  ) {
    return { kind: 'landed', evidence: 'no_change' };
  }
  if (
    isRecord(row.attempt.quickfix_landing) &&
    row.attempt.quickfix_landing.reason === null
  ) {
    return {
      kind: 'landed',
      evidence: 'push',
      head_sha: str(row.attempt.quickfix_landing.head_sha)
    };
  }
  if (issue?.status === 'closed') {
    return {
      kind: 'landed',
      evidence: 'closed',
      ...(pr_url ? { pr_url } : {})
    };
  }
  if (!issue) {
    return { kind: 'unknown', evidence: null };
  }
  return {
    kind: 'in_flight',
    evidence: pr_url ? 'pr_open' : null,
    ...(pr_url ? { pr_url } : {})
  };
}

/**
 * Attribute bead events before row filtering, including nonterminal attempts.
 *
 * @param {CompareWorkspaceInput} workspace
 * @returns {Map<string, { human: string[], env: string[] }>}
 */
function humanEventsByAttempt(workspace) {
  /** @type {Map<string, { human: string[], env: string[] }>} */
  const out = new Map();
  for (const [bead_id, events] of Object.entries(
    workspace.timeline_events || {}
  )) {
    const attempts = workspace.attempts.filter(
      (attempt) =>
        attempt.bead_id === bead_id &&
        (attempt.kind ?? 'implementation') === 'implementation'
    );
    const row_ids = new Set(
      attempts
        .filter((attempt) =>
          COMPARE_TERMINAL_STATUSES.has(str(attempt.status) ?? '')
        )
        .map((attempt) => str(attempt.attempt_id))
        .filter((attempt_id) => attempt_id !== null)
    );
    for (const event of events) {
      const summary = str(event.summary);
      const is_human =
        event.kind === 'needs_human' ||
        (event.kind === 'queue_hold' && summary?.startsWith('시스템 보류:')) ||
        (event.kind === 'session_ended' &&
          str(event.attempt_id) !== null &&
          summary?.startsWith('파킹 ·'));
      const is_env =
        [
          'provider_hold',
          'provider_recovered',
          'account_preempt',
          'account_live_preempt'
        ].includes(event.kind) ||
        (event.kind === 'queue_hold' && summary?.startsWith('환경 보류:'));
      if (!is_human && !is_env) {
        continue;
      }
      let attempt_id = str(event.attempt_id);
      if (attempt_id === null) {
        const at = num(event.at);
        if (at === null) {
          continue;
        }
        const containing = attempts
          .filter(
            (attempt) =>
              num(attempt.started_at) !== null &&
              num(attempt.finished_at) !== null &&
              attempt.started_at <= at &&
              at <= attempt.finished_at
          )
          .sort(
            (left, right) =>
              right.started_at - left.started_at ||
              String(right.attempt_id).localeCompare(String(left.attempt_id))
          );
        const preceding = attempts
          .filter(
            (attempt) =>
              num(attempt.finished_at) !== null && attempt.finished_at <= at
          )
          .sort(
            (left, right) =>
              right.finished_at - left.finished_at ||
              String(right.attempt_id).localeCompare(String(left.attempt_id))
          );
        const earliest = attempts
          .filter((attempt) => num(attempt.started_at) !== null)
          .sort(
            (left, right) =>
              left.started_at - right.started_at ||
              String(left.attempt_id).localeCompare(String(right.attempt_id))
          );
        attempt_id = str(
          (containing[0] || preceding[0] || earliest[0])?.attempt_id
        );
      }
      if (is_env && attempt_id !== null && !row_ids.has(attempt_id)) {
        const visited = new Set();
        /** @type {string|null} */
        let current_id = attempt_id;
        while (current_id !== null && !row_ids.has(current_id)) {
          if (visited.has(current_id)) {
            current_id = null;
            break;
          }
          visited.add(current_id);
          const child = attempts
            .filter((attempt) => str(attempt.resumed_from) === current_id)
            .sort(
              (left, right) =>
                (num(left.started_at) ?? Infinity) -
                  (num(right.started_at) ?? Infinity) ||
                String(left.attempt_id).localeCompare(String(right.attempt_id))
            )[0];
          current_id = str(child?.attempt_id);
        }
        attempt_id = current_id;
      }
      if (attempt_id !== null && summary !== null) {
        const lists = out.get(attempt_id) || { human: [], env: [] };
        lists[is_env ? 'env' : 'human'].push(summary);
        out.set(attempt_id, lists);
      }
    }
  }
  return out;
}

/**
 * Compute the filter-wide baselines every row is judged against.
 *
 * @param {Array<Record<string, any>>} rows
 */
function problemBaselines(rows) {
  const duration = medianOf(rows.map((row) => row.duration_ms));
  const cost = medianOf(rows.map((row) => row.usage?.total_cost_usd ?? null));
  return {
    duration_ms: {
      median: duration.median,
      sample: duration.sample,
      active: duration.sample >= PROBLEM_BASELINE_MIN_SAMPLE
    },
    cost_usd: {
      median: cost.median,
      sample: cost.sample,
      active: cost.sample >= PROBLEM_BASELINE_MIN_SAMPLE,
      partial_count: rows.filter(
        (row) =>
          num(row.usage?.total_cost_usd) !== null && row.usage?.partial === true
      ).length
    }
  };
}

/**
 * Judge one row against normalized criteria and the filter-wide baselines.
 *
 * @param {Record<string, any>} row
 * @param {ReturnType<typeof normalizeProblemCriteria>} criteria
 * @param {ReturnType<typeof problemBaselines>} baselines
 * @returns {Record<string, any>}
 */
export function judgeProblems(row, criteria, baselines) {
  const review = row.review;
  const retry_kind = row.retry_kind;
  const retry_env = ['env_ladder', 'auto_resume'].includes(retry_kind);
  const retry_origin =
    str(row.attempt?.retry?.origin_attempt_id) ??
    str(row.attempt?.resumed_from);
  const human_summaries = row.human_summaries || { human: [], env: [] };
  const selected_human = criteria.human.include_env_events
    ? [...human_summaries.human, ...human_summaries.env]
    : human_summaries.human;
  const local_human =
    row.attempt?.halted_auto_advance === true ||
    row.attempt?.awaiting_user_present === true ||
    row.status === 'parked';
  const failed =
    criteria.failed.on && ['failed', 'aborted'].includes(row.outcome.kind);
  const retry =
    criteria.retry.on &&
    row.is_retry &&
    (criteria.retry.include_env || !retry_env);
  const review_problem =
    criteria.review.on &&
    review !== null &&
    ((criteria.review.round_min !== null &&
      review.round >= criteria.review.round_min) ||
      (criteria.review.blocking_min !== null &&
        review.blocking >= criteria.review.blocking_min) ||
      (criteria.review.minor_min !== null &&
        review.minor >= criteria.review.minor_min));
  const human = criteria.human.on && (local_human || selected_human.length > 0);
  const verify = criteria.verify.on && row.verify === 'fail';
  const duration_value = num(row.duration_ms);
  const duration_baseline = num(baselines.duration_ms.median);
  const duration =
    criteria.duration.on &&
    baselines.duration_ms.active &&
    duration_value !== null &&
    duration_baseline !== null &&
    duration_value > duration_baseline * criteria.duration.factor;
  const cost_value = num(row.usage?.total_cost_usd);
  const cost_baseline = num(baselines.cost_usd.median);
  const cost =
    criteria.cost.on &&
    baselines.cost_usd.active &&
    cost_value !== null &&
    cost_baseline !== null &&
    cost_value > cost_baseline * criteria.cost.factor;
  const deviated_keys = stringList(row.preset?.deviated_keys);
  const pin = criteria.pin.on && deviated_keys.length > 0;
  return {
    failed,
    retry,
    review: review_problem,
    human,
    verify,
    duration,
    cost,
    pin,
    evidence: {
      failed: failed ? row.outcome.evidence : null,
      retry: retry
        ? {
            origin: retry_origin,
            kind: retry_kind,
            cause:
              retry_kind === 'env_ladder'
                ? str(row.attempt?.retry?.cause)
                : retry_kind === 'auto_resume'
                  ? str(row.attempt?.auto_resume_kind)
                  : null,
            env: retry_env
          }
        : null,
      review:
        review === null
          ? null
          : {
              round: review.round,
              blocking: review.blocking,
              minor: review.minor
            },
      human: selected_human,
      verify: verify ? row.verify_source : null,
      duration: duration
        ? {
            value_ms: duration_value,
            baseline_ms: duration_baseline,
            factor: criteria.duration.factor
          }
        : null,
      cost: cost
        ? {
            value_usd: cost_value,
            baseline_usd: cost_baseline,
            factor: criteria.cost.factor,
            partial: row.usage?.partial === true
          }
        : null,
      pin: pin ? deviated_keys : null
    }
  };
}

/**
 * @param {Array<number|null|undefined>} values
 */
function meanAndMedian(values) {
  const median = medianOf(values);
  let sum = 0;
  for (const value of values) {
    sum += num(value) ?? 0;
  }
  return {
    ...median,
    mean: median.sample === 0 ? null : sum / median.sample
  };
}

/**
 * The distinct first-review reviewer names of tasks with a recorded first
 * round, sorted.
 *
 * @param {Array<Record<string, any>>} tasks
 * @returns {string[]}
 */
function reviewerNames(tasks) {
  return [
    ...new Set(tasks.map((task) => String(task.first_review.reviewer)))
  ].sort();
}

/**
 * The first-review column of a set of tasks (§4.5). Inferred verdicts join the
 * pass/revise sample and are counted; `unknown` stays out of it; the
 * blocking-findings mean reads recorded first rounds only (§4.3).
 *
 * @param {Array<Record<string, any>>} tasks
 */
function firstReviewAggregate(tasks) {
  const judged = tasks.filter(
    (task) =>
      task.first_review !== null && task.first_review.verdict !== 'unknown'
  );
  const passed = judged.filter(
    (task) => task.first_review.verdict === 'pass'
  ).length;
  const recorded = tasks.filter(
    (task) => task.first_review?.source === 'record'
  );
  let blocking = 0;
  for (const task of recorded) {
    blocking += task.first_review.blocking;
  }
  return {
    sample: judged.length,
    passed,
    // Who gave the recorded first verdicts, so a comparison can say when two
    // compared samples were judged by different reviewers (§3.6).
    reviewers: reviewerNames(
      judged.filter((task) => task.first_review.source === 'record')
    ),
    rate: judged.length === 0 ? null : passed / judged.length,
    inferred: judged.filter((task) => task.first_review.source === 'inferred')
      .length,
    unknown: tasks.filter((task) => task.first_review?.verdict === 'unknown')
      .length,
    findings_sample: recorded.length,
    blocking_mean: recorded.length === 0 ? null : blocking / recorded.length
  };
}

/**
 * The spec-coverage column of a set of tasks (§4.5): only tasks whose recorded
 * first round carries a coverage tally are in the sample.
 *
 * @param {Array<Record<string, any>>} tasks
 */
function coverageAggregate(tasks) {
  const covered = tasks.filter((task) => task.first_review?.coverage);
  let met = 0;
  let partial = 0;
  let missing = 0;
  for (const task of covered) {
    met += task.first_review.coverage.met;
    partial += task.first_review.coverage.partial;
    missing += task.first_review.coverage.missing;
  }
  const total = met + partial + missing;
  return {
    sample: covered.length,
    reviewers: reviewerNames(covered),
    met,
    partial,
    missing,
    rate: total === 0 ? null : met / total,
    partial_mean: covered.length === 0 ? null : partial / covered.length,
    missing_mean: covered.length === 0 ? null : missing / covered.length
  };
}

/**
 * Every column of a set of tasks (§4.5).
 *
 * @param {Array<Record<string, any>>} tasks
 * @param {ReturnType<typeof normalizeProblemCriteria>} criteria
 */
function aggregateTasks(tasks, criteria) {
  const landed = tasks.filter((task) => task.outcome.kind === 'landed').length;
  const judged = tasks.filter((task) =>
    ['landed', 'failed', 'aborted'].includes(task.outcome.kind)
  ).length;
  const problem_count = tasks.filter((task) =>
    PROBLEM_KEYS.some((key) => task.problems[key])
  ).length;
  const has_enabled_criteria = PROBLEM_KEYS.some(
    (key) => criteria[key].on === true
  );
  /** @type {number[]} */
  const finished_dates = [];
  let session_count = 0;
  for (const task of tasks) {
    session_count += task.sessions.length;
    for (const session of task.sessions) {
      if (Number.isFinite(session.finished_at)) {
        finished_dates.push(session.finished_at);
      }
    }
  }
  const first_review = firstReviewAggregate(tasks);
  const coverage = coverageAggregate(tasks);
  return {
    n: tasks.length,
    session_count,
    first_finished_at:
      finished_dates.length > 0 ? Math.min(...finished_dates) : null,
    last_finished_at:
      finished_dates.length > 0 ? Math.max(...finished_dates) : null,
    unobserved_count: tasks.filter((task) => !task.observed).length,
    reviewers: countNames(tasks.map((task) => task.reviewer)),
    landed,
    judged,
    in_flight: tasks.filter((task) =>
      ['in_flight', 'waiting', 'parked'].includes(task.outcome.kind)
    ).length,
    landing_rate: judged === 0 ? null : landed / judged,
    problem_count,
    problem_rate:
      tasks.length === 0 || !has_enabled_criteria
        ? null
        : problem_count / tasks.length,
    problems: Object.fromEntries(
      PROBLEM_KEYS.map((key) => [
        key,
        tasks.filter((task) => task.problems[key]).length
      ])
    ),
    duration_ms: meanAndMedian(tasks.map((task) => task.duration_ms)),
    tokens: meanAndMedian(tasks.map((task) => task.usage?.tokens ?? null)),
    cost_usd: {
      ...meanAndMedian(tasks.map((task) => task.usage?.total_cost_usd ?? null)),
      partial_count: tasks.filter((task) => task.usage?.partial === true).length
    },
    first_review,
    coverage,
    task_keys: tasks.map((task) => task.key)
  };
}

/**
 * @typedef {ReturnType<typeof aggregateTasks> & { key: string, name: string, small_sample: boolean, eligible: boolean, best: string[], children: CompareGroup[], version_groups?: CompareGroup[], version_reviewers?: string[] }} CompareGroup
 */

/**
 * The group a task falls in under one view, and the child row inside it
 * (§4.4): `impl_model` groups by the model pair and splits by orchestrator effort;
 * `preset` groups by the recorded preset and splits by the model pair.
 *
 * @param {Record<string, any>} task
 * @param {CompareFilters['group_by']} group_by
 * @returns {{ key: string, name: string, child: string }}
 */
function groupIdentity(task, group_by) {
  if (group_by === 'preset') {
    return task.preset
      ? {
          key: `preset:${task.preset.id}`,
          name: task.preset.name,
          child: task.model_pair
        }
      : { key: 'preset:', name: NO_PRESET, child: task.model_pair };
  }
  return {
    key: `impl_model:${task.model_pair}`,
    name: task.model_pair,
    child: task.orchestrator_effort
  };
}

/** @param {string[]} names */
function countNames(names) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const name of names) {
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort(
      (left, right) =>
        right.count - left.count || left.name.localeCompare(right.name, 'en')
    );
}

/**
 * One group or child row. Groups whose name says the record cannot tell what
 * ran, or that tasks recorded no preset, are never compared (§4.5).
 *
 * @param {Array<Record<string, any>>} tasks
 * @param {ReturnType<typeof normalizeProblemCriteria>} criteria
 * @param {string} name
 * @param {string} key
 * @returns {CompareGroup}
 */
function comparisonUnit(tasks, criteria, name, key) {
  const uncomparable =
    name === NO_PRESET ||
    name === MISSING_VERSION ||
    name === MIXED_VERSION ||
    UNCOMPARABLE_NAMES.some((label) => name.includes(label));
  return {
    key,
    name,
    ...aggregateTasks(tasks, criteria),
    small_sample: tasks.length < 5,
    eligible: tasks.length >= 5 && !uncomparable,
    best: /** @type {string[]} */ ([]),
    children: /** @type {CompareGroup[]} */ ([])
  };
}

/**
 * @param {Array<Record<string, any>>} tasks
 * @param {ReturnType<typeof normalizeProblemCriteria>} criteria
 * @param {CompareGroup} parent
 * @param {(task: Record<string, any>) => string} identify
 * @param {boolean} [include_single]
 * @param {string} [prefix]
 */
function childUnits(
  tasks,
  criteria,
  parent,
  identify,
  include_single = true,
  prefix = ''
) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const partitions = new Map();
  for (const task of tasks) {
    const name = identify(task);
    const members = partitions.get(name) ?? [];
    members.push(task);
    partitions.set(name, members);
  }
  if (!include_single && partitions.size < 2) {
    return [];
  }
  return [...partitions].map(([name, members]) => {
    const unit = comparisonUnit(
      members,
      criteria,
      name,
      `${parent.key}/${prefix}${name}`
    );
    unit.eligible = unit.eligible && parent.eligible;
    return unit;
  });
}

/** @param {Array<Record<string, any>>} tasks */
function versionReviewerNames(tasks) {
  return [
    ...new Set(
      tasks.flatMap((task) => {
        const reviewed = task.sessions.flatMap((/** @type {any} */ session) =>
          session.executed.reviewers.flatMap((/** @type {any} */ reviewer) =>
            (reviewer.versions || [null]).map(
              (/** @type {string|null} */ version) =>
                executionLabel({
                  ...reviewer,
                  model: version ?? reviewer.model
                })
            )
          )
        );
        return reviewed.length > 0 ? reviewed : [task.reviewer];
      })
    )
  ].sort();
}

/**
 * @param {string|null} model
 * @param {ResolvedCatalog|null} catalog
 */
function executionModel(model, catalog) {
  const recorded = model?.replace(/^(claude|codex):/, '');
  const family =
    recorded?.match(/^claude-(opus|sonnet|haiku|fable)(?:-[\d.-]+)?$/)?.[1] ??
    recorded?.match(/^gpt-[\d.]+-(sol|astra|terra|luna)$/)?.[1];
  if (family) {
    return family;
  }
  const token = modelToken(model, catalog);
  if (token === null) {
    return null;
  }
  return token
    .replace(/^(claude|codex):/, '')
    .replace(/^claude-(opus|sonnet|haiku|fable)(?:-[\d-]+)?$/, '$1')
    .replace(/^gpt-[\d.]+-(sol|astra|terra|luna)$/, '$1');
}

/** @param {any} part */
function executionLabel(part) {
  if (!part.model) {
    return '관측 기록 없음';
  }
  return (
    [part.model, part.effort, part.fast ? 'fast' : null]
      .filter(Boolean)
      .join(' · ') || '관측 기록 없음'
  );
}

/**
 * @param {unknown} entry
 */
function receiptEntry(entry) {
  const value = typeof entry === 'string' ? parseExecReceipt(entry) : entry;
  if (
    !isRecord(value) ||
    value.malformed ||
    typeof value.sha !== 'string' ||
    !/^[a-f0-9]{40}$/iu.test(value.sha) ||
    !str(value.actor) ||
    value.actor !== value.actor.trim() ||
    /[@;\n]/u.test(value.actor) ||
    (value.ancestry !== undefined &&
      !['equal', 'ancestor', 'unproven'].includes(value.ancestry))
  ) {
    return null;
  }
  if (value.kind === 'main') {
    return value.effort == null ? value : null;
  }
  return value.kind === 'delegated' &&
    DELEGATED_EFFORT_TOKENS.has(value.effort) &&
    /^(?:(?:codex|claude|agy):)?[a-z\d][a-z\d._/-]*$/iu.test(value.actor)
    ? value
    : null;
}

/**
 * @param {Record<string,any>} receipt
 * @param {ResolvedCatalog|null} catalog
 */
function receiptPart(receipt, catalog) {
  const actor = receipt.actor.replace(/^(claude|codex|agy):/u, '');
  const model = executionModel(actor, catalog);
  const version = versionModel(actor, catalog);
  return {
    runtime:
      receipt.actor.match(/^(claude|codex|agy):/u)?.[1] ??
      catalog?.model_index[model ?? ''] ??
      (actor.startsWith('gpt-')
        ? 'codex'
        : actor.startsWith('claude-')
          ? 'claude'
          : null),
    model,
    effort: receipt.effort,
    cost_usd: null,
    proof: 'receipt',
    ...(version ? { versions: [version] } : {})
  };
}

/**
 * A partial plan cannot identify the implementation, even when all its
 * surviving entries agree.
 *
 * @param {Record<string,any>|null|undefined} check
 * @returns {Record<string,any>[]}
 */
function checkedEntries(check) {
  if (
    check?.ok !== true ||
    !isRecord(check.checks) ||
    check.probe_error ||
    check.violations?.length
  ) {
    return [];
  }
  const { exec_receipt, units, unit_plan } = check.checks;
  if (units === undefined) {
    const single = receiptEntry(exec_receipt);
    return single && unit_plan == null && single.unit === undefined
      ? [single]
      : [];
  }
  if (exec_receipt !== undefined || !Array.isArray(units) || !units.length) {
    return [];
  }
  const names = new Set();
  for (const entry of units) {
    if (
      !receiptEntry(entry) ||
      !str(entry.unit) ||
      /[:@;\s]/u.test(entry.unit) ||
      names.has(entry.unit)
    ) {
      return [];
    }
    names.add(entry.unit);
  }
  if (
    unit_plan != null &&
    (!Array.isArray(unit_plan) ||
      unit_plan.length !== names.size ||
      new Set(unit_plan).size !== names.size ||
      unit_plan.some((name) => !names.has(name)))
  ) {
    return [];
  }
  return units;
}

/**
 * A Worker check may repeat a value that already existed at dispatch.
 * Direct intervals have their own claim and readback anchor.
 *
 * @param {Record<string,any>} attempt
 */
function linkedCheck(attempt) {
  const check = attempt.receipt_check;
  const entries = checkedEntries(check);
  if (!entries.length) {
    return check;
  }
  if (attempt.direct_sha != null) {
    return entries.at(-1)?.sha === attempt.direct_sha ? check : null;
  }
  const baseline = str(attempt.receipt_baseline?.exec_receipt);
  if (baseline) {
    const prior = new Set(
      baseline
        .split(';')
        .map((part) =>
          part.trim().replace(/@[a-f0-9]{40}$/iu, (sha) => sha.toLowerCase())
        )
    );
    if (
      entries.every(({ unit, kind, actor, effort, sha }) => {
        const token =
          kind === 'main' ? `main:${actor}` : `delegated:${actor}:${effort}`;
        return prior.has(
          `${unit ? unit + ':' : ''}${token}@${sha.toLowerCase()}`
        );
      })
    ) {
      return null;
    }
  }
  return check;
}

/**
 * Only evidence already attributed to the implementation role can contradict
 * a receipt. An arbitrary child with a similar name cannot.
 *
 * @param {any[]} leaves
 * @param {Record<string,any>[]} entries
 * @param {ResolvedCatalog|null} catalog
 */
function reconcileDelegates(leaves, entries, catalog) {
  const receipts = entries
    .filter((entry) => entry.kind === 'delegated')
    .map((entry) => receiptPart(entry, catalog));
  if (!receipts.length) {
    return true;
  }
  for (const leaf of leaves) {
    const matches = receipts.filter(
      (part) =>
        (!leaf.model || part.model === leaf.model) &&
        (!leaf.effort || part.effort === leaf.effort) &&
        (!part.versions ||
          !leaf.versions?.some(Boolean) ||
          leaf.versions.includes(part.versions[0]))
    );
    if (!matches.length) {
      leaves.length = 0;
      return false;
    }
    if (matches.length === 1) {
      const [match] = matches;
      leaf.model = match.model;
      leaf.effort = match.effort;
      leaf.proof = 'receipt';
      if (!leaf.versions?.some(Boolean) && match.versions) {
        leaf.versions = match.versions;
      }
    }
  }
  for (const part of receipts) {
    if (
      !leaves.some(
        (leaf) =>
          leaf.model === part.model &&
          leaf.effort === part.effort &&
          (!part.versions || leaf.versions?.includes(part.versions[0]))
      )
    ) {
      leaves.push(part);
    }
  }
  return true;
}

/**
 * @param {unknown} value
 * @param {ResolvedCatalog|null} catalog
 */
function versionModel(value, catalog) {
  const id = observedModelId(str(value)?.replace(/^(claude|codex|agy):/, ''));
  if (id === null) {
    return null;
  }
  if (/^(claude|gpt|gemini)-/.test(id)) {
    return id;
  }
  const runner = catalog?.model_index[id];
  return runner && catalog?.runners[runner].models[id].id !== id ? null : id;
}

/**
 * Read legacy per-turn usage as model evidence where the usage path did not
 * synthesize a summary for an entire attempt.
 *
 * @param {any[]} segments
 * @param {string} provider
 * @param {string} attempt_id
 */
function segmentModels(segments, provider, attempt_id) {
  return segments.flatMap((segment) =>
    typeof segment.turn_id === 'string' &&
    segment.turn_id !== attempt_id &&
    !segment.turn_id.startsWith('result:') &&
    (segment.provider === undefined || segment.provider === provider) &&
    observedModelId(segment.model)
      ? [
          {
            provider,
            source: 'usage',
            turn_id: segment.turn_id,
            model: segment.model
          }
        ]
      : []
  );
}

/**
 * @param {unknown} observations
 * @param {ResolvedCatalog|null} catalog
 */
function observedVersions(observations, catalog) {
  return [
    ...new Set(
      normalizeModelObservations(observations).map((fact) =>
        versionModel(fact.model, catalog)
      )
    )
  ];
}

/**
 * @param {Array<string|null>} versions
 * @param {ResolvedCatalog|null} catalog
 */
function observedFamilies(versions, catalog) {
  return [
    ...new Set(
      versions
        .filter(Boolean)
        .map((version) => executionModel(version, catalog))
        .filter(Boolean)
    )
  ];
}

/**
 * @param {Record<string, any>} attempt
 * @param {ResolvedCatalog|null} catalog
 */
function parentVersions(attempt, catalog) {
  return observedVersions(
    [
      ...(attempt.role_evidence?.responses ?? [])
        .filter((/** @type {any} */ fact) => fact.role === 'orchestrator')
        .map((/** @type {any} */ fact) => ({
          provider: attempt.runner,
          turn_id: fact.turn,
          source: fact.source,
          model: fact.model
        })),
      ...segmentModels(
        attempt.usage_segments || [],
        attempt.runner,
        attempt.attempt_id
      ),
      ...(attempt.model_observations || []).filter(
        (/** @type {any} */ fact) =>
          fact.provider === attempt.runner && !fact.execution_id
      )
    ],
    catalog
  );
}

/**
 * @param {Record<string, any>} leg
 * @param {Record<string, any>} attempt
 * @param {ResolvedCatalog|null} catalog
 */
function legVersions(leg, attempt, catalog) {
  const scoped = (attempt.model_observations || []).filter(
    (/** @type {any} */ fact) =>
      fact.provider === leg.provider &&
      fact.execution_id &&
      [leg.receipt_id, leg.turn_id].includes(fact.execution_id)
  );
  return scoped.length > 0
    ? observedVersions(scoped, catalog)
    : [versionModel(leg.model, catalog)];
}

/**
 * @param {Record<string, any>} child
 * @param {Record<string, any>} attempt
 * @param {ResolvedCatalog|null} catalog
 */
function codexChildPart(child, attempt, catalog) {
  const versions = observedVersions(
    [
      ...segmentModels(child.usage_segments || [], 'codex', attempt.attempt_id),
      ...(child.model_observations || []),
      ...(attempt.model_observations || [])
        .filter(
          (/** @type {any} */ fact) =>
            fact.provider === 'codex' && fact.execution_id === child.thread_id
        )
        .map((/** @type {any} */ fact) => ({
          ...fact,
          execution_id: undefined
        }))
    ],
    catalog
  );
  const families = observedFamilies(versions, catalog);
  return {
    runtime: 'codex',
    model: families[0] ?? executionModel(str(child.model), catalog),
    ...(families.length > 1 ? { families } : {}),
    ...(versions.length > 0 ? { versions } : {}),
    effort: str(child.effort),
    cost_usd: num(child.usage?.total_cost_usd)
  };
}

/**
 * @param {Record<string, any>} attempt
 * @param {ResolvedCatalog|null} catalog
 */
export function executedOf(attempt, catalog = null) {
  const implementation = implementationOf(attempt);
  /** @type {any[]} */
  const leaves = [];
  /** @type {any[]} */
  const reviewers = [];
  for (const leg of attempt.usage_legs || []) {
    const agent_type = str(leg.agent_type) || '';
    const versions = legVersions(leg, attempt, catalog);
    const families = observedFamilies(versions, catalog);
    const part = {
      runtime: leg.provider,
      model: families[0] ?? executionModel(str(leg.model), catalog),
      ...(families.length > 1 ? { families } : {}),
      effort:
        str(leg.effort) ||
        (agent_type.startsWith('impl-') ? agent_type.slice(5) : null),
      cost_usd: num(leg.usage?.total_cost_usd)
    };
    if (/^impl-/.test(agent_type) || leg.role === 'implementation') {
      leaves.push({ ...part, ...(versions.some(Boolean) ? { versions } : {}) });
    } else if (
      (leg.role === 'review-consult' &&
        !/(?:^|[-_:/])(spec|plan)(?:[-_:/]|$)/i.test(leg.receipt_id || '')) ||
      /^advisor(?:-|$)/.test(agent_type)
    ) {
      reviewers.push({
        model: part.model,
        effort: part.effort,
        ...(versions.some(Boolean) ? { versions } : {})
      });
    }
  }
  for (const child of attempt.codex_children || []) {
    if (attempt.direct_sha) {
      continue;
    }
    const agent_path = str(child.agent_path) || '';
    if (/review/i.test(agent_path) && !/spec|plan/i.test(agent_path)) {
      const { model, effort, versions } = codexChildPart(
        child,
        attempt,
        catalog
      );
      reviewers.push({ model, effort, ...(versions ? { versions } : {}) });
    }
  }
  const has_leg = leaves.length > 0;
  const check = linkedCheck(attempt);
  const entries = checkedEntries(check);
  const versions = parentVersions(attempt, catalog);
  const families = observedFamilies(versions, catalog);
  /** @type {Array<{ runtime: string, model: string|null, effort: string|null, versions: Array<string|null>, proof?: string }>} */
  const direct = [];
  if (Array.isArray(implementation?.executors)) {
    for (const executor of implementation.executors) {
      const part = {
        runtime: attempt.runner,
        model: executionModel(executor.model, catalog),
        effort: str(executor.effort),
        versions: [versionModel(executor.model, catalog)],
        proof: executor.proof
      };
      if (executor.delegated) {
        if (
          !leaves.some(
            (leaf) =>
              leaf.model === part.model &&
              leaf.effort === part.effort &&
              leaf.versions?.includes(part.versions[0])
          )
        ) {
          leaves.push({ ...part, cost_usd: null });
        }
      } else if (
        !direct.some(
          (leaf) =>
            leaf.model === part.model &&
            leaf.effort === part.effort &&
            leaf.versions[0] === part.versions[0]
        )
      ) {
        direct.push(part);
      }
    }
  }
  const main_receipt = entries.some((entry) => entry.kind === 'main');
  const incomplete_units =
    (check?.ok === true && !entries.length) ||
    (main_receipt && implementation?.reason === 'conflict') ||
    (attempt.direct_sha != null &&
      attempt.receipt_check?.ok === true &&
      !check) ||
    !reconcileDelegates(leaves, entries, catalog);
  if (main_receipt && direct.length === 0 && !incomplete_units) {
    direct.push({
      runtime: str(attempt.runner) ?? '',
      model: families[0] ?? null,
      effort: versions.some(Boolean) ? observedEffort(attempt) : null,
      versions: versions.length > 0 ? versions : [null]
    });
  }
  const implementation_status =
    incomplete_units || direct.some((part) => !part.model)
      ? 'unconfirmed'
      : leaves.length > 0 || direct.length > 0
        ? 'confirmed'
        : implementation?.non_implementation
          ? 'non_implementation'
          : 'unconfirmed';
  const source = [
    ...new Set([
      ...(has_leg ? ['observation'] : []),
      ...(entries.length ? ['receipt'] : []),
      ...[...leaves, ...direct, ...(implementation?.executors ?? [])].flatMap(
        (part) => (part.proof ? [part.proof] : [])
      )
    ])
  ];
  /** @type {Map<string, { model: string|null, effort: string|null }>} */
  const parts = new Map();
  for (const fact of Array.isArray(attempt.direct_models)
    ? attempt.direct_models
    : []) {
    const model = executionModel(str(fact.model), catalog);
    const effort = str(fact.effort);
    parts.set(JSON.stringify([model, effort]), { model, effort });
  }
  return {
    orchestrator: {
      model: families[0] ?? executionModel(str(attempt.model), catalog),
      ...(versions.length > 0 ? { versions } : {}),
      ...(families.length > 1 ? { families } : {}),
      effort: str(attempt.effort),
      ...(parts.size > 0 ? { parts: [...parts.values()] } : {}),
      fast: attempt.exec_values?.orchestration_speed === 'fast'
    },
    leaves,
    reviewers,
    implementation_status,
    ...(incomplete_units ? { incomplete_units } : {}),
    ...(direct.length > 0 ? { direct } : {}),
    ...(source.length ? { implementation_source: source } : {}),
    observed:
      entries.length > 0 ||
      implementation?.executors?.length > 0 ||
      attempt.role_evidence?.responses?.length > 0
        ? true
        : attempt.direct_sha
          ? families.length > 0 || leaves.length > 0
          : [
              'usage_segments',
              'usage_legs',
              'codex_children',
              'model_observations'
            ].some(
              (key) => Array.isArray(attempt[key]) && attempt[key].length > 0
            )
  };
}

/** @param {Record<string, any>} session */
function versionInputs(session) {
  const { attempt, executed } = session;
  const leaves = executed.leaves;
  const orchestrator = executed.orchestrator.versions ?? [null];
  const delegated = leaves.length > 0;
  const direct = Boolean(executed.direct?.length);
  const implementation = [...leaves, ...(executed.direct ?? [])].flatMap(
    (/** @type {any} */ part) => part.versions ?? [null]
  );
  const no_response =
    orchestrator.every((/** @type {any} */ model) => model === null) &&
    leaves.length === 0 &&
    (attempt.process_started === false ||
      (attempt.started_at == null &&
        /^(?:spawn_failed|session_launch_failed|stale_work_unresolved|attempt_prerecord_failed)(?::|$)/.test(
          attempt.cause || ''
        )));
  return {
    orchestrator,
    implementation,
    delegated,
    direct,
    no_response,
    status: executed.implementation_status
  };
}

/** @param {Array<Record<string, any>>} sessions */
function taskVersionPair(sessions) {
  const runs = sessions.map(versionInputs).filter((run) => !run.no_response);
  const orchestrators = new Set(runs.flatMap((run) => run.orchestrator));
  const implementers = new Set(runs.flatMap((run) => run.implementation));
  orchestrators.delete(null);
  implementers.delete(null);
  if (orchestrators.size > 1 || implementers.size > 1) {
    return MIXED_VERSION;
  }
  if (orchestrators.size === 0 || implementers.size === 0) {
    return MISSING_VERSION;
  }
  return runs.some((run) => run.delegated)
    ? `${[...orchestrators][0]} → ${[...implementers][0]}`
    : `${[...orchestrators][0]} 직접 구현`;
}

/** @param {Record<string, any>} session */
function versionComposition(session) {
  const {
    orchestrator,
    implementation,
    delegated,
    direct,
    no_response,
    status
  } = versionInputs(session);
  if (no_response) {
    return '실행 응답 없음';
  }
  /** @param {Array<string|null>} models */
  const label = (models) =>
    [...new Set(models.map((model) => model ?? MISSING_VERSION))].join(', ');
  const parent = label(orchestrator);
  if (status === 'non_implementation') {
    return `${parent} · 검증·정리`;
  }
  if (status === 'unconfirmed') {
    return parent === MISSING_VERSION
      ? '구현 미확인'
      : `${parent} → 구현 미확인`;
  }
  if (direct && !delegated) {
    return `${label(implementation)} 직접 구현`;
  }
  return delegated || parent !== MISSING_VERSION
    ? `${parent} → ${label(implementation)}`
    : MISSING_VERSION;
}

/**
 * @param {any} executed
 */
function leafLabel(executed) {
  const { leaves, direct = [] } = executed;
  if (leaves.length === 0) {
    return direct.length ? '직접 구현' : '관측 기록 없음';
  }
  const actors = [...leaves, ...direct];
  const models = [
    ...new Set(
      actors.flatMap((/** @type {any} */ leaf) => leaf.families ?? [leaf.model])
    )
  ];
  if (models.length === 1) {
    return models[0] || '관측 기록 없음';
  }
  const runtimes = [
    ...new Set(actors.map((/** @type {any} */ actor) => actor.runtime))
  ];
  return `${runtimes.length === 1 ? runtimes[0] : '모든 런타임'} auto`;
}

/**
 * The reviewer name of one task (§4.2), first match wins: review legs across
 * every session, the first-round record token, an independent `impl_review`
 * receipt, review stats alone, nothing.
 *
 * @param {Array<Record<string, any>>} sessions
 * @param {ReturnType<typeof parseImplReviewFirst>} first
 * @param {ReturnType<typeof parseReceipt>} receipt
 * @param {boolean} has_stats
 * @returns {string}
 */
function taskReviewerOf(sessions, first, receipt, has_stats) {
  const labels = [
    ...new Set(
      sessions.flatMap((session) =>
        session.executed.reviewers.map(executionLabel)
      )
    )
  ];
  if (labels.length > 1) {
    return '여러 리뷰어';
  }
  if (labels.length === 1) {
    return labels[0];
  }
  if (first !== null) {
    return first.reviewer === 'self' ? '자체 리뷰' : first.reviewer;
  }
  if (receipt !== null && INDEPENDENT_REVIEWERS.has(receipt.reviewer)) {
    return receipt.reviewer;
  }
  return has_stats ? REVIEWER_UNCONFIRMED : REVIEWER_NONE;
}

/**
 * The first implementation review of one task (§4.3). A well-formed
 * `impl_review_first` is read as recorded; without it only the verdict is
 * inferred from the latest stats and the receipt, and `null` means no review
 * value at all.
 *
 * @param {ReturnType<typeof parseImplReviewFirst>} first
 * @param {ReturnType<typeof parseReceipt>} receipt
 * @param {Record<string, any>|null} stats
 * @returns {{ verdict: 'pass'|'revise'|'unknown', source: 'record'|'inferred', reviewer: string|null, blocking: number|null, minor: number|null, coverage: { met: number, partial: number, missing: number }|null }|null}
 */
function firstReviewOf(first, receipt, stats) {
  if (first !== null) {
    return {
      verdict: first.verdict === 'APPROVE' ? 'pass' : 'revise',
      source: 'record',
      reviewer: first.reviewer,
      blocking: first.blocking,
      minor: first.minor,
      coverage: first.coverage
    };
  }
  if (stats === null) {
    return null;
  }
  const round = num(stats.round);
  /** @type {'pass'|'revise'|'unknown'} */
  let verdict = 'unknown';
  if (round !== null && round >= 2) {
    verdict = 'revise';
  } else if (
    round === 1 &&
    receipt !== null &&
    INDEPENDENT_REVIEWERS.has(receipt.reviewer)
  ) {
    verdict = 'pass';
  } else if (round === 1 && stats.verdict === 'REVISE' && receipt === null) {
    verdict = 'revise';
  }
  return {
    verdict,
    source: 'inferred',
    reviewer: null,
    blocking: null,
    minor: null,
    coverage: null
  };
}

/**
 * Mark the single best eligible group per metric (§4.5). The first-review
 * rate needs five judged tasks and no inferred verdict among them; coverage
 * needs five covered tasks.
 *
 * @param {Array<Record<string, any>>} groups
 */
function markBest(groups) {
  const eligible = groups.filter((group) => group.eligible);
  /** @type {Array<{ metric: string, value: (group: Record<string, any>) => number|null, higher: boolean, qualifies: (group: Record<string, any>) => boolean }>} */
  const metrics = [
    {
      metric: 'landing',
      value: (group) => group.landing_rate,
      higher: true,
      qualifies: (group) => group.judged >= 3
    },
    {
      metric: 'problem',
      value: (group) => group.problem_rate,
      higher: false,
      qualifies: () => true
    },
    {
      metric: 'duration',
      value: (group) => group.duration_ms.mean,
      higher: false,
      qualifies: () => true
    },
    {
      metric: 'cost',
      value: (group) => group.cost_usd.mean,
      higher: false,
      qualifies: (group) =>
        group.cost_usd.partial_count === 0 && group.cost_usd.sample === group.n
    },
    {
      metric: 'first_review',
      value: (group) => group.first_review.rate,
      higher: true,
      qualifies: (group) =>
        group.first_review.sample >= 5 && group.first_review.inferred === 0
    },
    {
      metric: 'coverage',
      value: (group) => group.coverage.rate,
      higher: true,
      qualifies: (group) => group.coverage.sample >= 5
    }
  ];
  for (const { metric, value, higher, qualifies } of metrics) {
    const candidates = eligible.filter(
      (group) => value(group) !== null && qualifies(group)
    );
    if (candidates.length < 2) {
      continue;
    }
    const values = candidates.map(
      (group) => /** @type {number} */ (value(group))
    );
    const best = higher ? Math.max(...values) : Math.min(...values);
    const winners = candidates.filter((group) => value(group) === best);
    if (winners.length === 1) {
      winners[0].best.push(metric);
    }
  }
}

/**
 * @param {Record<string, any>} left
 * @param {Record<string, any>} right
 * @returns {number}
 */
function compareGroups(left, right) {
  const left_rate = num(left.landing_rate);
  const right_rate = num(right.landing_rate);
  if (left_rate !== right_rate) {
    // A group with no judged row sorts last: it is not a zero landing rate, it
    // is an unanswered question.
    if (left_rate === null) {
      return 1;
    }
    if (right_rate === null) {
      return -1;
    }
    return right_rate - left_rate;
  }
  const left_cost = num(left.cost_usd?.mean);
  const right_cost = num(right.cost_usd?.mean);
  if (left_cost !== right_cost) {
    if (left_cost === null) {
      return 1;
    }
    if (right_cost === null) {
      return -1;
    }
    return left_cost - right_cost;
  }
  return String(left.key).localeCompare(String(right.key), 'en');
}

/**
 * Strip private evidence from session rows before serialization.
 *
 * @param {Array<Record<string, any>>} sessions
 */
function wireSessions(sessions) {
  return sessions.map((session) => {
    const rest = { ...session };
    delete rest.attempt;
    delete rest.human_summaries;
    delete rest.representative;
    delete rest.verify_source;
    delete rest.impl_actor;
    return rest;
  });
}

/**
 * Strip private evidence and internal grouping fields before serialization.
 *
 * @param {Array<Record<string, any>>} tasks
 */
function wireTasks(tasks) {
  return tasks.map((task) => {
    /** @type {Record<string, any>} */
    const rest = { ...task, sessions: wireSessions(task.sessions) };
    delete rest.verify_source;
    delete rest.orchestrator_effort;
    delete rest.version_pair;
    return rest;
  });
}

/**
 * The preset a session recorded, or null — never an inferred match (§4.1).
 *
 * @param {Record<string, any>} attempt
 * @param {Array<{ id?: string, name?: string }>} presets
 */
function recordedPresetOf(attempt, presets) {
  const recorded = attempt.exec_preset;
  if (!isRecord(recorded) || str(recorded.id) === null) {
    return null;
  }
  const current = presets.find((preset) => preset.id === recorded.id);
  return {
    id: /** @type {string} */ (str(recorded.id)),
    name: current
      ? String(current.name ?? recorded.id)
      : `${str(recorded.name) ?? recorded.id}(삭제됨)`,
    basis: 'recorded',
    deviated_keys: stringList(recorded.deviated_keys)
  };
}

/**
 * The model names a task ran with (§4.1): one orchestrator name, one
 * implementation-model name over every session's legs, and the effort labels.
 *
 * @param {Array<Record<string, any>>} sessions
 */
function taskModelsOf(sessions) {
  const ran = sessions.filter((session) => !versionInputs(session).no_response);
  sessions = ran.length > 0 ? ran : sessions;
  const orch_models = [
    ...new Set(
      sessions
        .flatMap(
          (session) =>
            session.executed.orchestrator.families ?? [
              session.executed.orchestrator.model
            ]
        )
        .filter((model) => model !== null)
    )
  ];
  const orchestrator =
    orch_models.length === 0
      ? '관측 기록 없음'
      : orch_models.length === 1
        ? orch_models[0]
        : '여러 오케스트레이터';
  const leaves = sessions.flatMap((session) => session.executed.leaves);
  const direct = sessions.flatMap((session) => session.executed.direct ?? []);
  const impl_model = leafLabel({ leaves, direct });
  const orch_efforts = knownEfforts(
    sessions.map((session) => session.executed.orchestrator.effort)
  );
  const mixed_effort =
    orch_efforts.length > 1 || orch_efforts.includes('여러 강도');
  const leaf_efforts = knownEfforts(
    [...leaves, ...direct].map((/** @type {any} */ leaf) => leaf.effort)
  );
  const effort_combo =
    mixed_effort || leaf_efforts.length > 1
      ? '여러 강도'
      : leaves.length > 0
        ? `${orch_efforts[0] ?? UNRECORDED} → ${leaf_efforts[0] ?? UNRECORDED}`
        : (leaf_efforts[0] ?? UNRECORDED);
  return {
    orchestrator,
    impl_model,
    model_pair:
      impl_model === '직접 구현'
        ? `${orchestrator} 직접 구현`
        : `${orchestrator} → ${impl_model}`,
    effort_combo,
    ...(sessions.some(
      (session) => session.executed.implementation_status === 'unconfirmed'
    )
      ? {
          implementation_unconfirmed: sessions.filter(
            (session) =>
              session.executed.implementation_status === 'unconfirmed'
          ).length
        }
      : {}),
    orchestrator_effort: mixed_effort
      ? '여러 강도'
      : (orch_efforts[0] ?? UNRECORDED)
  };
}

/**
 * Fold one bead's session rows into a task row (§4.1). Problems are judged
 * later, once the task baselines are known.
 *
 * @param {Array<Record<string, any>>} sessions
 * @param {CompareIssueInput|null} issue
 * @param {ResolvedCatalog|null} catalog
 * @param {import('./compare-review-evidence.js').HistoricalReviewRow|undefined} evidence
 * @param {Map<string, string>|undefined} audit
 * @param {Record<string,any>[]} attempts
 * @returns {Record<string, any>}
 */
function foldTask(sessions, issue, catalog, evidence, audit, attempts) {
  const ordered = [...sessions].sort(
    (left, right) =>
      (left.started_at ?? left.finished_at ?? 0) -
        (right.started_at ?? right.finished_at ?? 0) ||
      left.attempt_id.localeCompare(right.attempt_id)
  );
  const scope = taskScopeOf(ordered, issue);
  const representative =
    ordered.find((session) => session.representative) ?? scope.latest;
  const first_row = ordered[0];
  const stats = isRecord(issue?.impl_review_stats)
    ? {
        round: num(issue.impl_review_stats.round),
        blocking: num(issue.impl_review_stats.blocking),
        minor: num(issue.impl_review_stats.minor),
        verdict: str(issue.impl_review_stats.verdict),
        anchor: str(issue.impl_review_stats.anchor)
      }
    : null;
  const first = parseImplReviewFirst(issue?.impl_review_first);
  const receipt = parseReceipt(issue?.impl_review);
  const reviewer = taskReviewerOf(ordered, first, receipt, stats !== null);
  const invalid_receipt =
    issue?.invalid_impl_review ||
    (issue?.impl_review != null && receipt === null);
  const evidence_status = evidence
    ? historicalReviewStatus(
        evidence,
        ordered,
        stats,
        invalid_receipt ? false : issue?.impl_review,
        reviewer === REVIEWER_UNCONFIRMED
      )
    : null;
  const key = JSON.stringify([first_row.root_dir, first_row.bead_id]);
  if (audit && evidence_status !== null) {
    audit.set(key, evidence_status);
  }
  const duration_ms = taskDuration(ordered);
  const roles = [...ordered];
  const linked = new Set();
  let broken = false;
  for (const row of ordered) {
    // Account switches can carry a checked value across the pause. Only
    // aggregate the original's own evidence, never share transcript turns.
    const chain = predecessors(
      row.attempt,
      attempts,
      (current, previous) =>
        checkedEntries(linkedCheck(previous)).length > 0 &&
        linkedCheck(current) === null &&
        isDeepStrictEqual(
          checkedEntries(current.receipt_check),
          checkedEntries(previous.receipt_check)
        )
    );
    if (!chain) {
      broken = true;
      continue;
    }
    for (const attempt of chain) {
      if (attempt.status === 'paused' && !linked.has(attempt.attempt_id)) {
        const executed = executedOf(attempt, catalog);
        if (executed.leaves.length || executed.direct?.length) {
          roles.push({ attempt, executed });
          linked.add(attempt.attempt_id);
        }
      }
    }
  }
  const attribution = attributionOf(roles, linked.size > 0, broken);
  return {
    key,
    bead_id: first_row.bead_id,
    root_dir: first_row.root_dir,
    workspace_name: first_row.workspace_name,
    title: first_row.title,
    issue_type: first_row.issue_type,
    route: scope.route,
    ...(issue?.shared_design ? { shared_design: issue.shared_design } : {}),
    started_at: first_row.started_at,
    finished_at: scope.finished_at,
    session_count: ordered.length,
    outcome: representative?.outcome ?? { kind: 'unknown', evidence: null },
    verify: representative?.verify ?? null,
    verify_source: representative?.verify_source ?? null,
    review: stats,
    duration_ms,
    usage: taskUsageSummary(ordered, catalog),
    ...taskModelsOf(roles),
    attribution,
    version_pair: taskVersionPair(roles),
    ...(evidence && evidence_status === 'applied'
      ? {
          reviewer: historicalReviewerName(evidence),
          reviewer_source: 'historical_evidence'
        }
      : { reviewer }),
    first_review: firstReviewOf(first, receipt, stats),
    preset: ordered.find((session) => session.preset)?.preset ?? null,
    observed: ordered.some((session) => session.executed.observed),
    sessions: ordered
  };
}

/**
 * When no receipt exists a completed local child command, the observed
 * change and the parent commit together can still establish the executor.
 *
 * @param {Record<string,any>} attempt
 * @param {ResolvedCatalog|null} catalog
 */
function committedChild(attempt, catalog) {
  if (attempt.receipt_check) {
    return null;
  }
  const proof = implementationOf(attempt);
  const commands = proof?.commands ?? [];
  const changes = proof?.changes ?? [];
  const commits = proof?.commits ?? [];
  if (!commands.length || commits.length !== 1) {
    return null;
  }
  const children = (attempt.codex_children ?? []).filter(
    (/** @type {any} */ child) =>
      child.status === 'done' &&
      child.thread_id &&
      child.parent_thread_id === attempt.session_id &&
      child.agent_path &&
      !/review|advisor|consult|(?:^|[-_:/])(?:spec|plan)(?:[-_:/]|$)/iu.test(
        child.agent_path
      ) &&
      observedModelId(child.model) &&
      str(child.effort)
  );
  if (
    new Set(children.map((/** @type {any} */ child) => child.thread_id))
      .size !== 1
  ) {
    return null;
  }
  const child = children[0];
  const commit = commits[0];
  const verified = commands.find(
    (/** @type {any} */ command) =>
      command.execution === evidenceKey(child.thread_id) &&
      command.model === child.model &&
      command.effort === child.effort &&
      command.targets.some(
        (/** @type {string} */ target) =>
          commit.paths.includes(target) &&
          changes.some(
            (/** @type {any} */ item) =>
              item.at > command.at &&
              item.at < commit.at &&
              item.paths.includes(target)
          ) &&
          !commands.some(
            (/** @type {any} */ other) =>
              other.execution !== command.execution &&
              other.targets.includes(target)
          )
      )
  );
  if (
    !verified ||
    verified.at < attempt.started_at ||
    verified.at >= attempt.finished_at ||
    commit.at >= attempt.finished_at
  ) {
    return null;
  }
  return {
    ...codexChildPart(child, attempt, catalog),
    versions: [child.model],
    proof: 'command'
  };
}

/**
 * @param {Record<string,any>[]} sessions
 */
function roleDetailsOf(sessions) {
  /** @type {Map<string,Record<string,any>>} */
  const details = new Map();
  /**
   * @param {string} role
   * @param {Record<string,any>} item
   * @param {string} source
   */
  function add(role, item, source) {
    const fact = {
      role,
      model: item.model ?? null,
      versions: (item.versions ?? []).filter(Boolean),
      effort: item.effort ?? null,
      source
    };
    details.set(JSON.stringify(fact), fact);
  }
  for (const { attempt, executed } of sessions) {
    if (executed.orchestrator.versions?.some(Boolean)) {
      const parent_facts = [
        ...(attempt.model_observations ?? []).filter(
          (/** @type {any} */ item) =>
            item.provider === attempt.runner && !item.execution_id
        ),
        ...(attempt.role_evidence?.responses ?? []).filter(
          (/** @type {any} */ item) => item.role === 'orchestrator'
        )
      ];
      add(
        'orchestrator',
        { ...executed.orchestrator, effort: observedEffort(attempt) },
        parent_facts.some((item) => item.source === 'response')
          ? 'response'
          : parent_facts.some((item) => item.source === 'turn_context')
            ? 'turn_context'
            : 'usage'
      );
    }
    for (const part of executed.leaves) {
      add(
        'implementation',
        part,
        part.proof ??
          (executed.implementation_source?.includes('observation')
            ? 'observation'
            : 'receipt')
      );
    }
    for (const part of executed.direct ?? []) {
      add('direct', part, part.proof ?? 'receipt');
    }
    for (const part of executed.reviewers) {
      add('reviewer', part, 'observation');
    }
  }
  return [...details.values()];
}

/**
 * Missing or unreadable transcripts say nothing about the work already
 * observed at settlement. A later positive observation still contributes.
 *
 * @param {Record<string,any>} attempt
 */
function implementationOf(attempt) {
  const retained = attempt.role_evidence?.implementation;
  const current = attempt.implementation;
  if (!current || !retained || current === retained) {
    return current ?? retained;
  }
  if (retained.executors?.length) {
    return {
      ...current,
      executors: [...retained.executors, ...(current.executors ?? [])]
    };
  }
  const weak =
    !current.executors?.length &&
    !current.non_implementation &&
    (!str(current.reason) ||
      current.reason === 'source_missing' ||
      current.reason === 'read_failure');
  const settled =
    retained.non_implementation ||
    (str(retained.reason) &&
      retained.reason !== 'source_missing' &&
      retained.reason !== 'read_failure');
  return weak && settled
    ? {
        ...current,
        reason: retained.reason,
        non_implementation: retained.non_implementation
      }
    : current;
}
/** @param {Record<string,any>} attempt */
function observedEffort(attempt) {
  const values = knownEfforts([
    ...(attempt.role_evidence?.implementation?.efforts ?? []),
    ...(attempt.implementation?.efforts ?? [])
  ]);
  if (values.length > 1) {
    return '여러 강도';
  }
  return (
    str(values[0]) ??
    str(attempt.observed_effort) ??
    (attempt.direct_sha ? str(attempt.effort) : null)
  );
}

/**
 * @param {Record<string,any>[]} sessions
 * @param {boolean} [linked]
 * @param {boolean} [broken]
 */
function attributionOf(sessions, linked = false, broken = false) {
  const roles = roleDetailsOf(sessions);
  const versions = sessions.map(versionInputs);
  const orchestrator_versions = [
    ...new Set(versions.flatMap((row) => row.orchestrator).filter(Boolean))
  ];
  const implementation_versions = [
    ...new Set(versions.flatMap((row) => row.implementation).filter(Boolean))
  ];
  const actors = sessions.flatMap(({ executed }) => [
    ...executed.leaves,
    ...(executed.direct ?? [])
  ]);
  const direct = versions.some((row) => row.direct);
  const delegated = versions.some((row) => row.delegated);
  const families = [
    ...new Set(
      actors.flatMap((item) => item.families ?? [item.model]).filter(Boolean)
    )
  ];
  const parents = [
    ...new Set(
      sessions
        .flatMap(({ executed }) =>
          executed.orchestrator.versions?.some(Boolean)
            ? (executed.orchestrator.families ?? [executed.orchestrator.model])
            : []
        )
        .filter(Boolean)
    )
  ];
  const sources = [
    ...new Set(
      sessions.flatMap(({ executed }) => executed.implementation_source ?? [])
    )
  ];
  const reasons = sessions.map(
    ({ attempt }) => implementationOf(attempt)?.reason
  );
  const incomplete =
    sessions.some(({ executed }) => executed.incomplete_units) ||
    actors.some((item) => !item.model);
  const observed = sessions.some(({ executed }) => executed.observed);
  const mixed =
    (direct && delegated) ||
    families.length > 1 ||
    (parents.length > 1 && families.length > 0);
  const status = incomplete
    ? 'unconfirmed'
    : mixed
      ? 'mixed'
      : families.length
        ? 'confirmed'
        : sessions.every(
              ({ attempt }) =>
                attempt.process_started === false ||
                attempt.cause === 'stale_work_unresolved'
            )
          ? 'before_implementation'
          : !observed
            ? 'no_execution'
            : versions.every((item) => item.status === 'non_implementation')
              ? 'verification_only'
              : 'unconfirmed';
  const reason =
    status === 'unconfirmed'
      ? incomplete || reasons.includes('conflict')
        ? 'conflict'
        : broken || reasons.includes('link_missing')
          ? 'link_missing'
          : reasons.includes('read_failure')
            ? 'read_failure'
            : reasons.includes('source_missing')
              ? 'source_missing'
              : 'insufficient_change'
      : status === 'mixed'
        ? 'multiple_models'
        : status === 'confirmed' && !parents.length
          ? 'orchestrator_unknown'
          : null;
  const comparable =
    status === 'confirmed' &&
    parents.length === 1 &&
    actors.every((item) => item.model) &&
    sessions.every(
      ({ executed }) =>
        !(executed.leaves.length || executed.direct?.length) ||
        executed.orchestrator.versions?.some(Boolean)
    ) &&
    (!direct || families[0] === parents[0]);
  /** @type {Array<{direct:boolean,parent:string|null,actor:string|null}>} */
  const pairs = [];
  for (const { attempt, executed } of sessions) {
    const parent = observedEffort(attempt);
    for (const part of executed.leaves) {
      pairs.push({ direct: false, parent, actor: str(part.effort) });
    }
    for (const part of executed.direct ?? []) {
      pairs.push({
        direct: true,
        parent: null,
        actor: part.proof ? str(part.effort) : parent
      });
    }
  }
  // A partial observation cannot create a second pair or complete an unrelated run.
  const efforts = new Set();
  for (const pair of pairs) {
    if (
      pairs.some(
        (other) =>
          other.direct === pair.direct &&
          (!pair.parent || pair.parent === other.parent) &&
          (!pair.actor || pair.actor === other.actor) &&
          (pair.parent !== other.parent || pair.actor !== other.actor)
      )
    ) {
      continue;
    }
    const prefix = pair.direct
      ? '직접 구현 · '
      : (pair.parent ?? UNRECORDED) + ' → ';
    efforts.add(prefix + (pair.actor ?? UNRECORDED));
  }
  return {
    status,
    reason,
    scope: linked ? 'task' : 'session',
    roles,
    reviewers: roles.filter((item) => item.role === 'reviewer'),
    sources,
    direct,
    comparable,
    orchestrator: parents.length === 1 ? parents[0] : null,
    implementation: families.length === 1 ? families[0] : null,
    implementers: families,
    orchestrator_versions,
    implementation_versions,
    effort_pair:
      efforts.size > 1 ? '여러 강도' : ([...efforts][0] ?? UNRECORDED)
  };
}

/**
 * @param {Record<string,any>[]} tasks
 * @param {ReturnType<typeof normalizeProblemCriteria>} criteria
 */
function rankedPairs(tasks, criteria) {
  /** @type {Map<string,Record<string,any>[]>} */
  const by_pair = new Map();
  for (const task of tasks) {
    const { comparable, orchestrator, implementation, direct } =
      task.attribution;
    if (!comparable) {
      continue;
    }
    const key = JSON.stringify([orchestrator, implementation, direct]);
    const members = by_pair.get(key) ?? [];
    members.push(task);
    by_pair.set(key, members);
  }
  const pairs = [...by_pair]
    .map(([key, members]) => {
      const { orchestrator, implementation, direct } = members[0].attribution;
      const name =
        orchestrator + (direct ? ' 직접 구현' : ' → ' + implementation);
      const group = comparisonUnit(members, criteria, name, key);
      const effort_groups = childUnits(
        members,
        criteria,
        group,
        (task) => task.attribution.effort_pair,
        true,
        'effort/'
      );
      const version_groups = childUnits(
        members,
        criteria,
        group,
        (task) => task.version_pair,
        true,
        'version/'
      );
      return {
        ...group,
        orchestrator,
        implementation,
        direct,
        effort_groups,
        version_groups
      };
    })
    .sort((a, b) => b.n - a.n || compareGroups(a, b));
  markBest(pairs);
  return pairs;
}
/** @param {Array<Record<string, any>>} ordered */
function taskDuration(ordered) {
  const known = ordered.filter((row) => row.duration_ms !== null);
  if (
    known.length === 0 ||
    ordered.some((row) => row.attempt.direct_sha && row.duration_ms === null)
  ) {
    return null;
  }
  if (!known.some((row) => row.attempt.direct_sha)) {
    return known.reduce((total, row) => total + row.duration_ms, 0);
  }
  let covered_until = -Infinity;
  let total = 0;
  for (const row of known) {
    total += Math.max(
      0,
      row.finished_at - Math.max(row.started_at, covered_until)
    );
    covered_until = Math.max(covered_until, row.finished_at);
  }
  return total;
}

/**
 * Judge one task (§4.1): task-level keys read the task's own outcome, review,
 * verify and totals against the task baselines; session-level keys (retry,
 * human, pin) hold when any session does.
 *
 * @param {Record<string, any>} task
 * @param {ReturnType<typeof normalizeProblemCriteria>} criteria
 * @param {ReturnType<typeof problemBaselines>} baselines
 */
function taskProblems(task, criteria, baselines) {
  const problems = judgeProblems(
    {
      outcome: task.outcome,
      review: task.review,
      verify: task.verify,
      verify_source: task.verify_source,
      duration_ms: task.duration_ms,
      usage: task.usage,
      is_retry: false,
      retry_kind: null,
      human_summaries: { human: [], env: [] },
      status: null,
      preset: null
    },
    criteria,
    baselines
  );
  /** @type {string[]} */
  const human = [];
  for (const session of task.sessions) {
    for (const key of ['retry', 'human', 'pin']) {
      if (session.problems[key] && !problems[key]) {
        problems[key] = true;
        problems.evidence[key] = session.problems.evidence[key];
      }
    }
    human.push(...session.problems.evidence.human);
  }
  problems.evidence.human = human;
  return problems;
}

/**
 * Baselines that never fire: session rows are judged for their own facts
 * only, the duration and cost comparison belongs to the task total (§4.1).
 */
const SESSION_BASELINES = {
  duration_ms: { median: null, sample: 0, active: false },
  cost_usd: { median: null, sample: 0, active: false, partial_count: 0 }
};

/**
 * @param {Record<string, any>} task
 * @param {CompareFilters} filters
 */
function taskPassesPicks(task, filters) {
  return (
    (!filters.orchestrator_versions.length ||
      filters.orchestrator_versions.some((version) =>
        task.attribution.orchestrator_versions.includes(version)
      )) &&
    (!filters.implementation_versions.length ||
      filters.implementation_versions.some((version) =>
        task.attribution.implementation_versions.includes(version)
      )) &&
    (filters.orchestrators.length === 0 ||
      filters.orchestrators.includes(task.orchestrator)) &&
    (filters.reviewers.length === 0 ||
      filters.reviewers.includes(task.reviewer))
  );
}

/**
 * The whole comparison model — pure. Session rows are folded into task rows
 * and the filters run in the §4.1 order: repo, fold, period, route; then the
 * orchestrator and reviewer picks narrow the tasks before grouping (§4.4).
 *
 * @param {{ workspaces: CompareWorkspaceInput[], presets?: Array<{ id?: string, name?: string, settings?: Record<string, any> }>, catalog?: ResolvedCatalog|null, filters?: unknown, warnings?: string[], review_audit?: Map<string, string> }} input
 * @returns {{ tasks: Array<Record<string, any>>, pairs:Array<Record<string,any>>, groups: Array<Record<string, any>>, summary: Record<string, any>, filter_options: { orchestrators: Array<{ name: string, count: number }>, reviewers: Array<{ name: string, count: number }> }, warnings: string[], criteria: Record<string, any> }}
 */
export function buildCompareModel(input) {
  const filters = normalizeCompareFilters(input?.filters);
  const criteria = filters.problem_criteria;
  const presets = Array.isArray(input?.presets) ? input.presets : [];
  const catalog = input?.catalog ?? null;
  const warnings = input.warnings || [];
  const presets_readable = !warnings.includes('preset_store_unreadable');
  /** @type {Array<Record<string, any>>} */
  const scoped = [];
  for (const workspace of Array.isArray(input?.workspaces)
    ? input.workspaces
    : []) {
    if (
      filters.root_dirs.length > 0 &&
      !filters.root_dirs.includes(
        path.resolve(String(workspace.root_dir || ''))
      )
    ) {
      continue;
    }
    const issues = isRecord(workspace.issues) ? workspace.issues : {};
    /** @type {Map<string, Array<Record<string, any>>>} */
    const by_bead = new Map();
    for (const row of workspaceRows(workspace, catalog)) {
      row.preset = presets_readable
        ? recordedPresetOf(row.attempt, presets)
        : null;
      row.executed = executedOf(row.attempt, catalog);
      const has_commands =
        row.attempt.implementation?.commands?.length ||
        row.attempt.role_evidence?.implementation?.commands?.length;
      const continued =
        has_commands &&
        workspace.attempts.some(
          (item) =>
            item.resumed_from === row.attempt_id ||
            (item.retry?.origin_attempt_id === row.attempt_id &&
              item.attempt_id !== row.attempt_id) ||
            (item.forked_from_session_id &&
              item.forked_from_session_id === row.attempt.session_id)
        );
      const local =
        !has_commands || continued
          ? null
          : committedChild(row.attempt, catalog);
      if (local) {
        if (
          !row.executed.leaves.some(
            (/** @type {any} */ item) =>
              item.model === local.model && item.effort === local.effort
          )
        ) {
          row.executed.leaves.push(local);
        }
        row.executed.implementation_status = 'confirmed';
        row.executed.observed = true;
        row.executed.implementation_source = [
          ...new Set([
            ...(row.executed.implementation_source ?? []),
            'command',
            'commit'
          ])
        ];
      }
      row.attribution = attributionOf([row]);
      row.version_composition = versionComposition(row);
      const leaf_name = leafLabel(row.executed);
      const parent_labels = row.executed.orchestrator.parts?.map(
        executionLabel
      ) ?? [executionLabel(row.executed.orchestrator)];
      const actors = [...row.executed.leaves, ...(row.executed.direct ?? [])];
      const implementation =
        row.executed.leaves.length && !leaf_name.includes('auto')
          ? [...new Set(actors.map(executionLabel))].join(', ')
          : leaf_name;
      row.composition = `${[...new Set(parent_labels)].join(', ')} → ${implementation}`;
      row.problems = judgeProblems(row, criteria, SESSION_BASELINES);
      const list = by_bead.get(row.bead_id) || [];
      list.push(row);
      by_bead.set(row.bead_id, list);
    }
    for (const [bead_id, sessions] of by_bead) {
      const issue = isRecord(issues[bead_id])
        ? /** @type {CompareIssueInput} */ (issues[bead_id])
        : null;
      const scope = taskScopeOf(sessions, issue);
      if (
        taskInScope(workspace.root_dir, scope, filters, { ignore_route: true })
      ) {
        scoped.push(
          foldTask(
            sessions,
            issue,
            catalog,
            workspace.review_evidence?.get(bead_id),
            input.review_audit,
            workspace.attempts
          )
        );
      }
    }
  }
  const in_route = scoped.filter((task) =>
    taskInScope(
      task.root_dir,
      { finished_at: task.finished_at, route: task.route },
      { ...filters, since: null, until: null }
    )
  );
  const baselines = problemBaselines(in_route);
  for (const task of scoped) {
    task.problems = taskProblems(task, criteria, baselines);
  }
  const filter_options = {
    orchestrator_versions: countNames(
      in_route.flatMap((task) => task.attribution.orchestrator_versions)
    ),
    implementation_versions: countNames(
      in_route.flatMap((task) => task.attribution.implementation_versions)
    ),
    orchestrators: countNames(in_route.map((task) => task.orchestrator)),
    reviewers: countNames(in_route.map((task) => task.reviewer))
  };
  const work_type_counts = { general: 0, quick_fix: 0 };
  for (const task of scoped) {
    if (!taskPassesPicks(task, filters)) {
      continue;
    }
    if (task.route === 'quick_fix') {
      work_type_counts.quick_fix += 1;
    } else if (task.route === 'spec_backed' || task.route === 'full_plan') {
      work_type_counts.general += 1;
    }
  }
  const tasks = in_route
    .filter((task) => taskPassesPicks(task, filters))
    .sort(
      (left, right) =>
        (right.finished_at ?? 0) - (left.finished_at ?? 0) ||
        left.key.localeCompare(right.key)
    );
  /** @type {Map<string, Array<Record<string, any>>>} */
  const by_group = new Map();
  for (const task of tasks) {
    const { key } = groupIdentity(task, filters.group_by);
    const list = by_group.get(key) || [];
    list.push(task);
    by_group.set(key, list);
  }
  const groups = [...by_group.values()].map((members) => {
    const identity = groupIdentity(members[0], filters.group_by);
    const group = comparisonUnit(
      members,
      criteria,
      identity.name,
      identity.key
    );
    group.children = childUnits(
      members,
      criteria,
      group,
      (task) => groupIdentity(task, filters.group_by).child,
      filters.group_by === 'impl_model'
    );
    if (filters.group_by === 'impl_model') {
      const versions = childUnits(
        members,
        criteria,
        group,
        (task) => task.version_pair,
        true,
        'version/'
      );
      for (const version of versions) {
        const version_tasks = members.filter(
          (task) => task.version_pair === version.name
        );
        version.version_reviewers = versionReviewerNames(version_tasks);
        version.children = childUnits(
          version_tasks,
          criteria,
          version,
          (task) => task.orchestrator_effort
        );
      }
      markBest(versions);
      group.version_groups = versions;
    }
    return group;
  });
  markBest(groups);
  groups.sort(
    (left, right) =>
      Number(left.small_sample) - Number(right.small_sample) ||
      right.n - left.n ||
      compareGroups(left, right)
  );
  return {
    tasks: wireTasks(tasks),
    pairs:
      filters.group_by === 'impl_model' ? rankedPairs(tasks, criteria) : [],
    groups,
    summary: { ...aggregateTasks(tasks, criteria), work_type_counts },
    filter_options,
    warnings,
    criteria: {
      effective: criteria,
      is_default: isDefaultProblemCriteria(criteria),
      baselines
    }
  };
}

/**
 * Every bead this workspace has a record for: the live queue's attempt rows
 * plus the per-bead record tree the transferred attempts live in (ADR 0029).
 * Fail-quiet — an unreadable state directory yields the live half alone.
 *
 * @param {string} root_dir
 * @param {{ queueStore?: any }} [seams]
 * @returns {string[]}
 */
export function compareBeadIds(root_dir, seams = {}) {
  /** @type {Set<string>} */
  const ids = new Set();
  const store = seams.queueStore || getWorkerRuntime().queueStore;
  try {
    const queue = store.snapshot(root_dir);
    for (const attempt of Object.values(queue?.attempts || {})) {
      const bead_id = str(/** @type {any} */ (attempt)?.bead_id);
      if (bead_id !== null) {
        ids.add(bead_id);
      }
    }
  } catch {
    // A workspace with no Worker attachment simply has no live rows.
  }
  try {
    for (const entry of node_fs.readdirSync(beadsRootDir(root_dir), {
      withFileTypes: true
    })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        ids.add(entry.name);
      }
    }
  } catch {
    // No record tree yet.
  }
  return [...ids];
}

/**
 * The Bead-level display facts of one workspace, read from the snapshot
 * generation every other list is projected from (ADR 0025). A workspace nobody
 * has subscribed to peeks as `null`, and every bead then renders with its id
 * alone (§3.5).
 *
 * @param {string} root_dir
 * @param {{ peek?: (root_dir: string) => any }} [seams]
 * @returns {Record<string, CompareIssueInput>}
 */
export function compareIssueIndex(root_dir, seams = {}) {
  const peek = seams.peek || peekWorkspaceSnapshot;
  /** @type {Record<string, CompareIssueInput>} */
  const out = {};
  /** @type {any} */
  let snapshot = null;
  try {
    snapshot = peek(root_dir);
  } catch {
    snapshot = null;
  }
  const index = snapshot?.id_index;
  if (!index || typeof index.entries !== 'function') {
    return out;
  }
  for (const [id, issue] of index.entries()) {
    if (typeof id !== 'string' || !isRecord(issue)) {
      continue;
    }
    const metadata = isRecord(issue.metadata) ? issue.metadata : {};
    const impl_review = str(metadata.impl_review);
    out[id] = {
      title: str(issue.title) ?? '',
      issue_type: str(issue.issue_type),
      route: str(metadata.route),
      ...(issue.shared_group?.shared_spec_version === 1
        ? { shared_design: issue.shared_group.plan_path ? 'plan' : '공유 스펙' }
        : {}),
      labels: stringList(issue.labels),
      status: str(issue.status),
      close_reason: str(issue.close_reason),
      impl_review_stats: parseReviewStats('impl', metadata.impl_review_stats),
      impl_review,
      ...(Object.hasOwn(metadata, 'impl_review') &&
      (impl_review === null || impl_review !== metadata.impl_review)
        ? { invalid_impl_review: true }
        : {}),
      impl_review_first: str(metadata[IMPL_REVIEW_FIRST_KEY.key]),
      ...(str(metadata.session_ref)
        ? { session_ref: str(metadata.session_ref) }
        : {}),
      ...(str(metadata.unit_plan)
        ? { unit_plan: str(metadata.unit_plan) }
        : {}),
      ...(str(metadata.exec_receipt)
        ? { exec_receipt: str(metadata.exec_receipt) }
        : {}),
      ...(str(metadata.pr_url) ? { pr_url: str(metadata.pr_url) } : {}),
      ...(str(issue.created_at) ? { created_at: str(issue.created_at) } : {})
    };
  }
  return out;
}

/**
 * The merge-candidate `[verify]` receipts of one workspace, keyed by bead
 * (§3.2). A pure read of the observation cache the PR poller owns — but NOT a
 * pure read of `verify.ok`.
 *
 * The receipt is only evidence about the CURRENT candidate, so this reuses the
 * merge gate's own binding rather than restating it: `repoOpsVerifyReceiptState`
 * refuses a receipt that was produced at a different base than the declaration
 * in force, and the head check below is the same `receipt.head_sha !==
 * pr.head_sha` test `evaluateMergeGate` applies before it will call a receipt a
 * pass. A workspace that declares no `[verify]` (or opted out of that lane)
 * reports nothing at all, which the table reads as 미상.
 *
 * Anything not proven is simply absent: an unbound receipt must not be counted
 * as either a pass or a failure.
 *
 * @param {string} root_dir
 * @param {{ prObservations?: any, queueStore?: any, verifyPolicy?: { declaration_state: 'present'|'absent'|'invalid', base_sha: string|null } }} [seams]
 * @returns {Record<string, { ok: boolean }|null>}
 */
export function compareVerifyReceipts(root_dir, seams = {}) {
  /** @type {Record<string, { ok: boolean }|null>} */
  const out = {};
  /** @type {Record<string, any>} */
  let observed = {};
  try {
    observed = (
      seams.prObservations || getWorkerRuntime().prObservations
    ).snapshot(root_dir);
  } catch {
    return out;
  }
  /** @type {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null }} */
  let policy;
  if (seams.verifyPolicy) {
    policy = seams.verifyPolicy;
  } else {
    /** @type {Record<string, unknown>} */
    let queue = {};
    try {
      queue = (seams.queueStore || getWorkerRuntime().queueStore).snapshot(
        root_dir
      );
    } catch {
      queue = {};
    }
    try {
      policy = effectiveVerifyPolicy(repoOpsDisplayFor(root_dir), queue);
    } catch {
      return out;
    }
  }
  if (policy.declaration_state !== 'present') {
    return out;
  }
  for (const [bead_id, entry] of Object.entries(observed || {})) {
    const state = repoOpsVerifyReceiptState(
      policy,
      isRecord(entry) ? entry.verify : null
    );
    const receipt = isRecord(state.receipt) ? state.receipt : null;
    if (receipt === null || typeof receipt.ok !== 'boolean') {
      continue;
    }
    const head =
      isRecord(entry) && isRecord(entry.pr) ? str(entry.pr.head_sha) : null;
    if (head === null || str(receipt.head_sha) !== head) {
      continue;
    }
    out[bead_id] = { ok: receipt.ok };
  }
  return out;
}

/**
 * Collect the first PR URL found in queue lane order, then completion intents.
 *
 * @param {any} queue
 * @returns {Record<string, string>}
 */
function comparePrUrls(queue) {
  /** @type {Record<string, string>} */
  const out = {};
  try {
    const lanes = [
      queue.queue,
      ...(queue.serial_lanes || []).map(
        (/** @type {any} */ lane) => lane.entries
      ),
      queue.pr_wait,
      queue.done,
      queue.merge_queue
    ];
    for (const lane of lanes) {
      for (const entry of Array.isArray(lane) ? lane : []) {
        const bead_id = str(entry.bead_id);
        const pr_url = str(entry.pr_url);
        if (
          bead_id !== null &&
          pr_url !== null &&
          !Object.hasOwn(out, bead_id)
        ) {
          out[bead_id] = pr_url;
        }
      }
    }
    for (const [bead_id, intent] of Object.entries(
      queue.completion_intents || {}
    )) {
      const pr_url = str(/** @type {any} */ (intent)?.merge_subject?.pr_url);
      if (pr_url !== null && !Object.hasOwn(out, bead_id)) {
        out[bead_id] = pr_url;
      }
    }
  } catch {
    // An unreadable queue does not discard transferred attempt history.
  }
  return out;
}

/**
 * Read every visible workspace into {@link buildCompareModel}'s input shape.
 * The ONLY impure half of this module.
 *
 * @param {{ roots?: string[], queueStore?: any, peek?: (root_dir: string) => any, prObservations?: any, timeline?: (root_dir: string) => { readTimeline: (bead_id: string) => any[] }, onProgress?: () => void }} [seams]
 * @returns {CompareWorkspaceInput[]}
 */
export function collectCompareWorkspaces(seams = {}) {
  const roots = seams.roots || visibleWorkspaceRoots();
  const store = seams.queueStore || getWorkerRuntime().queueStore;
  /** @type {CompareWorkspaceInput[]} */
  const out = [];
  for (const root_dir of roots) {
    /** @type {Array<Record<string, any>>} */
    const attempts = [];
    for (const bead_id of compareBeadIds(root_dir, { queueStore: store })) {
      try {
        // The same union `transferredAttemptsFor` reads: live rows win over the
        // record tree, so a bead mid-flight is never counted twice.
        attempts.push(...store.readAttemptsForBead(root_dir, bead_id));
      } catch {
        // One unreadable bead must not drop the workspace.
      }
    }
    /** @type {Record<string, any[]>} */
    const timeline_events = {};
    try {
      const timeline = seams.timeline
        ? seams.timeline(root_dir)
        : createBeadTimeline({ workspace_root: root_dir });
      for (const bead_id of new Set(
        attempts.map((attempt) => attempt.bead_id)
      )) {
        try {
          timeline_events[bead_id] = timeline
            .readTimeline(bead_id)
            .filter((event) =>
              [
                'needs_human',
                'queue_hold',
                'session_ended',
                'provider_hold',
                'provider_recovered',
                'account_preempt',
                'account_live_preempt'
              ].includes(event.kind)
            );
        } catch {
          // Timeline failures affect human evidence only, never the workspace.
        }
      }
    } catch {
      // A workspace without a readable timeline keeps attempt-local evidence.
    }
    /** @type {Record<string, any>} */
    let pr_observations = {};
    try {
      pr_observations = (
        seams.prObservations ?? getWorkerRuntime().prObservations
      ).snapshot(root_dir);
    } catch {
      // An unattached workspace can still provide local transcript evidence.
    }
    /** @type {Record<string, any>} */
    let queue = {};
    try {
      queue = store.snapshot(root_dir);
    } catch {
      // Archived attempts and independent transcript evidence remain available.
    }
    out.push({
      root_dir,
      name: path.basename(root_dir),
      attempts,
      timeline_events,
      pr_urls: comparePrUrls(queue),
      issues: compareIssueIndex(root_dir, seams),
      pr_observations,
      merge_observations: Object.fromEntries(
        (queue.done || [])
          .filter(
            (/** @type {any} */ row) => str(row.merge_sha) && str(row.pr_url)
          )
          .map((/** @type {any} */ row) => [
            row.bead_id,
            { pr_url: row.pr_url, merge_sha: row.merge_sha }
          ])
      ),
      verify_receipts: compareVerifyReceipts(root_dir, {
        ...seams,
        prObservations: { snapshot: () => pr_observations }
      })
    });
    seams.onProgress?.();
  }
  return out;
}

/**
 * The `compare-snapshot` payload: collect, then project.
 *
 * @param {unknown} filters
 * @param {{ roots?: string[], workspaces?: CompareWorkspaceInput[], queueStore?: any, peek?: (root_dir: string) => any, prObservations?: any, timeline?: (root_dir: string) => { readTimeline: (bead_id: string) => any[] }, presets?: any[], catalog?: ResolvedCatalog|null, warnings?: string[], auditHistoricalReview?: boolean, incompleteRoots?: ReadonlySet<string> }} [seams]
 */
export function compareSnapshot(filters, seams = {}) {
  /** @type {any[]} */
  let presets = [];
  /** @type {string[]} */
  const warnings = [...(seams.warnings ?? [])];
  if (Array.isArray(seams.presets)) {
    presets = seams.presets;
  } else {
    try {
      const snapshot = getWorkerRuntime().execPresetCoordinator.snapshot();
      if (snapshot.read_failed || !Array.isArray(snapshot.presets)) {
        throw new Error('preset_store_unreadable');
      }
      presets = snapshot.presets;
    } catch {
      presets = [];
      warnings.push('preset_store_unreadable');
    }
  }
  /** @type {ResolvedCatalog|null} */
  let catalog = null;
  if (seams.catalog !== undefined) {
    catalog = seams.catalog;
  } else {
    try {
      catalog = /** @type {ResolvedCatalog} */ (runtimeCatalog());
    } catch {
      catalog = null;
    }
  }
  const workspaces = seams.workspaces || collectCompareWorkspaces(seams);
  const input = { workspaces, presets, catalog, filters, warnings };
  const audit = seams.auditHistoricalReview ? new Map() : undefined;
  const model = buildCompareModel({ ...input, review_audit: audit });
  return {
    ...model,
    workspaces: workspaces.map((workspace) => ({
      root_dir: workspace.root_dir,
      name: workspace.name
    })),
    ...(audit
      ? {
          historical_review_audit: compareHistoricalReviewAudit(
            input,
            model,
            audit,
            seams.incompleteRoots
          )
        }
      : {})
  };
}

/** @param {Record<string, any>} group */
function withoutGroupReviewerLabels(group) {
  const copy = { ...group };
  delete copy.reviewers;
  delete copy.version_reviewers;
  if (copy.children) {
    copy.children = copy.children.map(withoutGroupReviewerLabels);
  }
  if (copy.version_groups) {
    copy.version_groups = copy.version_groups.map(withoutGroupReviewerLabels);
  }
  if (copy.effort_groups) {
    copy.effort_groups = copy.effort_groups.map(withoutGroupReviewerLabels);
  }
  return copy;
}

/** @param {ReturnType<typeof buildCompareModel>} model */
function withoutHistoricalReviewerLabels(model) {
  const filter_options = { ...model.filter_options, reviewers: [] };
  return {
    ...model,
    filter_options,
    summary: withoutGroupReviewerLabels(model.summary),
    groups: model.groups.map(withoutGroupReviewerLabels),
    pairs: model.pairs.map(withoutGroupReviewerLabels),
    tasks: model.tasks.map((task) => {
      const copy = { ...task };
      delete copy.reviewer;
      delete copy.reviewer_source;
      return copy;
    })
  };
}

/**
 * Audit the actual response against a second projection of the exact same input.
 *
 * @param {Parameters<typeof buildCompareModel>[0]} input
 * @param {ReturnType<typeof buildCompareModel>} model
 * @param {Map<string, string>} audit
 * @param {ReadonlySet<string>} [incomplete_roots]
 */
function compareHistoricalReviewAudit(input, model, audit, incomplete_roots) {
  const before = buildCompareModel({
    ...input,
    workspaces: input.workspaces.map((workspace) => ({
      ...workspace,
      review_evidence: undefined
    }))
  });
  const scope = new Set(model.tasks.map((task) => task.key));
  return {
    preserved: isDeepStrictEqual(
      withoutHistoricalReviewerLabels(before),
      withoutHistoricalReviewerLabels(model)
    ),
    rows: input.workspaces.flatMap(({ root_dir, review_evidence }) =>
      [...(review_evidence?.keys() ?? [])].map((bead_id) => {
        const key = JSON.stringify([root_dir, bead_id]);
        return {
          key: historicalReviewKey(root_dir, bead_id),
          result: incomplete_roots?.has(root_dir)
            ? 'workspace_snapshot_incomplete'
            : scope.has(key)
              ? audit.get(key)
              : 'task_outside_scope'
        };
      })
    )
  };
}

/**
 * Every session attempt of the tasks one request selects, chosen in the same
 * order the projection uses (§4.1): repo, fold, period on the task's last
 * finish, route. A selected task brings ALL its sessions, the ones outside the
 * period included, so their legs and cost are prepared too.
 *
 * @param {CompareWorkspaceInput} workspace
 * @param {CompareFilters} filters
 * @returns {Array<Record<string, any>>}
 */
function selectedSessions(workspace, filters) {
  if (
    filters.root_dirs.length > 0 &&
    !filters.root_dirs.includes(path.resolve(String(workspace.root_dir || '')))
  ) {
    return [];
  }
  /** @type {Map<string, Array<Record<string, any>>>} */
  const by_bead = new Map();
  for (const attempt of Array.isArray(workspace.attempts)
    ? workspace.attempts
    : []) {
    if (!isSessionAttempt(attempt)) {
      continue;
    }
    const list = by_bead.get(attempt.bead_id) || [];
    list.push(attempt);
    by_bead.set(attempt.bead_id, list);
  }
  /** @type {Array<Record<string, any>>} */
  const out = [];
  for (const [bead_id, attempts] of by_bead) {
    const issue = isRecord(workspace.issues?.[bead_id])
      ? workspace.issues?.[bead_id]
      : null;
    const scope = taskScopeOf(
      attempts.map((attempt) => ({
        attempt_id: String(attempt.attempt_id),
        finished_at: num(attempt.finished_at),
        direct_sha: attempt.direct_sha,
        route: attemptRoute(attempt, issue)
      })),
      issue
    );
    if (taskInScope(workspace.root_dir, scope, filters)) {
      out.push(...attempts);
      out.push(
        ...workspace.attempts.filter(
          (item) =>
            item.bead_id === bead_id &&
            item.status === 'paused' &&
            (item.kind ?? 'implementation') === 'implementation'
        )
      );
    }
  }
  return out;
}

/**
 * Keep the same provider response from becoming usage for distinct tasks.
 *
 * @param {Map<Record<string, any>, Record<string, any>>} prepared
 * @param {Map<Record<string, any>, string>} task_keys
 * @param {CompareWorkspaceInput[]} workspaces
 */
function discardSharedDirectResponses(prepared, task_keys, workspaces) {
  /** @type {Map<string, Set<string>>} */
  const owners = new Map();
  /** @type {Map<string, Record<string, any>[]>} */
  const worker_sessions = new Map();
  /** @param {Record<string, any>} worker */
  const registerWorker = (worker) => {
    const key = JSON.stringify([worker.runner, worker.session_id]);
    const sessions = worker_sessions.get(key) ?? [];
    sessions.push(worker);
    worker_sessions.set(key, sessions);
  };
  for (const workspace of workspaces) {
    for (const original of workspace.attempts) {
      const worker = prepared.get(original) ?? original;
      if (worker.direct_sha || !worker.session_id) {
        continue;
      }
      registerWorker(worker);
      for (const child of Array.isArray(worker.codex_children)
        ? worker.codex_children
        : []) {
        if (child?.thread_id) {
          registerWorker({
            runner: 'codex',
            session_id: child.thread_id,
            usage_segments: child.usage_segments
          });
        }
      }
    }
  }
  for (const [original, attempt] of prepared) {
    if (!attempt.direct_sha) {
      continue;
    }
    const key = task_keys.get(original);
    const segments = [
      ...(attempt.usage_segments ?? []),
      ...(attempt.codex_children ?? []).flatMap(
        (/** @type {any} */ child) => child.usage_segments ?? []
      )
    ];
    for (const segment of segments) {
      const scope = segment.scope_id;
      const tasks = owners.get(scope) ?? new Set();
      if (key) {
        tasks.add(key);
      }
      owners.set(scope, tasks);
    }
  }
  /**
   * @param {string} runner
   * @param {string} session_id
   * @param {Record<string, any>[]} segments
   */
  const uniqueSegments = (runner, session_id, segments) => {
    const workers =
      worker_sessions.get(JSON.stringify([runner, session_id])) ?? [];
    const kept = segments.filter(
      (/** @type {any} */ segment) =>
        (owners.get(segment.scope_id)?.size ?? 0) < 2 &&
        !workers.some((worker) => workerIncludesResponse(worker, segment))
    );
    if (kept.length > 0 && kept.length < segments.length) {
      const segment = kept[0];
      segment.partial = true;
      segment.partial_reasons = [
        ...new Set([...(segment.partial_reasons ?? []), 'usage_missing'])
      ];
    }
    return kept;
  };
  for (const attempt of prepared.values()) {
    if (!attempt.direct_sha) {
      continue;
    }
    attempt.usage_segments = uniqueSegments(
      attempt.runner,
      attempt.session_id,
      attempt.usage_segments ?? []
    );
    for (const child of attempt.codex_children ?? []) {
      const before = child.usage_segments ?? [];
      child.usage_segments = uniqueSegments('codex', child.thread_id, before);
      if (child.usage_segments.length < before.length) {
        child.usage_partial = true;
        child.usage_partial_reasons = [
          ...new Set([...(child.usage_partial_reasons ?? []), 'usage_missing'])
        ];
      }
    }
  }
}

/**
 * @param {Record<string, any>} worker
 * @param {Record<string, any>} segment
 */
function workerIncludesResponse(worker, segment) {
  return (
    Array.isArray(worker.usage_segments) ? worker.usage_segments : []
  ).some((/** @type {any} */ recorded) => {
    if (!isRecord(recorded)) {
      return false;
    }
    if (recorded.scope_id && recorded.scope_id === segment.scope_id) {
      return true;
    }
    if (worker.runner === 'claude' && recorded.turn_id === segment.turn_id) {
      return true;
    }
    return Boolean(
      segment.source_turn_id &&
      recorded.turn_id === segment.source_turn_id &&
      num(segment.observed_at) !== null &&
      num(recorded.observed_from) !== null &&
      num(recorded.observed_through) !== null &&
      segment.observed_at >= recorded.observed_from &&
      segment.observed_at <= recorded.observed_through
    );
  });
}

/**
 * Prepare implementation boundaries, then observe all sessions of selected tasks.
 *
 * @param {unknown} filters - User-selected row restrictions.
 * @param {NonNullable<Parameters<typeof compareSnapshot>[1]> & { onProgress?: () => void, requestSnapshot?: (root_dir: string, cause: string) => Promise<any>, direct?: import('./compare-direct-sessions.js').DirectSources, observations?: ReturnType<typeof import('./session-observation.js').createWorkerSessionObservationStore>, evidencePath?: typeof historicalReviewEvidencePath }} [seams]
 */
export async function prepareCompareSnapshot(filters, seams = {}) {
  const normalized = normalizeCompareFilters(filters);
  const roots =
    seams.roots ?? (seams.workspaces ? [] : visibleWorkspaceRoots());
  const selected_roots = roots.filter(
    (root_dir) =>
      normalized.root_dirs.length === 0 ||
      normalized.root_dirs.includes(path.resolve(root_dir))
  );
  const request = seams.requestSnapshot ?? requestWorkspaceSnapshot;
  const snapshots = new Map(
    await Promise.all(
      selected_roots.map(async (root_dir) => {
        let result;
        try {
          result = await request(root_dir, 'compare');
        } catch {
          return /** @type {const} */ ([root_dir, null]);
        }
        if (result?.ok) {
          seams.onProgress?.();
        }
        return /** @type {const} */ ([root_dir, result]);
      })
    )
  );
  const warnings = [...(seams.warnings ?? [])];
  const incomplete_roots = new Set(
    [...snapshots]
      .filter(([, result]) => !result?.ok || result.stale)
      .map(([root_dir]) => root_dir)
  );
  if (incomplete_roots.size > 0) {
    warnings.push('workspace_snapshot_incomplete');
  }
  const selected_workspaces =
    seams.workspaces ??
    collectCompareWorkspaces({
      ...seams,
      roots: selected_roots,
      peek: (root_dir) =>
        snapshots.get(root_dir)?.snapshot ??
        (seams.peek ?? peekWorkspaceSnapshot)(root_dir)
    });
  const workspaces = (
    seams.workspaces ??
    roots.map(
      (root_dir) =>
        selected_workspaces.find(
          (workspace) => workspace.root_dir === root_dir
        ) ?? { root_dir, name: path.basename(root_dir), attempts: [] }
    )
  ).map((workspace) => ({ ...workspace, attempts: [...workspace.attempts] }));
  const sources = createCompareSources(seams.direct);
  const direct = await prepareDirectIntervals(
    workspaces.filter(
      (workspace) =>
        normalized.root_dirs.length === 0 ||
        normalized.root_dirs.includes(path.resolve(workspace.root_dir))
    ),
    normalized,
    sources
  );
  seams.onProgress?.();
  const observations =
    seams.observations || getWorkerRuntime().workerSessionObservations;
  if (!seams.workspaces) {
    await Promise.all(
      selected_workspaces.map(async ({ root_dir }) => {
        const workspace = workspaces.find((item) => item.root_dir === root_dir);
        if (workspace) {
          await restoreDirectHistory(workspace, direct);
          seams.onProgress?.();
        }
      })
    );
  }
  /** @type {Map<Record<string, any>, Record<string, any>>} */
  const prepared_attempts = new Map();
  /** @type {Map<Record<string, any>, string>} */
  const direct_tasks = new Map();
  await Promise.all(
    workspaces.flatMap((workspace) =>
      selectedSessions(workspace, normalized).map(async (attempt) => {
        const observe = direct.get(attempt);
        if (observe) {
          direct_tasks.set(
            attempt,
            JSON.stringify([workspace.root_dir, attempt.bead_id])
          );
          try {
            const interval = {
              ...attempt,
              ...(await observe())
            };
            prepared_attempts.set(attempt, interval);
            if (
              !seams.workspaces &&
              !incomplete_roots.has(workspace.root_dir) &&
              !attempt.receipt_check?.checks?.units &&
              (!attempt.role_evidence ||
                interval.implementation?.executors?.length >
                  attempt.role_evidence.implementation.executors.length)
            ) {
              await saveDirectHistory(workspace.root_dir, interval);
            }
          } catch {
            // Preserve the verified interval when its optional observation fails.
          }
          seams.onProgress?.();
          return;
        }
        try {
          const historical =
            attempt.observation_checked === true
              ? null
              : await observations.prepareHistorical(
                  workspace.root_dir,
                  attempt,
                  sources
                );
          // A Codex supplement is usable only after this request revalidates it.
          const prepared =
            historical ??
            (attempt.observation_checked !== true && attempt.runner !== 'codex'
              ? observations.get(
                  workspace.root_dir,
                  attempt.attempt_id,
                  attempt
                )
              : null);
          const previous = normalizeModelObservations([
            ...(attempt.model_observations || []),
            ...(prepared?.model_observations || [])
          ]);
          /** @type {Record<string, any>} */
          const candidate = {
            ...attempt,
            ...prepared,
            model_observations: previous
          };
          // Runtime observations and execution receipts belong to the original attempt.
          if (
            attempt.session_id &&
            (!attempt.receipt_check ||
              !attempt.role_evidence?.implementation?.executors?.length)
          ) {
            try {
              candidate.implementation =
                (await observations.prepareImplementation?.(
                  attempt,
                  workspace,
                  sources
                )) ??
                  attempt.role_evidence?.implementation ?? {
                    executors: [],
                    reason: 'link_missing'
                  };
              if (
                !seams.workspaces &&
                attempt.role_evidence?.version === 1 &&
                candidate.implementation.executors?.length
              ) {
                try {
                  const store =
                    seams.queueStore ?? getWorkerRuntime().queueStore;
                  store.retainRoleEvidence?.(
                    workspace.root_dir,
                    attempt,
                    candidate.implementation
                  );
                } catch {
                  if (!warnings.includes('role_recording_failed')) {
                    warnings.push('role_recording_failed');
                  }
                }
              }
            } catch {
              candidate.implementation = {
                executors: [],
                reason: 'read_failure'
              };
            }
            candidate.implementation = implementationOf(candidate);
            if (sources.written.has(attempt)) {
              candidate.receipt_check = sources.written.get(attempt);
            }
          }
          const models =
            (await observations.prepareModels?.(
              workspace.root_dir,
              candidate,
              sources
            )) ?? [];
          if (prepared || candidate.implementation || models.length > 0) {
            prepared_attempts.set(attempt, {
              ...candidate,
              model_observations: normalizeModelObservations([
                ...previous,
                ...models
              ])
            });
          }
        } catch {
          // Keep the existing record when optional observation preparation fails.
        }
        seams.onProgress?.();
      })
    )
  );
  discardSharedDirectResponses(prepared_attempts, direct_tasks, workspaces);
  for (const { root_dir } of selected_workspaces) {
    const warning = directHistoryWarning(root_dir);
    if (warning && !warnings.includes(warning)) {
      warnings.push(warning);
    }
  }
  /** @type {Map<string, ReturnType<typeof readHistoricalReviewEvidence>>} */
  const evidence = new Map();
  const evidencePath = seams.evidencePath ?? historicalReviewEvidencePath;
  for (const { root_dir } of selected_workspaces) {
    if (
      !evidence.has(root_dir) &&
      (normalized.root_dirs.length === 0 ||
        normalized.root_dirs.includes(path.resolve(root_dir)))
    ) {
      evidence.set(
        root_dir,
        readHistoricalReviewEvidence(evidencePath(root_dir))
      );
    }
  }
  const prepared = workspaces.map((workspace) => ({
    ...workspace,
    review_evidence: evidence.get(workspace.root_dir),
    attempts: workspace.attempts.map(
      (attempt) => prepared_attempts.get(attempt) ?? attempt
    )
  }));
  return compareSnapshot(filters, {
    ...seams,
    workspaces: prepared,
    warnings,
    incompleteRoots: incomplete_roots
  });
}
