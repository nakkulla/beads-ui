import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createDecorationContext,
  dependentsInfoFor,
  normalizeIssueList,
  releaseInfoFor
} from '../list-adapters.js';
import { ADMISSIBLE_ROUTES } from './admission.js';
import {
  __resetQueueEventsForTest,
  emitQueueChanged,
  onQueueChanged
} from './queue-events.js';
import { WORKFLOW_ROUTES } from './routes.js';
import { RUNNABLE_ROUTES, createRunnableCache } from './runnable-cache.js';

// The git warm is isolated here (spec §4.2): these are 자격 판정 tests, and the
// real warm would spawn `git` per fill for a workspace that does not exist. The
// core regression over the REAL warm lives in `runnable-cache.warm.test.js`.
vi.mock('../workflow-enrich.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    warmWorkflowProbes: vi.fn(async () => ({
      head: 'b'.repeat(40),
      branch_tips: new Map(),
      dirty_paths: new Set(),
      checked_paths: new Set(),
      undetermined: new Set()
    }))
  };
});

/** Monotonic snapshot generation so no two fills share a probe context. */
let generation_seq = 0;

const WS_A = '/tmp/example/repo-a';
const WS_B = '/tmp/example/repo-b';

/** A well-formed `<reviewer>@<40hex>` admission receipt. */
const RECEIPT = `codex@${'a'.repeat(40)}`;

test('projects deferred rows from their workspace snapshot', async () => {
  const requestSnapshot = fakeSnapshot({
    [WS_A]: [
      row({
        status: 'deferred',
        dependencies: [{ id: 'UI-2', type: 'blocks' }]
      }),
      row({ id: 'UI-2' })
    ],
    [WS_B]: [row({ id: 'UI-3' })]
  });
  const cache = createRunnableCache({ requestSnapshot });

  await warm(cache, WS_A);

  expect(cache.deferredPeek(WS_A)).toMatchObject([
    { bead_id: 'UI-1', status: 'deferred', blocked_by: ['UI-2'] }
  ]);
});

/**
 * A `bd list --status open --json` row that satisfies every 판정 조건, so each
 * test can break exactly one of them.
 *
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
function row(patch = {}) {
  const { metadata, ...rest } = patch;
  return {
    id: 'UI-1',
    title: '실행 대기 이슈',
    status: 'open',
    spec_id: 'docs/specs/thing.md',
    ...rest,
    metadata: {
      route: 'spec_backed',
      spec_review: RECEIPT,
      ...metadata
    }
  };
}

/**
 * A `bd list --all --json` row a SESSION has claimed. Carries none of the
 * worker admission surfaces (`spec_review`, an admissible route) on purpose —
 * §3 says those never decide a session tile.
 *
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
function sessionRow(patch = {}) {
  const { metadata, ...rest } = patch;
  return {
    id: 'UI-2',
    title: '세션 진행 이슈',
    status: 'in_progress',
    ...rest,
    metadata: { route: 'spec_backed', ...metadata }
  };
}

/**
 * The ok snapshot envelope a fill consumes. `generation` is REQUIRED: the fill
 * keys its probe context by it, so a fixture omitting it is not the real shape
 * (UI-hhn9 §4.2).
 *
 * @typedef {{
 *   ok: true,
 *   stale: boolean,
 *   snapshot: {
 *     generation: number,
 *     all: Array<Record<string, any>>,
 *     ready_explain?: Record<string, any>
 *   }
 * }} SnapshotOkReply
 */

/**
 * The real snapshot envelope shape a fill consumes: an ok reply carrying one
 * `generation` and its `all` rows (UI-hhn9 §4.2). Each call answers a FRESH
 * generation so the module-level probe context of one test never satisfies the
 * next one's warm.
 *
 * @param {Array<Record<string, any>>} rows
 * @param {Partial<SnapshotOkReply['snapshot']>} [snapshot_patch]
 * @returns {SnapshotOkReply}
 */
function snapshotOk(rows, snapshot_patch = {}) {
  generation_seq += 1;
  return {
    ok: true,
    stale: false,
    snapshot: {
      generation: generation_seq,
      all: rows,
      ready_explain: {},
      ...snapshot_patch
    }
  };
}

/**
 * A `requestSnapshot` stub answering the shared `--all` generation per
 * workspace — the source BOTH buckets are projected from. A workspace absent
 * from the map answers not-ok, the "cannot read this repo" failure.
 *
 * @param {Record<string, Array<Record<string, any>>>} rows_by_workspace
 */
function fakeSnapshot(rows_by_workspace) {
  return vi.fn(async (/** @type {string} */ workspace) => {
    const rows = rows_by_workspace[workspace];
    if (!rows) {
      return { ok: false };
    }
    return snapshotOk(rows);
  });
}

/**
 * @typedef {ReturnType<typeof createRunnableCache>} RunnableCache
 */

/**
 * The fill-completion callback a test installed on a cache, so `settle` can
 * compose with it instead of clobbering it.
 *
 * @type {WeakMap<object, ((workspace: string) => void)|null>}
 */
const on_filled_by_cache = new WeakMap();

/**
 * Install a fill-completion callback and remember it, so `settle` can chain to
 * it while it observes the same signal.
 *
 * @param {RunnableCache} cache
 * @param {(workspace: string) => void} fn
 */
function setOnFilled(cache, fn) {
  on_filled_by_cache.set(cache, fn);
  cache.setOnFilled(fn);
}

/**
 * One macrotask turn, which drains the ENTIRE microtask queue behind it. The
 * failure paths announce nothing (`startFill` only calls `announceFilled` on
 * ok), so this is how a negative-cache write becomes observable — no fixed
 * number of hops (§4.2).
 */
function macrotask() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Wait for the fire-and-forget fill to complete: a successful fill resolves on
 * the cache's own `setOnFilled` announcement, and a failed or suppressed one
 * resolves on the drained macrotask turn (§4.2).
 *
 * @param {RunnableCache} [cache]
 */
async function settle(cache) {
  if (!cache) {
    await macrotask();
    return;
  }
  const previous = on_filled_by_cache.get(cache) ?? null;
  /** @type {(value: void) => void} */
  let done = () => {};
  const filled = new Promise((resolve) => {
    done = resolve;
  });
  cache.setOnFilled((workspace) => {
    if (previous) {
      previous(workspace);
    }
    done();
  });

  await Promise.race([filled, macrotask()]);

  cache.setOnFilled(previous);
}

/**
 * Trigger the async fill and return the settled read.
 *
 * @param {ReturnType<typeof createRunnableCache>} cache
 * @param {string} workspace
 * @param {string[]} [exclude_ids]
 */
async function warm(cache, workspace, exclude_ids) {
  cache.runnableFor(workspace, exclude_ids);
  await settle(cache);
  return cache.runnableFor(workspace, exclude_ids);
}

/**
 * Trigger one fill and return the expanded observation population.
 *
 * @param {ReturnType<typeof createRunnableCache>} cache
 * @param {string} workspace
 * @param {string[]} [exclude_ids]
 */
async function warmExpanded(cache, workspace, exclude_ids) {
  cache.runnableFor(workspace, exclude_ids, { include_unadmitted: true });
  await settle(cache);
  return cache.runnableFor(workspace, exclude_ids, {
    include_unadmitted: true
  });
}

/**
 * Trigger the async fill and return the settled session bucket.
 *
 * @param {ReturnType<typeof createRunnableCache>} cache
 * @param {string} workspace
 * @param {string[]} [exclude_ids]
 */
async function warmSession(cache, workspace, exclude_ids) {
  cache.sessionActiveFor(workspace, exclude_ids);
  await settle(cache);
  return cache.sessionActiveFor(workspace, exclude_ids);
}

beforeEach(() => {
  __resetQueueEventsForTest();
});

describe('runnable cache 판정 조건 (UI-qrfo §4)', () => {
  test.each([false, true])(
    'projects the session advisory with ineligible=%s',
    async (ineligible) => {
      const cache = createRunnableCache({
        requestSnapshot: fakeSnapshot({
          [WS_A]: [
            row({
              labels: [
                'session-preferred',
                ...(ineligible ? ['worker-ineligible'] : [])
              ],
              metadata: { session_preferred_reason: 'user_feedback_loop' }
            })
          ]
        })
      });

      const out = await warmExpanded(cache, WS_A);

      expect(out[0].session_preferred_reason).toBe(
        ineligible ? '' : 'user_feedback_loop'
      );
    }
  );

  test('projects spec-after-blocker while a dependency remains open', async () => {
    const snapshot = snapshotOk([row({ labels: ['spec-after-blocker'] })], {
      ready_explain: { blocked: [{ id: 'UI-1', blocked_by: ['UI-2'] }] }
    });
    const cache = createRunnableCache({
      requestSnapshot: vi.fn(async () => snapshot)
    });

    const out = await warmExpanded(cache, WS_A);

    expect(out[0].spec_after_blocker).toBe(true);
  });

  test('formats awaiting metadata exactly like the workspace adapter', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { awaiting_user: 'spec_review_stale' } })]
      })
    });

    const out = await warmExpanded(cache, WS_A);

    expect(out[0].awaiting_user_reason).toBe(
      '사용자 리뷰 필요: spec_review_stale'
    );
  });

  test('shares release and dependent decorations with list projections', async () => {
    const closed_at = Date.now() - 86400000;
    const rows = [
      row(),
      row({ id: 'UI-2', status: 'closed', closed_at }),
      row({ id: 'UI-3' })
    ];
    const reply = snapshotOk(rows);
    const snapshot = Object.assign(reply.snapshot, {
      id_index: new Map(rows.map((item) => [item.id, item])),
      blocks_out: new Map([['UI-1', ['UI-2']]]),
      blocks_in: new Map([['UI-1', ['UI-3']]])
    });
    const context = createDecorationContext(
      /** @type {any} */ (snapshot),
      WS_A
    );
    const cache = createRunnableCache({
      requestSnapshot: vi.fn(async () => reply)
    });

    const out = await warmExpanded(cache, WS_A);

    expect(out[0].release_info).toEqual(releaseInfoFor('UI-1', context));
    expect(out[0].release_info?.released_by).toEqual([
      { id: 'UI-2', closed_at, foreign: false }
    ]);
    expect(out[0].dependents_info).toEqual(dependentsInfoFor('UI-1', context));
    expect(out[0].dependents_info?.ids).toContain('UI-3');
  });

  describe('plan 묶음 (UI-ruwu §1)', () => {
    const PLAN = 'docs/superpowers/plans/2026-09-29-plan-issue-group.md';

    /**
     * @param {string} id
     * @param {string} anchor
     * @param {Record<string, any>} [patch]
     * @returns {Record<string, any>}
     */
    function planRow(id, anchor, patch = {}) {
      return row({
        id,
        ...patch,
        metadata: { plan_path: PLAN, plan_task_anchor: anchor }
      });
    }

    test('carries the group on a qualified row', async () => {
      const cache = createRunnableCache({
        requestSnapshot: vi.fn(async () =>
          snapshotOk([planRow('UI-1', 'Phase 1'), planRow('UI-2', 'Phase 2')])
        )
      });

      const out = await warmExpanded(cache, WS_A);

      expect(out.find((item) => item.bead_id === 'UI-2')?.plan_group).toEqual({
        plan_path: PLAN,
        slug: 'plan-issue-group',
        index: 2,
        total: 2,
        members: [
          { id: 'UI-1', anchor: 'Phase 1', status: 'open', blocked_by: [] },
          { id: 'UI-2', anchor: 'Phase 2', status: 'open', blocked_by: [] }
        ]
      });
    });

    test('keeps index and total while a member is closed or deferred', async () => {
      const cache = createRunnableCache({
        requestSnapshot: vi.fn(async () =>
          snapshotOk([
            planRow('UI-1', 'Phase 1', { status: 'closed' }),
            planRow('UI-2', 'Phase 2'),
            planRow('UI-3', 'Phase 3', { status: 'deferred' })
          ])
        )
      });

      const out = await warmExpanded(cache, WS_A);

      expect(out.map((item) => item.bead_id)).toEqual(['UI-2']);
      expect(out[0].plan_group).toMatchObject({ index: 2, total: 3 });
      expect(out[0].plan_group?.members.map((member) => member.status)).toEqual(
        ['closed', 'open', 'deferred']
      );
    });

    test('carries a member open blockers from the explain rows', async () => {
      const cache = createRunnableCache({
        requestSnapshot: vi.fn(async () =>
          snapshotOk([planRow('UI-1', 'Phase 1'), planRow('UI-2', 'Phase 2')], {
            ready_explain: { blocked: [{ id: 'UI-2', blocked_by: ['UI-1'] }] }
          })
        )
      });

      const out = await warmExpanded(cache, WS_A);

      expect(
        out
          .find((item) => item.bead_id === 'UI-2')
          ?.plan_group?.members.map((member) => member.blocked_by)
      ).toEqual([[], ['UI-1']]);
    });

    test('leaves a row outside every group without the field', async () => {
      const cache = createRunnableCache({
        requestSnapshot: vi.fn(async () => snapshotOk([row()]))
      });

      const out = await warmExpanded(cache, WS_A);

      expect('plan_group' in out[0]).toBe(false);
    });
  });

  test('projects open runnable candidates from a shared workspace snapshot', async () => {
    const requestSnapshot = vi.fn(async () => snapshotOk([row()]));
    const cache = createRunnableCache({ requestSnapshot });

    const out = await warm(cache, WS_A);

    expect(requestSnapshot).toHaveBeenCalledWith(WS_A, 'monitor-runnable');
    expect(out.map((item) => item.bead_id)).toEqual(['UI-1']);
  });

  // `workflow` and `exec_pins` joined this projection in UI-eey2 §9.1; the
  // enrich is stubbed so the assertion stays about the PROJECTION rather than
  // about the git probe the live enrich makes.
  test('lists an open bead whose spec review is pinned', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] }),
      enrichWorkflow: () => ({ route: 'spec_backed' })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([
      {
        bead_id: 'UI-1',
        title: '실행 대기 이슈',
        route: 'spec_backed',
        admitted: true,
        spec_state: 'published',
        has_description: false,
        awaiting_user: false,
        session_preferred_reason: '',
        spec_after_blocker: false,
        worker_ineligible: false,
        exec_lane: 'worker',
        spec_id: 'docs/specs/thing.md',
        published: true,
        scope_spec_id: 'docs/specs/thing.md',
        plan_path: null,
        spec_reviewer: 'codex',
        plan_state: 'none',
        blocked: false,
        blocked_by: [],
        labels: [],
        created_at: null,
        updated_at: null,
        workflow: { route: 'spec_backed' },
        exec_pins: {}
      }
    ]);
  });

  test('derives both server route collections from the canonical enum', () => {
    expect(ADMISSIBLE_ROUTES).toBe(WORKFLOW_ROUTES);
    expect([...RUNNABLE_ROUTES]).toEqual(WORKFLOW_ROUTES);
  });

  test('keeps an unpublished spec-backed row only in the expanded view', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { spec_review: '' } })]
      })
    });

    const expanded = await warmExpanded(cache, WS_A);

    expect(cache.runnableFor(WS_A)).toEqual([]);
    expect(expanded[0]).toMatchObject({
      admitted: false,
      spec_state: 'draft',
      spec_id: '',
      scope_spec_id: 'docs/specs/thing.md',
      spec_reviewer: '',
      plan_state: 'none'
    });
  });

  test('keeps an unpinned route only in the expanded view', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { route: '' } })]
      })
    });

    const expanded = await warmExpanded(cache, WS_A);

    expect(cache.runnableFor(WS_A)).toEqual([]);
    expect(expanded[0]).toMatchObject({
      route: '',
      admitted: false,
      spec_state: 'published',
      has_description: false
    });
  });

  test('keeps a description-less quick fix only in the expanded view', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { route: 'quick_fix' } })]
      })
    });

    const expanded = await warmExpanded(cache, WS_A);

    expect(cache.runnableFor(WS_A)).toEqual([]);
    expect(expanded[0]).toMatchObject({
      admitted: false,
      spec_state: 'n/a',
      has_description: false,
      spec_id: '',
      spec_reviewer: '',
      plan_state: 'none'
    });
  });

  test('admits a worker-ineligible row as a session-lane candidate', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ labels: ['worker-ineligible', 'frontend'] })]
      })
    });

    const expanded = await warmExpanded(cache, WS_A);

    expect(cache.runnableFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-1'
    ]);
    expect(expanded[0]).toMatchObject({
      admitted: true,
      worker_ineligible: true,
      exec_lane: 'session',
      labels: ['worker-ineligible', 'frontend']
    });
  });

  test('projects the session lane for a chosen session-preferred row', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            labels: ['session-preferred'],
            metadata: {
              session_preferred_reason: 'external_roundtrip',
              exec_lane: 'session'
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0]).toMatchObject({
      exec_lane: 'session',
      session_preferred_reason: 'external_roundtrip'
    });
  });

  test('keeps the default view equal to the admitted population', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({ id: 'UI-ready' }),
          row({ id: 'UI-draft', metadata: { spec_review: '' } }),
          row({ id: 'UI-unpinned', metadata: { route: '' } }),
          row({
            id: 'UI-empty-quick-fix',
            metadata: { route: 'quick_fix' }
          }),
          row({ id: 'UI-ineligible', labels: ['worker-ineligible'] })
        ]
      })
    });

    const expanded = await warmExpanded(cache, WS_A);

    expect(cache.runnableFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-ready',
      'UI-ineligible'
    ]);
    expect(expanded.map((item) => item.bead_id)).toEqual([
      'UI-ready',
      'UI-draft',
      'UI-unpinned',
      'UI-empty-quick-fix',
      'UI-ineligible'
    ]);
  });

  test('projects awaiting-user presence without changing legacy admission', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { awaiting_user: 'design' } })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0]).toMatchObject({ admitted: true, awaiting_user: true });
  });

  test('projects published true for a spec_backed row with a valid receipt', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.published)).toEqual([true]);
  });

  // 발행 판정은 route와 무관하다 (UI-vb7u §3): quick_fix 행의 `spec_id`는
  // admission 의미상 비어 있으므로, 그 행이 실제로 발행된 spec을 들고 있어도
  // `!!spec_id`로는 알 수 없다.
  test('projects published true for a quick_fix row that carries a published spec', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            description: '## scope\n- app/x.js\n',
            metadata: { route: 'quick_fix' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => [item.published, item.spec_id])).toEqual([
      [true, '']
    ]);
  });

  test('projects published false for a spec path with no valid receipt', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            description: '## scope\n- app/x.js\n',
            metadata: { route: 'quick_fix', spec_review: 'codex@abc' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.published)).toEqual([false]);
  });

  test('marks a blocked candidate without known blocker ids', async () => {
    const requestSnapshot = vi.fn(async () =>
      snapshotOk([row()], {
        ready_explain: { ready: [], blocked: [{ id: 'UI-1', blocked_by: [] }] }
      })
    );
    const cache = createRunnableCache({ requestSnapshot });

    const out = await warm(cache, WS_A);

    expect(out[0]).toMatchObject({
      blocked: true,
      blocked_by: [],
      blocked_without_ids: true
    });
  });

  test('projects blocked membership and direct blocker ids without the id-less marker', async () => {
    const requestSnapshot = vi.fn(async () =>
      snapshotOk([row()], {
        ready_explain: {
          ready: [],
          blocked: [
            {
              id: 'UI-1',
              blocked_by: ['UI-2', { id: 'EXT-3' }, {}, null]
            }
          ]
        }
      })
    );
    const cache = createRunnableCache({ requestSnapshot });

    const out = await warm(cache, WS_A);

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      bead_id: 'UI-1',
      blocked: true,
      blocked_by: ['UI-2', 'EXT-3']
    });
    expect(out[0]).not.toHaveProperty('blocked_without_ids');
  });

  test('falls back to embedded blocks edges when the explain row carries no ids', async () => {
    const requestSnapshot = vi.fn(async () =>
      snapshotOk(
        [
          row({
            dependencies: [
              { type: 'blocks', depends_on_id: 'UI-9' },
              { dependency_type: 'blocks', id: 'UI-8' },
              { type: 'related', depends_on_id: 'UI-7' }
            ]
          })
        ],
        { ready_explain: { ready: [], blocked: [{ id: 'UI-1' }] } }
      )
    );
    const cache = createRunnableCache({ requestSnapshot });

    const out = await warm(cache, WS_A);

    expect(out[0]).toMatchObject({
      blocked: true,
      blocked_by: ['UI-9', 'UI-8']
    });
  });

  test('keeps a bead the explain source never blocked out of the fallback', async () => {
    const requestSnapshot = vi.fn(async () =>
      snapshotOk(
        [row({ dependencies: [{ type: 'blocks', depends_on_id: 'UI-9' }] })],
        { ready_explain: { ready: [{ id: 'UI-1' }], blocked: [] } }
      )
    );
    const cache = createRunnableCache({ requestSnapshot });

    const out = await warm(cache, WS_A);

    expect(out[0]).toMatchObject({ blocked: false, blocked_by: [] });
  });

  test('fails quiet when ready explain is absent', async () => {
    const requestSnapshot = vi.fn(async () =>
      snapshotOk([row()], { ready_explain: undefined })
    );
    const cache = createRunnableCache({ requestSnapshot });

    const out = await warm(cache, WS_A);

    expect(out[0]).toMatchObject({ blocked: false, blocked_by: [] });
  });

  test('keeps the native spec_id when metadata.spec_id differs', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            spec_id: 'docs/specs/native.md',
            metadata: { spec_id: 'docs/specs/legacy.md' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].spec_id).toBe('docs/specs/native.md');
  });

  test('lists a worker-ineligible bead among runnable candidates', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ labels: ['worker-ineligible', 'frontend'] })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-1']);
  });

  test('moves a bead back to the worker lane after the label is removed and cache refreshes', async () => {
    let labels = ['worker-ineligible'];
    const requestSnapshot = vi.fn(async () => snapshotOk([row({ labels })]));
    const cache = createRunnableCache({ requestSnapshot });
    expect((await warm(cache, WS_A))[0].exec_lane).toBe('session');

    labels = [];
    cache.invalidate(WS_A);
    await warm(cache, WS_A);

    expect(cache.runnableFor(WS_A)[0].exec_lane).toBe('worker');
  });

  test('carries non-policy labels into the projection', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row({ labels: ['frontend'] })] })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].labels).toEqual(['frontend']);
  });

  test('drops non-string label entries', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ labels: ['ok', 3, null] })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].labels).toEqual(['ok']);
  });

  test('projects an empty label list when the row carries no labels array', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ labels: 'worker-ineligible' })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].labels).toEqual([]);
  });

  test('rejects a bead whose route is outside the admissible enum', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { route: 'not-a-route' } })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([]);
  });

  test('lists quick fixes with a description despite missing or conflicting spec surfaces', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            id: 'UI-missing-spec',
            description: '설명만 있는 빠른 수정',
            metadata: {
              route: 'quick_fix',
              spec_id: '',
              spec_review: ''
            }
          }),
          row({
            id: 'UI-conflicting-spec',
            description: '사양 충돌이 있어도 되는 빠른 수정',
            spec_id: 'docs/specs/native.md',
            metadata: {
              route: 'quick_fix',
              spec_id: 'docs/specs/legacy.md',
              spec_review: 'malformed'
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(
      out.map((item) => [
        item.bead_id,
        item.spec_id,
        item.spec_reviewer,
        item.plan_state
      ])
    ).toEqual([
      ['UI-missing-spec', '', '', 'none'],
      ['UI-conflicting-spec', '', '', 'none']
    ]);
  });

  test('rejects quick fixes with a missing or blank description', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            id: 'UI-no-description',
            metadata: { route: 'quick_fix' }
          }),
          row({
            id: 'UI-blank-description',
            description: ' \n ',
            metadata: { route: 'quick_fix' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([]);
  });

  test('rejects a bead with no spec_id', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row({ spec_id: '' })] })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([]);
    expect(
      cache.runnableFor(WS_A, undefined, { include_unadmitted: true })[0]
    ).toMatchObject({ admitted: false, spec_state: 'none', spec_id: '' });
  });

  test('rejects a spec_review that is not <reviewer>@<40hex>', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { spec_review: 'codex@abc123' } })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([]);
    expect(
      cache.runnableFor(WS_A, undefined, { include_unadmitted: true })[0]
    ).toMatchObject({ admitted: false, spec_state: 'draft', spec_id: '' });
  });

  test('accepts a skipped receipt as explicit authority', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({ metadata: { spec_review: `skipped@${'b'.repeat(40)}` } })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-1']);
  });

  test('projects the reviewer token from the spec receipt', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({ metadata: { spec_review: `skipped@${'b'.repeat(40)}` } })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].spec_reviewer).toBe('skipped');
  });

  test('projects an approved plan from the current approval receipt', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              route: 'full_plan',
              plan_path: 'docs/superpowers/plans/thing.md',
              plan_approval: `user@${'c'.repeat(40)}`
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].plan_state).toBe('approved');
  });

  test('projects an authored plan from the current draft review receipt', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              route: 'full_plan',
              plan_path: 'docs/superpowers/plans/thing.md',
              plan_review: `skipped@${'d'.repeat(12)}`
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].plan_state).toBe('authored');
  });

  test('projects an approved plan from the legacy approval receipt', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              route: 'full_plan',
              plan_path: 'docs/superpowers/plans/thing.md',
              plan_review: `codex@${'e'.repeat(40)}`
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].plan_state).toBe('approved');
  });

  test('projects no plan state without a plan path', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              route: 'full_plan',
              plan_approval: `user@${'c'.repeat(40)}`
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].plan_state).toBe('none');
  });

  test('projects no plan state from malformed receipts', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              route: 'full_plan',
              plan_path: 'docs/superpowers/plans/thing.md',
              plan_approval: `codex@${'c'.repeat(40)}`,
              plan_review: `user@${'d'.repeat(12)}`
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].plan_state).toBe('none');
  });

  test('rejects a phase child named by its parent edge', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row({ parent: 'UI-9' })] })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([]);
    expect(
      cache.runnableFor(WS_A, undefined, { include_unadmitted: true })
    ).toEqual([]);
  });

  test('rejects a phase child named by its dotted id', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row({ id: 'UI-1.2' })] })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([]);
    expect(
      cache.runnableFor(WS_A, undefined, { include_unadmitted: true })
    ).toEqual([]);
  });

  test('rejects a non-open row from both runnable views', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row({ status: 'closed' })] })
    });

    const out = await warm(cache, WS_A);

    expect(out).toEqual([]);
    expect(
      cache.runnableFor(WS_A, undefined, { include_unadmitted: true })
    ).toEqual([]);
  });

  test('excludes a bead the caller already has in a lane', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row(), row({ id: 'UI-2' })] })
    });

    const out = await warm(cache, WS_A, ['UI-1']);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-2']);
  });

  test('answers an empty list before the first fill lands', () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] })
    });

    const out = cache.runnableFor(WS_A);

    expect(out).toEqual([]);
  });
});

describe('runnable cache TTL (UI-qrfo §4)', () => {
  test('re-reads once the success TTL expires', async () => {
    let clock = 0;
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({
      requestSnapshot,
      now: () => clock,
      positive_ttl_ms: 30_000
    });
    await warm(cache, WS_A);

    clock = 30_000;
    cache.runnableFor(WS_A);
    await settle(cache);

    expect(requestSnapshot).toHaveBeenCalledTimes(2);
  });

  test('serves the cached list without re-reading inside the success TTL', async () => {
    let clock = 0;
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({
      requestSnapshot,
      now: () => clock,
      positive_ttl_ms: 30_000
    });
    await warm(cache, WS_A);

    clock = 29_999;
    cache.runnableFor(WS_A);
    await settle(cache);

    expect(requestSnapshot).toHaveBeenCalledTimes(1);
  });

  test('suppresses a re-read inside the failure TTL', async () => {
    let clock = 0;
    const requestSnapshot = fakeSnapshot({});
    const cache = createRunnableCache({
      requestSnapshot,
      now: () => clock,
      negative_ttl_ms: 60_000
    });
    await warm(cache, WS_A);

    clock = 59_999;
    cache.runnableFor(WS_A);
    await settle(cache);

    expect(requestSnapshot).toHaveBeenCalledTimes(1);
  });

  test('retries once the failure TTL expires', async () => {
    let clock = 0;
    const requestSnapshot = fakeSnapshot({});
    const cache = createRunnableCache({
      requestSnapshot,
      now: () => clock,
      negative_ttl_ms: 60_000
    });
    await warm(cache, WS_A);

    clock = 60_000;
    cache.runnableFor(WS_A);
    await settle(cache);

    expect(requestSnapshot).toHaveBeenCalledTimes(2);
  });

  test('keeps the cached list when a refresh fails', async () => {
    let clock = 0;
    let readable = true;
    const requestSnapshot = vi.fn(async () =>
      readable ? snapshotOk([row()]) : { ok: false }
    );
    const cache = createRunnableCache({
      requestSnapshot,
      now: () => clock,
      positive_ttl_ms: 30_000
    });
    await warm(cache, WS_A);

    readable = false;
    clock = 30_000;
    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-1']);
  });
});

describe('runnable cache invalidation (UI-qrfo §4)', () => {
  // 삭제가 아니라 만료다: 삭제하면 비동기 재스캔이 끝날 때까지 동기 읽기가
  // `[]`를 답해 실행가능 레인이 push마다 깜빡인다.
  test('keeps serving the stale list while the changed workspace re-scans', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row()],
        [WS_B]: [row({ id: 'UI-2' })]
      })
    });
    onQueueChanged((workspace) => cache.invalidate(workspace));
    await warm(cache, WS_A);
    await warm(cache, WS_B);

    emitQueueChanged(WS_A);

    expect(cache.runnableFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-1'
    ]);
    expect(cache.runnableFor(WS_B).map((item) => item.bead_id)).toEqual([
      'UI-2'
    ]);
  });

  test('re-reads the invalidated workspace on the next read', async () => {
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({ requestSnapshot });
    onQueueChanged((workspace) => cache.invalidate(workspace));
    await warm(cache, WS_A);

    emitQueueChanged(WS_A);
    await warm(cache, WS_A);

    expect(requestSnapshot).toHaveBeenCalledTimes(2);
  });

  test('replaces the stale list once the re-scan lands', async () => {
    /** @type {Record<string, Array<Record<string, any>>>} */
    const rows_by_workspace = { [WS_A]: [row()] };
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot(rows_by_workspace)
    });
    onQueueChanged((workspace) => cache.invalidate(workspace));
    await warm(cache, WS_A);

    rows_by_workspace[WS_A] = [row({ id: 'UI-9' })];
    emitQueueChanged(WS_A);
    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-9']);
  });
});

describe('runnable cache subscriber gate (UI-qrfo §4)', () => {
  test('spawns no bd read while nobody watches the monitor', async () => {
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({
      requestSnapshot,
      subscriberCount: () => 0
    });

    cache.runnableFor(WS_A);
    await settle(cache);

    expect(requestSnapshot).not.toHaveBeenCalled();
  });

  test('spawns no bd read on an explicit refresh while nobody watches', async () => {
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({
      requestSnapshot,
      subscriberCount: () => 0
    });

    cache.refresh(WS_A);
    await settle(cache);

    expect(requestSnapshot).not.toHaveBeenCalled();
  });

  test('reads again once a subscriber arrives', async () => {
    let subscribers = 0;
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({
      requestSnapshot,
      subscriberCount: () => subscribers
    });
    cache.runnableFor(WS_A);
    await settle(cache);

    subscribers = 1;
    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-1']);
  });
});

describe('runnable cache fill notification (UI-qrfo §4)', () => {
  test('announces the filled workspace so the next push carries it', async () => {
    const filled = /** @type {string[]} */ ([]);
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] })
    });
    setOnFilled(cache, (workspace) => filled.push(workspace));

    await warm(cache, WS_A);

    expect(filled).toEqual([WS_A]);
  });

  test('collapses a burst of reads into one bd process', async () => {
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({ requestSnapshot });

    cache.runnableFor(WS_A);
    cache.runnableFor(WS_A);
    cache.runnableFor(WS_A);
    await settle(cache);

    expect(requestSnapshot).toHaveBeenCalledTimes(1);
  });

  test('forgets every workspace on clear', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] })
    });
    await warm(cache, WS_A);

    cache.clear();

    expect(cache.runnableFor(WS_A)).toEqual([]);
  });
});

describe('runnable cache workflow + exec_pins (UI-eey2 §9.1)', () => {
  test('projects the enrich result for the same bd list row', async () => {
    const enrichWorkflow = vi.fn(() => ({ route: 'full_plan', stages: {} }));
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] }),
      enrichWorkflow: /** @type {any} */ (enrichWorkflow)
    });

    const out = await warm(cache, WS_A);

    expect(out[0].workflow).toEqual({ route: 'full_plan', stages: {} });
    expect(enrichWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'UI-1' }),
      WS_A,
      expect.objectContaining({ head: 'b'.repeat(40) })
    );
  });

  test('carries a null workflow when the enrich throws', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] }),
      enrichWorkflow: () => {
        throw new Error('git probe failed');
      }
    });

    const out = await warm(cache, WS_A);

    expect(out).toHaveLength(1);
    expect(out[0].workflow).toBeNull();
  });

  test('projects only the execution pins of the row metadata', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              impl_runtime: 'codex',
              impl_speed: 'fast',
              codex_account: 'work',
              plan_path: 'docs/plans/a.md',
              blocked_reason: 'nope',
              impl_effort: 7
            }
          })
        ]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(out[0].exec_pins).toEqual({
      impl_runtime: 'codex',
      impl_speed: 'fast',
      codex_account: 'work'
    });
  });

  test('carries the chip identity keys beside the pins (UI-wg68 §5.1)', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              impl_runtime: 'claude',
              applied_exec_preset: 'p1',
              chip_preset_source: 'complex'
            }
          })
        ]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(out[0].exec_pins).toEqual({
      impl_runtime: 'claude',
      applied_exec_preset: 'p1',
      chip_preset_source: 'complex'
    });
  });

  test('omits the chip identity keys when the issue carries none', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { impl_runtime: 'claude' } })]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(Object.keys(out[0].exec_pins)).toEqual(['impl_runtime']);
  });

  test('keeps the restore point out of the projection', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              applied_exec_preset: 'p1',
              chip_preset_restore: '{"impl_runtime":"codex"}'
            }
          })
        ]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(Object.keys(out[0].exec_pins)).not.toContain('chip_preset_restore');
  });
});

describe('runnable cache hygiene projection (UI-81vb)', () => {
  test.each(['instruction_budget', 'jev_bind', 'future_kind'])(
    'projects the display marker %s without changing admission',
    async (kind) => {
      const cache = createRunnableCache({
        requestSnapshot: fakeSnapshot({
          [WS_A]: [row({ metadata: { hygiene_kind: ` ${kind} ` } })]
        }),
        enrichWorkflow: () => null
      });

      const out = await warm(cache, WS_A);

      expect(out[0]).toMatchObject({ hygiene_kind: kind, admitted: true });
      expect(out[0].exec_pins).not.toHaveProperty('hygiene_kind');
    }
  );

  test.each([undefined, null, '', '  ', 1, true])(
    'omits an invalid hygiene marker %s',
    async (kind) => {
      const cache = createRunnableCache({
        requestSnapshot: fakeSnapshot({
          [WS_A]: [row({ metadata: { hygiene_kind: kind } })]
        }),
        enrichWorkflow: () => null
      });

      const out = await warm(cache, WS_A);

      expect(out[0]).not.toHaveProperty('hygiene_kind');
    }
  );
});

describe('runnable cache 복잡 판정 projection (UI-7nhi §2)', () => {
  test('projects the joined signals when label and reason agree', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            labels: ['complex'],
            metadata: {
              complex_reason: 'hard_diagnosis+invariant_reasoning'
            }
          })
        ]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(out[0].complex_reason).toBe('hard_diagnosis+invariant_reasoning');
  });

  test('omits the key when the label is absent', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { complex_reason: 'hard_diagnosis' } })]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(Object.hasOwn(out[0], 'complex_reason')).toBe(false);
  });

  test('omits the key when no signal survives the enum', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({ labels: ['complex'], metadata: { complex_reason: 'made_up' } })
        ]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(Object.hasOwn(out[0], 'complex_reason')).toBe(false);
  });

  test('drops reason tokens outside the enum', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            labels: ['complex'],
            metadata: {
              complex_reason: 'verification_by_judgment+made_up'
            }
          })
        ]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(out[0].complex_reason).toBe('verification_by_judgment');
  });

  test('keeps the judgement key out of exec_pins', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            labels: ['complex'],
            metadata: {
              complex_reason: 'hard_diagnosis',
              orchestration_model: 'fable'
            }
          })
        ]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(Object.keys(out[0].exec_pins)).not.toContain('complex_reason');
  });
});
describe('runnable cache 세션 진행 버킷 (UI-yrzu §4.1)', () => {
  test('excludes native gates from runnable and session projections', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row(),
          sessionRow(),
          row({ id: 'UI-gate', issue_type: 'gate' }),
          sessionRow({ id: 'UI-session-gate', issue_type: 'gate' })
        ]
      }),
      enrichWorkflow: () => ({ route: 'spec_backed' })
    });

    await warm(cache, WS_A);

    expect(cache.runnableFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-1'
    ]);
    expect(cache.sessionActiveFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-2'
    ]);
  });

  test('projects an in_progress row into session_active instead of runnable', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row(),
          sessionRow({
            spec_id: 'docs/specs/session.md',
            labels: ['frontend'],
            created_at: 1000,
            updated_at: 3000,
            started_at: 2000
          })
        ]
      }),
      enrichWorkflow: () => ({ route: 'spec_backed' })
    });

    await warm(cache, WS_A);

    expect(cache.runnableFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-1'
    ]);
    expect(cache.sessionActiveFor(WS_A)).toEqual([
      {
        bead_id: 'UI-2',
        title: '세션 진행 이슈',
        status: 'in_progress',
        route: 'spec_backed',
        spec_id: 'docs/specs/session.md',
        plan_path: null,
        labels: ['frontend'],
        created_at: 1000,
        updated_at: 3000,
        started_at: 2000,
        workflow: { route: 'spec_backed' },
        blocked: false,
        blocked_by: [],
        session_refs: [],
        has_external_wait: false
      }
    ]);
  });

  // UI-anna §3.1: 세션 행의 scope 원천은 후보 행과 같은 아티팩트 집합이다.
  test('carries the plan_path pinned by a session-held bead', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          sessionRow({
            spec_id: 'docs/specs/session.md',
            metadata: { route: 'full_plan', plan_path: 'docs/plans/p.md' }
          })
        ]
      })
    });

    const out = await warmSession(cache, WS_A);

    expect(out[0].plan_path).toBe('docs/plans/p.md');
  });

  test('carries a null plan_path when the bead pins none', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [sessionRow()] })
    });

    const out = await warmSession(cache, WS_A);

    expect(out[0].plan_path).toBeNull();
  });

  // UI-l48z §4.1: 외부 대기 키가 있는 open 행은 세션 타일이다.
  test('routes an open row with an external_wait key to session_active', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { external_wait: 'w-0123456789ab' } })]
      })
    });

    await warm(cache, WS_A);

    expect(cache.runnableFor(WS_A)).toEqual([]);
    expect(cache.sessionActiveFor(WS_A)).toMatchObject([
      { bead_id: 'UI-1', status: 'open' }
    ]);
  });

  // UI-lxxf §3.1: an in_progress row keeps the key, so the projection must say it.
  test('projects has_external_wait true for an in_progress row holding the key', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [sessionRow({ metadata: { external_wait: 'w-0123456789ab' } })]
      })
    });

    const out = await warmSession(cache, WS_A);

    expect(out[0]).toMatchObject({
      status: 'in_progress',
      has_external_wait: true
    });
  });

  test('projects has_external_wait true for an in_progress row holding an empty key', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [sessionRow({ metadata: { external_wait: '' } })]
      })
    });

    const out = await warmSession(cache, WS_A);

    expect(out[0]).toMatchObject({
      status: 'in_progress',
      has_external_wait: true
    });
  });

  test('projects has_external_wait false for an in_progress row without the key', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [sessionRow()] })
    });

    const out = await warmSession(cache, WS_A);

    expect(out[0]).toMatchObject({
      status: 'in_progress',
      has_external_wait: false
    });
  });

  test('projects session_refs for an open external-wait row', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            metadata: {
              external_wait: 'w-0123456789ab',
              session_ref:
                'codex:0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000@elsewhere'
            }
          })
        ]
      })
    });

    const out = await warmSession(cache, WS_A);

    expect(out[0].session_refs).toMatchObject([
      {
        provider: 'codex',
        session_id: '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000'
      }
    ]);
  });

  test.each([[''], [42]])(
    'keeps a row with external_wait %j in runnable items',
    async (external_wait) => {
      const cache = createRunnableCache({
        requestSnapshot: fakeSnapshot({
          [WS_A]: [row({ metadata: { external_wait } })]
        })
      });

      await warm(cache, WS_A);

      expect(cache.runnableFor(WS_A).map((item) => item.bead_id)).toEqual([
        'UI-1'
      ]);
      expect(cache.sessionActiveFor(WS_A)).toEqual([]);
    }
  );

  test('keeps a deferred row with an external_wait key out of both buckets', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({ status: 'deferred', metadata: { external_wait: 'w-1' } })
        ]
      })
    });

    await warm(cache, WS_A);

    expect(cache.runnableFor(WS_A)).toEqual([]);
    expect(cache.sessionActiveFor(WS_A)).toEqual([]);
  });

  // §3: 세션은 Worker 자격과 무관하게 아무 이슈나 잡는다.
  test('keeps a session bead no worker admission condition would admit', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          sessionRow({
            id: 'UI-7.1',
            labels: ['worker-ineligible'],
            metadata: { route: 'unknown_route' }
          })
        ]
      })
    });

    const out = await warmSession(cache, WS_A);

    expect(out.map((item) => [item.bead_id, item.route, item.spec_id])).toEqual(
      [['UI-7.1', 'unknown_route', '']]
    );
  });

  test('reads a session bead with no pinned route as an empty route', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [sessionRow({ metadata: { route: 7 } })]
      })
    });

    const out = await warmSession(cache, WS_A);

    expect(out.map((item) => item.route)).toEqual(['']);
  });

  test('projects blocked membership onto a session bead', async () => {
    const requestSnapshot = vi.fn(async () =>
      snapshotOk([sessionRow()], {
        ready_explain: { blocked: [{ id: 'UI-2', blocked_by: ['UI-5'] }] }
      })
    );
    const cache = createRunnableCache({ requestSnapshot });

    const out = await warmSession(cache, WS_A);

    expect(out.map((item) => [item.blocked, item.blocked_by])).toEqual([
      [true, ['UI-5']]
    ]);
  });

  test('excludes a session bead the caller already has in a lane', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [sessionRow(), sessionRow({ id: 'UI-3' })]
      })
    });

    const out = await warmSession(cache, WS_A, ['UI-2']);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-3']);
  });

  test('answers an empty session list before the first fill lands', () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [sessionRow()] })
    });

    const out = cache.sessionActiveFor(WS_A);

    expect(out).toEqual([]);
  });

  // 한 레코드에 두 버킷이 있으므로 만료도 함께다.
  test('expires both buckets on invalidate so one re-scan replaces each', async () => {
    /** @type {Record<string, Array<Record<string, any>>>} */
    const rows_by_workspace = { [WS_A]: [row(), sessionRow()] };
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot(rows_by_workspace)
    });
    onQueueChanged((workspace) => cache.invalidate(workspace));
    await warm(cache, WS_A);

    rows_by_workspace[WS_A] = [row({ id: 'UI-9' }), sessionRow({ id: 'UI-8' })];
    emitQueueChanged(WS_A);
    await warm(cache, WS_A);

    expect(cache.runnableFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-9'
    ]);
    expect(cache.sessionActiveFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-8'
    ]);
  });

  test('serves the stale session list while the invalidated workspace re-scans', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [sessionRow()] })
    });
    onQueueChanged((workspace) => cache.invalidate(workspace));
    await warmSession(cache, WS_A);

    emitQueueChanged(WS_A);

    expect(cache.sessionActiveFor(WS_A).map((item) => item.bead_id)).toEqual([
      'UI-2'
    ]);
  });

  test('forgets the session bucket on clear', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [sessionRow()] })
    });
    await warmSession(cache, WS_A);

    cache.clear();

    expect(cache.sessionActiveFor(WS_A)).toEqual([]);
  });

  test('leaves only the failing session row without a workflow', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [sessionRow(), sessionRow({ id: 'UI-3' })]
      }),
      enrichWorkflow: (/** @type {any} */ issue) => {
        if (issue.id === 'UI-2') {
          throw new Error('git probe failed');
        }
        return { route: 'quick_fix' };
      }
    });

    const out = await warmSession(cache, WS_A);

    expect(out.map((item) => [item.bead_id, item.workflow])).toEqual([
      ['UI-2', null],
      ['UI-3', { route: 'quick_fix' }]
    ]);
  });

  // 공유 스냅샷은 읽을 수 없는 시각을 `0`으로 눌러 보낸다
  // (`list-adapters.js normalizeIssueList`). 세션 타일의 경과·활동 줄이 바로
  // 이 필드를 읽으므로, 센티널이 그대로 나가면 "56년 전"이 그려진다 (§5·§10).
  test('reads the shared snapshot sentinel for an unreadable time as no time', async () => {
    const [normalized] = normalizeIssueList([
      sessionRow({ created_at: 'not-a-date', started_at: null })
    ]);
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [normalized] })
    });

    const out = await warmSession(cache, WS_A);

    expect(normalized.created_at).toBe(0);
    expect(normalized.updated_at).toBe(0);
    expect(
      out.map((item) => [item.created_at, item.updated_at, item.started_at])
    ).toEqual([[null, null, null]]);
  });
});

describe('runnable plan_path projection (UI-qm12 §4.4)', () => {
  test('carries the pinned plan path so the artifact set matches a queued bead', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { plan_path: 'docs/plans/thing.md' } })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.plan_path)).toEqual(['docs/plans/thing.md']);
  });

  test('projects no plan path when the metadata pins none', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.plan_path)).toEqual([null]);
  });

  test('ignores a non-string plan path pin', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { plan_path: 7 } })]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => item.plan_path)).toEqual([null]);
  });
});

describe('runnable scope source (UI-f1qy §4.4)', () => {
  test('names the resolved artifact and carries no description scope', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            description: '## scope\n- app/views/',
            metadata: { plan_path: 'docs/plans/thing.md' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].scope_spec_id).toBe('docs/specs/thing.md');
    expect(Object.hasOwn(out[0], 'description_scope')).toBe(false);
  });

  test('carries the description declaration when no artifact resolves', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            id: 'UI-quick',
            description: '빠른 수정\n\n## scope\n- server/worker/',
            spec_id: '',
            metadata: { route: 'quick_fix', spec_review: '' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].scope_spec_id).toBe('');
    expect(out[0].description_scope).toEqual(['server/worker/']);
  });

  test('carries a null description scope when the section is absent', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            id: 'UI-quick',
            description: '선언 없는 빠른 수정',
            spec_id: '',
            metadata: { route: 'quick_fix', spec_review: '' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].description_scope).toBeNull();
  });

  test('names the artifact of a quick fix whose spec still resolves', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            id: 'UI-quick',
            description: '## scope\n- app/views/',
            spec_id: 'docs/specs/native.md',
            metadata: { route: 'quick_fix', spec_id: '', spec_review: '' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect([out[0].spec_id, out[0].scope_spec_id]).toEqual([
      '',
      'docs/specs/native.md'
    ]);
    expect(Object.hasOwn(out[0], 'description_scope')).toBe(false);
  });

  test('resolves scope from the native spec_id even when metadata.spec_id differs', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row({
            id: 'UI-quick',
            description: '빠른 수정',
            spec_id: 'docs/specs/native.md',
            metadata: {
              route: 'quick_fix',
              spec_id: 'docs/specs/legacy.md',
              spec_review: ''
            }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out[0].scope_spec_id).toBe('docs/specs/native.md');
  });

  test('leaves the admission spec_id untouched for both routes', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [
          row(),
          row({
            id: 'UI-quick',
            description: '빠른 수정',
            spec_id: 'docs/specs/native.md',
            metadata: { route: 'quick_fix', spec_id: '', spec_review: '' }
          })
        ]
      })
    });

    const out = await warm(cache, WS_A);

    expect(out.map((item) => [item.bead_id, item.spec_id])).toEqual([
      ['UI-1', 'docs/specs/thing.md'],
      ['UI-quick', '']
    ]);
  });
});

describe('runnablePeek (UI-f3ma)', () => {
  test('answers the warmed runnable bucket', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] })
    });
    await warm(cache, WS_A);

    const out = cache.runnablePeek(WS_A);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-1']);
  });

  test('triggers no fill on a cold miss', async () => {
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({ requestSnapshot });

    const out = cache.runnablePeek(WS_A);
    await settle(cache);

    expect(out).toEqual([]);
    expect(requestSnapshot).not.toHaveBeenCalled();
  });

  test('triggers no refill once the record has expired', async () => {
    let clock = 1000;
    const requestSnapshot = fakeSnapshot({ [WS_A]: [row()] });
    const cache = createRunnableCache({
      requestSnapshot,
      now: () => clock,
      positive_ttl_ms: 10
    });
    await warm(cache, WS_A);
    const calls_after_warm = requestSnapshot.mock.calls.length;
    clock += 1000;

    const out = cache.runnablePeek(WS_A);
    await settle(cache);

    expect(out.map((item) => item.bead_id)).toEqual(['UI-1']);
    expect(requestSnapshot.mock.calls.length).toBe(calls_after_warm);
  });

  test('drops the ids the caller already holds in a lane', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] })
    });
    await warm(cache, WS_A);

    const out = cache.runnablePeek(WS_A, ['UI-1']);

    expect(out).toEqual([]);
  });

  test('reveals unadmitted rows only when explicitly requested', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ metadata: { spec_review: '' } })]
      })
    });
    await warmExpanded(cache, WS_A);

    const default_out = cache.runnablePeek(WS_A);
    const expanded_out = cache.runnablePeek(WS_A, undefined, {
      include_unadmitted: true
    });

    expect(default_out).toEqual([]);
    expect(expanded_out.map((item) => item.bead_id)).toEqual(['UI-1']);
  });
});

/**
 * The D7 plan-review discrimination table (UI-y9hl U3). The SAME table is
 * exercised against the other consumer in the sibling test file, so the two
 * readers can never drift: `server/workflow-enrich.test.js` and
 * `server/worker/runnable-cache.test.js`.
 *
 * `plan_state` is the runnable-cache projection, `review_state` the
 * workflow-enrich stage flag, and `approved` says whether the record counts as
 * a user approval at all.
 *
 * @type {Array<{ name: string, metadata: Record<string, string>, plan_state: string, review_state: 'review'|'incomplete'|null, approved: boolean }>}
 */
const PLAN_REVIEW_FIXTURES = [
  {
    name: 'legacy codex@40hex approval without stats',
    metadata: { plan_review: `codex@${'a'.repeat(40)}` },
    plan_state: 'approved',
    review_state: null,
    approved: true
  },
  {
    name: 'legacy reviewer@12hex draft review',
    metadata: { plan_review: `codex@${'b'.repeat(12)}` },
    plan_state: 'authored',
    review_state: null,
    approved: false
  },
  {
    name: 'automatic decision metadata with a reviewed plan',
    metadata: {
      plan_review: `codex@${'b'.repeat(12)}`,
      authoring_decision_v1: '{"version":"authoring-v1"}'
    },
    plan_state: 'authored',
    review_state: null,
    approved: false
  },
  {
    name: 'plan with no receipts',
    metadata: {},
    plan_state: 'none',
    review_state: null,
    approved: false
  },
  {
    name: 'legacy 12hex review with 12hex stats',
    metadata: {
      plan_review: `astra@${'b'.repeat(12)}`,
      plan_review_stats: `r1:b0/m2:APPROVE@${'b'.repeat(12)}`
    },
    plan_state: 'authored',
    review_state: null,
    approved: false
  },
  {
    name: 'new codex pair at the same anchor',
    metadata: {
      plan_review: `codex@${'a'.repeat(40)}`,
      plan_review_stats: `r1:b0/m1:APPROVE@${'a'.repeat(40)}`
    },
    plan_state: 'authored',
    review_state: 'review',
    approved: false
  },
  {
    name: 'new astra pair at the same anchor',
    metadata: {
      plan_review: `astra@${'a'.repeat(40)}`,
      plan_review_stats: `r2:b0/m0:APPROVE@${'a'.repeat(40)}`
    },
    plan_state: 'authored',
    review_state: 'review',
    approved: false
  },
  {
    name: 'new fable pair at the same anchor',
    metadata: {
      plan_review: `fable@${'a'.repeat(40)}`,
      plan_review_stats: `r1:b1/m0:REVISE@${'a'.repeat(40)}`
    },
    plan_state: 'authored',
    review_state: 'review',
    approved: false
  },
  {
    name: 'new self pair at the same anchor',
    metadata: {
      plan_review: `self@${'a'.repeat(40)}`,
      plan_review_stats: `r1:b0/m0:APPROVE@${'a'.repeat(40)}`
    },
    plan_state: 'authored',
    review_state: 'review',
    approved: false
  },
  {
    name: 'new skipped pair at the same anchor',
    metadata: {
      plan_review: `skipped@${'a'.repeat(40)}`,
      plan_review_stats: `r1:b0/m0:APPROVE@${'a'.repeat(40)}`
    },
    plan_state: 'authored',
    review_state: 'review',
    approved: false
  },
  {
    name: 'new astra pair whose stats anchor disagrees',
    metadata: {
      plan_review: `astra@${'a'.repeat(40)}`,
      plan_review_stats: `r1:b0/m0:APPROVE@${'e'.repeat(40)}`
    },
    plan_state: 'review_incomplete',
    review_state: 'incomplete',
    approved: false
  },
  {
    name: 'new codex pair beside an explicit user approval',
    metadata: {
      plan_review: `codex@${'a'.repeat(40)}`,
      plan_review_stats: `r1:b0/m0:APPROVE@${'a'.repeat(40)}`,
      plan_approval: `user@${'f'.repeat(40)}`
    },
    plan_state: 'approved',
    review_state: 'review',
    approved: true
  }
];

describe('plan review record discrimination (UI-y9hl U3)', () => {
  for (const fixture of PLAN_REVIEW_FIXTURES) {
    test(`projects ${fixture.name}`, async () => {
      const cache = createRunnableCache({
        requestSnapshot: fakeSnapshot({
          [WS_A]: [
            row({
              metadata: {
                route: 'full_plan',
                plan_path: 'docs/superpowers/plans/thing.md',
                ...fixture.metadata
              }
            })
          ]
        })
      });

      const out = await warm(cache, WS_A);

      expect(out[0].plan_state).toBe(fixture.plan_state);
    });
  }
});

describe('runnable cache priority and issue type (UI-f2sy §6.1)', () => {
  test('carries the priority and issue type of the same snapshot row', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ priority: 1, issue_type: 'bug' })]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect([out[0].priority, out[0].issue_type]).toEqual([1, 'bug']);
  });

  test('omits both keys when the row carries neither', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({ [WS_A]: [row()] }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(
      ['priority', 'issue_type'].some((key) => Object.hasOwn(out[0], key))
    ).toBe(false);
  });

  test('omits an empty issue type and a non-numeric priority', async () => {
    const cache = createRunnableCache({
      requestSnapshot: fakeSnapshot({
        [WS_A]: [row({ priority: 'high', issue_type: '' })]
      }),
      enrichWorkflow: () => null
    });

    const out = await warm(cache, WS_A);

    expect(
      ['priority', 'issue_type'].some((key) => Object.hasOwn(out[0], key))
    ).toBe(false);
  });
});

test('reports workspace fill state across a scan and expiry', async () => {
  const cache = createRunnableCache({
    now: () => 100,
    requestSnapshot: fakeSnapshot({ [WS_A]: [] })
  });

  const cold = cache.fillState(WS_A);
  cache.refresh(WS_A);
  const scanning = cache.fillState(WS_A);
  await settle(cache);
  const filled = cache.fillState(WS_A);
  cache.invalidate(WS_A);
  const expired = cache.fillState(WS_A);

  expect([cold, scanning, filled, expired]).toEqual([
    { filled_at: null, in_flight: false },
    { filled_at: null, in_flight: true },
    { filled_at: 100, in_flight: false },
    { filled_at: -Infinity, in_flight: false }
  ]);
});
