import { describe, expect, test, vi } from 'vitest';
import { compareSnapshot } from '../worker/compare-projection.js';
import { HISTORICAL_REVIEW_RANGE } from '../worker/compare-review-evidence.js';
import { compareRangeSince, handleGetCompare } from './compare-handlers.js';

function makeSocket() {
  /** @type {any[]} */
  const sent = [];
  return {
    sent,
    send: (/** @type {string} */ raw) => sent.push(JSON.parse(raw))
  };
}

describe('ws/compare-handlers', () => {
  test('sends numbered completions only to an opted-in fixed-range audit', async () => {
    const ws = makeSocket();
    const audit = { ...HISTORICAL_REVIEW_RANGE, historical_review_audit: true };
    const opted = { ...audit, historical_review_progress: true };
    const snapshot = async (
      /** @type {unknown} */ _filters,
      /** @type {any} */ options
    ) => {
      options?.onProgress?.();
      options?.onProgress?.();
      return {};
    };

    for (const [id, payload] of Object.entries({
      audit,
      opted,
      filtered: { ...opted, root_dirs: ['/repo'] }
    })) {
      await handleGetCompare(
        /** @type {any} */ (ws),
        /** @type {any} */ ({ id, payload }),
        {
          snapshot: /** @type {any} */ (snapshot)
        }
      );
    }

    expect(
      ws.sent.map(({ id, type, payload }) => [id, type, payload.completed])
    ).toEqual([
      ['audit', 'compare-snapshot', undefined],
      ['opted', 'compare-progress', 1],
      ['opted', 'compare-progress', 2],
      ['opted', 'compare-snapshot', undefined],
      ['filtered', 'compare-snapshot', undefined]
    ]);
  });

  test('replies with a compare-snapshot envelope', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({ rows: [], groups: [], workspaces: [] }));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({ id: 'r1', type: 'get-compare', payload: {} }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    expect(ws.sent[0].type).toBe('compare-snapshot');
    expect(ws.sent[0].ok).toBe(true);
    expect(ws.sent[0].payload).toEqual({
      rows: [],
      groups: [],
      workspaces: []
    });
  });

  test('forwards the filters and resolves the period into a since bound', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({ rows: [], groups: [], workspaces: [] }));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({
        id: 'r2',
        type: 'get-compare',
        payload: {
          range: '7d',
          root_dirs: ['/repo/one'],
          issue_types: ['bug'],
          routes: ['quick_fix'],
          problem_criteria: { failed: { on: false } }
        }
      }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    const passed = /** @type {any} */ (snapshot.mock.calls[0])[0];
    expect(passed.root_dirs).toEqual(['/repo/one']);
    expect(passed).not.toHaveProperty('issue_types');
    expect(passed.group_by).toBe('impl_model');
    expect(passed.problem_criteria).toEqual({ failed: { on: false } });
    expect(typeof passed.since).toBe('number');
    expect(passed.until).toBeNull();
  });

  test('answers a legacy include_bench request with a plain snapshot', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn((/** @type {unknown} */ filters) =>
      compareSnapshot(filters, { workspaces: [], presets: [], catalog: null })
    );

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({
        id: 'legacy-tab',
        type: 'get-compare',
        payload: { include_bench: true }
      }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    expect(ws.sent[0].ok).toBe(true);
    expect(ws.sent[0].type).toBe('compare-snapshot');
    expect(Object.keys(ws.sent[0].payload).sort()).toEqual([
      'criteria',
      'filter_options',
      'groups',
      'pairs',
      'summary',
      'tasks',
      'warnings',
      'workspaces'
    ]);
  });

  test('forwards both custom boundaries to the projection', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({}));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({
        id: 'custom-bounds',
        payload: { range: 'custom', since: 100, until: 200 }
      }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({ since: 100, until: 200 })
    );
  });

  test('uses null boundaries for an unbounded custom request', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({}));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({ id: 'custom-open', payload: { range: 'custom' } }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({ since: null, until: null })
    );
  });

  test('ignores carried custom boundaries for a preset request', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({}));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({
        id: 'preset-bounds',
        payload: { range: '7d', since: 100, until: 200 }
      }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    const passed = /** @type {any} */ (snapshot.mock.calls[0])[0];
    expect(passed.since).not.toBe(100);
    expect(passed.until).toBeNull();
  });

  test('forwards undefined when problem criteria are omitted', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({}));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({ id: 'criteria', payload: {} }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    expect(
      /** @type {any} */ (snapshot.mock.calls)[0][0].problem_criteria
    ).toBeUndefined();
  });

  test('forwards deduplicated orchestrator and reviewer picks', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({}));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({
        id: 'picks',
        payload: {
          orchestrators: ['opus', 'opus', 'sol'],
          reviewers: ['리뷰 기록 없음', 7]
        }
      }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        orchestrators: ['opus', 'sol'],
        reviewers: ['리뷰 기록 없음']
      })
    );
  });

  test.each([
    ['impl_model', 'impl_model'],
    ['preset', 'preset'],
    ['setting', 'impl_model'],
    ['reviewer', 'impl_model'],
    ['orchestration', 'impl_model'],
    ['impl_actor', 'impl_model'],
    ['unknown', 'impl_model'],
    [null, 'impl_model'],
    [undefined, 'impl_model']
  ])('normalizes group_by %s to %s', async (group_by, expected) => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({}));

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({ id: 'group', payload: { group_by } }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({ group_by: expected })
    );
  });

  test('defaults an omitted range to thirty days', async () => {
    const ws = makeSocket();
    const snapshot = vi.fn(() => ({}));
    const before = Date.now() - 30 * 864e5;

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({ id: 'default', payload: {} }),
      { snapshot: /** @type {any} */ (snapshot) }
    );

    const passed = /** @type {any} */ (snapshot.mock.calls[0])[0];
    expect(passed.since).toBeGreaterThanOrEqual(before);
    expect(passed.since).toBeLessThanOrEqual(Date.now() - 30 * 864e5);
    expect(passed.until).toBeNull();
  });

  test('answers a projection failure with an error reply', async () => {
    const ws = makeSocket();

    await handleGetCompare(
      /** @type {any} */ (ws),
      /** @type {any} */ ({ id: 'r3', type: 'get-compare', payload: {} }),
      {
        snapshot: /** @type {any} */ (
          () => {
            throw new Error('state unreadable');
          }
        )
      }
    );

    expect(ws.sent[0].ok).toBe(false);
    expect(ws.sent[0].error.code).toBe('compare_projection_failed');
  });

  test('keeps the whole history when the period value is unknown', () => {
    expect(compareRangeSince('nonsense')).toBeNull();
    expect(compareRangeSince('all')).toBeNull();
    expect(compareRangeSince('7d', 1_000_000_000)).toBe(
      1_000_000_000 - 7 * 864e5
    );
  });
});
