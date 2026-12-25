import { describe, expect, test, vi } from 'vitest';
import { placementRelations } from './relations.js';

/**
 * A relations input with every fact empty and every material present.
 *
 * @param {Partial<import('./relations.js').RelationsInput>} overrides
 * @returns {import('./relations.js').RelationsInput}
 */
function input(overrides) {
  const candidates = overrides.candidates || [];
  const members = overrides.members || [];
  return {
    candidates,
    members,
    blocked_by: {},
    scopes: {},
    lane_edges: [],
    digests: Object.fromEntries(
      [...candidates, ...members].map((id) => [id, `d-${id}`])
    ),
    judgmentFor: () => null,
    key_state: 'present',
    ...overrides
  };
}

/**
 * @param {string} choice
 * @param {number} confidence
 * @param {Record<string, unknown>} [prefer] - The preference answer fields.
 * @returns {import('./relations.js').PairJudgment}
 */
function answered(choice, confidence, prefer = {}) {
  return /** @type {any} */ ({
    kind: 'answer',
    choice,
    confidence,
    judged_at: 1_700,
    ...prefer
  });
}

describe('fixed relations', () => {
  test('orders a pair by a blocks edge in small-id orientation', () => {
    const facts = input({
      candidates: ['UI-b'],
      members: ['UI-a'],
      blocked_by: { 'UI-b': ['UI-a'] }
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-a|UI-b']).toMatchObject({
      a: 'UI-a',
      b: 'UI-b',
      relation: 'a_first',
      source: 'fixed',
      basis: 'blocks'
    });
  });

  test('orders the candidate first when it blocks the other bead', () => {
    const facts = input({
      candidates: ['UI-b'],
      members: ['UI-a'],
      blocked_by: { 'UI-a': ['UI-b'] }
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-a|UI-b'].relation).toBe('b_first');
  });

  test('relates a scope-only overlap through jev', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['server/worker/'], 'UI-2': ['server/worker/a.js'] }
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toBeUndefined();
    expect(out.jev_pairs).toEqual([
      { a: 'UI-1', b: 'UI-2', overlap: ['server/worker/a.js'] }
    ]);
    expect(out.progress).toEqual({ done: 0, total: 1 });
  });

  test('keeps a blocks pair fixed and unasked', () => {
    const judgmentFor = vi.fn(() => answered('independent', 0.99));
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      blocked_by: { 'UI-2': ['UI-1'] },
      scopes: { 'UI-1': ['server/worker/'], 'UI-2': ['server/worker/a.js'] },
      judgmentFor
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toMatchObject({
      relation: 'a_first',
      source: 'fixed',
      basis: 'blocks'
    });
    expect(out.relations['UI-1|UI-2'].overlap).toBeUndefined();
    expect(out.jev_pairs).toEqual([]);
    expect(judgmentFor).not.toHaveBeenCalled();
  });

  test('ships the overlap on a jev relation', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['tests'], 'UI-2': ['tests/a.test.js', 'app/'] },
      judgmentFor: () => answered('independent', 0.93)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toMatchObject({
      relation: 'independent',
      source: 'jev',
      overlap: ['tests/a.test.js']
    });
  });

  test('leaves the overlap off a jev relation without one', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['app/'], 'UI-2': ['server/'] },
      judgmentFor: () => answered('independent', 0.93)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2'].overlap).toBeUndefined();
  });

  test('keeps a fixed pair away from jev even with a cached answer', () => {
    const judgmentFor = vi.fn(() => answered('independent', 0.99));
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      blocked_by: { 'UI-1': ['UI-2'] },
      judgmentFor
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2'].source).toBe('fixed');
    expect(out.jev_pairs).toEqual([]);
    expect(judgmentFor).not.toHaveBeenCalled();
  });

  test('ships an in-lane blocks edge between two lane members', () => {
    const facts = input({
      candidates: [],
      members: ['UI-5', 'UI-6'],
      lane_edges: [{ blocker: 'UI-6', blockee: 'UI-5' }]
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-5|UI-6']).toMatchObject({
      relation: 'b_first',
      source: 'fixed',
      basis: 'blocks',
      in_lane: true
    });
  });

  test('ships an in-lane blocks cycle as conflict so both edges survive', () => {
    const facts = input({
      candidates: [],
      members: ['UI-5', 'UI-6'],
      lane_edges: [
        { blocker: 'UI-6', blockee: 'UI-5' },
        { blocker: 'UI-5', blockee: 'UI-6' }
      ]
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-5|UI-6']).toMatchObject({
      relation: 'conflict',
      source: 'fixed',
      basis: 'blocks',
      in_lane: true
    });
  });
});

describe('member blocks edges (UI-blx2 §3.6)', () => {
  test('ships a blocks edge between two parallel waiting members as a fixed relation', () => {
    const facts = input({
      members: ['UI-5', 'UI-6'],
      blocked_by: { 'UI-6': ['UI-5'] }
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-5|UI-6']).toEqual({
      a: 'UI-5',
      b: 'UI-6',
      relation: 'a_first',
      source: 'fixed',
      basis: 'blocks',
      confidence: null,
      jev_choice: null,
      judged_at: null
    });
  });

  test('marks a member blocks edge inside one serial lane as in_lane', () => {
    const facts = input({
      members: ['UI-5', 'UI-6'],
      blocked_by: { 'UI-6': ['UI-5'] },
      lane_edges: [{ blocker: 'UI-5', blockee: 'UI-6' }]
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-5|UI-6']).toMatchObject({
      relation: 'a_first',
      in_lane: true
    });
  });

  test('keeps the candidate states and progress when members block each other', () => {
    const judgmentFor = vi.fn(() => null);
    const base = {
      candidates: ['UI-1'],
      members: ['UI-5', 'UI-6'],
      judgmentFor
    };
    const without = placementRelations(input(base));

    const out = placementRelations(
      input({ ...base, blocked_by: { 'UI-6': ['UI-5'] } })
    );

    expect(out.status).toEqual(without.status);
    expect(out.progress).toEqual(without.progress);
    expect(out.jev_pairs).toEqual(without.jev_pairs);
    expect(judgmentFor).not.toHaveBeenCalledWith(
      'UI-5',
      'UI-6',
      expect.anything(),
      expect.anything()
    );
  });
});

describe('jev relations', () => {
  test('adopts an answer at the 0.8 confidence', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      judgmentFor: () => answered('a_first', 0.8)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toEqual({
      a: 'UI-1',
      b: 'UI-2',
      relation: 'a_first',
      source: 'jev',
      confidence: 0.8,
      jev_choice: 'a_first',
      judged_at: 1_700
    });
  });

  test('reads an answer below 0.8 as unknown and keeps its first choice', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      judgmentFor: () => answered('conflict', 0.62)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toMatchObject({
      relation: 'unknown',
      jev_choice: 'conflict',
      confidence: 0.62
    });
  });

  test('lists a candidate pair once in the jev pairs', () => {
    const facts = input({ candidates: ['UI-1', 'UI-2'] });

    const out = placementRelations(facts);

    expect(out.jev_pairs).toEqual([{ a: 'UI-1', b: 'UI-2' }]);
  });
});

describe('candidate states', () => {
  test('reads ready when every jev pair has an answer of any confidence', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2', 'UI-3'],
      judgmentFor: () => answered('independent', 0.4)
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toEqual({ state: 'ready', done: 2, total: 2 });
  });

  test('reads pending with counts while a pair waits for its answer', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2', 'UI-3', 'UI-4'],
      judgmentFor: (a, b) =>
        b === 'UI-2' ? answered('independent', 0.9) : null
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toEqual({
      state: 'pending',
      reason: 'judging',
      done: 1,
      total: 3
    });
  });

  test('reads pending for a pair whose material is missing', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      digests: { 'UI-1': 'd-1', 'UI-2': null }
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toMatchObject({
      state: 'pending',
      reason: 'material_missing'
    });
    expect(out.jev_pairs).toEqual([]);
  });

  test('reads unavailable with the failure reason of a failed pair', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      judgmentFor: () => ({ kind: 'failed', reason: 'timeout' })
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toEqual({
      state: 'unavailable',
      reason: 'timeout',
      done: 0,
      total: 1
    });
  });

  test('reads unavailable as key_missing once the key is known missing', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      key_state: 'missing'
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toMatchObject({
      state: 'unavailable',
      reason: 'key_missing'
    });
  });

  test('reads fixed_only when blocks edges decide every pair', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      blocked_by: { 'UI-1': ['UI-2'] }
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toEqual({ state: 'fixed_only' });
  });

  test('reads no_counterpart for a lone candidate', () => {
    const facts = input({ candidates: ['UI-1'] });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toEqual({ state: 'no_counterpart' });
  });
});

describe('declared-scope overlap (UI-lsr4)', () => {
  test.each(
    /** @type {const} */ ([
      ['a_first', 0.8, 'a_first', 'a_first'],
      ['b_first', 0.8, 'b_first', 'b_first'],
      ['conflict', 0.8, 'conflict', 'conflict'],
      ['independent', 0.8, 'independent', 'conflict'],
      ['merge_only', 0.8, 'merge_only', 'conflict'],
      ['merge_only', 0.79, 'conflict', 'conflict'],
      ['independent', 0.79, 'conflict', 'conflict']
    ])
  )(
    'projects a shared file with %s at %s for each strategy',
    (choice, confidence, aggressive, conservative) => {
      const facts = input({
        candidates: ['UI-1', 'UI-2'],
        scopes: {
          'UI-1': ['app/a.js', 'app/b.js', 'docs/'],
          'UI-2': ['app/b.js', 'app/a.js']
        },
        judgmentFor: () => answered(choice, confidence)
      });

      const out = placementRelations(facts);
      const safe = placementRelations({
        ...facts,
        placement_strategy: 'conservative'
      });

      expect(out.relations['UI-1|UI-2']).toMatchObject({
        relation: aggressive,
        source: 'jev',
        shared_files: ['app/a.js', 'app/b.js'],
        jev_choice: choice
      });
      expect(safe.relations['UI-1|UI-2'].relation).toBe(conservative);
      expect(out.progress).toEqual({ done: 1, total: 1 });
    }
  );

  test('keeps a shared file serial when material is absent', () => {
    const facts = input({
      candidates: ['A', 'B'],
      scopes: { A: ['a.js'], B: ['a.js'] },
      digests: { A: null, B: 'db' }
    });

    const out = placementRelations(facts);

    expect(out.relations['A|B']).toMatchObject({
      basis: 'file',
      file_fallback: 'material_missing'
    });
    expect(out.status.A.state).toBe('fixed_only');
  });

  test('keeps a blocks edge ahead of a shared file', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      blocked_by: { 'UI-2': ['UI-1'] },
      scopes: { 'UI-1': ['app/a.js'], 'UI-2': ['app/a.js'] }
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toMatchObject({
      relation: 'a_first',
      source: 'fixed',
      basis: 'blocks'
    });
  });

  test('asks jev about a directory-only overlap', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['tests'], 'UI-2': ['tests'] },
      isDirectory: (item) => item === 'tests'
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toBeUndefined();
    expect(out.jev_pairs).toEqual([
      { a: 'UI-1', b: 'UI-2', overlap: ['tests'] }
    ]);
    expect(out.progress).toEqual({ done: 0, total: 1 });
  });

  test('guards a low-confidence independent on folder overlap only in conservative mode', () => {
    const facts = input({
      placement_strategy: 'conservative',
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['tests/'], 'UI-2': ['tests/a.test.js'] },
      judgmentFor: () => answered('independent', 0.85)
    });

    const out = placementRelations(facts);

    expect(
      placementRelations({ ...facts, placement_strategy: 'aggressive' })
        .relations['UI-1|UI-2'].relation
    ).toBe('independent');
    expect(out.relations['UI-1|UI-2']).toEqual({
      a: 'UI-1',
      b: 'UI-2',
      relation: 'conflict',
      source: 'jev',
      overlap: ['tests/a.test.js'],
      overlap_guard: true,
      confidence: 0.85,
      jev_choice: 'independent',
      judged_at: 1_700
    });
  });

  test('adopts a 0.9 independent on folder overlap in conservative mode', () => {
    const facts = input({
      placement_strategy: 'conservative',
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['tests/'], 'UI-2': ['tests/a.test.js'] },
      judgmentFor: () => answered('independent', 0.9)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2'].relation).toBe('independent');
    expect(out.relations['UI-1|UI-2'].overlap_guard).toBeUndefined();
  });

  test('guards an overlapping pair whose order answer falls below 0.8 in conservative mode', () => {
    const facts = input({
      placement_strategy: 'conservative',
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['tests/'], 'UI-2': ['tests/a.test.js'] },
      judgmentFor: () => answered('a_first', 0.6)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toMatchObject({
      relation: 'conflict',
      overlap_guard: true,
      jev_choice: 'a_first'
    });
  });

  test('adopts a 0.8 order answer on an overlapping pair', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['tests/'], 'UI-2': ['tests/a.test.js'] },
      judgmentFor: () => answered('b_first', 0.8)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2'].relation).toBe('b_first');
    expect(out.relations['UI-1|UI-2'].overlap_guard).toBeUndefined();
  });

  test('adopts a 0.85 independent on a disjoint pair', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['app/'], 'UI-2': ['server/'] },
      judgmentFor: () => answered('independent', 0.85)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2'].relation).toBe('independent');
  });

  test('keeps a low-confidence answer on a disjoint pair unknown', () => {
    const facts = input({
      candidates: ['UI-1', 'UI-2'],
      scopes: { 'UI-1': ['app/'], 'UI-2': ['server/'] },
      judgmentFor: () => answered('independent', 0.7)
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toMatchObject({
      relation: 'unknown',
      jev_choice: 'independent'
    });
    expect(out.relations['UI-1|UI-2'].overlap_guard).toBeUndefined();
  });

  test('keeps an overlapping pair pending until jev answers', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      scopes: { 'UI-1': ['tests/'], 'UI-2': ['tests/a.test.js'] }
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toEqual({
      state: 'pending',
      reason: 'judging',
      done: 0,
      total: 1
    });
  });
});

describe('preference (UI-unf5 §3.2–§3.3)', () => {
  test('adopts a 0.7 preference as prefer and prefer_confidence in small-id orientation', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      judgmentFor: () =>
        answered('independent', 0.9, {
          prefer_choice: 'b_better_first',
          prefer_confidence: 0.7
        })
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toEqual({
      a: 'UI-1',
      b: 'UI-2',
      relation: 'independent',
      source: 'jev',
      confidence: 0.9,
      jev_choice: 'independent',
      judged_at: 1_700,
      prefer: 'b',
      prefer_confidence: 0.7
    });
  });

  test('leaves prefer off a 0.69 preference', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      judgmentFor: () =>
        answered('independent', 0.9, {
          prefer_choice: 'a_better_first',
          prefer_confidence: 0.69
        })
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).not.toHaveProperty('prefer');
    expect(out.relations['UI-1|UI-2']).not.toHaveProperty('prefer_confidence');
  });

  test('leaves prefer off a confident no_preference', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      judgmentFor: () =>
        answered('independent', 0.9, {
          prefer_choice: 'no_preference',
          prefer_confidence: 0.95
        })
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).not.toHaveProperty('prefer');
    expect(out.relations['UI-1|UI-2']).not.toHaveProperty('prefer_confidence');
  });

  test('adopts preference separately on a same-file answer', () => {
    const judgmentFor = vi.fn(() =>
      answered('independent', 0.99, {
        prefer_choice: 'a_better_first',
        prefer_confidence: 0.82
      })
    );
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      scopes: { 'UI-1': ['app/a.js'], 'UI-2': ['app/a.js'] },
      judgmentFor
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-1|UI-2']).toEqual({
      a: 'UI-1',
      b: 'UI-2',
      relation: 'independent',
      source: 'jev',
      overlap: ['app/a.js'],
      shared_files: ['app/a.js'],
      confidence: 0.99,
      jev_choice: 'independent',
      judged_at: 1_700,
      prefer: 'a',
      prefer_confidence: 0.82
    });
    expect(out.jev_pairs).toEqual([
      { a: 'UI-1', b: 'UI-2', overlap: ['app/a.js'] }
    ]);
    expect(judgmentFor).toHaveBeenCalledWith(
      'UI-1',
      'UI-2',
      'd-UI-1',
      'd-UI-2'
    );
    expect(out.status['UI-1']).toEqual({ state: 'ready', done: 1, total: 1 });
    expect(out.progress).toEqual({ done: 1, total: 1 });
  });

  test('waits for the final same-file judgment only in aggressive mode', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2', 'UI-3'],
      scopes: { 'UI-1': ['app/a.js'], 'UI-2': ['app/a.js'] },
      judgmentFor: (a, b) =>
        b === 'UI-2' ? null : answered('independent', 0.9)
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toMatchObject({
      state: 'pending',
      done: 1,
      total: 2
    });
    expect(out.progress).toEqual({ done: 1, total: 2 });
    expect(
      placementRelations({ ...facts, placement_strategy: 'conservative' })
        .status['UI-1'].state
    ).toBe('ready');
  });

  test('keeps a candidate fixed_only when its same-file pair failed', () => {
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      scopes: { 'UI-1': ['app/a.js'], 'UI-2': ['app/a.js'] },
      judgmentFor: () => ({ kind: 'failed', reason: 'timeout' })
    });

    const out = placementRelations(facts);

    expect(out.status['UI-1']).toEqual({ state: 'fixed_only' });
  });

  test('keeps a blocks pair out of the judged pairs', () => {
    const judgmentFor = vi.fn(() => answered('independent', 0.9));
    const facts = input({
      candidates: ['UI-1'],
      members: ['UI-2'],
      blocked_by: { 'UI-2': ['UI-1'] },
      scopes: { 'UI-1': ['app/a.js'], 'UI-2': ['app/a.js'] },
      judgmentFor
    });

    const out = placementRelations(facts);

    expect(out.jev_pairs).toEqual([]);
    expect(judgmentFor).not.toHaveBeenCalled();
    expect(out.relations['UI-1|UI-2']).not.toHaveProperty('prefer');
  });
});

describe('order through beads that are not compared (UI-ua50)', () => {
  test('orders two beads linked only through another repository', () => {
    const facts = input({
      candidates: ['UI-b'],
      members: ['UI-a'],
      blocked_by: { 'UI-a': ['ops-1'] },
      waits: [{ blocker: 'UI-b', blockee: 'ops-1' }]
    });

    const out = placementRelations(facts);

    expect(out.relations['UI-a|UI-b']).toMatchObject({
      relation: 'b_first',
      source: 'fixed',
      basis: 'blocks'
    });
  });

  test('leaves two beads behind one shared prerequisite unordered', () => {
    const facts = input({
      candidates: ['UI-b'],
      members: ['UI-a'],
      blocked_by: { 'UI-a': ['ops-1'], 'UI-b': ['ops-1'] }
    });

    const out = placementRelations(facts);

    expect(out.relations).toEqual({});
  });
});
