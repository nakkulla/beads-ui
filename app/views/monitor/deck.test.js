import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMonitorPipelineStore } from '../../data/monitor-pipeline-store.js';
import {
  createRepoDeck,
  resolveScheduleTimes,
  scheduleChipText
} from './deck.js';

const WS_A = '/tmp/example/repo-a';
const WS_B = '/tmp/example/repo-b';

const CATALOG = {
  runners: {
    claude: { models: { opus: { id: 'opus', efforts: ['low', 'high'] } } },
    codex: { models: { sol: { id: 'gpt-5.6-sol', efforts: ['medium'] } } }
  },
  model_index: { opus: 'claude', sol: 'codex' }
};

const EXECUTION_DEFAULTS = {
  supported: true,
  schema_version: 1,
  session: {
    workflow_mode_default: 'standard',
    review: {
      default: 'codex',
      reviewers: { codex: { model: 'gpt-5.6-sol', effort: 'xhigh' } }
    },
    plan_review: { standard_recommended: 'codex', fast_track_default: 'fable' },
    implementation: {
      default: {
        dispatch: 'delegated',
        runtime: 'codex',
        model: 'sol',
        model_id: 'gpt-5.6-sol',
        effort: 'auto',
        speed: 'default'
      },
      model_catalog: { codex: { sol: 'gpt-5.6-sol' } },
      effort_by_transport: {}
    }
  },
  orchestration: {
    runtime: 'claude',
    model: 'opus',
    model_id: 'opus',
    effort: null,
    speed: 'default'
  }
};

/**
 * A `workspaces_state[]` row carrying every field Phase 1 added.
 *
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function state(patch = {}) {
  return {
    root_dir: WS_A,
    name: 'repo-a',
    issue_prefix: 'A',
    revision: 1,
    slots: 2,
    serial_lane_count: 1,
    auto_advance: false,
    auto_merge: false,
    orchestration_model: null,
    orchestration_effort: null,
    orchestration_speed: null,
    runner_catalog: CATALOG,
    execution_defaults: EXECUTION_DEFAULTS,
    session_defaults: {},
    session_defaults_warnings: [],
    counts: { running: 0, pr_wait: 0, queue: 0, runnable: 0 },
    ...patch
  };
}

/** @type {Array<ReturnType<typeof createRepoDeck>>} */
const active = [];

/**
 * @param {{ rows?: any[], done?: any[], presets?: any, transport?: (type: string, payload: any) => any, repoOps?: Record<string, { operations: any, cleanup_failures: any }>, schedule?: { on_at: number|null, off_at: number|null, missed_on_at: number|null }|null, now?: () => number }} [input]
 */
function setup(input = {}) {
  document.body.innerHTML = '<div id="d"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('d'));
  let rows = input.rows || [state()];
  let schedule = input.schedule ?? null;
  /** @type {Array<[string, any]>} */
  const calls = [];
  const transport = vi.fn(
    async (/** @type {string} */ type, /** @type {any} */ payload) => {
      calls.push([type, payload]);
      return input.transport ? await input.transport(type, payload) : null;
    }
  );
  const gotoWorkerTab = vi.fn();
  const onFocusChange = vi.fn();
  /** @type {string|null} */
  let settings_root = null;
  const openSettings = vi.fn((/** @type {string} */ root_dir) => {
    settings_root = root_dir;
  });
  const closeSettings = vi.fn(() => {
    settings_root = null;
  });
  const openRepoOps = vi.fn();
  const notify = vi.fn();
  const deck = createRepoDeck(mount, {
    notify,
    openSettings,
    closeSettings,
    openRepoOps,
    repoOps: (root_dir) => (input.repoOps || {})[root_dir] || null,
    settingsRoot: () => settings_root,
    workspacesState: () => rows,
    doneItems: () => input.done || [],
    rangeLabel: () => '오늘',
    transport,
    implPresetStore: {
      get: () => input.presets || { revision: 1, presets: [] }
    },
    gotoWorkerTab,
    onFocusChange,
    ...(input.schedule !== undefined
      ? { automationSchedule: { get: () => schedule } }
      : {}),
    ...(input.now ? { now: input.now } : {})
  });
  active.push(deck);
  return {
    mount,
    deck,
    calls,
    transport,
    gotoWorkerTab,
    onFocusChange,
    openSettings,
    closeSettings,
    openRepoOps,
    notify,
    settingsRoot: () => settings_root,
    setRows: (/** @type {any[]} */ next) => {
      rows = next;
    },
    setSchedule: (/** @type {any} */ next) => {
      schedule = next;
    }
  };
}

/**
 * @param {HTMLElement} mount
 * @param {string} selector
 * @returns {HTMLElement}
 */
function el(mount, selector) {
  return /** @type {HTMLElement} */ (mount.querySelector(selector));
}

/**
 * @param {HTMLElement} mount
 * @param {string} selector
 */
function click(mount, selector) {
  el(mount, selector).dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

test('counts wait subjects only in visible repositories using pipeline judgments', () => {
  document.body.innerHTML = '<div id="summary-deck"></div>';
  const mount = /** @type {HTMLElement} */ (
    document.getElementById('summary-deck')
  );
  const reason = {
    kind: 'prerequisite',
    subject: { root_dir: WS_A, bead_id: 'A-1' },
    headline: '선행 대기',
    verdict: 'normal',
    targets: [],
    actions: []
  };
  const deck = createRepoDeck(mount, {
    workspacesState: () => [state()],
    workspaces: () => [
      {
        root_dir: WS_A,
        wait_reasons: [
          reason,
          {
            ...reason,
            kind: 'prerequisite_foreign',
            verdict: 'action_required'
          }
        ]
      },
      {
        root_dir: WS_B,
        wait_reasons: [
          { ...reason, subject: { root_dir: WS_B, bead_id: 'B-1' } }
        ]
      }
    ]
  });
  active.push(deck);

  deck.render();

  expect(
    mount.querySelector(
      '.mon2-deck__total-counts .wait-summary > .worker-kpi__chip'
    )?.textContent
  ).toMatch(/막힘\s*1\s*·\s*⛔\s*1/);
  expect(mount.querySelector('.wait-summary__popover')?.textContent).toContain(
    '선행 1'
  );
  expect(
    mount.querySelector('.wait-summary__popover')?.textContent
  ).not.toContain('B-1');
});

test('omits zero wait summary from the deck', () => {
  const { mount, deck } = setup({ rows: [state()] });

  deck.render();

  expect(mount.querySelector('.wait-summary')).toBeNull();
});

/** Let a switch op and its retry settle. */
async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  while (active.length > 0) {
    active.pop()?.destroy();
  }
});

test('finds idle repositories and opens their settings while folded', () => {
  const { mount, deck, openSettings } = setup({
    rows: [
      state(),
      state({ root_dir: WS_B, name: 'repo-b', auto_advance: true })
    ]
  });
  deck.render();
  click(mount, '[data-act="fold"]');
  click(mount, '[data-act="browse"]');
  expect(
    mount.querySelectorAll('.mon2-deck__catalog .mon2-deck__name')
  ).toHaveLength(1);

  const input = /** @type {HTMLInputElement} */ (
    el(mount, '.mon2-deck__search')
  );
  input.value = ' B ';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  deck.render();
  click(mount, '.mon2-deck__catalog [data-act="gear"]');

  expect(openSettings).toHaveBeenCalledWith(WS_B);
  expect(input.value).toBe(' B ');
  expect(el(mount, '.mon2-deck__strip').hidden).toBe(true);
});

test('restores favorites by repository path after a folded deck remounts', () => {
  const rows = [
    state(),
    state({ root_dir: WS_B, name: 'repo-b', auto_advance: true })
  ];
  const first = setup({ rows });
  first.deck.render();
  click(first.mount, '[data-act="fold"]');
  click(first.mount, '[data-act="browse"]');
  click(first.mount, '[data-view="전체"]');
  click(
    first.mount,
    `.mon2-deck__catalog [data-root-dir="${WS_B}"] [data-act="favorite"]`
  );

  const { mount, deck } = setup({
    rows: [rows[0], { ...rows[1], name: 'renamed' }]
  });
  deck.render();
  click(mount, '[data-act="browse"]');
  click(mount, '[data-view="즐겨찾기"]');

  expect(el(mount, '.mon2-deck__strip').hidden).toBe(true);
  expect(
    Array.from(
      mount.querySelectorAll('.mon2-deck__catalog .mon2-deck__name'),
      (node) => node.textContent
    )
  ).toEqual(['renamed']);
  expect(deck.focusRoot()).toBeNull();
});

test('opens period usage on demand while the repository strip stays folded', () => {
  const { mount, deck } = setup({ done: [{ usage: { input_tokens: 1000 } }] });
  deck.render();
  click(mount, '[data-act="fold"]');
  expect(el(mount, '.mon2-deck__total-tokens').hidden).toBe(true);

  click(mount, '[data-act="usage"]');
  deck.render();

  expect(el(mount, '.mon2-deck__total-tokens').hidden).toBe(false);
  expect(el(mount, '.mon2-deck__strip').hidden).toBe(true);
});

test('shows shared execution values once and names exceptions in settings', () => {
  const { mount, deck } = setup({
    rows: [
      state(),
      state({ root_dir: WS_B, name: 'repo-b' }),
      state({
        root_dir: '/c',
        name: 'repo-c',
        session_defaults: { impl_review_model: 'self' }
      })
    ]
  });
  deck.render();

  click(mount, '[data-act="settings"]');

  expect(el(mount, '.mon2-deck__models').hidden).toBe(false);
  expect(
    mount.querySelectorAll(
      '.mon2-deck__models .mon2-deck__chip[title*="gpt-5.6-sol"]'
    )
  ).not.toHaveLength(0);
  expect(el(mount, '.mon2-deck__models').textContent).toContain('repo-c');
  expect(el(mount, '.mon2-deck__models').textContent).toContain(
    '구현 리뷰 자체 검토'
  );
  expect(el(mount, '.mon2-deck__strip').textContent).not.toContain(
    '구현 리뷰 자체 검토'
  );
  expect(el(mount, '.mon2-deck__gear').title).toContain('공통');
  expect(el(mount, '.mon2-deck__strip').textContent).not.toContain('공통');
  expect(
    mount.querySelector('.mon2-deck__strip .mon2-deck__load-n')
  ).toBeNull();
});

test('pages through cards without losing position or highlight on a push and fold', () => {
  const { mount, deck, setRows } = setup({
    rows: [state(), state({ root_dir: WS_B, name: 'repo-b' })]
  });
  deck.render();
  const strip = el(mount, '.mon2-deck__strip');
  Object.defineProperties(strip, {
    clientWidth: { value: 240 },
    scrollWidth: { value: 480 }
  });
  click(mount, '.mon2-deck__tile');
  click(mount, '[data-act="next"]');
  expect(strip.scrollLeft).toBe(240);

  click(mount, '[data-act="fold"]');
  setRows([state({ revision: 2 }), state({ root_dir: WS_B, name: 'repo-b' })]);
  deck.render();
  click(mount, '[data-act="fold"]');

  expect(el(mount, '.mon2-deck__strip').scrollLeft).toBe(240);
  expect(deck.focusRoot()).toBe(WS_A);
  click(mount, '[data-act="previous"]');
  expect(strip.scrollLeft).toBe(0);
});

test('omits the load when the snapshot lacks the slot capacity', () => {
  const { mount, deck } = setup({ rows: [state({ slots: undefined })] });

  deck.render();

  expect(mount.querySelector('.mon2-deck__load')).toBeNull();
});

describe('createRepoDeck classification (UI-thwe)', () => {
  test('draws a tile for a repo whose only pipeline is runnable candidates', () => {
    const { mount, deck } = setup({
      rows: [
        state({ counts: { running: 0, pr_wait: 0, queue: 0, runnable: 2 } })
      ]
    });

    deck.render();

    expect(el(mount, '.mon2-deck__tile')?.getAttribute('data-root-dir')).toBe(
      WS_A
    );
  });

  test('draws a repo with no pipeline as the same tile', () => {
    const { mount, deck } = setup();

    deck.render();

    expect(el(mount, '.mon2-deck__tile')?.getAttribute('data-root-dir')).toBe(
      WS_A
    );
    expect(el(mount, '.mon2-deck__quiet')).toBe(null);
    expect(el(mount, '.mon2-deck__pill')).toBe(null);
  });

  test('draws every visible repo as a tile in snapshot order', () => {
    const { mount, deck } = setup({
      rows: [
        state({ counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 } }),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          counts: { running: 0, pr_wait: 0, queue: 0, runnable: 0 }
        })
      ]
    });

    deck.render();

    expect(
      Array.from(mount.querySelectorAll('.mon2-deck__tile')).map((tile) =>
        tile.getAttribute('data-root-dir')
      )
    ).toEqual([WS_A, WS_B]);
  });
});

describe('createRepoDeck tile content (§4.2)', () => {
  test('fills one rail cell per running session and dots the rest', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          slots: 3,
          counts: { running: 2, pr_wait: 1, queue: 4, runnable: 0 }
        })
      ]
    });

    deck.render();

    const cells = mount.querySelectorAll('.mon2-deck__tile .mon2-deck__slot');
    expect(cells).toHaveLength(3);
    expect(
      Array.from(cells).map((cell) => cell.classList.contains('is-run'))
    ).toEqual([true, true, false]);
    expect(el(mount, '.mon2-deck__load-n').textContent?.trim()).toBe('2/3');
    expect(
      el(mount, '.mon2-deck__counts').textContent?.replace(/\s+/g, ' ').trim()
    ).toBe('대기 4 · PR 1');
  });

  test('leaves the count line empty when nothing waits', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          slots: 2,
          counts: {
            running: 1,
            pr_wait: 0,
            queue: 0,
            runnable: 0,
            session_active: 0
          }
        })
      ]
    });

    deck.render();

    expect(el(mount, '.mon2-deck__counts').textContent?.trim()).toBe('');
  });

  test('widens the rail past the cap when more sessions run than slots', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          slots: 1,
          counts: { running: 2, pr_wait: 0, queue: 0, runnable: 0 }
        })
      ]
    });

    deck.render();

    expect(
      mount.querySelectorAll('.mon2-deck__tile .mon2-deck__slot')
    ).toHaveLength(2);
  });

  test('renders the orchestration and worker chips from the row projections', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          orchestration_model: 'opus',
          session_defaults: { impl_runtime: 'codex', impl_model: 'sol' },
          counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 }
        })
      ]
    });

    deck.render();

    const chips = Array.from(mount.querySelectorAll('.mon2-deck__chip')).map(
      (chip) => chip.textContent?.replace(/\s+/g, ' ').trim()
    );
    expect(chips[0]).toContain('오케');
    expect(chips[0]).toContain('opus');
    expect(chips[1]).toContain('워커');
    expect(chips[1]).toContain('codex');
    expect(chips[2]).toContain('구현 리뷰');
    expect(chips[2]).toContain('sol');
    expect(
      mount.querySelectorAll('.mon2-deck__chip')[2]?.getAttribute('title')
    ).toContain('gpt-5.6-sol');
  });

  test.each([
    [{ impl_review_model: 'self' }, '구현 리뷰 자체 검토'],
    [{ impl_review_model: 'skip' }, '구현 리뷰 생략']
  ])(
    'renders the resolved implementation review special value %#',
    (defaults, text) => {
      const { mount, deck } = setup({
        rows: [
          state({
            session_defaults: defaults,
            counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 }
          })
        ]
      });

      deck.render();

      expect(mount.textContent).toContain(text);
    }
  );

  test('renders the qf chip from the quick fix orchestration alone', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          quick_fix_orchestration_model: 'opus',
          quick_fix_orchestration_effort: 'high'
        })
      ]
    });

    deck.render();

    const chips = Array.from(mount.querySelectorAll('.mon2-deck__chip')).map(
      (chip) => chip.textContent?.replace(/\s+/g, ' ').trim()
    );
    expect(chips.at(-1)).toBe('qf claude · opus · high');
  });

  test('appends the quick fix impl model to the qf chip when it is set', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          quick_fix_orchestration_model: 'opus',
          quick_fix_orchestration_effort: 'high',
          session_defaults: {
            quick_fix_impl_model: 'sol',
            quick_fix_impl_effort: 'medium'
          }
        })
      ]
    });

    deck.render();

    const qf = Array.from(mount.querySelectorAll('.mon2-deck__chip')).at(-1);
    expect(qf?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'qf claude · opus · high · 구현 5.6-sol medium'
    );
    expect(qf?.getAttribute('title')).toContain(
      '구현 모델: 5.6-sol (quick_fix) (전역)'
    );
  });

  test('omits the chip row entirely on an older server payload (§12)', () => {
    const row = state({
      counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 }
    });
    delete row.session_defaults;
    delete row.execution_defaults;
    const { mount, deck } = setup({ rows: [row] });

    deck.render();

    expect(el(mount, '.mon2-deck__chips')).toBe(null);
    expect(el(mount, '.mon2-deck__tile')).toBeTruthy();
    expect(el(mount, '.mon2-deck__load-n').textContent?.trim()).toBe('1/2');
  });

  test('sends the Worker ↗ click to the repo it belongs to', () => {
    const { mount, deck, gotoWorkerTab } = setup({
      rows: [
        state({ counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 } })
      ]
    });

    deck.render();
    click(mount, '.mon2-deck__tile .mon2-deck__worker');

    expect(gotoWorkerTab).toHaveBeenCalledWith(WS_A);
  });
});

describe('createRepoDeck totals (§4.1)', () => {
  test('adds every repo count and the period completion count', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          counts: { running: 1, pr_wait: 2, queue: 3, runnable: 0 },
          external_wait_count: 2
        }),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          counts: { running: 2, pr_wait: 0, queue: 1, runnable: 0 }
        })
      ],
      done: [{ usage: null }, { usage: null }]
    });

    deck.render();

    expect(
      el(mount, '.mon2-deck__total-counts').textContent?.replace(/\s+/g, ' ')
    ).toContain('실행 3PR 2오늘 완료 2');
  });

  test('shows one token badge per provider with its own tooltip', () => {
    const { mount, deck } = setup({
      done: [
        {
          usage: {
            providers: {
              claude: { subtotal: 1000, breakdown: { input_tokens: 1000 } },
              codex: { subtotal: 2000, breakdown: { input_tokens: 2000 } }
            },
            roles: {}
          }
        }
      ]
    });

    deck.render();

    const badges = Array.from(mount.querySelectorAll('.mon2-deck__tok'));
    expect(badges.map((b) => b.getAttribute('data-provider'))).toEqual([
      'claude',
      'codex'
    ]);
    expect(
      badges[0].querySelector('.tok__full')?.textContent?.replace(/\s+/g, ' ')
    ).toBe('Claude τ 1.0k');
    expect(badges[0].querySelector('.tok__short')?.textContent).toBe(
      'Claude τ 1.0k'
    );
  });

  test('prints one τ on the flat token total', () => {
    const { mount, deck } = setup({
      done: [{ usage: { input_tokens: 1000 } }]
    });

    deck.render();

    expect(el(mount, '.mon2-deck__tok .tok__full').textContent?.trim()).toBe(
      'τ 1.0k'
    );
  });
});

describe('createRepoDeck bulk toggles (UI-h67m3)', () => {
  /** @returns {Record<string, any>[]} */
  function threeRepos() {
    return [
      state({ auto_advance: true, auto_merge: true }),
      state({ root_dir: WS_B, name: 'repo-b', revision: 4 }),
      state({
        root_dir: '/tmp/example/repo-c',
        name: 'repo-c',
        auto_merge: true
      })
    ];
  }

  test('prints the on count out of the visible repos on each button', () => {
    const { mount, deck } = setup({ rows: threeRepos() });

    deck.render();

    const buttons = Array.from(
      mount.querySelectorAll('.mon2-deck__bar .mon2-deck__all-btn'),
      (node) => node.textContent?.replace(/\s+/g, ' ').trim()
    );
    expect(buttons).toEqual(['전체 자동화 1/3', '전체 자동 머지 2/3']);
  });

  test('turns on only the repos that are off', async () => {
    const { mount, deck, calls } = setup({ rows: threeRepos() });

    deck.render();
    click(mount, '[data-act="all-auto"]');
    await settle();
    await settle();

    expect(calls).toEqual([
      [
        'worker-automation-toggle',
        { on: true, root_dir: WS_B, expected_revision: 4 }
      ],
      [
        'worker-automation-toggle',
        { on: true, root_dir: '/tmp/example/repo-c', expected_revision: 1 }
      ]
    ]);
  });

  test('turns every repo off when all are on', async () => {
    const { mount, deck, calls } = setup({
      rows: [
        state({ auto_merge: true }),
        state({ root_dir: WS_B, name: 'repo-b', auto_merge: true })
      ]
    });

    deck.render();
    click(mount, '[data-act="all-merge"]');
    await settle();
    await settle();

    expect(
      calls.map(([type, payload]) => [type, payload.root_dir, payload.on])
    ).toEqual([
      ['worker-merge-auto-toggle', WS_A, false],
      ['worker-merge-auto-toggle', WS_B, false]
    ]);
  });

  test('names every failed repo in one toast', async () => {
    const { mount, deck, notify } = setup({
      rows: [
        state(),
        state({ root_dir: WS_B, name: 'repo-b' }),
        state({ root_dir: '/tmp/example/repo-c', name: 'repo-c' })
      ],
      transport: async (_type, payload) => {
        if (payload.root_dir === WS_B) {
          throw new Error('boom');
        }
        if (payload.root_dir !== WS_A) {
          return [];
        }
        return { applied: true, queue: { revision: 2, auto_advance: true } };
      }
    });

    deck.render();
    click(mount, '[data-act="all-auto"]');
    await settle();
    await settle();

    expect(notify.mock.calls).toEqual([
      ['전체 자동화 저장 실패: repo-b, repo-c']
    ]);
  });
});

describe('createRepoDeck switches (§4.2·§12)', () => {
  test('resumes only the restart-paused workspace with one automation request', async () => {
    const { mount, deck, calls } = setup({
      rows: [
        state({ auto_advance_pause_reason: 'restart' }),
        state({ root_dir: WS_B, name: 'repo-b' })
      ],
      transport: async () => ({
        applied: true,
        queue: { revision: 2, auto_advance: true }
      })
    });
    deck.render();
    expect(
      mount.querySelector('.worker-restart-paused')?.textContent
    ).toContain('재시작 후 자동 진행이 멈췄습니다');

    click(mount, '[data-act="auto"]');
    await settle();

    expect(calls).toEqual([
      [
        'worker-automation-toggle',
        { root_dir: WS_A, on: true, expected_revision: 1 }
      ]
    ]);
    expect(mount.querySelector('.worker-restart-paused')).toBeNull();
  });

  test.each([
    ['old OFF', {}],
    ['plain OFF', { auto_advance_pause_reason: null }],
    ['failed OFF', { auto_advance_pause_reason: null, counts: { failed: 1 } }],
    ['ON', { auto_advance: true, auto_advance_pause_reason: 'restart' }]
  ])(
    'renders %s without a restart notice and follows pipeline patches',
    (_label, fields) => {
      const pipeline = createMonitorPipelineStore();
      pipeline.set([], [state(fields)]);
      const { mount, deck, setRows } = setup({
        rows: pipeline.getWorkspacesState()
      });
      deck.render();
      expect(mount.querySelector('.worker-restart-paused')).toBeNull();

      pipeline.applyPatch({
        seq: 2,
        set: {
          [`state/${WS_A}`]: state({
            revision: 2,
            auto_advance_pause_reason: 'restart'
          })
        },
        unset: []
      });
      setRows(pipeline.getWorkspacesState());
      deck.render();
      const pending = mount.querySelector(
        '.worker-restart-paused'
      )?.textContent;
      pipeline.applyPatch({
        seq: 3,
        set: {
          [`state/${WS_A}`]: state({
            revision: 3,
            auto_advance_pause_reason: null
          })
        },
        unset: []
      });
      setRows(pipeline.getWorkspacesState());
      deck.render();

      expect(pending).toContain('재시작 후 자동 진행이 멈췄습니다');
      expect(mount.querySelector('.worker-restart-paused')).toBeNull();
    }
  );

  /** @returns {ReturnType<typeof setup>} */
  function withActiveRepo(extra = {}) {
    return setup({
      rows: [
        state({
          counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 },
          ...extra
        })
      ]
    });
  }

  test('toggles automation for that repo under its own revision', async () => {
    const { mount, deck, calls } = withActiveRepo();

    deck.render();
    click(mount, '.mon2-deck__auto');
    await settle();

    expect(calls).toEqual([
      [
        'worker-automation-toggle',
        { on: true, root_dir: WS_A, expected_revision: 1 }
      ]
    ]);
  });

  test('toggles auto-merge OFF when the row says it is on', async () => {
    const { mount, deck, calls } = withActiveRepo({ auto_merge: true });

    deck.render();
    click(mount, '.mon2-deck__merge');
    await settle();

    expect(calls[0]).toEqual([
      'worker-merge-auto-toggle',
      { on: false, root_dir: WS_A, expected_revision: 1 }
    ]);
  });

  test('stops a guarded switch at the first settings conflict', async () => {
    const { mount, deck, calls } = setup({
      rows: [
        state({
          queue_actions: 1,
          counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 }
        })
      ],
      transport: async () => ({
        applied: false,
        guarded: true,
        conflict: true,
        queue: { revision: 7 }
      })
    });

    deck.render();
    click(mount, '.mon2-deck__auto');
    await settle();

    expect(calls.map(([, payload]) => payload.expected_revision)).toEqual([1]);
  });

  test('retries a conflicted switch once with the response revision', async () => {
    let seen = 0;
    const { mount, deck, calls } = setup({
      rows: [
        state({ counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 } })
      ],
      transport: async () => {
        seen += 1;
        return seen === 1
          ? { conflict: true, queue: { revision: 7 } }
          : { applied: true, queue: { revision: 8 } };
      }
    });

    deck.render();
    click(mount, '.mon2-deck__auto');
    await settle();

    expect(calls.map(([, payload]) => payload.expected_revision)).toEqual([
      1, 7
    ]);
  });
});

describe('createRepoDeck focus filter (§4.2)', () => {
  /** @returns {ReturnType<typeof setup>} */
  function twoActive() {
    return setup({
      rows: [
        state({ counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 } }),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 }
        })
      ]
    });
  }

  test('exposes each tile as a keyboard-reachable button', () => {
    const { mount, deck } = twoActive();

    deck.render();

    const tile = el(mount, '.mon2-deck__tile');
    expect(tile.getAttribute('role')).toBe('button');
    expect(tile.getAttribute('tabindex')).toBe('0');
  });

  test('reports the clicked repo and marks only that tile', () => {
    const { mount, deck, onFocusChange } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);

    expect(onFocusChange).toHaveBeenCalledWith(WS_A);
    expect(deck.focusRoot()).toBe(WS_A);
    expect(
      el(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`).classList
    ).toContain('is-focus');
    expect(
      el(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"]`).classList
    ).not.toContain('is-focus');
  });

  test('clears the focus when the same tile is clicked again', () => {
    const { mount, deck } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);

    expect(deck.focusRoot()).toBe(null);
  });

  test('toggles the focus from Enter and Space on the tile', () => {
    const { mount, deck } = twoActive();

    deck.render();
    const tile = el(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"]`);
    tile.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    expect(deck.focusRoot()).toBe(WS_B);

    el(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"]`).dispatchEvent(
      new KeyboardEvent('keydown', { key: ' ', bubbles: true })
    );
    expect(deck.focusRoot()).toBe(null);
  });

  test('releases the focus on Escape', () => {
    const { mount, deck, onFocusChange } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );

    expect(deck.focusRoot()).toBe(null);
    expect(onFocusChange).toHaveBeenLastCalledWith(null);
  });

  test('releases the focus when the repo leaves the visible set', () => {
    const { deck, setRows, onFocusChange, mount } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);
    setRows([
      state({
        root_dir: WS_B,
        name: 'repo-b',
        counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 }
      })
    ]);
    deck.render();

    expect(deck.focusRoot()).toBe(null);
    expect(onFocusChange).toHaveBeenLastCalledWith(null);
  });
});

describe('createRepoDeck 레포 설정 진입 (UI-e1ta §7)', () => {
  /** @returns {ReturnType<typeof setup>} */
  function twoActive() {
    return setup({
      rows: [
        state({ counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 } }),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 5,
          counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 }
        })
      ]
    });
  }

  test('opens the settings dialog on the clicked repository', () => {
    const { mount, deck, openSettings } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"] .mon2-deck__gear`);

    expect(openSettings).toHaveBeenCalledWith(WS_B);
  });

  test('builds no inline panel inside the deck', () => {
    const { mount, deck } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"] .mon2-deck__gear`);

    expect(mount.querySelector('.mon2-deck__panel')).toBe(null);
    expect(mount.querySelector('[data-pane-section="worker"]')).toBe(null);
  });

  test('marks the gear as a dialog trigger rather than an expander', () => {
    const { mount, deck } = twoActive();

    deck.render();
    const gear = el(
      mount,
      `.mon2-deck__tile[data-root-dir="${WS_B}"] .mon2-deck__gear`
    );

    expect(gear.getAttribute('aria-haspopup')).toBe('dialog');
    expect(gear.hasAttribute('aria-expanded')).toBe(false);
  });

  test('closes the dialog when the same gear is pressed again', () => {
    const { mount, deck, closeSettings } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"] .mon2-deck__gear`);
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"] .mon2-deck__gear`);

    expect(closeSettings).toHaveBeenCalledTimes(1);
  });

  test('closes the dialog when the open repository leaves the list', () => {
    const { mount, deck, closeSettings, setRows } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_B}"] .mon2-deck__gear`);
    setRows([
      state({ counts: { running: 1, pr_wait: 0, queue: 0, runnable: 0 } })
    ]);
    deck.render();

    expect(closeSettings).toHaveBeenCalled();
  });

  test('destroy empties the mount and stops listening for Escape', async () => {
    const { mount, deck } = twoActive();

    deck.render();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);
    deck.destroy();
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );

    expect(mount.children).toHaveLength(0);
  });
});

describe('createRepoDeck 저장소 작업 배지 (UI-f2sy §7)', () => {
  const FAILED_CARD = {
    operation_id: 'op-1',
    kind: 'deploy',
    state: 'failed',
    dismissed: false,
    superseded_by: null
  };

  /**
   * @param {Record<string, { operations: any, cleanup_failures: any }>} repo_ops
   * @returns {ReturnType<typeof setup>}
   */
  function twoRepos(repo_ops) {
    return setup({
      rows: [state(), state({ root_dir: WS_B, name: 'repo-b', revision: 5 })],
      repoOps: repo_ops
    });
  }

  /**
   * @param {HTMLElement} mount
   * @param {string} root_dir
   * @returns {HTMLElement|null}
   */
  function badgeOf(mount, root_dir) {
    return mount.querySelector(
      `.mon2-deck__tile[data-root-dir="${root_dir}"] [data-act="repo-ops"]`
    );
  }

  test('lists each repository needing attention once while the strip stays folded', () => {
    const { mount, deck, setRows, openRepoOps } = twoRepos({
      [WS_A]: { operations: [FAILED_CARD], cleanup_failures: [] }
    });
    deck.render();
    click(mount, '[data-act="fold"]');

    click(mount, '[data-act="attention"]');
    expect(el(mount, '[data-act="attention"]').textContent).toContain(
      '확인 필요 2'
    );
    setRows([
      state({ auto_advance: true }),
      state({ root_dir: WS_B, name: 'repo-b', auto_advance: true })
    ]);
    deck.render();
    click(mount, '.mon2-deck__catalog [data-act="repo-ops"]');

    expect(el(mount, '[data-act="attention"]').textContent).toContain(
      '확인 필요 1'
    );
    expect(openRepoOps).toHaveBeenCalledWith(WS_A);
    expect(el(mount, '.mon2-deck__strip').hidden).toBe(true);
  });

  test('draws the unresolved count of failed operations and stopped cleanups', () => {
    const { mount, deck } = twoRepos({
      [WS_A]: {
        operations: [FAILED_CARD],
        cleanup_failures: [{ bead_id: 'A-1' }]
      }
    });

    deck.render();

    expect(badgeOf(mount, WS_A)?.textContent?.trim()).toBe('⚠ 2');
  });

  test('draws no badge when every failure is already resolved', () => {
    const { mount, deck } = twoRepos({
      [WS_A]: {
        operations: [{ ...FAILED_CARD, dismissed: true }],
        cleanup_failures: []
      }
    });

    deck.render();

    expect(badgeOf(mount, WS_A)).toBeNull();
  });

  test('draws no badge for a repository without pipeline material', () => {
    const { mount, deck } = twoRepos({
      [WS_A]: { operations: [FAILED_CARD], cleanup_failures: [] }
    });

    deck.render();

    expect(badgeOf(mount, WS_B)).toBeNull();
  });

  test('opens the repository timeline drawer from the clicked tile', () => {
    const { mount, deck, openRepoOps } = twoRepos({
      [WS_A]: { operations: [FAILED_CARD], cleanup_failures: [] },
      [WS_B]: { operations: [FAILED_CARD], cleanup_failures: [] }
    });

    deck.render();
    click(
      mount,
      `.mon2-deck__tile[data-root-dir="${WS_B}"] [data-act="repo-ops"]`
    );

    expect(openRepoOps).toHaveBeenCalledWith(WS_B);
  });

  test('keeps the focus filter untouched when the badge is clicked', () => {
    const { mount, deck, onFocusChange } = twoRepos({
      [WS_A]: { operations: [FAILED_CARD], cleanup_failures: [] }
    });

    deck.render();
    click(
      mount,
      `.mon2-deck__tile[data-root-dir="${WS_A}"] [data-act="repo-ops"]`
    );

    expect(onFocusChange).not.toHaveBeenCalled();
  });
});

describe('createRepoDeck 세션 counts (UI-yrzu §8)', () => {
  test('says nothing about sessions when a repo has none', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          counts: {
            running: 1,
            pr_wait: 0,
            queue: 2,
            runnable: 0,
            session_active: 0
          }
        })
      ]
    });

    deck.render();

    expect(el(mount, '.mon2-deck__counts').textContent).not.toContain('세션');
    expect(el(mount, '.mon2-deck__total-counts').textContent).not.toContain(
      '세션'
    );
  });

  test('adds the session count to a repo tile and to the totals', () => {
    const { mount, deck } = setup({
      rows: [
        state({
          counts: {
            running: 1,
            pr_wait: 0,
            queue: 2,
            runnable: 0,
            session_active: 2
          }
        }),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          counts: {
            running: 0,
            pr_wait: 0,
            queue: 0,
            runnable: 0,
            session_active: 1
          }
        })
      ]
    });

    deck.render();

    const tiles = Array.from(mount.querySelectorAll('.mon2-deck__counts'));
    expect(tiles[0].textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '대기 2 · 세션 2'
    );
    expect(
      el(mount, '.mon2-deck__total-counts').textContent?.replace(/\s+/g, ' ')
    ).toContain('실행 1PR 0오늘 완료 0세션 3');
  });

  test('omits the session count for an older server that sends no key', () => {
    const { mount, deck } = setup({
      rows: [state({ counts: { running: 1, pr_wait: 0, queue: 0 } })]
    });

    deck.render();

    expect(el(mount, '.mon2-deck__counts').textContent).not.toContain('세션');
  });
});

describe('repo deck info row without a health group (UI-yu2o)', () => {
  test('draws no health group even when a row still carries repo_health', () => {
    const { mount, deck } = setup({
      rows: [state({ repo_health: { state: 'unknown' } })]
    });

    deck.render();

    expect(el(mount, '.mon2-deck__health')).toBe(null);
    expect(mount.textContent).not.toContain('건강 점검');
  });

  test('keeps the repo operation area first and unshrinkable in the info row', () => {
    const { mount, deck } = setup();
    deck.render();
    const css = readFileSync(
      path.resolve(process.cwd(), 'app/styles.css'),
      'utf8'
    );

    const children = Array.from(
      el(mount, '.mon2-deck__tile-ft').children,
      (node) => node.className.split(' ')[0]
    );
    const ops_rule = css.slice(css.indexOf('.mon2-deck__ops {'));
    const row_rule = css.slice(css.indexOf('.mon2-deck__tile-ft {'));

    expect(children[0]).toBe('mon2-deck__ops');
    expect(ops_rule.slice(0, ops_rule.indexOf('}'))).toContain(
      'flex: 0 0 auto'
    );
    expect(row_rule.slice(0, row_rule.indexOf('}'))).toContain(
      'flex-wrap: wrap'
    );
  });
});

describe('createRepoDeck automation schedule (UI-c4ic3)', () => {
  const NOW = new Date(2026, 11, 1, 10, 0).getTime();
  const EMPTY = { on_at: null, off_at: null, missed_on_at: null };

  /**
   * @param {HTMLElement} mount
   * @param {string} which
   * @param {string} value
   */
  function fill(mount, which, value) {
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector(`input[data-sched="${which}"]`)
    );
    input.value = value;
  }

  test('draws no schedule button for an older server without a schedule', () => {
    const { mount, deck } = setup();

    deck.render();

    expect(mount.querySelector('[data-act="schedule"]')).toBeNull();
  });

  test('sends the resolved absolute times from the schedule form', async () => {
    const { mount, deck, calls } = setup({ schedule: EMPTY, now: () => NOW });
    deck.render();
    click(mount, '[data-act="schedule"]');
    fill(mount, 'on', '02:00');
    fill(mount, 'off', '08:00');

    click(mount, '[data-act="schedule-save"]');
    await settle();

    expect(calls).toEqual([
      [
        'automation-schedule-set',
        {
          on_at: new Date(2026, 11, 2, 2, 0).getTime(),
          off_at: new Date(2026, 11, 2, 8, 0).getTime()
        }
      ]
    ]);
  });

  test('refuses an empty form with a toast and sends nothing', async () => {
    const { mount, deck, calls, notify } = setup({
      schedule: EMPTY,
      now: () => NOW
    });
    deck.render();
    click(mount, '[data-act="schedule"]');

    click(mount, '[data-act="schedule-save"]');
    await settle();

    expect(calls).toEqual([]);
    expect(notify.mock.calls).toEqual([
      ['켜기나 끄기 시각을 하나 이상 적어 주세요']
    ]);
  });

  test('shows the pending schedule chip and cancels it from its ✕', async () => {
    const { mount, deck, calls } = setup({
      schedule: {
        on_at: new Date(2026, 11, 2, 2, 0).getTime(),
        off_at: new Date(2026, 11, 2, 8, 0).getTime(),
        missed_on_at: null
      }
    });
    deck.render();
    const chip = el(mount, '.mon2-deck__sched-chip');

    click(mount, '[data-act="schedule-cancel"]');
    await settle();

    expect(chip.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '⏰ 02:00 켜짐 · 08:00 꺼짐 ✕'
    );
    expect(calls).toEqual([['automation-schedule-cancel', {}]]);
  });

  test('cancels the remaining schedule before a bulk automation click', async () => {
    const { mount, deck, calls } = setup({
      schedule: { ...EMPTY, off_at: new Date(2026, 11, 2, 8, 0).getTime() }
    });
    deck.render();

    click(mount, '[data-act="all-auto"]');
    await settle();
    await settle();

    expect(calls.map(([type]) => type)).toEqual([
      'automation-schedule-cancel',
      'worker-automation-toggle'
    ]);
  });

  test('cancels before a bulk automation click even with no schedule shown', async () => {
    const { mount, deck, calls } = setup({ schedule: EMPTY });
    deck.render();

    click(mount, '[data-act="all-auto"]');
    await settle();
    await settle();

    expect(calls.map(([type]) => type)).toEqual([
      'automation-schedule-cancel',
      'worker-automation-toggle'
    ]);
  });

  test('leaves every repo alone when the schedule cancel fails', async () => {
    const { mount, deck, calls, notify } = setup({
      schedule: { ...EMPTY, off_at: new Date(2026, 11, 2, 8, 0).getTime() },
      transport: async (/** @type {string} */ type) => {
        if (type === 'automation-schedule-cancel') {
          throw new Error('schedule write failed');
        }
        return null;
      }
    });
    deck.render();

    click(mount, '[data-act="all-auto"]');
    await settle();
    await settle();

    expect(calls.map(([type]) => type)).toEqual(['automation-schedule-cancel']);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test('keeps the schedule when only the merge bulk toggle is clicked', async () => {
    const { mount, deck, calls } = setup({
      schedule: { ...EMPTY, off_at: new Date(2026, 11, 2, 8, 0).getTime() }
    });
    deck.render();

    click(mount, '[data-act="all-merge"]');
    await settle();
    await settle();

    expect(calls.map(([type]) => type)).toEqual(['worker-merge-auto-toggle']);
  });
});

describe('resolveScheduleTimes (UI-c4ic3)', () => {
  const NOW = new Date(2026, 11, 1, 10, 0).getTime();

  test('resolves a later time to today', () => {
    const result = resolveScheduleTimes('11:30', '', NOW);

    expect(result).toEqual({
      ok: true,
      on_at: new Date(2026, 11, 1, 11, 30).getTime(),
      off_at: null
    });
  });

  test('places the turn-off after the turn-on across midnight', () => {
    const result = resolveScheduleTimes('23:00', '01:00', NOW);

    expect(result).toEqual({
      ok: true,
      on_at: new Date(2026, 11, 1, 23, 0).getTime(),
      off_at: new Date(2026, 11, 2, 1, 0).getTime()
    });
  });

  test('resolves an off-only schedule from now', () => {
    const result = resolveScheduleTimes('', '09:00', NOW);

    expect(result).toEqual({
      ok: true,
      on_at: null,
      off_at: new Date(2026, 11, 2, 9, 0).getTime()
    });
  });

  test('refuses the same time for both', () => {
    const result = resolveScheduleTimes('02:00', '02:00', NOW);

    expect(result).toEqual({
      ok: false,
      reason: '켜기와 끄기 시각이 같습니다'
    });
  });
});

describe('scheduleChipText (UI-c4ic3)', () => {
  test('names a missed turn-on before the pending turn-off', () => {
    const text = scheduleChipText({
      on_at: null,
      off_at: new Date(2026, 11, 2, 8, 0).getTime(),
      missed_on_at: new Date(2026, 11, 2, 2, 0).getTime()
    })?.text;

    expect(text).toBe('⏰ 놓친 예약 02:00 켜짐 · 08:00 꺼짐');
  });

  test('returns null when nothing is pending or missed', () => {
    const chip = scheduleChipText({
      on_at: null,
      off_at: null,
      missed_on_at: null
    });

    expect(chip).toBeNull();
  });
});
