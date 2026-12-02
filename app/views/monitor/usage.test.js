import { describe, expect, test } from 'vitest';
import { crossRepoTokenTotal, tokenTotalTooltip } from './usage.js';

/**
 * One 완료 아이템's minimal shape `crossRepoTokenTotal()` reads — just the
 * `usage` field `buildLanes()` already attaches via `sumAttemptUsage()`.
 *
 * @param {import('../../utils/token-usage.js').UsageRecord|import('../../utils/token-usage.js').UsageProjection|null|undefined} usage
 * @returns {{ usage: import('../../utils/token-usage.js').UsageRecord|import('../../utils/token-usage.js').UsageProjection|null|undefined }}
 */
function doneItem(usage) {
  return { usage };
}

describe('cross-repo token total (UI-qrfo §7)', () => {
  test('keeps partial cost details in the tooltip of the compact total', () => {
    const items = [
      doneItem({
        providers: {
          claude: {
            subtotal: 10,
            breakdown: { input_tokens: 10 },
            total_cost_usd: 6.1,
            partial: true,
            unpriced_leg_count: 2
          }
        },
        roles: {}
      })
    ];

    const total = crossRepoTokenTotal(items);

    expect(total).toEqual([
      expect.objectContaining({
        label: 'Claude τ 10 · ≈$6.10',
        tooltip: expect.stringContaining(
          '단가 없는 leg 2개\n부분 집계 — 미확정 범위 제외'
        )
      })
    ]);
  });
  test('keeps Claude and Codex totals separate across workspaces', () => {
    const total = crossRepoTokenTotal([
      doneItem({
        providers: {
          claude: {
            subtotal: 15,
            breakdown: { input_tokens: 10, output_tokens: 5 }
          }
        },
        roles: {}
      }),
      doneItem({
        providers: {
          codex: {
            subtotal: 8,
            breakdown: {
              input_tokens: 5,
              output_tokens: 3,
              cache_read_input_tokens: 100
            }
          }
        },
        roles: {}
      })
    ]);

    expect(total).toEqual([
      expect.objectContaining({
        label: 'Claude τ 15',
        tooltip: expect.not.stringMatching(/단가 없는 leg|부분 집계/)
      }),
      expect.objectContaining({
        label: 'Codex τ 8',
        tooltip: expect.not.stringMatching(/단가 없는 leg|부분 집계/)
      })
    ]);
  });

  test('combines agy subtotals across workspaces', () => {
    const items = [12, 34].map((subtotal) =>
      doneItem({
        providers: {
          agy: {
            subtotal,
            breakdown: { input_tokens: subtotal },
            unpriced_leg_count: 1
          }
        },
        roles: {}
      })
    );

    const total = crossRepoTokenTotal(items);

    expect(total).toEqual([
      expect.objectContaining({
        provider: 'agy',
        label: 'agy τ 46 · 단가 없음'
      })
    ]);
  });

  test('sums usage across every repo done row into one total', () => {
    const total = crossRepoTokenTotal([
      doneItem({ input_tokens: 1000, output_tokens: 200 }),
      doneItem({ input_tokens: 800, output_tokens: 0 })
    ]);

    expect(total).toBe('τ 2.0k');
  });

  test('omits the cost when only some of the summed rows reported one', () => {
    const total = crossRepoTokenTotal([
      doneItem({
        input_tokens: 1000,
        output_tokens: 200,
        total_cost_usd: 1.5
      }),
      doneItem({ input_tokens: 800, output_tokens: 0 })
    ]);

    expect(total).toBe('τ 2.0k');
  });

  test('appends the cost when every summed row reported one', () => {
    const total = crossRepoTokenTotal([
      doneItem({
        input_tokens: 1000,
        output_tokens: 200,
        total_cost_usd: 1.5
      }),
      doneItem({
        input_tokens: 800,
        output_tokens: 0,
        total_cost_usd: 2.25
      })
    ]);

    expect(total).toBe('τ 2.0k · $3.75');
  });

  test('renders no total at all when nobody reported usage', () => {
    const total = crossRepoTokenTotal([doneItem(null), doneItem(undefined)]);

    expect(total).toBeNull();
  });

  test('changes when the period-filtered population changes', () => {
    const wide = [
      doneItem({ input_tokens: 1000 }),
      doneItem({ input_tokens: 500 })
    ];
    const narrow = wide.slice(0, 1);

    expect(crossRepoTokenTotal(wide)).toBe('τ 1.5k');
    expect(crossRepoTokenTotal(narrow)).toBe('τ 1.0k');
    expect(crossRepoTokenTotal(wide)).not.toBe(crossRepoTokenTotal(narrow));
  });
});

describe('cross-repo token total tooltip (UI-qrfo §7)', () => {
  test('names the selected period and states the cohort-not-window caveat', () => {
    const tooltip = tokenTotalTooltip('오늘');

    expect(tooltip).toBe(
      '오늘 완료된 이슈들이 생애 전체에 쓴 토큰 누적 (입력+출력+캐시). 이 기간에 소모된 양이 아니다'
    );
  });
});
