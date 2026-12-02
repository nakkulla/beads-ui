import { describe, expect, test } from 'vitest';
import { comparisonFindings } from './findings.js';

/** @param {Record<string, any>} [overrides] */
function unit(overrides = {}) {
  return {
    name: 'opus',
    n: 10,
    eligible: true,
    problem_rate: 0.4,
    duration_ms: { mean: 600000, median: 600000 },
    cost_usd: { mean: 10 },
    first_finished_at: Date.parse('2026-10-01'),
    last_finished_at: Date.parse('2026-10-10'),
    ...overrides
  };
}

/**
 * @param {any[]} groups
 * @param {Record<string, any>} [overrides]
 */
function model(groups, overrides = {}) {
  return {
    groups,
    summary: {
      n: 20,
      problem_count: 0,
      problems: {},
      duration_ms: { mean: 600000, median: 600000 },
      unobserved_count: 0,
      ...overrides
    }
  };
}

describe('comparison findings', () => {
  test('compares the two most numerous eligible units using their measured values', () => {
    const input = model([
      unit({
        n: 30,
        name: 'A',
        cost_usd: { mean: 5 },
        duration_ms: { mean: 300000 }
      }),
      unit({ n: 20, name: 'B' }),
      unit({ n: 10, name: 'C' })
    ]);

    const lines = comparisonFindings(input, 'impl_model');

    expect(lines[0]).toContain('A 쪽은 B 쪽보다');
    expect(lines[0]).toContain('$5.00(50%)');
    expect(lines[0]).toContain('5분');
    expect(lines[0]).not.toContain('C');
  });

  test('warns when the two observed periods overlap less than halfway', () => {
    const input = model([
      unit(),
      unit({
        name: 'sol',
        first_finished_at: Date.parse('2026-11-01'),
        last_finished_at: Date.parse('2026-11-10')
      })
    ]);

    const lines = comparisonFindings(input, 'impl_model');

    expect(lines.join(' ')).toContain('10-01~10-10 대 11-01~11-10');
    expect(lines.join(' ')).toContain('시기와 작업 차이가 섞여');
  });

  test('counts a dominant problem kind per task', () => {
    const input = model([], {
      problem_count: 124,
      problems: { review: 109, failed: 20 }
    });

    const lines = comparisonFindings(input, 'impl_model');

    expect(lines.join(' ')).toContain('문제 작업 124건 중 109건이 리뷰 지적');
  });

  test('warns when long tasks pull the mean beyond twice the median', () => {
    const input = model([], { duration_ms: { mean: 130000, median: 60000 } });

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).toContain('몇몇 긴 작업');
  });

  test('explains a single comparable group', () => {
    const input = model([unit()]);

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).toContain('견줄 수 있는 그룹이 하나뿐입니다 — 기간을 넓혀');
  });

  test('reports tasks without an execution record', () => {
    const input = model([], { unobserved_count: 2 });

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).toContain('실행 기록이 없는 작업 2건');
  });

  test('compares first-review and coverage rates of record-only samples', () => {
    const input = model([
      unit({
        name: 'A',
        first_review: { sample: 5, rate: 0.6, inferred: 0 },
        coverage: { sample: 5, rate: 0.875 }
      }),
      unit({
        name: 'B',
        first_review: { sample: 6, rate: 0.5, inferred: 0 },
        coverage: { sample: 6, rate: 0.75 }
      })
    ]);

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).toContain('첫 리뷰 바로 통과율은 A 60%, B 50%입니다.');
    expect(text).toContain('스펙 충족률은 A 88%, B 75%입니다.');
  });

  test('leaves inferred first-review rates out of the comparison', () => {
    const input = model([
      unit({ name: 'A', first_review: { sample: 5, rate: 1, inferred: 2 } }),
      unit({ name: 'B', first_review: { sample: 5, rate: 0.2, inferred: 0 } })
    ]);

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).toContain('첫 리뷰 값은 추정이 섞여 견주지 않았습니다.');
    expect(text).not.toContain('바로 통과율');
  });

  test('compares first reviews of the two largest record-only groups below an inferred one', () => {
    const input = model([
      unit({
        name: 'A',
        n: 30,
        first_review: { sample: 20, rate: 1, inferred: 2 }
      }),
      unit({
        name: 'B',
        n: 20,
        first_review: { sample: 5, rate: 0.6, inferred: 0 }
      }),
      unit({
        name: 'C',
        n: 10,
        first_review: { sample: 5, rate: 0.4, inferred: 0 }
      })
    ]);

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).toContain('첫 리뷰 바로 통과율은 B 60%, C 40%입니다.');
    expect(text).not.toContain('추정이 섞여');
  });

  test('warns when the compared first reviews come from different reviewers', () => {
    const input = model([
      unit({
        name: 'A',
        first_review: {
          sample: 5,
          rate: 0.6,
          inferred: 0,
          reviewers: ['codex']
        }
      }),
      unit({
        name: 'B',
        first_review: { sample: 5, rate: 0.4, inferred: 0, reviewers: ['opus'] }
      })
    ]);

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).toContain(
      '리뷰어가 달라 품질 수치에 리뷰어 차이가 섞여 있습니다.'
    );
  });

  test('omits the reviewer warning when both compared samples share their reviewers', () => {
    const input = model([
      unit({
        name: 'A',
        first_review: {
          sample: 5,
          rate: 0.6,
          inferred: 0,
          reviewers: ['codex']
        },
        coverage: { sample: 5, rate: 0.9, reviewers: ['codex'] }
      }),
      unit({
        name: 'B',
        first_review: {
          sample: 5,
          rate: 0.4,
          inferred: 0,
          reviewers: ['codex']
        },
        coverage: { sample: 5, rate: 0.8, reviewers: ['codex'] }
      })
    ]);

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).not.toContain('리뷰어가 달라');
  });

  test('omits the reviewer warning when no quality column was compared', () => {
    const input = model([
      unit({
        name: 'A',
        first_review: {
          sample: 4,
          rate: 0.6,
          inferred: 0,
          reviewers: ['codex']
        }
      }),
      unit({
        name: 'B',
        first_review: { sample: 4, rate: 0.4, inferred: 0, reviewers: ['opus'] }
      })
    ]);

    const text = comparisonFindings(input, 'impl_model').join(' ');

    expect(text).not.toContain('리뷰어가 달라');
  });

  test.each([
    ['impl_model', '구현 모델마다 맡은 작업이 달라'],
    ['preset', '프리셋마다 맡은 작업이 달라']
  ])('states the limits of comparisons in the %s view', (group_by, warning) => {
    const input = model([]);

    const text = comparisonFindings(input, group_by).join(' ');

    expect(text).toContain(warning);
  });
});
