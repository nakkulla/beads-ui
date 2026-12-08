import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, expect, test } from 'vitest';
import agy_fixture from '../../server/worker/__fixtures__/agy-result-usage.json' with { type: 'json' };
import { resolveCatalog } from '../../server/worker/runner-catalog.js';
import { liftUsage } from '../../server/worker/runner/agy.js';
import {
  foldCodexAttemptUsage,
  foldSessionObservation
} from '../../server/worker/session-observation.js';
import { usageReceiptInboxDir } from '../../server/worker/state-paths.js';
import {
  ensureUsageReceiptInbox,
  readAttemptUsageReceipts
} from '../../server/worker/usage-receipts.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  costDetailLines,
  formatCost,
  formatCostCompact,
  formatUsageTotal,
  formatUsageTotalWithCost,
  mergeUsageProjections,
  projectAttemptUsage,
  providerUsageBadges,
  providerUsageTooltip,
  sumAttemptUsage,
  usageTooltip
} from './token-usage.js';

describe('views/worker usage formatting (UI-raqh §1)', () => {
  test.each([
    [{ total_cost_usd: 6.1 }, '$6.10'],
    [{ total_cost_usd: 6.1, partial: true }, '≈$6.10'],
    [{ total_cost_usd: 6.1, unpriced_leg_count: 2 }, '≈$6.10'],
    [{ total_cost_usd: 0 }, '$0.00'],
    [{ unpriced_leg_count: 2 }, '단가 없음'],
    [{ total_cost_usd: NaN, unpriced_leg_count: 1 }, '단가 없음'],
    [{ partial: true }, null],
    [null, null],
    [undefined, null]
  ])('formats compact cost for %j', (summary, expected) => {
    const label = formatCostCompact(summary);

    expect(label).toBe(expected);
  });

  test.each([
    [null, []],
    [{ total_cost_usd: 6.1 }, []],
    [{ unpriced_leg_count: 2 }, ['단가 없는 leg 2개']],
    [{ partial: true }, ['부분 집계 — 미확정 범위 제외']],
    [
      {
        partial: true,
        unpriced_leg_count: 1,
        partial_reasons: ['model_unknown', 'usage_missing']
      },
      ['단가 없는 leg 1개', '부분 집계 — 모델 미확정 · 사용량 미관측']
    ]
  ])('explains incomplete cost for %j', (summary, expected) => {
    const lines = costDetailLines(summary);

    expect(lines).toEqual(expected);
  });

  test.each([
    [{}, []],
    [{ scope: { has_native_usage: false } }, []],
    [
      { scope: { has_native_usage: true } },
      ['집계: 자식 사용량 · 부모 합계 제외']
    ],
    [
      { scope: { has_native_usage: true, has_included_native_usage: true } },
      ['집계: 부모·자식 합계']
    ],
    [
      {
        direct_session: true,
        scope: { has_native_usage: true, has_included_native_usage: true }
      },
      ['집계: 현재 대화 기준 · 워크스페이스 합계 제외']
    ]
  ])('emits only the evidenced usage scope for %j', (options, expected) => {
    const lines = usageTooltip({ input_tokens: 10 }, options).split('\n');

    expect(lines.filter((line) => line.startsWith('집계:'))).toEqual(expected);
  });

  test('orders raw usage details, scope, rate and partial recovery notes', () => {
    const usage = {
      input_tokens: 10,
      total_cost_usd: 6.1,
      partial: true,
      unpriced_leg_count: 1,
      replayed: true
    };

    const lines = usageTooltip(usage, { direct_session: true }).split('\n');

    expect(lines).toEqual([
      '총 10',
      '입력 10 · 출력 0 · 캐시읽기 0 · 캐시생성 0 · ≈$6.10',
      '집계: 현재 대화 기준 · 워크스페이스 합계 제외',
      '환산: USD · Standard · short context · 5분 cache write 기준',
      '단가 없는 leg 1개',
      '부분 집계 — 미확정 범위 제외',
      '서버 재시작 복구 — 부분 집계'
    ]);
  });

  test('orders provider scope and pricing notes before parent and recovery details', () => {
    const projection = {
      providers: {
        claude: {
          subtotal: 10,
          breakdown: { input_tokens: 10 },
          total_cost_usd: 6.1,
          partial: true,
          unpriced_leg_count: 1,
          replayed: true
        }
      },
      roles: {
        orchestrator: {
          claude: { subtotal: 5, breakdown: { input_tokens: 5 }, legs: [] }
        }
      }
    };

    const [badge] = providerUsageBadges(projection, {
      scope: { has_native_usage: true, has_included_native_usage: true }
    });

    expect(badge.tooltip.split('\n')).toEqual([
      'Claude subtotal = 입력 + 출력 + 캐시읽기 + 캐시생성',
      '총 10',
      '입력 10 · 출력 0 · 캐시읽기 0 · 캐시생성 0',
      '≈$6.10',
      '집계: 부모·자식 합계',
      '환산: USD · Standard · short context · 5분 cache write 기준',
      '단가 없는 leg 1개',
      '부분 집계 — 미확정 범위 제외',
      '부모 직접 τ 5',
      '서버 재시작 복구 — 부분 집계'
    ]);
  });
  test('keeps adjacent attempt windows distinct in attempt and Bead totals', () => {
    const records = [
      { type: 'session_meta', payload: { id: 'root' } },
      {
        timestamp: '2026-09-15T00:00:00.000Z',
        type: 'turn_context',
        payload: { turn_id: 't', model: 'astra' }
      },
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't',
          response_id: 'r1',
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        timestamp: '2026-09-15T00:00:10.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't',
          response_id: 'r2',
          usage: { input_tokens: 20, output_tokens: 2 }
        }
      }
    ];
    const start = Date.parse('2026-09-15T00:00:00.000Z');
    const boundary = Date.parse('2026-09-15T00:00:05.000Z');
    const end = Date.parse('2026-09-15T00:00:15.000Z');
    const first_segments = foldCodexAttemptUsage(records, start, boundary);
    const second_segments = foldCodexAttemptUsage(records, boundary, end);
    const attempts = {
      first: {
        attempt_id: 'first',
        bead_id: 'UI-window',
        runner: 'codex',
        usage_segments: first_segments
      },
      second: {
        attempt_id: 'second',
        bead_id: 'UI-window',
        runner: 'codex',
        usage_segments: second_segments
      }
    };

    expect(projectAttemptUsage(attempts.first)?.providers.codex?.subtotal).toBe(
      11
    );
    expect(
      projectAttemptUsage(attempts.second)?.providers.codex?.subtotal
    ).toBe(22);
    expect(
      sumAttemptUsage(attempts, 'UI-window')?.providers.codex?.subtotal
    ).toBe(33);
    expect(first_segments[0].scope_id).not.toBe(second_segments[0].scope_id);
    expect(/** @type {any} */ (second_segments[0]).observed_from).toBe(
      boundary
    );
  });

  test('excludes cumulative turn completions without direct response attribution', () => {
    const records = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'astra' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 0 } },
      { type: 'turn_context', payload: { turn_id: 't2', model: 'astra' } },
      { type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 0 } }
    ];
    const usage_segments = foldCodexAttemptUsage(records, null, null);

    const projection = projectAttemptUsage({
      attempt_id: 'cumulative',
      runner: 'codex',
      usage_segments
    });

    expect(projection?.roles.orchestrator?.codex?.subtotal).toBe(30);
    expect(projection?.providers.codex?.subtotal).toBe(0);
    expect(projection?.providers.codex?.partial_reasons).toContain(
      'attempt_boundary_unproven'
    );
  });
  test('sums input and output into a k-abbreviated total', () => {
    const label = formatUsageTotal({ input_tokens: 8420, output_tokens: 3910 });

    expect(label).toBe('τ 12.3k');
  });

  test('leaves a sub-thousand total unabbreviated', () => {
    const label = formatUsageTotal({ input_tokens: 600, output_tokens: 340 });

    expect(label).toBe('τ 940');
  });

  test('abbreviates a million-scale total with M', () => {
    const label = formatUsageTotal({
      input_tokens: 1_200_000,
      output_tokens: 30_000
    });

    expect(label).toBe('τ 1.2M');
  });

  test('includes the cache fields in the headline total (UI-tq13 §1)', () => {
    const label = formatUsageTotal({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 999_999,
      cache_creation_input_tokens: 999_999
    });

    expect(label).toBe('τ 2.0M');
  });

  test('returns null for a missing usage record', () => {
    expect(formatUsageTotal(null)).toBe(null);
  });

  test('returns null when no token field is present', () => {
    expect(formatUsageTotal({ total_cost_usd: 0.4 })).toBe(null);
  });

  test('draws a badge for a record carrying only cache counts (UI-tq13 §2)', () => {
    const label = formatUsageTotal({
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 1000
    });

    expect(label).toBe('τ 5.0k');
  });

  test('appends the cost to the lane badge when one was reported', () => {
    const label = formatUsageTotalWithCost({
      input_tokens: 8420,
      output_tokens: 3910,
      total_cost_usd: 12.339
    });

    expect(label).toBe('τ 12.3k · $12.34');
  });

  test('keeps a small non-zero API conversion visible', () => {
    const label = formatUsageTotalWithCost({
      input_tokens: 100,
      output_tokens: 10,
      total_cost_usd: 0.00066
    });

    expect(label).toBe('τ 110 · $0.00066');
  });

  test('leaves the lane badge cost-free when none was reported', () => {
    const label = formatUsageTotalWithCost({
      input_tokens: 8420,
      output_tokens: 3910
    });

    expect(label).toBe('τ 12.3k');
  });

  test('returns null from the lane badge when no token field is present', () => {
    expect(formatUsageTotalWithCost({ total_cost_usd: 0.4 })).toBe(null);
  });

  test('spells out every field in the tooltip', () => {
    const title = usageTooltip({
      input_tokens: 8420,
      output_tokens: 3910,
      cache_read_input_tokens: 214300,
      cache_creation_input_tokens: 12800,
      total_cost_usd: 0.42
    });

    expect(title).toBe(
      '총 239,430\n입력 8,420 · 출력 3,910 · 캐시읽기 214,300 · 캐시생성 12,800 · $0.42\n환산: USD · Standard · short context · 5분 cache write 기준'
    );
  });

  test('omits the cost from the tooltip when none was reported', () => {
    const title = usageTooltip({ input_tokens: 10, output_tokens: 5 });

    expect(title).toBe(
      '총 15\n입력 10 · 출력 5 · 캐시읽기 0 · 캐시생성 0\n환산: USD · Standard · short context · 5분 cache write 기준'
    );
  });

  test('labels a restart-recovered tally as partial (UI-ediw)', () => {
    const title = usageTooltip({
      input_tokens: 10,
      output_tokens: 5,
      replayed: true
    });

    expect(title).toBe(
      '총 15\n입력 10 · 출력 5 · 캐시읽기 0 · 캐시생성 0\n환산: USD · Standard · short context · 5분 cache write 기준\n서버 재시작 복구 — 부분 집계'
    );
  });

  test('leaves the badge total unchanged for a replayed tally', () => {
    const label = formatUsageTotal({
      input_tokens: 8420,
      output_tokens: 3910,
      replayed: true
    });

    expect(label).toBe('τ 12.3k');
  });
});

describe('summed attempt usage (UI-d7pw §1)', () => {
  test('sums every attempt recorded for a bead', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        usage: { input_tokens: 1, output_tokens: 10 }
      },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-1',
        usage: { input_tokens: 2, output_tokens: 20 }
      }
    };

    expect(
      sumAttemptUsage(attempts, 'UI-1')?.providers.claude?.breakdown
    ).toMatchObject({
      input_tokens: 3,
      output_tokens: 30
    });
  });

  test('skips an attempt with no usage but keeps the others', () => {
    const attempts = {
      a1: { attempt_id: 'a1', bead_id: 'UI-1', usage: { input_tokens: 1 } },
      a2: { attempt_id: 'a2', bead_id: 'UI-1', usage: null }
    };

    expect(
      sumAttemptUsage(attempts, 'UI-1')?.providers.claude?.breakdown
    ).toMatchObject({
      input_tokens: 1
    });
  });

  test('ignores attempts of other beads', () => {
    const attempts = {
      a1: { attempt_id: 'a1', bead_id: 'UI-2', usage: { input_tokens: 9 } }
    };

    expect(sumAttemptUsage(attempts, 'UI-1')).toBe(null);
  });

  test('returns null for an empty attempts map', () => {
    expect(sumAttemptUsage({}, 'UI-1')).toBe(null);
  });

  test('returns null when every attempt reported no token field', () => {
    const attempts = {
      a1: { attempt_id: 'a1', bead_id: 'UI-1', usage: { total_cost_usd: 0.4 } },
      a2: { attempt_id: 'a2', bead_id: 'UI-1', usage: null }
    };

    expect(sumAttemptUsage(attempts, 'UI-1')).toBe(null);
  });

  test('sums the cost when every summed attempt reported one', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        usage: { input_tokens: 1, total_cost_usd: 0.25 }
      },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-1',
        usage: { input_tokens: 2, total_cost_usd: 0.75 }
      }
    };

    expect(
      sumAttemptUsage(attempts, 'UI-1')?.providers.claude?.total_cost_usd
    ).toBe(1);
  });

  test('sums the priced attempts and counts the unpriced one (preset-compare §1.3)', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        usage: { input_tokens: 1, total_cost_usd: 0.25 }
      },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-1',
        usage: { input_tokens: 2, total_cost_usd: 0.75 }
      },
      a3: { attempt_id: 'a3', bead_id: 'UI-1', usage: { input_tokens: 4 } }
    };

    const total = sumAttemptUsage(attempts, 'UI-1');

    expect(total?.providers.claude?.total_cost_usd).toBe(1);
    expect(total?.providers.claude?.unpriced_leg_count).toBe(1);
    expect(total?.providers.claude?.breakdown.input_tokens).toBe(7);
  });

  test('counts a usage-less attempt as neither summed nor cost-missing', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        usage: { input_tokens: 1, total_cost_usd: 0.5 }
      },
      a2: { attempt_id: 'a2', bead_id: 'UI-1', usage: null }
    };

    expect(
      sumAttemptUsage(attempts, 'UI-1')?.providers.claude?.total_cost_usd
    ).toBe(0.5);
  });

  test('omits the cost when no attempt reported one', () => {
    const attempts = {
      a1: { attempt_id: 'a1', bead_id: 'UI-1', usage: { input_tokens: 1 } }
    };

    expect(
      sumAttemptUsage(attempts, 'UI-1')?.providers.claude
    ).not.toHaveProperty('total_cost_usd');
  });

  test('propagates replayed when any summed attempt carried it', () => {
    const attempts = {
      a1: { attempt_id: 'a1', bead_id: 'UI-1', usage: { input_tokens: 1 } },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-1',
        usage: { input_tokens: 2, replayed: true }
      }
    };

    expect(sumAttemptUsage(attempts, 'UI-1')?.providers.claude?.replayed).toBe(
      true
    );
  });

  test('sums the cache fields alongside the headline fields', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        usage: { input_tokens: 1, cache_read_input_tokens: 100 }
      },
      a2: {
        attempt_id: 'a2',
        bead_id: 'UI-1',
        usage: { input_tokens: 1, cache_read_input_tokens: 200 }
      }
    };

    expect(
      sumAttemptUsage(attempts, 'UI-1')?.providers.claude?.breakdown
        .cache_read_input_tokens
    ).toBe(300);
  });
});

describe('provider and role usage projection (UI-orfj Phase 1)', () => {
  test('separates Claude and Codex subtotals without a provider grand total', () => {
    const attempts = {
      claude: {
        attempt_id: 'claude',
        bead_id: 'UI-1',
        runner: 'claude',
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4,
          total_cost_usd: 0.5
        }
      },
      codex: {
        attempt_id: 'codex',
        bead_id: 'UI-1',
        runner: 'codex',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 9,
          reasoning_output_tokens: 8
        }
      }
    };

    const projected = sumAttemptUsage(attempts, 'UI-1');

    expect(projected?.providers).toMatchObject({
      claude: {
        subtotal: 10,
        breakdown: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4
        },
        total_cost_usd: 0.5
      },
      codex: {
        subtotal: 15,
        breakdown: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 9,
          reasoning_output_tokens: 8
        }
      }
    });
    expect(projected).not.toHaveProperty('total');
  });

  test('projects outer usage and deduplicated nested receipts into role legs', () => {
    const attempts = {
      outer: {
        attempt_id: 'outer',
        bead_id: 'UI-1',
        runner: 'claude',
        model: 'gpt-5.6-sol',
        session_id: 'outer-session',
        usage: { input_tokens: 3 },
        usage_legs: [
          {
            receipt_id: 'r-implementation',
            provider: 'codex',
            role: 'implementation',
            model: 'gpt-5.6-terra',
            effort: 'high',
            session_id: 'thread-implementation',
            turn_id: 'turn-implementation',
            completed_at: '2026-08-11T00:00:00.000Z',
            usage: { input_tokens: 10, output_tokens: 2 }
          },
          {
            receipt_id: 'r-review',
            provider: 'codex',
            role: 'review-consult',
            model: 'gpt-5.6-luna',
            thread_id: 'thread-review',
            turn_id: 'turn-review',
            completed_at: '2026-08-11T00:01:00.000Z',
            usage: { input_tokens: 20, output_tokens: 2 }
          }
        ]
      },
      duplicate: {
        attempt_id: 'duplicate',
        bead_id: 'UI-1',
        usage_legs: [
          {
            receipt_id: 'r-implementation',
            provider: 'codex',
            role: 'implementation',
            usage: { input_tokens: 10, output_tokens: 2 }
          }
        ]
      }
    };

    const projected = sumAttemptUsage(attempts, 'UI-1');

    expect(projected?.roles.orchestrator?.claude?.legs).toEqual([
      expect.objectContaining({
        model: 'gpt-5.6-sol',
        session_id: 'outer-session'
      })
    ]);
    expect(projected?.roles.implementation?.codex).toMatchObject({
      subtotal: 12,
      legs: [
        {
          receipt_id: 'r-implementation',
          model: 'gpt-5.6-terra',
          effort: 'high',
          session_id: 'thread-implementation',
          turn_id: 'turn-implementation',
          completed_at: '2026-08-11T00:00:00.000Z'
        }
      ]
    });
    expect(projected?.roles['review-consult']?.codex).toMatchObject({
      subtotal: 22,
      legs: [
        {
          receipt_id: 'r-review',
          model: 'gpt-5.6-luna',
          session_id: 'thread-review',
          turn_id: 'turn-review',
          completed_at: '2026-08-11T00:01:00.000Z'
        }
      ]
    });
  });

  test('omits effort from a projected nested leg when it is absent', () => {
    const projected = sumAttemptUsage(
      {
        outer: {
          attempt_id: 'outer',
          bead_id: 'UI-1',
          usage_legs: [
            {
              receipt_id: 'r-1',
              provider: 'codex',
              role: 'implementation',
              usage: { input_tokens: 1 }
            }
          ]
        }
      },
      'UI-1'
    );

    expect(projected?.roles.implementation?.codex?.legs[0]).not.toHaveProperty(
      'effort'
    );
  });

  test('omits historical absent reasoning from an aggregate breakdown', () => {
    const projected = sumAttemptUsage(
      {
        codex: {
          attempt_id: 'codex',
          bead_id: 'UI-1',
          runner: 'codex',
          usage: { input_tokens: 3, output_tokens: 1 }
        }
      },
      'UI-1'
    );

    expect(projected?.providers.codex?.breakdown).not.toHaveProperty(
      'reasoning_output_tokens'
    );
  });

  test('preserves explicit zero reasoning in an aggregate breakdown', () => {
    const projected = sumAttemptUsage(
      {
        codex: {
          attempt_id: 'codex',
          bead_id: 'UI-1',
          runner: 'codex',
          usage: {
            input_tokens: 3,
            output_tokens: 1,
            reasoning_output_tokens: 0
          }
        }
      },
      'UI-1'
    );

    expect(projected?.providers.codex?.breakdown).toHaveProperty(
      'reasoning_output_tokens',
      0
    );
  });

  test('omits a nested leg without a nonempty receipt id', () => {
    const projected = sumAttemptUsage(
      {
        outer: {
          attempt_id: 'outer',
          bead_id: 'UI-1',
          usage: { input_tokens: 1 },
          usage_legs: [
            {
              receipt_id: '',
              provider: 'codex',
              role: 'implementation',
              usage: { input_tokens: 10, output_tokens: 2 }
            }
          ]
        }
      },
      'UI-1'
    );

    expect(projected?.providers).not.toHaveProperty('codex');
    expect(projected?.roles).not.toHaveProperty('implementation');
  });

  test('reports a partial Claude cost beside the count of unpriced legs', () => {
    const attempts = {
      priced: {
        attempt_id: 'priced',
        bead_id: 'UI-1',
        usage: { input_tokens: 1, total_cost_usd: 0.5 }
      },
      unpriced: {
        attempt_id: 'unpriced',
        bead_id: 'UI-1',
        usage: { input_tokens: 2 }
      }
    };

    const projected = sumAttemptUsage(attempts, 'UI-1');

    expect(projected?.providers.claude?.total_cost_usd).toBe(0.5);
    expect(projected?.providers.claude?.unpriced_leg_count).toBe(1);
  });

  test('keeps explicit zero, replayed, and resumed outer attempts distinct from absent usage', () => {
    const attempts = {
      original: {
        attempt_id: 'original',
        bead_id: 'UI-1',
        runner: 'codex',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 50,
          replayed: true
        }
      },
      resumed: {
        attempt_id: 'resumed',
        bead_id: 'UI-1',
        runner: 'codex',
        resumed_from: 'original',
        usage: { input_tokens: 3 }
      },
      absent: {
        attempt_id: 'absent',
        bead_id: 'UI-1',
        runner: 'codex',
        usage: null
      }
    };

    const projected = sumAttemptUsage(attempts, 'UI-1');

    expect(projected?.providers.codex).toMatchObject({
      subtotal: 3,
      replayed: true,
      breakdown: { cache_read_input_tokens: 50 }
    });
    expect(projected?.roles.orchestrator?.codex?.legs).toHaveLength(2);
  });
});

describe('claude subagent legs (UI-2mpn §5.5)', () => {
  /**
   * @param {Partial<Record<string, any>>} [over]
   * @returns {Record<string, any>}
   */
  function attemptWithSubagent(over = {}) {
    return {
      outer: {
        attempt_id: 'outer',
        bead_id: 'UI-1',
        runner: 'claude',
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4
        },
        usage_legs: [
          {
            receipt_id: 'toolu_01AgentAAAAAAAAAAAAAAAA',
            provider: 'claude',
            role: 'subagent',
            agent_type: 'general-purpose',
            agent_id: 'agt_9f3c21d4c0',
            model: 'claude-sonnet-4-5-20250929',
            session_id: 'toolu_01AgentAAAAAAAAAAAAAAAA',
            turn_id: 'toolu_01AgentAAAAAAAAAAAAAAAA',
            effort: null,
            usage: {
              input_tokens: 30,
              output_tokens: 200,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 100,
              reasoning_output_tokens: 0
            },
            completed_at: 3000
          }
        ],
        ...over
      }
    };
  }

  test('adds a subagent receipt to the Claude headline', () => {
    const projected = sumAttemptUsage(attemptWithSubagent(), 'UI-1');

    expect(projected?.providers.claude?.subtotal).toBe(1340);
  });

  test('leaves the Codex headline untouched by a subagent receipt', () => {
    const projected = sumAttemptUsage(attemptWithSubagent(), 'UI-1');

    expect(projected?.providers.codex).toBeUndefined();
  });

  test('projects the receipt into a subagent role leg', () => {
    const projected = sumAttemptUsage(attemptWithSubagent(), 'UI-1');

    expect(projected?.roles.subagent?.claude?.legs).toEqual([
      {
        provider: 'claude',
        role: 'subagent',
        attempt_id: 'outer',
        receipt_id: 'toolu_01AgentAAAAAAAAAAAAAAAA',
        agent_type: 'general-purpose',
        agent_id: 'agt_9f3c21d4c0',
        model: 'claude-sonnet-4-5-20250929',
        session_id: 'toolu_01AgentAAAAAAAAAAAAAAAA',
        turn_id: 'toolu_01AgentAAAAAAAAAAAAAAAA',
        completed_at: 3000,
        usage: {
          input_tokens: 30,
          output_tokens: 200,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 100,
          reasoning_output_tokens: 0
        },
        subtotal: 1330
      }
    ]);
  });

  test('makes no role leg for a session that reported no receipt', () => {
    const attempts = attemptWithSubagent({ usage_legs: [] });

    const projected = sumAttemptUsage(attempts, 'UI-1');

    expect(projected?.roles.subagent).toBeUndefined();
    expect(projected?.providers.claude?.subtotal).toBe(10);
  });

  test('skips a claude leg whose role belongs to codex', () => {
    const attempts = attemptWithSubagent();
    attempts.outer.usage_legs[0].role = 'implementation';

    const projected = sumAttemptUsage(attempts, 'UI-1');

    expect(projected?.providers.claude?.subtotal).toBe(10);
  });

  test('counts a repeated receipt id once', () => {
    const attempts = attemptWithSubagent();
    attempts.outer.usage_legs.push({ ...attempts.outer.usage_legs[0] });

    const projected = sumAttemptUsage(attempts, 'UI-1');

    expect(projected?.providers.claude?.subtotal).toBe(1340);
  });
});

describe('total-only subagent legs (UI-1663 §6.1)', () => {
  const FOUR_FIELD_BREAKDOWN = {
    input_tokens: 1,
    output_tokens: 2,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 4
  };

  /**
   * @returns {Record<string, any>}
   */
  function attemptWithBackgroundSubagent() {
    return {
      outer: {
        attempt_id: 'outer',
        bead_id: 'UI-1',
        runner: 'claude',
        usage: { ...FOUR_FIELD_BREAKDOWN },
        usage_legs: [
          {
            receipt_id: 'toolu_01AgentBGBGBGBGBGBGBG',
            provider: 'claude',
            role: 'subagent',
            agent_type: 'Explore',
            agent_id: 'agt_7d21ba90ff',
            model: 'claude-sonnet-4-5-20250929',
            session_id: 'toolu_01AgentBGBGBGBGBGBGBG',
            turn_id: 'toolu_01AgentBGBGBGBGBGBGBG',
            effort: null,
            usage: { total_tokens: 219570 },
            completed_at: 3000
          }
        ]
      }
    };
  }

  test('takes total_tokens as the subtotal of a total-only leg', () => {
    const projected = sumAttemptUsage(attemptWithBackgroundSubagent(), 'UI-1');

    expect(projected?.roles.subagent?.claude?.legs[0].subtotal).toBe(219570);
  });

  test('adds a total-only leg to the Claude headline', () => {
    const projected = sumAttemptUsage(attemptWithBackgroundSubagent(), 'UI-1');

    expect(projected?.providers.claude?.subtotal).toBe(219580);
  });

  test('leaves the four-field breakdown untouched by a total-only leg', () => {
    const projected = sumAttemptUsage(attemptWithBackgroundSubagent(), 'UI-1');

    expect(projected?.providers.claude?.breakdown).toEqual(
      FOUR_FIELD_BREAKDOWN
    );
  });

  test('states that a total-only record reports no breakdown', () => {
    const tooltip = providerUsageTooltip('claude', {
      subtotal: 219570,
      breakdown: { total_tokens: 219570 }
    });

    expect(tooltip).toBe(
      '총 219,570\n분해 없음 — 총량만 보고됨\n환산: USD · Standard · short context · 5분 cache write 기준'
    );
  });

  test('omits the zeroed fields and the formula from a total-only tooltip', () => {
    const tooltip = providerUsageTooltip('claude', {
      subtotal: 219570,
      breakdown: { total_tokens: 219570 }
    });

    expect(tooltip).not.toContain('입력 0');
    expect(tooltip).not.toContain('Claude subtotal =');
  });

  test('keeps the four-field tooltip unchanged', () => {
    const tooltip = providerUsageTooltip('claude', {
      subtotal: 10,
      breakdown: { ...FOUR_FIELD_BREAKDOWN }
    });

    expect(tooltip).toBe(
      'Claude subtotal = 입력 + 출력 + 캐시읽기 + 캐시생성\n총 10\n입력 1 · 출력 2 · 캐시읽기 3 · 캐시생성 4\n환산: USD · Standard · short context · 5분 cache write 기준'
    );
  });
});

describe('total-only legs inside an aggregate tooltip (UI-1vpv)', () => {
  const FOUR_FIELD_BREAKDOWN = {
    input_tokens: 10,
    output_tokens: 20,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 40
  };

  /**
   * @param {Record<string, any>|null} outer_usage
   * @returns {Record<string, any>}
   */
  function attemptWith(outer_usage) {
    return {
      outer: {
        attempt_id: 'outer',
        bead_id: 'UI-1',
        runner: 'claude',
        usage: outer_usage,
        usage_legs: [
          {
            receipt_id: 'toolu_01AgentBGBGBGBGBGBGBG',
            provider: 'claude',
            role: 'subagent',
            usage: { total_tokens: 900 }
          }
        ]
      }
    };
  }

  /**
   * The tokens the tooltip actually lists, in the order it prints them.
   *
   * @param {string} tooltip
   * @returns {number[]}
   */
  function listedValues(tooltip) {
    const detail = tooltip.split('\n').find((line) => line.includes(' · '));
    if (!detail) {
      return [];
    }
    return [...detail.matchAll(/([0-9,]+)/g)].map((match) =>
      Number(match[1].replace(/,/g, ''))
    );
  }

  test('carries the total-only contribution on the aggregate summary', () => {
    const projected = sumAttemptUsage(
      attemptWith({ ...FOUR_FIELD_BREAKDOWN }),
      'UI-1'
    );

    expect(projected?.providers.claude?.total_only_subtotal).toBe(900);
  });

  test('omits the contribution when no total-only leg was tallied', () => {
    const projected = sumAttemptUsage(
      {
        outer: {
          attempt_id: 'outer',
          bead_id: 'UI-1',
          runner: 'claude',
          usage: { ...FOUR_FIELD_BREAKDOWN },
          usage_legs: []
        }
      },
      'UI-1'
    );

    expect(projected?.providers.claude).not.toHaveProperty(
      'total_only_subtotal'
    );
  });

  test('names the total-only part as its own term in the mixed formula', () => {
    const projected = sumAttemptUsage(
      attemptWith({ ...FOUR_FIELD_BREAKDOWN }),
      'UI-1'
    );

    const tooltip = providerUsageTooltip(
      'claude',
      /** @type {any} */ (projected?.providers.claude)
    );

    expect(tooltip).toBe(
      'Claude subtotal = 입력 + 출력 + 캐시읽기 + 캐시생성 + 분해 없는 leg\n총 1,000\n입력 10 · 출력 20 · 캐시읽기 30 · 캐시생성 40 · 분해 없는 leg 900\n환산: USD · Standard · short context · 5분 cache write 기준\n단가 없는 leg 2개\n부분 집계 — 모델 미확정'
    );
  });

  test('makes the listed values add up to the mixed aggregate total', () => {
    const projected = sumAttemptUsage(
      attemptWith({ ...FOUR_FIELD_BREAKDOWN }),
      'UI-1'
    );

    const tooltip = providerUsageTooltip(
      'claude',
      /** @type {any} */ (projected?.providers.claude)
    );

    expect(listedValues(tooltip).reduce((sum, value) => sum + value, 0)).toBe(
      projected?.providers.claude?.subtotal
    );
  });

  test('reports no breakdown when the aggregate holds total-only legs alone', () => {
    const projected = sumAttemptUsage(attemptWith(null), 'UI-1');

    const tooltip = providerUsageTooltip(
      'claude',
      /** @type {any} */ (projected?.providers.claude)
    );

    expect(tooltip).toBe(
      '총 900\n분해 없음 — 총량만 보고됨\n환산: USD · Standard · short context · 5분 cache write 기준\n단가 없는 leg 1개\n부분 집계 — 모델 미확정'
    );
  });

  test('keeps the four-field aggregate tooltip unchanged', () => {
    const tooltip = providerUsageTooltip('claude', {
      subtotal: 100,
      breakdown: { ...FOUR_FIELD_BREAKDOWN }
    });

    expect(tooltip).toBe(
      'Claude subtotal = 입력 + 출력 + 캐시읽기 + 캐시생성\n총 100\n입력 10 · 출력 20 · 캐시읽기 30 · 캐시생성 40\n환산: USD · Standard · short context · 5분 cache write 기준'
    );
  });

  test('adds the total-only term to the Codex formula too', () => {
    const tooltip = providerUsageTooltip('codex', {
      subtotal: 930,
      breakdown: { input_tokens: 10, output_tokens: 20 },
      total_only_subtotal: 900
    });

    expect(tooltip.split('\n')[0]).toBe(
      'Codex subtotal = 입력 + 출력 + 분해 없는 leg; 캐시읽기·캐시쓰기·추론출력은 subtotal에 포함되지 않는 subset'
    );
  });

  test('sums the total-only contribution across merged projections', () => {
    const merged = mergeUsageProjections([
      sumAttemptUsage(attemptWith({ ...FOUR_FIELD_BREAKDOWN }), 'UI-1'),
      sumAttemptUsage(attemptWith(null), 'UI-1')
    ]);

    expect(merged?.providers.claude?.total_only_subtotal).toBe(1800);
  });

  test('keeps a merged tooltip formula true after the merge', () => {
    const merged = mergeUsageProjections([
      sumAttemptUsage(attemptWith({ ...FOUR_FIELD_BREAKDOWN }), 'UI-1'),
      sumAttemptUsage(attemptWith(null), 'UI-1')
    ]);

    const tooltip = providerUsageTooltip(
      'claude',
      /** @type {any} */ (merged?.providers.claude)
    );

    expect(listedValues(tooltip).reduce((sum, value) => sum + value, 0)).toBe(
      merged?.providers.claude?.subtotal
    );
  });
});

describe('leg pricing and partial-cost display (preset-compare §1.3)', () => {
  const catalog = resolveCatalog({
    overrides: {
      codex: { models: { sol: { price: { input: 2, output: 10 } } } },
      claude: { models: { opus: { price: { input: 3 } } } }
    },
    warn: () => {}
  });

  const CODEX_ATTEMPT = {
    a1: {
      attempt_id: 'a1',
      bead_id: 'UI-1',
      runner: 'codex',
      model: 'sol',
      usage: { input_tokens: 1_000_000, output_tokens: 100_000 }
    }
  };

  test('prices a Codex attempt the runner never costed', () => {
    const projected = sumAttemptUsage(CODEX_ATTEMPT, 'UI-1', catalog);

    expect(projected?.providers.codex?.total_cost_usd).toBe(3);
    expect(projected?.providers.codex).not.toHaveProperty('unpriced_leg_count');
  });

  test('prices conversation turns with each observed model', () => {
    const segmented_catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            sol: { price: { input: 10, output: 20, cache_read: 1 } },
            terra: { price: { input: 2, output: 12, cache_read: 0.2 } }
          }
        }
      },
      warn: () => {}
    });
    const projected = sumAttemptUsage(
      {
        direct: {
          attempt_id: 'direct',
          bead_id: 'UI-1',
          runner: 'codex',
          usage_segments: [
            {
              model: 'sol',
              turn_id: 't1',
              usage: {
                input_tokens: 100,
                cache_read_input_tokens: 60,
                output_tokens: 10
              }
            },
            {
              model: 'terra',
              turn_id: 't2',
              usage: { input_tokens: 50, output_tokens: 5 }
            }
          ]
        }
      },
      'UI-1',
      segmented_catalog
    );

    expect(projected?.providers.codex?.subtotal).toBe(165);
    expect(projected?.providers.codex?.total_cost_usd).toBeCloseTo(
      0.00066 + 0.00016,
      10
    );
  });

  test('prices a known model on a replayed partial segment', () => {
    const projected = sumAttemptUsage(
      {
        replayed: {
          attempt_id: 'replayed',
          bead_id: 'UI-1',
          runner: 'codex',
          usage_segments: [
            {
              model: 'sol',
              turn_id: 't1',
              partial: true,
              partial_reasons: ['attempt_boundary_unproven'],
              usage: { input_tokens: 1_000_000, output_tokens: 100_000 }
            }
          ]
        }
      },
      'UI-1',
      catalog
    );

    expect(projected?.providers.codex).toMatchObject({
      subtotal: 0,
      partial: true,
      partial_reasons: ['attempt_boundary_unproven']
    });
    expect(projected?.roles.orchestrator?.codex?.total_cost_usd).toBe(3);
  });

  test('prices the saved UI-pqel parent shape as a partial astra total', () => {
    const astra_catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            astra: {
              price: {
                input: 10,
                output: 50,
                cache_read: 1,
                cache_write: 12.5
              }
            }
          }
        }
      },
      warn: () => {}
    });

    const projected = sumAttemptUsage(
      {
        saved: {
          attempt_id: 'saved',
          bead_id: 'UI-pqel',
          runner: 'codex',
          model: 'astra',
          usage: {
            input_tokens: 2_442_197,
            cache_read_input_tokens: 2_339_968,
            output_tokens: 11_953,
            replayed: true
          }
        }
      },
      'UI-pqel',
      astra_catalog
    );

    expect(projected?.providers.codex?.total_cost_usd).toBeCloseTo(3.959908, 6);
    expect(formatCost(projected?.providers.codex)).toBe('$3.96 · 부분 집계');
  });

  test('adds anonymized parent and child direct segments once', () => {
    const exact_catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            astra: {
              price: {
                input: 10,
                output: 50,
                cache_read: 1,
                cache_write: 12.5
              }
            }
          }
        }
      },
      warn: () => {}
    });
    /**
     * @param {string} thread_id
     * @param {number} count
     * @param {{ input: number, cache: number, output: number }} totals
     */
    const observe = (thread_id, count, totals) => {
      /** @type {any[]} */
      const records = [
        { type: 'session_meta', payload: { id: thread_id } },
        {
          type: 'turn_context',
          payload: { turn_id: `${thread_id}-turn`, model: 'astra' }
        }
      ];
      for (let index = 0; index < count; index += 1) {
        const last = index === count - 1;
        records.push({
          timestamp: `2026-09-15T00:00:${String(index).padStart(2, '0')}.000Z`,
          type: 'token_usage_record',
          payload: {
            thread_id,
            turn_id: `${thread_id}-turn`,
            response_id: `${thread_id}-response-${index}`,
            usage: {
              input_tokens: last ? totals.input - (count - 1) : 1,
              cached_input_tokens: last ? totals.cache : 0,
              output_tokens: last ? totals.output : 0
            },
            thread_token_usage: {
              input_tokens: totals.input,
              cached_input_tokens: totals.cache,
              output_tokens: totals.output
            }
          }
        });
      }
      return foldSessionObservation(
        'codex',
        records.map((record) => JSON.stringify(record)).join('\n')
      );
    };
    const parent_observed = observe('parent-1', 29, {
      input: 2_442_197,
      cache: 2_339_968,
      output: 11_953
    });
    const child_observed = observe('child-1', 3, {
      input: 86_154,
      cache: 29_440,
      output: 1_085
    });
    const child = {
      thread_id: 'child-1',
      parent_thread_id: 'parent-1',
      model: 'astra',
      status: 'done',
      usage: { input_tokens: 86_154, output_tokens: 1_085 },
      usage_segments: child_observed.usage_legs.map((segment) => ({
        ...segment,
        usage: {
          input_tokens: segment.usage.input_tokens,
          cached_input_tokens: segment.usage.cache_read_input_tokens,
          output_tokens: segment.usage.output_tokens
        }
      }))
    };
    const projected = sumAttemptUsage(
      {
        a1: {
          attempt_id: 'a1',
          bead_id: 'UI-1',
          runner: 'codex',
          usage_segments: parent_observed.usage_legs,
          codex_children: [child, { ...child }],
          usage_legs: [
            {
              receipt_id: 'external-copy',
              provider: 'codex',
              role: 'implementation',
              session_id: 'child-1',
              scope_id: /** @type {any} */ (child.usage_segments[0]).scope_id,
              turn_id: 'child-1-turn',
              model: 'astra',
              usage: { input_tokens: 86_154, output_tokens: 1_085 }
            }
          ]
        }
      },
      'UI-1',
      exact_catalog
    );

    expect(projected?.providers.codex?.subtotal).toBe(2_541_389);
    expect(projected?.roles.orchestrator?.codex?.subtotal).toBe(2_454_150);
    expect(projected?.roles.subagent?.codex?.subtotal).toBe(87_239);
    expect(projected?.providers.codex?.total_cost_usd).toBeCloseTo(4.610738, 6);
  });

  test('includes the parent role subtotal and cost in the card tooltip', () => {
    const exact_catalog = resolveCatalog({
      overrides: {
        codex: {
          models: { astra: { price: { input: 1, output: 1 } } }
        }
      },
      warn: () => {}
    });
    const projection = sumAttemptUsage(
      {
        a1: {
          attempt_id: 'a1',
          bead_id: 'UI-parent-tooltip',
          runner: 'codex',
          usage_segments: [
            {
              scope_id: 'root:t1',
              model: 'astra',
              usage: { input_tokens: 10, output_tokens: 1 }
            }
          ],
          codex_children: [
            {
              thread_id: 'child',
              usage_segments: [
                {
                  scope_id: 'child:t1',
                  model: 'astra',
                  usage: { input_tokens: 20, output_tokens: 2 }
                }
              ]
            }
          ]
        }
      },
      'UI-parent-tooltip',
      exact_catalog
    );

    expect(providerUsageBadges(projection)[0].tooltip).toContain(
      '부모 직접 τ 11 · $0.000011'
    );
  });

  test('drops an ambiguous wider same-turn receipt but includes a disjoint turn', () => {
    const attempt = {
      attempt_id: 'a1',
      bead_id: 'UI-1',
      runner: 'codex',
      usage: { input_tokens: 10, output_tokens: 1 },
      codex_children: [
        {
          thread_id: 'child-1',
          parent_thread_id: 'root',
          status: 'done',
          usage_segments: [
            {
              scope_id: 'child-1:t1:direct',
              turn_id: 't1',
              model: 'sol',
              usage: { input_tokens: 100, output_tokens: 10 }
            }
          ]
        }
      ],
      usage_legs: [
        {
          receipt_id: 'wider-same-turn',
          provider: 'codex',
          role: 'implementation',
          session_id: 'child-1',
          turn_id: 't1',
          model: 'sol',
          usage: { input_tokens: 150, output_tokens: 15 }
        },
        {
          receipt_id: 'disjoint-turn',
          provider: 'codex',
          role: 'implementation',
          session_id: 'child-1',
          turn_id: 't2',
          model: 'sol',
          usage: { input_tokens: 20, output_tokens: 2 }
        }
      ]
    };

    const projected = sumAttemptUsage({ a1: attempt }, 'UI-1', catalog);

    expect(projected?.providers.codex?.subtotal).toBe(143);
    expect(projected?.providers.codex?.partial_reasons).toContain(
      'native_external_overlap'
    );
    expect(projected?.roles.implementation?.codex?.subtotal).toBe(22);
  });

  test('leaves a Codex attempt unpriced without a catalog', () => {
    const projected = sumAttemptUsage(CODEX_ATTEMPT, 'UI-1');

    expect(projected?.providers.codex).not.toHaveProperty('total_cost_usd');
  });

  test('adds live and external costs after one reported Claude result group', () => {
    const catalog = resolveCatalog({
      overrides: {
        claude: {
          models: {
            opus: { price: { input: 1, output: 2 } },
            sonnet: { price: { input: 3, output: 4 } }
          }
        }
      },
      warn: () => {}
    });
    const projected = sumAttemptUsage(
      {
        direct: {
          attempt_id: 'direct',
          bead_id: 'UI-1',
          runner: 'claude',
          usage_segments: [
            {
              model: 'opus',
              turn_id: 'settled-message',
              usage: { input_tokens: 1_000_000 },
              cost_covered: true
            },
            {
              turn_id: 'result:0:reported-cost',
              usage: { total_tokens: 0, total_cost_usd: 1 }
            },
            {
              model: 'sonnet',
              turn_id: 'live-message',
              usage: { input_tokens: 1_000_000 }
            }
          ],
          usage_legs: [
            {
              receipt_id: 'external-child',
              provider: 'claude',
              role: 'subagent',
              model: 'opus',
              usage: { input_tokens: 1, total_cost_usd: 0.5 }
            }
          ]
        }
      },
      'UI-1',
      catalog
    );

    expect(projected?.providers.claude?.total_cost_usd).toBe(4.5);
    expect(projected?.providers.claude).not.toHaveProperty(
      'unpriced_leg_count'
    );
  });

  test('names the unpriced leg count beside the partial sum', () => {
    const label = formatCost({ total_cost_usd: 1.234, unpriced_leg_count: 2 });

    expect(label).toBe('$1.23 (+2 leg 단가 없음)');
  });

  test('omits the suffix when every leg was priced', () => {
    expect(formatCost({ total_cost_usd: 1.234 })).toBe('$1.23');
  });

  test('returns no cost text when no leg could be priced', () => {
    expect(formatCost({ unpriced_leg_count: 3 })).toBe('단가 없음');
  });

  test('marks the partial provider cost and keeps the unpriced count in its tooltip', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        runner: 'codex',
        model: 'sol',
        usage: { input_tokens: 1_000_000, output_tokens: 100_000 },
        usage_legs: [
          {
            receipt_id: 'r1',
            provider: 'codex',
            role: 'implementation',
            model: 'terra',
            usage: { input_tokens: 500_000, output_tokens: 0 }
          }
        ]
      }
    };

    const badges = providerUsageBadges(
      sumAttemptUsage(attempts, 'UI-1', catalog)
    );

    expect(badges[0].label).toContain('≈$3.00');
    expect(badges[0].tooltip).toContain('단가 없는 leg 1개');
  });

  test('notes the input-rate estimate in the tooltip', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        runner: 'claude',
        model: 'opus',
        usage: { input_tokens: 1_000_000 },
        usage_legs: [
          {
            receipt_id: 'r1',
            provider: 'claude',
            role: 'subagent',
            model: 'opus',
            usage: { total_tokens: 2_000_000 }
          }
        ]
      }
    };

    const badges = providerUsageBadges(
      sumAttemptUsage(attempts, 'UI-1', catalog)
    );

    expect(badges[0].label).toContain('$9.00');
    expect(badges[0].tooltip).toContain(
      '총량만 보고된 leg 포함 — 입력 단가로 추정'
    );
    expect(badges[0].tooltip).toContain(
      '환산: USD · Standard · short context · 5분 cache write 기준'
    );
  });

  test('carries the unpriced count through a merge', () => {
    const priced = sumAttemptUsage(CODEX_ATTEMPT, 'UI-1', catalog);
    const unpriced = sumAttemptUsage(
      {
        a2: {
          attempt_id: 'a2',
          bead_id: 'UI-1',
          runner: 'codex',
          model: 'terra',
          usage: { input_tokens: 1_000_000 }
        }
      },
      'UI-1',
      catalog
    );

    const merged = mergeUsageProjections([priced, unpriced]);

    expect(formatCost(merged?.providers.codex)).toBe(
      '$3.00 (+1 leg 단가 없음) · 부분 집계'
    );
    expect(merged?.providers.codex?.partial_reasons).toContain('price_unknown');
  });

  test('marks each leg with the basis its price came from', () => {
    const attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'UI-1',
        runner: 'codex',
        model: 'sol',
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
        usage_legs: [
          {
            receipt_id: 'r1',
            provider: 'codex',
            role: 'implementation',
            model: 'terra',
            usage: { input_tokens: 500_000 }
          }
        ]
      }
    };

    const legs = sumAttemptUsage(attempts, 'UI-1', catalog)?.roles;

    expect(legs?.orchestrator?.codex?.legs[0].price_basis).toBe('computed');
    expect(legs?.orchestrator?.codex?.legs[0].price_usd).toBe(2);
    expect(legs?.implementation?.codex?.legs[0].price_basis).toBe('none');
  });

  test('leaves the per-leg markers off when nothing could be priced', () => {
    const legs = sumAttemptUsage(CODEX_ATTEMPT, 'UI-1')?.roles;

    expect(legs?.orchestrator?.codex?.legs[0]).not.toHaveProperty(
      'price_basis'
    );
  });
});

test('projects a real agy result receipt into the agy subtotal', () => {
  const { receipt, result } = agy_fixture;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-agy-usage-'));
  const prior_state_home = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = workspace;
  try {
    expect(ensureUsageReceiptInbox(workspace, receipt.attempt_id).ok).toBe(
      true
    );
    const inbox = usageReceiptInboxDir(workspace, receipt.attempt_id);
    fs.writeFileSync(
      path.join(inbox, `${receipt.receipt_id}.json`),
      JSON.stringify(receipt),
      { mode: 0o600 }
    );
    const { legs } = readAttemptUsageReceipts(workspace, receipt.attempt_id);
    expect(legs).toHaveLength(1);

    const projection = projectAttemptUsage({
      runner: 'claude',
      usage_legs: legs
    });

    expect(projection?.providers.agy?.subtotal).toBe(result.usage.total_tokens);
    expect(projection?.roles['review-consult']?.agy?.subtotal).toBe(
      result.usage.total_tokens
    );
  } finally {
    if (prior_state_home === undefined) {
      delete process.env.XDG_STATE_HOME;
    } else {
      process.env.XDG_STATE_HOME = prior_state_home;
    }
    removeTempDir(workspace);
  }
});

test.each(['attempt', 'segment'])(
  'classifies agy usage from the stream fixture as an agy %s',
  (source) => {
    const lines = fs
      .readFileSync(
        'server/worker/__fixtures__/agy-stream-subagent.jsonl',
        'utf8'
      )
      .split('\n');
    const usage = liftUsage(JSON.parse(lines[30]))?.usage;
    const attempt = {
      runner: 'agy',
      model: 'gemini-4-neon-high',
      ...(source === 'attempt'
        ? { usage }
        : { usage_segments: [{ usage, model: 'gemini-4-neon-high' }] })
    };

    const badges = providerUsageBadges(projectAttemptUsage(attempt));

    expect(badges).toEqual([
      expect.objectContaining({
        provider: 'agy',
        label: 'agy τ 26.6k · 단가 없음'
      })
    ]);
    expect(badges[0].tooltip).toContain('총 26,638');
    expect(badges[0].tooltip).toContain(
      '입력 25,672 · 출력 966 · 캐시읽기 50,414 · 추론출력 789'
    );
    expect(badges[0].tooltip).not.toMatch(/캐시생성|캐시쓰기|0원|\$0\.00/);
  }
);

test('keeps total-only agy usage in the observed subtotal', () => {
  const attempt = { runner: 'agy', usage: { total_tokens: 123 } };

  const projection = projectAttemptUsage(attempt);

  expect(projection?.providers.agy?.subtotal).toBe(123);
});

test('merges agy usage in provider order and omits an unobserved agy provider', () => {
  const claude = projectAttemptUsage({
    runner: 'claude',
    usage: { input_tokens: 2 }
  });
  const codex = projectAttemptUsage({
    runner: 'codex',
    usage: { input_tokens: 3 }
  });
  const agy = projectAttemptUsage({
    runner: 'agy',
    usage: { input_tokens: 4 }
  });
  const unobserved = projectAttemptUsage({ runner: 'agy', usage_legs: [] });

  const badges = providerUsageBadges(
    mergeUsageProjections([agy, claude, codex, agy])
  );
  const without_agy = providerUsageBadges(
    mergeUsageProjections([claude, codex, unobserved])
  );

  expect(badges.map(({ provider }) => provider)).toEqual([
    'claude',
    'codex',
    'agy'
  ]);
  expect(badges[2].label).toBe('agy τ 8 · 단가 없음');
  expect(without_agy.map(({ provider }) => provider)).toEqual([
    'claude',
    'codex'
  ]);
});
