/** @vitest-environment node */
import { describe, expect, test } from 'vitest';
import { placementPairKey } from '../../../server/placement/wire.js';
import {
  computePlacement,
  registrationPlan,
  sameBundle,
  samePlace
} from './compute.js';

/**
 * A wire relation built from the candidate's side: `kind` is how `c` relates
 * to `x` (`c_first`, `x_first`, `conflict`, `independent`, `unknown`).
 *
 * @param {string} c
 * @param {string} x
 * @param {'c_first'|'x_first'|'conflict'|'independent'|'unknown'} kind
 * @param {Record<string, any>} [extra]
 * @returns {[string, any]}
 */
function rel(c, x, kind, extra = {}) {
  const [a, b] = c < x ? [c, x] : [x, c];
  /** @param {string|null} k */
  const toWire = (k) =>
    k === 'c_first'
      ? c === a
        ? 'a_first'
        : 'b_first'
      : k === 'x_first'
        ? c === a
          ? 'b_first'
          : 'a_first'
        : k;
  const source = extra.source || 'jev';
  return [
    placementPairKey(a, b),
    {
      a,
      b,
      relation: toWire(kind),
      overlap: extra.overlap,
      shared_files: extra.shared_files,
      source,
      ...(extra.basis ? { basis: extra.basis } : {}),
      ...(extra.in_lane ? { in_lane: true } : {}),
      confidence: source === 'jev' ? (extra.confidence ?? 0.9) : null,
      jev_choice:
        source === 'jev'
          ? toWire(extra.jev_choice ?? (kind === 'unknown' ? null : kind))
          : null,
      judged_at: source === 'jev' ? (extra.judged_at ?? 1000) : null
    }
  ];
}

/**
 * @param {Partial<any>} [over]
 * @returns {any}
 */
function queueOf(over = {}) {
  return {
    revision: 7,
    queue: [],
    serial_lane_count: 2,
    serial_lanes: [
      { id: 's1', entries: [] },
      { id: 's2', entries: [] }
    ],
    lane_states: {},
    pr_wait: [],
    done: [],
    attempts: {},
    ...over
  };
}

/**
 * @param {string[]} ids
 * @returns {Array<{ bead_id: string, added_at: number }>}
 */
function entries(ids) {
  return ids.map((bead_id, index) => ({ bead_id, added_at: index + 1 }));
}

/**
 * @param {Partial<import('./compute.js').PlacementInput> & { pairs?: Array<[string, any]> }} input
 */
function plan(input) {
  return computePlacement({
    ...input,
    queue: input.queue || queueOf(),
    relations: Object.fromEntries(input.pairs || []),
    display_order: input.display_order || ['C-1', 'C-2', 'C-3'],
    ...(input.priority ? { priority: input.priority } : {}),
    chosen: input.chosen || ['C-1'],
    candidates: input.candidates || input.chosen || ['C-1']
  });
}

test('keeps a merge-only neighbor out of a semantic conflict bundle', () => {
  const chosen = ['A', 'B', 'C'];
  const pairs = [
    rel('A', 'B', 'conflict'),
    rel('B', 'C', 'conflict', {
      jev_choice: 'merge_only',
      overlap: ['x.js'],
      shared_files: ['x.js']
    })
  ];

  const aggressive = plan({ chosen, pairs });
  const conservative = plan({
    chosen,
    pairs,
    placement_strategy: 'conservative'
  });

  expect(aggressive.layout).toEqual({
    parallel: ['C'],
    s1: ['A', 'B'],
    s2: []
  });
  expect(aggressive.merge_risks).toMatchObject([
    { a: 'B', b: 'C', paths: ['x.js'] }
  ]);
  expect(conservative.layout.s1).toEqual(chosen);
  expect(conservative.merge_risks).toEqual([]);
});

test('redistributes two unrelated serial bundles and one independent waiting row from a single folder', () => {
  const ids = ['A', 'B', 'C', 'D', 'E'];
  const queue = queueOf({
    serial_lanes: [
      { id: 's1', entries: entries(ids) },
      { id: 's2', entries: [] }
    ]
  });
  const pairs = [
    rel('A', 'B', 'conflict'),
    rel('C', 'D', 'conflict'),
    rel('B', 'C', 'conflict', {
      jev_choice: 'a_first',
      confidence: 0.79,
      overlap: ['src']
    }),
    rel('D', 'E', 'conflict', {
      jev_choice: 'independent',
      confidence: 0.85,
      overlap: ['src']
    })
  ];

  const result = plan({ queue, chosen: [], mode: 'replan', pairs });
  const safe = plan({
    queue,
    chosen: [],
    mode: 'replan',
    pairs,
    placement_strategy: 'conservative'
  });

  expect(result.layout).toEqual({
    parallel: ['E'],
    s1: ['A', 'B'],
    s2: ['C', 'D']
  });
  expect(result.merge_risks).toHaveLength(2);
  expect(safe.layout.s1).toEqual(ids);
});

test('applies a required same-file order even against a preference cycle', () => {
  const pairs = [
    rel('C', 'A', 'c_first', { overlap: ['f'], shared_files: ['f'] }),
    preferring(rel('A', 'B', 'conflict'), 'A'),
    preferring(rel('B', 'C', 'conflict'), 'B')
  ];

  const result = plan({ chosen: ['A', 'B', 'C'], pairs });

  expect(result.layout.s1?.indexOf('C')).toBeLessThan(
    result.layout.s1?.indexOf('A') ?? -1
  );
});

/**
 * A wire relation with an adopted preference: `first` is the bead better
 * landed first (UI-unf5 §3.3).
 *
 * @param {[string, any]} entry - A relation from {@link rel}.
 * @param {string} first
 * @param {number} [confidence]
 * @returns {[string, any]}
 */
function preferring(entry, first, confidence = 0.8) {
  const [key, raw] = entry;
  return [
    key,
    {
      ...raw,
      prefer: first === raw.a ? 'a' : 'b',
      prefer_confidence: confidence
    }
  ];
}

/**
 * An implementation attempt record as the snapshot carries it.
 *
 * @param {string} bead_id
 * @param {string} status
 * @param {Record<string, any>} [extra]
 * @returns {[string, any]}
 */
function attempt(bead_id, status, extra = {}) {
  const attempt_id = `att-${bead_id}-${status}`;
  return [
    attempt_id,
    {
      attempt_id,
      bead_id,
      kind: 'implementation',
      status,
      started_at: 100,
      serial_lane_id: null,
      ...extra
    }
  ];
}

/**
 * A fixed `blocks` relation between two queued beads: `blocker` lands first.
 *
 * @param {string} blocker
 * @param {string} blockee
 * @returns {[string, any]}
 */
function memberBlocks(blocker, blockee) {
  return rel(blocker, blockee, 'c_first', { source: 'fixed', basis: 'blocks' });
}

describe('computePlacement bundles', () => {
  test('joins candidates linked by a constraint into one bundle', () => {
    const result = plan({
      chosen: ['C-1', 'C-2', 'C-3'],
      pairs: [
        rel('C-1', 'C-2', 'conflict'),
        rel('C-1', 'C-3', 'independent'),
        rel('C-2', 'C-3', 'independent')
      ]
    });

    expect(result.order.map((item) => [item.id, item.bundle])).toEqual([
      ['C-1', 0],
      ['C-2', 0],
      ['C-3', 1]
    ]);
  });

  test('orders a bundle by c_first and x_first before display order', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-2', 'C-1', 'c_first')]
    });

    expect(result.order.map((item) => item.id)).toEqual(['C-2', 'C-1']);
  });

  test('honors direct blocks in an automatic same-file cycle and reports the cycle', () => {
    const chosen = ['B', 'A', 'C'];
    const file = { overlap: ['f.js'], shared_files: ['f.js'] };
    const pairs = [
      memberBlocks('A', 'B'),
      rel('B', 'C', 'c_first', file),
      rel('C', 'A', 'c_first', file)
    ];
    const input = {
      chosen,
      display_order: chosen,
      priority: { B: 0, A: 1, C: 2 },
      pairs
    };

    const automatic = plan({ ...input, policy: 'automatic' });
    const preview = plan(input);

    expect(automatic.layout.s1).toEqual(preview.layout.s1);
    expect(automatic.layout.s1?.indexOf('A')).toBeLessThan(
      automatic.layout.s1?.indexOf('B') ?? -1
    );
    expect(automatic.by_id.B.warnings).toContainEqual({ code: 'order_cycle' });
  });

  test('keeps display order and warns on the reversed pair in a recommendation cycle', () => {
    const result = plan({
      chosen: ['C-1', 'C-2', 'C-3'],
      pairs: [
        rel('C-1', 'C-2', 'c_first'),
        rel('C-2', 'C-3', 'c_first'),
        rel('C-3', 'C-1', 'c_first')
      ]
    });

    expect(result.order.map((item) => item.id)).toEqual(['C-1', 'C-2', 'C-3']);
    expect(
      result.order.map((item) => item.warnings.map((warning) => warning.code))
    ).toEqual([['recommended_order'], [], ['recommended_order']]);
  });

  test('puts two conflicting candidates of an empty queue in one serial lane in apply order', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(
      result.order.map((item) => [item.id, item.lane, item.index, item.before])
    ).toEqual([
      ['C-1', 's1', 0, null],
      ['C-2', 's1', 1, 'C-1']
    ]);
  });

  test('puts a lone candidate without constraints at the parallel tail', () => {
    const queue = queueOf({ queue: entries(['P-1']) });

    const result = plan({ queue, pairs: [rel('C-1', 'P-1', 'independent')] });

    expect(result.by_id['C-1']).toMatchObject({
      lane: 'parallel',
      index: 1,
      before: 'P-1'
    });
  });

  test('appends a bundle with an empty K at the lane tail in bundle order', () => {
    const result = plan({
      chosen: ['C-1', 'C-2', 'C-3'],
      pairs: [
        rel('C-1', 'C-2', 'conflict'),
        rel('C-1', 'C-3', 'conflict'),
        rel('C-2', 'C-3', 'independent')
      ]
    });

    expect(result.layout.s1).toEqual(['C-1', 'C-2', 'C-3']);
    expect(result.order.map((item) => [item.id, item.before])).toEqual([
      ['C-1', null],
      ['C-2', 'C-1'],
      ['C-3', 'C-2']
    ]);
  });

  test('gives the remaining candidates the same places once the first is in', () => {
    const pairs = [
      rel('C-1', 'C-2', 'conflict'),
      rel('C-1', 'C-3', 'conflict'),
      rel('C-2', 'C-3', 'independent')
    ];
    const after_first = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['C-1']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue: after_first,
      chosen: ['C-2', 'C-3'],
      pairs
    });

    expect(
      result.order.map((item) => [item.id, item.lane, item.before])
    ).toEqual([
      ['C-2', 's1', 'C-1'],
      ['C-3', 's1', 'C-2']
    ]);
  });

  test('recounts the serial lanes before placing the next bundle', () => {
    const result = plan({
      chosen: ['C-1', 'C-2', 'C-3', 'C-4'],
      display_order: ['C-1', 'C-2', 'C-3', 'C-4'],
      pairs: [rel('C-1', 'C-2', 'conflict'), rel('C-3', 'C-4', 'conflict')]
    });

    expect(result.order.map((item) => [item.id, item.lane])).toEqual([
      ['C-1', 's1'],
      ['C-2', 's1'],
      ['C-3', 's2'],
      ['C-4', 's2']
    ]);
  });
});

describe('computePlacement lane rules', () => {
  test('places the candidate at the lane tail after its x_first item when K stands in one serial lane', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: entries(['S-1', 'S-2']) }
      ]
    });

    const result = plan({ queue, pairs: [rel('C-1', 'S-1', 'x_first')] });

    expect(result.by_id['C-1']).toMatchObject({
      lane: 's2',
      index: 2,
      final_index: 2,
      before: 'S-2'
    });
  });

  test('warns when appending reverses the recommended order against a waiting row', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1', 'S-2']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({ queue, pairs: [rel('C-1', 'S-2', 'c_first')] });

    expect(result.layout.s1).toEqual(['S-1', 'S-2', 'C-1']);
    expect(result.by_id['C-1'].warnings).toEqual([
      { code: 'recommended_order', other: 'S-2', other_lane: 's1' }
    ]);
  });

  test('chooses the lane that can wait for the most conflict partners', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: entries(['T-1', 'T-2']) }
      ]
    });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'S-1', 'conflict'),
        rel('C-1', 'T-1', 'conflict'),
        rel('C-1', 'T-2', 'conflict')
      ]
    });

    expect(result.layout.s2).toEqual(['T-1', 'T-2', 'C-1']);
    expect(result.by_id['C-1'].warnings).toEqual([
      { code: 'concurrent', other: 'S-1', other_lane: 's1' }
    ]);
  });

  test('keeps a conflicting parallel partner in its current position', () => {
    const queue = queueOf({ queue: entries(['P-1']) });

    const result = plan({ queue, pairs: [rel('C-1', 'P-1', 'conflict')] });

    expect(result.layout.parallel).toEqual(['P-1']);
    expect(result.by_id['C-1']).toMatchObject({
      lane: 's1',
      warnings: [{ code: 'concurrent', other: 'P-1', other_lane: 'parallel' }]
    });
  });

  test('keeps a candidate whose recommended in-lane bounds cross', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1', 'S-2']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      pairs: [rel('C-1', 'S-1', 'c_first'), rel('C-1', 'S-2', 'x_first')]
    });

    expect(result.layout.s1).toEqual(['S-1', 'S-2', 'C-1']);
    expect(
      result.by_id['C-1'].warnings.map((warning) => warning.other)
    ).toEqual(['S-1']);
  });

  test('chooses another lane when appending here would disturb the existing blocks order', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1', 'S-2', 'S-3']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'S-1', 'conflict'),
        rel('C-1', 'S-3', 'c_first'),
        // An in-lane edge the lane order does not satisfy yet: S-3 blocks S-1.
        rel('S-3', 'S-1', 'c_first', {
          source: 'fixed',
          basis: 'blocks',
          in_lane: true
        })
      ]
    });

    expect(result.layout.s1).toEqual(['S-1', 'S-2', 'S-3']);
    expect(result.layout.s2).toEqual(['C-1']);
  });

  test('reads an occupying lineage from lane_states as standing in its serial lane', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: entries(['S-1']) }
      ],
      lane_states: { s2: { occupied_by: ['R-1'] } },
      pr_wait: [{ bead_id: 'R-1' }]
    });

    const result = plan({ queue, pairs: [rel('C-1', 'R-1', 'x_first')] });

    expect(result.by_id['C-1']).toMatchObject({
      lane: 's2',
      index: 1,
      before: 'S-1'
    });
  });

  test('keeps a lane whose in-lane blocks edges form a cycle in its order', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-2', 'S-1']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'S-1', 'conflict'),
        // The server ships a two-way in-lane blocks pair as `conflict`.
        rel('S-1', 'S-2', 'conflict', {
          source: 'fixed',
          basis: 'blocks',
          in_lane: true
        })
      ]
    });

    expect(result.layout.s1).toEqual(['S-2', 'S-1', 'C-1']);
  });

  test('keeps an unshelved PR wait unbound', () => {
    const queue = queueOf({ pr_wait: [{ bead_id: 'R-1' }] });

    const result = plan({ queue, pairs: [rel('C-1', 'R-1', 'conflict')] });

    expect(result.by_id['C-1']).toMatchObject({
      lane: 's1',
      warnings: [{ code: 'concurrent', other: 'R-1', other_lane: 'parallel' }]
    });
  });

  test('skips a shelved pr_wait entry as an occupant', () => {
    const queue = queueOf({
      pr_wait: [{ bead_id: 'R-1' }],
      merge_shelved: { 'R-1': { at: 1 } }
    });

    const result = plan({ queue, pairs: [rel('C-1', 'R-1', 'conflict')] });

    expect(result.by_id['C-1'].warnings).toEqual([]);
    expect(result.by_id['C-1'].reasons).toEqual([]);
  });
});

describe('computePlacement relations', () => {
  test('places by the fixed relation and cites it as 고정', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: entries(['S-1']) }
      ]
    });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'S-1', 'x_first', {
          source: 'fixed',
          basis: 'blocks',
          jev_choice: 'independent'
        })
      ]
    });

    expect(result.by_id['C-1'].lane).toBe('s2');
    expect(result.by_id['C-1'].reasons[0]).toMatchObject({
      other: 'S-1',
      relation: 'x_first',
      source: 'fixed',
      basis: 'blocks'
    });
  });

  test('ignores a jev answer below 0.8 for placement and lists it as 참고', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'S-1', 'unknown', {
          jev_choice: 'conflict',
          confidence: 0.79
        })
      ]
    });

    expect(result.by_id['C-1'].lane).toBe('parallel');
    expect(result.by_id['C-1'].references.map((line) => line.other)).toEqual([
      'S-1'
    ]);
  });

  test('leaves a jev answer below 0.5 out of the 참고 lines', () => {
    const queue = queueOf({ queue: entries(['P-1']) });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'P-1', 'unknown', {
          jev_choice: 'conflict',
          confidence: 0.4
        })
      ]
    });

    expect(result.by_id['C-1'].references).toEqual([]);
  });

  test('marks a candidate whose every relation is unknown as only_unknown', () => {
    const queue = queueOf({ queue: entries(['P-1']) });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'P-1', 'unknown', {
          jev_choice: 'conflict',
          confidence: 0.6
        })
      ]
    });

    expect(result.by_id['C-1'].only_unknown).toBe(true);
  });

  test('adds one representative adopted independent to the reasons', () => {
    const queue = queueOf({ queue: entries(['P-1', 'P-2']) });

    const result = plan({
      queue,
      pairs: [
        rel('C-1', 'P-1', 'independent', { confidence: 0.85 }),
        rel('C-1', 'P-2', 'independent', { confidence: 0.95 })
      ]
    });

    expect(result.by_id['C-1'].reasons.map((line) => line.other)).toEqual([
      'P-2'
    ]);
  });
});

/**
 * A two-lane snapshot whose both serial lanes are held by a running lineage.
 *
 * @param {Partial<any>} [over]
 * @returns {any}
 */
function busyLanes(over = {}) {
  return queueOf({
    lane_states: {
      s1: { occupied_by: ['R-1'] },
      s2: { occupied_by: ['R-2'] }
    },
    ...over
  });
}

describe('computePlacement new serial lanes (UI-lsr4)', () => {
  test('keeps new replan candidates in selection order instead of opening an extra lane', () => {
    const chosen = ['C-2', 'C-1'];
    const queue = busyLanes({
      auto_position: true,
      placement_status: { 'C-1': { state: 'ready' }, 'C-2': { state: 'ready' } }
    });

    const result = registrationPlan({
      queue,
      mode: 'replan',
      chosen,
      display_order: chosen,
      relations: Object.fromEntries([rel('C-1', 'C-2', 'conflict')])
    });

    expect(result.layout.parallel).toEqual(chosen);
    expect(result.lane_count).toBe(2);
  });

  test('opens a new serial lane when every lane is occupied', () => {
    const queue = busyLanes();

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.order.map((item) => [item.id, item.lane])).toEqual([
      ['C-1', 's3'],
      ['C-2', 's3']
    ]);
    expect(result.lane_count).toBe(3);
    expect(result.configured_lane_count).toBe(2);
  });

  test('prefers an empty existing lane over a new one', () => {
    const queue = queueOf({ lane_states: { s1: { occupied_by: ['R-1'] } } });

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.by_id['C-1'].lane).toBe('s2');
    expect(result.lane_count).toBe(2);
  });

  test('stays within five lanes', () => {
    const queue = queueOf({
      serial_lane_count: 5,
      serial_lanes: [
        { id: 's1', entries: entries(['S-1', 'S-2']) },
        { id: 's2', entries: entries(['S-3']) },
        { id: 's3', entries: [] },
        { id: 's4', entries: entries(['S-4']) },
        { id: 's5', entries: entries(['S-5']) }
      ],
      lane_states: {
        s1: { occupied_by: [] },
        s2: { occupied_by: ['R-2'] },
        s3: { occupied_by: ['R-3'] },
        s4: { occupied_by: ['R-4'] },
        s5: { occupied_by: ['R-5'] }
      }
    });

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.by_id['C-1'].lane).toBe('s3');
    expect(result.lane_count).toBe(5);
  });

  test('reproduces every place after the lane count grows', () => {
    const chosen = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5'];
    const display_order = chosen;
    const pairs = [
      rel('C-1', 'C-2', 'conflict'),
      rel('C-3', 'C-4', 'conflict')
    ];
    const before = plan({ queue: busyLanes(), chosen, display_order, pairs });
    const grown = busyLanes({
      serial_lane_count: before.lane_count,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] },
        { id: 's3', entries: [] },
        { id: 's4', entries: [] }
      ]
    });

    const after = plan({ queue: grown, chosen, display_order, pairs });

    expect(before.lane_count).toBe(4);
    expect(after.lane_count).toBe(4);
    for (const id of chosen) {
      expect(samePlace(before.by_id[id], after.by_id[id])).toBe(true);
    }
  });

  test('skips a hidden occupied lane when opening a new one', () => {
    const queue = busyLanes({
      lane_states: {
        s1: { occupied_by: ['R-1'] },
        s2: { occupied_by: ['R-2'] },
        s3: { hidden: true, occupied_by: ['R-3'] }
      }
    });

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.by_id['C-1'].lane).toBe('s4');
    expect(result.lane_count).toBe(4);
  });

  test('keeps a hidden occupant out of the configured lanes', () => {
    const queue = queueOf({
      lane_states: { s3: { hidden: true, occupied_by: ['R-3'] } }
    });

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.by_id['C-1'].lane).toBe('s1');
    expect(result.lane_count).toBe(2);
  });
});

describe('computePlacement pair counts (UI-lsr4)', () => {
  test('counts every compared pair by kind', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['P-1', 'P-2', 'P-3', 'P-4']) }
      ]
    });

    const result = plan({
      queue,
      chosen: ['C-1'],
      candidates: ['C-1', 'C-2'],
      pairs: [
        rel('C-1', 'P-1', 'independent'),
        rel('C-1', 'P-2', 'independent'),
        rel('C-1', 'P-3', 'x_first'),
        rel('C-1', 'P-4', 'unknown', { confidence: 0.4 }),
        rel('C-1', 'C-2', 'c_first')
      ]
    });

    expect(result.by_id['C-1'].pair_counts).toEqual({
      total: 5,
      conflict: 1,
      order: 1,
      independent: 2,
      unknown: 1
    });
  });
});

describe('computePlacement chosen set', () => {
  test('recomputes the remaining candidate when the chosen set shrinks', () => {
    const pairs = [rel('C-1', 'C-2', 'conflict')];

    const both = plan({ chosen: ['C-1', 'C-2'], pairs });
    const alone = plan({
      chosen: ['C-2'],
      candidates: ['C-1', 'C-2'],
      pairs
    });

    expect(both.by_id['C-2'].before).toBe('C-1');
    expect(alone.by_id['C-2'].before).toBeNull();
  });

  test('shows a constraint with an unchosen candidate only as an outside line', () => {
    const result = plan({
      chosen: ['C-1'],
      candidates: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.by_id['C-1'].reasons).toEqual([]);
    expect(result.by_id['C-1'].outside.map((line) => line.other)).toEqual([
      'C-2'
    ]);
  });

  test('puts a single candidate with an unplaced same-file partner in a serial lane', () => {
    const pairs = [
      rel('C-1', 'C-2', 'conflict', { source: 'fixed', basis: 'file' })
    ];

    const result = plan({ chosen: ['C-1'], candidates: ['C-1', 'C-2'], pairs });

    expect(result.by_id['C-1']).toMatchObject({ lane: 's1', before: null });
  });

  test('sends the same-file partner after the first once it is queued', () => {
    const pairs = [
      rel('C-1', 'C-2', 'conflict', { source: 'fixed', basis: 'file' })
    ];
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['C-1']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({ queue, chosen: ['C-2'], candidates: ['C-2'], pairs });

    expect(result.by_id['C-2']).toMatchObject({ lane: 's1', before: 'C-1' });
  });

  test('keeps a lone candidate without an outside constraint parallel', () => {
    const result = plan({
      chosen: ['C-1'],
      candidates: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'C-2', 'independent')]
    });

    expect(result.by_id['C-1'].lane).toBe('parallel');
  });

  test('keeps the revision the plan was computed on', () => {
    const result = plan({ queue: queueOf({ revision: 42 }) });

    expect(result.revision).toBe(42);
  });
});

describe('computePlacement predecessors (UI-ey6v §3.4)', () => {
  /**
   * A direct `blocks` relation: the candidate must land before the other.
   *
   * @param {string} c
   * @param {string} x
   */
  function blocks(c, x) {
    return rel(c, x, 'c_first', { source: 'fixed', basis: 'blocks' });
  }

  /**
   * A same-file relation.
   *
   * @param {string} c
   * @param {string} x
   */
  function fileConflict(c, x) {
    return rel(c, x, 'conflict', { source: 'fixed', basis: 'file' });
  }

  /** S-1 waits in s1, and R-1 occupies s2. */
  function busyQueue() {
    return queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: [] }
      ],
      lane_states: { s2: { occupied_by: ['R-1'] } },
      pr_wait: [{ bead_id: 'R-1' }]
    });
  }

  test('places a direct blocks predecessor of a waiting member in the parallel lane', () => {
    const result = plan({ queue: busyQueue(), pairs: [blocks('C-1', 'S-1')] });

    expect(result.by_id['C-1']).toMatchObject({
      lane: 'parallel',
      before: null
    });
  });

  test('places a direct blocks predecessor of a lane occupant in the parallel lane', () => {
    const result = plan({ queue: busyQueue(), pairs: [blocks('C-1', 'R-1')] });

    expect(result.by_id['C-1'].lane).toBe('parallel');
  });

  test('places the predecessor in the parallel lane despite a file conflict in a serial lane', () => {
    const result = plan({
      queue: busyQueue(),
      pairs: [blocks('C-1', 'R-1'), fileConflict('C-1', 'S-1')]
    });

    expect(result.by_id['C-1'].lane).toBe('parallel');
  });

  test('warns predecessor_parallel for the file conflict and nothing for the blocks line', () => {
    const result = plan({
      queue: busyQueue(),
      pairs: [blocks('C-1', 'R-1'), fileConflict('C-1', 'S-1')]
    });

    expect(result.by_id['C-1'].warnings).toEqual([
      { code: 'predecessor_parallel', other: 'S-1', other_lane: 's1' }
    ]);
  });

  test('warns predecessor_parallel for a conflict with a chosen candidate', () => {
    const result = plan({
      queue: busyQueue(),
      chosen: ['C-1', 'C-2'],
      pairs: [blocks('C-1', 'S-1'), fileConflict('C-1', 'C-2')]
    });

    expect(result.by_id['C-1'].warnings).toEqual([
      { code: 'predecessor_parallel', other: 'C-2', other_lane: 'parallel' }
    ]);
  });

  test('keeps a successor of a member in that member lane without a warning', () => {
    const result = plan({
      queue: busyQueue(),
      pairs: [
        rel('C-1', 'S-1', 'x_first', { source: 'fixed', basis: 'blocks' })
      ]
    });

    expect(result.by_id['C-1']).toMatchObject({ lane: 's1', warnings: [] });
  });

  test('emits no uncovered warning for any blocks line', () => {
    const queue = queueOf({
      queue: entries(['P-1', 'P-2']),
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: entries(['S-2']) }
      ]
    });

    const result = plan({
      queue,
      pairs: [
        // Followed into s1 by covering it.
        rel('C-1', 'S-1', 'conflict', { source: 'fixed', basis: 'file' }),
        rel('C-1', 'S-2', 'x_first', { source: 'fixed', basis: 'blocks' }),
        rel('C-1', 'P-1', 'x_first', { source: 'fixed', basis: 'blocks' }),
        rel('C-1', 'P-2', 'conflict', { source: 'fixed', basis: 'blocks' })
      ]
    });

    expect(result.by_id['C-1'].warnings).toEqual([]);
  });

  test('takes the predecessor out of its bundle and lanes the rest without it', () => {
    const result = plan({
      queue: busyQueue(),
      display_order: ['C-1', 'C-2', 'C-3'],
      chosen: ['C-1', 'C-2', 'C-3'],
      pairs: [
        blocks('C-1', 'S-1'),
        fileConflict('C-1', 'C-2'),
        fileConflict('C-2', 'C-3')
      ]
    });

    expect(
      result.order.map((item) => [item.id, item.lane, item.bundle])
    ).toEqual([
      ['C-2', 's3', 0],
      ['C-3', 's3', 0],
      ['C-1', 'parallel', 1]
    ]);
  });

  test('warns a lone partner of a predecessor that they may run together', () => {
    const result = plan({
      queue: busyQueue(),
      chosen: ['C-1', 'C-2'],
      pairs: [blocks('C-1', 'S-1'), fileConflict('C-1', 'C-2')]
    });

    expect(result.by_id['C-2']).toMatchObject({
      lane: 'parallel',
      warnings: [{ code: 'concurrent', other: 'C-1', other_lane: 'parallel' }]
    });
  });

  test('keeps a chosen bundle ordered by blocks in its serial lane', () => {
    const result = plan({
      display_order: ['C-2', 'C-1'],
      chosen: ['C-1', 'C-2'],
      pairs: [blocks('C-1', 'C-2')]
    });

    expect(result.order.map((item) => [item.id, item.lane])).toEqual([
      ['C-1', 's1'],
      ['C-2', 's1']
    ]);
  });

  test('keeps a lone candidate that only blocks an unplaced candidate in a serial lane', () => {
    const result = plan({
      chosen: ['C-1'],
      candidates: ['C-1', 'C-2'],
      pairs: [blocks('C-1', 'C-2')]
    });

    expect(result.by_id['C-1'].lane).toBe('s1');
  });
});

describe('immovable partners', () => {
  test('preserves two conflicting parallel occupants without blocking a replan', () => {
    const queue = queueOf({
      queue: entries(['R', 'S']),
      attempts: Object.fromEntries([
        attempt('R', 'running'),
        attempt('S', 'running')
      ])
    });

    const result = plan({
      mode: 'replan',
      queue,
      pairs: [rel('R', 'S', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.layout.parallel).toEqual(['R', 'S', 'C-1']);
  });

  test('warns about a user pin that conflicts with a parallel occupant', () => {
    const queue = queueOf({
      queue: entries(['R', 'W']),
      attempts: Object.fromEntries([attempt('R', 'running')])
    });

    const result = plan({
      mode: 'replan',
      queue,
      pins: { W: { lane: 'parallel', index: 1 } },
      pairs: [rel('R', 'W', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.pinned_warnings?.W).toEqual([
      { code: 'concurrent', other: 'R', other_lane: 'parallel' }
    ]);
  });

  test('offers a slot with a warning for a movable waiting row', () => {
    const queue = queueOf({
      queue: entries(['P', 'W', 'R']),
      attempts: Object.fromEntries([attempt('R', 'running')])
    });

    const result = plan({
      mode: 'replan',
      queue,
      pairs: [rel('W', 'R', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.layout.s1).toEqual(['W']);
    expect(result.order.map((row) => row.id)).toContain('C-1');
    expect(result.by_id.W.warnings).toEqual([
      { code: 'concurrent', other: 'R', other_lane: 'parallel' }
    ]);
  });

  test('keeps the flagged new candidate while replanning its partner', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({ pr_wait: entries(['R']) }),
      chosen: ['C-1', 'C-2'],
      pairs: [rel('C-1', 'R', 'conflict'), rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.layout.s1).toEqual(['C-1', 'C-2']);
    expect(result.by_id['C-1'].warnings).toEqual([
      { code: 'concurrent', other: 'R', other_lane: 'parallel' }
    ]);
  });

  test('warns about a waiting row behind an already running recommended successor', () => {
    const queue = queueOf({
      queue: entries(['R', 'W']),
      attempts: Object.fromEntries([attempt('R', 'running')])
    });

    const result = plan({
      mode: 'replan',
      queue,
      pairs: [rel('W', 'R', 'c_first')]
    });

    expect(result.blocked).toBe(false);
    expect(result.layout.parallel).toEqual(['R', 'C-1']);
    expect(result.by_id.W.warnings).toContainEqual({
      code: 'recommended_order',
      other: 'R',
      other_lane: 'parallel'
    });
  });

  test('replans around a direct blocks predecessor reserved for the parallel tail', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({ queue: entries(['W']) }),
      chosen: ['C-1', 'C-2'],
      pairs: [memberBlocks('C-1', 'W'), rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.layout.parallel?.at(-1)).toBe('C-1');
    expect(result.bundles.at(-1)?.members).toEqual(['C-1']);
    expect(result.by_id['C-1'].warnings).toEqual([
      { code: 'predecessor_parallel', other: 'C-2', other_lane: 'parallel' }
    ]);
  });

  test.each(['running', 'retry_wait', 'paused', 'failed'])(
    'preserves the waiting row of a %s attempt',
    (status) => {
      const queue = queueOf({
        queue: entries(['R-1']),
        attempts: Object.fromEntries([attempt('R-1', status)])
      });

      const result = plan({
        mode: 'replan',
        queue,
        pairs: [rel('C-1', 'R-1', 'conflict')]
      });

      expect(result.blocked).toBe(false);
      expect(result.layout.parallel).toEqual(['R-1']);
    }
  );

  test('keeps a new candidate with its movable partner in replan', () => {
    const queue = queueOf({ queue: entries(['P-1']) });

    const result = plan({
      mode: 'replan',
      queue,
      pairs: [rel('C-1', 'P-1', 'c_first')]
    });

    expect(result.layout.s1).toEqual(['C-1', 'P-1']);
    expect(result.layout.parallel).toEqual([]);
  });

  test('warns about the other occupant when both partners cannot share a lane', () => {
    const queue = queueOf({
      lane_states: { s1: { occupied_by: ['X'] }, s2: { occupied_by: ['Y'] } }
    });

    const result = plan({
      mode: 'replan',
      queue,
      pairs: [rel('C-1', 'X', 'conflict'), rel('C-1', 'Y', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.by_id['C-1']).toMatchObject({
      lane: 's1',
      warnings: [{ code: 'concurrent', other: 'Y', other_lane: 's2' }]
    });
  });
});

describe('sameBundle', () => {
  test('keeps the same place when a parallel conflict partner starts', () => {
    const waiting = plan({
      queue: queueOf({ queue: entries(['P-1']) }),
      pairs: [rel('C-1', 'P-1', 'conflict')]
    });
    const started = plan({
      queue: queueOf({
        queue: entries(['P-1']),
        attempts: Object.fromEntries([attempt('P-1', 'running')])
      }),
      pairs: [rel('C-1', 'P-1', 'conflict')]
    });

    expect(sameBundle(waiting.by_id['C-1'], started.by_id['C-1'])).toBe(true);
  });
});

describe('samePlace', () => {
  test('compares the lane and the entry right before', () => {
    const shown = { lane: /** @type {'s1'} */ ('s1'), before: 'S-1' };

    expect(samePlace(shown, { lane: 's1', before: 'S-1' })).toBe(true);
    expect(samePlace(shown, { lane: 's1', before: 'S-2' })).toBe(false);
  });
});

describe('computePlacement order slots (UI-unf5 §3.4–§3.7)', () => {
  test('orders the two conflicting candidates of a bundle by a preference against the display order', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      display_order: ['C-1', 'C-2'],
      pairs: [preferring(rel('C-1', 'C-2', 'conflict'), 'C-2')]
    });

    expect(
      result.order.map((item) => [item.id, item.bundle, item.lane, item.before])
    ).toEqual([
      ['C-2', 0, 's1', null],
      ['C-1', 0, 's1', 'C-2']
    ]);
  });

  test('breaks a preference cycle by the base order and keeps a preference coming in from outside it', () => {
    // A = C-2, B = C-3, C = C-4, D = C-1; base order D, A, B, C.
    const pairs = [
      preferring(rel('C-2', 'C-3', 'conflict'), 'C-2'),
      preferring(rel('C-3', 'C-4', 'conflict'), 'C-3'),
      preferring(rel('C-4', 'C-2', 'conflict'), 'C-4'),
      preferring(rel('C-2', 'C-1', 'conflict'), 'C-2'),
      rel('C-1', 'C-3', 'conflict'),
      rel('C-1', 'C-4', 'conflict')
    ];

    const result = plan({
      chosen: ['C-1', 'C-2', 'C-3', 'C-4'],
      display_order: ['C-1', 'C-2', 'C-3', 'C-4'],
      pairs
    });

    expect(result.order.map((item) => item.id)).toEqual([
      'C-2',
      'C-1',
      'C-3',
      'C-4'
    ]);
    expect(result.by_id['C-2'].warnings).toEqual([
      { code: 'recommended_order', other: 'C-4', other_lane: 's1' }
    ]);
  });

  test('finds the preference cycles again among the units still left', () => {
    // P = C-1, X = C-2, Y = C-3, Z = C-4, W = C-5: P→Y→X→P and Y→Z→W→Y share
    // Y. Once P is out, X no longer shares a component with Y, so Y goes next.
    const pairs = [
      preferring(rel('C-1', 'C-3', 'independent'), 'C-1'),
      preferring(rel('C-3', 'C-2', 'independent'), 'C-3'),
      preferring(rel('C-2', 'C-1', 'independent'), 'C-2'),
      preferring(rel('C-3', 'C-4', 'independent'), 'C-3'),
      preferring(rel('C-4', 'C-5', 'independent'), 'C-4'),
      preferring(rel('C-5', 'C-3', 'independent'), 'C-5')
    ];

    const result = plan({
      chosen: ['C-1', 'C-2', 'C-3', 'C-4', 'C-5'],
      display_order: ['C-1', 'C-2', 'C-3', 'C-4', 'C-5'],
      pairs
    });

    expect(result.order.map((item) => item.id)).toEqual([
      'C-1',
      'C-3',
      'C-2',
      'C-4',
      'C-5'
    ]);
  });

  test('keeps both partners and warns about the reversed recommendation', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      display_order: ['C-2', 'C-1'],
      pairs: [
        preferring(rel('C-1', 'C-2', 'conflict'), 'C-1'),
        rel('C-2', 'S-1', 'c_first')
      ]
    });

    expect(result.layout.s1).toEqual(['S-1', 'C-1', 'C-2']);
    expect(result.by_id['C-2'].warnings).toEqual([
      { code: 'recommended_order', other: 'S-1', other_lane: 's1' }
    ]);
  });

  test('lets the priority beat the display order without a preference', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      display_order: ['C-1', 'C-2'],
      priority: { 'C-1': 3, 'C-2': 1 },
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.order.map((item) => item.id)).toEqual(['C-2', 'C-1']);
  });

  test('puts a candidate without a priority after priority 4', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      display_order: ['C-1', 'C-2'],
      priority: { 'C-2': 4 },
      pairs: [rel('C-1', 'C-2', 'conflict')]
    });

    expect(result.order.map((item) => item.id)).toEqual(['C-2', 'C-1']);
  });

  test('blocks a real prerequisite cycle', () => {
    const result = plan({
      chosen: ['C-1', 'C-2', 'C-3'],
      priority: { 'C-3': 0 },
      pairs: [
        memberBlocks('C-1', 'C-2'),
        memberBlocks('C-2', 'C-3'),
        memberBlocks('C-3', 'C-1')
      ]
    });

    expect(result.blocked).toBe(true);
  });

  test('lets a mandatory order beat a preference', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      display_order: ['C-2', 'C-1'],
      pairs: [preferring(rel('C-1', 'C-2', 'c_first'), 'C-2')]
    });

    expect(result.order.map((item) => item.id)).toEqual(['C-1', 'C-2']);
    expect(result.order.flatMap((item) => item.warnings)).toEqual([]);
  });

  test('lets a preference between the candidate and a moved partner beat the moves-first tie', () => {
    const queue = queueOf({ queue: entries(['P-1']) });

    const result = plan({
      mode: 'replan',
      queue,
      pairs: [preferring(rel('C-1', 'P-1', 'conflict'), 'C-1')]
    });

    expect(result.layout).toMatchObject({ parallel: [], s1: ['C-1', 'P-1'] });
  });

  test('orders lone parallel candidates by a preference', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      display_order: ['C-1', 'C-2'],
      pairs: [preferring(rel('C-1', 'C-2', 'independent'), 'C-2')]
    });

    expect(
      result.order.map((item) => [item.id, item.number, item.lane, item.before])
    ).toEqual([
      ['C-2', 1, 'parallel', null],
      ['C-1', 2, 'parallel', 'C-2']
    ]);
  });

  test('applies a predecessor bundle last whatever the preference says', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      display_order: ['C-1', 'C-2'],
      pairs: [
        memberBlocks('C-1', 'S-1'),
        preferring(rel('C-1', 'C-2', 'independent'), 'C-1')
      ]
    });

    expect(result.order.map((item) => [item.id, item.lane])).toEqual([
      ['C-2', 'parallel'],
      ['C-1', 'parallel']
    ]);
  });

  test('orders two predecessor bundles that block each other by blocks against a preference', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1', 'S-2']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      chosen: ['C-1', 'C-2'],
      display_order: ['C-1', 'C-2'],
      pairs: [
        memberBlocks('C-1', 'S-1'),
        memberBlocks('C-2', 'S-2'),
        preferring(memberBlocks('C-2', 'C-1'), 'C-1')
      ]
    });

    expect(result.order.map((item) => [item.id, item.bundle])).toEqual([
      ['C-2', 0],
      ['C-1', 1]
    ]);
  });

  test('neither bundles nor serializes a pair that has only a preference', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      display_order: ['C-1', 'C-2'],
      pairs: [
        preferring(rel('C-1', 'C-2', 'unknown', { confidence: 0.4 }), 'C-2')
      ]
    });

    expect(
      result.order.map((item) => [item.id, item.bundle, item.lane])
    ).toEqual([
      ['C-2', 0, 'parallel'],
      ['C-1', 1, 'parallel']
    ]);
    expect(result.order.flatMap((item) => item.warnings)).toEqual([]);
  });

  test('keeps a preferred candidate behind a waiting item in its serial lane', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: [] }
      ]
    });

    const result = plan({
      queue,
      pairs: [preferring(rel('C-1', 'S-1', 'conflict'), 'C-1')]
    });

    expect(result.by_id['C-1']).toMatchObject({
      lane: 's1',
      index: 1,
      before: 'S-1',
      warnings: [{ code: 'recommended_order', other: 'S-1', other_lane: 's1' }]
    });
  });

  test('keeps a preferred candidate behind an unrelated waiting item at the parallel tail', () => {
    const queue = queueOf({ queue: entries(['P-1']) });

    const result = plan({
      queue,
      pairs: [preferring(rel('C-1', 'P-1', 'independent'), 'C-1')]
    });

    expect(result.by_id['C-1']).toMatchObject({
      lane: 'parallel',
      index: 1,
      before: 'P-1'
    });
  });

  test('carries an adopted preference on the relation line', () => {
    const result = plan({
      chosen: ['C-1', 'C-2'],
      pairs: [preferring(rel('C-1', 'C-2', 'conflict'), 'C-2', 0.82)]
    });

    expect(result.by_id['C-1'].reasons).toEqual([
      expect.objectContaining({
        other: 'C-2',
        prefer_first: 'C-2',
        prefer_confidence: 0.82
      })
    ]);
  });
});

describe('queue placement modes', () => {
  test.each(['append', 'replan'])(
    'keeps a conflict and its required successor in the %s preview',
    (mode) => {
      const result = plan({
        mode: /** @type {'append'|'replan'} */ (mode),
        queue: queueOf({
          pr_wait: entries(['R']),
          lane_states: { s1: { occupied_by: ['S'] } }
        }),
        chosen: ['C-1', 'C-2'],
        pairs: [rel('C-1', 'R', 'conflict'), memberBlocks('C-1', 'C-2')]
      });

      expect(result.layout.s2).toEqual(['C-1', 'C-2']);
      expect(result.by_id['C-1'].warnings).toEqual([
        expect.objectContaining({ other: 'R', code: 'concurrent' })
      ]);
    }
  );

  test.each(['waiting', 'occupied'])(
    'keeps the previous automatic policy for a parallel %s partner',
    (kind) => {
      const queue =
        kind === 'waiting'
          ? queueOf({ queue: entries(['X']) })
          : queueOf({ pr_wait: entries(['X']) });

      const result = plan({
        queue,
        policy: 'automatic',
        pairs: [rel('C-1', 'X', 'conflict')]
      });

      expect(result.order).toEqual([]);
      expect(result.excluded).toContainEqual(
        expect.objectContaining({ id: 'C-1', other: 'X' })
      );
    }
  );

  test('replans a waiting pair without new candidates', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({ queue: entries(['X', 'Y']) }),
      chosen: [],
      pairs: [rel('Y', 'X', 'c_first')]
    });

    expect(result.layout.s1).toEqual(['Y', 'X']);
    expect(result.blocked).toBe(false);
  });

  test('keeps a waiting prerequisite parallel while its successor occupies a serial lane', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({
        queue: entries(['W']),
        lane_states: { s1: { occupied_by: ['R'] } },
        pr_wait: entries(['R'])
      }),
      chosen: [],
      pairs: [memberBlocks('W', 'R')]
    });

    expect(result).toMatchObject({
      blocked: false,
      layout: { parallel: ['W'] }
    });
  });

  test('honors a parallel pin for a prerequisite while its successor occupies the lane', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({
        queue: entries(['R', 'W']),
        attempts: Object.fromEntries([attempt('R', 'running')])
      }),
      chosen: [],
      pins: { W: { lane: 'parallel', index: 1 } },
      pairs: [memberBlocks('W', 'R')]
    });

    expect(result).toMatchObject({
      blocked: false,
      layout: { parallel: ['R', 'W'] }
    });
  });

  test('blocks a prerequisite pinned behind the successor occupying its serial lane', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({
        serial_lanes: [{ id: 's1', entries: entries(['W']) }],
        lane_states: { s1: { occupied_by: ['R'] } },
        pr_wait: entries(['R'])
      }),
      chosen: [],
      pins: { W: { lane: 's1', index: 0 } },
      pairs: [memberBlocks('W', 'R')]
    });

    expect(result.blocked).toBe(true);
  });

  test.each(/** @type {const} */ (['append', 'replan']))(
    'places candidates behind their own serial partners despite a shared occupant in %s',
    (mode) => {
      const result = plan({
        mode,
        queue: queueOf({
          serial_lanes: [
            { id: 's1', entries: entries(['S-1']) },
            { id: 's2', entries: entries(['S-2']) }
          ],
          pr_wait: entries(['R'])
        }),
        chosen: ['C-1', 'C-2'],
        pins: {
          'S-1': { lane: 's1', index: 0 },
          'S-2': { lane: 's2', index: 0 }
        },
        pairs: [
          rel('C-1', 'S-1', 'conflict'),
          rel('C-1', 'R', 'conflict'),
          rel('C-2', 'S-2', 'conflict'),
          rel('C-2', 'R', 'conflict')
        ]
      });

      expect(result.layout).toMatchObject({
        s1: ['S-1', 'C-1'],
        s2: ['S-2', 'C-2']
      });
    }
  );

  test.each(/** @type {const} */ (['append', 'replan']))(
    'uses the existing serial lane of a required predecessor despite a parallel conflict in %s',
    (mode) => {
      const result = plan({
        mode,
        queue: queueOf({
          serial_lanes: [
            { id: 's1', entries: entries(['S-1']) },
            { id: 's2', entries: entries(['S-2']) }
          ],
          pr_wait: entries(['R'])
        }),
        pins: {
          'S-1': { lane: 's1', index: 0 },
          'S-2': { lane: 's2', index: 0 }
        },
        pairs: [memberBlocks('S-1', 'C-1'), rel('C-1', 'R', 'conflict')]
      });

      expect(result).toMatchObject({
        lane_count: 2,
        layout: { s1: ['S-1', 'C-1'] }
      });
    }
  );

  test('uses foundation between priority and display rank', () => {
    const result = plan({
      chosen: ['A', 'B', 'C'],
      display_order: ['A', 'B', 'C'],
      priority: { A: 2, B: 2, C: 1 },
      foundation: ['B']
    });

    expect(result.layout.parallel).toEqual(['C', 'B', 'A']);
  });

  test('reports one required order violation behind a pinned first row', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({
        serial_lanes: [{ id: 's1', entries: entries(['X', 'Y']) }]
      }),
      chosen: [],
      pins: { X: { lane: 's1', index: 0 } },
      pairs: [memberBlocks('Y', 'X')]
    });

    expect(result).toMatchObject({
      blocked: true,
      excluded: [
        { id: 'X', other: 'Y', reason: '고정 순번과 필수 관계가 충돌합니다' }
      ]
    });
  });

  test('keeps two manually pinned seats with one warning on each card', () => {
    const pins = {
      X: { lane: /** @type {const} */ ('s1'), index: 0 },
      Y: { lane: /** @type {const} */ ('s2'), index: 0 }
    };
    const result = plan({
      mode: 'replan',
      queue: queueOf({
        serial_lanes: [
          { id: 's1', entries: entries(['X']) },
          { id: 's2', entries: entries(['Y']) }
        ]
      }),
      pins,
      pairs: [rel('X', 'Y', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.layout).toMatchObject({ s1: ['X'], s2: ['Y'] });
    expect(result.pinned_warnings).toEqual({
      X: [{ code: 'concurrent', other: 'Y', other_lane: 's2' }],
      Y: [{ code: 'concurrent', other: 'X', other_lane: 's1' }]
    });
  });

  test('fills the preceding seat needed to keep a row pinned', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({
        serial_lanes: [
          { id: 's1', entries: entries(['X', 'Y']) },
          { id: 's2', entries: [] }
        ],
        lane_states: { s2: { occupied_by: ['R'] } }
      }),
      chosen: [],
      pins: { Y: { lane: 's1', index: 1 } },
      pairs: [rel('X', 'R', 'conflict')]
    });

    expect(result.blocked).toBe(false);
    expect(result.layout.s1).toEqual(['X', 'Y']);
    expect(result.by_id.X.warnings).toEqual([
      { code: 'concurrent', other: 'R', other_lane: 's2' }
    ]);
  });

  test.each(['append', 'replan'])(
    'uses the shortest allowed lane when all five lanes are full in %s',
    (mode) => {
      const serial_lanes = [2, 1, 1, 2, 2].map((count, index) => ({
        id: `s${index + 1}`,
        entries: entries(
          Array.from({ length: count }, (_, i) => `S${index + 1}-${i + 1}`)
        )
      }));
      const pins = Object.fromEntries(
        serial_lanes.flatMap((lane) =>
          lane.entries.map((entry, index) => [
            entry.bead_id,
            { lane: lane.id, index }
          ])
        )
      );

      const result = plan({
        mode: /** @type {'append'|'replan'} */ (mode),
        queue: queueOf({
          serial_lane_count: 5,
          serial_lanes,
          pr_wait: entries(['R'])
        }),
        pins: /** @type {any} */ (pins),
        pairs: [rel('C-1', 'R', 'conflict')]
      });

      expect(result.layout.s2).toEqual(['S2-1', 'C-1']);
      expect(result.lane_count).toBe(5);
    }
  );
});

describe('lanes that would wait on each other (UI-ua50)', () => {
  // S-1 waits for S-4, S-4 waits in s2 behind S-3, and S-3 waits for W. So W
  // behind S-1 would leave all four waiting on each other.
  const crossed = {
    mode: /** @type {const} */ ('replan'),
    queue: queueOf({
      queue: entries(['W']),
      serial_lanes: [
        { id: 's1', entries: entries(['S-1']) },
        { id: 's2', entries: entries(['S-3', 'S-4']) }
      ]
    }),
    chosen: [],
    pins: {
      'S-1': { lane: /** @type {const} */ ('s1'), index: 0 },
      'S-3': { lane: /** @type {const} */ ('s2'), index: 0 },
      'S-4': { lane: /** @type {const} */ ('s2'), index: 1 }
    },
    pairs: [
      memberBlocks('S-4', 'S-1'),
      memberBlocks('W', 'S-3'),
      rel('W', 'S-1', 'conflict')
    ]
  };

  test('keeps a waiting row out of the lane that would close the wait', () => {
    const result = plan(crossed);

    expect(result).toMatchObject({
      blocked: false,
      layout: { parallel: ['W'], s1: ['S-1'], s2: ['S-3', 'S-4'] }
    });
  });

  test('leaves the row where it is in an automatic plan that must serialize it', () => {
    const result = plan({ ...crossed, policy: 'automatic' });

    expect(result.layout.parallel).toEqual(['W']);
    expect(result.retained).toMatchObject([
      { id: 'W', reason: '서로 끝나기를 기다리는 배치가 됩니다' }
    ]);
  });

  test('replans unrelated work around two pinned rows already in the wrong order', () => {
    const result = plan({
      mode: 'replan',
      queue: queueOf({
        serial_lanes: [{ id: 's1', entries: entries(['S-1', 'S-2']) }]
      }),
      pins: {
        'S-1': { lane: 's1', index: 0 },
        'S-2': { lane: 's1', index: 1 }
      },
      pairs: [memberBlocks('S-2', 'S-1')]
    });

    expect(result).toMatchObject({
      blocked: false,
      layout: { s1: ['S-1', 'S-2'], parallel: ['C-1'] }
    });
  });
});
