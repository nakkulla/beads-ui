/** @vitest-environment node */
import { describe, expect, test, vi } from 'vitest';
import { placementPairKey } from '../../../server/placement/wire.js';
import {
  placementSendNotice,
  readPlacementStrategy,
  sendPlacement,
  sendPlacementBatch,
  sendPlacementStrategyResult,
  sendReplan
} from './apply.js';
import { computePlacement } from './compute.js';
import { orderLaneByBlocks } from './lane-order.js';

/**
 * @param {string} id
 * @param {Partial<import('./compute.js').PlannedPlacement>} [over]
 * @returns {import('./compute.js').PlannedPlacement}
 */
function placed(id, over = {}) {
  /** @type {import('./compute.js').PlannedPlacement} */
  const row = {
    id,
    number: 1,
    bundle: 0,
    lane: 's1',
    index: 1,
    final_index: 1,
    before: 'S-1',
    reasons: [],
    references: [],
    outside: [],
    pair_counts: {
      total: 0,
      conflict: 0,
      order: 0,
      independent: 0,
      unknown: 0
    },
    warnings: [],
    only_unknown: false,
    judged_at: null,
    bundle_steps: [],
    pulled: [],
    ...over
  };
  // A lone candidate's bundle is its own place.
  return over.bundle_steps
    ? row
    : {
        ...row,
        bundle_steps: [
          {
            kind: 'place',
            id,
            from_lane: null,
            from_index: null,
            from_state: null,
            index: row.index,
            final_index: row.final_index,
            before: row.before,
            number: row.number
          }
        ]
      };
}

/**
 * A recompute stub: every snapshot names the place each candidate gets on it
 * and, optionally, its configured and needed serial lane counts (default 2).
 *
 * @param {any} queue
 * @returns {import('./compute.js').PlacementPlan}
 */
function planFromQueue(queue) {
  const by_id = /** @type {Record<string, any>} */ (queue.places || {});
  return {
    revision: queue.revision,
    order: Object.values(by_id),
    bundles: [],
    by_id,
    layout: {},
    configured_lane_count: queue.configured_lane_count ?? 2,
    lane_count: queue.lane_count ?? 2
  };
}

describe('strategy confirmation', () => {
  const plan = /** @type {const} */ ({
    placement_strategy: 'conservative',
    revision: 5
  });
  const root = '/tmp/example/repo-a';
  const mutation = [
    'worker-queue-set-placement-strategy',
    { root_dir: root, expected_revision: 5, placement_strategy: 'conservative' }
  ];
  const read = [
    'worker-placement-preview',
    { root_dir: root, read_only: true }
  ];

  test('reports an explicit refusal and adopts the conflict without resending', async () => {
    const queue = { placement_strategy: 'aggressive', revision: 6 };
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: false, conflict: true, queue });
    const adopt = vi.fn();

    const result = await sendPlacementStrategyResult(
      transport,
      root,
      plan,
      adopt
    );

    expect(result).toBe('failed');
    expect(adopt).toHaveBeenCalledWith(queue);
    expect(transport.mock.calls).toEqual([mutation]);
  });

  test.each([
    ['conservative', 6, 'saved'],
    ['aggressive', 6, 'failed'],
    ['conservative', 5, 'unknown'],
    ['aggressive', 4, 'unknown'],
    [undefined, 6, 'unknown']
  ])(
    'checks a lost response against %s at revision %s',
    async (placement_strategy, revision, outcome) => {
      const transport = vi
        .fn()
        .mockRejectedValueOnce(new Error('lost'))
        .mockResolvedValueOnce({ queue: { placement_strategy, revision } });

      const result = await sendPlacementStrategyResult(
        transport,
        root,
        plan,
        vi.fn()
      );

      expect(result).toBe(outcome);
      expect(transport.mock.calls).toEqual([mutation, read]);
    }
  );

  test('resolves an unavailable first read with a second read only', async () => {
    const transport = vi
      .fn()
      .mockRejectedValueOnce(new Error('lost'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        queue: { placement_strategy: 'conservative', revision: 7 }
      });
    const adopt = vi.fn();

    const initial = await sendPlacementStrategyResult(
      transport,
      root,
      plan,
      adopt
    );
    const resolved = await readPlacementStrategy(transport, root, plan, adopt);

    expect([initial, resolved]).toEqual(['unknown', 'saved']);
    expect(transport.mock.calls).toEqual([mutation, read, read]);
    expect(adopt).toHaveBeenCalledOnce();
  });
});

describe('sendPlacement', () => {
  test('stops a legacy fallback batch after an intervening unknown change', async () => {
    const queue = { revision: 7, placement_strategy: 'aggressive', queue: [] };
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      queue: { ...queue, revision: 10, queue: [{ bead_id: 'A' }] }
    });

    const outcome = await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      queue,
      shown: ['A', 'B'].map((id) =>
        placed(id, { lane: 'parallel', fallback: 'pending' })
      ),
      recompute: planFromQueue,
      adopt: vi.fn(),
      snapshot: () => queue
    });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(outcome.placed).toEqual(['A']);
    expect(outcome.stopped?.id).toBe('B');
  });

  test('saves a legacy strategy change explicitly before placing an unjudged candidate', async () => {
    const queue = { revision: 4, placement_strategy: 'aggressive', queue: [] };
    const preview_plan = computePlacement({
      queue,
      chosen: ['A'],
      relations: {},
      display_order: ['A'],
      placement_strategy: 'conservative'
    });
    const saved = { ...queue, placement_strategy: 'conservative', revision: 5 };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: true, queue: saved })
      .mockResolvedValueOnce({
        applied: true,
        queue: { ...saved, revision: 6, queue: [{ bead_id: 'A' }] }
      });

    await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      preview_plan,
      queue,
      shown: [placed('A', { lane: 'parallel', fallback: 'pending' })],
      recompute: planFromQueue,
      adopt: vi.fn(),
      snapshot: () => queue
    });

    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-set-placement-strategy',
        {
          root_dir: '/repo',
          expected_revision: 4,
          placement_strategy: 'conservative'
        }
      ],
      [
        'worker-queue-place',
        {
          root_dir: '/repo',
          expected_revision: 5,
          lane: 'parallel',
          bead_id: 'A'
        }
      ]
    ]);
  });

  test('keeps sending independent selections when the recommendation disappears', async () => {
    const queue = { revision: 7, auto_position: true };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: false,
        admission_reason: 'closed',
        queue
      })
      .mockResolvedValueOnce({
        applied: true,
        queue,
        positions: [
          { bead_id: 'B', lane: 'parallel', index: 0, source: 'fallback' }
        ]
      });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      shown: [placed('A'), placed('B')],
      queue,
      recompute: planFromQueue,
      adopt: vi.fn(),
      snapshot: () => queue
    });

    expect(result.placed).toEqual(['B']);
    expect(result.skipped).toEqual([{ id: 'A', reason: 'closed' }]);
    expect(transport.mock.calls.map(([, request]) => request.bead_id)).toEqual([
      'A',
      'B'
    ]);
  });

  test('sends the preview revision, lane and index', async () => {
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: true, conflict: false, queue: {} });

    await sendPlacement({
      transport,
      root_dir: '/repo',
      placement: placed('C-1'),
      revision: 4,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-place',
        {
          bead_id: 'C-1',
          lane: 's1',
          index: 1,
          root_dir: '/repo',
          expected_revision: 4
        }
      ]
    ]);
  });

  test('resends once with the new revision when the place is unchanged after a conflict', async () => {
    const moved_queue = {
      revision: 9,
      places: { 'C-1': placed('C-1', { index: 2 }) }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: false,
        conflict: true,
        queue: moved_queue
      })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: placed('C-1'),
      revision: 4,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result.status).toBe('applied');
    expect(transport.mock.calls[1]).toEqual([
      'worker-queue-place',
      { bead_id: 'C-1', lane: 's1', index: 2, expected_revision: 9 }
    ]);
  });

  test('resends to the recomputed place when the place changed after a conflict', async () => {
    const moved_queue = {
      revision: 9,
      places: { 'C-1': placed('C-1', { lane: 's2', index: 3, before: 'S-9' }) }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: false,
        conflict: true,
        queue: moved_queue
      })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: placed('C-1'),
      revision: 4,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result).toMatchObject({
      status: 'applied',
      placement: { lane: 's2', before: 'S-9' }
    });
    expect(transport.mock.calls[1]).toEqual([
      'worker-queue-place',
      { bead_id: 'C-1', lane: 's2', index: 3, expected_revision: 9 }
    ]);
  });

  test('stops as moved when the candidate has no place after a conflict', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: false,
      conflict: true,
      queue: { revision: 9, places: {} }
    });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: placed('C-1'),
      revision: 4,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'moved', placement: null });
  });

  test('stops as contended after five retries leave the place unchanged', async () => {
    const same_queue = { revision: 9, places: { 'C-1': placed('C-1') } };
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: false, conflict: true, queue: same_queue });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: placed('C-1'),
      revision: 4,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(transport).toHaveBeenCalledTimes(6);
    expect(result.status).toBe('contended');
    expect(placementSendNotice(result)).toBe('큐가 계속 바뀌어 멈췄습니다');
  });

  test('reports an admission refusal with its reason', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: false,
      conflict: false,
      admission_reason: 'spec_unpublished',
      queue: {}
    });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: placed('C-1'),
      revision: 4,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result).toMatchObject({
      status: 'refused',
      reason: 'spec_unpublished',
      placement: { id: 'C-1' },
      queue: {}
    });
  });

  test('adopts the queue every reply carries', async () => {
    const adopt = vi.fn();
    const reply_queue = { revision: 5 };
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      queue: reply_queue
    });

    await sendPlacement({
      transport,
      root_dir: '',
      placement: placed('C-1'),
      revision: 4,
      recompute: planFromQueue,
      adopt
    });

    expect(adopt).toHaveBeenCalledWith(reply_queue);
  });
});

describe('sendPlacementBatch', () => {
  test('stops on a missing reply because the placement may have gone in', async () => {
    const shown = [placed('A'), placed('B')];
    const queue = { revision: 3, places: { A: shown[0], B: shown[1] } };
    const transport = vi.fn().mockResolvedValue(undefined);

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown,
      queue,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => queue
    });

    expect(result.stopped).toMatchObject({ id: 'A', cause: 'error' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test('continues the batch after two conflicts leave the shown place unchanged', async () => {
    const first = placed('C-1', { before: null, index: 0 });
    const second = placed('C-2', { before: 'C-1', index: 1, bundle: 1 });
    const third = placed('C-3', { before: 'C-2', index: 2, bundle: 2 });
    const places = { 'C-1': first, 'C-2': second, 'C-3': third };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: true, queue: { revision: 4, places } })
      .mockResolvedValueOnce({ conflict: true, queue: { revision: 5, places } })
      .mockResolvedValueOnce({ conflict: true, queue: { revision: 6, places } })
      .mockResolvedValueOnce({ applied: true, queue: { revision: 7, places } })
      .mockResolvedValueOnce({ applied: true, queue: { revision: 8, places } });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first, second, third],
      queue: { revision: 3, places },
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(result).toEqual({ placed: ['C-1', 'C-2', 'C-3'], stopped: null });
    expect(
      transport.mock.calls.map((call) => [
        call[1].bead_id,
        call[1].expected_revision
      ])
    ).toEqual([
      ['C-1', 3],
      ['C-2', 4],
      ['C-2', 5],
      ['C-2', 6],
      ['C-3', 7]
    ]);
  });

  test('sends the shown rows one at a time with each reply revision', async () => {
    const first = placed('C-1', { before: null, index: 0 });
    const second = placed('C-2', { before: 'C-1', index: 1, bundle: 1 });
    const start = { revision: 3, places: { 'C-1': first, 'C-2': second } };
    const after_first = { revision: 4, places: { 'C-2': second } };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: after_first
      })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first, second],
      queue: start,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(result).toEqual({ placed: ['C-1', 'C-2'], stopped: null });
    expect(
      transport.mock.calls.map((call) => [
        call[1].bead_id,
        call[1].expected_revision
      ])
    ).toEqual([
      ['C-1', 3],
      ['C-2', 4]
    ]);
  });

  test('sends a row to its recomputed place and reports it as relocated', async () => {
    const first = placed('C-1', { before: null, index: 0 });
    const second = placed('C-2', { before: 'C-1', index: 1, bundle: 1 });
    const start = { revision: 3, places: { 'C-1': first, 'C-2': second } };
    const after_first = {
      revision: 4,
      places: {
        'C-2': placed('C-2', { lane: 's2', index: 4, before: 'X-1', bundle: 1 })
      }
    };
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      queue: after_first
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first, second],
      queue: start,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(result).toEqual({
      placed: ['C-1', 'C-2'],
      relocated: [{ id: 'C-2', lane: 's2' }],
      stopped: null
    });
    expect(transport.mock.calls[1][1]).toMatchObject({
      bead_id: 'C-2',
      lane: 's2',
      index: 4,
      expected_revision: 4
    });
  });

  test('sends a saved-strategy preview with the latest queue revision and resends after a conflict', async () => {
    const shown_row = placed('C-1', { lane: 's1', index: 0, before: null });
    const latest = {
      revision: 12,
      placement_strategy: 'aggressive',
      places: { 'C-1': shown_row }
    };
    const raced = {
      revision: 13,
      placement_strategy: 'aggressive',
      places: { 'C-1': placed('C-1', { lane: 's2', index: 0, before: null }) }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: false, conflict: true, queue: raced })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: raced });
    /** @type {any} */
    const preview_plan = {
      ...planFromQueue({ ...latest, revision: 10 }),
      placement_strategy: 'aggressive',
      saved_strategy: 'aggressive'
    };

    const result = await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      shown: [shown_row],
      queue: latest,
      preview_plan,
      recompute: planFromQueue,
      validate_preview: true,
      adopt: () => {},
      snapshot: () => raced
    });

    expect(result).toEqual({
      placed: ['C-1'],
      relocated: [{ id: 'C-1', lane: 's2' }],
      stopped: null
    });
    expect(
      transport.mock.calls.map((call) => [
        call[1].lane,
        call[1].expected_revision,
        call[1].append_preview.placement_strategy
      ])
    ).toEqual([
      ['s1', 12, 'aggressive'],
      ['s2', 13, 'aggressive']
    ]);
  });

  test('stops before sending when another screen changed the saved strategy', async () => {
    const shown_row = placed('C-1', { lane: 's1', index: 0, before: null });
    const latest = {
      revision: 12,
      placement_strategy: 'conservative',
      places: { 'C-1': shown_row }
    };
    const transport = vi.fn();
    /** @type {any} */
    const preview_plan = {
      ...planFromQueue(latest),
      placement_strategy: 'aggressive',
      saved_strategy: 'aggressive'
    };

    const result = await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      shown: [shown_row],
      queue: latest,
      preview_plan,
      recompute: planFromQueue,
      validate_preview: true,
      adopt: () => {},
      snapshot: () => latest
    });

    expect(transport).not.toHaveBeenCalled();
    expect(result.stopped).toMatchObject({ id: 'C-1', cause: 'moved' });
  });

  test('uses the refusal revision and original saved strategy until a bundle goes in', async () => {
    const first = placed('C-1', { before: null, index: 0 });
    const second = placed('C-2', { bundle: 1 });
    const start = {
      revision: 3,
      placement_strategy: 'conservative',
      places: { 'C-1': first, 'C-2': second }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: false,
        conflict: false,
        admission_reason: 'awaiting_user',
        queue: { ...start, revision: 4 }
      })
      .mockResolvedValueOnce({ applied: true });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first, second],
      preview_plan: {
        ...planFromQueue(start),
        placement_strategy: 'aggressive',
        saved_strategy: 'conservative'
      },
      queue: start,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => start
    });

    expect(result).toEqual({
      placed: ['C-2'],
      skipped: [{ id: 'C-1', reason: 'awaiting_user' }],
      stopped: null
    });
    expect(transport.mock.calls[1][1]).toMatchObject({
      bead_id: 'C-2',
      expected_revision: 4,
      append_preview: { chosen: ['C-2'], placement_strategy: 'aggressive' }
    });
  });

  test('skips the actual retry head and stops on a lost reply without retrying the refusal', async () => {
    const first = placed('C-1');
    const second = placed('C-2');
    const third = placed('C-3');
    const raced = {
      revision: 4,
      places: { 'C-2': second, 'C-1': first, 'C-3': third }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ conflict: true, queue: raced })
      .mockResolvedValueOnce({
        applied: false,
        reason: 'blocked',
        queue: raced
      })
      .mockRejectedValueOnce(new Error('lost reply'));

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first, second, third],
      queue: {
        revision: 3,
        places: { 'C-1': first, 'C-2': second, 'C-3': third }
      },
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => raced
    });

    expect(transport.mock.calls.map((call) => call[1].bead_id)).toEqual([
      'C-1',
      'C-2',
      'C-1'
    ]);
    expect(result).toMatchObject({
      placed: [],
      skipped: [{ id: 'C-2', reason: 'blocked' }],
      stopped: { id: 'C-1', cause: 'error' }
    });
  });

  test('sends the head of the recomputed apply order when the order changed', async () => {
    const first = placed('C-1', { before: null, index: 0 });
    const second = placed('C-2', { before: 'C-1', index: 1, bundle: 1 });
    const third = placed('C-3', { before: 'C-2', index: 2, bundle: 2 });
    const start = {
      revision: 3,
      places: { 'C-1': first, 'C-2': second, 'C-3': third }
    };
    const reordered = {
      revision: 4,
      places: {
        'C-3': placed('C-3', { before: 'C-1', index: 1 }),
        'C-2': placed('C-2', { before: 'C-3', index: 2, bundle: 1 })
      }
    };
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: true, conflict: false, queue: reordered });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first, second, third],
      queue: start,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => reordered
    });

    expect(transport.mock.calls.map((call) => call[1].bead_id)).toEqual([
      'C-1',
      'C-3',
      'C-2'
    ]);
    expect(result.placed).toEqual(['C-1', 'C-3', 'C-2']);
  });

  test('sends only the candidates the recomputed plan chose as the preview', async () => {
    const first = placed('C-1', { before: null, index: 0 });
    const second = placed('C-2', { before: 'C-1', index: 1, bundle: 1 });
    const start = { revision: 3, places: { 'C-1': first } };
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      queue: { revision: 4, places: {} }
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first, second],
      queue: start,
      recompute: (queue, chosen) => ({
        ...planFromQueue(queue),
        selected: chosen.filter((id) => id !== 'C-2'),
        display_order: ['C-1', 'C-2']
      }),
      validate_preview: true,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(transport.mock.calls[0][1].append_preview.chosen).toEqual(['C-1']);
    expect(result).toMatchObject({
      placed: ['C-1'],
      stopped: { id: 'C-2', cause: 'moved' }
    });
  });

  test('validates a single preview without a saved strategy and stops before a retry would move a partner', async () => {
    const shown_row = placed('C-1', { before: null, index: 0 });
    const with_move = placed('C-1', {
      bundle_steps: [
        { ...shown_row.bundle_steps[0], kind: 'move', id: 'P-1' },
        shown_row.bundle_steps[0]
      ]
    });
    const transport = vi.fn().mockResolvedValue({
      applied: false,
      conflict: true,
      queue: { revision: 4, places: { 'C-1': with_move } }
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [shown_row],
      queue: { revision: 3, places: { 'C-1': shown_row } },
      recompute: planFromQueue,
      single_id: 'C-1',
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(transport).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0][1].append_preview).toEqual({
      chosen: ['C-1'],
      display_order: []
    });
    expect(result.stopped).toMatchObject({ id: 'C-1', cause: 'moved' });
  });

  test('sends a full plan whose shown place already moves a partner', async () => {
    const lone = placed('C-1', { before: null, index: 0 });
    const with_move = placed('C-1', {
      bundle_steps: [
        { ...lone.bundle_steps[0], kind: 'move', id: 'P-1' },
        lone.bundle_steps[0]
      ]
    });
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [with_move],
      queue: { revision: 3, places: { 'C-1': with_move } },
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(transport.mock.calls.map((call) => call[0])).toEqual([
      'worker-queue-place-bundle'
    ]);
    expect(result.stopped).toBeNull();
  });

  test('reports only the bundle member whose own place changed', async () => {
    const a_row = placed('A', { before: 'S-1', index: 1 });
    const b_row = placed('B', { before: 'X-1', index: 4, bundle: 1 });
    const joint_steps = [
      { ...a_row.bundle_steps[0] },
      { ...a_row.bundle_steps[0], id: 'B', before: 'A', index: 2 }
    ];
    const joint = {
      A: placed('A', { before: 'S-1', bundle_steps: joint_steps }),
      B: placed('B', { before: 'A', bundle_steps: joint_steps })
    };
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [a_row, b_row],
      queue: { revision: 3, places: joint },
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(result).toEqual({
      placed: ['A', 'B'],
      relocated: [{ id: 'B', lane: 's1' }],
      stopped: null
    });
  });
});

describe('serial lane growth (UI-lsr4 §3.3)', () => {
  test('stops as contended when lane growth and the place together reach six conflicts', async () => {
    const shown = placed('C-1', { lane: 's3', before: null, index: 0 });
    const raced = {
      revision: 5,
      configured_lane_count: 2,
      lane_count: 3,
      places: { 'C-1': shown }
    };
    const grown = {
      revision: 8,
      configured_lane_count: 3,
      lane_count: 3,
      places: { 'C-1': shown }
    };
    const transport = vi.fn(async (type) => {
      const grows = transport.mock.calls.filter(
        (call) => call[0] === 'worker-queue-set-serial-lane-count'
      ).length;
      if (type === 'worker-queue-set-serial-lane-count') {
        return grows <= 3
          ? { applied: false, conflict: true, queue: raced }
          : { applied: true, conflict: false, queue: grown };
      }
      return { applied: false, conflict: true, queue: grown };
    });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: shown,
      revision: 3,
      configured_lane_count: 2,
      lane_count: 3,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result.status).toBe('contended');
    expect(transport.mock.calls.map((call) => call[0])).toEqual([
      'worker-queue-set-serial-lane-count',
      'worker-queue-set-serial-lane-count',
      'worker-queue-set-serial-lane-count',
      'worker-queue-set-serial-lane-count',
      'worker-queue-place',
      'worker-queue-place',
      'worker-queue-place'
    ]);
  });

  test('grows the serial lane count before the first place', async () => {
    const first = placed('C-1', { lane: 's3', before: null, index: 0 });
    const start = {
      revision: 3,
      configured_lane_count: 2,
      lane_count: 3,
      places: { 'C-1': first }
    };
    const grown = {
      revision: 4,
      configured_lane_count: 3,
      lane_count: 3,
      places: { 'C-1': first }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: grown })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      shown: [first],
      queue: start,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(result).toEqual({ placed: ['C-1'], stopped: null });
    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-set-serial-lane-count',
        { count: 3, root_dir: '/repo', expected_revision: 3 }
      ],
      [
        'worker-queue-place',
        {
          bead_id: 'C-1',
          lane: 's3',
          index: 0,
          root_dir: '/repo',
          expected_revision: 4
        }
      ]
    ]);
  });

  test('stops without a place when growing is refused', async () => {
    const first = placed('C-1', { lane: 's3', before: null, index: 0 });
    const start = {
      revision: 3,
      configured_lane_count: 2,
      lane_count: 3,
      places: { 'C-1': first }
    };
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: false, conflict: false, queue: start });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: [first],
      queue: start,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => ({})
    });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(result.placed).toEqual([]);
    expect(result.stopped).toMatchObject({ id: 'C-1', cause: 'grow_refused' });
    expect(
      placementSendNotice(/** @type {any} */ (result.stopped).result)
    ).toBe('직렬 레인을 늘리지 못했습니다');
  });

  test('places at the place recomputed after growing', async () => {
    const shown = placed('C-1', { lane: 's3', before: null, index: 0 });
    const grown = {
      revision: 4,
      configured_lane_count: 3,
      lane_count: 3,
      places: { 'C-1': placed('C-1', { lane: 's3', index: 2, before: 'X-9' }) }
    };
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: true, conflict: false, queue: grown });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: shown,
      revision: 3,
      configured_lane_count: 2,
      lane_count: 3,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result.status).toBe('applied');
    expect(transport.mock.calls[1]).toEqual([
      'worker-queue-place',
      { bead_id: 'C-1', lane: 's3', index: 2, expected_revision: 4 }
    ]);
  });

  test('grows on the fifth retry when every conflict still needs the same place and count', async () => {
    const shown = placed('C-1', { lane: 's3', before: null, index: 0 });
    const raced = {
      revision: 5,
      configured_lane_count: 2,
      lane_count: 3,
      places: { 'C-1': shown }
    };
    const grown = {
      revision: 10,
      configured_lane_count: 3,
      lane_count: 3,
      places: { 'C-1': shown }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: false, conflict: true, queue: raced })
      .mockResolvedValueOnce({
        conflict: true,
        queue: { ...raced, revision: 6 }
      })
      .mockResolvedValueOnce({
        conflict: true,
        queue: { ...raced, revision: 7 }
      })
      .mockResolvedValueOnce({
        conflict: true,
        queue: { ...raced, revision: 8 }
      })
      .mockResolvedValueOnce({
        conflict: true,
        queue: { ...raced, revision: 9 }
      })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: grown })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: shown,
      revision: 3,
      configured_lane_count: 2,
      lane_count: 3,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result.status).toBe('applied');
    expect(
      transport.mock.calls.map((call) => [call[0], call[1].expected_revision])
    ).toEqual([
      ['worker-queue-set-serial-lane-count', 3],
      ['worker-queue-set-serial-lane-count', 5],
      ['worker-queue-set-serial-lane-count', 6],
      ['worker-queue-set-serial-lane-count', 7],
      ['worker-queue-set-serial-lane-count', 8],
      ['worker-queue-set-serial-lane-count', 9],
      ['worker-queue-place', 10]
    ]);
  });

  test('stops before placing when growth exhausts five retries', async () => {
    const shown = placed('C-1', { lane: 's3', before: null, index: 0 });
    const raced = {
      revision: 5,
      configured_lane_count: 2,
      lane_count: 3,
      places: { 'C-1': shown }
    };
    const transport = vi
      .fn()
      .mockResolvedValue({ conflict: true, queue: raced });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: shown,
      revision: 3,
      configured_lane_count: 2,
      lane_count: 3,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result).toEqual({ status: 'contended', queue: raced });
    expect(transport).toHaveBeenCalledTimes(6);
    expect(
      transport.mock.calls.every(
        (call) => call[0] === 'worker-queue-set-serial-lane-count'
      )
    ).toBe(true);
  });

  test('grows to the recomputed count when a growth conflict changes the needed count', async () => {
    const shown = placed('C-1', { lane: 's3', before: null, index: 0 });
    const raced = {
      revision: 5,
      configured_lane_count: 2,
      lane_count: 4,
      places: { 'C-1': shown }
    };
    const grown = {
      revision: 7,
      configured_lane_count: 4,
      lane_count: 4,
      places: { 'C-1': shown }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: false, conflict: true, queue: raced })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: grown })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: {} });

    const result = await sendPlacement({
      transport,
      root_dir: '',
      placement: shown,
      revision: 3,
      configured_lane_count: 2,
      lane_count: 3,
      recompute: planFromQueue,
      adopt: () => {}
    });

    expect(result.status).toBe('applied');
    expect(
      transport.mock.calls.map((call) => [
        call[0],
        call[1].count,
        call[1].expected_revision
      ])
    ).toEqual([
      ['worker-queue-set-serial-lane-count', 3, 3],
      ['worker-queue-set-serial-lane-count', 4, 5],
      ['worker-queue-place', undefined, 7]
    ]);
  });
});

/**
 * A fixed relation between two beads, `first` landing before `second`.
 *
 * @param {string} first
 * @param {string} second
 * @param {'blocks'|'file'} basis
 * @returns {[string, Record<string, any>]}
 */
function fixed(first, second, basis) {
  const [a, b] = first < second ? [first, second] : [second, first];
  return [
    placementPairKey(a, b),
    {
      a,
      b,
      relation:
        basis === 'file' ? 'conflict' : first === a ? 'a_first' : 'b_first',
      source: 'fixed',
      basis,
      confidence: null,
      jev_choice: null,
      judged_at: null
    }
  ];
}

/**
 * A stand-in for the store's three writes, in the store's own order
 * (`queue-store.js` `place`, `placeBundle`, `setSerialLaneCount`) — not the
 * plan's simulation, so a disagreement between the two shows up as `moved`.
 * `place`: leave every lane, splice at the clamped index, blocks correction.
 * `place-bundle`: stamp the bind's lane on its live attempts and `pr_wait`
 * row and take its waiting row out; each step leaves every lane and is spliced
 * at its index; one blocks correction; the bound row goes to the lane head.
 * A placed bead leaves the candidates; the bound lineage occupies the lane.
 *
 * @param {Record<string, any>} relations - The `blocks` edges come from here,
 * as the store reads them from `blocked_by`.
 * @returns {(queue: any, type: string, payload: any) => any}
 */
function storeStandIn(relations) {
  /**
   * @param {string[]} ids
   * @returns {{ blocker: string, blockee: string }[]}
   */
  const edgesAmong = (ids) =>
    Object.values(relations).flatMap((raw) =>
      raw.source === 'fixed' &&
      raw.basis === 'blocks' &&
      ids.includes(raw.a) &&
      ids.includes(raw.b)
        ? [
            ...(raw.relation !== 'b_first'
              ? [{ blocker: raw.a, blockee: raw.b }]
              : []),
            ...(raw.relation !== 'a_first'
              ? [{ blocker: raw.b, blockee: raw.a }]
              : [])
          ]
        : []
    );
  return (queue, type, payload) => {
    const next = structuredClone(queue);
    /** @param {string} lane */
    const laneOf = (lane) =>
      lane === 'parallel'
        ? next.queue
        : next.serial_lanes.find((/** @type {any} */ l) => l.id === lane)
            .entries;
    /** @param {string} bead_id */
    const removeFromLanes = (bead_id) => {
      next.queue = next.queue.filter(
        (/** @type {any} */ e) => e.bead_id !== bead_id
      );
      for (const lane of next.serial_lanes) {
        lane.entries = lane.entries.filter(
          (/** @type {any} */ e) => e.bead_id !== bead_id
        );
      }
      next.pr_wait = next.pr_wait.filter(
        (/** @type {any} */ e) => e.bead_id !== bead_id
      );
    };
    /**
     * @param {string} bead_id
     * @param {string} lane
     * @param {number} index
     */
    const splice = (bead_id, lane, index) => {
      removeFromLanes(bead_id);
      const entries = laneOf(lane);
      entries.splice(Math.min(index, entries.length), 0, {
        bead_id,
        added_at: next.revision
      });
      delete next.placement_status[bead_id];
    };
    /** @param {string} lane */
    const correct = (lane) => {
      if (lane === 'parallel') {
        return;
      }
      const target = next.serial_lanes.find(
        (/** @type {any} */ l) => l.id === lane
      );
      const ids = target.entries.map((/** @type {any} */ e) => e.bead_id);
      const topo = orderLaneByBlocks(ids, edgesAmong(ids));
      if (!topo.cycle) {
        target.entries = topo.order.map((id) =>
          target.entries.find((/** @type {any} */ e) => e.bead_id === id)
        );
      }
    };
    if (type === 'worker-queue-set-serial-lane-count') {
      next.serial_lane_count = payload.count;
      while (next.serial_lanes.length < payload.count) {
        next.serial_lanes.push({
          id: `s${next.serial_lanes.length + 1}`,
          entries: []
        });
      }
    } else if (type === 'worker-queue-place') {
      splice(payload.bead_id, payload.lane, payload.index);
      correct(payload.lane);
    } else {
      const [bind] = payload.binds;
      /** @type {any} */
      let bound_row = null;
      if (bind) {
        for (const attempt of Object.values(next.attempts)) {
          if (
            /** @type {any} */ (attempt).bead_id === bind &&
            !['done', 'stopped', 'discarded', 'waiting'].includes(
              /** @type {any} */ (attempt).status
            )
          ) {
            /** @type {any} */ (attempt).serial_lane_id = payload.lane;
          }
        }
        for (const entry of next.pr_wait) {
          if (entry.bead_id === bind) {
            entry.serial_lane_id = payload.lane;
          }
        }
        bound_row =
          [
            next.queue,
            ...next.serial_lanes.map((/** @type {any} */ l) => l.entries)
          ]
            .flat()
            .find((/** @type {any} */ e) => e.bead_id === bind) || null;
        next.queue = next.queue.filter(
          (/** @type {any} */ e) => e.bead_id !== bind
        );
        for (const lane of next.serial_lanes) {
          lane.entries = lane.entries.filter(
            (/** @type {any} */ e) => e.bead_id !== bind
          );
        }
        next.lane_states = {
          ...next.lane_states,
          [payload.lane]: {
            occupied_by: [
              ...(next.lane_states[payload.lane]?.occupied_by || []),
              bind
            ]
          }
        };
      }
      for (const step of payload.steps) {
        splice(step.bead_id, payload.lane, step.index);
      }
      correct(payload.lane);
      if (bound_row) {
        laneOf(payload.lane).unshift(bound_row);
      }
    }
    next.revision += 1;
    return next;
  };
}

describe('sendPlacementBatch over the real computation (UI-ey6v §3.4)', () => {
  /**
   * Run `[전체 적용]` against the store stand-in, so each recompute reads the
   * placed beads as members the way the next snapshot does.
   *
   * @param {string[]} display_order
   * @param {Array<[string, Record<string, any>]>} pairs
   * @param {Record<string, any>} [queue_patch]
   */
  async function applyAll(display_order, pairs, queue_patch = {}) {
    const relations = /** @type {Record<string, any>} */ (
      Object.fromEntries(pairs)
    );
    /**
     * @param {any} queue
     * @param {string[]} chosen
     */
    const recompute = (queue, chosen) =>
      computePlacement({
        queue,
        relations,
        display_order,
        chosen
      });
    const start = {
      revision: 1,
      queue: [],
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'S-1', added_at: 1 }] },
        { id: 's2', entries: [] }
      ],
      lane_states: {},
      pr_wait: [],
      done: [],
      attempts: {},
      placement_status: Object.fromEntries(
        display_order.map((id) => [id, { state: 'ready' }])
      ),
      ...queue_patch
    };
    const store = storeStandIn(relations);
    /** @type {any} */
    let latest = start;
    const transport = vi.fn(async (type, payload) => {
      latest = store(latest, type, payload);
      return { applied: true, conflict: false, queue: latest };
    });
    const shown = recompute(start, display_order).order;
    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => latest
    });
    return { result, shown, latest };
  }

  test('finishes a batch apply of a predecessor and its bundle partner without moved', async () => {
    const { result } = await applyAll(
      ['C-1', 'C-2'],
      [fixed('C-1', 'S-1', 'blocks'), fixed('C-1', 'C-2', 'file')]
    );

    expect(result).toEqual({ placed: ['C-2', 'C-1'], stopped: null });
  });

  test('finishes a batch apply of a predecessor and a bundle in a serial lane without moved', async () => {
    const { result, latest } = await applyAll(
      ['C-1', 'C-2', 'C-3'],
      [
        fixed('C-1', 'S-1', 'blocks'),
        fixed('C-1', 'C-2', 'file'),
        fixed('C-2', 'C-3', 'file')
      ]
    );

    expect(result.stopped).toBeNull();
    expect({
      parallel: latest.queue.map((/** @type {any} */ e) => e.bead_id),
      s2: latest.serial_lanes[1].entries.map(
        (/** @type {any} */ e) => e.bead_id
      )
    }).toEqual({ parallel: ['C-1'], s2: ['C-2', 'C-3'] });
  });

  test('finishes a batch apply when a chosen candidate blocks the predecessor', async () => {
    const { result, latest } = await applyAll(
      ['C-1', 'C-2'],
      [
        fixed('C-1', 'S-1', 'blocks'),
        fixed('C-2', 'C-1', 'blocks'),
        // The server follows C-2 → C-1 → S-1, so this pair is an order too.
        fixed('C-2', 'S-1', 'blocks')
      ]
    );

    expect(result.stopped).toBeNull();
    expect({
      parallel: latest.queue.map((/** @type {any} */ e) => e.bead_id),
      s1: latest.serial_lanes[0].entries.map(
        (/** @type {any} */ e) => e.bead_id
      )
    }).toEqual({ parallel: ['C-2', 'C-1'], s1: ['S-1'] });
  });
});

describe('bundle sends (UI-blx2 §3.7)', () => {
  /**
   * A jev conflict between two beads.
   *
   * @param {string} x
   * @param {string} y
   * @returns {[string, Record<string, any>]}
   */
  function conflict(x, y) {
    const [a, b] = x < y ? [x, y] : [y, x];
    return [
      placementPairKey(a, b),
      {
        a,
        b,
        relation: 'conflict',
        source: 'jev',
        confidence: 0.9,
        jev_choice: 'conflict',
        judged_at: 1
      }
    ];
  }

  /**
   * A running implementation attempt without a serial lane.
   *
   * @param {string} bead_id
   * @returns {[string, Record<string, any>]}
   */
  function running(bead_id) {
    return [
      `att-${bead_id}`,
      {
        attempt_id: `att-${bead_id}`,
        bead_id,
        kind: 'implementation',
        status: 'running',
        started_at: 10,
        serial_lane_id: null
      }
    ];
  }

  /**
   * @param {string[]} display_order
   * @param {Record<string, any>} [over]
   * @returns {any}
   */
  function startQueue(display_order, over = {}) {
    return {
      revision: 1,
      queue: [],
      serial_lane_count: 3,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'S-1', added_at: 1 }] },
        { id: 's2', entries: [] },
        { id: 's3', entries: [] }
      ],
      lane_states: {},
      pr_wait: [],
      done: [],
      attempts: {},
      placement_status: Object.fromEntries(
        display_order.map((id) => [id, { state: 'ready' }])
      ),
      ...over
    };
  }

  /**
   * @param {Record<string, any>} relations
   * @param {string[]} display_order
   * @returns {(queue: any, chosen: string[]) => import('./compute.js').PlacementPlan}
   */
  function recomputeWith(relations, display_order) {
    return (queue, chosen) =>
      computePlacement({ queue, relations, display_order, chosen });
  }

  test('rejects a partner move before any write for an individual target', async () => {
    const row = placed('C-1');
    row.bundle_steps.unshift({
      ...row.bundle_steps[0],
      kind: 'move',
      id: 'P-1',
      from_lane: 'parallel'
    });
    const queue = { revision: 1, places: { 'C-1': row } };
    const transport = vi.fn().mockResolvedValue({ applied: true });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      single_id: 'C-1',
      shown: [row],
      queue,
      recompute: planFromQueue,
      adopt: () => {},
      snapshot: () => queue
    });

    expect(transport).not.toHaveBeenCalled();
    expect(result.stopped?.id).toBe('C-1');
  });

  test('refuses a preview whose candidate cannot be admitted on the reply', async () => {
    const relations = Object.fromEntries([
      conflict('C-1', 'P-1'),
      conflict('C-1', 'R-1')
    ]);
    const recompute = recomputeWith(relations, ['C-1']);
    const start = startQueue(['C-1'], {
      queue: [{ bead_id: 'P-1', added_at: 1 }],
      attempts: Object.fromEntries([running('R-1')])
    });
    const transport = vi.fn().mockResolvedValue({
      applied: false,
      conflict: false,
      admission_reason: 'ineligible'
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '/repo',
      shown: recompute(start, ['C-1']).order,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => start
    });

    expect(result.skipped).toEqual([{ id: 'C-1', reason: 'ineligible' }]);
  });

  test('appends warned candidates once and preserves the two conflicting partners', async () => {
    const display_order = ['C-1', 'C-2', 'C-3'];
    const relations = Object.fromEntries([
      conflict('C-1', 'P-1'),
      conflict('C-2', 'R-1')
    ]);
    const recompute = recomputeWith(relations, display_order);
    const start = startQueue(display_order, {
      queue: [
        { bead_id: 'P-1', added_at: 1 },
        { bead_id: 'R-1', added_at: 2 }
      ],
      attempts: Object.fromEntries([running('R-1')])
    });
    const store = storeStandIn(relations);
    /** @type {any} */
    let latest = start;
    const transport = vi.fn(async (type, payload) => {
      latest = store(latest, type, payload);
      return { applied: true, conflict: false, queue: latest };
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: recompute(start, display_order).order,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => latest,
      validate_preview: true
    });

    expect(result).toEqual({ placed: ['C-1', 'C-2', 'C-3'], stopped: null });
    expect(latest.queue.map((/** @type {any} */ row) => row.bead_id)).toEqual([
      'P-1',
      'R-1',
      'C-3'
    ]);
    expect(
      latest.serial_lanes
        .slice(1)
        .map((/** @type {any} */ lane) =>
          lane.entries.map((/** @type {any} */ row) => row.bead_id)
        )
    ).toEqual([['C-1'], ['C-2']]);
    expect(transport.mock.calls[0][1]).toMatchObject({
      append_preview: { chosen: display_order, display_order }
    });
  });

  test('sends the recomputed bundle when the partner started before its bundle', async () => {
    const relations = Object.fromEntries([conflict('C-1', 'P-1')]);
    const recompute = recomputeWith(relations, ['C-1']);
    const start = startQueue(['C-1'], {
      serial_lanes: [{ id: 's1', entries: [{ bead_id: 'P-1', added_at: 1 }] }]
    });
    const started = {
      ...start,
      revision: 2,
      attempts: Object.fromEntries([running('P-1')])
    };
    const shown = recompute(start, ['C-1']).order;
    const transport = vi.fn(async (type, payload) =>
      type === 'worker-queue-set-serial-lane-count'
        ? {
            applied: true,
            conflict: false,
            queue: {
              ...started,
              revision: 3,
              serial_lane_count: payload.count,
              serial_lanes: [
                ...started.serial_lanes,
                ...Array.from(
                  { length: payload.count - started.serial_lanes.length },
                  (_, at) => ({
                    id: `s${started.serial_lanes.length + at + 1}`,
                    entries: []
                  })
                )
              ]
            }
          }
        : { applied: true, conflict: false, queue: started }
    );

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown,
      queue: started,
      recompute,
      adopt: () => {},
      snapshot: () => started
    });

    expect(result).toEqual({
      placed: ['C-1'],
      relocated: [
        { id: 'C-1', lane: recompute(started, ['C-1']).by_id['C-1'].lane }
      ],
      stopped: null
    });
    expect(transport.mock.calls[0][1]).toMatchObject({ expected_revision: 2 });
  });

  test('skips every member of a refused bundle and places the next bundle', async () => {
    const display_order = ['C-1', 'C-2', 'C-3', 'C-4'];
    const relations = Object.fromEntries([conflict('C-2', 'C-3')]);
    const recompute = recomputeWith(relations, display_order);
    const start = startQueue(display_order, {
      queue: [{ bead_id: 'P-1', added_at: 1 }]
    });
    const store = storeStandIn(relations);
    /** @type {any} */
    let latest = start;
    const transport = vi.fn(async (type, payload) => {
      if (type === 'worker-queue-place-bundle') {
        return {
          applied: false,
          conflict: false,
          reason: 'member_occupant',
          queue: latest
        };
      }
      latest = store(latest, type, payload);
      return { applied: true, conflict: false, queue: latest };
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: recompute(start, display_order).order,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => latest
    });

    expect(result.placed).toEqual(['C-1', 'C-4']);
    expect(result.skipped).toEqual([
      { id: 'C-2', reason: 'member_occupant' },
      { id: 'C-3', reason: 'member_occupant' }
    ]);
    expect(result.stopped).toBeNull();
  });

  test('stops with the unsupported-server notice when the server answers unknown_type', async () => {
    const relations = Object.fromEntries([conflict('C-1', 'P-1')]);
    const recompute = recomputeWith(relations, ['P-1', 'C-1']);
    const start = startQueue(['P-1', 'C-1'], {
      queue: []
    });
    const transport = vi.fn().mockRejectedValue({
      code: 'unknown_type',
      message: 'Unknown message type: worker-queue-place-bundle'
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: recompute(start, ['P-1', 'C-1']).order,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => start
    });

    expect(result).toMatchObject({
      placed: [],
      stopped: { id: 'P-1', cause: 'unsupported' }
    });
    expect(
      placementSendNotice(/** @type {any} */ (result.stopped).result)
    ).toBe('서버가 묶음 배치를 지원하지 않음');
  });

  test('grows the serial lanes once before a single bundle into a new lane', async () => {
    const relations = Object.fromEntries([conflict('C-1', 'P-1')]);
    const recompute = recomputeWith(relations, ['P-1', 'C-1']);
    const start = startQueue(['P-1', 'C-1'], {
      queue: [],
      serial_lane_count: 1,
      serial_lanes: [{ id: 's1', entries: [{ bead_id: 'S-1', added_at: 1 }] }]
    });
    const store = storeStandIn(relations);
    /** @type {any} */
    let latest = start;
    const transport = vi.fn(async (type, payload) => {
      latest = store(latest, type, payload);
      return { applied: true, conflict: false, queue: latest };
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown: recompute(start, ['P-1', 'C-1']).order,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => latest
    });

    expect(result.stopped).toBeNull();
    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-set-serial-lane-count',
        { count: 2, expected_revision: 1 }
      ],
      [
        'worker-queue-place-bundle',
        {
          lane: 's2',
          binds: [],
          steps: [
            { bead_id: 'P-1', index: 0 },
            { bead_id: 'C-1', index: 1 }
          ],
          expected_revision: 2
        }
      ]
    ]);
  });
});

describe('[전체 적용] with preferences (UI-unf5 §3.8)', () => {
  /**
   * A jev relation between two beads; `prefer_first`, when given, is the
   * bead an adopted preference lands first.
   *
   * @param {string} x
   * @param {string} y
   * @param {'independent'|'conflict'} relation
   * @param {string} [prefer_first]
   * @returns {[string, Record<string, any>]}
   */
  function jev(x, y, relation, prefer_first) {
    const [a, b] = x < y ? [x, y] : [y, x];
    return [
      placementPairKey(a, b),
      {
        a,
        b,
        relation,
        source: 'jev',
        confidence: 0.9,
        jev_choice: relation,
        judged_at: 1,
        ...(prefer_first
          ? { prefer: prefer_first === a ? 'a' : 'b', prefer_confidence: 0.8 }
          : {})
      }
    ];
  }

  /**
   * @param {string[]} display_order
   * @param {Record<string, any>} relations
   * @returns {any}
   */
  function startQueue(display_order, relations) {
    return {
      revision: 1,
      queue: [],
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'S-1', added_at: 1 }] },
        { id: 's2', entries: [] }
      ],
      lane_states: {},
      pr_wait: [],
      done: [],
      attempts: {},
      placement_relations: relations,
      placement_status: Object.fromEntries(
        display_order.map((id) => [id, { state: 'ready' }])
      )
    };
  }

  /**
   * The tabs' recompute: the reply snapshot's own relations, with the
   * display order and priorities the table was computed with.
   *
   * @param {string[]} display_order
   * @param {Record<string, number>} priority
   * @returns {(queue: any, chosen: string[]) => import('./compute.js').PlacementPlan}
   */
  function recomputeWith(display_order, priority) {
    return (queue, chosen) =>
      computePlacement({
        queue,
        relations: queue.placement_relations,
        display_order,
        priority,
        chosen
      });
  }

  test('lands every bundle of a plan with preferences on its table place without moved', async () => {
    // Lone parallel D = C-1, A = C-2, B = C-3, C = C-4 with preferences
    // A→B→C→A and A→D; the C-5/C-6 bundle goes first by priority and its
    // steps follow C-6's preference against that priority.
    const display_order = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6'];
    const priority = { 'C-5': 1, 'C-6': 2 };
    const relations = Object.fromEntries([
      jev('C-2', 'C-3', 'independent', 'C-2'),
      jev('C-3', 'C-4', 'independent', 'C-3'),
      jev('C-4', 'C-2', 'independent', 'C-4'),
      jev('C-2', 'C-1', 'independent', 'C-2'),
      jev('C-1', 'C-3', 'independent'),
      jev('C-1', 'C-4', 'independent'),
      jev('C-5', 'C-6', 'conflict', 'C-6')
    ]);
    const start = startQueue(display_order, relations);
    const recompute = recomputeWith(display_order, priority);
    const shown = recompute(start, display_order).order;
    const store = storeStandIn(relations);
    /** @type {any} */
    let latest = start;
    const transport = vi.fn(async (type, payload) => {
      latest = store(latest, type, payload);
      return { applied: true, conflict: false, queue: latest };
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => latest
    });

    expect(shown.map((item) => [item.id, item.lane, item.before])).toEqual([
      ['C-6', 's2', null],
      ['C-5', 's2', 'C-6'],
      ['C-2', 'parallel', null],
      ['C-1', 'parallel', 'C-2'],
      ['C-3', 'parallel', 'C-1'],
      ['C-4', 'parallel', 'C-3']
    ]);
    expect(result).toEqual({
      placed: ['C-6', 'C-5', 'C-2', 'C-1', 'C-3', 'C-4'],
      stopped: null
    });
    expect({
      parallel: latest.queue.map((/** @type {any} */ e) => e.bead_id),
      s2: latest.serial_lanes[1].entries.map(
        (/** @type {any} */ e) => e.bead_id
      )
    }).toEqual({ parallel: ['C-2', 'C-1', 'C-3', 'C-4'], s2: ['C-6', 'C-5'] });
  });

  test('lands predecessor bundles with a mandatory cycle and a preference without moved', async () => {
    // Five predecessors of S-1: C-1→C-2→C-3→C-1 is a jev order cycle and
    // C-5 is better landed before C-4.
    const display_order = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5'];
    /**
     * @param {string} first
     * @param {string} second
     * @returns {[string, Record<string, any>]}
     */
    const order = (first, second) => {
      const [a, b] = first < second ? [first, second] : [second, first];
      return [
        placementPairKey(a, b),
        {
          a,
          b,
          relation: first === a ? 'a_first' : 'b_first',
          source: 'jev',
          confidence: 0.9,
          jev_choice: first === a ? 'a_first' : 'b_first',
          judged_at: 1
        }
      ];
    };
    const relations = Object.fromEntries([
      ...display_order.map((id) => fixed(id, 'S-1', 'blocks')),
      order('C-1', 'C-2'),
      order('C-2', 'C-3'),
      order('C-3', 'C-1'),
      jev('C-4', 'C-5', 'independent', 'C-5'),
      jev('C-1', 'C-4', 'independent'),
      jev('C-1', 'C-5', 'independent'),
      jev('C-2', 'C-4', 'independent'),
      jev('C-2', 'C-5', 'independent'),
      jev('C-3', 'C-4', 'independent'),
      jev('C-3', 'C-5', 'independent')
    ]);
    const start = startQueue(display_order, relations);
    const recompute = recomputeWith(display_order, {});
    const shown = recompute(start, display_order).order;
    const store = storeStandIn(relations);
    /** @type {any} */
    let latest = start;
    const transport = vi.fn(async (type, payload) => {
      latest = store(latest, type, payload);
      return { applied: true, conflict: false, queue: latest };
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => latest
    });

    expect(shown.map((item) => item.id)).toEqual([
      'C-5',
      'C-4',
      'C-1',
      'C-2',
      'C-3'
    ]);
    expect(result).toEqual({
      placed: ['C-5', 'C-4', 'C-1', 'C-2', 'C-3'],
      stopped: null
    });
  });

  test('lands the rest at recomputed places when a reply snapshot carries a new preference', async () => {
    const display_order = ['C-1', 'C-2', 'C-3'];
    const relations = Object.fromEntries([
      jev('C-1', 'C-2', 'independent'),
      jev('C-1', 'C-3', 'independent'),
      jev('C-2', 'C-3', 'independent')
    ]);
    const start = startQueue(display_order, relations);
    const recompute = recomputeWith(display_order, {});
    const shown = recompute(start, display_order).order;
    const store = storeStandIn(relations);
    /** @type {any} */
    let latest = start;
    const transport = vi.fn(async (type, payload) => {
      latest = {
        ...store(latest, type, payload),
        placement_relations: Object.fromEntries([
          jev('C-1', 'C-2', 'independent'),
          jev('C-1', 'C-3', 'independent'),
          jev('C-2', 'C-3', 'independent', 'C-3')
        ])
      };
      return { applied: true, conflict: false, queue: latest };
    });

    const result = await sendPlacementBatch({
      transport,
      root_dir: '',
      shown,
      queue: start,
      recompute,
      adopt: () => {},
      snapshot: () => latest
    });

    expect(shown.map((item) => item.id)).toEqual(['C-1', 'C-2', 'C-3']);
    expect(result.placed).toEqual(['C-1', 'C-3', 'C-2']);
    expect(result.stopped).toBeNull();
    expect(result.relocated?.length).toBeGreaterThan(0);
  });
});

test('confirms a lost replan reply from the actual waiting order', async () => {
  const plan = computePlacement({
    mode: 'replan',
    queue: { revision: 4 },
    chosen: ['A'],
    relations: {},
    display_order: ['A']
  });
  const transport = vi
    .fn()
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce({
      queue: { revision: 5, queue: [{ bead_id: 'A' }] }
    });

  const result = await sendReplan(transport, '/repo', plan, vi.fn());

  expect(result.stopped).toBeNull();
  expect(transport.mock.calls.map(([type]) => type)).toEqual([
    'worker-queue-replan',
    'worker-placement-preview'
  ]);
});

describe('sendReplan with beads left out by the server', () => {
  const skipped = [{ id: 'B', reason: 'plan_missing' }];

  function automaticReplan() {
    return {
      ...computePlacement({
        mode: 'replan',
        queue: { revision: 4 },
        chosen: ['A', 'B'],
        relations: {},
        display_order: ['A', 'B']
      }),
      auto_position: true
    };
  }

  test('reports the seated and the left out beads', async () => {
    const positions = [
      { bead_id: 'A', lane: 'parallel', index: 0, source: 'recommended' }
    ];
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      positions,
      skipped,
      queue: { revision: 5, queue: [{ bead_id: 'A' }] }
    });

    const result = await sendReplan(
      transport,
      '/repo',
      automaticReplan(),
      vi.fn()
    );

    expect(result).toEqual({
      placed: ['A'],
      positions,
      skipped,
      stopped: null
    });
  });

  test('reports only the left out beads when nothing changed', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: false,
      conflict: false,
      skipped,
      queue: { revision: 4, queue: [] }
    });

    const result = await sendReplan(
      transport,
      '/repo',
      automaticReplan(),
      vi.fn()
    );

    expect(result).toEqual({ placed: [], skipped, stopped: null });
  });
});
