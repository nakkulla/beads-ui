import { render } from 'lit-html';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { placementPairKey } from '../../../server/placement/wire.js';
import { createSubscriptionIssueStore } from '../../data/subscription-issue-store.js';
import { createWorkerQueueStore } from '../../data/worker-queue-store.js';
import { computePlacement } from '../../utils/placement/compute.js';
import { createWorkerView } from './index.js';
import { previewCardTemplate } from './placement.js';

/** A format-valid spec review receipt (`<reviewer>@<40-hex>`). */
const RECEIPT = 'codex@' + 'a'.repeat(40);

/**
 * The Worker tab's issue stores, the way `index.test.js` builds them.
 *
 * @param {any[]} ready
 */
function issueStores(ready) {
  /** @type {Map<string, any>} */
  const stores = new Map();
  /** @type {Set<(id: string) => void>} */
  const listeners = new Set();
  /** @param {string} id */
  function getStore(id) {
    let store = stores.get(id);
    if (!store) {
      store = createSubscriptionIssueStore(id);
      stores.set(id, store);
      store.subscribe(() => {
        for (const fn of Array.from(listeners)) {
          fn(id);
        }
      });
    }
    return store;
  }
  getStore('tab:worker:ready').applyPush({
    type: 'snapshot',
    id: 'tab:worker:ready',
    revision: 1,
    issues: ready
  });
  return {
    getStore,
    /** @param {string} id */
    snapshotFor: (id) => getStore(id).snapshot().slice(),
    /** @param {(id: string) => void} fn */
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
}

/**
 * @param {string} id
 * @param {number} created_at
 * @returns {any}
 */
function readyIssue(id, created_at) {
  return {
    id,
    title: `${id} title`,
    status: 'open',
    priority: 1,
    created_at,
    updated_at: created_at,
    spec_id: `docs/specs/${id}.md`,
    metadata: { route: 'spec_backed', spec_review: RECEIPT }
  };
}

/**
 * A jev relation from the candidate's side (`c_first`, `x_first`, `conflict`,
 * `independent`).
 *
 * @param {string} c
 * @param {string} x
 * @param {string} kind
 * @param {number} [confidence]
 * @param {string[]} [overlap]
 * @returns {[string, any]}
 */
function rel(c, x, kind, confidence = 0.9, overlap = []) {
  const [a, b] = c < x ? [c, x] : [x, c];
  const wire =
    kind === 'c_first'
      ? c === a
        ? 'a_first'
        : 'b_first'
      : kind === 'x_first'
        ? c === a
          ? 'b_first'
          : 'a_first'
        : kind;
  return [
    placementPairKey(a, b),
    {
      a,
      b,
      relation: confidence >= 0.8 ? wire : 'unknown',
      source: 'jev',
      ...(overlap.length > 0 ? { overlap } : {}),
      confidence,
      jev_choice: wire,
      judged_at: Date.UTC(2026, 9, 16, 3, 4)
    }
  ];
}

/**
 * @param {Partial<any>} [over]
 * @returns {any}
 */
function queueOf(over = {}) {
  return {
    revision: 5,
    auto_advance: false,
    slots: 2,
    queue: [{ bead_id: 'P-1', added_at: 1 }],
    serial_lane_count: 2,
    serial_lanes: [
      { id: 's1', entries: [{ bead_id: 'S1-1', added_at: 1 }] },
      {
        id: 's2',
        entries: [
          { bead_id: 'S2-1', added_at: 1 },
          { bead_id: 'S2-2', added_at: 2 }
        ]
      }
    ],
    lane_states: {
      s1: { occupied_by: [], order: ['S1-1'], corrections: [], cycle: false },
      s2: {
        occupied_by: [],
        order: ['S2-1', 'S2-2'],
        corrections: [],
        cycle: false
      }
    },
    done: [],
    attempts: {},
    placement_status: {
      'RD-1': { state: 'ready', done: 2, total: 2 },
      'RD-3': { state: 'ready', done: 2, total: 2 }
    },
    placement_relations: Object.fromEntries([
      rel('RD-1', 'S2-1', 'x_first'),
      rel('RD-1', 'RD-3', 'independent'),
      rel('RD-3', 'P-1', 'independent')
    ]),
    ...over
  };
}

/**
 * @param {any} transport
 * @param {any} [queue]
 * @param {import('./placement-refresh.js').PlacementRefreshSubscribe} [subscribePlacementRefresh]
 * @param {any[]} [ready]
 */
function mountView(
  transport,
  queue = queueOf(),
  subscribePlacementRefresh,
  ready = [readyIssue('RD-1', 1), readyIssue('RD-3', 2)]
) {
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const queueStore = createWorkerQueueStore();
  queueStore.set(queue);
  const view = createWorkerView(mount, {
    issueStores: issueStores(ready),
    queueStore,
    transport,
    subscribePlacementRefresh
  });
  return { mount, queueStore, view };
}

/**
 * A fixed `blocks` relation from the candidate's side.
 *
 * @param {string} c
 * @param {string} x
 * @param {'c_first'|'x_first'} kind
 * @returns {[string, any]}
 */
function blocks(c, x, kind) {
  const [a, b] = c < x ? [c, x] : [x, c];
  const c_first = kind === 'c_first';
  return [
    placementPairKey(a, b),
    {
      a,
      b,
      relation: (c === a) === c_first ? 'a_first' : 'b_first',
      source: 'fixed',
      basis: 'blocks',
      confidence: null,
      jev_choice: null,
      judged_at: null
    }
  ];
}

/**
 * The ids a lane body draws, dotted cards included, in drawing order.
 *
 * @param {HTMLElement} mount
 * @param {string} lane
 * @returns {string[]}
 */
function laneOrder(mount, lane) {
  const body = mount.querySelector(
    `#worker-pane-lane-${lane} .worker-wait__rows`
  );
  return Array.from(body ? body.children : []).map(
    (row) =>
      row.getAttribute('data-preview-id') ||
      row.getAttribute('data-bead-id') ||
      ''
  );
}

/**
 * @param {HTMLElement} mount
 * @param {string} id
 * @returns {HTMLButtonElement|null}
 */
function recommendButton(mount, id) {
  return mount.querySelector(
    `.worker-card[data-bead-id="${id}"] .worker-card__recommend`
  );
}

/**
 * @param {Element|null} el
 */
function click(el) {
  /** @type {HTMLElement} */ (el).dispatchEvent(
    new MouseEvent('click', { bubbles: true })
  );
}

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  document.body.innerHTML = '<div id="m"></div>';
  window.localStorage.clear();
});

test('saves the strategy on an empty queue without placing or growing a lane', async () => {
  const queue = queueOf({
    placement_status: {},
    placement_relations: {},
    queue: [],
    serial_lanes: [{ id: 's1', entries: [] }],
    serial_lane_count: 1,
    placement_strategy: 'aggressive'
  });
  const transport = vi.fn().mockResolvedValue({
    applied: true,
    queue: { ...queue, revision: 6, placement_strategy: 'conservative' }
  });
  const { mount, queueStore } = mountView(transport, queue, undefined, []);
  click(mount.querySelector('.worker-plan__strategy-open'));
  const select = /** @type {HTMLSelectElement} */ (
    mount.querySelector('.worker-plan__strategy')
  );
  select.value = 'conservative';
  select.dispatchEvent(new Event('change', { bubbles: true }));

  click(mount.querySelector('.worker-plan__save-strategy'));
  await flush();

  expect(transport.mock.calls).toEqual([
    [
      'worker-queue-set-placement-strategy',
      { placement_strategy: 'conservative', expected_revision: 5 }
    ]
  ]);
  expect(queueStore.get()).toMatchObject({
    placement_strategy: 'conservative',
    revision: 6,
    queue: [],
    serial_lane_count: 1
  });
});

test('recalculates in place while retaining the checked selection and discards a cancelled strategy', () => {
  const transport = vi.fn();
  const queue = queueOf({
    placement_strategy: 'aggressive',
    placement_relations: Object.fromEntries([
      rel('RD-1', 'S2-1', 'merge_only', 0.9, ['src/a.js'])
    ])
  });
  const { mount } = mountView(transport, queue);
  click(mount.querySelector('.worker-plan__open'));
  const box = /** @type {HTMLInputElement} */ (
    mount.querySelector('.worker-plan__include[data-bead-id="RD-3"]')
  );
  box.checked = false;
  box.dispatchEvent(new Event('change', { bubbles: true }));
  const risk = mount.querySelector('.worker-plan__risk')?.textContent;

  const select = /** @type {HTMLSelectElement} */ (
    mount.querySelector('.worker-plan__strategy')
  );
  select.value = 'conservative';
  select.dispatchEvent(new Event('change', { bubbles: true }));

  expect(risk).toContain('src/a.js');
  expect(risk).toContain('S2-1');
  expect(laneOrder(mount, 's2')).toContain('RD-1');
  expect(
    mount.querySelector('.worker-plan__include[data-bead-id="RD-3"]:checked')
  ).toBeNull();
  expect(mount.querySelector('.worker-plan__risk')).toBeNull();
  click(mount.querySelector('.worker-plan__close'));
  click(mount.querySelector('.worker-plan__open'));
  expect(mount.querySelector('.worker-plan__strategy')).toHaveProperty(
    'value',
    'aggressive'
  );
  expect(transport).not.toHaveBeenCalled();
});

test('stops instead of resending an unchanged seat after a concurrent strategy change', async () => {
  const queue = queueOf({ placement_strategy: 'aggressive' });
  const transport = vi.fn().mockResolvedValue({
    conflict: true,
    queue: { ...queue, revision: 6, placement_strategy: 'conservative' }
  });
  const { mount } = mountView(transport, queue);
  click(mount.querySelector('.worker-plan__open'));

  click(mount.querySelector('.worker-plan__apply'));
  await flush();

  expect(transport).toHaveBeenCalledOnce();
  expect(mount.querySelector('.worker-plan__strategy')).toHaveProperty(
    'value',
    'conservative'
  );
});

describe('[추천 배치] button', () => {
  test('draws no button when the snapshot carries no placement_status', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({ placement_status: undefined, placement_relations: undefined })
    );

    expect(recommendButton(mount, 'RD-1')).toBeNull();
    expect(mount.querySelector('.worker-plan__open')).toBeNull();
  });

  test('draws no button for a candidate without a status entry', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({ placement_status: { 'RD-3': { state: 'ready' } } })
    );

    expect(recommendButton(mount, 'RD-1')).toBeNull();
  });

  test('stands right before [↴ 대기로] in the card foot', () => {
    const { mount } = mountView(vi.fn());

    const button = /** @type {HTMLElement} */ (recommendButton(mount, 'RD-1'));

    expect(
      /** @type {HTMLElement} */ (button.nextElementSibling).classList.contains(
        'worker-card__place'
      )
    ).toBe(true);
  });

  test('is enabled for a ready candidate', () => {
    const { mount } = mountView(vi.fn());

    expect(recommendButton(mount, 'RD-1')?.disabled).toBe(false);
  });

  test('is enabled for a fixed-only candidate', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({ placement_status: { 'RD-1': { state: 'fixed_only' } } })
    );

    const button = recommendButton(mount, 'RD-1');

    expect(button?.disabled).toBe(false);
    expect(button?.title).toBe(
      '고정 조건으로 계산한 자리를 대기 열에 미리 보입니다'
    );
  });

  test.each([
    [
      { state: 'pending', reason: 'judging', done: 1, total: 3 },
      'jev 판정 중 (3쌍 중 1쌍 완료)'
    ],
    [{ state: 'unavailable', reason: 'key_missing' }, 'jev 키 없음'],
    [{ state: 'unavailable', reason: 'timeout' }, 'jev 응답 없음'],
    [{ state: 'mystery' }, '알 수 없는 상태']
  ])('is disabled with its reason for %o', (status, title) => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({ placement_status: { 'RD-1': status } })
    );

    const button = recommendButton(mount, 'RD-1');

    expect(button?.disabled).toBe(true);
    expect(button?.title).toBe(title);
  });
});

test('pins an unchecked waiting card in replan', () => {
  const { mount } = mountView(vi.fn(), queueOf({ placement_status: {} }));
  click(mount.querySelector('.worker-plan__replan'));
  const box = /** @type {HTMLInputElement} */ (
    mount.querySelector('[data-preview-id="P-1"] input')
  );

  box.checked = false;
  box.dispatchEvent(new Event('change', { bubbles: true }));

  expect(mount.querySelector('[data-preview-id="P-1"]')).toBeNull();
  expect(
    mount.querySelector('input[data-bead-id="P-1"]:not(:checked)')
  ).not.toBeNull();
});

test('names both placement modes and the separate judgment refresh', () => {
  const { mount } = mountView(vi.fn());

  const labels = Array.from(
    mount.querySelectorAll('.worker-plan-controls button'),
    (button) => button.textContent?.trim()
  );

  expect(labels).toEqual([
    '남은 후보 이어 배치',
    '대기열 전체 재배치',
    '판정 새로고침'
  ]);
});

test('keeps an unchecked new candidate as a reference in the replan preview', () => {
  const { mount } = mountView(vi.fn());
  click(mount.querySelector('.worker-plan__replan'));

  uncheck(mount, 'RD-1');

  expect(
    mount.querySelector(
      '[data-preview-id="RD-1"].worker-card--reference input:not(:checked)'
    )
  ).not.toBeNull();
});

test.each(['closed', 'append', 'replan'])(
  'refreshes all judgments without applying a plan (%s)',
  async (mode) => {
    const send = vi.fn().mockResolvedValue({ cleared: 3 });
    const { mount, queueStore } = mountView(send);
    if (mode !== 'closed') {
      click(
        mount.querySelector(
          mode === 'append' ? '.worker-plan__open' : '.worker-plan__replan'
        )
      );
    }
    send.mockClear();
    const before = queueStore.get();

    click(mount.querySelector('.worker-plan__rejudge'));
    await flush();

    expect(send.mock.calls).toEqual([
      ['worker-placement-rejudge', expect.objectContaining({ mode: 'replan' })]
    ]);
    expect(queueStore.get()).toBe(before);
  }
);

describe('placement refresh progress', () => {
  test.each(['append', 'replan'])(
    'locks refresh through the last %s result',
    async (mode) => {
      const send = vi
        .fn()
        .mockImplementation(async (_type, { request_id }) => ({
          request_id,
          root_dir: '/workspace',
          cleared: 0,
          total: 2
        }));
      const off = vi.fn();
      const subscribe = vi.fn(() => off);
      const { mount, view } = mountView(send, queueOf(), subscribe);
      click(
        mount.querySelector(
          mode === 'append' ? '.worker-plan__open' : '.worker-plan__replan'
        )
      );
      send.mockClear();
      const button = () =>
        /** @type {HTMLButtonElement} */ (
          mount.querySelector('.worker-plan__rejudge')
        );

      click(button());
      expect(button().textContent.trim()).toBe('판정 요청 중…');
      expect(button().disabled).toBe(true);
      click(button());
      expect(send).toHaveBeenCalledTimes(1);
      await flush();
      const { request_id } = send.mock.calls[0][1];
      const [deliver] =
        /** @type {Parameters<import('./placement-refresh.js').PlacementRefreshSubscribe>} */ (
          /** @type {unknown} */ (subscribe.mock.calls[0])
        );
      deliver({
        request_id,
        root_dir: '/workspace',
        total: 2,
        done: 1,
        failed: 0,
        changed: 0
      });
      expect(button().textContent.trim()).toBe('판정 중 1/2');
      deliver({
        request_id,
        root_dir: '/workspace',
        total: 2,
        done: 2,
        failed: 1,
        changed: 0
      });

      expect(button().disabled).toBe(false);
      expect(button().textContent.trim()).toBe('판정 새로고침');
      expect(document.querySelector('.toast')?.textContent).toContain(
        '판정 실패 1건'
      );
      expect(off).toHaveBeenCalledOnce();
      view.destroy();
    }
  );

  test.each([
    ['empty', '다시 판정할 항목 없음'],
    ['key_missing', 'jev 키 없음'],
    ['disconnect', '판정 결과를 확인할 수 없습니다']
  ])('restores refresh after %s', async (reason, notice) => {
    const subscribe = vi.fn(() => vi.fn());
    const send = vi.fn().mockImplementation(async (_type, { request_id }) => ({
      request_id,
      root_dir: '/workspace',
      cleared: 0,
      ...(reason === 'disconnect' ? { total: 1 } : { total: 0, reason })
    }));
    const { mount, view } = mountView(send, queueOf(), subscribe);
    const button = () =>
      /** @type {HTMLButtonElement} */ (
        mount.querySelector('.worker-plan__rejudge')
      );

    click(button());
    await flush();
    if (reason === 'disconnect') {
      const [, disconnect] =
        /** @type {Parameters<import('./placement-refresh.js').PlacementRefreshSubscribe>} */ (
          /** @type {unknown} */ (subscribe.mock.calls[0])
        );
      disconnect();
    }

    expect(button().disabled).toBe(false);
    expect(document.querySelector('.toast')?.textContent).toContain(notice);
    view.destroy();
  });

  test('discards refresh results after leaving the Worker tab', async () => {
    const subscribe = vi.fn(() => vi.fn());
    const send = vi.fn().mockImplementation(async (_type, { request_id }) => ({
      request_id,
      root_dir: '/workspace',
      cleared: 0,
      total: 1
    }));
    const { mount, view } = mountView(send, queueOf(), subscribe);
    click(mount.querySelector('.worker-plan__rejudge'));
    await flush();
    const [deliver] =
      /** @type {Parameters<import('./placement-refresh.js').PlacementRefreshSubscribe>} */ (
        /** @type {unknown} */ (subscribe.mock.calls[0])
      );

    view.pause();
    view.load();
    deliver({
      request_id: send.mock.calls[0][1].request_id,
      root_dir: '/workspace',
      total: 1,
      done: 1,
      failed: 0,
      changed: 0
    });

    expect(
      mount.querySelector('.worker-plan__rejudge')?.textContent.trim()
    ).toBe('판정 새로고침');
    expect(document.querySelector('.toast')).toBeNull();
    view.destroy();
  });

  test('shows foundation-only progress in the mobile waiting header before receipt', async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }));
    const subscribe = vi.fn(() => vi.fn());
    /** @type {((reply: unknown) => void)|undefined} */
    let accept;
    const receipt = new Promise((resolve) => {
      accept = resolve;
    });
    const send = vi.fn(() => receipt);
    const { mount, view } = mountView(
      send,
      queueOf({
        placement_progress: { total: 0, done: 0 }
      }),
      subscribe
    );
    const button = () =>
      /** @type {HTMLButtonElement} */ (
        mount.querySelector(
          '.worker-lanes--mobile .worker-plan-controls .worker-plan__rejudge'
        )
      );

    try {
      click(button());
      expect(button().textContent.trim()).toBe('판정 요청 중…');
      const [deliver] =
        /** @type {Parameters<import('./placement-refresh.js').PlacementRefreshSubscribe>} */ (
          /** @type {unknown} */ (subscribe.mock.calls[0])
        );
      const [, payload] = /** @type {[string, {request_id: string}]} */ (
        /** @type {unknown} */ (send.mock.calls[0])
      );
      deliver({
        ...payload,
        root_dir: '/workspace',
        total: 2,
        done: 1,
        failed: 0,
        changed: 0
      });
      expect(button().textContent.trim()).toBe('판정 중 1/2');
      expect(mount.querySelector('.worker-plan__progress')).toBeNull();
      deliver({
        ...payload,
        root_dir: '/workspace',
        total: 2,
        done: 2,
        failed: 0,
        changed: 0
      });
      accept?.({
        ...payload,
        root_dir: '/workspace',
        cleared: 0,
        total: 2
      });
      await flush();

      expect(button().disabled).toBe(false);
    } finally {
      view.destroy();
      vi.unstubAllGlobals();
    }
  });
});

test('folds only concurrent and uncovered partners together on a preview card', () => {
  const queue = queueOf();
  const [placement] = computePlacement({
    queue,
    relations: queue.placement_relations,
    display_order: ['RD-1'],
    chosen: ['RD-1']
  }).order;
  placement.warnings = [
    { code: 'concurrent', other: 'S2-1', other_lane: 's2' },
    { code: 'predecessor_parallel', other: 'RD-3' },
    { code: 'uncovered', other: 'P-1', reason: 'predecessor' }
  ];
  const mount = document.createElement('div');

  render(previewCardTemplate(placement, '', { busy: false }), mount);

  const card = previewCard(mount, 'RD-1');
  expect(
    card.querySelector(':scope > div.worker-plan__warn')?.textContent
  ).toContain('RD-3');
  expect(card.querySelectorAll('details')).toHaveLength(1);
  const details = card.querySelector('details');
  expect(details?.open).toBe(false);
  const summary = details?.querySelector('summary');
  expect(summary?.textContent).toContain('동시 실행 주의');
  summary?.click();
  expect(details?.open).toBe(true);
  expect(details?.textContent).toContain('S2-1(직렬 2)');
  expect(details?.textContent).toContain('P-1(병렬)');
  expect(details?.textContent).toContain('선행이라 옮기지 않음');
  expect(card.querySelector('.worker-plan__include:checked')).not.toBeNull();
});

test('keeps replan applicable with warnings on the affected preview cards', () => {
  const { mount } = mountView(
    vi.fn(),
    queueOf({
      serial_lanes: [],
      lane_states: {},
      pr_wait: [{ bead_id: 'R', added_at: 1 }],
      placement_waiting_status: { 'P-1': { state: 'ready' } },
      placement_relations: Object.fromEntries([
        rel('P-1', 'R', 'conflict'),
        rel('RD-1', 'R', 'conflict')
      ])
    })
  );

  click(mount.querySelector('.worker-plan__replan'));

  const section = mount.querySelector('.worker-plan');
  for (const id of ['P-1', 'RD-1']) {
    expect(
      previewCard(mount, id).querySelector('.worker-plan__warn')?.textContent
    ).toContain('R');
  }
  expect(
    section?.querySelector('button.worker-plan__apply:enabled')
  ).not.toBeNull();
});

describe('a lone candidate without a counterpart (UI-gmww)', () => {
  /**
   * An empty queue and lanes with one candidate the server could not compare.
   *
   * @returns {any}
   */
  function loneQueue() {
    return queueOf({
      queue: [],
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] }
      ],
      lane_states: {},
      placement_status: { 'RD-1': { state: 'no_counterpart' } },
      placement_relations: {}
    });
  }

  test('enables [추천 배치] with the parallel waiting-end title', () => {
    const { mount } = mountView(vi.fn(), loneQueue());

    const button = recommendButton(mount, 'RD-1');

    expect(button?.disabled).toBe(false);
    expect(button?.title).toBe(
      '비교할 이슈가 없어 병렬 레인 대기 끝 자리를 미리 보입니다'
    );
  });

  test('enables [전체 배치안]', () => {
    const { mount } = mountView(vi.fn(), loneQueue());

    const open = /** @type {HTMLButtonElement|null} */ (
      mount.querySelector('.worker-plan__open')
    );

    expect(open?.disabled).toBe(false);
  });

  test('draws one checked dotted card in the parallel area and no reason box', () => {
    const { mount } = mountView(vi.fn(), loneQueue());

    click(mount.querySelector('.worker-plan__open'));

    const cards = Array.from(mount.querySelectorAll('.worker-card--preview'));
    const box = /** @type {HTMLInputElement|null} */ (
      previewCard(mount, 'RD-1')?.querySelector('.worker-plan__include')
    );
    expect({
      cards: cards.map((card) => card.getAttribute('data-preview-id')),
      parallel: Boolean(cards[0]?.closest('[data-area="parallel"]')),
      checked: box?.checked,
      lines: previewCard(mount, 'RD-1')?.querySelectorAll('.worker-plan__line')
        .length,
      rows: mount.querySelectorAll('.worker-plan__row').length
    }).toEqual({
      cards: ['RD-1'],
      parallel: true,
      checked: true,
      lines: 0,
      rows: 0
    });
  });

  test('sends the candidate to the parallel waiting end on [전체 적용]', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      queue: { ...loneQueue(), revision: 6, placement_status: {} }
    });
    const { mount } = mountView(transport, loneQueue());
    click(mount.querySelector('.worker-plan__open'));

    click(mount.querySelector('.worker-plan__apply'));
    await flush();

    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-place',
        {
          bead_id: 'RD-1',
          lane: 'parallel',
          index: 0,
          expected_revision: 5,
          append_preview: expect.objectContaining({ chosen: ['RD-1'] })
        }
      ]
    ]);
  });
});

describe('recommendation box', () => {
  test('opens a box with the position line on tap without sending', () => {
    const transport = vi.fn();
    const { mount } = mountView(transport);

    click(recommendButton(mount, 'RD-1'));

    expect(
      mount.querySelector('.worker-recommend__pos')?.textContent?.trim()
    ).toBe('직렬 2 · #3 — S2-2 뒤');
    expect(transport).not.toHaveBeenCalled();
  });

  test('closes the box with ✕', () => {
    const { mount } = mountView(vi.fn());
    click(recommendButton(mount, 'RD-1'));

    click(mount.querySelector('.worker-recommend__close'));

    expect(mount.querySelector('.worker-recommend')).toBeNull();
  });

  test('closes the box with Esc', () => {
    const { mount } = mountView(vi.fn());
    click(recommendButton(mount, 'RD-1'));

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(mount.querySelector('.worker-recommend')).toBeNull();
  });

  test('closes the box when the same button is pressed again', () => {
    const { mount } = mountView(vi.fn());
    click(recommendButton(mount, 'RD-1'));

    click(recommendButton(mount, 'RD-1'));

    expect(mount.querySelector('.worker-recommend')).toBeNull();
  });

  test('keeps only one box open at a time', () => {
    const { mount } = mountView(vi.fn());
    click(recommendButton(mount, 'RD-1'));

    click(recommendButton(mount, 'RD-3'));

    expect(
      Array.from(mount.querySelectorAll('.worker-recommend')).map((box) =>
        box.getAttribute('data-bead-id')
      )
    ).toEqual(['RD-3']);
  });

  test('draws the dotted card in the waiting lane at its final place', () => {
    const { mount } = mountView(vi.fn());

    click(recommendButton(mount, 'RD-1'));

    const rows = Array.from(
      /** @type {HTMLElement} */ (
        mount.querySelector('#worker-pane-lane-s2 .worker-wait__rows')
      ).children
    ).map(
      (row) =>
        row.getAttribute('data-preview-id') ||
        row.getAttribute('data-bead-id') ||
        ''
    );
    expect(rows).toEqual(['S2-1', 'S2-2', 'RD-1']);
  });

  test('recomputes the box on a new snapshot', () => {
    const { mount, queueStore } = mountView(vi.fn());
    click(recommendButton(mount, 'RD-1'));

    queueStore.set(
      queueOf({
        revision: 6,
        serial_lanes: [
          { id: 's1', entries: [{ bead_id: 'S2-1', added_at: 1 }] },
          { id: 's2', entries: [{ bead_id: 'S2-2', added_at: 2 }] }
        ]
      })
    );

    expect(
      mount.querySelector('.worker-recommend__pos')?.textContent?.trim()
    ).toBe('직렬 1 · #2 — S2-1 뒤');
  });

  test('leaves the [↴ 대기로] lane menu as it was', () => {
    const transport = vi.fn();
    const { mount } = mountView(transport);

    click(
      mount.querySelector(
        '.worker-card[data-bead-id="RD-1"] .worker-card__place'
      )
    );

    expect(
      Array.from(
        mount.querySelectorAll(
          '.worker-card[data-bead-id="RD-1"] .worker-card__place-lane'
        )
      ).map((choice) => choice.textContent?.replace(/\s+/g, ' ').trim())
    ).toEqual(['병렬 1', '직렬 1 1', '직렬 2 2']);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('[적용]', () => {
  test('sends the preview revision, lane and index', async () => {
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: true, conflict: false, queue: queueOf() });
    const { mount } = mountView(transport);
    click(recommendButton(mount, 'RD-1'));

    click(mount.querySelector('.worker-recommend__apply'));
    await flush();

    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-place',
        {
          bead_id: 'RD-1',
          lane: 's2',
          index: 2,
          expected_revision: 5,
          append_preview: { chosen: ['RD-1'], display_order: ['RD-1', 'RD-3'] }
        }
      ]
    ]);
  });

  test('resends once with the new revision when the place survives a conflict', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: false,
        conflict: true,
        queue: queueOf({ revision: 8, queue: [] })
      })
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: queueOf({ revision: 9 })
      });
    const { mount } = mountView(transport);
    click(recommendButton(mount, 'RD-1'));

    click(mount.querySelector('.worker-recommend__apply'));
    await flush();

    expect(transport.mock.calls.map((call) => call[1])).toEqual([
      {
        bead_id: 'RD-1',
        lane: 's2',
        index: 2,
        expected_revision: 5,
        append_preview: { chosen: ['RD-1'], display_order: ['RD-1', 'RD-3'] }
      },
      {
        bead_id: 'RD-1',
        lane: 's2',
        index: 2,
        expected_revision: 8,
        append_preview: { chosen: ['RD-1'], display_order: ['RD-1', 'RD-3'] }
      }
    ]);
  });

  test('places at the recomputed seat and says so when the place moved', async () => {
    const moved = queueOf({
      revision: 8,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'S1-1', added_at: 1 }] },
        {
          id: 's2',
          entries: [
            { bead_id: 'S2-1', added_at: 1 },
            { bead_id: 'S2-2', added_at: 2 },
            { bead_id: 'S2-3', added_at: 3 }
          ]
        }
      ]
    });
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: false, conflict: true, queue: moved })
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: moved });
    const { mount } = mountView(transport);
    click(recommendButton(mount, 'RD-1'));

    click(mount.querySelector('.worker-recommend__apply'));
    await flush();

    expect(transport.mock.calls[1][1]).toMatchObject({
      bead_id: 'RD-1',
      lane: 's2',
      index: 3,
      expected_revision: 8
    });
    expect(document.querySelector('.toast')?.textContent).toContain(
      '자리 바뀌어 넣음: RD-1 → 직렬 2'
    );
  });

  test('keeps a refused recommendation open with the candidate and reason', async () => {
    const transport = vi
      .fn()
      .mockResolvedValue({ applied: false, admission_reason: 'blocked' });
    const { mount } = mountView(transport);
    click(recommendButton(mount, 'RD-1'));

    click(mount.querySelector('.worker-recommend__apply'));
    await flush();

    expect(
      mount.querySelector('.worker-recommend__notice')?.textContent?.trim()
    ).toBe('RD-1 못 넣음: blocked');
  });

  test('distinguishes exhausted conflicts from a changed place', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: false,
      conflict: true,
      queue: queueOf({ revision: 8 })
    });
    const { mount } = mountView(transport);
    click(recommendButton(mount, 'RD-1'));

    click(mount.querySelector('.worker-recommend__apply'));
    await flush();

    expect(transport).toHaveBeenCalledTimes(6);
    expect(
      mount.querySelector('.worker-recommend__notice')?.textContent?.trim()
    ).toBe('큐가 계속 바뀌어 멈췄습니다');
  });
});

describe('전체 배치안', () => {
  test('starts every ready row checked, a row with a warning included', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_relations: Object.fromEntries([
          rel('RD-1', 'S2-1', 'x_first'),
          rel('RD-1', 'RD-3', 'independent'),
          rel('RD-3', 'P-1', 'conflict')
        ])
      })
    );

    click(mount.querySelector('.worker-plan__open'));

    expect(
      Array.from(mount.querySelectorAll('.worker-plan__include')).map((box) => [
        box.getAttribute('data-bead-id'),
        /** @type {HTMLInputElement} */ (box).checked
      ])
    ).toEqual([
      ['RD-1', true],
      ['RD-3', true]
    ]);
  });

  test('keeps a candidate waiting for judgment out of the slots', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_status: {
          'RD-1': { state: 'ready', done: 1, total: 1 },
          'RD-3': { state: 'pending', reason: 'judging', done: 0, total: 1 }
        }
      })
    );

    click(mount.querySelector('.worker-plan__open'));

    expect(mount.querySelector('[data-preview-id="RD-3"]')).toBeNull();
  });

  test('recomputes the plan when a checkbox changes', () => {
    const { mount } = mountView(vi.fn());
    click(mount.querySelector('.worker-plan__open'));
    const box = /** @type {HTMLInputElement} */ (
      mount.querySelector('.worker-plan__include[data-bead-id="RD-3"]')
    );

    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));

    expect(
      mount.querySelector('.worker-plan__apply')?.textContent?.trim()
    ).toBe('전체 적용 (1)');
    expect(
      mount.querySelectorAll(
        '.worker-card--preview:not(.worker-card--reference)'
      )
    ).toHaveLength(1);
  });

  test('continues checked rows after repeated conflicts keep the place unchanged', async () => {
    const after_first = queueOf({
      revision: 6,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'S1-1', added_at: 1 }] },
        {
          id: 's2',
          entries: [
            { bead_id: 'S2-1', added_at: 1 },
            { bead_id: 'S2-2', added_at: 2 },
            { bead_id: 'RD-1', added_at: 3 }
          ]
        }
      ],
      placement_status: { 'RD-3': { state: 'ready', done: 2, total: 2 } }
    });
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: after_first
      })
      .mockResolvedValueOnce({
        conflict: true,
        queue: { ...after_first, revision: 7 }
      })
      .mockResolvedValueOnce({
        conflict: true,
        queue: { ...after_first, revision: 8 }
      })
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: queueOf({ revision: 9, placement_status: {} })
      });
    const { mount } = mountView(transport);
    click(mount.querySelector('.worker-plan__open'));

    click(mount.querySelector('.worker-plan__apply'));
    await flush();

    expect(transport.mock.calls.map((call) => call[1])).toMatchObject([
      {
        bead_id: 'RD-1',
        lane: 's2',
        index: 2,
        expected_revision: 5,
        append_preview: { chosen: ['RD-1', 'RD-3'] }
      },
      {
        bead_id: 'RD-3',
        lane: 'parallel',
        index: 1,
        expected_revision: 6,
        append_preview: { chosen: ['RD-3'] }
      },
      {
        bead_id: 'RD-3',
        lane: 'parallel',
        index: 1,
        expected_revision: 7,
        append_preview: { chosen: ['RD-3'] }
      },
      {
        bead_id: 'RD-3',
        lane: 'parallel',
        index: 1,
        expected_revision: 8,
        append_preview: { chosen: ['RD-3'] }
      }
    ]);
  });

  test('reports a skipped candidate alongside the count placed after it', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: false,
        admission_reason: 'blocked',
        queue: queueOf()
      })
      .mockResolvedValueOnce({
        applied: true,
        queue: queueOf({ revision: 6 })
      });
    const { mount } = mountView(transport);
    click(mount.querySelector('.worker-plan__open'));

    click(mount.querySelector('.worker-plan__apply'));
    await flush();

    expect(
      mount.querySelector('.worker-plan__notice')?.textContent?.trim()
    ).toContain('1건 넣음 · RD-1 못 넣음: blocked');
  });

  test('reports the placed count and contention when the next row exhausts retries', async () => {
    const after_first = queueOf({
      revision: 6,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'S1-1', added_at: 1 }] },
        {
          id: 's2',
          entries: [
            { bead_id: 'S2-1', added_at: 1 },
            { bead_id: 'S2-2', added_at: 2 },
            { bead_id: 'RD-1', added_at: 3 }
          ]
        }
      ],
      placement_status: { 'RD-3': { state: 'ready', done: 2, total: 2 } }
    });
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: true, queue: after_first })
      .mockResolvedValue({ conflict: true, queue: after_first });
    const { mount } = mountView(transport);
    click(mount.querySelector('.worker-plan__open'));

    click(mount.querySelector('.worker-plan__apply'));
    await vi.waitFor(() => {
      expect(
        mount.querySelector('.worker-plan__notice')?.textContent?.trim()
      ).toBe('1건 넣음 — RD-3에서 멈춤: 큐가 계속 바뀌어 멈췄습니다');
    });

    expect(transport).toHaveBeenCalledTimes(7);
  });

  test('places the rest at recomputed seats and says which seats changed', async () => {
    const after_first = queueOf({
      revision: 6,
      queue: [
        { bead_id: 'P-1', added_at: 1 },
        { bead_id: 'P-2', added_at: 2 }
      ],
      placement_status: { 'RD-3': { state: 'ready', done: 2, total: 2 } }
    });
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      queue: after_first
    });
    const { mount } = mountView(transport);
    click(mount.querySelector('.worker-plan__open'));

    click(mount.querySelector('.worker-plan__apply'));
    await flush();

    expect(transport).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.toast')?.textContent).toContain(
      '2건을 넣었습니다 · 자리 바뀌어 넣음: RD-3 → 병렬'
    );
  });
});

describe('preview lanes', () => {
  test('draws the dotted cards of a bundle in the single empty serial lane', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        queue: [],
        serial_lane_count: 1,
        serial_lanes: [{ id: 's1', entries: [] }],
        lane_states: {},
        placement_relations: Object.fromEntries([
          rel('RD-1', 'RD-3', 'conflict')
        ])
      })
    );

    click(mount.querySelector('.worker-plan__open'));

    expect(laneOrder(mount, 's1')).toEqual(['RD-1', 'RD-3']);
  });

  test('keeps an empty serial lane with dotted cards from reading as empty', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        queue: [],
        serial_lanes: [
          { id: 's1', entries: [] },
          { id: 's2', entries: [] }
        ],
        lane_states: {},
        placement_relations: Object.fromEntries([
          rel('RD-1', 'RD-3', 'conflict')
        ])
      })
    );

    click(mount.querySelector('.worker-plan__open'));

    const lane = /** @type {HTMLElement} */ (
      mount.querySelector('#worker-pane-lane-s1')
    ).closest('.worker-wait__lane');
    expect(lane?.classList.contains('worker-wait__lane--empty')).toBe(false);
  });

  test('draws a blocks predecessor of a lane member in the parallel area and leaves that lane as it is', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_relations: Object.fromEntries([
          blocks('RD-1', 'S2-1', 'c_first'),
          blocks('RD-1', 'S2-2', 'x_first')
        ])
      })
    );

    click(recommendButton(mount, 'RD-1'));

    expect({
      s2: laneOrder(mount, 's2'),
      parallel: Boolean(
        mount
          .querySelector('[data-preview-id="RD-1"]')
          ?.closest('[data-area="parallel"]')
      )
    }).toEqual({ s2: ['S2-1', 'S2-2'], parallel: true });
  });
});

describe('workspace switch', () => {
  test('adopts an apply reply only for the workspace it was sent to', async () => {
    /** @type {(value: any) => void} */
    let answer = () => {};
    const transport = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    let workspace = '/repo-a';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.setSnapshot({ root_dir: '/repo-a', queue: queueOf() });
    createWorkerView(mount, {
      issueStores: issueStores([readyIssue('RD-1', 1), readyIssue('RD-3', 2)]),
      queueStore,
      transport,
      getWorkspacePath: () => workspace
    });
    click(recommendButton(mount, 'RD-1'));
    click(mount.querySelector('.worker-recommend__apply'));
    workspace = '/repo-b';
    queueStore.setSnapshot({
      root_dir: '/repo-b',
      queue: queueOf({ revision: 2, placement_status: {} })
    });

    answer({
      applied: true,
      conflict: false,
      queue: queueOf({ revision: 99 })
    });
    await flush();

    expect(queueStore.get()?.revision).toBe(2);
  });
});

/**
 * Uncheck one full-plan row the way a reader does.
 *
 * @param {HTMLElement} mount
 * @param {string} id
 */
function uncheck(mount, id) {
  const box = /** @type {HTMLInputElement} */ (
    mount.querySelector(`.worker-plan__include[data-bead-id="${id}"]`)
  );
  box.checked = false;
  box.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('전체 배치안 explanations', () => {
  // P-1 blocks S1-1, so RD-3 leaves it where it is and keeps the warning.
  test('keeps the warning of a row the reader unchecks', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_relations: Object.fromEntries([
          rel('RD-1', 'S2-1', 'x_first'),
          rel('RD-1', 'RD-3', 'independent'),
          rel('RD-3', 'P-1', 'conflict'),
          blocks('P-1', 'S1-1', 'c_first')
        ])
      })
    );
    click(mount.querySelector('.worker-plan__open'));

    uncheck(mount, 'RD-3');

    expect(previewCard(mount, 'RD-3').textContent).toContain('P-1');
  });

  test('counts only checked cards in the placement sequence', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_relations: Object.fromEntries([
          rel('RD-1', 'S2-1', 'x_first'),
          rel('RD-1', 'RD-3', 'independent'),
          rel('RD-3', 'P-1', 'conflict')
        ])
      })
    );
    click(mount.querySelector('.worker-plan__open'));

    uncheck(mount, 'RD-3');

    expect(
      Array.from(
        mount.querySelectorAll(
          '.worker-card--preview:not(.worker-card--reference)'
        )
      ).map((card) => card.getAttribute('data-preview-id'))
    ).toEqual(['RD-1']);
  });
});

describe('full plan include on the dotted cards (UI-golv)', () => {
  /** @param {string} [parent_status] */
  function withdrawnRetryQueue(parent_status = 'retry_wait') {
    const withdrawn = { at: 30, from_status: 'retry_wait' };
    return queueOf({
      attempts: {
        parent: {
          attempt_id: 'parent',
          bead_id: 'RD-1',
          status: parent_status,
          started_at: 10
        },
        retry: {
          attempt_id: 'retry',
          bead_id: 'RD-1',
          status: 'paused',
          cause: 'withdrawn',
          resumed_from: 'parent',
          started_at: 20,
          withdrawn
        }
      },
      withdrawn_beads: { 'RD-1': { attempt_id: 'retry', ...withdrawn } }
    });
  }

  test.each(['retry_wait', 'paused'])(
    'draws a dotted card for a withdrawn child of a %s parent',
    (parent_status) => {
      const { mount } = mountView(vi.fn(), withdrawnRetryQueue(parent_status));

      click(mount.querySelector('.worker-plan__open'));

      expect(previewCard(mount, 'RD-1')).not.toBeNull();
    }
  );

  test('labels the candidate of a withdrawn retry', () => {
    const { mount } = mountView(vi.fn(), withdrawnRetryQueue());

    const chip = mount.querySelector(
      '.worker-card[data-bead-id="RD-1"] [data-chip-key="withdrawn"]'
    );

    expect(chip?.textContent?.trim()).toBe('⏏ 내려옴');
  });

  test('draws no plan table', () => {
    const { mount } = mountView(vi.fn());

    click(mount.querySelector('.worker-plan__open'));

    expect(mount.querySelector('.worker-plan table')).toBeNull();
  });

  test('puts the include checkbox at the left end of the dotted card head, before #N', () => {
    const { mount } = mountView(vi.fn());

    click(mount.querySelector('.worker-plan__open'));

    expect(
      Array.from(
        previewCard(mount, 'RD-1').querySelector('.worker-card__head')
          ?.children || [],
        (child) => child.className
      )
    ).toEqual([
      'worker-plan__include',
      'worker-card__preview-no',
      'worker-card__preview-id',
      'worker-pri'
    ]);
  });

  test('draws every dotted card of the full plan with its box on', () => {
    const { mount } = mountView(vi.fn());

    click(mount.querySelector('.worker-plan__open'));

    expect(
      Array.from(
        mount.querySelectorAll('.worker-card--preview .worker-plan__include'),
        (box) => [
          box.getAttribute('data-bead-id'),
          /** @type {HTMLInputElement} */ (box).checked
        ]
      )
    ).toEqual([
      ['RD-3', true],
      ['RD-1', true]
    ]);
  });

  test('draws no checkbox on the dotted card of a single [추천 배치] preview', () => {
    const { mount } = mountView(vi.fn());

    click(recommendButton(mount, 'RD-1'));

    expect(
      previewCard(mount, 'RD-1').querySelector('.worker-plan__include')
    ).toBeNull();
  });

  test('keeps an unchecked candidate as a reference card in its lane', () => {
    const { mount } = mountView(vi.fn());
    click(mount.querySelector('.worker-plan__open'));

    uncheck(mount, 'RD-1');

    const card = previewCard(mount, 'RD-1');
    expect(card.classList.contains('worker-card--reference')).toBe(true);
    expect(card.querySelector('.worker-card__preview-no')).toBeNull();
    expect(card.querySelector('input')?.checked).toBe(false);
    expect(mount.querySelector('.worker-plan__left')).toBeNull();
  });

  test('includes a reference card when its box is checked again', () => {
    const { mount } = mountView(vi.fn());
    click(mount.querySelector('.worker-plan__open'));
    uncheck(mount, 'RD-1');
    const box = /** @type {HTMLInputElement} */ (
      mount.querySelector('[data-preview-id="RD-1"] .worker-plan__include')
    );

    box.focus();
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));

    expect({
      card: mount.querySelectorAll('[data-preview-id="RD-1"]').length,
      reference: mount.querySelector('.worker-card--reference')
    }).toEqual({ card: 1, reference: null });
    expect(document.activeElement).toBe(
      previewCard(mount, 'RD-1').querySelector('input')
    );
  });

  test('keeps the box of the next dotted card on after the one before it is unchecked', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        queue: [],
        serial_lane_count: 1,
        serial_lanes: [{ id: 's1', entries: [] }],
        lane_states: {},
        placement_relations: Object.fromEntries([
          rel('RD-1', 'RD-3', 'conflict')
        ])
      })
    );
    click(mount.querySelector('.worker-plan__open'));

    uncheck(mount, 'RD-1');

    expect(
      /** @type {HTMLInputElement} */ (
        previewCard(mount, 'RD-3').querySelector('.worker-plan__include')
      ).checked
    ).toBe(true);
  });

  test('names the judgment state on the original candidate card', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_status: {
          'RD-1': { state: 'ready', done: 1, total: 1 },
          'RD-3': { state: 'pending', reason: 'judging' }
        }
      })
    );

    click(mount.querySelector('.worker-plan__open'));

    expect(
      mount
        .querySelector('.worker-card[data-bead-id="RD-3"] .worker-plan__state')
        ?.textContent?.trim()
    ).toBe('판정 전 · jev 판정 중');
  });

  test('names the parallel conflict partner in the candidate slot', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_relations: Object.fromEntries([
          rel('RD-1', 'S2-1', 'x_first'),
          rel('RD-1', 'RD-3', 'independent'),
          rel('RD-3', 'P-1', 'conflict'),
          blocks('P-1', 'S1-1', 'c_first')
        ])
      })
    );

    click(mount.querySelector('.worker-plan__open'));

    expect(
      previewCard(mount, 'RD-3').querySelector('.worker-plan__warn')
        ?.textContent
    ).toContain('P-1');
  });

  test('draws no 빠진 후보 row while every candidate has a dotted card', () => {
    const { mount } = mountView(vi.fn());

    click(mount.querySelector('.worker-plan__open'));

    expect(mount.querySelector('.worker-plan__row')).toBeNull();
  });

  test('preserves the parallel partner when append opens', () => {
    const { mount } = mountView(vi.fn(), partnerQueue());

    click(mount.querySelector('.worker-plan__open'));

    expect(mount.querySelector('[data-preview-id="P-1"]')).toBeNull();
    expect(
      mount.querySelector('[data-area="parallel"] [data-bead-id="P-1"]')
    ).not.toBeNull();
  });
});

/**
 * The dotted card of one Bead in the waiting lanes.
 *
 * @param {HTMLElement} mount
 * @param {string} id
 * @returns {HTMLElement}
 */
function previewCard(mount, id) {
  return /** @type {HTMLElement} */ (
    mount.querySelector(`.worker-card--preview[data-preview-id="${id}"]`)
  );
}

/**
 * RD-3 conflicts with P-1, which waits in the parallel lane; s1 is empty,
 * so the bundle moves P-1 there and puts RD-3 after it.
 *
 * @returns {any}
 */
function partnerQueue() {
  return queueOf({
    serial_lanes: [
      { id: 's1', entries: [] },
      {
        id: 's2',
        entries: [
          { bead_id: 'S2-1', added_at: 1 },
          { bead_id: 'S2-2', added_at: 2 }
        ]
      }
    ],
    lane_states: {},
    bead_titles: { 'P-1': 'P-1 title' },
    placement_relations: Object.fromEntries([
      rel('RD-1', 'S2-1', 'x_first'),
      rel('RD-3', 'P-1', 'conflict')
    ])
  });
}

describe('reason line overlap', () => {
  test('appends the overlap to a jev reason line in the box', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_relations: Object.fromEntries([
          rel('RD-1', 'S2-1', 'x_first'),
          rel('RD-1', 'P-1', 'independent', 0.93, ['tests', 'app/styles.css']),
          rel('RD-1', 'RD-3', 'independent')
        ])
      })
    );

    click(recommendButton(mount, 'RD-1'));

    const box = mount.querySelector('.worker-recommend')?.textContent || '';
    expect(box).toContain(
      'P-1 — 독립 · jev 0.93 (겹침: tests, app/styles.css)'
    );
    expect(box).not.toContain('고정(scope');
  });
});

describe('jev progress bar', () => {
  test('draws the bar and the count while pairs are still judged', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({ placement_progress: { done: 34, total: 130 } })
    );

    const bar = /** @type {HTMLElement} */ (
      mount.querySelector('.worker-plan__progress')
    );

    expect(bar.textContent?.trim()).toBe('jev 판정 34/130');
    expect(bar.getAttribute('style')).toContain('--progress: 26%');
  });

  test('draws no bar once every pair is settled', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({ placement_progress: { done: 130, total: 130 } })
    );

    const bar = mount.querySelector('.worker-plan__progress');

    expect(bar).toBeNull();
  });
});

/**
 * A fixed same-file conflict between two beads.
 *
 * @param {string} x
 * @param {string} y
 * @param {string[]} files
 * @returns {[string, any]}
 */
function sameFile(x, y, files) {
  const [a, b] = x < y ? [x, y] : [y, x];
  return [
    placementPairKey(a, b),
    {
      a,
      b,
      relation: 'conflict',
      source: 'fixed',
      basis: 'file',
      overlap: files,
      confidence: null,
      jev_choice: null,
      judged_at: null
    }
  ];
}

/**
 * The place sentence of one candidate's recommendation box.
 *
 * @param {HTMLElement} mount
 * @param {string} id
 * @returns {string}
 */
function boxPosition(mount, id) {
  click(recommendButton(mount, id));
  return (
    mount.querySelector('.worker-recommend__pos')?.textContent || ''
  ).trim();
}

/**
 * The text of the open recommendation box of one candidate.
 *
 * @param {HTMLElement} mount
 * @param {string} id
 * @returns {string}
 */
function boxText(mount, id) {
  click(recommendButton(mount, id));
  return mount.querySelector('.worker-recommend')?.textContent || '';
}

describe('position and reason wording (UI-lsr4 §3.4)', () => {
  test('shows only the order on a parallel row', () => {
    const { mount } = mountView(vi.fn());

    const shown = [boxPosition(mount, 'RD-3'), boxPosition(mount, 'RD-1')];

    expect(shown).toEqual(['병렬 · 대기 #2', '직렬 2 · #3 — S2-2 뒤']);
  });

  test('names the same file on a fixed reason line', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_status: {
          'RD-1': { state: 'fixed_only' },
          'RD-3': { state: 'fixed_only' }
        },
        placement_relations: Object.fromEntries([
          sameFile('RD-1', 'S1-1', ['a.js', 'b.js'])
        ])
      })
    );

    const text = boxText(mount, 'RD-1');

    expect(text).toContain('S1-1 — 부딪힘 · 고정(같은 파일: a.js, b.js)');
  });

  test('names the missed threshold on an overlap-guard reason line', () => {
    const [key, wire] = rel('RD-1', 'S1-1', 'independent', 0.85, ['tests']);
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        placement_relations: {
          [key]: { ...wire, relation: 'conflict', overlap_guard: true }
        },
        placement_strategy: 'conservative'
      })
    );

    const text = boxText(mount, 'RD-1');

    expect(text).toContain('S1-1 — 부딪힘 · jev 독립 0.85 < 0.9 (겹침: tests)');
  });

  test('recommends two fixed-only same-file candidates into one serial lane in one bundle send', async () => {
    const queue = queueOf({
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [{ bead_id: 'S2-1', added_at: 1 }] }
      ],
      lane_states: {},
      placement_status: {
        'RD-1': { state: 'fixed_only' },
        'RD-3': { state: 'fixed_only' }
      },
      placement_relations: Object.fromEntries([
        sameFile('RD-1', 'RD-3', ['a.js'])
      ])
    });
    const after_first = {
      ...queue,
      revision: 6,
      serial_lanes: [
        { id: 's1', entries: [{ bead_id: 'RD-1', added_at: 2 }] },
        queue.serial_lanes[1]
      ],
      placement_status: { 'RD-3': { state: 'fixed_only' } }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: after_first
      })
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: queueOf({ revision: 7, placement_status: {} })
      });
    const { mount } = mountView(transport, queue);
    click(mount.querySelector('.worker-plan__open'));

    click(mount.querySelector('.worker-plan__apply'));
    await flush();

    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-place-bundle',
        {
          lane: 's1',
          binds: [],
          steps: [
            { bead_id: 'RD-1', index: 0 },
            { bead_id: 'RD-3', index: 1 }
          ],
          expected_revision: 5,
          append_preview: expect.objectContaining({ chosen: ['RD-1', 'RD-3'] })
        }
      ]
    ]);
  });
});

describe('single recommendation of a same-file pair (UI-lsr4 gate-r1)', () => {
  test('shows a serial lane in the box for a fixed-only same-file candidate', () => {
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        serial_lanes: [
          { id: 's1', entries: [] },
          { id: 's2', entries: [{ bead_id: 'S2-1', added_at: 1 }] }
        ],
        lane_states: {},
        placement_status: {
          'RD-1': { state: 'fixed_only' },
          'RD-3': { state: 'fixed_only' }
        },
        placement_relations: Object.fromEntries([
          sameFile('RD-1', 'RD-3', ['a.js'])
        ])
      })
    );

    click(recommendButton(mount, 'RD-1'));

    expect(
      mount.querySelector('.worker-recommend__pos')?.textContent?.trim()
    ).toBe('직렬 1 · #1 — 맨 앞');
  });
});

describe('new serial lane (UI-lsr4 §3.3)', () => {
  /**
   * Two candidates in conflict while both configured lanes are held.
   *
   * @returns {any}
   */
  function busyQueue() {
    return queueOf({
      queue: [],
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] }
      ],
      lane_states: {
        s1: { occupied_by: ['R-1'], order: [], corrections: [], cycle: false },
        s2: { occupied_by: ['R-2'], order: [], corrections: [], cycle: false }
      },
      placement_relations: Object.fromEntries([rel('RD-1', 'RD-3', 'conflict')])
    });
  }

  test('names the growth under the full plan', () => {
    const { mount } = mountView(vi.fn(), busyQueue());

    click(mount.querySelector('.worker-plan__open'));

    expect(
      mount.querySelector('.worker-plan__growth')?.textContent?.trim()
    ).toBe('적용하면 직렬 레인을 2개에서 3개로 늘립니다');
  });

  test('draws new-lane slots for both candidates', () => {
    const { mount } = mountView(vi.fn(), busyQueue());

    click(mount.querySelector('.worker-plan__open'));

    const card = previewCard(mount, 'RD-1');
    expect(
      card
        .closest('.worker-pane')
        ?.querySelector('.worker-pane__title')
        ?.textContent?.trim()
    ).toBe('직렬 3');
    expect(mount.querySelectorAll('.worker-card--preview')).toHaveLength(2);
  });

  test('lists the new-lane candidates in apply order when display order differs', () => {
    const [key, relation] = rel('RD-1', 'RD-3', 'conflict');
    const { mount } = mountView(vi.fn(), {
      ...busyQueue(),
      placement_relations: {
        [key]: { ...relation, prefer: 'b', prefer_confidence: 0.9 }
      }
    });

    click(mount.querySelector('.worker-plan__open'));

    expect(
      Array.from(mount.querySelectorAll('.worker-card--preview'), (row) => [
        row.getAttribute('data-preview-id'),
        row.querySelector('.worker-card__preview-no')?.textContent?.trim()
      ])
    ).toEqual([
      ['RD-3', '#1'],
      ['RD-1', '#2']
    ]);
  });

  test('retains an empty new lane for reference cards without requesting growth', () => {
    const send = vi.fn();
    const { mount } = mountView(send, busyQueue());

    click(mount.querySelector('.worker-plan__open'));
    uncheck(mount, 'RD-1');
    uncheck(mount, 'RD-3');

    expect(
      Array.from(mount.querySelectorAll('.worker-card--reference'), (row) => [
        row.getAttribute('data-preview-id'),
        /** @type {HTMLInputElement} */ (
          row.querySelector('.worker-plan__include')
        ).checked
      ])
    ).toEqual([
      ['RD-1', false],
      ['RD-3', false]
    ]);
    expect(mount.querySelector('.worker-plan__growth')).toBeNull();
    expect(mount.querySelector('.worker-plan__apply:disabled')).not.toBeNull();
    expect(send.mock.calls).toEqual([]);
  });

  test('grows the lanes before [전체 적용] puts a bundle in a new lane', async () => {
    const grown = {
      ...busyQueue(),
      revision: 6,
      serial_lane_count: 3,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] },
        { id: 's3', entries: [] }
      ]
    };
    const after_first = {
      ...grown,
      revision: 7,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] },
        { id: 's3', entries: [{ bead_id: 'RD-1', added_at: 3 }] }
      ],
      placement_status: { 'RD-3': { state: 'ready', done: 1, total: 1 } }
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: grown })
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: after_first
      })
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: { ...after_first, revision: 8, placement_status: {} }
      });
    const { mount } = mountView(transport, busyQueue());
    click(mount.querySelector('.worker-plan__open'));

    click(mount.querySelector('.worker-plan__apply'));
    await flush();

    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-set-serial-lane-count',
        { count: 3, expected_revision: 5 }
      ],
      [
        'worker-queue-place-bundle',
        {
          lane: 's3',
          binds: [],
          steps: [
            { bead_id: 'RD-1', index: 0 },
            { bead_id: 'RD-3', index: 1 }
          ],
          expected_revision: 6,
          append_preview: expect.objectContaining({ chosen: ['RD-1', 'RD-3'] })
        }
      ]
    ]);
  });

  test('grows the lanes before a single [적용] into a new lane', async () => {
    const queue = {
      ...busyQueue(),
      placement_status: {
        'RD-1': { state: 'fixed_only' },
        'RD-3': { state: 'fixed_only' }
      },
      placement_relations: Object.fromEntries([
        sameFile('RD-1', 'RD-3', ['a.js'])
      ])
    };
    const grown = {
      ...queue,
      revision: 6,
      serial_lane_count: 3,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] },
        { id: 's3', entries: [] }
      ]
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ applied: true, conflict: false, queue: grown })
      .mockResolvedValueOnce({
        applied: true,
        conflict: false,
        queue: { ...grown, revision: 7 }
      });
    const { mount } = mountView(transport, queue);
    click(recommendButton(mount, 'RD-1'));
    const shown = mount
      .querySelector('.worker-recommend__pos')
      ?.textContent?.trim();

    click(mount.querySelector('.worker-recommend__apply'));
    await flush();

    expect(shown).toBe('직렬 3(새 레인) · #1 — 맨 앞');
    expect(transport.mock.calls).toEqual([
      [
        'worker-queue-set-serial-lane-count',
        { count: 3, expected_revision: 5 }
      ],
      [
        'worker-queue-place',
        {
          bead_id: 'RD-1',
          lane: 's3',
          index: 0,
          expected_revision: 6,
          append_preview: { chosen: ['RD-1'], display_order: ['RD-1', 'RD-3'] }
        }
      ]
    ]);
  });
});

test('offers a warned single seat and retries only that candidate beside a parallel occupant', async () => {
  const queue = {
    ...partnerQueue(),
    queue: [],
    pr_wait: [{ bead_id: 'P-1', added_at: 1 }],
    placement_strategy: 'aggressive'
  };
  const transport = vi
    .fn()
    .mockResolvedValueOnce({ conflict: true, queue: { ...queue, revision: 6 } })
    .mockResolvedValueOnce({ applied: true, queue: { ...queue, revision: 7 } });
  const { mount } = mountView(transport, queue);

  click(recommendButton(mount, 'RD-3'));

  expect(transport).not.toHaveBeenCalled();
  expect(mount.querySelector('.worker-recommend__pos')?.textContent).toContain(
    '직렬 1'
  );
  expect(mount.querySelector('.worker-recommend__warn')?.textContent).toContain(
    'P-1(병렬)과 동시에 돌 수 있음'
  );
  click(mount.querySelector('.worker-recommend__apply'));
  await flush();

  expect(transport.mock.calls).toEqual(
    [5, 6].map((expected_revision) => [
      'worker-queue-place',
      {
        bead_id: 'RD-3',
        lane: 's1',
        index: 0,
        expected_revision,
        append_preview: {
          chosen: ['RD-3'],
          display_order: ['RD-1', 'RD-3'],
          placement_strategy: 'aggressive'
        }
      }
    ])
  );
});

describe('dotted card chips (UI-05qw)', () => {
  test('shows the candidate route chip and priority on a dotted card', () => {
    const { mount } = mountView(vi.fn());

    click(mount.querySelector('.worker-plan__open'));

    const card = mount.querySelector('[data-preview-id="RD-1"]');
    expect([
      card?.querySelector('.ctl-chip--route')?.textContent?.trim(),
      card?.querySelector('.worker-pri')?.textContent?.trim()
    ]).toEqual(['spec_backed', 'P1']);
  });

  test('tints a checked dotted card with its route ground', () => {
    const { mount } = mountView(vi.fn());

    click(mount.querySelector('.worker-plan__open'));

    expect(
      mount.querySelector(
        '[data-preview-id="RD-1"].worker-card--route-bg[data-route="spec_backed"]'
      )
    ).not.toBeNull();
  });

  test('keeps the reference card ground untinted', () => {
    const { mount } = mountView(vi.fn());
    click(mount.querySelector('.worker-plan__replan'));

    uncheck(mount, 'RD-1');

    expect(
      mount
        .querySelector('[data-preview-id="RD-1"].worker-card--reference')
        ?.classList.contains('worker-card--route-bg')
    ).toBe(false);
  });

  test('leaves only the source outside the inert preview attributes', () => {
    const ready = [
      { ...readyIssue('RD-1', 1), labels: ['frontend'] },
      readyIssue('RD-3', 2)
    ];
    const { mount } = mountView(
      vi.fn(),
      queueOf({
        bead_origins: {
          'RD-1': {
            kind: 'followup',
            source_id: 'RD-9',
            source_root_dir: '/repo'
          }
        }
      }),
      undefined,
      ready
    );

    click(mount.querySelector('.worker-plan__open'));

    const chip = mount.querySelector(
      '[data-preview-id="RD-1"] button[data-bead-origin]'
    );
    expect(chip?.textContent?.trim()).toBe('↩ 후속 RD-9');
    expect(chip?.closest('[inert]')).toBeNull();
    expect(
      mount
        .querySelector('[data-preview-id="RD-1"] .worker-card__preview-attrs')
        ?.hasAttribute('inert')
    ).toBe(true);
  });
});
