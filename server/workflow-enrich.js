/**
 * Workflow enrichment for board/detail issue shaping.
 *
 * Given a bd issue (its `metadata` + `status`) and the workspace root, this
 * module parses the spec/impl review receipts, computes `spec_stale`/`impl_stale`
 * booleans via git, and produces a compact `workflow` object consumed by the
 * board card stepper/chips. All git access is fail-quiet: any error, missing
 * sha, or missing path yields `stale=false` (undetermined — never crash, never
 * mark stale spuriously).
 *
 * Stale rules (spec §5):
 *  - spec_review stale  iff `git log <sha>..HEAD -- <spec_id path>` is non-empty
 *    (only spec-doc follow-up commits cause stale; unrelated commits don't).
 *  - impl_review stale  iff the receipt sha is NOT an ancestor of the Bead's own
 *    branch tip ({@link implFreshness}) — the impl gate is issued on a worktree
 *    branch tip that squash-merge keeps out of base history, so a HEAD
 *    comparison is permanently true and cannot be used.
 * A `skipped@` receipt is NOT exempt from either probe: the contract defines a
 * refresh procedure for skip-origin receipts, so skip can go stale too.
 *
 * Receipt format: `<reviewer>@<40hexsha>` or `skipped@<40hexsha>`.
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { debug } from './logging.js';
import { resolveRealpathWithinDocs } from './path-safety.js';
import { resolveSpecEvidence, resolveSpecId } from './spec-id.js';
import { judgeQuickFixHandoff } from './worker/quick-fix-handoff.js';
import { reviewSelections } from './worker/review-selection.js';

const log = debug('workflow-enrich');
const execFileAsync = promisify(execFile);

/** `<reviewer>@<sha>` — reviewer is a token, sha is 7-40 hex chars. */
const RECEIPT_RE = /^([A-Za-z0-9_.:-]+)@([0-9a-fA-F]{7,40})$/;

/** Legacy plan approval receipt stored in `plan_review`. */
const PLAN_RECEIPT_RE = /^(user|triage|codex)@([0-9a-fA-F]{40})$/;

/** New plan draft review evidence, bound to exact draft bytes. */
const PLAN_REVIEW_RECEIPT_RE =
  /^(codex|astra|opus|fable|neon|self|skipped)@([0-9a-fA-F]{12})$/;

/** New native Plan Mode approval, bound to the saved plan commit. */
const PLAN_APPROVAL_RECEIPT_RE = /^(user)@([0-9a-fA-F]{40})$/;
const EXEC_RECEIPT_RE = /^(delegated|main):([^@\n]+)@([0-9a-fA-F]{40})$/;

/**
 * `<step>_review_stats` — `r<round>:b<blocking>/m<minor>:<verdict>@<anchor>`.
 * The anchor width is checked per step by {@link parseReviewStats}, not here.
 */
const REVIEW_STATS_RE =
  /^r([0-9]+):b([0-9]+)\/m([0-9]+):(APPROVE|REVISE)@([0-9a-fA-F]+)$/;

/**
 * The three review-stats metadata keys and the anchor width each one binds to,
 * copied here as a code-level field registry (ADR 0012). dotfiles
 * `docs/contracts/workflow-state.yaml` OWNS the keys and their format; beads-ui
 * only consumes them, so a step missing from this map is not read at all and no
 * key outside it is ever treated as review evidence.
 *
 * `spec` and `impl` bind to the 40hex commit sha their receipt binds to. `plan`
 * binds to EITHER width: the historical 12hex digest of the draft bytes, or the
 * 40hex commit of the published document the new D7 review record pairs with.
 *
 * @type {Readonly<Record<string, { key: string, anchor_lengths: readonly number[] }>>}
 */
export const REVIEW_STATS_KEYS = Object.freeze({
  spec: Object.freeze({
    key: 'spec_review_stats',
    anchor_lengths: Object.freeze([40])
  }),
  impl: Object.freeze({
    key: 'impl_review_stats',
    anchor_lengths: Object.freeze([40])
  }),
  plan: Object.freeze({
    key: 'plan_review_stats',
    anchor_lengths: Object.freeze([12, 40])
  })
});

/**
 * The first implementation review round record, copied here as a code-level
 * field registry like {@link REVIEW_STATS_KEYS} (ADR UI-jlov). dotfiles
 * `docs/contracts/workflow-state.yaml` `consumer_surface.metadata` OWNS the key
 * and its format; `format` is that contract string verbatim so the
 * cross-runtime test can compare it, and {@link parseImplReviewFirst} is the
 * only reader of the value.
 */
export const IMPL_REVIEW_FIRST_KEY = Object.freeze({
  key: 'impl_review_first',
  format:
    '<reviewer>:b<blocking>/m<minor>[:c<met>/p<partial>/x<missing>]:<APPROVE|REVISE>@<full-40-hex-sha>'
});

/**
 * `<reviewer>:b<n>/m<n>[:c<n>/p<n>/x<n>]:<APPROVE|REVISE>@<40hex>`. The reviewer
 * token class is the dotfiles writer guard's (`bd_write_guard.py`
 * `REVIEW_FIRST_RE`), `:` and `+` included; backtracking still binds the
 * counts to the last `:b<n>/m<n>` before the verdict, as the guard does.
 */
const IMPL_REVIEW_FIRST_RE =
  /^([A-Za-z0-9_.:+-]+):b([0-9]+)\/m([0-9]+)(?::c([0-9]+)\/p([0-9]+)\/x([0-9]+))?:(APPROVE|REVISE)@([0-9a-fA-F]{40})$/;

/**
 * @typedef {Object} ImplReviewFirst
 * @property {string} reviewer - Reviewer token exactly as written (`codex`, `self`, …).
 * @property {number} blocking - Blocking points the first round raised.
 * @property {number} minor - Minor points the first round raised.
 * @property {{ met: number, partial: number, missing: number }|null} coverage -
 * The spec coverage tally, or `null` when the record carries none.
 * @property {'APPROVE'|'REVISE'} verdict - The first round's verdict.
 * @property {string} anchor - The 40hex sha the record binds to.
 */

/**
 * Parse an `impl_review_first` value. Display only: a malformed or absent
 * value yields `null` (fail-quiet) and never throws.
 *
 * @param {unknown} value
 * @returns {ImplReviewFirst | null}
 */
export function parseImplReviewFirst(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = IMPL_REVIEW_FIRST_RE.exec(value.trim());
  if (!match) {
    return null;
  }
  return {
    reviewer: match[1],
    blocking: Number(match[2]),
    minor: Number(match[3]),
    coverage:
      match[4] === undefined
        ? null
        : {
            met: Number(match[4]),
            partial: Number(match[5]),
            missing: Number(match[6])
          },
    verdict: /** @type {'APPROVE'|'REVISE'} */ (match[7]),
    anchor: match[8]
  };
}

const IMPL_ENTRY_RE = /^(user)@([0-9a-fA-F]{40})$/;

/**
 * The contract's RETIRED resolver self-review receipt, written into
 * `impl_review` when a queue-owned conflict-resolution session re-vouched for
 * the head it pushed (`resolver-self:<attempt>:<prior-head>@<result-head>`).
 * Nothing writes this form any more (UI-d7fy §3.6) — a resolution commit is
 * judged by the same ancestry rule as any other. It stays a HISTORICAL READ,
 * exactly like `carry:`: display must be able to tell an old receipt of this
 * shape apart from an ordinary `<reviewer>@<sha>` one, which {@link RECEIPT_RE}
 * would otherwise swallow whole into its reviewer token.
 */
const RESOLVER_RECEIPT_RE =
  /^resolver-self:([A-Za-z0-9][A-Za-z0-9._-]*):([0-9a-f]{40})@([0-9a-f]{40})$/i;

/**
 * Effort tokens a delegated `exec_receipt` may carry as its last `:` segment
 * (`docs/contracts/workflow.md` exec_receipt format, whose vocabulary is the
 * union of `docs/contracts/harness.yaml` `implementation.effort_catalog` plus
 * the fixed `default` token for a dispatch that pinned no effort). beads-ui
 * consumes that enumeration rather than inferring it: only an exact match is
 * read as effort, so a historical `delegated:<model>@<sha>` receipt and any
 * model token keep their whole prefix as the actor.
 *
 * Exported so the Worker's receipt-check reuses this exact enumeration rather
 * than restating it: a second effort table would be the seam where a valid
 * `delegated:<model>:<effort>@<sha>` receipt starts reading as malformed.
 *
 * @type {Set<string>}
 */
export const DELEGATED_EFFORT_TOKENS = new Set([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'default'
]);

/**
 * Reviewer tokens the workflow contract enumerates as review evidence
 * (`docs/contracts/workflow.md` `## Review gates` Receipts, "Consumer glyph
 * classification"). beads-ui consumes that enumeration rather
 * than inferring it: a token outside this set and outside `skipped` earns no
 * glyph at all (fail-quiet), so `user@` and typos never pose as review evidence.
 *
 * @type {Set<string>}
 */
const REVIEW_REVIEWER_TOKENS = new Set([
  'codex',
  'astra',
  'opus',
  'fable',
  'neon',
  'self',
  'triage'
]);

/**
 * Cache of `git log` staleness probes keyed by `<head>\0<sha>\0<path>`.
 * Keyed on HEAD so an advancing HEAD naturally invalidates prior results and
 * repeated cards in one render never re-shell for the same (sha, path).
 *
 * @type {Map<string, boolean>}
 */
const stale_cache = new Map();
const STALE_CACHE_CAP = 5000;
/** @type {Map<string, boolean>} */
const ancestry_cache = new Map();
/** @type {Map<string, boolean>} */
const commit_cache = new Map();
/** @type {Map<string, Promise<boolean | null>>} */
const stale_in_flight = new Map();
/** @type {Map<string, Promise<boolean | null>>} */
const ancestry_in_flight = new Map();
/** @type {Map<string, Promise<boolean | null>>} */
const commit_in_flight = new Map();
/** @type {Map<string, { generation: number, promise: Promise<WorkflowProbeContext> }>} */
const generation_contexts = new Map();
const PROBE_CONCURRENCY = 8;
let active_probes = 0;
/** @type {Array<() => void>} */
const probe_waiters = [];

/**
 * @typedef {Object} WorkflowProbeContext
 * @property {string | null} head
 * @property {Map<string, string>} branch_tips
 * @property {Set<string>} dirty_paths
 * @property {Set<string>} checked_paths
 * @property {Set<string>} undetermined
 * @property {import('./worker/quick-fix-handoff.js').PredecessorResolver} [predecessors]
 * Optional (false: absent at a call site with no snapshot). Present only
 * where a workspace snapshot's `id_index`/`blocks_out` are available
 * (ADR 0025); `judgeQuickFixHandoff` skips the predecessor check without it.
 */

/**
 * @typedef {Object} ParsedReceipt
 * @property {string} reviewer - Reviewer token (e.g. `codex`, `opus`, `skipped`).
 * @property {string} sha - Commit sha the receipt was issued against.
 * @property {boolean} is_skip - True when the receipt is a skip (`skipped@...`).
 */

/**
 * Parse a review-receipt string into its parts.
 *
 * @param {unknown} value
 * @returns {ParsedReceipt | null}
 */
export function parseReceipt(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const m = RECEIPT_RE.exec(value.trim());
  if (!m) {
    return null;
  }
  const reviewer = m[1];
  return { reviewer, sha: m[2], is_skip: reviewer === 'skipped' };
}

/**
 * @typedef {Object} ReviewStats
 * @property {number} round - Rounds counted in this lineage until the verdict.
 * @property {number} blocking - Blocking points raised in the last round.
 * @property {number} minor - Minor points raised in the last round.
 * @property {'APPROVE'|'REVISE'} verdict - The last round's verdict.
 * @property {string} anchor - The value the stats bind to, exactly as written.
 */

/**
 * Parse a `<step>_review_stats` value into its parts.
 *
 * The allowed anchor lengths are what the step decides
 * ({@link REVIEW_STATS_KEYS}). A value carrying another width is rejected
 * rather than shown,
 * because a stats line that survived a step mixup would point display at an
 * anchor no receipt on this issue ever used.
 *
 * Display only: no freshness probe runs here and the anchor is never compared
 * against a tip. Absent or malformed input yields `null` (fail-quiet).
 *
 * @param {'spec'|'impl'|'plan'} step
 * @param {unknown} value
 * @returns {ReviewStats | null}
 */
export function parseReviewStats(step, value) {
  const entry = REVIEW_STATS_KEYS[step];
  if (!entry || typeof value !== 'string') {
    return null;
  }
  const match = REVIEW_STATS_RE.exec(value.trim());
  if (!match) {
    return null;
  }
  if (!entry.anchor_lengths.includes(match[5].length)) {
    return null;
  }
  return {
    round: Number(match[1]),
    blocking: Number(match[2]),
    minor: Number(match[3]),
    verdict: /** @type {'APPROVE'|'REVISE'} */ (match[4]),
    anchor: match[5]
  };
}

/**
 * Project the three review-stats keys for one issue's metadata. Every step is
 * present as a key so a consumer reads `null` rather than `undefined` for a
 * review that never ran.
 *
 * @param {Record<string, any>} md
 * @returns {{ spec: ReviewStats|null, impl: ReviewStats|null, plan: ReviewStats|null }}
 */
function reviewStats(md) {
  return {
    spec: parseReviewStats('spec', md[REVIEW_STATS_KEYS.spec.key]),
    impl: parseReviewStats('impl', md[REVIEW_STATS_KEYS.impl.key]),
    plan: parseReviewStats('plan', md[REVIEW_STATS_KEYS.plan.key])
  };
}

/**
 * Parse execution provenance for display only. Malformed or absent metadata is
 * omitted and never participates in workflow gating.
 *
 * A delegated receipt splits its resolved effort off the actor when the last
 * `:` segment is an exact effort token; `main:` receipts are left whole because
 * the contract keeps that series free of an effort segment and its reason text
 * is prose.
 *
 * @param {unknown} value
 * @returns {{ kind: string, actor: string, effort: string|null, sha: string }|null}
 */
export function parseExecReceipt(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = EXEC_RECEIPT_RE.exec(value.trim());
  if (!match) {
    return null;
  }
  const kind = match[1];
  const prefix = match[2];
  const cut = kind === 'delegated' ? prefix.lastIndexOf(':') : -1;
  const tail = cut === -1 ? '' : prefix.slice(cut + 1);
  const has_effort = cut > 0 && DELEGATED_EFFORT_TOKENS.has(tail);
  return {
    kind,
    actor: has_effort ? prefix.slice(0, cut) : prefix,
    effort: has_effort ? tail : null,
    sha: match[3].toLowerCase()
  };
}

/**
 * Validate immutable Worker creation provenance for display.
 *
 * @param {unknown} value
 * @param {unknown} issue_id
 * @returns {string|null}
 */
export function parseWorkerCreatedFrom(value, issue_id) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    [...value].some((char) => {
      const code = char.charCodeAt(0);
      return code <= 31 || (code >= 127 && code <= 159);
    }) ||
    value === issue_id
  ) {
    return null;
  }
  return value;
}

/**
 * One unit of a plan issue's execution enumeration (`P<a>:<kind>`), with the
 * reason `planned_execution_reason` gives for it (`null` for a delegated unit).
 *
 * @typedef {Object} PlannedExecutionUnit
 * @property {string} unit
 * @property {'delegated'|'main'} kind
 * @property {string | null} reason
 */

/**
 * The normalized `planned_execution`: the scalar form (`delegated`, or `main`
 * with its reason) or, when a plan issue's units disagree, the unit enumeration
 * `P<a>:delegated; P<b>:main` carried as `units`.
 *
 * @typedef {{ kind: 'delegated'|'main', reason: string | null } | { units: PlannedExecutionUnit[] }} PlannedExecution
 */

/**
 * @typedef {Object} ExecReceipt
 * @property {string} kind
 * @property {string} actor
 * @property {string | null} effort
 * @property {string} sha
 */

/**
 * @typedef {Object} ResolverReceipt
 * @property {string} attempt - The resolution attempt id that wrote it.
 * @property {string} prior_sha - Head the carried approval was bound to.
 * @property {string} sha - Head the resolution produced and self-reviewed.
 */

/** One `P<a>:<delegated|main>` item of the `planned_execution` enumeration. */
const PLANNED_UNIT_RE = /^(P\d+):(delegated|main)$/;
/** One `P<b>:<reason>` item of the `planned_execution_reason` enumeration. */
const PLANNED_UNIT_REASON_RE = /^(P\d+):([\s\S]*)$/;

/**
 * Parse the `planned_execution` unit enumeration `P<a>:<kind>[; P<b>:<kind>...]`.
 * Returns null for a scalar value and for anything malformed — an empty item, a
 * kind outside `delegated|main`, or a repeated unit — so a caller that must
 * tell the two apart tests the scalar forms first.
 *
 * Shared with the receipt check, which reads each unit's planned kind from here
 * rather than from a second copy of the format.
 *
 * @param {unknown} value
 * @returns {Array<{ unit: string, kind: 'delegated'|'main' }> | null}
 */
export function parsePlannedExecutionUnits(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) {
    return null;
  }
  /** @type {Array<{ unit: string, kind: 'delegated'|'main' }>} */
  const units = [];
  for (const part of value.split(';')) {
    const match = PLANNED_UNIT_RE.exec(part.trim());
    if (!match || units.some((entry) => entry.unit === match[1])) {
      return null;
    }
    units.push({
      unit: match[1],
      kind: /** @type {'delegated'|'main'} */ (match[2])
    });
  }
  return units;
}

/**
 * Parse `planned_execution_reason=P<b>:<reason>[; P<b>:<reason>...]` into a
 * unit-to-reason map. A `;` only separates items before a `P<n>:` boundary, so
 * a reason may itself contain one. Null when any item has no unit, an empty
 * reason, or a unit that repeats.
 *
 * @param {string} value
 * @returns {Map<string, string> | null}
 */
function parsePlannedUnitReasons(value) {
  /** @type {Map<string, string>} */
  const reasons = new Map();
  for (const part of value.split(/;\s*(?=P\d+:)/)) {
    const match = PLANNED_UNIT_REASON_RE.exec(part.trim());
    if (!match || match[2].trim().length === 0 || reasons.has(match[1])) {
      return null;
    }
    reasons.set(match[1], match[2].trim());
  }
  return reasons;
}

/**
 * Parse approved-plan execution ownership for display only. The two metadata
 * fields form one value, so any invalid combination omits the whole display.
 *
 * The scalar forms (`delegated`, or `main` with a reason) keep their result.
 * An enumeration `P<a>:<kind>; ...` becomes `{ units }`, each `main` unit
 * carrying the reason `planned_execution_reason` gives it; a main unit without
 * one, a reason for a unit that is not main, or any malformed piece is `null`.
 *
 * @param {unknown} kind_value
 * @param {unknown} reason_value
 * @returns {PlannedExecution | null}
 */
export function parsePlannedExecution(kind_value, reason_value) {
  if (kind_value === 'delegated') {
    return reason_value === undefined
      ? { kind: 'delegated', reason: null }
      : null;
  }
  if (kind_value === 'main') {
    if (typeof reason_value !== 'string') {
      return null;
    }
    if (reason_value.trim().length === 0 || /[\r\n]/.test(reason_value)) {
      return null;
    }
    return { kind: 'main', reason: reason_value };
  }
  const planned = parsePlannedExecutionUnits(kind_value);
  if (planned === null) {
    return null;
  }
  const main_units = planned.filter((entry) => entry.kind === 'main');
  if (main_units.length === 0) {
    return reason_value === undefined
      ? { units: planned.map((entry) => ({ ...entry, reason: null })) }
      : null;
  }
  if (typeof reason_value !== 'string' || /[\r\n]/.test(reason_value)) {
    return null;
  }
  const reasons = parsePlannedUnitReasons(reason_value);
  if (
    reasons === null ||
    reasons.size !== main_units.length ||
    main_units.some((entry) => !reasons.has(entry.unit))
  ) {
    return null;
  }
  return {
    units: planned.map((entry) => ({
      ...entry,
      reason: entry.kind === 'main' ? (reasons.get(entry.unit) ?? null) : null
    }))
  };
}

/** @param {unknown} value */
export function parseImplEntry(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = IMPL_ENTRY_RE.exec(value.trim());
  return match ? { actor: match[1], sha: match[2].toLowerCase() } : null;
}

/**
 * Parse a resolver self-review receipt for display. Anything else — absent
 * metadata, an ordinary receipt, a malformed resolver form — is `null`, so the
 * chip appears only on a head a resolution session actually produced.
 *
 * @param {unknown} value
 * @returns {{ attempt: string, prior_sha: string, sha: string } | null}
 */
export function parseResolverReceipt(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = RESOLVER_RECEIPT_RE.exec(value.trim());
  if (!match) {
    return null;
  }
  return {
    attempt: match[1],
    prior_sha: match[2].toLowerCase(),
    sha: match[3].toLowerCase()
  };
}

/**
 * Strict plan-receipt validation (spec §5.3). The general {@link parseReceipt}
 * accepts any reviewer token and a 7-40 hex sha, so it would let `codex@<short>`
 * earn authorization. A plan approval is valid ONLY when the reviewer is exactly
 * `user`/`triage`/`codex` AND the sha is exactly 40 hex — plan has no skip path,
 * so `skipped@...`, any other reviewer, a short sha, and a parse failure are all
 * invalid.
 *
 * @param {unknown} value
 * @returns {ParsedReceipt | null}
 */
export function parsePlanReceipt(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const m = PLAN_RECEIPT_RE.exec(value.trim());
  return m ? { reviewer: m[1], sha: m[2], is_skip: false } : null;
}

/**
 * Parse the new plan draft-review receipt.
 *
 * @param {unknown} value
 * @returns {ParsedReceipt | null}
 */
export function parsePlanReviewReceipt(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const m = PLAN_REVIEW_RECEIPT_RE.exec(value.trim());
  if (!m) {
    return null;
  }
  return { reviewer: m[1], sha: m[2], is_skip: m[1] === 'skipped' };
}

/**
 * The PUBLISHED plan review record (dotfiles D7): `plan_review=<reviewer>@40hex`
 * paired with `plan_review_stats` at the SAME anchor. The reviewer set is the
 * canonical one `PLAN_REVIEW_RECEIPT_RE` already carries — the 40hex pair
 * discriminates the record, it does not narrow who may review.
 */
const PLAN_REVIEW_COMMIT_RECEIPT_RE =
  /^(codex|astra|opus|fable|neon|self|skipped)@([0-9a-fA-F]{40})$/;

/**
 * Classify `plan_review` against the D7 discrimination rule.
 *
 * `review` means the new published pair is complete and is a REVIEW — never an
 * approval, so a fast_track `codex@40hex` pair can no longer be read as the
 * legacy user-approval form. `incomplete` means the 40hex review and the 40hex
 * stats disagree about the anchor: that record is shown as unfinished rather
 * than falling back to the legacy approval reading. `none` leaves the legacy
 * `user|triage|codex@40hex` approval and reviewer@12hex review paths available.
 *
 * @param {Record<string, any>} md
 * @returns {{ kind: 'none'|'review'|'incomplete', receipt: ParsedReceipt|null }}
 */
export function classifyPlanReviewRecord(md) {
  const raw = typeof md.plan_review === 'string' ? md.plan_review.trim() : '';
  const match = PLAN_REVIEW_COMMIT_RECEIPT_RE.exec(raw);
  if (!match) {
    return { kind: 'none', receipt: null };
  }
  const stats = parseReviewStats('plan', md.plan_review_stats);
  if (!stats || stats.anchor.length !== 40) {
    return { kind: 'none', receipt: null };
  }
  /** @type {ParsedReceipt} */
  const receipt = {
    reviewer: match[1],
    sha: match[2],
    is_skip: match[1] === 'skipped'
  };
  return stats.anchor.toLowerCase() === match[2].toLowerCase()
    ? { kind: 'review', receipt }
    : { kind: 'incomplete', receipt };
}

/**
 * Parse the new native plan-approval receipt.
 *
 * @param {unknown} value
 * @returns {ParsedReceipt | null}
 */
export function parsePlanApprovalReceipt(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const m = PLAN_APPROVAL_RECEIPT_RE.exec(value.trim());
  return m ? { reviewer: m[1], sha: m[2], is_skip: false } : null;
}

/**
 * Map a parsed receipt to its card glyph (spec §2), following the contract's
 * split exactly: enumerated reviewer tokens are review evidence (`✓`), only
 * `skipped@` is authority without review (`⊘`), and anything else — absent
 * receipt, `user@`, a typo — gets no glyph. Stage-agnostic by construction; the
 * caller decides which receipts are valid enough to classify at all.
 *
 * @param {ParsedReceipt | null | undefined} receipt
 * @returns {'review' | 'skip' | null}
 */
export function classifyGlyph(receipt) {
  if (!receipt || typeof receipt.reviewer !== 'string') {
    return null;
  }
  if (receipt.is_skip) {
    return 'skip';
  }
  return REVIEW_REVIEWER_TOKENS.has(receipt.reviewer) ? 'review' : null;
}

/**
 * Warm immutable workflow facts asynchronously for one snapshot projection.
 *
 * @param {Array<{ id?: string, status?: string, spec_id?: unknown, metadata?: Record<string, any> }>} items
 * @param {string | undefined | null} workspace_root
 * @param {{ generation: number, all: Array<{ id?: string, status?: string, spec_id?: unknown, metadata?: Record<string, any> }>, id_index?: Map<string, any>, blocks_out?: Map<string, string[]> }} generation
 * @returns {Promise<WorkflowProbeContext | null>}
 */
export async function warmWorkflowProbes(items, workspace_root, generation) {
  if (!workspace_root) {
    return null;
  }
  const context = await generationProbeContext(workspace_root, generation);
  attachPredecessorResolver(context, generation);
  if (!context.head) {
    return context;
  }
  const captured_head = context.head;

  /** @type {Set<string>} */
  const cursor_candidates = new Set();
  for (const issue of items) {
    if (!staleProbesApply(String(issue.status || 'open'))) {
      continue;
    }
    const md = issue.metadata || {};
    if (Object.hasOwn(md, 'shared_spec')) {
      continue;
    }
    const cursor = validCursor(md.last_checked_sha);
    if (cursor === null) {
      continue;
    }
    const spec_receipt = parseReceipt(md.spec_review);
    const plan_receipt = planApprovalReceipt(md);
    if (spec_receipt && resolveSpecId(issue).path.length > 0) {
      cursor_candidates.add(cursor);
    }
    if (plan_receipt && nonEmptyPath(md.plan_path) !== null) {
      cursor_candidates.add(cursor);
    }
  }

  await Promise.all(
    [...cursor_candidates].map((sha) =>
      warmCommitExistence(workspace_root, sha, context)
    )
  );
  await Promise.all(
    [...cursor_candidates]
      .filter((sha) => commit_cache.has(commitCacheKey(workspace_root, sha)))
      .map((sha) => warmAncestry(workspace_root, sha, captured_head, context))
  );

  /** @type {Array<Promise<boolean | null>>} */
  const probes = [];
  for (const issue of items) {
    if (!staleProbesApply(String(issue.status || 'open'))) {
      continue;
    }
    const md = issue.metadata || {};
    const spec_receipt = parseReceipt(md.spec_review);
    const spec_path = resolveSpecId(issue).path;
    const selected_spec = reviewSpecAnchor(md);
    if (selected_spec && spec_path && !Object.hasOwn(md, 'shared_spec')) {
      probes.push(
        warmPathChange(
          workspace_root,
          captured_head,
          selected_spec,
          spec_path,
          context
        )
      );
    }
    if (
      !Object.hasOwn(md, 'shared_spec') &&
      spec_receipt &&
      spec_path.length > 0
    ) {
      const anchor = cachedFreshnessAnchor(
        workspace_root,
        captured_head,
        md.last_checked_sha,
        spec_receipt.sha
      );
      probes.push(
        warmPathChange(
          workspace_root,
          captured_head,
          anchor,
          spec_path,
          context
        )
      );
    }

    const impl_receipt = parseReceipt(md.impl_review);
    const bead_id = nonEmptyPath(issue.id);
    if (impl_receipt && bead_id !== null) {
      const tip = context.branch_tips.get(bead_id);
      if (tip && !sameCommit(impl_receipt.sha, tip)) {
        probes.push(
          warmAncestry(workspace_root, impl_receipt.sha, tip, context)
        );
      }
    }

    const plan_receipt = planApprovalReceipt(md);
    const plan_path = nonEmptyPath(md.plan_path);
    if (
      !Object.hasOwn(md, 'shared_spec') &&
      plan_receipt &&
      plan_path !== null
    ) {
      const anchor = cachedFreshnessAnchor(
        workspace_root,
        captured_head,
        md.last_checked_sha,
        plan_receipt.sha
      );
      probes.push(
        warmPathChange(
          workspace_root,
          captured_head,
          anchor,
          plan_path,
          context
        )
      );
    }
  }
  await Promise.all(probes);
  return context;
}

/**
 * Attach a `predecessors` resolver to the shared probe context when the
 * generation carries a snapshot's `id_index`/`blocks_out` (ADR 0025). false:
 * a call site with no snapshot (e.g. the raw list path) never gets this
 * field, and `judgeQuickFixHandoff` treats its absence as skip-the-check.
 *
 * @param {WorkflowProbeContext} context
 * @param {{ id_index?: Map<string, any>, blocks_out?: Map<string, string[]> }} generation
 */
function attachPredecessorResolver(context, generation) {
  const id_index = generation?.id_index;
  const blocks_out = generation?.blocks_out;
  if (!(id_index instanceof Map) || !(blocks_out instanceof Map)) {
    return;
  }
  context.predecessors = {
    blocksOf(bead_id) {
      return id_index.has(bead_id) ? blocks_out.get(bead_id) || [] : null;
    }
  };
}

/**
 * Share mutable git facts across every projection joining one generation.
 *
 * @param {string} workspace_root
 * @param {{ generation: number, all: Array<{ status?: string, metadata?: Record<string, any> }> }} generation
 * @returns {Promise<WorkflowProbeContext>}
 */
function generationProbeContext(workspace_root, generation) {
  const current = generation_contexts.get(workspace_root);
  if (current && current.generation === generation.generation) {
    return current.promise;
  }
  const promise = createGenerationProbeContext(workspace_root, generation.all);
  generation_contexts.set(workspace_root, {
    generation: generation.generation,
    promise
  });
  return promise;
}

/**
 * Capture mutable workflow facts for a snapshot generation.
 *
 * @param {string} workspace_root
 * @param {Array<{ status?: string, metadata?: Record<string, any> }>} all
 * @returns {Promise<WorkflowProbeContext>}
 */
async function createGenerationProbeContext(workspace_root, all) {
  /** @type {Set<string>} */
  const checked_paths = new Set();
  for (const issue of all) {
    const status = String(issue.status || 'open');
    const md = issue.metadata || {};
    const plan_path = nonEmptyPath(md.plan_path);
    if (
      staleProbesApply(status) &&
      deriveRoute(md) === 'full_plan' &&
      plan_path !== null
    ) {
      checked_paths.add(plan_path);
    }
  }
  const paths = [...checked_paths];
  const [head_out, refs_out, status_out] = await Promise.all([
    runGitAsync(workspace_root, ['rev-parse', 'HEAD']),
    runGitAsync(workspace_root, [
      'for-each-ref',
      '--format=%(objectname) %(refname:short)',
      'refs/heads/'
    ]),
    paths.length > 0
      ? runGitAsync(workspace_root, ['status', '--porcelain', '--', ...paths])
      : Promise.resolve('')
  ]);
  const completed_paths = status_out === null ? new Set() : checked_paths;
  return {
    head: head_out ? head_out.trim() : null,
    branch_tips: parseBranchTips(refs_out),
    dirty_paths: parseDirtyPaths(status_out, completed_paths),
    checked_paths: completed_paths,
    undetermined: new Set()
  };
}

/**
 * Parse the complete local branch listing captured for a generation.
 *
 * @param {string | null} output
 * @returns {Map<string, string>}
 */
function parseBranchTips(output) {
  /** @type {Map<string, string>} */
  const tips = new Map();
  if (output === null) {
    return tips;
  }
  for (const line of output.split('\n')) {
    const match = /^([0-9a-fA-F]{40}) (.+)$/.exec(line.trim());
    if (match) {
      tips.set(match[2], match[1].toLowerCase());
    }
  }
  return tips;
}

/**
 * Match porcelain paths back to the exact plan paths included in one batch.
 *
 * @param {string | null} output
 * @param {Set<string>} checked_paths
 * @returns {Set<string>}
 */
function parseDirtyPaths(output, checked_paths) {
  /** @type {Set<string>} */
  const dirty_paths = new Set();
  if (output === null) {
    return dirty_paths;
  }
  const changed = output
    .split('\n')
    .filter((line) => line.length >= 4)
    .map((line) => line.slice(3));
  for (const path of checked_paths) {
    if (
      changed.some((entry) => entry === path || entry.endsWith(` -> ${path}`))
    ) {
      dirty_paths.add(path);
    }
  }
  return dirty_paths;
}

/**
 * Run a promisified git command and return stdout without throwing.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string | null>}
 */
async function runGitAsync(cwd, args) {
  try {
    const result = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true
    });
    return typeof result === 'string' ? result : result.stdout;
  } catch (err) {
    log('async git %o failed in %s: %o', args, cwd, err);
    return null;
  }
}

/**
 * Read an async git predicate's definitive exit code.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<number | null>}
 */
async function runGitStatusAsync(cwd, args) {
  try {
    await execFileAsync('git', args, { cwd, windowsHide: true });
    return 0;
  } catch (err) {
    const code =
      err && typeof err === 'object'
        ? /** @type {{ code?: unknown }} */ (err).code
        : null;
    return typeof code === 'number' ? code : null;
  }
}

/**
 * Run one probe under the module-wide concurrency cap.
 *
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
async function withProbeSlot(task) {
  if (active_probes >= PROBE_CONCURRENCY) {
    await new Promise((resolve) => {
      probe_waiters.push(() => resolve(undefined));
    });
  } else {
    active_probes += 1;
  }
  try {
    return await task();
  } finally {
    const next = probe_waiters.shift();
    if (next) {
      next();
    } else {
      active_probes -= 1;
    }
  }
}

/**
 * Warm one path-change cache entry.
 *
 * @param {string} workspace_root
 * @param {string} head
 * @param {string} sha
 * @param {string} path
 * @param {WorkflowProbeContext} probes
 * @returns {Promise<boolean | null>}
 */
function warmPathChange(workspace_root, head, sha, path, probes) {
  const key = staleCacheKey(head, sha, path);
  return warmCachedProbe(
    stale_cache,
    stale_in_flight,
    key,
    probeMarker('path', key),
    probes,
    async () => {
      const out = await runGitAsync(workspace_root, [
        'log',
        `${sha}..${head}`,
        '--',
        path
      ]);
      return out === null ? null : out.trim().length > 0;
    }
  );
}

/**
 * Warm one ancestry cache entry.
 *
 * @param {string} workspace_root
 * @param {string} ancestor
 * @param {string} descendant
 * @param {WorkflowProbeContext} probes
 * @returns {Promise<boolean | null>}
 */
function warmAncestry(workspace_root, ancestor, descendant, probes) {
  const key = ancestryCacheKey(workspace_root, ancestor, descendant);
  return warmCachedProbe(
    ancestry_cache,
    ancestry_in_flight,
    key,
    probeMarker('ancestry', key),
    probes,
    async () => {
      const code = await runGitStatusAsync(workspace_root, [
        'merge-base',
        '--is-ancestor',
        ancestor,
        descendant
      ]);
      return code === 0 ? true : code === 1 ? false : null;
    }
  );
}

/**
 * Warm one commit-object existence entry without caching absence.
 *
 * @param {string} workspace_root
 * @param {string} sha
 * @param {WorkflowProbeContext} probes
 * @returns {Promise<boolean | null>}
 */
function warmCommitExistence(workspace_root, sha, probes) {
  const key = commitCacheKey(workspace_root, sha);
  return warmCachedProbe(
    commit_cache,
    commit_in_flight,
    key,
    probeMarker('commit', key),
    probes,
    async () => {
      const code = await runGitStatusAsync(workspace_root, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${sha}^{commit}`
      ]);
      return code === 0 ? true : null;
    }
  );
}

/**
 * Share one immutable probe and cache only definitive results.
 *
 * @param {Map<string, boolean>} cache
 * @param {Map<string, Promise<boolean | null>>} in_flight
 * @param {string} key
 * @param {string} marker
 * @param {WorkflowProbeContext} probes
 * @param {() => Promise<boolean | null>} task
 * @returns {Promise<boolean | null>}
 */
function warmCachedProbe(cache, in_flight, key, marker, probes, task) {
  const cached = cache.get(key);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }
  if (probes.undetermined.has(marker)) {
    return Promise.resolve(null);
  }
  const current = in_flight.get(key);
  if (current) {
    return current.then((result) => {
      if (result === null) {
        probes.undetermined.add(marker);
      }
      return result;
    });
  }
  const promise = withProbeSlot(task)
    .then((result) => {
      if (result === null) {
        probes.undetermined.add(marker);
      } else {
        setBoundedCache(cache, key, result);
      }
      return result;
    })
    .finally(() => {
      in_flight.delete(key);
    });
  in_flight.set(key, promise);
  return promise;
}

/**
 * Store one immutable result with the shared clear-when-full policy.
 *
 * @param {Map<string, boolean>} cache
 * @param {string} key
 * @param {boolean} value
 */
function setBoundedCache(cache, key, value) {
  if (cache.size >= STALE_CACHE_CAP) {
    cache.clear();
  }
  cache.set(key, value);
}

/**
 * Build a path-change cache key.
 *
 * @param {string} head - Captured workspace HEAD.
 * @param {string} sha - Receipt or cursor commit.
 * @param {string} path - Workspace-relative document path.
 */
function staleCacheKey(head, sha, path) {
  return `${head}\x00${sha}\x00${path}`;
}

/**
 * Build an ancestry cache key.
 *
 * @param {string} root - Workspace root.
 * @param {string} ancestor - Candidate ancestor commit.
 * @param {string} descendant - Candidate descendant commit.
 */
function ancestryCacheKey(root, ancestor, descendant) {
  return `${root}\x00${ancestor}\x00${descendant}`;
}

/**
 * Build a commit-existence cache key.
 *
 * @param {string} root - Workspace root.
 * @param {string} sha - Commit object to verify.
 */
function commitCacheKey(root, sha) {
  return `${root}\x00${sha}`;
}

/**
 * Namespace an undetermined probe key by fact kind.
 *
 * @param {string} kind - Immutable fact category.
 * @param {string} key - Fact cache key.
 */
function probeMarker(kind, key) {
  return `${kind}\x00${key}`;
}

/** @param {unknown} value */
function validCursor(value) {
  const cursor = typeof value === 'string' ? value.trim() : '';
  return /^[0-9a-fA-F]{40}$/.test(cursor) ? cursor : null;
}

/** @param {unknown} value */
function nonEmptyPath(value) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

/**
 * Match a receipt commit to its full branch tip.
 *
 * @param {string} first - Full or abbreviated receipt commit.
 * @param {string} second - Full branch-tip commit.
 */
function sameCommit(first, second) {
  const left = first.toLowerCase();
  const right = second.toLowerCase();
  return left === right || right.startsWith(left);
}

/** @param {Record<string, any>} md */
function planApprovalReceipt(md) {
  return Object.hasOwn(md, 'plan_approval')
    ? parsePlanApprovalReceipt(md.plan_approval)
    : parsePlanReceipt(md.plan_review);
}

/**
 * Resolve an already-warmed cursor without spawning.
 *
 * @param {string} workspace_root
 * @param {string} head
 * @param {unknown} cursor
 * @param {string} receipt_sha
 */
function cachedFreshnessAnchor(workspace_root, head, cursor, receipt_sha) {
  const cursor_sha = validCursor(cursor);
  if (cursor_sha === null) {
    return receipt_sha;
  }
  const exists = commit_cache.has(commitCacheKey(workspace_root, cursor_sha));
  const ancestor = ancestry_cache.get(
    ancestryCacheKey(workspace_root, cursor_sha, head)
  );
  return exists && ancestor === true ? cursor_sha : receipt_sha;
}

/**
 * Run a git command fail-quiet. Returns stdout string, or null on any error.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string | null}
 */
function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch (err) {
    log('git %o failed in %s: %o', args, cwd, err);
    return null;
  }
}

/**
 * Exit code of a git predicate, or null when git itself could not answer.
 *
 * {@link runGit} collapses "answered no" and "could not answer" into one null,
 * which is fine for probes whose only question is the stdout. An ancestry test
 * needs them apart: exit 1 is a real `non_ancestor` verdict, while 128 (unknown
 * object) or a spawn failure is the undetermined case the display probe fails
 * quiet on (UI-vzyh §4.1).
 *
 * @param {string} cwd
 * @param {string[]} args
 * @returns {number | null}
 */
function runGitStatus(cwd, args) {
  try {
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'ignore']
    });
    return 0;
  } catch (err) {
    const status =
      err && typeof err === 'object'
        ? /** @type {{ status?: unknown }} */ (err).status
        : null;
    if (typeof status === 'number') {
      return status;
    }
    log('git %o failed in %s: %o', args, cwd, err);
    return null;
  }
}

/**
 * Current HEAD sha of the workspace, or null (fail-quiet).
 *
 * @param {string | undefined | null} workspace_root
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {string | null}
 */
export function gitHead(workspace_root, probes = null) {
  if (probes) {
    return probes.head;
  }
  if (!workspace_root) {
    return null;
  }
  const out = runGit(workspace_root, ['rev-parse', 'HEAD']);
  return out ? out.trim() : null;
}

/**
 * Prefer a valid freshness cursor over the receipt SHA. Reachability and
 * ancestry are both required so a descendant or unrelated cursor cannot make
 * `<cursor>..HEAD` falsely empty. Any uncertainty fails quiet to the receipt.
 *
 * @param {string | undefined | null} workspace_root
 * @param {string | null} head
 * @param {unknown} cursor
 * @param {string} receipt_sha
 * @param {WorkflowProbeContext | null} [probes]
 */
function freshnessAnchor(
  workspace_root,
  head,
  cursor,
  receipt_sha,
  probes = null
) {
  const cursor_sha = typeof cursor === 'string' ? cursor.trim() : '';
  if (!workspace_root || !head || !/^[0-9a-fA-F]{40}$/.test(cursor_sha)) {
    return receipt_sha;
  }
  if (probes) {
    return cachedFreshnessAnchor(workspace_root, head, cursor_sha, receipt_sha);
  }
  const reachable = runGit(workspace_root, [
    'rev-parse',
    '--verify',
    '--quiet',
    `${cursor_sha}^{commit}`
  ]);
  if (reachable === null) {
    return receipt_sha;
  }
  const ancestor = runGit(workspace_root, [
    'merge-base',
    '--is-ancestor',
    cursor_sha,
    head
  ]);
  return ancestor === null ? receipt_sha : cursor_sha;
}

/**
 * Core staleness probe: did `path` change between `sha` and `head`?
 *   - `true`  → changed (git log non-empty)
 *   - `false` → unchanged (git log empty)
 *   - `null`  → git error / missing input (undetermined)
 * Cache-backed on `<head>\0<sha>\0<path>` (HEAD-keyed, so an advancing HEAD
 * invalidates prior results). Only definitive results are cached.
 *
 * @param {string | undefined | null} workspace_root
 * @param {string | null} head
 * @param {string} sha
 * @param {string} path
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {boolean | null}
 */
function pathChangedSinceOrNull(
  workspace_root,
  head,
  sha,
  path,
  probes = null
) {
  if (!workspace_root || !head || !sha || !path) {
    return null;
  }
  const key = staleCacheKey(head, sha, path);
  const cached = stale_cache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  if (probes) {
    return null;
  }
  const out = runGit(workspace_root, ['log', `${sha}..${head}`, '--', path]);
  if (out === null) {
    return null;
  }
  const changed = out.trim().length > 0;
  if (stale_cache.size >= STALE_CACHE_CAP) {
    stale_cache.clear();
  }
  stale_cache.set(key, changed);
  return changed;
}

/**
 * True when `path` changed between `sha` and `head` (non-empty git log).
 * Fail-quiet: any missing input or git error yields false.
 *
 * @param {string | undefined | null} workspace_root
 * @param {string | null} head
 * @param {string} sha
 * @param {string} path
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {boolean}
 */
function pathChangedSince(workspace_root, head, sha, path, probes = null) {
  return (
    pathChangedSinceOrNull(workspace_root, head, sha, path, probes) === true
  );
}

/**
 * Worktree-dirty probe for `path`: `git status --porcelain -- <path>` non-empty.
 * Deliberately BYPASSES stale_cache — an uncommitted overwrite is invisible to
 * `git log`, so this must re-check every call. Returns null on git error.
 *
 * @param {string | undefined | null} workspace_root
 * @param {string} path
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {boolean | null}
 */
function pathDirty(workspace_root, path, probes = null) {
  if (!workspace_root || !path) {
    return null;
  }
  if (probes) {
    return probes.checked_paths.has(path) ? probes.dirty_paths.has(path) : null;
  }
  const out = runGit(workspace_root, ['status', '--porcelain', '--', path]);
  if (out === null) {
    return null;
  }
  return out.trim().length > 0;
}

/**
 * Plan-review freshness (spec §변경 1) — 3-state. `fresh` requires BOTH:
 *   1. `git log <sha>..HEAD -- <plan_path>` empty (no post-receipt commit), AND
 *   2. `git status --porcelain -- <plan_path>` empty (worktree clean — catches
 *      an uncommitted overwrite that condition 1 cannot see).
 * Any git error or missing input yields `unknown`. Consumers differ: the runner
 * guard is fail-closed (only `fresh` authorizes), planStage is fail-quiet (only
 * `stale` downgrades; `unknown` stays reviewed).
 *
 * @param {string | undefined | null} workspace_root
 * @param {string | null} head
 * @param {string} sha
 * @param {string} plan_path
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {'fresh' | 'stale' | 'unknown'}
 */
export function planFreshness(
  workspace_root,
  head,
  sha,
  plan_path,
  probes = null
) {
  if (!workspace_root || !head || !sha || !plan_path) {
    return 'unknown';
  }
  const dirty = pathDirty(workspace_root, plan_path, probes);
  if (dirty === null) {
    return 'unknown';
  }
  if (dirty) {
    return 'stale';
  }
  const changed = pathChangedSinceOrNull(
    workspace_root,
    head,
    sha,
    plan_path,
    probes
  );
  if (changed === null) {
    return 'unknown';
  }
  return changed ? 'stale' : 'fresh';
}

/**
 * Impl-review freshness (UI-vzyh §4.1) — 3-state, keyed on the Bead's OWN
 * branch. The impl gate is issued at the worktree branch tip, and this repo
 * squash-merges, so that sha can never enter base history: the old
 * `HEAD !== sha` comparison was permanently true. The branch name is fixed by
 * the workflow contract (worktree basename == branch == Bead ID).
 *
 *   branch tip == receipt sha            → `fresh`
 *   receipt sha is an ancestor of tip    → `fresh` (base-sync merges only moved
 *                                          the tip; nothing unreviewed replaced
 *                                          what the receipt covers)
 *   receipt sha is NOT an ancestor       → `stale` (rewritten history, reset)
 *   no branch / missing input / git error → `unknown`
 *
 * This is the DISPLAY side of the same rule the merge gate decides on
 * (`merge-gate.js` `createAncestryProbe`), so the board badge and the gate
 * agree. The asymmetry is deliberate and contract-owned: a git error is
 * `unknown` here (fail-quiet — never mark a card stale on a probe failure) and
 * stale at the gate (fail-closed).
 *
 * The equality test normalizes case and accepts an abbreviated receipt sha as a
 * prefix of the tip, because `parseReceipt` allows 7-40 hex in either case.
 * Without that, a receipt written at the tip in short or upper-case form would
 * reach `merge-base --is-ancestor` — harmless now that ancestry means fresh,
 * but the shortcut still saves the fork.
 *
 * Deliberately NOT `git branch --points-at`/`--contains`: a global search
 * misjudges both ways — an unrelated branch parked on the receipt sha reads
 * fresh while the real impl branch has advanced, and a surviving descendant
 * branch reads stale after the impl branch is deleted.
 *
 * The branch tip itself is generation-scoped rather than globally cached:
 * committing in a worktree need not move the shared checkout's HEAD. With a
 * probe context, only the immutable ancestry result is cached by both commits.
 *
 * @param {string | undefined | null} workspace_root
 * @param {string} receipt_sha
 * @param {string | undefined | null} bead_id
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {'fresh' | 'stale' | 'unknown'}
 */
export function implFreshness(
  workspace_root,
  receipt_sha,
  bead_id,
  probes = null
) {
  if (!workspace_root || !receipt_sha || !bead_id) {
    return 'unknown';
  }
  const out = probes
    ? (probes.branch_tips.get(bead_id) ?? null)
    : runGit(workspace_root, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${bead_id}`
      ]);
  const tip = out ? out.trim().toLowerCase() : '';
  if (!tip) {
    return 'unknown';
  }
  const receipt = receipt_sha.toLowerCase();
  if (tip === receipt || tip.startsWith(receipt)) {
    return 'fresh';
  }
  const code = probes
    ? ancestry_cache.get(ancestryCacheKey(workspace_root, receipt_sha, tip))
    : runGitStatus(workspace_root, [
        'merge-base',
        '--is-ancestor',
        receipt_sha,
        tip
      ]);
  if (probes) {
    return code === true ? 'fresh' : code === false ? 'stale' : 'unknown';
  }
  if (code === 0) {
    return 'fresh';
  }
  return code === 1 ? 'stale' : 'unknown';
}

/**
 * Receipt parsing always runs — it is string work the glyphs need. Only the git
 * probes are gated on {@link staleProbesApply}.
 *
 * @param {Record<string, any>} md - issue metadata
 * @param {string | undefined | null} workspace_root
 * @param {string | null} head - precomputed HEAD (avoids re-shelling per issue)
 * @param {string | undefined | null} bead_id - issue id (impl branch name)
 * @param {string | null} status - issue status, or null to always probe
 * @param {string} [published_spec_path] - Native `spec_id` path. Metadata
 * alone carries no spec key anymore, so the metadata-only entry point never
 * probes spec staleness.
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {{ spec_stale: boolean, impl_stale: boolean, spec_receipt: ParsedReceipt | null, impl_receipt: ParsedReceipt | null }}
 */
function computeStaleWithHead(
  md,
  workspace_root,
  head,
  bead_id,
  status,
  published_spec_path = '',
  probes = null
) {
  const spec_receipt = parseReceipt(md.spec_review);
  const impl_receipt = parseReceipt(md.impl_review);
  if (!staleProbesApply(status)) {
    return { spec_stale: false, impl_stale: false, spec_receipt, impl_receipt };
  }
  // Display stays file-only: scope parsing belongs to Worker admission because
  // this enrichment path runs for every rendered issue.
  const spec_stale =
    !!spec_receipt &&
    published_spec_path.length > 0 &&
    pathChangedSince(
      workspace_root,
      head,
      freshnessAnchor(
        workspace_root,
        head,
        md.last_checked_sha,
        spec_receipt.sha,
        probes
      ),
      published_spec_path,
      probes
    );
  const impl_stale =
    !!impl_receipt &&
    implFreshness(workspace_root, impl_receipt.sha, bead_id, probes) ===
      'stale';
  return { spec_stale, impl_stale, spec_receipt, impl_receipt };
}

/**
 * Whether the staleness git probes are worth running for a status.
 *
 * A `closed` bead is merged, so its `spec_stale`/`impl_stale`/plan `stale`
 * become true simply because later commits landed — a marker nobody can act on,
 * recomputed on every 30s poll at roughly 930ms of blocking `execFileSync` per
 * pass. `resolved` is deliberately NOT included: it is pre-merge, where
 * staleness still drives a re-review.
 *
 * @param {string | null} status
 */
function staleProbesApply(status) {
  return status !== 'closed';
}

/**
 * Compute `spec_stale` / `impl_stale` for one issue's metadata. The spec probe
 * needs the native `spec_id`, which metadata no longer carries, so this entry
 * point reports `spec_stale: false`; {@link enrichIssueWorkflow} is the path
 * that probes spec freshness.
 *
 * @param {Record<string, any> | null | undefined} metadata
 * @param {string | undefined | null} workspace_root
 * @param {string | undefined | null} [bead_id] - issue id (impl branch name)
 * @param {string | null} [status] - omit to probe regardless of status
 * @returns {{ spec_stale: boolean, impl_stale: boolean }}
 */
export function computeStale(
  metadata,
  workspace_root,
  bead_id = null,
  status = null
) {
  const md = metadata || {};
  const head = gitHead(workspace_root);
  const { spec_stale, impl_stale } = computeStaleWithHead(
    md,
    workspace_root,
    head,
    bead_id,
    status
  );
  return { spec_stale, impl_stale };
}

/**
 * Derive the route ('quick_fix' | 'spec_backed' | 'full_plan') from metadata.
 *
 * @param {Record<string, any>} md
 * @returns {'quick_fix' | 'spec_backed' | 'full_plan'}
 */
function deriveRoute(md) {
  if (md.route === 'quick_fix') {
    return 'quick_fix';
  }
  if (md.route === 'full_plan') {
    return 'full_plan';
  }
  if (md.route === 'spec_backed') {
    return 'spec_backed';
  }
  return md.plan_path ? 'full_plan' : 'spec_backed';
}

/**
 * Extract the numeric PR number from a pr_url, or null.
 *
 * Exported for the worker's external PR registry (UI-7agi §1), which resolves a
 * `metadata.pr_url` into the same PR number the board already derives — one
 * parser, so a url the board renders as `#N` can never resolve to a different
 * PR in the merge lane.
 *
 * @param {unknown} pr_url
 * @returns {number | null}
 */
export function parsePrNumber(pr_url) {
  if (typeof pr_url !== 'string') {
    return null;
  }
  const slug = /(?:pull|pulls|merge_requests|issues)\/(\d+)/.exec(pr_url);
  if (slug) {
    return Number(slug[1]);
  }
  const hash = /#(\d+)/.exec(pr_url);
  if (hash) {
    return Number(hash[1]);
  }
  const tail = /(\d+)\/?$/.exec(pr_url.trim());
  return tail ? Number(tail[1]) : null;
}

/**
 * One stepper cell on three independent axes (spec §3): the glyph is the
 * contract's (review evidence vs skip), the fill and freshness are beads-ui's.
 *
 * @typedef {Object} WorkflowStage
 * @property {'none'|'dim'|'full'} fill
 * @property {'review'|'skip'|null} glyph
 * @property {boolean} stale
 * @property {string | null} receipt - Raw receipt string (spec/plan/impl only).
 * @property {string | null} [approval_receipt] - Plan approval receipt only.
 * @property {'missing'|'fresh'|'stale'|'unknown'|'legacy'} [approval_state] - Plan approval state only.
 * @property {'review'|'incomplete'|null} [review_state] - Whether the plan cell
 * stands on a complete D7 review pair, or on one whose stats anchor disagrees
 * with the review anchor (UI-y9hl U3). `null` on every legacy reading.
 * @property {StageDoc} [doc] - Openable document behind the cell (spec/plan only).
 */

/**
 * The document a spec/plan cell stands for, independent of `fill`: a reserved
 * path travels even when nothing was written yet, because the viewer is what
 * distinguishes "not authored" from "unreadable" (spec §2).
 *
 * @typedef {Object} StageDoc
 * @property {string} path - Workspace-relative document path.
 * @property {'spec_draft'|'plan_pending'|null} missing_state
 */

/**
 * Assemble a stage, applying the one cross-axis rule: `stale` downgrades the
 * fill to `dim` (spec §3.1). Holds the invariant every consumer relies on — a
 * `dim` cell either has no glyph or is a downgraded one.
 *
 * @param {'none'|'dim'|'full'} fill
 * @param {'review'|'skip'|null} glyph
 * @param {boolean} stale
 * @param {string | null} receipt
 * @returns {WorkflowStage}
 */
function makeStage(fill, glyph, stale, receipt) {
  return { fill: stale ? 'dim' : fill, glyph, stale, receipt };
}

/**
 * Compute the SPEC stage (2026-08-23 spec-draft-stage spec §2).
 *
 * Three display steps driven by the evidence class, never by the `source`
 * value: no document at all is `none`, an unpublished spec whose document
 * exists (or cannot be checked) is `dim`, and publication evidence is `full`.
 * Publication now REQUIRES a format-valid receipt (2026-08-24 spec-evidence
 * consumer spec §2), so the older "receipt-less `full`" branch is gone — a
 * `spec_id` awaiting its review lands in the draft step instead. A `full` cell
 * can still come out glyph-less, but only from a receipt whose reviewer token
 * is outside {@link REVIEW_REVIEWER_TOKENS}: the receipt is what publishes, and
 * naming its reviewer is a separate fact this view does not invent. A draft
 * cell never carries a glyph and never goes stale; the raw `spec_review` string
 * still rides along on every row.
 *
 * @param {{ path: string, evidence: 'published'|'draft'|'none' }} spec_evidence
 * @param {Record<string, any>} md
 * @param {ParsedReceipt | null} receipt
 * @param {boolean} stale
 * @param {string | undefined | null} workspace_root
 * @returns {WorkflowStage}
 */
function specStage(spec_evidence, md, receipt, stale, workspace_root) {
  const raw = typeof md.spec_review === 'string' ? md.spec_review : null;
  if (spec_evidence.evidence === 'none') {
    return makeStage('none', null, false, raw);
  }
  /** @type {StageDoc} */
  const doc = {
    path: spec_evidence.path,
    missing_state: spec_evidence.evidence === 'draft' ? 'spec_draft' : null
  };
  if (spec_evidence.evidence === 'draft') {
    const exists = docArtifactExists(workspace_root, spec_evidence.path);
    return {
      ...makeStage(exists === false ? 'none' : 'dim', null, false, raw),
      doc
    };
  }
  return { ...makeStage('full', classifyGlyph(receipt), stale, raw), doc };
}

/**
 * Determine whether a reserved document path currently resolves to a readable
 * markdown file inside the workspace docs tree. A missing workspace keeps the
 * older fail-quiet behavior because absence cannot be proven.
 *
 * @param {string | undefined | null} workspace_root
 * @param {string} doc_path
 * @returns {boolean | null}
 */
function docArtifactExists(workspace_root, doc_path) {
  if (!workspace_root) {
    return null;
  }
  const resolved = resolveRealpathWithinDocs(workspace_root, doc_path);
  if (!resolved.ok) {
    return false;
  }
  try {
    return fs.statSync(resolved.path).isFile();
  } catch {
    return null;
  }
}

/**
 * Compute the PLAN stage (full_plan only). The glyph comes from draft review;
 * fill/freshness come from native approval. New keys win without malformed-key
 * fallback. Legacy `plan_review=user@40sha` still supplies approval.
 * A deterministic `plan_path`
 * reserved before authoring does not fill the stepper until the document
 * exists. Existing authoring receipts remain visible when their document is
 * broken or missing so that corrupt durable state does not disappear quietly.
 *
 * @param {Record<string, any>} md
 * @param {string} status
 * @param {string | undefined | null} workspace_root
 * @param {string | null} head
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {WorkflowStage}
 */
function planStage(md, status, workspace_root, head, probes = null) {
  if (!md.plan_path) {
    return {
      ...makeStage('none', null, false, null),
      approval_receipt: null,
      approval_state: 'missing'
    };
  }

  const has_authoring_history =
    Object.hasOwn(md, 'plan_review') || Object.hasOwn(md, 'plan_approval');
  // A reserved path is openable before the document exists — the viewer says
  // "계획 작성 전" instead of the cell staying silently inert (spec §2).
  const plan_path = typeof md.plan_path === 'string' ? md.plan_path.trim() : '';
  /** @type {{ doc?: StageDoc }} */
  const doc_part =
    plan_path === ''
      ? {}
      : {
          doc: {
            path: plan_path,
            missing_state: has_authoring_history ? null : 'plan_pending'
          }
        };
  if (
    !has_authoring_history &&
    docArtifactExists(workspace_root, md.plan_path) === false
  ) {
    return {
      ...makeStage('none', null, false, null),
      approval_receipt: null,
      approval_state: 'missing',
      ...doc_part
    };
  }

  const has_new_approval = Object.hasOwn(md, 'plan_approval');
  // D7 discrimination runs FIRST: a complete or anchor-mismatched 40hex review
  // pair is a review record, so the legacy approval reading of the same string
  // never applies to it (UI-y9hl U3).
  const plan_record = classifyPlanReviewRecord(md);
  const legacy_approval =
    has_new_approval || plan_record.kind !== 'none'
      ? null
      : parsePlanReceipt(md.plan_review);

  let review_raw = null;
  let review_receipt = null;
  if (plan_record.kind !== 'none') {
    review_raw = typeof md.plan_review === 'string' ? md.plan_review : null;
    review_receipt = plan_record.kind === 'review' ? plan_record.receipt : null;
  } else if (!legacy_approval && Object.hasOwn(md, 'plan_review')) {
    review_raw = typeof md.plan_review === 'string' ? md.plan_review : null;
    review_receipt = parsePlanReviewReceipt(md.plan_review);
  }

  const approval_raw = has_new_approval
    ? typeof md.plan_approval === 'string'
      ? md.plan_approval
      : null
    : legacy_approval && typeof md.plan_review === 'string'
      ? md.plan_review
      : null;
  const approval_receipt = has_new_approval
    ? parsePlanApprovalReceipt(md.plan_approval)
    : legacy_approval;

  /** @type {'missing'|'fresh'|'stale'|'unknown'|'legacy'} */
  let approval_state = 'missing';
  if (approval_receipt) {
    if (staleProbesApply(status)) {
      // Plan display has the same intentional file-only asymmetry as spec.
      const approval_anchor = freshnessAnchor(
        workspace_root,
        head,
        md.last_checked_sha,
        approval_receipt.sha,
        probes
      );
      approval_state = planFreshness(
        workspace_root,
        head,
        approval_anchor,
        probes ? plan_path : md.plan_path,
        probes
      );
    } else {
      approval_state = 'fresh';
    }
  } else if (
    !has_new_approval &&
    !Object.hasOwn(md, 'plan_review') &&
    (status === 'resolved' || status === 'closed')
  ) {
    approval_state = 'legacy';
  }

  const stale = approval_state === 'stale';
  const fill =
    approval_state === 'missing' || stale
      ? 'dim'
      : /** @type {const} */ ('full');
  return {
    ...makeStage(fill, classifyGlyph(review_receipt), stale, review_raw),
    approval_receipt: approval_raw,
    approval_state,
    review_state: plan_record.kind === 'none' ? null : plan_record.kind,
    ...doc_part
  };
}

/**
 * Compute the IMPL stage (spec §4/§4.1). A receipt-less `resolved`/`closed`
 * bead fills too: `resolved` is itself the fact that impl finished. It carries
 * no glyph, so it stays distinguishable from a reviewed impl (`✓`).
 *
 * @param {Record<string, any>} md
 * @param {string} status
 * @param {ParsedReceipt | null} receipt
 * @param {boolean} stale
 * @returns {WorkflowStage}
 */
function implStage(md, status, receipt, stale) {
  const raw = typeof md.impl_review === 'string' ? md.impl_review : null;
  if (receipt) {
    return makeStage('full', classifyGlyph(receipt), stale, raw);
  }
  if (status === 'resolved' || status === 'closed') {
    return makeStage('full', null, false, raw);
  }
  const started = status === 'in_progress' || !!md.pr_url;
  return makeStage(started ? 'dim' : 'none', null, false, raw);
}

/**
 * Compute the MERGE stage (spec §4).
 *
 * @param {Record<string, any>} md
 * @param {string} status
 * @returns {WorkflowStage}
 */
function mergeStage(md, status) {
  if (status === 'closed') {
    return makeStage('full', null, false, null);
  }
  if (md.pr_url && status === 'resolved') {
    return makeStage('dim', null, false, null);
  }
  return makeStage('none', null, false, null);
}

/**
 * @typedef {Object} WorkflowSummary
 * @property {'quick_fix'|'spec_backed'|'full_plan'} route
 * @property {'explicit'|'derived'} route_source - Whether the route came from
 * pinned metadata or the deriveRoute fallback (display distinguishes the
 * two — a derived value must not read as a settled pin).
 * @property {{ spec: WorkflowStage, plan?: WorkflowStage, impl: WorkflowStage, pr: WorkflowStage, merge: WorkflowStage, close?: WorkflowStage }} stages
 * @property {{ route: 'quick_fix'|'spec_backed'|'full_plan', route_source: 'explicit'|'derived', fast_track: boolean, pr: { number: number | null, url: string } | null, planned_execution: PlannedExecution|null, exec_receipt: ExecReceipt|null, impl_entry: { actor: string, sha: string }|null }} chips
 * @property {PlannedExecution|null} planned_execution
 * @property {ExecReceipt|null} exec_receipt
 * @property {{ actor: string, sha: string }|null} impl_entry
 * @property {ResolverReceipt|null} resolver
 * @property {{ spec: ReviewStats|null, impl: ReviewStats|null, plan: ReviewStats|null }} review_stats
 * @property {import('../types/review-selection.js').ReviewSelection[]} [review_selections]
 * @property {string|null} worker_created_from
 * Structured review outcome per step, read from the contract's
 * `<step>_review_stats` metadata. Display only — a step whose key is absent or
 * malformed is `null` and draws nothing.
 * @property {import('./worker/quick-fix-handoff.js').QuickFixHandoffState} [quick_fix_review]
 * The pinned quick_fix self-review projection's verdict for this issue. Absent
 * (key and all) whenever the judgement does not apply — `metadata.route` is not
 * the `quick_fix` pin — so a missing key never reads as a negative verdict.
 * `missing` holds canonical projection tokens verbatim, never translated:
 * `section:*`, `scope:*`, `baseline_red`, `predecessor_edge_missing:<id>`,
 * `predecessor_edge_reversed:<id>`, `user_decision_reserved:L<n>`.
 * Predecessor tokens appear only where the probe context carries a snapshot
 * `predecessors` resolver (false when absent — the check is skipped, not
 * failed); reservation tokens appear on every call path regardless.
 */

/** @param {Record<string,any>} metadata */
function reviewSpecAnchor(metadata) {
  const rows = metadata.review_authorship?.spec;
  return metadata.spec_review_selection && Array.isArray(rows)
    ? validCursor(rows.at(-1)?.anchor)
    : null;
}

/**
 * Build the compact `workflow` summary for one issue.
 *
 * @param {{ id?: string, status?: string, spec_id?: unknown, description?: unknown, issue_type?: unknown, metadata?: Record<string, any> }} issue
 * @param {string | undefined | null} [workspace_root]
 * @param {string | null} [head] - Optional precomputed HEAD.
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {WorkflowSummary}
 */
export function enrichIssueWorkflow(
  issue,
  workspace_root,
  head = undefined,
  probes = null
) {
  const md = (issue && issue.metadata) || {};
  const spec = resolveSpecEvidence(issue);
  const shared = Object.hasOwn(md, 'shared_spec');
  const group = /** @type {any} */ (issue)?.shared_group;
  const published_spec_path = shared ? '' : resolveSpecId(issue).path;
  const status = String((issue && issue.status) || 'open');
  const bead_id = (issue && issue.id) || null;
  const resolved_head = probes
    ? probes.head
    : head === undefined
      ? gitHead(workspace_root)
      : head;
  const { spec_stale, impl_stale, spec_receipt, impl_receipt } =
    computeStaleWithHead(
      md,
      workspace_root,
      resolved_head,
      bead_id,
      status,
      published_spec_path,
      probes
    );

  const route = deriveRoute(md);
  const planned_execution = parsePlannedExecution(
    md.planned_execution,
    md.planned_execution_reason
  );
  const exec_receipt = parseExecReceipt(md.exec_receipt);
  const impl_entry = parseImplEntry(md.impl_entry);
  const worker_created_from = parseWorkerCreatedFrom(
    md.worker_created_from,
    bead_id
  );
  // A conflict-resolution session is the only writer of this receipt form, so
  // its presence is the whole fact the detail panel reports beside the raw
  // receipt: this head did not reach the merge gate on the reviewed delta
  // alone.
  const resolver = parseResolverReceipt(md.impl_review);
  // Explicit only when the metadata pin itself is a valid enum value — any
  // fallback (absence, invalid value, plan_path inference) is 'derived'.
  const route_source =
    md.route === 'quick_fix' ||
    md.route === 'spec_backed' ||
    md.route === 'full_plan'
      ? 'explicit'
      : 'derived';

  /** @type {WorkflowSummary['stages']} */
  const stages = {
    spec: shared
      ? makeStage(
          group ? 'full' : 'dim',
          classifyGlyph(parseReceipt(group?.spec_review)),
          !!group?.reason?.startsWith('shared_spec_'),
          group?.spec_review || null
        )
      : specStage(spec, md, spec_receipt, spec_stale, workspace_root),
    impl: implStage(md, status, impl_receipt, impl_stale),
    // pr is a binary fact; the wait-for-merge state lives in merge's `dim`
    // (spec §4.2), so this stage never uses `dim`.
    pr: makeStage(md.pr_url ? 'full' : 'none', null, false, null),
    merge: mergeStage(md, status)
  };
  if (shared && route === 'spec_backed' && md.plan_path) {
    stages.plan = {
      ...makeStage(
        group ? 'full' : 'dim',
        classifyGlyph(parsePlanReviewReceipt(group?.plan_review)),
        !!group?.reason?.startsWith('shared_spec_'),
        group?.plan_review || null
      ),
      approval_state: group ? 'fresh' : 'unknown',
      approval_receipt: group?.plan_approval || null
    };
  } else if (route === 'full_plan') {
    stages.plan = planStage(md, status, workspace_root, resolved_head, probes);
  } else if (route === 'quick_fix') {
    stages.close = makeStage(
      status === 'closed' ? 'full' : status === 'resolved' ? 'dim' : 'none',
      null,
      false,
      null
    );
  }

  /** @type {WorkflowSummary} */
  const summary = {
    route,
    route_source,
    stages,
    planned_execution,
    exec_receipt,
    impl_entry,
    resolver,
    worker_created_from,
    review_stats: reviewStats(md),
    chips: {
      route,
      route_source,
      fast_track: md.workflow_mode === 'fast_track',
      // `url` rides beside the number so a row that draws the PR as a LINK
      // (worker/monitor 완료 행) needs no second source: the board's static chip
      // keeps reading `number` alone and is unchanged by the extra field.
      pr: md.pr_url
        ? { number: parsePrNumber(md.pr_url), url: md.pr_url }
        : null,
      planned_execution,
      exec_receipt,
      impl_entry
    }
  };
  if (md.review_authorship?.version === 1) {
    const impl_head =
      md.impl_review_selection && bead_id && workspace_root
        ? probes
          ? probes.branch_tips.get(bead_id)
          : runGit(workspace_root, [
              'rev-parse',
              '--verify',
              '--quiet',
              'refs/heads/' + bead_id
            ])?.trim()
        : null;
    const anchor = reviewSpecAnchor(md);
    const published = shared ? parseReceipt(group?.spec_review)?.sha : null;
    const changed =
      anchor && published_spec_path
        ? pathChangedSinceOrNull(
            workspace_root,
            resolved_head,
            anchor,
            published_spec_path,
            probes
          )
        : null;
    const selections = reviewSelections(issue, {
      impl_head,
      spec_stale:
        Boolean(changed ?? spec_stale) ||
        Boolean(published && published !== anchor) ||
        Boolean(group?.reason?.startsWith('shared_spec_'))
    });
    if (selections.length) {
      summary.review_selections = selections;
    }
  }
  const quick_fix_review = quickFixReview(issue, probes?.predecessors ?? null);
  if (quick_fix_review) {
    summary.quick_fix_review = quick_fix_review;
  }
  return summary;
}

/**
 * Judge the pinned quick_fix self-review projection for one issue. The judgement
 * module owns the whole boundary, including which issues it applies to: the
 * route it reads is `metadata.route` itself, never {@link deriveRoute}'s
 * fallback, so a spec_backed default can never be asked this question.
 *
 * Fail-quiet like every other probe here — a projection this repo only consumes
 * must never be the reason a card fails to render. `predecessors` is only
 * present where a snapshot resolver exists (§4.2); its absence means the
 * `predecessor_edge_*` tokens never appear, not that the check failed.
 *
 * @param {unknown} issue
 * @param {import('./worker/quick-fix-handoff.js').PredecessorResolver|null} predecessors
 * @returns {import('./worker/quick-fix-handoff.js').QuickFixHandoffState|null}
 */
function quickFixReview(issue, predecessors) {
  try {
    return judgeQuickFixHandoff(issue, { predecessors });
  } catch (err) {
    log('judgeQuickFixHandoff failed: %o', err);
    return null;
  }
}

/**
 * Enrich a list of issues with a compact `workflow` object. HEAD is resolved
 * once per call and shared across issues; failures never break shaping.
 *
 * @param {Array<{ status?: string, metadata?: Record<string, any> } & Record<string, any>>} issues
 * @param {string | undefined | null} workspace_root
 * @param {WorkflowProbeContext | null} [probes]
 * @returns {any[]}
 */
export function enrichIssuesWorkflow(issues, workspace_root, probes = null) {
  if (!Array.isArray(issues)) {
    return /** @type {any} */ (issues);
  }
  const head = probes ? probes.head : gitHead(workspace_root);
  return issues.map((it) => {
    try {
      return {
        ...it,
        workflow: enrichIssueWorkflow(it, workspace_root, head, probes)
      };
    } catch (err) {
      log('enrichIssueWorkflow failed for %o: %o', it && it.id, err);
      return it;
    }
  });
}

/**
 * Test-only: clear the module-level staleness cache.
 */
export function _clearStaleCache() {
  stale_cache.clear();
  ancestry_cache.clear();
  commit_cache.clear();
  stale_in_flight.clear();
  ancestry_in_flight.clear();
  commit_in_flight.clear();
  generation_contexts.clear();
}
