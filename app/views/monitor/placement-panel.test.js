import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { placementPairKey } from '../../../server/placement/wire.js';
import { createMonitorView } from './index.js';

const NOW = 1_700_000_000_000;
const WS_A = '/tmp/example/repo-a';
const WS_B = '/tmp/example/repo-b';
const WS_C = '/tmp/example/repo-c';

/** @type {Array<ReturnType<typeof createMonitorView>>} */
const active_views = [];

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  while (active_views.length > 0) {
    active_views.pop()?.clear();
  }
});

/**
 * A jev relation as the wire carries it.
 *
 * @param {string} c
 * @param {string} x
 * @param {string} relation
 * @returns {[string, any]}
 */
function rel(c, x, relation) {
  const [a, b] = c < x ? [c, x] : [x, c];
  return [
    placementPairKey(a, b),
    {
      a,
      b,
      relation,
      source: 'jev',
      confidence: 0.9,
      jev_choice: relation,
      judged_at: NOW - 60_000
    }
  ];
}

/**
 * One repository's queue: `<p>-P` waits in the parallel lane and `<p>-1` is a
 * ready candidate independent of it, so its place is `병렬 · 대기 #2`.
 *
 * @param {string} p
 * @param {Record<string, any>} [over]
 * @returns {Record<string, any>}
 */
function repoQueue(p, over = {}) {
  return {
    revision: 5,
    queue: [{ bead_id: `${p}-P`, added_at: 1 }],
    serial_lane_count: 1,
    serial_lanes: [{ id: 's1', entries: [] }],
    lane_states: {},
    attempts: {},
    done: [],
    pr_wait: [],
    placement_status: { [`${p}-1`]: { state: 'ready', done: 1, total: 1 } },
    placement_relations: Object.fromEntries([
      rel(`${p}-1`, `${p}-P`, 'independent')
    ]),
    ...over
  };
}

/**
 * A pipeline entry for one repository.
 *
 * @param {string} p
 * @param {string} name
 * @param {string} root_dir
 * @param {Record<string, any>} [over]
 * @returns {Record<string, any>}
 */
function repo(p, name, root_dir, over = {}) {
  const queue = repoQueue(p, over);
  return {
    root_dir,
    name,
    pr_observations: {},
    bead_titles: {},
    runnable: Object.keys(queue.placement_status).map((bead_id) => ({
      bead_id,
      title: `${bead_id} 제목`,
      blocked_by: []
    })),
    ...queue
  };
}

/**
 * @param {string} root_dir
 * @param {string} name
 * @returns {Record<string, any>}
 */
function state(root_dir, name) {
  return {
    root_dir,
    name,
    auto_advance: false,
    auto_merge: false,
    slots: 1,
    revision: 1,
    issue_prefix: name
  };
}

/**
 * @param {any[]} workspaces
 * @param {(type: string, payload: any) => Promise<any>} [transport]
 * @param {import('../worker/placement-refresh.js').PlacementRefreshSubscribe} [subscribePlacementRefresh]
 * @param {any[]} [empty_states]
 */
function setup(
  workspaces,
  transport,
  subscribePlacementRefresh,
  empty_states = []
) {
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const pipelineStore = {
    get: () => workspaces,
    getWorkspacesState: () => [
      ...workspaces.map((entry) => state(entry.root_dir, entry.name)),
      ...empty_states
    ],
    crossLanes: () => null,
    subscribe: () => () => {}
  };
  const send = vi.fn(
    async (/** @type {string} */ type, /** @type {any} */ payload) =>
      transport ? await transport(type, payload) : null
  );
  const view = createMonitorView(mount, {
    gotoIssue: vi.fn(),
    transport: send,
    subscribePlacementRefresh,
    router: { gotoView: vi.fn() },
    pipelineStore: /** @type {any} */ (pipelineStore),
    getWorkspacePath: () => WS_A,
    switchWorkspace: vi.fn(() => Promise.resolve(null)),
    confirm: () => true,
    now: () => NOW
  });
  active_views.push(view);
  view.load();
  return { mount, send, view };
}

/**
 * @param {HTMLElement} mount
 * @param {string} selector
 */
function click(mount, selector) {
  const node = /** @type {HTMLElement} */ (mount.querySelector(selector));
  node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

/**
 * @param {Element|null} node
 * @returns {string}
 */
function text(node) {
  return (node?.textContent || '').replace(/\s+/g, ' ').trim();
}

/** @returns {Promise<void>} */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * One repository's 대기 repo group: its head line, lanes with preview cards
 * and cardless rows (UI-golv).
 *
 * @param {HTMLElement} mount
 * @param {string} root_dir
 * @returns {HTMLElement}
 */
function card(mount, root_dir) {
  return /** @type {HTMLElement} */ (
    mount.querySelector(
      `#monitor-queue .mon2-sec--queue[data-root-dir="${root_dir}"]`
    )
  );
}

/**
 * One repository's line under its repo group header (UI-golv).
 *
 * @param {HTMLElement} mount
 * @param {string} root_dir
 * @returns {HTMLElement}
 */
function head(mount, root_dir) {
  return /** @type {HTMLElement} */ (
    mount.querySelector(`.mon-plan__head[data-root-dir="${root_dir}"]`)
  );
}

/**
 * Turn one include checkbox on or off the way a reader does.
 *
 * @param {Element|null} box
 * @param {boolean} on
 */
function setInclude(box, on) {
  const input = /** @type {HTMLInputElement} */ (box);
  input.checked = on;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/** @returns {string} */
function toastText() {
  return Array.from(document.querySelectorAll('.toast'))
    .map((node) => node.textContent)
    .join('\n');
}

/** @param {string} root */
function recommend(root) {
  return `.mon2-item[data-root-dir="${root}"] .worker-card__recommend`;
}

test('previews and sends a candidate from a repository without judgments', async () => {
  const entry = repo('A', 'repo-a', WS_A, { auto_position: true });
  delete entry.placement_status;
  const { mount, send } = setup([entry], async () => ({
    applied: true,
    queue: { ...entry, revision: 6 }
  }));

  click(mount, recommend(WS_A));
  expect(send).not.toHaveBeenCalled();
  expect(mount.querySelector('.worker-recommend__apply')).not.toBeNull();
  click(mount, '.worker-recommend__apply');
  await flush();

  expect(send).toHaveBeenCalledWith(
    'worker-queue-place',
    expect.objectContaining({
      auto_position: true,
      bead_id: 'A-1',
      root_dir: WS_A
    })
  );
});

test('switches read-only previews by repository even for identical IDs', () => {
  const { mount, send } = setup([
    repo('A', 'repo-a', WS_A),
    repo('A', 'repo-b', WS_B)
  ]);

  click(mount, recommend(WS_A));
  click(mount, recommend(WS_B));

  expect(card(mount, WS_A).querySelector('.worker-card--preview')).toBeNull();
  expect(
    card(mount, WS_B).querySelector('[data-preview-id="A-1"]')
  ).not.toBeNull();
  expect(text(mount.querySelector('.worker-recommend'))).toContain(
    '병렬 · 대기 #2'
  );
  expect(mount.querySelector('.worker-plan__include')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

test('applies a warned seat only in the clicked repository and leaves the next preview intact', async () => {
  const { mount, send } = setup(
    [
      repo('A', 'repo-a', WS_A),
      repo('A', 'repo-b', WS_B, {
        placement_strategy: 'conservative',
        pr_wait: [{ bead_id: 'A-R', added_at: 1 }],
        placement_relations: Object.fromEntries([rel('A-1', 'A-R', 'conflict')])
      })
    ],
    async () => ({
      applied: true,
      queue: repoQueue('A', { revision: 6, placement_status: {} })
    })
  );
  click(mount, recommend(WS_B));

  expect(send).not.toHaveBeenCalled();
  expect(text(mount.querySelector('.worker-recommend__pos'))).toContain(
    '직렬 1'
  );
  expect(text(mount.querySelector('.worker-recommend__warn'))).toContain(
    'A-R(병렬)과 동시에 돌 수 있음'
  );
  click(mount, '.worker-recommend__apply');
  click(mount, '.worker-recommend__apply');
  click(mount, recommend(WS_A));
  await flush();

  expect(send.mock.calls).toEqual([
    [
      'worker-queue-place',
      {
        root_dir: WS_B,
        bead_id: 'A-1',
        expected_revision: 5,
        lane: 's1',
        index: 0,
        append_preview: {
          chosen: ['A-1'],
          display_order: ['A-1'],
          placement_strategy: 'conservative'
        }
      }
    ]
  ]);
  expect(
    card(mount, WS_A).querySelector('[data-preview-id="A-1"]')
  ).not.toBeNull();
});

test('stops a stale retry and offers a warned seat from the newer push', async () => {
  const workspaces = [repo('A', 'repo-a', WS_A)];
  const { mount, send } = setup(workspaces, async () => {
    workspaces[0] = repo('A', 'repo-a', WS_A, {
      revision: 7,
      placement_relations: Object.fromEntries([rel('A-1', 'A-P', 'conflict')])
    });
    return { conflict: true, queue: repoQueue('A', { revision: 6 }) };
  });
  click(mount, recommend(WS_A));

  click(mount, '.worker-recommend__apply');
  await flush();

  expect(send).toHaveBeenCalledTimes(1);
  expect(text(mount.querySelector('.worker-recommend__warn'))).toContain('A-P');
  expect(
    mount.querySelector('.worker-recommend__apply:enabled')
  ).not.toBeNull();
  expect(mount.querySelector('[data-preview-id="A-1"]')).not.toBeNull();
});

test('keeps just one preview open when switching plans and closing the card', () => {
  const { mount, send } = setup([repo('A', 'repo-a', WS_A, { queue: [] })]);
  click(mount, recommend(WS_A));

  click(mount, '.mon-plan__open');

  expect(mount.querySelector('.worker-recommend')).toBeNull();
  expect(mount.querySelector('.worker-plan__include')).not.toBeNull();
  click(mount, recommend(WS_A));
  expect(mount.querySelector('.mon-plan__summary')).toBeNull();
  expect(
    card(mount, WS_A).querySelector('.worker-card--preview')
  ).not.toBeNull();
  click(mount, '.worker-recommend__close');
  expect(mount.querySelector('.worker-card--preview')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

test('ignores a late preview reply after switching from the full plan to a card', async () => {
  const { mount } = setup(
    [repo('A', 'repo-a', WS_A, { placement_foundation: [] })],
    async () => ({ queue: repoQueue('A', { placement_status: {} }) })
  );
  click(mount, '.mon-plan__open');

  click(mount, recommend(WS_A));
  await flush();

  expect(mount.querySelector('.worker-recommend__apply')).not.toBeNull();
});

test('drops a withdrawn recommendation before the first write', async () => {
  const workspace = repo('A', 'repo-a', WS_A);
  const { mount, send } = setup([workspace]);
  click(mount, recommend(WS_A));
  delete workspace.placement_status;
  workspace.revision++;

  click(mount, '.worker-recommend__apply');
  await flush();

  expect(send).not.toHaveBeenCalled();
  expect(mount.querySelector('.worker-recommend')).toBeNull();
  expect(mount.querySelector('.worker-card--preview')).toBeNull();
});

test('offers strategy selection for an empty repository omitted from the pipeline', () => {
  const { mount } = setup([], undefined, undefined, [
    { ...state(WS_A, 'repo-a'), placement_strategy: 'conservative' }
  ]);

  click(mount, '.mon-plan__strategy-open');

  expect(
    card(mount, WS_A).querySelector('.worker-plan__strategy')
  ).toHaveProperty('value', 'conservative');
});

test('saves only the selected empty repository strategy', async () => {
  const empty = {
    placement_strategy: 'aggressive',
    queue: [],
    placement_status: {},
    placement_relations: {}
  };
  const { mount, send } = setup(
    [repo('A', 'repo-a', WS_A, empty), repo('B', 'repo-b', WS_B, empty)],
    async () => ({
      applied: true,
      queue: repoQueue('A', {
        ...empty,
        revision: 6,
        placement_strategy: 'conservative'
      })
    })
  );
  click(mount, '.mon-plan__strategy-open');
  const select = /** @type {HTMLSelectElement} */ (
    card(mount, WS_A).querySelector('.worker-plan__strategy')
  );
  select.value = 'conservative';
  select.dispatchEvent(new Event('change', { bubbles: true }));

  click(mount, '.worker-plan__save-strategy[data-root-dir="' + WS_A + '"]');
  await flush();

  expect(send.mock.calls).toEqual([
    [
      'worker-queue-set-placement-strategy',
      {
        root_dir: WS_A,
        expected_revision: 5,
        placement_strategy: 'conservative'
      }
    ]
  ]);
  expect(
    card(mount, WS_A).querySelector('.worker-plan__strategy')
  ).toHaveProperty('value', 'conservative');
  expect(
    card(mount, WS_B).querySelector('.worker-plan__strategy')
  ).toHaveProperty('value', 'aggressive');
});

describe('monitor strategy commands', () => {
  const empty = {
    placement_strategy: 'aggressive',
    placement_status: {},
    placement_relations: {},
    queue: []
  };
  const save = 'worker-queue-set-placement-strategy';

  /** @param {HTMLElement} mount
   * @param {string} root
   */
  function strategy(mount, root) {
    return /** @type {HTMLSelectElement} */ (
      head(mount, root).querySelector('.worker-plan__strategy')
    );
  }

  /** @param {HTMLElement} mount
   * @param {string} root
   * @param {string} value
   */
  function choose(mount, root, value) {
    const select = strategy(mount, root);
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** @param {HTMLElement} mount
   * @param {string} root
   */
  function result(mount, root) {
    return text(head(mount, root).querySelector('.mon-plan__strategy-result'));
  }

  /** @param {string} root_dir
   * @param {number} expected_revision
   * @param {string} [placement_strategy]
   */
  function write(
    root_dir,
    expected_revision,
    placement_strategy = 'conservative'
  ) {
    return [save, { root_dir, expected_revision, placement_strategy }];
  }

  test('saves a checked idle workspace without creating a placement', async () => {
    const idle = { ...state(WS_A, 'repo-a'), placement_strategy: 'aggressive' };
    const { mount, send } = setup(
      [],
      async () => ({
        applied: true,
        queue: { ...idle, placement_strategy: 'conservative', revision: 2 }
      }),
      undefined,
      [idle]
    );
    click(mount, '.mon-plan__strategy-open');

    expect(mount.querySelector('.mon-plan__target-box:checked')).not.toBeNull();
    expect(
      mount.querySelector('.mon-plan__save-strategy:disabled')
    ).not.toBeNull();
    click(mount, '.mon-plan__conservative');
    setTarget(mount, WS_A, false);
    expect(text(mount.querySelector('.mon-plan__strategy-count'))).toBe(
      '선택 0개 레포 · 변경 0개'
    );
    click(mount, '.mon-plan__save-strategy');
    click(mount, '.mon-plan__apply-all');
    expect(send).not.toHaveBeenCalled();
    setTarget(mount, WS_A, true);
    click(mount, '.mon-plan__save-strategy');
    await flush();

    expect(send.mock.calls).toEqual([write(WS_A, 1)]);
    expect(result(mount, WS_A)).toBe('저장됨');
    expect(text(mount.querySelector('.mon-plan__total'))).toBe(
      '0건 · 0개 레포'
    );
    expect(mount.querySelector('.mon-plan__apply-all:disabled')).not.toBeNull();
  });

  test.each(['open', 'replan'])(
    'recomputes shared-file seats and warnings from the current selection in %s',
    (mode) => {
      const [key, pair] = rel('A-1', 'A-2', 'independent');
      const { mount, send } = setup([
        repo('A', 'repo-a', WS_A, {
          queue: [],
          placement_strategy: 'aggressive',
          placement_status: {
            'A-1': { state: 'ready' },
            'A-2': { state: 'ready' }
          },
          placement_relations: {
            [key]: { ...pair, overlap: ['x.js'], shared_files: ['x.js'] }
          }
        }),
        repo('B', 'repo-b', WS_B, {
          ...empty,
          placement_strategy: 'conservative'
        })
      ]);
      click(mount, '.mon-plan__' + mode);
      const seats = () =>
        Array.from(
          card(mount, WS_A).querySelectorAll('[data-preview-id]'),
          (node) => {
            const lane = node.closest('[data-drop]');
            return (
              lane?.getAttribute('data-lane-id') ||
              lane?.getAttribute('data-drop')
            );
          }
        );

      expect(text(mount.querySelector('.mon-plan__strategy-count'))).toBe(
        '선택 2개 레포 · 변경 0개'
      );
      expect(seats()).toEqual(['parallel', 'parallel']);
      click(mount, '.mon-plan__conservative');
      expect(seats()).toEqual(['s1', 's1']);
      expect(head(mount, WS_A).querySelector('.worker-plan__risk')).toBeNull();
      choose(mount, WS_A, 'aggressive');
      expect(seats()).toEqual(['parallel', 'parallel']);
      expect(
        text(head(mount, WS_A).querySelector('.worker-plan__risk'))
      ).toContain('x.js');
      setInclude(
        card(mount, WS_A).querySelector('[data-preview-id="A-2"] input'),
        false
      );
      click(mount, '.mon-plan__conservative');

      expect(text(mount.querySelector('.mon-plan__total'))).toContain(
        '1건 · 1개 레포'
      );
      expect(
        card(mount, WS_A).querySelector('[data-preview-id="A-2"] input')
      ).toHaveProperty('checked', false);
      expect(send).not.toHaveBeenCalled();
    }
  );

  test('keeps individual exceptions and unchecked drafts across modes without replaying a command', () => {
    const a = repo('A', 'repo-a', WS_A, { placement_strategy: 'aggressive' });
    const b = repo('B', 'repo-b', WS_B, { placement_strategy: 'conservative' });
    const workspaces = [a, b];
    const { mount, send, view } = setup(workspaces);
    click(mount, '.mon-plan__open');
    click(mount, '.mon-plan__conservative');
    choose(mount, WS_B, 'aggressive');
    setTarget(mount, WS_B, false);
    workspaces.push(repo('C', 'repo-c', WS_C, empty));
    view.load();

    click(mount, '.mon-plan__replan');
    expect(
      [WS_A, WS_B, WS_C].map((root) => strategy(mount, root).value)
    ).toEqual(['conservative', 'aggressive', 'aggressive']);
    expect(
      head(mount, WS_B).querySelector('.mon-plan__target-box')
    ).toHaveProperty('checked', false);
    click(mount, '.mon-plan__restore');
    setTarget(mount, WS_B, true);
    expect(strategy(mount, WS_A).value).toBe('aggressive');
    expect(strategy(mount, WS_B).value).toBe('aggressive');
    click(mount, '.mon-plan__restore');
    expect(strategy(mount, WS_B).value).toBe('conservative');
    click(mount, '.mon-plan__aggressive');
    setTarget(mount, WS_A, false);
    click(mount, '.mon-plan__close');
    click(mount, '.mon-plan__open');

    expect(strategy(mount, WS_B).value).toBe('conservative');
    expect(
      mount.querySelectorAll('.mon-plan__target-box:checked')
    ).toHaveLength(3);
    expect(send).not.toHaveBeenCalled();
  });

  test('sends changed roots in visible order including folded and unchecked-candidate groups, then applies only selected seats', async () => {
    const a = repo('A', 'same', WS_A, { placement_strategy: 'conservative' });
    const b = repo('B', 'same', WS_B, {
      placement_strategy: 'aggressive',
      revision: 9
    });
    const c = repo('C', 'idle', WS_C, { ...empty, revision: 7 });
    const d = repo('D', 'unchanged', '/d', {
      ...empty,
      placement_strategy: 'conservative'
    });
    const workspaces = [
      a,
      b,
      c,
      d,
      repo('E', 'excluded', '/e', empty),
      repo('F', 'hidden', '/f', empty)
    ];
    const before = structuredClone(a);
    const { mount, view, send } = setup(workspaces, async (type, payload) => {
      const row = workspaces.find((row) => row.root_dir === payload.root_dir);
      if (payload.root_dir === WS_C) {
        workspaces.push(repo('G', 'new', '/g', empty));
      }
      return {
        applied: true,
        queue: {
          ...row,
          revision: payload.expected_revision + 1,
          placement_strategy:
            payload.placement_strategy || row?.placement_strategy
        }
      };
    });
    click(mount, '.mon-plan__open');
    setInclude(card(mount, WS_B).querySelector('.worker-plan__include'), false);
    click(card(mount, WS_B), '.mon2-sec__toggle');
    click(mount, '.mon-plan__conservative');
    choose(mount, WS_A, 'aggressive');
    setTarget(mount, '/e', false);
    workspaces.pop();
    view.load();

    click(mount, '.mon-plan__save-strategy');
    await flush();

    expect(send.mock.calls).toEqual([
      write(WS_C, 7),
      write(WS_A, 5, 'aggressive'),
      write(WS_B, 9)
    ]);
    expect(result(mount, '/d')).toBe('변경 없음');
    expect(strategy(mount, '/g').value).toBe('aggressive');
    expect(a).toEqual(before);
    expect(
      card(mount, WS_A).querySelector('[data-bead-id="A-P"]')
    ).not.toBeNull();
    expect(head(mount, WS_A).querySelector('.mon-plan__result')).toBeNull();
    click(mount, '.mon-plan__conservative');
    click(mount, '.mon-plan__apply-all');
    await flush();
    expect(send.mock.calls.slice(3)).toEqual([
      [
        'worker-queue-place',
        expect.objectContaining({
          root_dir: WS_A,
          expected_revision: 6,
          append_preview: expect.objectContaining({
            placement_strategy: 'conservative'
          })
        })
      ]
    ]);
    expect(
      head(mount, WS_A).querySelector('.worker-plan__strategy')
    ).toBeNull();
    expect(text(mount.querySelector('.mon-plan__strategy-count'))).toContain(
      '선택 4개 레포'
    );
  });

  test('continues after rejection and retries only the still-selected failure at its newly displayed revision', async () => {
    const workspaces = [
      repo('A', 'a', WS_A, empty),
      repo('B', 'b', WS_B, empty),
      repo('C', 'c', WS_C, empty),
      repo('D', 'd', '/d', empty)
    ];
    const { mount, send } = setup(workspaces, async (type, payload) => {
      const rejected =
        payload.root_dir === WS_B && payload.expected_revision === 5;
      return {
        applied: !rejected,
        conflict: rejected,
        queue: {
          ...empty,
          revision: payload.expected_revision + 1,
          placement_strategy: rejected ? 'aggressive' : 'conservative'
        }
      };
    });
    click(mount, '.mon-plan__strategy-open');
    click(mount, '.mon-plan__conservative');
    setTarget(mount, '/d', false);

    click(mount, '.mon-plan__save-strategy');
    click(mount, '.mon-plan__save-strategy');
    await flush();
    expect([WS_A, WS_B, WS_C].map((root) => result(mount, root))).toEqual([
      '저장됨',
      '저장 실패',
      '저장됨'
    ]);
    expect(strategy(mount, WS_B).value).toBe('conservative');
    expect(text(head(mount, WS_B))).toContain('저장된 전략 · 적극적');
    setTarget(mount, '/d', true);
    setTarget(mount, WS_B, false);
    expect(mount.querySelector('.mon-plan__retry-strategy:enabled')).toBeNull();
    setTarget(mount, WS_B, true);
    click(mount, '.mon-plan__retry-strategy');
    click(mount, '.mon-plan__retry-strategy');
    await flush();

    expect(send.mock.calls).toEqual([
      write(WS_A, 5),
      write(WS_B, 5),
      write(WS_C, 5),
      write(WS_B, 6)
    ]);
    expect(result(mount, WS_B)).toBe('저장됨');
    expect(mount.querySelector('.mon-plan__retry-strategy:enabled')).toBeNull();
  });

  test.each(['edit', 'restore'])(
    'removes the old failure from retry after %s even if the value is selected again',
    async (change) => {
      const { mount, send } = setup(
        [repo('A', 'a', WS_A, empty)],
        async () => ({ applied: false })
      );
      click(mount, '.mon-plan__strategy-open');
      click(mount, '.mon-plan__conservative');
      click(mount, '.mon-plan__save-strategy');
      await flush();
      expect(
        mount.querySelector('.mon-plan__retry-strategy:enabled')
      ).not.toBeNull();

      if (change === 'edit') {
        choose(mount, WS_A, 'aggressive');
      } else {
        click(mount, '.mon-plan__restore');
      }
      click(mount, '.mon-plan__conservative');

      expect(
        mount.querySelector('.mon-plan__retry-strategy:enabled')
      ).toBeNull();
      expect(send.mock.calls).toEqual([write(WS_A, 5)]);
    }
  );

  test('skips a changed revision mid-batch until a read confirms the missed write', async () => {
    const b = repo('B', 'b', WS_B, empty);
    const workspaces = [
      repo('A', 'a', WS_A, empty),
      b,
      repo('C', 'c', WS_C, empty)
    ];
    const { mount, send } = setup(workspaces, async (type, payload) => {
      if (payload.root_dir === WS_A) {
        b.revision = 7;
      }
      return type === save
        ? {
            applied: true,
            queue: {
              ...empty,
              revision: payload.expected_revision + 1,
              placement_strategy: 'conservative'
            }
          }
        : { queue: { ...b, revision: 8 } };
    });
    click(mount, '.mon-plan__strategy-open');
    click(mount, '.mon-plan__conservative');

    click(mount, '.mon-plan__save-strategy');
    await flush();
    expect(send.mock.calls).toEqual([write(WS_A, 5), write(WS_C, 5)]);
    expect(result(mount, WS_B)).toBe('확인 필요');
    expect(mount.querySelector('.mon-plan__retry-strategy:enabled')).toBeNull();
    click(head(mount, WS_B), '.mon-plan__recheck-strategy');
    await flush();
    expect(result(mount, WS_B)).toBe('저장 실패');
    click(mount, '.mon-plan__retry-strategy');
    await flush();

    expect(send.mock.calls.slice(2)).toEqual([
      ['worker-placement-preview', { root_dir: WS_B, read_only: true }],
      write(WS_B, 8)
    ]);
    expect(result(mount, WS_B)).toBe('저장됨');
  });

  test('guards an unknown write across individual, bulk and placement actions until a read succeeds', async () => {
    const a = repo('A', 'a', WS_A, { placement_strategy: 'aggressive' });
    let online = false;
    const { mount, send } = setup([a], async () => {
      if (!online) {
        throw new Error('offline');
      }
      return {
        queue: { ...a, revision: 6, placement_strategy: 'conservative' }
      };
    });
    click(mount, '.mon-plan__open');
    click(mount, '.mon-plan__conservative');
    click(mount, '.mon-plan__save-strategy');
    await flush();

    expect(result(mount, WS_A)).toBe('확인 필요');
    click(mount, '.mon-plan__save-strategy');
    click(mount, '.worker-plan__save-strategy');
    click(mount, '.mon-plan__apply-repo');
    click(mount, '.mon-plan__apply-all');
    click(mount, '.mon-plan__close');
    click(mount, '.mon-plan__open');
    await flush();
    click(mount, '.mon-plan__conservative');
    click(mount, '.mon-plan__save-strategy');
    expect(result(mount, WS_A)).toBe('확인 필요');
    online = true;
    click(mount, '.mon-plan__recheck-strategy');
    await flush();

    expect(send.mock.calls.filter(([type]) => type === save)).toEqual([
      write(WS_A, 5)
    ]);
    expect(
      send.mock.calls
        .slice(1)
        .every(
          ([type, payload]) =>
            type === 'worker-placement-preview' && payload.read_only === true
        )
    ).toBe(true);
    expect(mount.querySelector('.mon-plan__recheck-strategy')).toBeNull();
    expect(strategy(mount, WS_A).value).toBe('conservative');
    expect(mount.querySelector('.mon-plan__apply-all:enabled')).not.toBeNull();
  });

  test('locks the sending panel and leaves reopened choices and newer state intact when a late response arrives', async () => {
    const a = repo('A', 'a', WS_A, { placement_strategy: 'aggressive' });
    /** @type {(value: any) => void} */
    let release = () => {};
    const { mount, send } = setup(
      [a],
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    click(mount, '.mon-plan__open');
    click(mount, '.mon-plan__conservative');
    click(mount, '.mon-plan__save-strategy');
    expect(text(mount.querySelector('.mon-plan__strategy-bulk'))).toContain(
      '저장 중 · 1/1'
    );
    expect(
      mount.querySelector(
        '.mon-plan__target-box:enabled, .worker-plan__strategy:enabled, .worker-plan__include:enabled, .mon-plan__apply-all:enabled, .mon-plan__apply-repo:enabled'
      )
    ).toBeNull();

    click(mount, '.mon-plan__close');
    a.revision = 9;
    click(mount, '.mon-plan__open');
    click(mount, '.mon-plan__conservative');
    click(mount, '.mon-plan__save-strategy');
    setTarget(mount, WS_A, false);
    release({
      applied: true,
      queue: { ...a, revision: 6, placement_strategy: 'conservative' }
    });
    await flush();

    expect(send.mock.calls).toEqual([write(WS_A, 5)]);
    expect(strategy(mount, WS_A).value).toBe('conservative');
    expect(text(head(mount, WS_A))).toContain('저장된 전략 · 적극적');
    expect(
      head(mount, WS_A).querySelector('.mon-plan__target-box')
    ).toHaveProperty('checked', false);
    expect(result(mount, WS_A)).toBe('');
  });
});

describe('monitor queue header controls (UI-hf8v §3.2)', () => {
  test('counts the repositories with candidate entries on [전체 배치안]', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B),
      repo('C', 'repo-c', WS_C, { placement_status: {} })
    ]);

    expect(text(mount.querySelector('.mon-plan__open'))).toBe(
      '남은 후보 이어 배치 · 2개 레포'
    );
  });

  test('counts the repositories still being judged', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A, { placement_progress: { done: 1, total: 3 } }),
      repo('B', 'repo-b', WS_B, { placement_progress: { done: 2, total: 2 } })
    ]);

    expect(text(mount.querySelector('.mon-plan__judging'))).toBe(
      '판정 중 · 1개 레포'
    );
  });

  test('draws no judging text when every pair is settled', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A, { placement_progress: { done: 2, total: 2 } })
    ]);

    expect(mount.querySelector('.mon-plan__judging')).toBeNull();
  });

  test('draws nothing when no repository carries placement material', () => {
    const entry = repo('A', 'repo-a', WS_A);
    delete entry.placement_status;
    delete entry.placement_relations;

    const { mount } = setup([entry]);

    expect(mount.querySelector('.mon-plan-controls')).toBeNull();
  });

  test('disables [전체 배치안] with a reason when no repository has entries', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A, { placement_status: {} })
    ]);

    const button = /** @type {HTMLButtonElement} */ (
      mount.querySelector('.mon-plan__open')
    );
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('배치안을 볼 후보가 있는 레포가 없습니다');
  });
});

describe('monitor placement panel (UI-hf8v §3.3, UI-5cmo §3.3)', () => {
  test('opens with only the apply buttons off when nothing is recommendable', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A, {
        placement_status: {
          'A-1': { state: 'pending', reason: 'judging', done: 0, total: 1 }
        }
      })
    ]);

    click(mount, '.mon-plan__open');

    expect(
      mount.querySelector('#monitor-queue .mon-plan__summary')
    ).not.toBeNull();
    expect(
      /** @type {HTMLButtonElement} */ (
        mount.querySelector('.mon-plan__apply-all')
      ).disabled
    ).toBe(true);
  });

  test('draws the repository head lines in name order', () => {
    const { mount } = setup([
      repo('B', 'repo-b', WS_B),
      repo('A', 'repo-a', WS_A)
    ]);

    click(mount, '.mon-plan__open');

    expect(
      Array.from(mount.querySelectorAll('.mon-plan__head'), (line) =>
        line.getAttribute('data-root-dir')
      )
    ).toEqual([WS_A, WS_B]);
  });

  test('stands the head line right under its repo group header without the name (UI-golv)', () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)]);

    click(mount, '.mon-plan__open');

    const line = head(mount, WS_A);
    expect({
      after_header:
        line.previousElementSibling?.classList.contains('mon2-sec__hd'),
      starts: text(line).startsWith('적용 대상 추천 1 / 1'),
      named: text(line).includes('repo-a')
    }).toEqual({ after_header: true, starts: true, named: false });
  });

  test('keeps an unchecked reference card in its own repository lane', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);
    click(mount, '.mon-plan__open');

    setInclude(
      card(mount, WS_A).querySelector(
        '.worker-card--preview .worker-plan__include'
      ),
      false
    );

    expect({
      reference: card(mount, WS_A).querySelector(
        '[data-preview-id="A-1"].worker-card--reference input:checked'
      ),
      count: card(mount, WS_A).querySelectorAll('.worker-card--reference')
        .length,
      other: card(mount, WS_B)
        .querySelector('input[data-bead-id="B-1"]:checked')
        ?.getAttribute('data-bead-id')
    }).toEqual({ reference: null, count: 1, other: 'B-1' });
  });

  test('expands allowed pairs only in the repository with overlaps', () => {
    const [key, pair] = rel('A-1', 'A-P', 'merge_only');
    const { mount, send } = setup([
      repo('A', 'repo-a', WS_A, {
        placement_relations: { [key]: { ...pair, overlap: ['src/a.js'] } }
      }),
      repo('B', 'repo-b', WS_B)
    ]);
    click(mount, '.mon-plan__open');
    const settings = card(mount, WS_A).querySelector('.worker-plan__settings');
    const details = settings?.querySelector('details');

    expect(details?.open).toBe(false);
    expect(text(details?.querySelector('summary') || null)).toBe(
      '병렬 허용 1쌍'
    );
    details?.querySelector('summary')?.click();

    expect(details?.open).toBe(true);
    expect(text(details || null)).toContain('A-1 · A-P — src/a.js');
    expect(text(details || null)).toContain('병합');
    expect(
      card(mount, WS_A).querySelector('.worker-plan__include:checked')
    ).not.toBeNull();
    expect(
      card(mount, WS_B).querySelector('.worker-plan__settings details')
    ).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  test('keeps a warning and the reference-only new lane within one repository', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A, {
        lane_states: { s1: { occupied_by: ['A-S'] } },
        placement_relations: Object.fromEntries([rel('A-1', 'A-P', 'conflict')])
      }),
      repo('B', 'repo-b', WS_B)
    ]);
    click(mount, '.mon-plan__open');

    const checkbox = card(mount, WS_A).querySelector('.worker-plan__include');
    setInclude(checkbox, false);

    const reference = card(mount, WS_A).querySelector(
      '.worker-card--reference'
    );
    expect(
      reference
        ?.closest('.worker-pane')
        ?.querySelector('.worker-pane__title')
        ?.textContent?.trim()
    ).toBe('직렬 2');
    expect(
      text(reference?.querySelector('.worker-plan__warn') || null)
    ).toContain('A-P');
    expect(card(mount, WS_A).querySelector('.worker-plan__growth')).toBeNull();
    expect(
      card(mount, WS_B).querySelector('.worker-card--reference')
    ).toBeNull();
    setInclude(reference?.querySelector('input') || null, true);
    expect(
      card(mount, WS_A).querySelectorAll('[data-preview-id="A-1"]')
    ).toHaveLength(1);
    expect(
      card(mount, WS_A).querySelector('.worker-plan__growth')
    ).not.toBeNull();
  });

  test('draws a single strategy bar before the first repository only in the full plan', () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)]);

    click(mount, recommend(WS_A));
    expect(mount.querySelector('.mon-plan__strategy-bulk')).toBeNull();
    click(mount, '.mon-plan__open');

    const body = /** @type {HTMLElement} */ (
      mount.querySelector('#monitor-queue .mon2-queue-body')
    );
    expect(mount.querySelector('.mon-plan__hd')).toBeNull();
    expect(body.querySelectorAll('.mon-plan__strategy-bulk')).toHaveLength(1);
    expect(
      body.firstElementChild?.classList.contains('mon-plan__strategy-bulk')
    ).toBe(true);
    expect(
      body.firstElementChild?.nextElementSibling?.classList.contains('mon2-sec')
    ).toBe(true);
  });

  test('puts the summary row at the bottom of the queue body', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);

    click(mount, '.mon-plan__open');

    const body = /** @type {HTMLElement} */ (
      mount.querySelector('#monitor-queue .mon2-queue-body')
    );
    expect(body.lastElementChild?.classList.contains('mon-plan__summary')).toBe(
      true
    );
    expect(text(mount.querySelector('.mon-plan__total'))).toBe(
      '2건 · 2개 레포 — repo-a 1 · repo-b 1'
    );
  });

  test('lays the preview card among the lane rows in the plan order', () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)]);

    click(mount, '.mon-plan__open');

    const lane = /** @type {HTMLElement} */ (
      mount.querySelector(`[data-drop="parallel"][data-root-dir="${WS_A}"]`)
    );
    expect(
      Array.from(
        lane.children,
        (node) =>
          node.getAttribute('data-bead-id') ||
          `preview:${node.getAttribute('data-preview-id')}`
      )
    ).toEqual(['A-P', 'preview:A-1']);
  });

  test('draws the preview card in the configured 직렬 1 a plan names (UI-5cmo §3.1)', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A, {
        queue: [],
        serial_lanes: [
          { id: 's1', entries: [{ bead_id: 'A-P', added_at: 1 }] }
        ],
        placement_relations: Object.fromEntries([rel('A-1', 'A-P', 'conflict')])
      })
    ]);

    click(mount, '.mon-plan__open');

    const lane = /** @type {HTMLElement} */ (
      mount.querySelector(
        `[data-drop="repo-serial"][data-root-dir="${WS_A}"][data-lane-id="s1"]`
      )
    );
    expect(lane.querySelector('[data-preview-id="A-1"]')).not.toBeNull();
    expect(
      text(
        lane.closest('.worker-pane')?.querySelector('.worker-pane__title') ||
          null
      )
    ).toBe('직렬 1');
  });

  test('draws no preview card while the full plan is closed', () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)]);

    expect(mount.querySelector('.worker-card--preview')).toBeNull();
  });

  test('numbers the preview cards from 1 in every repository', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);

    click(mount, '.mon-plan__open');

    expect(
      [WS_A, WS_B].map((root) =>
        text(
          mount.querySelector(
            `[data-drop="parallel"][data-root-dir="${root}"] .worker-card__preview-no`
          )
        )
      )
    ).toEqual(['#1', '#1']);
  });

  test('puts the include checkbox on the preview card of every repository (UI-golv)', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);

    click(mount, '.mon-plan__open');

    expect(
      [WS_A, WS_B].map((root) => {
        const box = /** @type {HTMLInputElement} */ (
          card(mount, root).querySelector(
            '.worker-card--preview .worker-plan__include'
          )
        );
        return [box.getAttribute('data-root-dir'), box.checked];
      })
    ).toEqual([
      [WS_A, true],
      [WS_B, true]
    ]);
  });

  test('draws no plan table in any repo group (UI-golv)', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);

    click(mount, '.mon-plan__open');

    expect(mount.querySelector('#monitor-queue table')).toBeNull();
  });

  test('folds a repository without a recommendable candidate into one line', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('C', 'repo-c', WS_C, {
        placement_status: {
          'C-1': { state: 'pending', reason: 'judging', done: 0, total: 1 },
          'C-2': { state: 'pending', reason: 'judging', done: 0, total: 1 },
          'C-3': { state: 'unavailable', reason: 'key_missing' }
        }
      })
    ]);

    click(mount, '.mon-plan__open');

    expect(
      text(mount.querySelector('details.mon-plan__repo--folded > summary'))
    ).toBe('배치안 · 추천할 후보 없음 — jev 판정 중 2 · jev 키 없음 1');
  });

  test('keeps open the repo group of a repository with only a folded block', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('C', 'repo-c', WS_C, {
        queue: [],
        placement_status: {
          'C-3': { state: 'unavailable', reason: 'key_missing' }
        }
      })
    ]);

    click(mount, '.mon-plan__open');

    expect(
      mount.querySelector(
        `#monitor-queue .mon2-sec[data-root-dir="${WS_C}"] details.mon-plan__repo--folded`
      )
    ).not.toBeNull();
  });

  test('draws a lone candidate without a counterpart as a card in a counted repository (UI-gmww)', () => {
    const { mount } = setup([
      repo('C', 'repo-c', WS_C, {
        queue: [],
        placement_status: { 'C-3': { state: 'no_counterpart' } },
        placement_relations: {}
      })
    ]);

    click(mount, '.mon-plan__open');

    expect({
      head: text(mount.querySelector('.mon-plan__open')),
      folded: Boolean(mount.querySelector('details.mon-plan__repo--folded')),
      parallel: Boolean(
        mount.querySelector(
          `[data-drop="parallel"][data-root-dir="${WS_C}"] [data-preview-id="C-3"]`
        )
      ),
      total: text(mount.querySelector('.mon-plan__total'))
    }).toEqual({
      head: '남은 후보 이어 배치 · 1개 레포',
      folded: false,
      parallel: true,
      total: '1건 · 1개 레포 — repo-c 1'
    });
  });

  test('stands a repo group with its head line for a repository the lane model leaves out', () => {
    const entry = repo('A', 'repo-a', WS_A, { queue: [] });
    entry.runnable = [];

    const { mount } = setup([entry]);
    click(mount, '.mon-plan__open');

    expect(
      mount.querySelector(
        `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"] .mon-plan__head`
      )
    ).not.toBeNull();
  });

  test('closes the panel with Esc', () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)]);
    click(mount, '.mon-plan__open');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(
      mount.querySelector(
        '.mon-plan__summary, .mon-plan__head, .mon-plan__repo'
      )
    ).toBeNull();
    expect(mount.querySelector('.worker-card--preview')).toBeNull();
  });

  test('closes the panel with the summary row ✕', () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)]);
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__summary .mon-plan__close');

    expect(
      mount.querySelector(
        '.mon-plan__summary, .mon-plan__head, .mon-plan__repo'
      )
    ).toBeNull();
  });

  test('keeps a checkbox change to its own repository', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);
    click(mount, '.mon-plan__open');
    const box = /** @type {HTMLInputElement} */ (
      card(mount, WS_A).querySelector('.worker-plan__include')
    );

    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));

    expect(
      [WS_A, WS_B].map((root) =>
        text(card(mount, root).querySelector('.mon-plan__apply-repo'))
      )
    ).toEqual(['이 레포만 적용 (0)', '이 레포만 적용 (1)']);
    expect(text(mount.querySelector('.mon-plan__total'))).toBe(
      '1건 · 1개 레포 — repo-b 1'
    );
  });
});

/**
 * Turn one repository's `적용 대상` box on or off.
 *
 * @param {HTMLElement} mount
 * @param {string} root_dir
 * @param {boolean} on
 */
function setTarget(mount, root_dir, on) {
  const box = /** @type {HTMLInputElement} */ (
    card(mount, root_dir).querySelector('.mon-plan__target-box')
  );
  box.checked = on;
  box.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('monitor placement apply targets (UI-5cmo §3.5)', () => {
  test('starts every repository block with its target box on', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);

    click(mount, '.mon-plan__open');

    expect(
      Array.from(
        mount.querySelectorAll('.mon-plan__target-box'),
        (box) => /** @type {HTMLInputElement} */ (box).checked
      )
    ).toEqual([true, true]);
  });

  test('leaves a repository turned off out of the summary count', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);
    click(mount, '.mon-plan__open');

    setTarget(mount, WS_A, false);

    expect(text(mount.querySelector('.mon-plan__total'))).toBe(
      '1건 · 1개 레포 — repo-b 1'
    );
  });

  test('dims the preview cards of a repository turned off', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);
    click(mount, '.mon-plan__open');

    setTarget(mount, WS_A, false);

    expect(
      [WS_A, WS_B].map((root) => [
        head(mount, root).classList.contains('mon-plan__head--off'),
        card(mount, root).classList.contains('mon2-sec--plan-off')
      ])
    ).toEqual([
      [true, true],
      [false, false]
    ]);
    expect(text(head(mount, WS_A).querySelector('.mon-plan__off'))).toBe(
      '적용 대상에서 뺌'
    );
  });

  test('sends nothing to a repository turned off on [선택한 레포 적용]', async () => {
    const { mount, send } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)],
      async (type, payload) => ({
        applied: true,
        conflict: false,
        queue: repoQueue(payload.root_dir === WS_A ? 'A' : 'B', {
          placement_status: {}
        })
      })
    );
    click(mount, '.mon-plan__open');
    setTarget(mount, WS_A, false);

    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(toastText()).toContain('넣음');
    });

    expect(send.mock.calls.map((call) => call[1].root_dir)).toEqual([WS_B]);
  });

  test('turns [선택한 레포 적용] off and asks for a choice when every repository is off', () => {
    const { mount } = setup([
      repo('A', 'repo-a', WS_A),
      repo('B', 'repo-b', WS_B)
    ]);
    click(mount, '.mon-plan__open');

    setTarget(mount, WS_A, false);
    setTarget(mount, WS_B, false);

    expect(
      /** @type {HTMLButtonElement} */ (
        mount.querySelector('.mon-plan__apply-all')
      ).disabled
    ).toBe(true);
    expect(text(mount.querySelector('.mon-plan__total'))).toBe(
      '적용할 레포를 고르세요'
    );
  });

  test('still sends [이 레포만 적용] of a repository turned off', async () => {
    const { mount, send } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)],
      async () => ({
        applied: true,
        conflict: false,
        queue: repoQueue('A', { placement_status: {} })
      })
    );
    click(mount, '.mon-plan__open');
    setTarget(mount, WS_A, false);

    click(mount, `.mon-plan__apply-repo[data-root-dir="${WS_A}"]`);
    await flush();

    expect(send.mock.calls.map((call) => call[1].root_dir)).toEqual([WS_A]);
  });

  test('forgets the target choices when the panel closes', () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)]);
    click(mount, '.mon-plan__open');
    setTarget(mount, WS_A, false);

    click(mount, '.mon-plan__close');
    click(mount, '.mon-plan__open');

    expect(
      /** @type {HTMLInputElement} */ (
        card(mount, WS_A).querySelector('.mon-plan__target-box')
      ).checked
    ).toBe(true);
  });
});

describe('monitor placement apply (UI-hf8v §3.4)', () => {
  test('sends [이 레포만 적용] to that repository only', async () => {
    const { mount, send } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)],
      async (type, payload) => ({
        applied: true,
        conflict: false,
        queue: repoQueue(payload.root_dir === WS_A ? 'A' : 'B', {
          placement_status: {}
        })
      })
    );
    click(mount, '.mon-plan__open');

    click(mount, `.mon-plan__apply-repo[data-root-dir="${WS_B}"]`);
    await flush();

    expect(send.mock.calls).toEqual([
      [
        'worker-queue-place',
        {
          bead_id: 'B-1',
          lane: 'parallel',
          index: 1,
          root_dir: WS_B,
          expected_revision: 5,
          append_preview: { chosen: ['B-1'], display_order: ['B-1'] }
        }
      ]
    ]);
  });

  test('places a repository at the seat recomputed after a conflict and goes on to the next', async () => {
    let a_calls = 0;
    const { mount, send } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B, { revision: 9 })],
      async (type, payload) =>
        payload.root_dir === WS_A && (a_calls += 1) > 1
          ? {
              applied: true,
              conflict: false,
              queue: repoQueue('A', { revision: 7, placement_status: {} })
            }
          : payload.root_dir === WS_A
            ? {
                conflict: true,
                queue: repoQueue('A', {
                  revision: 6,
                  queue: [
                    { bead_id: 'A-P', added_at: 1 },
                    { bead_id: 'A-X', added_at: 2 }
                  ]
                })
              }
            : {
                applied: true,
                conflict: false,
                queue: repoQueue('B', { revision: 10, placement_status: {} })
              }
    );
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(
        card(mount, WS_B).querySelector('.mon-plan__result')
      ).not.toBeNull();
    });

    expect(send.mock.calls[2]).toEqual([
      'worker-queue-place',
      {
        bead_id: 'B-1',
        lane: 'parallel',
        index: 1,
        root_dir: WS_B,
        expected_revision: 9,
        append_preview: { chosen: ['B-1'], display_order: ['B-1'] }
      }
    ]);
    expect(
      [WS_A, WS_B].map((root) =>
        text(card(mount, root).querySelector('.mon-plan__result'))
      )
    ).toEqual(['✓ 1건 넣음 · 자리 바뀌어 넣음: A-1 → 병렬', '✓ 1건 넣음']);
  });

  test('places a repository whose place changed while an earlier one was sent at its new seat', async () => {
    /** @type {any[]} */
    const workspaces = [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)];
    const { mount, send } = setup(workspaces, async (type, payload) => {
      if (payload.root_dir === WS_A) {
        workspaces[1] = repo('B', 'repo-b', WS_B, {
          revision: 6,
          queue: [
            { bead_id: 'B-P', added_at: 1 },
            { bead_id: 'B-X', added_at: 2 }
          ]
        });
      }
      return {
        applied: true,
        conflict: false,
        queue: repoQueue('A', { revision: 6, placement_status: {} })
      };
    });
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(
        card(mount, WS_B).querySelector('.mon-plan__result')
      ).not.toBeNull();
    });

    expect(send.mock.calls.map((call) => call[1].root_dir)).toEqual([
      WS_A,
      WS_B
    ]);
    expect(text(card(mount, WS_B).querySelector('.mon-plan__result'))).toBe(
      '✓ 1건 넣음 · 자리 바뀌어 넣음: B-1 → 병렬'
    );
  });

  test('grows the serial lanes only of the repository that needs them', async () => {
    const busy = {
      queue: [],
      lane_states: {
        s1: { occupied_by: ['R-1'], order: [], corrections: [], cycle: false }
      },
      placement_status: {
        'A-1': { state: 'ready', done: 1, total: 1 },
        'A-2': { state: 'ready', done: 1, total: 1 }
      },
      placement_relations: Object.fromEntries([rel('A-1', 'A-2', 'conflict')])
    };
    const grown = repoQueue('A', {
      ...busy,
      revision: 6,
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] }
      ]
    });
    const after_first = {
      ...grown,
      revision: 7,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [{ bead_id: 'A-1', added_at: 3 }] }
      ],
      placement_status: { 'A-2': { state: 'ready', done: 1, total: 1 } }
    };
    const a_replies = [grown, after_first, { ...after_first, revision: 8 }];
    const { mount, send } = setup(
      [repo('A', 'repo-a', WS_A, busy), repo('B', 'repo-b', WS_B)],
      async (type, payload) => ({
        applied: true,
        conflict: false,
        queue:
          payload.root_dir === WS_A
            ? a_replies.shift()
            : repoQueue('B', { revision: 6, placement_status: {} })
      })
    );
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(
        card(mount, WS_B).querySelector('.mon-plan__result')
      ).not.toBeNull();
    });

    expect(
      send.mock.calls
        .filter((call) => call[0] === 'worker-queue-set-serial-lane-count')
        .map((call) => call[1])
    ).toEqual([{ count: 2, root_dir: WS_A, expected_revision: 5 }]);
  });

  test('names skipped candidates in the repository result and the combined toast', async () => {
    const { mount } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)],
      async (type, payload) =>
        payload.root_dir === WS_A
          ? { applied: false, conflict: false, admission_reason: 'blocked' }
          : {
              applied: true,
              conflict: false,
              queue: repoQueue('B', { revision: 6, placement_status: {} })
            }
    );
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(toastText()).toContain('넣음');
    });

    expect(text(head(mount, WS_A).querySelector('.mon-plan__result'))).toBe(
      '✕ 0건 넣음 · A-1 못 넣음: blocked'
    );
    expect(toastText()).toBe('1건 넣음 · 2개 레포 · A-1 못 넣음: blocked');
  });

  test('shows the apply progress and turns the controls off while sending', async () => {
    /** @type {(value: any) => void} */
    let release = () => {};
    const { mount } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)],
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__apply-all');
    await flush();

    expect(text(mount.querySelector('.mon-plan__total'))).toBe(
      '적용 중 · 1/2 레포'
    );
    expect(
      Array.from(
        mount.querySelectorAll(
          '.mon-plan__apply-repo, .mon-plan__apply-all, .worker-plan__include, .mon-plan__target-box'
        ),
        (node) => /** @type {HTMLButtonElement} */ (node).disabled
      ).every(Boolean)
    ).toBe(true);
    release({ applied: false, conflict: false });
  });

  test('draws the cards of a stopped repository again on [이 레포 배치안 다시 보기]', async () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)], async () => ({
      applied: false,
      conflict: false
    }));
    click(mount, '.mon-plan__open');
    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(mount.querySelector('.mon-plan__review')).not.toBeNull();
    });

    click(mount, '.mon-plan__review');

    expect(card(mount, WS_A).querySelector('.mon-plan__result')).toBeNull();
    expect(
      card(mount, WS_A).querySelector('[data-preview-id="A-1"]')
    ).not.toBeNull();
  });

  test('drops the result of an apply that outlived a closed panel', async () => {
    /** @type {(value: any) => void} */
    let release = () => {};
    const { mount } = setup(
      [repo('A', 'repo-a', WS_A)],
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    click(mount, '.mon-plan__open');
    click(mount, '.mon-plan__apply-all');
    await flush();
    click(mount, '.mon-plan__close');
    click(mount, '.mon-plan__open');

    release({ applied: false, conflict: false });
    await vi.waitFor(() => {
      expect(toastText()).toContain('넣음');
    });

    expect(mount.querySelector('.mon-plan__result')).toBeNull();
    expect(
      card(mount, WS_A).querySelector('[data-preview-id="A-1"]')
    ).not.toBeNull();
  });

  test('draws only the result line and [이 레포 배치안 다시 보기] for a stopped repository (UI-golv)', async () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)], async () => ({
      applied: false,
      conflict: false
    }));
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(mount.querySelector('.mon-plan__review')).not.toBeNull();
    });

    expect({
      review: Boolean(head(mount, WS_A).querySelector('.mon-plan__review')),
      cards: card(mount, WS_A).querySelector('.worker-card--preview'),
      rows: card(mount, WS_A).querySelector('.mon-plan__repo')
    }).toEqual({ review: true, cards: null, rows: null });
  });

  test('draws only the result line for a repository that took every place', async () => {
    const { mount } = setup([repo('A', 'repo-a', WS_A)], async () => ({
      applied: true,
      conflict: false,
      queue: repoQueue('A', { revision: 6, placement_status: {} })
    }));
    click(mount, '.mon-plan__open');

    click(mount, '.mon-plan__apply-all');
    await vi.waitFor(() => {
      expect(
        card(mount, WS_A).querySelector('.mon-plan__result')
      ).not.toBeNull();
    });

    expect({
      line: text(head(mount, WS_A)),
      rows: card(mount, WS_A).querySelector('.mon-plan__repo')
    }).toEqual({ line: '✓ 1건 넣음', rows: null });
  });
});

describe('monitor placement rejudge (UI-hf8v §3.5)', () => {
  test.each(['closed', 'append', 'replan'])(
    'refreshes all judgments for targeted repositories (%s)',
    async (mode) => {
      const bare = repo('C', 'repo-c', WS_C);
      delete bare.placement_status;
      const { mount, send } = setup([
        repo('A', 'repo-a', WS_A),
        repo('B', 'repo-b', WS_B, {
          placement_status: {},
          queue: [{ bead_id: 'W', added_at: 1 }]
        }),
        bare
      ]);
      if (mode !== 'closed') {
        click(
          mount,
          mode === 'append' ? '.mon-plan__open' : '.mon-plan__replan'
        );
        setTarget(mount, WS_A, false);
        send.mockClear();
      }

      click(mount, '.mon-plan__rejudge');
      await flush();

      const targets = mode === 'closed' ? [WS_A, WS_B] : [WS_B];
      expect(send.mock.calls).toEqual(
        targets.map((root_dir) => [
          'worker-placement-rejudge',
          { root_dir, request_id: expect.any(String), mode: 'replan' }
        ])
      );
    }
  );

  test('names the repositories whose rejudge failed in the toast', async () => {
    const { mount } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)],
      async (type, payload) => {
        if (payload.root_dir === WS_B) {
          throw { code: 'placement_unavailable', message: 'not running' };
        }
        return {
          request_id: payload.request_id,
          root_dir: WS_A,
          cleared: 1,
          total: 0,
          reason: 'empty'
        };
      }
    );

    click(mount, '.mon-plan__rejudge');
    await flush();

    expect(toastText()).toContain('요청 실패 repo-b');
  });

  test.each(['append', 'replan'])(
    'locks %s until both repositories settle',
    async (mode) => {
      const subscribe = vi.fn(() => vi.fn());
      /** @type {(() => void)|undefined} */
      let accept_second;
      const second_receipt = new Promise((resolve) => {
        accept_second = () => resolve(undefined);
      });
      const repos = [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)];
      const { mount, send } = setup(
        repos,
        async (type, payload) => {
          if (type !== 'worker-placement-rejudge') {
            return null;
          }
          if (payload.root_dir === WS_B) {
            await second_receipt;
          }
          return {
            ...payload,
            cleared: 0,
            total: payload.root_dir === WS_A ? 1 : 2
          };
        },
        subscribe
      );
      click(mount, mode === 'append' ? '.mon-plan__open' : '.mon-plan__replan');
      send.mockClear();
      const button = () =>
        /** @type {HTMLButtonElement} */ (
          mount.querySelector('.mon-plan__rejudge')
        );

      click(mount, '.mon-plan__rejudge');
      expect(text(button())).toBe('판정 요청 중…');
      click(mount, '.mon-plan__rejudge');
      await flush();
      const requests = send.mock.calls.map(([, payload]) => payload);
      expect(requests).toHaveLength(2);
      const [deliver] =
        /** @type {Parameters<import('../worker/placement-refresh.js').PlacementRefreshSubscribe>} */ (
          /** @type {unknown} */ (subscribe.mock.calls[0])
        );
      deliver({ ...requests[0], total: 1, done: 1, failed: 1, changed: 0 });
      expect(text(button())).toBe('판정 요청 중…');
      accept_second?.();
      await flush();
      expect(text(button())).toBe('판정 중 1/3');
      expect(button().disabled).toBe(true);
      deliver({ ...requests[1], total: 2, done: 2, failed: 0, changed: 0 });

      expect(button().disabled).toBe(false);
      expect(text(button())).toBe('판정 새로고침');
      expect(toastText()).toContain('판정 실패 1건');
    }
  );

  test('keeps the accepted repository pending after another rejects', async () => {
    const subscribe = vi.fn(() => vi.fn());
    const { mount, send } = setup(
      [repo('A', 'repo-a', WS_A), repo('B', 'repo-b', WS_B)],
      async (_type, payload) => {
        if (payload.root_dir === WS_A) {
          throw new Error('unavailable');
        }
        return { ...payload, cleared: 0, total: 1 };
      },
      subscribe
    );

    click(mount, '.mon-plan__rejudge');
    await flush();
    expect(text(mount.querySelector('.mon-plan__rejudge'))).toBe('판정 중 0/1');
    const [deliver] =
      /** @type {Parameters<import('../worker/placement-refresh.js').PlacementRefreshSubscribe>} */ (
        /** @type {unknown} */ (subscribe.mock.calls[0])
      );
    deliver({
      ...send.mock.calls[1][1],
      total: 1,
      done: 1,
      failed: 1,
      changed: 0
    });

    expect(toastText()).toContain('판정 실패 1건 · 요청 실패 repo-a');
  });

  test.each(['empty', 'disconnect', 'leave'])(
    'clears refresh state after %s',
    async (action) => {
      const subscribe = vi.fn(() => vi.fn());
      const { mount, send, view } = setup(
        [repo('A', 'repo-a', WS_A)],
        async (_type, payload) => ({
          ...payload,
          cleared: 0,
          ...(action === 'empty' ? { total: 0, reason: 'empty' } : { total: 1 })
        }),
        subscribe
      );

      click(mount, '.mon-plan__rejudge');
      await flush();
      const [deliver, disconnect] =
        /** @type {Parameters<import('../worker/placement-refresh.js').PlacementRefreshSubscribe>} */ (
          /** @type {unknown} */ (subscribe.mock.calls[0])
        );
      if (action === 'disconnect') {
        disconnect();
      } else if (action === 'leave') {
        view.pause();
        view.load();
        deliver({
          ...send.mock.calls[0][1],
          total: 1,
          done: 1,
          failed: 0,
          changed: 0
        });
      }

      expect(text(mount.querySelector('.mon-plan__rejudge'))).toBe(
        '판정 새로고침'
      );
      expect(toastText()).toBe(
        action === 'empty'
          ? '다시 판정할 항목 없음'
          : action === 'disconnect'
            ? '판정 결과를 확인할 수 없습니다'
            : ''
      );
    }
  );
});

test('includes a waiting-only repository when opening replan', () => {
  const { mount } = setup([
    repo('A', 'repo-a', WS_A, {
      queue: [{ bead_id: 'W', added_at: 1 }],
      placement_status: {}
    })
  ]);

  click(mount, '.mon-plan__replan');

  expect(
    mount.querySelector('[data-preview-id="W"] .worker-plan__include')
  ).not.toBeNull();
});

test('names both monitor placement modes and the separate judgment refresh', () => {
  const { mount } = setup([repo('A', 'repo-a', WS_A)]);

  const labels = Array.from(
    mount.querySelectorAll('.mon-plan-controls button'),
    text
  );

  expect(labels).toEqual([
    '남은 후보 이어 배치 · 1개 레포',
    '대기열 전체 재배치',
    '판정 새로고침'
  ]);
});

test('keeps append disabled during a waiting-only replan', () => {
  const { mount } = setup([
    repo('A', 'repo-a', WS_A, { placement_status: {} })
  ]);

  click(mount, '.mon-plan__replan');

  expect(mount.querySelector('.mon-plan__open:disabled')).not.toBeNull();
});

test('enables replan from a preview reply without a pipeline push', async () => {
  const entry = repo('A', 'repo-a', WS_A, {
    placement_foundation: [],
    placement_waiting_status: {}
  });
  const { mount } = setup([entry], async (type) =>
    type === 'worker-placement-preview'
      ? {
          queue: {
            ...entry,
            placement_waiting_status: { 'A-P': { state: 'ready' } }
          }
        }
      : null
  );

  click(mount, '.mon-plan__replan');
  expect(mount.querySelector('.mon-plan__apply-all:disabled')).not.toBeNull();
  await flush();

  expect(mount.querySelector('.mon-plan__apply-all:enabled')).not.toBeNull();
});

test('updates the candidate count from the replan apply reply', async () => {
  const entry = repo('A', 'repo-a', WS_A, {
    placement_waiting_status: { 'A-P': { state: 'ready' } }
  });
  const { mount } = setup([entry], async (type, payload) =>
    type === 'worker-queue-replan'
      ? {
          applied: true,
          queue: {
            ...entry,
            revision: 6,
            placement_status: {},
            queue: payload.layout.parallel.map(
              (/** @type {string} */ bead_id) => ({ bead_id, added_at: NOW })
            )
          }
        }
      : null
  );
  click(mount, '.mon-plan__replan');

  click(mount, '.mon-plan__apply-all');
  await flush();

  expect(text(mount.querySelector('.mon-plan__open'))).toBe(
    '남은 후보 이어 배치 · 0개 레포'
  );
});

test('fixes an unchecked waiting card at its current lane and index', async () => {
  const { mount, send } = setup([
    repo('A', 'repo-a', WS_A, {
      placement_waiting_status: { 'A-P': { state: 'ready' } }
    })
  ]);
  click(mount, '.mon-plan__replan');

  setInclude(
    card(mount, WS_A).querySelector('[data-preview-id="A-P"] input'),
    false
  );
  click(mount, '.mon-plan__apply-all');
  await flush();

  expect(send).toHaveBeenCalledWith(
    'worker-queue-replan',
    expect.objectContaining({
      pins: { 'A-P': { lane: 'parallel', index: 0 } },
      layout: { parallel: ['A-P', 'A-1'], s1: [] }
    })
  );
});

test('leaves an unchecked new candidate out of the repository replan', async () => {
  const { mount, send } = setup([
    repo('A', 'repo-a', WS_A, {
      placement_waiting_status: { 'A-P': { state: 'ready' } }
    })
  ]);
  click(mount, '.mon-plan__replan');

  setInclude(
    card(mount, WS_A).querySelector('[data-preview-id="A-1"] input'),
    false
  );
  click(mount, '.mon-plan__apply-all');
  await flush();

  expect(send).toHaveBeenCalledWith(
    'worker-queue-replan',
    expect.objectContaining({
      chosen: [],
      unchecked: ['A-1'],
      layout: { parallel: ['A-P'], s1: [] }
    })
  );
});

test('reports each atomic replan result and keeps refresh independent from apply', async () => {
  const repos = [
    repo('A', 'repo-a', WS_A, {
      placement_waiting_status: { 'A-P': { state: 'ready' } }
    }),
    repo('B', 'repo-b', WS_B, {
      placement_waiting_status: { 'B-P': { state: 'ready' } }
    })
  ];
  const { mount, send } = setup(repos, async (type, payload) => ({
    applied: type === 'worker-queue-replan' && payload.root_dir === WS_B,
    conflict: payload.root_dir === WS_A
  }));
  click(mount, '.mon-plan__replan');
  click(mount, '.mon-plan__rejudge');
  await flush();
  expect(
    send.mock.calls.filter(([type]) => type === 'worker-queue-replan')
  ).toHaveLength(0);

  click(mount, '.mon-plan__apply-all');
  await flush();

  expect(
    send.mock.calls
      .filter(([type]) => type === 'worker-queue-replan')
      .map(([, payload]) => payload.root_dir)
  ).toEqual([WS_A, WS_B]);
  expect(text(head(mount, WS_A))).toContain('멈춤');
  expect(text(head(mount, WS_B))).toContain('재배치');
});

/** @param {string} id
 * @param {string} root_dir */
function batchRepo(id, root_dir) {
  return repo(id, id, root_dir, {
    placement_batch: 1,
    auto_position: true,
    placement_strategy: 'aggressive'
  });
}

/** @param {any} body */
function batchReply(body) {
  const common = {
    root_dir: body.root_dir,
    server_time: Math.max(NOW, body.issued_at || 0),
    version: 1
  };
  return body.groups
    ? {
        ...common,
        batch_id: body.batch_id,
        issued_at: body.issued_at,
        state: 'done',
        items: body.groups.flatMap((/** @type {any} */ group) =>
          group.ids.map((/** @type {string} */ id) => ({ id, state: 'placed' }))
        )
      }
    : { ...common, state: 'none' };
}

test('freezes the checked roots while a slow history read finishes and discovers a new root', async () => {
  const repos = [batchRepo('A', WS_A), batchRepo('B', WS_B)];
  /** @type {()=>void} */
  let release = () => {};
  const slow = new Promise((done) => {
    release = () => done(null);
  });
  const { mount, send } = setup(repos, async (type, body) => {
    if (type === 'worker-placement-batch-status' && body.root_dir === WS_B) {
      await slow;
    }
    return batchReply(body);
  });
  click(mount, '.mon-plan__open');
  await flush();
  const submitted = () =>
    send.mock.calls
      .filter(([type]) => type === 'worker-placement-batch')
      .map(([, body]) => body);

  click(mount, '.mon-plan__apply-all');
  click(mount, '.mon-plan__apply-all');
  await flush();
  const early = submitted().map((body) => body.root_dir);
  repos[1] = batchRepo('NEW', WS_B);
  repos.push(batchRepo('C', WS_C));
  click(mount, '.mon-plan__conservative');
  release();
  await flush();

  expect(early).toEqual([WS_A]);
  expect(submitted().map((body) => body.root_dir)).toEqual([WS_A, WS_B]);
  expect(submitted()[1]).toMatchObject({
    batch_id: submitted()[0].batch_id,
    groups: [{ ids: ['B-1'] }],
    placement_strategy: 'aggressive'
  });
  expect(
    send.mock.calls.filter(
      ([type, body]) =>
        type === 'worker-placement-batch-status' && body.root_dir === WS_C
    )
  ).toHaveLength(1);
});

test('keeps completed receipts accessible without masking fresh controls or counting old batches', async () => {
  const repos = [batchRepo('A', WS_A), batchRepo('B', WS_B)];
  /** @type {Map<string,any>} */
  const latest = new Map();
  /** @param {string} type
   * @param {any} body */
  async function transport(type, body) {
    if (type === 'worker-queue-set-placement-strategy') {
      return {
        applied: true,
        queue: {
          ...repos[0],
          placement_strategy: body.placement_strategy,
          revision: 7
        }
      };
    }
    if (type === 'worker-placement-batch') {
      latest.set(body.root_dir, batchReply(body));
    }
    return latest.get(body.root_dir) || batchReply(body);
  }
  const first = setup(repos, transport);
  click(first.mount, '.mon-plan__open');
  await flush();
  click(first.mount, '.mon-plan__apply-all');
  await flush();
  first.view.clear();
  repos[0] = { ...batchRepo('NEW', WS_A), revision: 6 };
  const second = setup(repos, transport);
  click(second.mount, '.mon-plan__open');
  await flush();

  expect(text(head(second.mount, WS_A))).toContain('A-1');
  expect(
    head(second.mount, WS_A).querySelector('.mon-plan__apply-repo:enabled')
  ).not.toBeNull();
  click(second.mount, '.mon-plan__review[data-root-dir="' + WS_A + '"]');
  await flush();
  second.view.clear();
  const third = setup(repos, transport);
  click(third.mount, '.mon-plan__open');
  await flush();
  expect(text(head(third.mount, WS_A))).not.toContain('A-1');
  setTarget(third.mount, WS_B, false);
  click(third.mount, '.mon-plan__conservative');
  click(third.mount, '.mon-plan__save-strategy');
  await flush();
  click(third.mount, '.mon-plan__apply-all');
  await flush();

  expect(third.send).toHaveBeenCalledWith(
    'worker-queue-set-placement-strategy',
    expect.objectContaining({ root_dir: WS_A })
  );
  expect(third.send).toHaveBeenCalledWith(
    'worker-placement-batch',
    expect.objectContaining({
      root_dir: WS_A,
      groups: [expect.objectContaining({ ids: ['NEW-1'] })]
    })
  );
  expect(text(third.mount.querySelector('.mon-plan__total'))).toContain(
    '1개 저장소 중 1개 접수'
  );
});

test('keeps a dismissed terminal rejection closed after reload', async () => {
  const repos = [batchRepo('A', WS_A)];
  /** @param {string} type
   * @param {any} body */
  async function transport(type, body) {
    if (type === 'worker-placement-batch') {
      throw Object.assign(new Error('denied'), { code: 'read_only' });
    }
    return {
      ...batchReply(body),
      ...(body.batch_id
        ? {
            state: 'absent',
            batch_id: body.batch_id,
            issued_at: body.issued_at
          }
        : {})
    };
  }
  const first = setup(repos, transport);
  click(first.mount, '.mon-plan__open');
  await flush();
  click(first.mount, '.mon-plan__apply-all');
  await flush();
  click(first.mount, '.mon-plan__review');
  await flush();
  first.view.clear();

  const second = setup(repos, transport);
  click(second.mount, '.mon-plan__open');
  await flush();

  expect(
    second.send.mock.calls.filter(([type]) => type === 'worker-placement-batch')
  ).toHaveLength(0);
  expect(
    second.mount.querySelector('.mon-plan__apply-repo:enabled')
  ).not.toBeNull();
});

test('restores confirmed placements on a narrow screen without replaying lost replies', async () => {
  vi.stubGlobal('innerWidth', 360);
  const repos = [
    repo('A', 'same', WS_A, {
      placement_batch: 1,
      auto_position: true,
      placement_strategy: 'aggressive'
    }),
    repo('B', 'same', WS_B, {
      placement_batch: 1,
      auto_position: true,
      placement_strategy: 'aggressive'
    }),
    repo('C', 'third', WS_C, {
      placement_batch: 1,
      auto_position: true,
      placement_strategy: 'aggressive'
    })
  ];
  /** @type {any[]} */
  const writes = [];
  /** @param {string} type
   * @param {any} body */
  async function transport(type, body) {
    const common = {
      version: 1,
      server_time: Math.max(NOW, body.issued_at || 0),
      root_dir: body.root_dir,
      batch_id: body.batch_id,
      issued_at: body.issued_at
    };
    if (type === 'worker-placement-batch') {
      writes.push(body);
      throw new Error('lost');
    }
    if (type !== 'worker-placement-batch-status' || !body.batch_id) {
      return { ...common, state: 'none' };
    }
    if (
      body.root_dir === WS_C ||
      (body.root_dir === WS_A &&
        writes.filter((w) => w.root_dir === WS_A).length === 1)
    ) {
      return { ...common, state: 'absent' };
    }
    return {
      ...common,
      state: 'done',
      items:
        body.root_dir === WS_A
          ? [
              {
                id: 'A-1',
                state: 'placed',
                position: { lane: 'parallel', index: 1 }
              }
            ]
          : [{ id: 'B-1', state: 'rejected', reason: 'shared_spec_invalid' }]
    };
  }
  try {
    const first = setup(repos, transport);
    click(first.mount, '.mon-plan__open');
    await flush();
    click(first.mount, '.mon-plan__apply-all');
    click(first.mount, '.mon-plan__apply-all');
    await flush();
    first.view.clear();
    const second = setup(repos, transport);
    click(second.mount, '.mon-plan__open');
    await flush();

    await vi.waitFor(
      () => {
        expect(text(head(second.mount, WS_A))).toContain('신규 등록 1');
        expect(text(head(second.mount, WS_B))).toContain('등록 불가 1');
        expect(text(head(second.mount, WS_C))).toContain('전송 한도 도달');
      },
      { timeout: 2500 }
    );
    expect(text(head(second.mount, WS_B))).toContain('B-1');
    expect(text(second.mount)).not.toContain('0건 넣음');
    const [a, b, c] = writes;
    expect(writes.map((w) => w.root_dir).slice(0, 3)).toEqual([
      WS_A,
      WS_B,
      WS_C
    ]);
    expect(writes.filter((w) => w.root_dir === WS_A)).toEqual([a, a]);
    expect(writes.filter((w) => w.root_dir === WS_B)).toEqual([b]);
    expect(writes.filter((w) => w.root_dir === WS_C)).toEqual([c, c, c]);
    expect(writes[0].batch_id).toBe(writes[1].batch_id);
    expect(Math.abs(writes[0].issued_at - NOW)).toBeLessThan(1000);
  } finally {
    vi.unstubAllGlobals();
  }
});
