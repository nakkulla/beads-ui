import { describe, expect, test } from 'vitest';
import {
  EMPTY_CELL,
  formatCostMedian,
  formatCoverage,
  formatCriteriaLegend,
  formatDateSpan,
  formatDuration,
  formatFactorChip,
  formatFirstReview,
  formatOutcomeText,
  formatPrice,
  formatRate,
  outcomeDotKind,
  sampleNote
} from './format.js';

describe('views/compare/format', () => {
  test('formats ratios and leaves zero baselines without a factor', () => {
    expect(formatFactorChip(41, 10)).toBe('×4.1');
    expect(formatFactorChip(1, 0)).toBe('');
  });

  test('describes enabled criteria and inactive baselines', () => {
    const criteria = {
      failed: { on: true },
      retry: { on: true, include_env: false },
      review: {
        on: true,
        round_min: 2,
        blocking_min: 1,
        minor_min: null
      },
      human: { on: false, include_env_events: false },
      verify: { on: false },
      duration: { on: true, factor: 3 },
      cost: { on: true, factor: 3 },
      pin: { on: false }
    };
    const baselines = {
      duration_ms: { median: null, sample: 4, active: false },
      cost_usd: { median: 2.1, sample: 5, active: true, partial_count: 2 }
    };

    const legend = formatCriteriaLegend(criteria, baselines);

    expect(legend).toContain('재시도·재개(환경 제외)');
    expect(legend).toContain('리뷰 r≥2 또는 b≥1');
    expect(legend).toContain('시간 초과(표본 5건 미만으로 비활성)');
    expect(legend).toContain('비용 > 중앙값 $2.10 ×3 · 부분 집계 표본 2건');
  });

  test.each([
    [
      'landed',
      'closed',
      { pr_url: 'https://github.com/a/b/pull/291' },
      '착지 · PR #291'
    ],
    [
      'landed',
      'closed',
      { pr_url: 'https://github.com/a/b/pull/bad' },
      '착지 · PR'
    ],
    ['landed', 'closed', {}, '착지'],
    ['landed', 'push', { head_sha: '4633cda123456' }, '착지 · push 4633cda'],
    ['landed', 'push', {}, '착지 · push'],
    ['landed', 'no_change', {}, '착지 · 무변경'],
    ['failed', 'timeout', {}, '실패 · timeout'],
    ['failed', null, {}, '실패'],
    ['aborted', 'discarded', {}, '폐기'],
    ['aborted', 'stopped', {}, '중지'],
    ['parked', null, {}, '파킹'],
    ['waiting', null, {}, '대기'],
    ['unknown', null, {}, '미상'],
    ['superseded', 'later_done', {}, '대체됨'],
    ['in_flight', 'pr_open', {}, '진행 중 · PR open'],
    ['in_flight', null, {}, '진행 중']
  ])(
    'formats %s evidence %s as outcome text',
    (kind, evidence, extra, expected) => {
      const row = { outcome: { kind, evidence, ...extra } };

      const text = formatOutcomeText(row);

      expect(text).toBe(expected);
    }
  );

  test.each([
    ['pass', '통과'],
    ['fail', '실패']
  ])('appends verify %s after the outcome', (verify, label) => {
    const row = { outcome: { kind: 'landed', evidence: 'no_change' }, verify };

    const text = formatOutcomeText(row);

    expect(text).toBe(`착지 · 무변경 · verify ${label}`);
  });

  test('renders a missing outcome as unknown', () => {
    expect(formatOutcomeText({})).toBe('미상');
  });

  test.each([
    ['landed', { review: true }, 'landed'],
    ['failed', { retry: true }, 'failed'],
    ['aborted', {}, 'failed'],
    ['parked', { human: true }, 'problem'],
    ['waiting', { retry: true }, 'problem'],
    ['superseded', { failed: true }, 'problem'],
    ['unknown', { review: true }, 'problem'],
    ['in_flight', {}, 'muted'],
    ['superseded', {}, 'muted']
  ])('colors %s using outcome priority', (kind, problems, expected) => {
    const row = { outcome: { kind }, problems };

    const dot = outcomeDotKind(row);

    expect(dot).toBe(expected);
  });

  test('coarsens elapsed time to the unit a preset is compared in', () => {
    expect(formatDuration(45_000)).toBe('45초');
    expect(formatDuration(600_000)).toBe('10분');
    expect(formatDuration(3_960_000)).toBe('1시간 6분');
  });

  test('draws an empty cell for a row with no elapsed time', () => {
    expect(formatDuration(null)).toBe(EMPTY_CELL);
  });

  test('names the unpriced legs beside a partial price', () => {
    expect(formatPrice({ total_cost_usd: 1.234, unpriced_leg_count: 2 })).toBe(
      '$1.23 (+2 leg 단가 없음)'
    );
  });

  test('marks a known partial price', () => {
    expect(formatPrice({ total_cost_usd: 1.234, partial: true })).toBe(
      '$1.23 · 부분 집계'
    );
  });

  test('draws an empty price cell when nothing could be priced', () => {
    expect(formatPrice(null)).toBe(EMPTY_CELL);
    expect(formatPrice({ total_cost_usd: null })).toBe(EMPTY_CELL);
  });

  test('suffixes a median with its sample only when rows are missing', () => {
    expect(sampleNote({ sample: 3, total: 5 })).toBe('n=3/5');
    expect(sampleNote({ sample: 5, total: 5 })).toBe('');
    expect(sampleNote({ sample: 0, total: 5 })).toBe('');
  });

  test('renders rates and cost medians', () => {
    expect(formatRate(0.666)).toBe('67%');
    expect(formatRate(null)).toBe(EMPTY_CELL);
    expect(formatCostMedian(1.5)).toBe('$1.50');
    expect(formatCostMedian(null)).toBe(EMPTY_CELL);
  });

  test('writes the findings beside a recorded first-review verdict', () => {
    const first_review = {
      verdict: 'revise',
      source: 'record',
      blocking: 2,
      minor: 1
    };

    const text = formatFirstReview(first_review);

    expect(text).toBe('반려 · 차단 2 · 경미 1');
  });

  test.each([
    [{ verdict: 'pass', source: 'inferred' }, '통과'],
    [{ verdict: 'unknown', source: 'inferred' }, '판정 모름'],
    [null, EMPTY_CELL]
  ])(
    'writes an inferred or missing first review %o as %s',
    (value, expected) => {
      const text = formatFirstReview(value);

      expect(text).toBe(expected);
    }
  );

  test('writes the spec coverage counts of a task', () => {
    const text = formatCoverage({ met: 14, partial: 1, missing: 1 });

    expect(text).toBe('충족 14 · 부분 1 · 누락 1');
  });

  test('draws an empty coverage cell without a comparison', () => {
    const text = formatCoverage(null);

    expect(text).toBe(EMPTY_CELL);
  });

  test('writes the finish span of a group as month-day', () => {
    const text = formatDateSpan(
      Date.parse('2026-10-01T12:00:00Z'),
      Date.parse('2026-10-10T12:00:00Z')
    );

    expect(text).toBe('10-01~10-10');
  });
});
