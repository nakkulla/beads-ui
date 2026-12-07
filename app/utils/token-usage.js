/**
 * Token-usage projection shared by the Worker console and the issue detail
 * panel (UI-raqh §1, UI-d7pw §1).
 *
 * A Claude headline is input + output + cache read + cache creation. Codex
 * cached input, cache write, and reasoning output are subsets of its input or
 * output, so those fields stay breakdown-only and a Codex headline is input +
 * output. The aggregate below therefore exposes provider subtotals instead of
 * one cross-provider grand total.
 *
 * This module lives in `app/utils` rather than `app/views/worker` because it
 * has two consumers: the worker lanes/tiles and the detail panel's session
 * history (UI-d7pw §1.3).
 *
 * Cost is priced per leg from the runner catalog (preset-compare §1.3), so a
 * Codex leg no longer erases the whole attempt's price. The aggregate is the
 * sum of the legs that HAVE a price plus a count of the ones that do not; a
 * partial sum is never dressed up as a complete one.
 */
import { priceUsage } from '../../server/worker/usage-pricing.js';

/**
 * @import { ResolvedCatalog } from '../../server/worker/runner-catalog.js'
 * @import { PriceBasis } from '../../server/worker/usage-pricing.js'
 */

/**
 * `total_tokens` is the total-only alternative a Claude background subagent
 * receipt carries (UI-1663 §5.3): that leg has a total and no breakdown at all,
 * and the two shapes never occur together in one record.
 *
 * @typedef {{ input_tokens?: number, output_tokens?: number, cache_read_input_tokens?: number, cache_creation_input_tokens?: number, reasoning_output_tokens?: number, total_tokens?: number, total_cost_usd?: number, replayed?: boolean, partial?: boolean, partial_reasons?: string[], unpriced_leg_count?: number, cost_estimated?: boolean }} UsageRecord
 */

/**
 * @typedef {'claude'|'codex'|'agy'} UsageProvider
 */

/**
 * @typedef {'orchestrator'|'implementation'|'review-consult'|'subagent'} UsageRole
 */

/**
 * @typedef {{ provider: UsageProvider, role: UsageRole, attempt_id: string, receipt_id?: string, scope_id?: string, agent_type?: string, agent_id?: string, model?: string, effort?: string, session_id?: string, turn_id?: string, completed_at?: string|number, usage: UsageRecord, subtotal: number, included?: boolean, replayed?: boolean, cost_covered?: boolean, partial?: boolean, partial_reasons?: string[], price_usd?: number, price_basis?: PriceBasis }} UsageLeg
 */

/**
 * @typedef {{ subtotal: number, breakdown: UsageRecord, total_only_subtotal?: number, replayed?: boolean, partial?: boolean, partial_reasons?: string[], total_cost_usd?: number, unpriced_leg_count?: number, cost_estimated?: boolean }} ProviderUsageSummary
 */

/**
 * @typedef {{ subtotal: number, breakdown: UsageRecord, total_only_subtotal?: number, legs: UsageLeg[], replayed?: boolean, total_cost_usd?: number, unpriced_leg_count?: number, cost_estimated?: boolean }} RoleUsageSummary
 */

/**
 * @typedef {UsageRecord & { providers: Partial<Record<UsageProvider, ProviderUsageSummary>>, roles: Partial<Record<UsageRole, Partial<Record<UsageProvider, RoleUsageSummary>>>> }} UsageProjection
 */

/**
 * The tooltip line a restart-recovered tally carries (UI-ediw): the events lost
 * with the old server's pipe can never be recovered, so the number below is a
 * floor, not the session's total.
 *
 * @type {string}
 */
const REPLAYED_NOTE = '서버 재시작 복구 — 부분 집계';

/**
 * The tooltip line a total-only receipt carries (UI-1663 §6.1): the runner
 * reported one number for that leg and no breakdown exists to show.
 *
 * @type {string}
 */
const TOTAL_ONLY_NOTE = '분해 없음 — 총량만 보고됨';

/**
 * The name the total-only contribution carries inside an AGGREGATE tooltip. A
 * summed record cannot use the branch above — its breakdown holds the other
 * legs' four fields and no `total_tokens` — so the part that has no breakdown
 * is named as its own term and the formula stays true (UI-1vpv).
 *
 * @type {string}
 */
const TOTAL_ONLY_TERM = '분해 없는 leg';

/**
 * The tooltip line an aggregate carries once a total-only leg was priced at the
 * input rate (preset-compare §1.3): that leg reported no breakdown, so its
 * share of the figure is an estimate rather than a multiplication of counts.
 *
 * @type {string}
 */
const ESTIMATED_COST_NOTE = '총량만 보고된 leg 포함 — 입력 단가로 추정';

/**
 * The tooltip line every cost carries. A CLI-reported number is an API-rate
 * conversion too, so the note is the same for `reported` and `computed` — the
 * marginal cost of a subscription-run Codex is not what any of these say.
 *
 * @type {string}
 */
const API_RATE_NOTE =
  '환산: USD · Standard · short context · 5분 cache write 기준';

/**
 * @typedef {{ has_native_usage?: boolean, has_included_native_usage?: boolean }} UsageScope
 * @typedef {{ scope?: UsageScope, direct_session?: boolean, lines?: string[], summary?: ProviderUsageSummary, parent_line?: string }} UsageTooltipOptions
 */

/**
 * The per-leg basis marker (preset-compare §1.3). `reported` is unmarked: a
 * number the runner itself reported needs no qualifier.
 *
 * @type {Readonly<Record<PriceBasis, string>>}
 */
export const PRICE_BASIS_LABELS = {
  reported: '',
  computed: '계산',
  estimated: '추정',
  none: '단가 없음'
};

/** @param {number} usd - API-rate conversion in USD. */
function formatUsd(usd) {
  if (usd === 0 || Math.abs(usd) >= 0.01) {
    return `$${usd.toFixed(2)}`;
  }
  return `$${usd.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
}

/**
 * The cost text beside a token badge, or null when no leg of the summary could
 * be priced at all. Unpriced legs are NAMED rather than dropped, because a sum
 * that silently omits legs reads as the whole attempt's price.
 *
 * @param {{ total_cost_usd?: number, unpriced_leg_count?: number, partial?: boolean }|null|undefined} summary
 * @returns {string|null}
 */
export function formatCost(summary) {
  if (!summary) {
    return null;
  }
  const unpriced = numeric(summary.unpriced_leg_count);
  if (
    typeof summary.total_cost_usd !== 'number' ||
    !Number.isFinite(summary.total_cost_usd)
  ) {
    return unpriced > 0 ? '단가 없음' : null;
  }
  const amount = formatUsd(summary.total_cost_usd);
  const priced =
    unpriced > 0 ? `${amount} (+${unpriced} leg 단가 없음)` : amount;
  return summary.partial === true ? `${priced} · 부분 집계` : priced;
}

/**
 * Compact cost for cards and KPI labels; details remain in the tooltip.
 *
 * @param {UsageRecord|null|undefined} summary
 * @returns {string|null}
 */
export function formatCostCompact(summary) {
  if (!summary) {
    return null;
  }
  const unpriced = numeric(summary.unpriced_leg_count) > 0;
  if (
    typeof summary.total_cost_usd !== 'number' ||
    !Number.isFinite(summary.total_cost_usd)
  ) {
    return unpriced ? '단가 없음' : null;
  }
  return `${summary.partial === true || unpriced ? '≈' : ''}${formatUsd(summary.total_cost_usd)}`;
}

/** @type {Record<string, string>} */
const PARTIAL_REASON_TEXT = {
  replayed: '서버 재시작 뒤 복구된 범위',
  model_unknown: '모델 미확정',
  price_unknown: '모델 단가 미확정',
  usage_missing: '사용량 미관측',
  attempt_boundary_unproven: 'attempt 경계 미확정',
  response_conflict: '같은 응답의 사용량 충돌',
  cumulative_gap: '누적 기록과 직접 관측의 차이',
  child_terminal_unconfirmed: '자식 종료 미확인',
  native_external_overlap: 'native·외부 범위 겹침 미해소',
  legacy_child_scope: '과거 자식의 직접 범위 미확정',
  usage_incomplete: '관측 범위 불완전'
};

/**
 * @param {UsageRecord|null|undefined} summary
 * @returns {string[]}
 */
export function costDetailLines(summary) {
  if (!summary) {
    return [];
  }
  /** @type {string[]} */
  const lines = [];
  const unpriced = numeric(summary.unpriced_leg_count);
  if (unpriced > 0) {
    lines.push(`단가 없는 leg ${unpriced}개`);
  }
  if (summary.partial === true) {
    const reasons = (summary.partial_reasons || [])
      .map((reason) => PARTIAL_REASON_TEXT[reason] || reason)
      .filter(Boolean);
    lines.push(
      `부분 집계 — ${reasons.length ? reasons.join(' · ') : '미확정 범위 제외'}`
    );
  }
  return lines;
}

/**
 * The tooltip lines behind a cost: the figure, the estimate caveat when one
 * applies, and the rate note. Empty when there is no cost to explain.
 *
 * @param {{ total_cost_usd?: number, unpriced_leg_count?: number, cost_estimated?: boolean, partial?: boolean, partial_reasons?: string[] }|null|undefined} summary
 * @returns {string[]}
 */
export function costTooltipLines(summary) {
  const label = formatCost(summary);
  if (!label || !summary) {
    return [];
  }
  /** @type {string[]} */
  const lines = [label];
  if (summary.cost_estimated === true) {
    lines.push(ESTIMATED_COST_NOTE);
  }
  if (summary.partial === true) {
    const reasons = Array.isArray(summary.partial_reasons)
      ? summary.partial_reasons
          .map((reason) => PARTIAL_REASON_TEXT[reason] || reason)
          .filter(Boolean)
      : [];
    lines.push(
      `부분 집계${reasons.length > 0 ? ` — ${reasons.join(' · ')}` : ''}`
    );
  }
  lines.push(API_RATE_NOTE);
  return lines;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * The summable token fields, in tally order — and the definition of the
 * headline total, which every surface that shows a τ number has to share. Cost
 * is deliberately outside: it is summed separately because a missing cost must
 * not become a reported zero.
 *
 * @type {Array<'input_tokens'|'output_tokens'|'cache_read_input_tokens'|'cache_creation_input_tokens'>}
 */
export const SUM_FIELDS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens'
];

/**
 * The fields that establish whether a runner actually reported usage. Reasoning
 * can be the only observed Codex breakdown, so it must not disappear merely
 * because it does not increase the Codex headline.
 *
 * @type {Array<'input_tokens'|'output_tokens'|'cache_read_input_tokens'|'cache_creation_input_tokens'|'reasoning_output_tokens'>}
 */
const USAGE_FIELDS = [...SUM_FIELDS, 'reasoning_output_tokens'];

/** @type {readonly UsageProvider[]} */
const USAGE_PROVIDERS = ['claude', 'codex', 'agy'];

/**
 * The nested (delegated) roles each provider is allowed to report, keyed by the
 * provider that reports them (UI-2mpn §5.5). A leg whose provider/role pair is
 * not in this table is not a receipt this projection knows, so it is skipped —
 * which is the same fail-quiet rule the single-provider filter applied before.
 *
 * @type {Readonly<Record<UsageProvider, readonly UsageRole[]>>}
 */
const NESTED_ROLES = {
  codex: ['implementation', 'review-consult'],
  agy: ['implementation', 'review-consult'],
  claude: ['subagent']
};

/**
 * Whether a record reports ONLY a total (UI-1663 §6.1). Such a record cannot be
 * added up field by field and must not be shown as four zeros either, so both
 * the subtotal and the tooltip branch on it.
 *
 * @param {UsageRecord|null|undefined} usage
 * @returns {boolean}
 */
function isTotalOnly(usage) {
  if (!usage || typeof usage !== 'object') {
    return false;
  }
  return (
    Number.isFinite(usage.total_tokens) &&
    !SUM_FIELDS.some((field) => Number.isFinite(usage[field]))
  );
}

/**
 * Whether a breakdown reports any field at all. An accumulated breakdown never
 * carries `total_tokens`, so `isTotalOnly` cannot recognise an aggregate built
 * from total-only legs alone; this predicate is what tells that aggregate from
 * one that also summed a real four-field record (UI-1vpv).
 *
 * @param {UsageRecord|null|undefined} usage
 * @returns {boolean}
 */
function hasBreakdownFields(usage) {
  if (!usage || typeof usage !== 'object') {
    return false;
  }
  return USAGE_FIELDS.some((field) => Number.isFinite(usage[field]));
}

/**
 * @param {UsageRecord|null|undefined} usage
 * @returns {number}
 */
function sumTokens(usage) {
  let total = 0;
  for (const field of SUM_FIELDS) {
    total += numeric(usage?.[field]);
  }
  return total;
}

/**
 * Whether a record carries at least one token count. A record with only a cost
 * says nothing about consumption, so it renders no badge. The test spans every
 * field the headline sums, so a record reporting only cache counts is usage —
 * anything the total can see, this predicate can see (UI-tq13 §2).
 *
 * @param {UsageRecord|null|undefined} usage
 * @returns {boolean}
 */
function hasTokens(usage) {
  if (!usage || typeof usage !== 'object') {
    return false;
  }
  return SUM_FIELDS.some((field) => Number.isFinite(usage[field]));
}

/**
 * @param {UsageRecord|null|undefined} usage
 * @returns {boolean}
 */
function hasReportedUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return false;
  }
  return (
    USAGE_FIELDS.some((field) => Number.isFinite(usage[field])) ||
    Number.isFinite(usage.total_tokens)
  );
}

/**
 * @param {UsageRecord|null|undefined} usage
 * @returns {UsageRecord}
 */
function usageBreakdown(usage) {
  /** @type {UsageRecord} */
  const breakdown = {};
  for (const field of USAGE_FIELDS) {
    if (usage && Number.isFinite(usage[field])) {
      breakdown[field] = usage[field];
    }
  }
  return breakdown;
}

/**
 * Preserve only the reported fields for a leg. This retains explicit zero while
 * keeping an absent field distinguishable in the per-leg record.
 *
 * @param {UsageRecord} usage
 * @returns {UsageRecord}
 */
function reportedUsage(usage) {
  /** @type {UsageRecord} */
  const reported = {};
  for (const field of USAGE_FIELDS) {
    if (Number.isFinite(usage[field])) {
      reported[field] = usage[field];
    }
  }
  if (Number.isFinite(usage.total_tokens)) {
    reported.total_tokens = usage.total_tokens;
  }
  if (usage.replayed === true) {
    reported.replayed = true;
  }
  if (
    typeof usage.total_cost_usd === 'number' &&
    Number.isFinite(usage.total_cost_usd)
  ) {
    reported.total_cost_usd = usage.total_cost_usd;
  }
  return reported;
}

/**
 * @param {UsageProvider} provider
 * @param {UsageRecord} usage
 * @returns {number}
 */
function providerSubtotal(provider, usage) {
  // §6.1: summing the four fields of a total-only record yields 0, which would
  // silently drop a whole subagent out of the Claude headline.
  if (isTotalOnly(usage)) {
    return numeric(usage.total_tokens);
  }
  if (provider !== 'claude') {
    return numeric(usage.input_tokens) + numeric(usage.output_tokens);
  }
  return sumTokens(usage);
}

/**
 * @param {UsageProvider} provider
 * @returns {string}
 */
function providerName(provider) {
  return { claude: 'Claude', codex: 'Codex', agy: 'agy' }[provider];
}

/**
 * @param {number} subtotal
 * @returns {string}
 */
function formatSubtotal(subtotal) {
  return `τ ${abbreviate(subtotal)}`;
}

/**
 * The provider-aware hover breakdown used by every aggregate surface. Codex
 * cache and reasoning figures stay visible, but their subset relationship is
 * made explicit so a reader cannot re-add them to the headline.
 *
 * @param {UsageProvider} provider
 * @param {ProviderUsageSummary} summary
 * @param {UsageTooltipOptions} [options]
 * @returns {string}
 */
export function providerUsageTooltip(provider, summary, options = {}) {
  const usage = summary.breakdown || {};
  const total_only = numeric(summary.total_only_subtotal);
  if (isTotalOnly(usage) || (total_only > 0 && !hasBreakdownFields(usage))) {
    // §6.1: printing `입력 0 · 출력 0 …` beside a non-zero total would state
    // two contradictory things at once. The reader is told the breakdown does
    // not exist instead of being shown an invented one.
    const total_only_lines = [
      `총 ${summary.subtotal.toLocaleString('en-US')}`,
      TOTAL_ONLY_NOTE
    ];
    return usageTooltip(usage, {
      ...options,
      lines: total_only_lines,
      summary
    });
  }
  const details = [
    `입력 ${numeric(usage.input_tokens).toLocaleString('en-US')}`,
    `출력 ${numeric(usage.output_tokens).toLocaleString('en-US')}`
  ];
  if (provider === 'claude') {
    details.push(
      `캐시읽기 ${numeric(usage.cache_read_input_tokens).toLocaleString('en-US')}`,
      `캐시생성 ${numeric(usage.cache_creation_input_tokens).toLocaleString('en-US')}`
    );
  } else {
    details.push(
      `캐시읽기 ${numeric(usage.cache_read_input_tokens).toLocaleString('en-US')}`
    );
    if (provider === 'codex') {
      details.push(
        `캐시쓰기 ${numeric(usage.cache_creation_input_tokens).toLocaleString('en-US')}`
      );
    }
    if (Number.isFinite(usage.reasoning_output_tokens)) {
      details.push(
        `추론출력 ${numeric(usage.reasoning_output_tokens).toLocaleString('en-US')}`
      );
    }
  }
  // The summed part of the subtotal that no field above can explain. Naming it
  // is what keeps the formula line true once a total-only leg is in the tally.
  if (total_only > 0) {
    details.push(`${TOTAL_ONLY_TERM} ${total_only.toLocaleString('en-US')}`);
  }
  const summed_terms =
    provider === 'claude' ? '입력 + 출력 + 캐시읽기 + 캐시생성' : '입력 + 출력';
  const formula_terms =
    total_only > 0 ? `${summed_terms} + ${TOTAL_ONLY_TERM}` : summed_terms;
  const formula = `${providerName(provider)} subtotal = ${formula_terms}`;
  const subset_notes = {
    claude: '',
    codex: '; 캐시읽기·캐시쓰기·추론출력은 subtotal에 포함되지 않는 subset',
    agy: '; 캐시읽기·추론출력은 subtotal에서 제외'
  };
  const lines = [
    formula + subset_notes[provider],
    `총 ${summary.subtotal.toLocaleString('en-US')}`,
    details.join(' · ')
  ];
  return usageTooltip(usage, { ...options, lines, summary });
}

/**
 * A display-ready badge for every provider that actually reported usage. The
 * returned entries deliberately omit a cross-provider total.
 *
 * @param {UsageProjection|UsageRecord|null|undefined} projection
 * @param {UsageTooltipOptions} [options]
 * @returns {Array<{ provider: UsageProvider, label: string, tooltip: string }>}
 */
export function providerUsageBadges(projection, options = {}) {
  /** @type {Array<{ provider: UsageProvider, label: string, tooltip: string }>} */
  const badges = [];
  if (
    !projection ||
    typeof projection !== 'object' ||
    !('providers' in projection) ||
    !projection.providers
  ) {
    return badges;
  }
  for (const provider of USAGE_PROVIDERS) {
    const summary = projection.providers[provider];
    if (!summary) {
      continue;
    }
    const cost = formatCostCompact(summary);
    const parent = projection.roles?.orchestrator?.[provider];
    const parent_cost = formatCost(parent);
    const tooltip = providerUsageTooltip(provider, summary, {
      ...options,
      parent_line: parent
        ? `부모 직접 ${formatSubtotal(parent.subtotal)}${parent_cost ? ` · ${parent_cost}` : ''}`
        : ''
    });
    badges.push({
      provider,
      label: `${providerName(provider)} ${formatSubtotal(summary.subtotal)}${
        cost ? ` · ${cost}` : ''
      }`,
      tooltip
    });
  }
  return badges;
}

/**
 * Merge bead-level projections for a KPI while preserving provider separation.
 *
 * @param {Array<UsageProjection|null|undefined>} projections
 * @returns {UsageProjection|null}
 */
export function mergeUsageProjections(projections) {
  /** @type {Partial<Record<UsageProvider, ProviderUsageSummary>>} */
  const providers = {};
  /** @type {Record<UsageProvider, number>} */
  const costs = { claude: 0, codex: 0, agy: 0 };
  /** @type {Record<UsageProvider, boolean>} */
  const priced = { claude: false, codex: false, agy: false };
  for (const projection of projections) {
    if (!projection || !projection.providers) {
      continue;
    }
    for (const provider of USAGE_PROVIDERS) {
      const summary = projection.providers[provider];
      if (!summary) {
        continue;
      }
      let merged = providers[provider];
      if (!merged) {
        merged = { subtotal: 0, breakdown: {} };
        providers[provider] = merged;
      }
      merged.subtotal += summary.subtotal;
      if (Number.isFinite(summary.total_only_subtotal)) {
        merged.total_only_subtotal =
          numeric(merged.total_only_subtotal) +
          numeric(summary.total_only_subtotal);
      }
      for (const field of USAGE_FIELDS) {
        if (Number.isFinite(summary.breakdown[field])) {
          merged.breakdown[field] =
            numeric(merged.breakdown[field]) +
            numeric(summary.breakdown[field]);
        }
      }
      if (summary.replayed) {
        merged.replayed = true;
      }
      if (summary.partial === true) {
        merged.partial = true;
        merged.partial_reasons = [
          ...new Set([
            ...(merged.partial_reasons || []),
            ...(summary.partial_reasons || [])
          ])
        ];
      }
      if (
        typeof summary.total_cost_usd === 'number' &&
        Number.isFinite(summary.total_cost_usd)
      ) {
        costs[provider] += summary.total_cost_usd;
        priced[provider] = true;
        if (summary.cost_estimated === true) {
          merged.cost_estimated = true;
        }
      }
      if (Number.isFinite(summary.unpriced_leg_count)) {
        merged.unpriced_leg_count =
          numeric(merged.unpriced_leg_count) +
          numeric(summary.unpriced_leg_count);
      }
    }
  }
  for (const provider of USAGE_PROVIDERS) {
    const merged = providers[provider];
    if (merged && priced[provider]) {
      merged.total_cost_usd = costs[provider];
    }
  }
  if (Object.keys(providers).length === 0) {
    return null;
  }
  return { providers, roles: {} };
}

/**
 * Project one outer attempt with its durable nested legs for the detail view.
 *
 * @param {Record<string, any>|null|undefined} attempt
 * @param {ResolvedCatalog|null} [catalog]
 * @returns {UsageProjection|null}
 */
export function projectAttemptUsage(attempt, catalog = null) {
  if (!attempt || typeof attempt !== 'object') {
    return null;
  }
  return sumAttemptUsage(
    { attempt: { ...attempt, bead_id: '__attempt__' } },
    '__attempt__',
    catalog
  );
}

/**
 * Attach this leg's price and basis (§1.2). `price_basis` is set even for an
 * unpriced leg, so a surface can say `단가 없음` beside the legs that DO have a
 * price instead of leaving a silent gap.
 *
 * @param {UsageLeg} leg
 * @param {ResolvedCatalog|null|undefined} catalog
 */
function applyLegPrice(leg, catalog) {
  const price = priceUsage(leg.usage, leg.model, catalog);
  leg.price_basis = price.basis;
  if (price.usd !== null) {
    leg.price_usd = price.usd;
  }
  if (catalog && typeof leg.model === 'string' && price.basis === 'none') {
    leg.partial = true;
    leg.partial_reasons = [
      ...new Set([...(leg.partial_reasons || []), 'price_unknown'])
    ];
  }
}

/**
 * Drop the per-leg markers when NOTHING in the projection could be priced.
 * Marking every leg `단가 없음` on an install that declares no unit price at all
 * would be noise about a feature that is simply not configured; the marker
 * earns its place only where a priced sibling makes the omission meaningful.
 *
 * @param {UsageLeg[]} legs
 */
function stripUnpricedMarkers(legs) {
  if (legs.some((leg) => leg.price_basis !== 'none')) {
    return;
  }
  for (const leg of legs) {
    delete leg.price_basis;
  }
}

/**
 * @param {unknown} runner
 * @returns {UsageProvider}
 */
export function providerForRunner(runner) {
  return runner === 'codex' || runner === 'agy' ? runner : 'claude';
}

/**
 * @returns {{ subtotal: number, breakdown: UsageRecord, total_only: number, legs: UsageLeg[], replayed: boolean, partial_reasons: Set<string>, cost_usd: number, priced_count: number, unpriced_count: number, estimated: boolean }}
 */
function createAccumulator() {
  return {
    subtotal: 0,
    breakdown: usageBreakdown(null),
    total_only: 0,
    legs: [],
    replayed: false,
    partial_reasons: new Set(),
    cost_usd: 0,
    priced_count: 0,
    unpriced_count: 0,
    estimated: false
  };
}

/**
 * @param {{ subtotal: number, breakdown: UsageRecord, total_only: number, legs: UsageLeg[], replayed: boolean, partial_reasons: Set<string>, cost_usd: number, priced_count: number, unpriced_count: number, estimated: boolean }} accumulator
 * @param {UsageLeg} leg
 */
function addLeg(accumulator, leg) {
  accumulator.subtotal += leg.subtotal;
  if (isTotalOnly(leg.usage)) {
    // The leg raised the subtotal but contributes no field below, so remember
    // how much of the subtotal the breakdown cannot account for (UI-1vpv).
    accumulator.total_only += leg.subtotal;
  }
  for (const field of USAGE_FIELDS) {
    if (Number.isFinite(leg.usage[field])) {
      accumulator.breakdown[field] =
        numeric(accumulator.breakdown[field]) + numeric(leg.usage[field]);
    }
  }
  accumulator.legs.push(leg);
  if (leg.replayed === true) {
    accumulator.replayed = true;
    accumulator.partial_reasons.add('replayed');
  }
  if (leg.partial === true) {
    for (const reason of leg.partial_reasons || ['usage_incomplete']) {
      accumulator.partial_reasons.add(reason);
    }
  }
  if (leg.cost_covered === true) {
    return;
  }
  // §1.3: a leg without a unit price is COUNTED, not skipped, so the aggregate
  // can say how much of itself is missing instead of hiding it.
  if (leg.price_basis === undefined || leg.price_basis === 'none') {
    accumulator.unpriced_count += 1;
    return;
  }
  accumulator.priced_count += 1;
  accumulator.cost_usd += numeric(leg.price_usd);
  if (leg.price_basis === 'estimated') {
    accumulator.estimated = true;
  }
}

/**
 * @param {{ subtotal: number, breakdown: UsageRecord, total_only: number, legs: UsageLeg[], replayed: boolean, partial_reasons: Set<string>, cost_usd: number, priced_count: number, unpriced_count: number, estimated: boolean }} accumulator
 * @param {boolean} include_legs
 */
function accumulatorSummary(accumulator, include_legs) {
  /** @type {{ subtotal: number, breakdown: UsageRecord, total_only_subtotal?: number, legs?: UsageLeg[], replayed?: boolean, partial?: boolean, partial_reasons?: string[], total_cost_usd?: number, unpriced_leg_count?: number, cost_estimated?: boolean }} */
  const summary = {
    subtotal: accumulator.subtotal,
    breakdown: accumulator.breakdown
  };
  if (accumulator.priced_count > 0) {
    summary.total_cost_usd = accumulator.cost_usd;
    if (accumulator.estimated) {
      summary.cost_estimated = true;
    }
  }
  if (accumulator.unpriced_count > 0) {
    summary.unpriced_leg_count = accumulator.unpriced_count;
  }
  if (accumulator.total_only > 0) {
    summary.total_only_subtotal = accumulator.total_only;
  }
  if (include_legs) {
    summary.legs = accumulator.legs;
  }
  if (accumulator.replayed) {
    summary.replayed = true;
  }
  if (accumulator.partial_reasons.size > 0) {
    summary.partial = true;
    summary.partial_reasons = [...accumulator.partial_reasons];
  }
  return summary;
}

/**
 * Abbreviate a token count: plain under 1k, one decimal in k, then in M.
 *
 * @param {number} n
 * @returns {string}
 */
function abbreviate(n) {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}k`;
  }
  return String(n);
}

/**
 * The badge label for one usage record, or null when there is nothing to show.
 *
 * @param {UsageRecord|null|undefined} usage
 * @returns {string|null}
 */
export function formatUsageTotal(usage) {
  if (!hasTokens(usage)) {
    return null;
  }
  return `τ ${abbreviate(sumTokens(usage))}`;
}

/**
 * The lane/tile badge: the headline total, with the cost appended when one is
 * known. Cost never REPLACES the token count (UI-tq13 §6) — a column whose
 * number changes scale with the row's state cannot be compared down the column.
 *
 * @param {UsageRecord|null|undefined} usage
 * @returns {string|null}
 */
export function formatUsageTotalWithCost(usage) {
  const label = formatUsageTotal(usage);
  if (!label) {
    return null;
  }
  const cost = formatCostCompact(usage);
  return cost ? `${label} · ${cost}` : label;
}

/**
 * The hover breakdown behind the badge.
 *
 * @param {UsageRecord|null|undefined} usage
 * @param {UsageTooltipOptions} [options]
 * @returns {string}
 */
export function usageTooltip(usage, options = {}) {
  if (!usage || typeof usage !== 'object') {
    return '';
  }
  const parts = [
    `입력 ${numeric(usage.input_tokens).toLocaleString('en-US')}`,
    `출력 ${numeric(usage.output_tokens).toLocaleString('en-US')}`,
    `캐시읽기 ${numeric(usage.cache_read_input_tokens).toLocaleString('en-US')}`,
    `캐시생성 ${numeric(usage.cache_creation_input_tokens).toLocaleString('en-US')}`
  ];
  // The headline first, then the breakdown that explains it (UI-tq13 §3): the
  // badge shows an abbreviated `14.1M`, and the reader who hovers is the one who
  // wants the exact number the abbreviation came from.
  const summary = options.summary || usage;
  const cost = formatCostCompact(summary);
  if (!options.lines && cost && cost !== '단가 없음') {
    parts.push(cost);
  }
  const lines = options.lines
    ? [...options.lines]
    : [`총 ${sumTokens(usage).toLocaleString('en-US')}`, parts.join(' · ')];
  if (options.lines && cost && cost !== '단가 없음') {
    lines.push(cost);
  }
  if (options.direct_session === true) {
    lines.push('집계: 현재 대화 기준 · 워크스페이스 합계 제외');
  } else if (options.scope?.has_native_usage === true) {
    lines.push(
      options.scope.has_included_native_usage === true
        ? '집계: 부모·자식 합계'
        : '집계: 자식 사용량 · 부모 합계 제외'
    );
  }
  lines.push(API_RATE_NOTE);
  if (summary.cost_estimated === true) {
    lines.push(ESTIMATED_COST_NOTE);
  }
  lines.push(...costDetailLines(summary));
  if (options.parent_line) {
    lines.push(options.parent_line);
  }
  if (summary.replayed) {
    lines.push(REPLAYED_NOTE);
  }
  return lines.join('\n');
}

/**
 * Convert the Codex rollout vocabulary used by `codex_children` into the
 * shared projection vocabulary. Cached input and reasoning remain subsets.
 *
 * @param {Record<string, any>|null|undefined} raw
 * @returns {UsageRecord}
 */
function nativeUsageRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  return reportedUsage({
    ...(Number.isFinite(raw.input_tokens)
      ? { input_tokens: raw.input_tokens }
      : {}),
    ...(Number.isFinite(raw.cached_input_tokens)
      ? { cache_read_input_tokens: raw.cached_input_tokens }
      : {}),
    ...(Number.isFinite(raw.cache_write_input_tokens)
      ? { cache_creation_input_tokens: raw.cache_write_input_tokens }
      : {}),
    ...(Number.isFinite(raw.output_tokens)
      ? { output_tokens: raw.output_tokens }
      : {}),
    ...(Number.isFinite(raw.reasoning_output_tokens)
      ? { reasoning_output_tokens: raw.reasoning_output_tokens }
      : {}),
    ...(Number.isFinite(raw.total_tokens)
      ? { total_tokens: raw.total_tokens }
      : {})
  });
}

/**
 * @param {Record<string, any>} attempts
 * @param {string} bead_id
 * @param {ResolvedCatalog|null} [catalog] - Without one, only a CLI-reported cost prices a leg.
 * @returns {UsageProjection|null}
 */
export function sumAttemptUsage(attempts, bead_id, catalog = null) {
  /** @type {Record<UsageProvider, ReturnType<typeof createAccumulator>>} */
  const providers = {
    claude: createAccumulator(),
    codex: createAccumulator(),
    agy: createAccumulator()
  };
  /** @type {Record<UsageRole, Record<UsageProvider, ReturnType<typeof createAccumulator>>>} */
  const roles = {
    orchestrator: {
      claude: createAccumulator(),
      codex: createAccumulator(),
      agy: createAccumulator()
    },
    implementation: {
      claude: createAccumulator(),
      codex: createAccumulator(),
      agy: createAccumulator()
    },
    'review-consult': {
      claude: createAccumulator(),
      codex: createAccumulator(),
      agy: createAccumulator()
    },
    subagent: {
      claude: createAccumulator(),
      codex: createAccumulator(),
      agy: createAccumulator()
    }
  };
  /** @type {Set<string>} */
  const receipt_ids = new Set();
  /** @type {Set<string>} */
  const contribution_scopes = new Set();
  /** @type {Set<string>} */
  const native_sessions = new Set();
  /** @type {Set<string>} */
  const native_turn_scopes = new Set();
  /** @type {Set<string>} */
  const native_scope_ids = new Set();
  /** @type {UsageLeg[]} */
  const priced_legs = [];
  for (const attempt of Object.values(attempts || {})) {
    if (!attempt || attempt.bead_id !== bead_id) {
      continue;
    }
    for (const child of Array.isArray(attempt.codex_children)
      ? attempt.codex_children
      : []) {
      if (
        child &&
        typeof child.thread_id === 'string' &&
        ((Array.isArray(child.usage_segments) &&
          child.usage_segments.length > 0) ||
          hasReportedUsage(nativeUsageRecord(child.usage)))
      ) {
        native_sessions.add(child.thread_id);
        for (const segment of Array.isArray(child.usage_segments)
          ? child.usage_segments
          : []) {
          if (typeof segment?.turn_id === 'string') {
            native_turn_scopes.add(`${child.thread_id}:${segment.turn_id}`);
          }
          if (typeof segment?.scope_id === 'string') {
            native_scope_ids.add(segment.scope_id);
          }
        }
      }
    }
  }
  for (const attempt of Object.values(attempts || {})) {
    if (!attempt || attempt.bead_id !== bead_id) {
      continue;
    }
    const usage_segments = Array.isArray(attempt.usage_segments)
      ? attempt.usage_segments
      : [];
    const has_reported_segment_cost = usage_segments.some(
      /** @param {any} segment */
      (segment) =>
        typeof segment?.usage?.total_cost_usd === 'number' &&
        Number.isFinite(segment.usage.total_cost_usd) &&
        segment.usage.total_cost_usd >= 0
    );
    const outer_usage = attempt.usage;
    if (usage_segments.length === 0 && hasReportedUsage(outer_usage)) {
      const provider = providerForRunner(attempt.runner);
      const usage = reportedUsage(outer_usage);
      /** @type {UsageLeg} */
      const leg = {
        provider,
        role: 'orchestrator',
        attempt_id: String(attempt.attempt_id || ''),
        usage,
        subtotal: providerSubtotal(provider, usage)
      };
      if (usage.replayed === true) {
        leg.replayed = true;
      }
      if (typeof attempt.model === 'string') {
        leg.model = attempt.model;
      } else if (!Number.isFinite(usage.total_cost_usd)) {
        leg.partial = true;
        leg.partial_reasons = ['model_unknown'];
      }
      if (typeof attempt.session_id === 'string') {
        leg.session_id = attempt.session_id;
      }
      applyLegPrice(leg, catalog);
      priced_legs.push(leg);
      addLeg(providers[provider], leg);
      addLeg(roles.orchestrator[provider], leg);
    }
    for (const segment of usage_segments) {
      if (!segment) {
        continue;
      }
      const provider = providerForRunner(attempt.runner);
      const usage = reportedUsage(segment.usage || {});
      if (provider === 'agy' && !hasReportedUsage(usage)) {
        continue;
      }
      const scope_id =
        typeof segment.scope_id === 'string' ? segment.scope_id : null;
      const scope_key = scope_id ? `${provider}:${scope_id}` : null;
      if (scope_key && contribution_scopes.has(scope_key)) {
        continue;
      }
      if (scope_key) {
        contribution_scopes.add(scope_key);
      }
      /** @type {UsageLeg} */
      const leg = {
        provider,
        role: 'orchestrator',
        attempt_id: String(attempt.attempt_id || ''),
        usage,
        subtotal: providerSubtotal(provider, usage)
      };
      if (typeof segment.model === 'string') {
        leg.model = segment.model;
      }
      if (scope_id) {
        leg.scope_id = scope_id;
      }
      if (typeof segment.turn_id === 'string') {
        leg.turn_id = segment.turn_id;
      }
      if (segment.cost_covered === true && has_reported_segment_cost) {
        leg.cost_covered = true;
      } else {
        applyLegPrice(leg, catalog);
      }
      if (segment.partial === true) {
        leg.partial = true;
        leg.partial_reasons = Array.isArray(segment.partial_reasons)
          ? segment.partial_reasons.filter(
              (/** @type {unknown} */ reason) => typeof reason === 'string'
            )
          : ['usage_incomplete'];
      }
      const excluded_from_total = (leg.partial_reasons || []).some((reason) =>
        [
          'attempt_boundary_unproven',
          'response_conflict',
          'owner_conflict'
        ].includes(reason)
      );
      leg.included = !excluded_from_total;
      if (!hasReportedUsage(usage)) {
        leg.cost_covered = true;
      }
      if (
        typeof leg.model !== 'string' &&
        !Number.isFinite(usage.total_cost_usd)
      ) {
        leg.partial = true;
        leg.partial_reasons = [
          ...new Set([...(leg.partial_reasons || []), 'model_unknown'])
        ];
      }
      priced_legs.push(leg);
      addLeg(roles.orchestrator[provider], leg);
      if (excluded_from_total) {
        for (const reason of leg.partial_reasons || []) {
          providers[provider].partial_reasons.add(reason);
        }
      } else {
        addLeg(providers[provider], leg);
      }
    }
    const native_children = Array.isArray(attempt.codex_children)
      ? attempt.codex_children
      : [];
    for (const child of native_children) {
      if (!child || typeof child.thread_id !== 'string') {
        continue;
      }
      const child_segments =
        Array.isArray(child.usage_segments) && child.usage_segments.length > 0
          ? child.usage_segments
          : [];
      if (child_segments.length === 0) {
        const reason = hasReportedUsage(nativeUsageRecord(child.usage))
          ? 'legacy_child_scope'
          : 'usage_missing';
        providers.codex.partial_reasons.add(reason);
        roles.subagent.codex.partial_reasons.add(reason);
        continue;
      }
      native_sessions.add(child.thread_id);
      for (const reason of Array.isArray(child.usage_partial_reasons)
        ? child.usage_partial_reasons
        : []) {
        providers.codex.partial_reasons.add(reason);
        roles.subagent.codex.partial_reasons.add(reason);
      }
      for (const segment of child_segments) {
        const usage = nativeUsageRecord(segment.usage);
        if (!hasReportedUsage(usage)) {
          continue;
        }
        const scope_id =
          typeof segment.scope_id === 'string'
            ? segment.scope_id
            : `thread:${child.thread_id}:legacy`;
        const scope_key = `codex:${scope_id}`;
        if (contribution_scopes.has(scope_key)) {
          continue;
        }
        contribution_scopes.add(scope_key);
        if (typeof segment.turn_id === 'string') {
          native_turn_scopes.add(`${child.thread_id}:${segment.turn_id}`);
        }
        native_scope_ids.add(scope_id);
        /** @type {UsageLeg} */
        const leg = {
          provider: 'codex',
          role: 'subagent',
          attempt_id: String(attempt.attempt_id || ''),
          session_id: child.thread_id,
          scope_id,
          usage,
          subtotal: providerSubtotal('codex', usage)
        };
        if (typeof segment.turn_id === 'string') {
          leg.turn_id = segment.turn_id;
        }
        const model = typeof segment.model === 'string' ? segment.model : null;
        if (typeof model === 'string') {
          leg.model = model;
        } else if (!Number.isFinite(usage.total_cost_usd)) {
          leg.partial = true;
          leg.partial_reasons = ['model_unknown'];
        }
        if (segment.partial === true) {
          leg.partial = true;
          leg.partial_reasons = [
            ...new Set([
              ...(leg.partial_reasons || []),
              ...(Array.isArray(segment.partial_reasons)
                ? segment.partial_reasons
                : []),
              ...(segment.partial === true &&
              !Array.isArray(segment.partial_reasons)
                ? ['usage_incomplete']
                : [])
            ])
          ];
        }
        const excluded_from_total = (leg.partial_reasons || []).some((reason) =>
          [
            'attempt_boundary_unproven',
            'response_conflict',
            'owner_conflict',
            'legacy_child_scope'
          ].includes(reason)
        );
        leg.included = !excluded_from_total;
        applyLegPrice(leg, catalog);
        priced_legs.push(leg);
        addLeg(roles.subagent.codex, leg);
        if (excluded_from_total) {
          for (const reason of leg.partial_reasons || []) {
            providers.codex.partial_reasons.add(reason);
          }
        } else {
          addLeg(providers.codex, leg);
        }
      }
    }
    const usage_legs = Array.isArray(attempt.usage_legs)
      ? attempt.usage_legs
      : [];
    for (const candidate of usage_legs) {
      if (!candidate) {
        continue;
      }
      const leg_provider = /** @type {UsageProvider} */ (candidate.provider);
      if (
        !USAGE_PROVIDERS.includes(leg_provider) ||
        !NESTED_ROLES[leg_provider].includes(candidate.role) ||
        !hasReportedUsage(candidate.usage)
      ) {
        continue;
      }
      const receipt_id =
        typeof candidate.receipt_id === 'string' &&
        candidate.receipt_id.length > 0
          ? candidate.receipt_id
          : null;
      if (!receipt_id || receipt_ids.has(receipt_id)) {
        continue;
      }
      const candidate_session =
        typeof candidate.session_id === 'string'
          ? candidate.session_id
          : typeof candidate.thread_id === 'string'
            ? candidate.thread_id
            : null;
      if (
        leg_provider !== 'agy' &&
        candidate_session &&
        native_sessions.has(candidate_session)
      ) {
        const candidate_scope =
          typeof candidate.scope_id === 'string' ? candidate.scope_id : null;
        const same_turn =
          typeof candidate.turn_id === 'string' &&
          native_turn_scopes.has(`${candidate_session}:${candidate.turn_id}`);
        if (candidate_scope && native_scope_ids.has(candidate_scope)) {
          receipt_ids.add(receipt_id);
          continue;
        }
        if (same_turn || typeof candidate.turn_id !== 'string') {
          providers.codex.partial_reasons.add('native_external_overlap');
          roles.subagent.codex.partial_reasons.add('native_external_overlap');
          receipt_ids.add(receipt_id);
          continue;
        }
      }
      receipt_ids.add(receipt_id);
      const usage = reportedUsage(candidate.usage);
      /** @type {UsageLeg} */
      const leg = {
        provider: leg_provider,
        role: candidate.role,
        attempt_id: String(attempt.attempt_id || ''),
        usage,
        subtotal: providerSubtotal(leg_provider, usage)
      };
      leg.receipt_id = receipt_id;
      if (typeof candidate.agent_type === 'string') {
        leg.agent_type = candidate.agent_type;
      }
      if (typeof candidate.agent_id === 'string') {
        leg.agent_id = candidate.agent_id;
      }
      if (typeof candidate.model === 'string') {
        leg.model = candidate.model;
      } else if (!Number.isFinite(usage.total_cost_usd)) {
        leg.partial = true;
        leg.partial_reasons = ['model_unknown'];
      }
      if (
        typeof candidate.effort === 'string' &&
        candidate.effort.trim().length > 0
      ) {
        leg.effort = candidate.effort;
      }
      if (typeof candidate.session_id === 'string') {
        leg.session_id = candidate.session_id;
      } else if (typeof candidate.thread_id === 'string') {
        leg.session_id = candidate.thread_id;
      }
      if (typeof candidate.turn_id === 'string') {
        leg.turn_id = candidate.turn_id;
      }
      if (
        typeof candidate.completed_at === 'string' ||
        (typeof candidate.completed_at === 'number' &&
          Number.isFinite(candidate.completed_at))
      ) {
        leg.completed_at = candidate.completed_at;
      }
      if (usage.replayed === true) {
        leg.replayed = true;
      }
      if (candidate.partial === true) {
        leg.partial = true;
        leg.partial_reasons = [
          ...new Set([
            ...(leg.partial_reasons || []),
            ...(Array.isArray(candidate.partial_reasons)
              ? candidate.partial_reasons.filter(
                  (/** @type {unknown} */ reason) => typeof reason === 'string'
                )
              : ['usage_incomplete'])
          ])
        ];
      }
      applyLegPrice(leg, catalog);
      priced_legs.push(leg);
      addLeg(providers[leg_provider], leg);
      addLeg(roles[leg.role][leg_provider], leg);
    }
  }
  stripUnpricedMarkers(priced_legs);
  /** @type {Partial<Record<UsageProvider, ProviderUsageSummary>>} */
  const projected_providers = {};
  for (const provider of USAGE_PROVIDERS) {
    const accumulator = providers[provider];
    if (
      accumulator.legs.length === 0 &&
      accumulator.partial_reasons.size === 0
    ) {
      continue;
    }
    projected_providers[provider] = accumulatorSummary(accumulator, false);
  }
  if (Object.keys(projected_providers).length === 0) {
    return null;
  }
  /** @type {Partial<Record<UsageRole, Partial<Record<UsageProvider, RoleUsageSummary>>>>} */
  const projected_roles = {};
  for (const role of /** @type {UsageRole[]} */ ([
    'orchestrator',
    'implementation',
    'review-consult',
    'subagent'
  ])) {
    /** @type {Partial<Record<UsageProvider, RoleUsageSummary>>} */
    const projected_role = {};
    for (const provider of USAGE_PROVIDERS) {
      const accumulator = roles[role][provider];
      if (accumulator.legs.length > 0) {
        projected_role[provider] = {
          ...accumulatorSummary(accumulator, true),
          legs: accumulator.legs
        };
      }
    }
    if (Object.keys(projected_role).length > 0) {
      projected_roles[role] = projected_role;
    }
  }
  return { providers: projected_providers, roles: projected_roles };
}

/**
 * Retain provider totals and the parent rollup used by the usage badges.
 *
 * @param {UsageProjection|null} usage
 * @returns {UsageProjection|null}
 */
export function summarizeUsage(usage) {
  if (!usage) {
    return null;
  }
  const parent = usage.roles.orchestrator;
  if (!parent) {
    return { ...usage, roles: {} };
  }
  const orchestrator = Object.fromEntries(
    Object.entries(parent).map(([provider, summary]) => [
      provider,
      { ...summary, legs: [] }
    ])
  );
  return { ...usage, roles: { orchestrator } };
}
