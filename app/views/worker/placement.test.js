import { describe, expect, test } from 'vitest';
import { placementPairKey } from '../../../server/placement/wire.js';
import { createSubscriptionIssueStore } from '../../data/subscription-issue-store.js';
import { createWorkerQueueStore } from '../../data/worker-queue-store.js';
import { createMonitorPlacementPanel } from '../monitor/placement-panel.js';
import { normalizeCandidateSort } from './candidate-sort.js';
import {
  bundleStepText,
  candidatePlacement,
  createPlacementPreview,
  fullPlacementPlan,
  placeMenuLanes,
  placementFromFacts,
  placementOrderOf,
  placementTitle,
  placementWarningText,
  relationLineText
} from './placement.js';
import { createWorkspaceAdapter } from './workspace-adapter.js';

/** A format-valid spec review receipt (`<reviewer>@<40-hex>`). */
const RECEIPT = 'codex@' + 'a'.repeat(40);

const SORT = normalizeCandidateSort(null);

test('keeps selected candidates in order even when judgment is missing or pending', () => {
  const queue = queueOf({
    auto_position: true,
    placement_status: { B: { state: 'pending' }, C: { state: 'unavailable' } }
  });
  const order = placementOrderOf([{ id: 'A' }, { id: 'B' }, { id: 'C' }]);

  const preview = fullPlacementPlan(queue, order, new Map([['B', false]]));

  expect(preview.plan.layout.parallel).toEqual(['A', 'C']);
  expect(preview.base.layout.parallel).toEqual(['A', 'B', 'C']);
});

/**
 * @param {Partial<any>} [over]
 * @returns {any}
 */
function queueOf(over = {}) {
  return {
    revision: 3,
    auto_advance: false,
    auto_merge: false,
    slots: 2,
    queue: [],
    serial_lanes: [],
    serial_lane_count: 0,
    pr_wait: [],
    done: [],
    attempts: {},
    ...over
  };
}

/**
 * The candidate row the Worker adapter builds for one issue, so the table can
 * compare `eligible` against `candidatePlacement`.
 *
 * @param {any} issue
 * @param {any} queue
 * @returns {any}
 */
function adapterRowFor(issue, queue) {
  const ready = createSubscriptionIssueStore('tab:worker:ready');
  ready.applyPush({
    type: 'snapshot',
    id: 'tab:worker:ready',
    revision: 1,
    issues: [{ status: 'open', ...issue }]
  });
  /** @type {Map<string, any>} */
  const stores = new Map([['tab:worker:ready', ready]]);
  const queue_store = createWorkerQueueStore();
  queue_store.set(queue);
  const adapter = createWorkspaceAdapter({
    queueStore: queue_store,
    issueStores: {
      /** @param {string} id */
      getStore: (id) => stores.get(id) || createSubscriptionIssueStore(id),
      /** @param {string} id */
      snapshotFor: (id) => (stores.get(id)?.snapshot() || []).slice(),
      subscribe: () => () => {}
    },
    getWorkspacePath: () => '/repos/beads-ui'
  });
  return adapter.read({ candidate_sort: SORT }).workspaces[0].runnable[0];
}

/**
 * @type {Array<{ name: string, issue: any, placeable: boolean, spec: string }>}
 */
const ELIGIBILITY_TABLE = [
  {
    name: 'published spec',
    issue: {
      id: 'PUB',
      title: 'published',
      spec_id: 'docs/specs/x.md',
      metadata: { route: 'spec_backed', spec_review: RECEIPT }
    },
    placeable: true,
    spec: 'published'
  },
  {
    name: 'worker-ineligible label',
    issue: {
      id: 'INEL',
      title: 'ineligible',
      labels: ['worker-ineligible'],
      spec_id: 'docs/specs/x.md',
      metadata: { route: 'spec_backed', spec_review: RECEIPT }
    },
    placeable: true,
    spec: 'published'
  },
  {
    name: 'awaiting_user parking',
    issue: {
      id: 'PARK',
      title: 'parked',
      spec_id: 'docs/specs/x.md',
      metadata: {
        route: 'spec_backed',
        spec_review: RECEIPT,
        awaiting_user: 'spec_review_stale'
      }
    },
    placeable: false,
    spec: 'published'
  },
  {
    name: 'quick_fix without a description',
    issue: {
      id: 'QF',
      title: 'quick fix',
      description: '   ',
      // deriveRoute는 metadata.route가 quick_fix일 때만 quick_fix를 돌려주므로
      // 실제 페이로드에서 이 둘은 늘 같이 온다.
      workflow: { route: 'quick_fix', route_source: 'explicit' },
      metadata: { route: 'quick_fix' }
    },
    placeable: false,
    spec: 'n/a'
  },
  {
    name: 'spec_backed with a draft spec',
    issue: {
      id: 'DRAFT',
      title: 'draft',
      spec_id: 'docs/specs/x.md',
      metadata: { route: 'spec_backed' }
    },
    placeable: false,
    spec: 'draft'
  },
  {
    // 계약상 충돌은 더 이상 생기지 않는다 (`server/spec-id.js`: 정본 키는 native
    // `spec_id` 하나이고 `conflict`는 항상 false). 낡은 `metadata.spec_id`가
    // 남아 있어도 두 표면이 함께 native 값을 읽는다는 사실을 이 행이 지킨다.
    name: 'legacy metadata.spec_id no longer conflicts',
    issue: {
      id: 'LEGACY',
      title: 'legacy',
      spec_id: 'docs/specs/x.md',
      metadata: {
        route: 'spec_backed',
        spec_id: 'docs/specs/other.md',
        spec_review: RECEIPT
      }
    },
    placeable: true,
    spec: 'published'
  }
];

describe('worker placement', () => {
  for (const row of ELIGIBILITY_TABLE) {
    test(`agrees with the adapter facts for ${row.name}`, () => {
      const queue = queueOf();

      const placement = candidatePlacement(row.issue, queue);
      const adapter_row = adapterRowFor(row.issue, queue);

      expect(placement.placeable).toBe(row.placeable);
      expect(placement.spec).toBe(row.spec);
      expect(adapter_row.observation).toBe(true);
      expect(adapter_row.spec_state).toBe(placement.spec);
      expect(adapter_row.has_description).toBe(!placement.missing_description);
      expect(adapter_row.awaiting_user).toBe(placement.awaiting_user);
      expect(adapter_row.worker_ineligible).toBe(placement.worker_ineligible);
      expect(adapter_row).not.toHaveProperty('eligible');
      expect(adapter_row).not.toHaveProperty('reason');
    });
  }

  test('returns the same placement from payload and extracted facts', () => {
    const issue = {
      id: 'PUB',
      spec_id: 'docs/specs/x.md',
      metadata: { route: 'spec_backed', spec_review: RECEIPT }
    };

    const from_issue = candidatePlacement(issue, queueOf());
    const from_facts = placementFromFacts(
      {
        route: 'spec_backed',
        spec: 'published',
        has_description: true,
        awaiting_user: false,
        worker_ineligible: false
      },
      null
    );

    expect(from_issue).toEqual(from_facts);
  });

  test('rejects an unpinned route even with a published spec', () => {
    const placement = candidatePlacement(
      {
        id: 'UNPINNED',
        spec_id: 'docs/specs/x.md',
        metadata: { spec_review: RECEIPT }
      },
      queueOf()
    );

    expect(placement).toMatchObject({ placeable: false, route_ok: false });
  });

  test('rejects a derived workflow route as unpinned', () => {
    const placement = candidatePlacement(
      {
        id: 'DERIVED',
        spec_id: 'docs/specs/x.md',
        metadata: { spec_review: RECEIPT },
        // 서버 enrichment는 metadata.route가 없으면 spec_backed를 파생한다.
        workflow: { route: 'spec_backed', route_source: 'derived' }
      },
      queueOf()
    );

    expect(placement).toMatchObject({ placeable: false, route_ok: false });
  });

  test('accepts an explicit workflow route', () => {
    const placement = candidatePlacement(
      {
        id: 'EXPLICIT',
        spec_id: 'docs/specs/x.md',
        metadata: { route: 'spec_backed', spec_review: RECEIPT },
        workflow: { route: 'spec_backed', route_source: 'explicit' }
      },
      queueOf()
    );

    expect(placement).toMatchObject({ placeable: true, route_ok: true });
  });

  test('reports no location for an issue outside every lane', () => {
    const placement = candidatePlacement({ id: 'FREE' }, queueOf());

    expect(placement.location).toBeNull();
  });

  test('locates a bead waiting in the parallel lane', () => {
    const queue = queueOf({
      queue: [{ bead_id: 'A' }, { bead_id: 'B' }]
    });

    const placement = candidatePlacement({ id: 'B' }, queue);

    expect(placement.location).toEqual({ lane: 'parallel', index: 1 });
  });

  test('locates a bead waiting in a serial lane', () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [{ bead_id: 'X' }, { bead_id: 'C' }] }
      ]
    });

    const placement = candidatePlacement({ id: 'C' }, queue);

    expect(placement.location).toEqual({ lane: 's2', index: 1 });
  });

  test('locates a bead with a running attempt', () => {
    const queue = queueOf({
      attempts: {
        a1: {
          attempt_id: 'a1',
          bead_id: 'R',
          status: 'running',
          started_at: 1000
        }
      }
    });

    const placement = candidatePlacement({ id: 'R' }, queue);

    expect(placement.location).toEqual({ lane: 'running' });
  });

  test('locates a bead in the pr_wait lane', () => {
    const queue = queueOf({ pr_wait: [{ bead_id: 'P' }] });

    const placement = candidatePlacement({ id: 'P' }, queue);

    expect(placement.location).toEqual({ lane: 'pr_wait' });
  });

  test('locates a bead still sitting in the done lane', () => {
    const queue = queueOf({ done: [{ bead_id: 'D', added_at: 10 }] });

    const placement = candidatePlacement({ id: 'D' }, queue);

    expect(placement.location).toEqual({ lane: 'done' });
  });

  test('refuses a placeable bead that already has a lane', () => {
    const queue = queueOf({ queue: [{ bead_id: 'PUB' }] });

    const placement = candidatePlacement(
      {
        id: 'PUB',
        spec_id: 'docs/specs/x.md',
        metadata: { spec_review: RECEIPT }
      },
      queue
    );

    expect(placement.placeable).toBe(false);
  });

  test('titles a placeable bead with the append sentence', () => {
    expect(placementTitle({ placeable: true, location: null })).toBe(
      '대기 큐 맨 뒤에 추가'
    );
  });

  test('titles a placeable worker-ineligible bead with the session lane sentence', () => {
    expect(
      placementTitle({
        placeable: true,
        worker_ineligible: true,
        location: null
      })
    ).toBe('대기 큐 맨 뒤에 추가 — 세션 레인으로 실행된다');
  });

  test('places a worker-ineligible bead from its facts', () => {
    const placement = placementFromFacts(
      {
        route: 'spec_backed',
        spec: 'published',
        has_description: true,
        awaiting_user: false,
        worker_ineligible: true
      },
      null
    );

    expect(placement).toMatchObject({
      placeable: true,
      worker_ineligible: true
    });
  });

  test('titles an awaiting_user bead with the review sentence', () => {
    expect(placementTitle({ placeable: false, awaiting_user: true })).toBe(
      '사용자 리뷰를 기다리는 중이라 대기 큐에 넣을 수 없습니다'
    );
  });

  test('titles a quick_fix without a description', () => {
    expect(
      placementTitle({ placeable: false, missing_description: true })
    ).toBe('description이 없어 대기 큐에 넣을 수 없습니다');
  });

  test('titles an unpinned route', () => {
    expect(placementTitle({ placeable: false, route_ok: false })).toBe(
      'route가 정해지지 않아 대기 큐에 넣을 수 없습니다'
    );
  });

  test('titles a conflicting spec path', () => {
    expect(placementTitle({ placeable: false, spec: 'conflict' })).toBe(
      'spec 경로가 충돌해 대기 큐에 넣을 수 없습니다'
    );
  });

  test('titles an unpublished spec', () => {
    expect(placementTitle({ placeable: false, spec: 'draft' })).toBe(
      'spec이 발행되지 않아 대기 큐에 넣을 수 없습니다'
    );
  });

  test('titles a bead already waiting in the parallel lane', () => {
    expect(placementTitle({ location: { lane: 'parallel', index: 1 } })).toBe(
      '이미 대기 중 · 병렬 #2'
    );
  });

  test('titles a bead already waiting in a serial lane', () => {
    expect(placementTitle({ location: { lane: 's3', index: 0 } })).toBe(
      '이미 대기 중 · 직렬 3 #1'
    );
  });

  test('titles a running bead', () => {
    expect(placementTitle({ location: { lane: 'running' } })).toBe(
      '실행 중이라 대기 큐에 넣을 수 없습니다'
    );
  });

  test('titles a bead waiting on its PR', () => {
    expect(placementTitle({ location: { lane: 'pr_wait' } })).toBe(
      'PR 대기 중이라 대기 큐에 넣을 수 없습니다'
    );
  });

  test('titles a bead left in the done lane', () => {
    expect(placementTitle({ location: { lane: 'done' } })).toBe(
      '완료 레인에 있어 대기 큐에 넣을 수 없습니다'
    );
  });

  test('returns null lane choices when only the parallel lane exists', () => {
    expect(placeMenuLanes(queueOf())).toBeNull();
  });

  test('lists the parallel lane first with each serial lane tally', () => {
    const queue = queueOf({
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'A' }] },
        { id: 's2', entries: [] }
      ],
      queue: [{ bead_id: 'B' }, { bead_id: 'C' }]
    });

    expect(placeMenuLanes(queue)).toEqual([
      { id: 'parallel', label: '병렬', count: 2 },
      { id: 's1', label: '직렬 1', count: 1 },
      { id: 's2', label: '직렬 2', count: 0 }
    ]);
  });
});

describe('predecessor placement warning (UI-ey6v §3.4)', () => {
  test('names the concurrent partner without telling the person to move it', () => {
    const text = placementWarningText({
      code: 'predecessor_parallel',
      other: 'S-1',
      other_lane: 's1'
    });

    expect(text).toBe('⚠ 선행이라 병렬에 둠 — S-1와 동시에 돌 수 있음');
  });
});

/**
 * A bundle step with the fields one line reads.
 *
 * @param {Partial<import('../../utils/placement/compute.js').BundleStep>} over
 * @returns {import('../../utils/placement/compute.js').BundleStep}
 */
function step(over) {
  return {
    kind: 'move',
    id: 'X-1',
    from_lane: null,
    from_index: null,
    from_state: null,
    index: null,
    final_index: null,
    before: null,
    number: null,
    ...over
  };
}

describe('bundle step lines (UI-blx2 §3.7)', () => {
  test('names where a moved partner comes from and where it lands', () => {
    const text = bundleStepText(
      step({
        id: 'dotfiles-83ss0',
        from_lane: 'parallel',
        from_index: 0,
        final_index: 0
      }),
      's1'
    );

    expect(text).toBe('↪ dotfiles-83ss0: 병렬 #1 → 직렬 1 #1 (옮김)');
  });

  test('names what a bound partner is doing and the lane it now holds', () => {
    const text = bundleStepText(
      step({ kind: 'bind', id: 'UI-x', from_state: 'running' }),
      's1'
    );

    expect(text).toBe('⛓ UI-x: 실행 중 → 직렬 1 점유로 묶음');
  });
});

describe('uncovered reasons (UI-blx2 §3.8)', () => {
  test.each([
    [
      'occupied_other_lane',
      's2',
      '⚠ X-1(직렬 2)과 동시에 돌 수 있음 — 상대가 다른 직렬 레인을 잡고 있음'
    ],
    [
      'predecessor',
      'parallel',
      '⚠ X-1(병렬)과 동시에 돌 수 있음 — 상대가 다른 일의 선행이라 옮기지 않음'
    ],
    [
      'waits_in_lane',
      'parallel',
      '⚠ X-1(병렬)과 동시에 돌 수 있음 — 상대가 이 레인의 대기 항목을 기다려 묶지 않음'
    ],
    [
      'lane_occupied',
      'parallel',
      '⚠ X-1(병렬)과 동시에 돌 수 있음 — 레인에 이미 다른 점유가 있어 묶지 않음'
    ],
    [
      'discard_active',
      'parallel',
      '⚠ X-1(병렬)과 동시에 돌 수 있음 — 상대의 폐기가 진행 중이라 옮기지 않음'
    ],
    [
      'not_holdable',
      'parallel',
      '⚠ X-1(병렬)과 동시에 돌 수 있음 — 상대가 레인을 잡을 수 있는 상태가 아니라 묶지 않음'
    ],
    [
      'no_serial_lane',
      'parallel',
      '⚠ X-1(병렬)과 동시에 돌 수 있음 — 직렬 레인이 없어 옮기지 않음'
    ]
  ])(
    'says why for %s',
    (
      /** @type {any} */ reason,
      /** @type {any} */ other_lane,
      /** @type {string} */ expected
    ) => {
      const text = placementWarningText({
        code: 'uncovered',
        other: 'X-1',
        other_lane,
        reason
      });

      expect(text).toBe(expected);
    }
  );
});

/**
 * A relation line with the fields one reason line reads.
 *
 * @param {Partial<import('../../utils/placement/compute.js').RelationLine>} over
 * @returns {import('../../utils/placement/compute.js').RelationLine}
 */
function line(over) {
  return {
    other: 'UI-b',
    side: 'chosen',
    other_lane: null,
    relation: 'conflict',
    source: 'jev',
    confidence: 0.9,
    jev_choice: 'conflict',
    judged_at: 1,
    ...over
  };
}

describe('order slots on screen (UI-unf5 §3.9)', () => {
  test('tails a reason line with the adopted preference', () => {
    const text = relationLineText(
      line({ prefer_first: 'UI-b', prefer_confidence: 0.82 })
    );

    expect(text).toBe(
      'UI-b — 부딪힘 · jev 0.90 · 먼저 하면 좋은 쪽: UI-b (jev 0.82)'
    );
  });

  test('tails a same-file line with the preference after its fixed source', () => {
    const text = relationLineText(
      line({
        source: 'fixed',
        basis: 'file',
        overlap: ['app/a.js'],
        confidence: null,
        jev_choice: null,
        prefer_first: 'UI-a',
        prefer_confidence: 0.7
      })
    );

    expect(text).toBe(
      'UI-b — 부딪힘 · 고정(같은 파일: app/a.js) · 먼저 하면 좋은 쪽: UI-a (jev 0.70)'
    );
  });

  test('draws no tail without a preference', () => {
    const text = relationLineText(line({}));

    expect(text).toBe('UI-b — 부딪힘 · jev 0.90');
  });

  test('says a cyclic bundle goes in priority and display order', () => {
    const text = placementWarningText({ code: 'order_cycle' });

    expect(text).toBe(
      '⚠ 묶음 안 선후가 순환합니다 — 우선순위·표시 순서대로 둡니다'
    );
  });

  test('builds the display order and the priorities from the candidate rows', () => {
    const rows = [
      { id: 'C-1', priority: 3 },
      { id: 'C-2' },
      { id: 'C-3', priority: 0 }
    ];

    const order = placementOrderOf(rows);

    expect(order).toEqual({
      display_order: ['C-1', 'C-2', 'C-3'],
      priority: { 'C-1': 3, 'C-3': 0 }
    });
  });

  test('gives the Worker tab and the monitor the same priority input', () => {
    const root_dir = '/tmp/example/repo-a';
    const rows = [
      { id: 'C-1', title: 'one', priority: 3 },
      { id: 'C-2', title: 'two', priority: 1 }
    ];
    const queue = {
      revision: 2,
      queue: [],
      serial_lane_count: 1,
      serial_lanes: [{ id: 's1', entries: [] }],
      lane_states: {},
      attempts: {},
      done: [],
      pr_wait: [],
      placement_status: {
        'C-1': { state: 'ready', done: 1, total: 1 },
        'C-2': { state: 'ready', done: 1, total: 1 }
      },
      placement_relations: {
        [placementPairKey('C-1', 'C-2')]: {
          a: 'C-1',
          b: 'C-2',
          relation: 'independent',
          source: 'jev',
          confidence: 0.9,
          jev_choice: 'independent',
          judged_at: 1
        }
      }
    };
    const noop = () => {};
    const worker = createPlacementPreview({
      transport: undefined,
      getQueue: () => queue,
      rootDir: () => root_dir,
      candidates: () => rows,
      requestRender: noop,
      adopt: noop,
      showToast: noop
    });
    const monitor = createMonitorPlacementPanel({
      transport: undefined,
      repos: () => [{ root_dir, name: 'repo-a' }],
      queueOf: () => queue,
      candidatesOf: () => rows,
      adopt: noop,
      requestRender: noop,
      showToast: noop
    });
    const worker_open = document.createElement('button');
    worker_open.className = 'worker-plan__open';
    const monitor_open = document.createElement('button');
    monitor_open.className = 'mon-plan__open';
    worker.handleClick(worker_open);
    monitor.handleClick(monitor_open);

    const worker_ids = worker.activePlan()?.order.map((item) => item.id);
    const monitor_ids = monitor
      .previewPlan(root_dir)
      ?.order.map((item) => item.id);

    expect(worker_ids).toEqual(['C-2', 'C-1']);
    expect(monitor_ids).toEqual(worker_ids);
  });
});
