import process from 'node:process';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_PROBLEM_CRITERIA } from '../../utils/compare-problem-criteria.js';
import { createCompareView } from './index.js';

test('selects a matrix cell and reuses its result for the ranking', async () => {
  const pairs = ['sol', 'astra'].map((implementation, index) =>
    comparisonGroup({
      key: implementation,
      name: 'opus → ' + implementation,
      orchestrator: 'opus',
      implementation,
      direct: false,
      n: 5 - index,
      effort_groups: [],
      version_groups: []
    })
  );
  const { root, view, transport } = mountComparison({ pairs });

  await view.refresh();
  const cells = root.querySelectorAll('button.cmp-matrix-cell');
  expect(cells).toHaveLength(2);
  /** @type {HTMLButtonElement} */ (cells[1]).click();

  expect(root.querySelector('.cmp-pair-detail h3')?.textContent).toContain(
    'astra'
  );
  expect(
    root.querySelectorAll('.cmp-matrix-cell[aria-pressed=true]')
  ).toHaveLength(1);
  root
    .querySelector('button[data-view=ranking]')
    ?.dispatchEvent(new MouseEvent('click'));
  expect(root.querySelector('.cmp-ranking')).not.toBeNull();
  expect(transport).toHaveBeenCalledTimes(1);
});

test('renders role evidence after filtering and drops a late combined response', async () => {
  const attribution = {
    status: 'unconfirmed',
    sources: [],
    reviewers: [
      {
        model: 'sonnet',
        versions: ['claude-sonnet-5'],
        effort: 'medium',
        source: 'observation'
      }
    ]
  };
  const task = comparisonTask({ attribution });
  const { root, view, transport, snapshot } = mountComparison({
    pairs: [],
    tasks: [task],
    filter_options: {
      orchestrator_versions: [{ name: 'claude-opus-5', count: 1 }]
    }
  });
  let release = () => {};
  await view.refresh();
  /** @param {string} selector */
  const click = (selector) =>
    /** @type {HTMLElement} */ (root.querySelector(selector)).click();
  click('.cmp-disclosure button');
  transport.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve({ payload: { ...snapshot, tasks: [task, task] } });
      })
  );

  click('.cmp-disclosure button:nth-child(2)');
  click('[data-pick=orchestrator_versions] input');
  await settle();
  release();
  await settle();

  expect(transport).toHaveBeenLastCalledWith(
    'get-compare',
    expect.objectContaining({ orchestrator_versions: ['claude-opus-5'] })
  );
  expect(root.querySelectorAll('.cmp-task-evidence')).toHaveLength(1);
  expect(root.querySelector('.cmp-task-evidence')?.textContent).toContain(
    'claude-sonnet-5'
  );
});
/** Let every pending microtask and timer-0 callback run. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** @param {Record<string, any>} [overrides] */
function comparisonGroup(overrides = {}) {
  return {
    key: 'impl_model:opus → sol',
    name: 'opus → sol',
    n: 4,
    session_count: 6,
    landed: 2,
    judged: 3,
    in_flight: 1,
    landing_rate: 2 / 3,
    problem_count: 2,
    problem_rate: 0.5,
    problems: { failed: 1, retry: 1, review: 0, human: 1 },
    duration_ms: { mean: 120000, median: 60000, sample: 4, total: 4 },
    cost_usd: { mean: 2, median: 1, sample: 3, total: 4, partial_count: 1 },
    first_finished_at: Date.parse('2026-10-01T12:00:00Z'),
    last_finished_at: Date.parse('2026-10-10T12:00:00Z'),
    reviewers: [{ name: 'codex · high', count: 4 }],
    first_review: {
      sample: 0,
      passed: 0,
      rate: null,
      inferred: 0,
      unknown: 0,
      findings_sample: 0,
      blocking_mean: null,
      reviewers: []
    },
    coverage: {
      sample: 0,
      reviewers: [],
      met: 0,
      partial: 0,
      missing: 0,
      rate: null,
      partial_mean: null,
      missing_mean: null
    },
    best: ['landing', 'duration', 'cost'],
    eligible: true,
    task_keys: ['task-1'],
    ...overrides
  };
}

/** One session row in the existing session-row shape. */
function sessionRow() {
  return {
    attempt_id: 'session-1',
    bead_id: 'UI-one',
    title: '긴 제목의 세션',
    outcome: {
      kind: 'landed',
      evidence: 'closed',
      pr_url: 'https://github.com/a/b/pull/291'
    },
    verify: 'pass',
    duration_ms: 60000,
    finished_at: 1750000000000,
    usage: { total_cost_usd: 2 },
    problems: {
      failed: false,
      retry: true,
      review: true,
      human: true,
      evidence: {
        retry: {
          origin: 'original-1',
          kind: 'resume',
          cause: null,
          env: false
        },
        review: { round: 2, blocking: 1, minor: 3 },
        human: ['승인 대기', '재개']
      }
    },
    preset: { deviated_keys: ['impl_effort'] }
  };
}

/**
 * One task row; `sessions` holds its session rows.
 *
 * @param {Record<string, any>} [overrides]
 */
function comparisonTask(overrides = {}) {
  return {
    key: 'task-1',
    bead_id: 'UI-one',
    root_dir: '/repo',
    title: '긴 제목의 작업',
    outcome: {
      kind: 'landed',
      evidence: 'closed',
      pr_url: 'https://github.com/a/b/pull/291'
    },
    verify: 'pass',
    session_count: 1,
    duration_ms: 60000,
    usage: { total_cost_usd: 2 },
    reviewer: 'codex',
    first_review: null,
    problems: {},
    sessions: [sessionRow()],
    ...overrides
  };
}

/**
 * Mount the view over a fixed snapshot. A `rows` entry becomes the session
 * list of the one default task.
 *
 * @param {Record<string, any>} [payload]
 */
function mountComparison(payload = {}) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const { rows, ...rest } = payload;
  const snapshot = {
    summary: comparisonGroup(),
    groups: [comparisonGroup()],
    tasks: [comparisonTask(rows ? { sessions: rows } : {})],
    filter_options: { orchestrators: [], reviewers: [] },
    workspaces: [{ root_dir: '/repo', name: '저장소 A' }],
    warnings: /** @type {string[]} */ ([]),
    criteria: {
      effective: DEFAULT_PROBLEM_CRITERIA,
      is_default: true,
      baselines: {
        duration_ms: { median: 60000, sample: 5, active: true },
        cost_usd: {
          median: 1,
          sample: 5,
          active: true,
          partial_count: 0
        }
      }
    },
    ...rest
  };
  const transport = vi.fn(async () => ({ payload: snapshot }));
  const gotoIssue = vi.fn();
  const view = createCompareView(root, { transport, gotoIssue });
  return { root, view, transport, gotoIssue, snapshot };
}

/**
 * Open the first group and then its first task, so its sessions show.
 *
 * @param {HTMLElement} root
 */
function openSessions(root) {
  /** @type {HTMLButtonElement} */ (root.querySelector('.cmp-expand')).click();
  /** @type {HTMLButtonElement} */ (
    root.querySelector('.cmp-task__head')
  ).click();
}

/**
 * @param {HTMLElement} root
 * @param {string} label
 * @param {string} value
 */
function changeSelect(root, label, value) {
  const field = Array.from(root.querySelectorAll('.cmp-filter')).find(
    (element) =>
      element.querySelector('.cmp-filter__label')?.textContent === label
  );
  const select = /** @type {HTMLSelectElement} */ (
    field?.querySelector('select')
  );
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * @param {HTMLElement} root
 * @param {'시작일'|'종료일'} label
 * @param {string} value
 */
function changeDate(root, label, value) {
  const input = /** @type {HTMLInputElement} */ (
    root.querySelector(`.cmp-filter__date[aria-label="${label}"]`)
  );
  input.value = value;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('compare snapshot reuse', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
  });

  test('shows the previous table only when returning to the same condition', async () => {
    const { root, view, transport, snapshot } = mountComparison();
    await view.refresh();
    /** @type {(value: any) => void} */
    let reply = () => {};
    transport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        })
    );

    changeSelect(root, '기간', '7d');
    expect(root.querySelector('.cmp-grid')).toBeNull();
    expect(root.querySelector('.cmp-head__summary')?.textContent).not.toContain(
      '작업 4건'
    );
    reply({ payload: { ...snapshot, tasks: [], groups: [] } });
    await settle();
    transport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        })
    );
    changeSelect(root, '기간', '30d');

    expect(root.querySelector('.cmp-grid')).not.toBeNull();
    expect(root.querySelector('[role="status"]')?.textContent).toContain(
      '갱신 중'
    );
    reply({ payload: snapshot });
    await settle();
  });

  test('keeps a successful table and its time when refresh fails', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    const first = root.querySelector('[role="status"]')?.textContent;
    transport.mockRejectedValueOnce(new Error('offline'));

    await view.refresh();

    expect(root.querySelector('.cmp-grid')).not.toBeNull();
    expect(root.querySelector('[role="status"]')?.textContent).toBe(first);
    expect(root.querySelector('[role="alert"] button')?.textContent).toContain(
      '새로고침'
    );
  });

  test('rejects a reply received after leaving the tab', async () => {
    const { root, view, transport, snapshot } = mountComparison();
    /** @type {(value: any) => void} */
    let reply = () => {};
    transport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        })
    );
    view.load();
    view.pause();

    reply({ payload: snapshot });
    await settle();

    expect(root.querySelector('.cmp-grid')).toBeNull();
  });

  test('keeps the reentry result when the previous request rejects', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    /** @type {(reason: Error) => void} */
    let fail = () => {};
    transport.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        })
    );
    const old = view.refresh();
    view.pause();
    view.load();
    await settle();

    fail(new Error('previous visit'));
    await old;

    expect(root.querySelector('.cmp-grid')).not.toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  test('drops previous conditions after the default criteria change', async () => {
    const { root, view, transport, snapshot } = mountComparison();
    await view.refresh();
    transport.mockResolvedValueOnce({
      payload: {
        ...snapshot,
        criteria: {
          ...snapshot.criteria,
          effective: {
            ...DEFAULT_PROBLEM_CRITERIA,
            retry: {
              ...DEFAULT_PROBLEM_CRITERIA.retry,
              on: !DEFAULT_PROBLEM_CRITERIA.retry.on
            }
          }
        }
      }
    });
    changeSelect(root, '기간', '7d');
    await settle();
    transport.mockImplementationOnce(() => new Promise(() => {}));

    changeSelect(root, '기간', '30d');

    expect(root.querySelector('.cmp-grid')).toBeNull();
  });

  test('evicts the oldest of nine successful conditions', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    changeSelect(root, '기간', 'custom');
    await settle();
    for (let day = 1; day <= 7; day += 1) {
      changeDate(root, '시작일', '2026-12-0' + day);
      await settle();
    }
    transport.mockImplementationOnce(() => new Promise(() => {}));

    changeSelect(root, '기간', '30d');

    expect(root.querySelector('.cmp-grid')).toBeNull();
  });

  test('invalidates retained tables when the visible workspace set changes', async () => {
    const { root, view, transport } = mountComparison();
    view.setWorkspaceScope(['/repo']);
    await view.refresh();
    transport.mockImplementationOnce(() => new Promise(() => {}));

    view.setWorkspaceScope(['/repo', '/other']);

    expect(root.querySelector('.cmp-grid')).toBeNull();
  });

  test('clears a retained table when its refresh returns no tasks', async () => {
    const { root, view, transport, snapshot } = mountComparison();
    await view.refresh();
    transport.mockResolvedValueOnce({
      payload: { ...snapshot, tasks: [], groups: [] }
    });

    await view.refresh();

    expect(root.querySelector('.cmp-grid')).toBeNull();
    expect(root.textContent).toContain('견줄 수 없습니다');
  });

  test('keeps a destroyed view empty when a request finishes', async () => {
    const { root, view, transport, snapshot } = mountComparison();
    /** @type {(value: any) => void} */
    let reply = () => {};
    transport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        })
    );
    const refreshing = view.refresh();

    view.destroy();
    reply({ payload: snapshot });
    await refreshing;

    expect(root.textContent).toBe('');
  });

  test('drops an oversized snapshot when leaving its condition', async () => {
    const { root, view, transport, snapshot } = mountComparison();
    transport.mockResolvedValueOnce({
      payload: { ...snapshot, warnings: ['x'.repeat(8 * 1024 * 1024)] }
    });
    await view.refresh();
    expect(root.querySelector('.cmp-grid')).not.toBeNull();
    changeSelect(root, '기간', '7d');
    await settle();
    transport.mockImplementationOnce(() => new Promise(() => {}));

    changeSelect(root, '기간', '30d');

    expect(root.querySelector('.cmp-grid')).toBeNull();
  });
});

describe('compare group cards', () => {
  test('shows the observed versions and moves each expanded task into its effort row', async () => {
    const effort = comparisonGroup({ key: 'effort', name: 'high' });
    const version = comparisonGroup({
      key: 'version',
      name: 'claude-opus-5-5 → gpt-6.2-sol',
      children: [effort],
      version_reviewers: ['gpt-6.3-astra']
    });
    const { root, view } = mountComparison({
      groups: [comparisonGroup({ version_groups: [version] })]
    });
    await view.refresh();

    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('[data-group-key="version"] .cmp-expand')
    ).click();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('[data-group-key="effort"] .cmp-expand')
    ).click();

    expect(root.textContent).toContain('claude-opus-5-5 → gpt-6.2-sol');
    expect(root.textContent).toContain('gpt-6.3-astra');
    expect(root.querySelectorAll('.cmp-task')).toHaveLength(1);
    expect(
      root.querySelector('[data-group-key="effort"] .cmp-task')
    ).not.toBeNull();
  });

  beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
  });

  test('renders the short and custom comparison periods', () => {
    const { root } = mountComparison();
    const period = Array.from(root.querySelectorAll('.cmp-filter')).find(
      (element) =>
        element.querySelector('.cmp-filter__label')?.textContent === '기간'
    );
    const labels = Array.from(period?.querySelectorAll('option') ?? []).map(
      (option) => option.textContent?.trim()
    );

    expect(labels).toEqual([
      '오늘',
      '최근 2일',
      '최근 3일',
      '최근 7일',
      '최근 30일',
      '전체',
      '직접 지정'
    ]);
  });

  test('renders two date inputs for a custom period', async () => {
    const { root } = mountComparison();

    changeSelect(root, '기간', 'custom');
    await settle();

    expect(root.querySelectorAll('.cmp-filter__date')).toHaveLength(2);
    expect(root.querySelector('[aria-label="시작일"]')).not.toBeNull();
    expect(root.querySelector('[aria-label="종료일"]')).not.toBeNull();
  });

  test('omits date inputs for a preset period', () => {
    const { root } = mountComparison();

    expect(root.querySelector('.cmp-filter__date')).toBeNull();
  });

  test('hides the previous table and skips a reversed custom request', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    changeSelect(root, '기간', 'custom');
    await settle();
    changeDate(root, '시작일', '2026-09-10');
    await settle();
    const calls_before_error = transport.mock.calls.length;

    changeDate(root, '종료일', '2026-09-01');
    await settle();

    expect(transport).toHaveBeenCalledTimes(calls_before_error);
    expect(root.querySelector('.cmp-filter__error')?.textContent).toContain(
      '시작일이 종료일보다 늦습니다'
    );
    expect(root.querySelector('.cmp-card')).toBeNull();
  });

  test('sends valid custom dates as epoch boundaries', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    changeSelect(root, '기간', 'custom');
    await settle();
    changeDate(root, '시작일', '2026-09-01');
    await settle();

    changeDate(root, '종료일', '2026-09-10');
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({
        range: 'custom',
        since: new Date(2026, 8, 1, 0, 0, 0, 0).getTime(),
        until: new Date(2026, 8, 11, 0, 0, 0, 0).getTime()
      })
    );
  });

  test('uses the next local midnight as the exclusive end boundary', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    changeSelect(root, '기간', 'custom');
    await settle();

    changeDate(root, '종료일', '2026-09-10');
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({
        since: null,
        until: new Date(2026, 8, 11, 0, 0, 0, 0).getTime()
      })
    );
  });

  test('resets the exclusive end boundary after a midnight DST transition', async () => {
    const original_tz = process.env.TZ;
    process.env.TZ = 'America/Santiago';
    try {
      const { root, view, transport } = mountComparison();
      await view.refresh();
      changeSelect(root, '기간', 'custom');
      await settle();

      changeDate(root, '종료일', '2026-09-06');
      await settle();

      expect(transport).toHaveBeenLastCalledWith(
        'get-compare',
        expect.objectContaining({
          until: new Date(2026, 8, 7, 0, 0, 0, 0).getTime()
        })
      );
    } finally {
      if (original_tz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = original_tz;
      }
    }
  });

  test.each([
    ['2026-09-01', '2026-09-10', '2026-09-01 ~ 2026-09-10'],
    ['2026-09-01', '', '2026-09-01 이후'],
    ['', '2026-09-10', '2026-09-10까지'],
    ['', '', '전체 기간']
  ])(
    'summarizes custom dates %s to %s',
    async (start_date, end_date, expected) => {
      const { root, view } = mountComparison();
      await view.refresh();
      changeSelect(root, '기간', 'custom');
      await settle();
      if (start_date !== '') {
        changeDate(root, '시작일', start_date);
        await settle();
      }
      if (end_date !== '') {
        changeDate(root, '종료일', end_date);
        await settle();
      }

      expect(
        root
          .querySelector('.cmp-head__summary')
          ?.textContent?.replace(/\s+/gu, ' ')
      ).toContain(expected);
    }
  );

  test('restores a stored comparison preset', async () => {
    localStorage.setItem('bdui.compare.range', '2d');
    const { view, transport } = mountComparison();

    await view.refresh();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({ range: '2d' })
    );
  });

  test('falls back to thirty days for a stored custom period', async () => {
    localStorage.setItem('bdui.compare.range', 'custom');
    const { view, transport } = mountComparison();

    await view.refresh();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({ range: '30d' })
    );
  });

  test('renders effective criteria and marks a customized response', async () => {
    const effective = structuredClone(DEFAULT_PROBLEM_CRITERIA);
    effective.failed.on = false;
    const { root, view } = mountComparison({
      criteria: {
        effective,
        is_default: false,
        baselines: {
          duration_ms: { median: 60000, sample: 5, active: true },
          cost_usd: { median: 1, sample: 5, active: true, partial_count: 0 }
        }
      }
    });

    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();

    expect(
      root
        .querySelector('.cmp-criteria summary')
        ?.textContent?.replace(/\s+/gu, ' ')
        .trim()
    ).toBe('문제 기준 ●');
    expect(
      /** @type {HTMLInputElement} */ (
        root.querySelector('.cmp-criteria__row input')
      ).checked
    ).toBe(false);
    expect(
      root.querySelector('[data-metric="problem"]')?.textContent
    ).toContain('기준 조정됨');
    expect(root.querySelector('.cmp-segment--failed')).toBeNull();
  });

  test('stores a checkbox change and sends criteria on the next request', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();
    const failed = /** @type {HTMLInputElement} */ (
      root.querySelector('.cmp-criteria__row input')
    );

    failed.click();
    await settle();

    expect(
      JSON.parse(localStorage.getItem('bdui.compare.problem_criteria') ?? '{}')
        .failed.on
    ).toBe(false);
    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({
        problem_criteria: expect.objectContaining({ failed: { on: false } })
      })
    );
    expect(
      /** @type {HTMLDetailsElement} */ (root.querySelector('.cmp-criteria'))
        .open
    ).toBe(true);
  });

  test('clamps a factor before storing and requesting', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();
    const inputs = root.querySelectorAll('.cmp-criteria__number');
    const duration = /** @type {HTMLInputElement} */ (inputs[3]);

    duration.value = '20';
    duration.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({
        problem_criteria: expect.objectContaining({
          duration: { on: true, factor: 10 }
        })
      })
    );
  });

  test('stores an emptied review threshold as null', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();
    const round = /** @type {HTMLInputElement} */ (
      root.querySelector('.cmp-criteria__number')
    );

    round.value = '';
    round.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({
        problem_criteria: expect.objectContaining({
          review: expect.objectContaining({ round_min: null })
        })
      })
    );
  });

  test('removes storage and omits criteria when resetting', async () => {
    localStorage.setItem(
      'bdui.compare.problem_criteria',
      JSON.stringify({ failed: { on: false } })
    );
    const effective = structuredClone(DEFAULT_PROBLEM_CRITERIA);
    effective.failed.on = false;
    const { root, view, transport } = mountComparison({
      criteria: {
        effective,
        is_default: false,
        baselines: {
          duration_ms: { median: null, sample: 0, active: false },
          cost_usd: { median: null, sample: 0, active: false, partial_count: 0 }
        }
      }
    });
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();

    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-criteria__reset')
    ).click();
    await settle();

    expect(localStorage.getItem('bdui.compare.problem_criteria')).toBeNull();
    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.not.objectContaining({ problem_criteria: expect.anything() })
    );
  });

  test('falls back to defaults when localStorage reading throws', async () => {
    const get_item = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementationOnce(() => {
        throw new Error('blocked');
      });

    const { view, transport } = mountComparison();
    await view.refresh();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.not.objectContaining({ problem_criteria: expect.anything() })
    );
    get_item.mockRestore();
  });

  test('accumulates two changes made before a reply arrives', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();
    const failed = /** @type {HTMLInputElement} */ (
      root.querySelector('.cmp-criteria__row input')
    );
    const factor = /** @type {HTMLInputElement} */ (
      root.querySelectorAll('.cmp-criteria__number')[3]
    );

    failed.click();
    factor.value = '5';
    factor.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({
        problem_criteria: expect.objectContaining({
          failed: { on: false },
          duration: { on: true, factor: 5 }
        })
      })
    );
  });

  test('edits from the defaults when a change follows an unanswered reset', async () => {
    localStorage.setItem(
      'bdui.compare.problem_criteria',
      JSON.stringify({ failed: { on: false }, verify: { on: false } })
    );
    const effective = structuredClone(DEFAULT_PROBLEM_CRITERIA);
    effective.failed.on = false;
    effective.verify.on = false;
    const { root, view, transport } = mountComparison({
      criteria: {
        effective,
        is_default: false,
        baselines: {
          duration_ms: { median: 60000, sample: 5, active: true },
          cost_usd: { median: 1, sample: 5, active: true, partial_count: 0 }
        }
      }
    });
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();

    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-criteria__reset')
    ).click();
    const factor = /** @type {HTMLInputElement} */ (
      root.querySelectorAll('.cmp-criteria__number')[3]
    );
    factor.value = '5';
    factor.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({
        problem_criteria: expect.objectContaining({
          failed: { on: true },
          verify: { on: true },
          duration: { on: true, factor: 5 }
        })
      })
    );
  });

  test('restores an emptied factor input from the effective criteria', async () => {
    const { root, view } = mountComparison();
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();
    const factor = /** @type {HTMLInputElement} */ (
      root.querySelectorAll('.cmp-criteria__number')[3]
    );

    factor.value = '';
    factor.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(factor.value).toBe('3');
  });

  test('restores a checkbox from the effective criteria after a failed request', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();
    const failed = /** @type {HTMLInputElement} */ (
      root.querySelector('.cmp-criteria__row input')
    );
    transport.mockRejectedValueOnce(new Error('끊김'));

    failed.click();
    await settle();

    expect(failed.checked).toBe(true);
  });

  test('drops the factor from a chip when the baseline median is zero', async () => {
    const row = {
      ...sessionRow(),
      problems: {
        failed: false,
        retry: false,
        review: false,
        human: false,
        verify: false,
        duration: true,
        cost: true,
        pin: false,
        evidence: {
          duration: { value_ms: 5000, baseline_ms: 0, factor: 3 },
          cost: { value_usd: 2, baseline_usd: 0, factor: 3, partial: false }
        }
      },
      preset: { deviated_keys: [] }
    };
    const { root, view } = mountComparison({
      rows: [row],
      criteria: {
        effective: DEFAULT_PROBLEM_CRITERIA,
        is_default: true,
        baselines: {
          duration_ms: { median: 0, sample: 5, active: true },
          cost_usd: { median: 0, sample: 5, active: true, partial_count: 0 }
        }
      }
    });
    await view.refresh();

    openSessions(root);
    const chips = Array.from(
      root.querySelectorAll('.cmp-session__chips .cmp-chip')
    );

    expect(chips.map((chip) => chip.textContent?.trim())).toEqual([
      '시간 초과',
      '비용 초과'
    ]);
  });

  test('keeps the last effective criteria after a failed request', async () => {
    const effective = structuredClone(DEFAULT_PROBLEM_CRITERIA);
    effective.cost.factor = 5;
    const { root, view, transport } = mountComparison({
      criteria: {
        effective,
        is_default: false,
        baselines: {
          duration_ms: { median: 60000, sample: 5, active: true },
          cost_usd: { median: 1, sample: 5, active: true, partial_count: 0 }
        }
      }
    });
    await view.refresh();
    /** @type {HTMLElement} */ (
      root.querySelector('.cmp-criteria summary')
    ).click();
    transport.mockRejectedValueOnce(new Error('끊김'));

    await view.refresh();

    expect(root.querySelector('.cmp-error')).not.toBeNull();
    expect(
      Array.from(root.querySelectorAll('.cmp-criteria__number')).map(
        (input) => /** @type {HTMLInputElement} */ (input).value
      )
    ).toContain('5');
  });

  test('renders environmental retry and verify, duration, and cost chips', async () => {
    const row = {
      ...sessionRow(),
      problems: {
        failed: false,
        retry: true,
        review: false,
        human: false,
        verify: true,
        duration: true,
        cost: true,
        pin: false,
        evidence: {
          retry: {
            origin: 'origin',
            kind: 'env_ladder',
            cause: 'capacity',
            env: true
          },
          verify: 'merge_verify',
          duration: { value_ms: 240000, baseline_ms: 60000, factor: 3 },
          cost: {
            value_usd: 4.1,
            baseline_usd: 1,
            factor: 3,
            partial: true
          }
        }
      },
      preset: { deviated_keys: [] }
    };
    const { root, view } = mountComparison({
      rows: [row],
      criteria: {
        effective: DEFAULT_PROBLEM_CRITERIA,
        is_default: true,
        baselines: {
          duration_ms: { median: 60000, sample: 5, active: true },
          cost_usd: { median: 1, sample: 5, active: true, partial_count: 2 }
        }
      }
    });
    await view.refresh();

    openSessions(root);
    const chips = Array.from(
      root.querySelectorAll('.cmp-session__chips .cmp-chip')
    );

    expect(chips.map((chip) => chip.textContent?.trim())).toEqual([
      '재시도(환경)',
      'verify 실패',
      '시간 ×4.0',
      '비용 ×4.1'
    ]);
    expect(chips[2].getAttribute('title')).toBe('4분 · 중앙값 1분 × 3');
    expect(chips[3].getAttribute('title')).toContain(
      '부분 · 기준선 부분 집계 2건 포함'
    );
  });

  test('renders the server metrics and best markers on a group card', async () => {
    const { root, view } = mountComparison();

    await view.refresh();

    const card = /** @type {HTMLElement} */ (root.querySelector('.cmp-card'));
    expect(card.querySelector('.cmp-badge')).toBeNull();
    expect(
      card.querySelector('[data-metric="landing"]')?.textContent
    ).toContain('67%');
    expect(
      card.querySelector('[data-metric="problem"]')?.textContent
    ).toContain('50%');
    expect(
      card.querySelector('[data-metric="duration"]')?.textContent
    ).toContain('2분');
    expect(card.querySelector('[data-metric="cost"]')?.textContent).toContain(
      'n=3/4 · 부분 1'
    );
    expect(
      Array.from(card.querySelectorAll('.is-best')).map((tile) =>
        tile.getAttribute('data-metric')
      )
    ).toEqual(['landing', 'duration', 'cost']);
    expect(card.querySelectorAll('.cmp-best')).toHaveLength(3);
    expect(root.querySelector('.cmp-table-head')?.textContent).toContain(
      '평균 비용'
    );
  });

  test('keeps a null landing rate unjudged and without a bar', async () => {
    const { root, view } = mountComparison({
      groups: [comparisonGroup({ landing_rate: null, best: [] })]
    });

    await view.refresh();

    expect(
      root.querySelector('.cmp-card [data-metric="landing"] .cmp-kpi__value')
        ?.textContent
    ).toBe('—');
    expect(
      root.querySelector('.cmp-card [data-metric="landing"] .cmp-bar')
    ).toBeNull();
    expect(root.querySelector('.cmp-card .is-best')).toBeNull();
  });

  test('renders the baseline sentence and the selected workspace heading', async () => {
    const { root, view } = mountComparison();

    await view.refresh();
    changeSelect(root, '저장소', '/repo');
    await settle();

    expect(root.querySelectorAll('.cmp-summary > .cmp-kpi')).toHaveLength(0);
    expect(
      root
        .querySelector('.cmp-head__summary')
        ?.textContent?.replace(/\s+/g, ' ')
    ).toContain('최근 30일 · 저장소 A · 작업 4건 · 세션 6건');
    expect(
      root.querySelector('.cmp-baseline')?.textContent?.replace(/\s+/gu, ' ')
    ).toContain('작업 4건 · 세션 6건 · 진행 중 1건');
  });

  test('keeps expanded group keys across refresh and regrouping', async () => {
    const { root, view } = mountComparison();

    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();
    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelectorAll('.cmp-group-by button')[1]
    ).click();
    await settle();

    expect(root.querySelector('.cmp-card')?.classList.contains('is-open')).toBe(
      true
    );
    expect(
      root.querySelector('.cmp-expand')?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(root.querySelectorAll('.cmp-task')).toHaveLength(1);
  });

  test.each([
    ['landing', ['C', 'A', 'B', 'D']],
    ['problem', ['B', 'C', 'A', 'D']],
    ['duration', ['B', 'A', 'C', 'D']],
    ['cost', ['C', 'B', 'A', 'D']]
  ])('sorts by %s locally with missing values last', async (sort, expected) => {
    const groups = [
      comparisonGroup({
        key: 'A',
        landing_rate: 0.9,
        problem_rate: 0.8,
        duration_ms: { mean: 2 },
        cost_usd: { mean: 3 }
      }),
      comparisonGroup({
        key: 'B',
        landing_rate: 0.5,
        problem_rate: 0.1,
        duration_ms: { mean: 1 },
        cost_usd: { mean: 2 }
      }),
      comparisonGroup({
        key: 'C',
        landing_rate: 0.9,
        problem_rate: 0.3,
        duration_ms: { mean: 3 },
        cost_usd: { mean: 1 }
      }),
      comparisonGroup({
        key: 'D',
        landing_rate: null,
        problem_rate: null,
        duration_ms: { mean: null },
        cost_usd: { mean: null }
      })
    ];
    const { root, view, transport } = mountComparison({ groups });

    await view.refresh();
    changeSelect(root, '정렬', sort);

    expect(
      Array.from(root.querySelectorAll('.cmp-card')).map((card) =>
        card.getAttribute('data-group-key')
      )
    ).toEqual(expected);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test('opens the issue deep link from a session row', async () => {
    const { root, view, gotoIssue } = mountComparison();

    await view.refresh();
    openSessions(root);
    const row = /** @type {HTMLAnchorElement} */ (
      root.querySelector('.cmp-session')
    );
    row.click();

    expect(row.getAttribute('href')).toBe('#/compare?issue=UI-one');
    expect(gotoIssue).toHaveBeenCalledWith('UI-one');
    expect(row.querySelector('.cmp-session__outcome')?.textContent).toBe(
      '착지 · PR #291 · verify 통과'
    );
    expect(row.querySelector('.cmp-dot--landed')).not.toBeNull();
  });

  test('renders problem evidence and adjusted pins as session chips', async () => {
    const { root, view } = mountComparison();

    await view.refresh();
    openSessions(root);

    const chips = Array.from(
      root.querySelectorAll('.cmp-session__chips .cmp-chip')
    );
    expect(chips.map((chip) => chip.textContent)).toEqual([
      '재시도',
      '리뷰 r2',
      '개입',
      '핀 조정'
    ]);
    expect(chips.map((chip) => chip.getAttribute('title'))).toEqual([
      'original-1 · 재개',
      '라운드 2 · blocking 1 · minor 3',
      '승인 대기\n재개',
      'impl_effort'
    ]);
  });

  test('renders the blocking count when a review has no later round', async () => {
    const { root, view, snapshot } = mountComparison();
    snapshot.tasks[0].sessions[0].problems.evidence.review.round = 1;

    await view.refresh();
    openSessions(root);

    expect(root.querySelector('.cmp-session__chips')?.textContent).toContain(
      '리뷰 b1'
    );
  });

  test('omits the problem chip line for a session with no signals', async () => {
    const { root, view } = mountComparison({
      rows: [
        {
          attempt_id: 'session-1',
          bead_id: 'UI-one',
          outcome: { kind: 'unknown' }
        }
      ]
    });

    await view.refresh();
    openSessions(root);

    expect(root.querySelector('.cmp-session__chips')).toBeNull();
  });

  test('writes the server composition on the session row', async () => {
    const { root, view } = mountComparison({
      rows: [
        {
          attempt_id: 'session-1',
          bead_id: 'UI-one',
          outcome: { kind: 'unknown' },
          composition: 'claude-opus-5/high → sol/high'
        }
      ]
    });

    await view.refresh();
    openSessions(root);

    expect(
      root.querySelector('.cmp-session__composition')?.textContent
    ).toContain('claude-opus-5/high → sol/high');
  });

  test('omits the session composition line when the string is empty', async () => {
    const { root, view } = mountComparison({
      rows: [
        {
          attempt_id: 'session-1',
          bead_id: 'UI-one',
          outcome: { kind: 'unknown' },
          composition: ''
        }
      ]
    });

    await view.refresh();
    openSessions(root);

    expect(root.querySelector('.cmp-session__composition')).toBeNull();
  });

  test('titles a session composition with its observed leaves', async () => {
    const { root, view } = mountComparison({
      rows: [
        {
          attempt_id: 'session-1',
          bead_id: 'UI-one',
          outcome: { kind: 'unknown' },
          composition: 'claude-opus-5/high → 혼합 2종',
          executed: {
            leaves: [
              { runtime: 'codex', model: 'sol', effort: 'high' },
              { runtime: 'claude', model: 'opus', effort: 'medium' }
            ]
          }
        }
      ]
    });

    await view.refresh();
    openSessions(root);

    expect(
      root.querySelector('.cmp-session__composition')?.getAttribute('title')
    ).toBe('codex: sol · high\nclaude: opus · medium');
  });

  test('omits a badge for model groups', async () => {
    const { root, view } = mountComparison({
      groups: [comparisonGroup({ badge: 'none' })]
    });

    await view.refresh();

    expect(root.querySelector('.cmp-badge')).toBeNull();
  });

  test('places the known store warning above the comparison table', async () => {
    const { root, view } = mountComparison({
      warnings: ['preset_store_unreadable', 'future_warning']
    });

    await view.refresh();

    expect(root.querySelectorAll('.cmp-warning')).toHaveLength(1);
    expect(
      root
        .querySelector('.cmp-warning')
        ?.textContent?.replace(/\s+/gu, ' ')
        .trim()
    ).toBe(
      '프리셋 저장소를 읽지 못해 모든 작업을 프리셋 기록 없음으로 묶었습니다'
    );
    expect(
      /** @type {HTMLElement} */ (
        root.querySelector('.cmp-warning')
      ).compareDocumentPosition(
        /** @type {HTMLElement} */ (root.querySelector('.cmp-grid'))
      ) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  test('ignores unknown warnings', async () => {
    const { root, view } = mountComparison({ warnings: ['future_warning'] });

    await view.refresh();

    expect(root.querySelector('.cmp-warning')).toBeNull();
  });

  test('explains direct implementation intervals while showing the incomplete collection warning', async () => {
    const { root, view } = mountComparison({
      warnings: ['workspace_snapshot_incomplete']
    });

    await view.refresh();

    expect(
      root.querySelector('.cmp-glossary')?.textContent?.replace(/\s+/gu, ' ')
    ).toContain('직접 연 대화에서 확인된 구현 구간');
    expect(root.querySelector('.cmp-warning')?.textContent).toContain(
      '비교 집계가 불완전합니다'
    );
  });

  test('ends the view with a collapsed glossary', async () => {
    const { root, view } = mountComparison();

    await view.refresh();

    expect(root.querySelector('.cmp')?.lastElementChild?.className).toBe(
      'cmp-glossary'
    );
    expect(
      /** @type {HTMLDetailsElement} */ (root.querySelector('.cmp-glossary'))
        .open
    ).toBe(false);
  });

  test('switches work types by requesting their routes and saving the choice', async () => {
    const { root, view, transport } = mountComparison();
    await view.refresh();

    /** @type {HTMLButtonElement} */ (
      root.querySelectorAll('.cmp-work-types button')[1]
    ).click();
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({ routes: ['quick_fix'] })
    );
    expect(localStorage.getItem('bdui.compare.work_type')).toBe('quick_fix');
  });

  test('restores the saved work type and keeps both views', async () => {
    localStorage.setItem('bdui.compare.work_type', 'quick_fix');
    const { root, view, transport } = mountComparison();

    await view.refresh();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({ routes: ['quick_fix'] })
    );
    expect(
      Array.from(root.querySelectorAll('.cmp-group-by button')).map((button) =>
        button.textContent?.trim()
      )
    ).toEqual(['구현 모델', '프리셋']);
  });

  test('shows both work type counts from the filtered snapshot', async () => {
    const { root, view } = mountComparison({
      summary: comparisonGroup({
        work_type_counts: { general: 12, quick_fix: 7 }
      })
    });

    await view.refresh();

    expect(root.querySelector('.cmp-work-types')?.textContent).toContain(
      '일반 작업 12'
    );
    expect(root.querySelector('.cmp-work-types')?.textContent).toContain(
      'quick fix 7'
    );
  });

  test('keeps small samples below ordinary rows when reversing a header sort', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({ key: 'small', n: 2, small_sample: true }),
        comparisonGroup({ key: 'large', n: 9 }),
        comparisonGroup({ key: 'middle', n: 5 })
      ]
    });
    await view.refresh();

    /** @type {HTMLButtonElement} */ (
      root.querySelector('[aria-label="작업 정렬"]')
    ).click();

    expect(
      Array.from(root.querySelectorAll('.cmp-card')).map((row) =>
        row.getAttribute('data-group-key')
      )
    ).toEqual(['middle', 'large', 'small']);
    expect(root.querySelector('.cmp-card.is-small')?.textContent).toContain(
      '표본 적음'
    );
  });

  test('marks missing execution records with a dotted chip', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({ name: '관측 기록 없음', best: [], eligible: false })
      ]
    });

    await view.refresh();

    expect(root.querySelector('.cmp-unknown')?.textContent).toBe(
      '실행 기록 없음'
    );
    expect(root.querySelector('.is-best')).toBeNull();
  });

  test('shows child rows of an open group with signed deltas from their parent', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          children: [
            comparisonGroup({
              key: 'child-a',
              name: 'astra',
              cost_usd: { mean: 1, median: 1 },
              problem_rate: 0.4,
              duration_ms: { mean: 60000, median: 60000 }
            }),
            comparisonGroup({
              key: 'child-b',
              name: 'sol',
              cost_usd: { mean: 3, median: 3 }
            })
          ]
        })
      ]
    });

    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();

    expect(root.querySelectorAll('.cmp-children .cmp-card')).toHaveLength(2);
    expect(
      root.querySelector('.cmp-children .cmp-delta.is-better')?.textContent
    ).toContain('−10.0p');
    expect(
      root.querySelector('.cmp-children [data-metric="cost"] .cmp-delta')
        ?.textContent
    ).toBe('−$1.00');
  });

  test('sorts child rows with small samples last', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          n: 20,
          children: [
            comparisonGroup({ key: 'child-small', n: 2, small_sample: true }),
            comparisonGroup({ key: 'child-few', n: 6 }),
            comparisonGroup({ key: 'child-many', n: 12 })
          ]
        })
      ]
    });

    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();

    expect(
      Array.from(root.querySelectorAll('.cmp-children .cmp-card')).map((row) =>
        row.getAttribute('data-group-key')
      )
    ).toEqual(['child-many', 'child-few', 'child-small']);
  });

  test('names each enabled problem kind with its bar color in the legend', async () => {
    const effective = Object.fromEntries(
      Object.entries(DEFAULT_PROBLEM_CRITERIA).map(([key, value]) => [
        key,
        { ...value, on: key === 'failed' || key === 'review' }
      ])
    );
    const { root, view } = mountComparison({
      groups: [comparisonGroup()],
      criteria: { effective, is_default: false, baselines: {} }
    });

    await view.refresh();

    expect(
      Array.from(root.querySelectorAll('.cmp-legend__item')).map((item) => [
        item.textContent?.trim(),
        item.querySelector('.cmp-legend__swatch')?.className
      ])
    ).toEqual([
      ['실패·폐기', 'cmp-segment cmp-segment--failed cmp-legend__swatch'],
      ['리뷰 지적', 'cmp-segment cmp-segment--review cmp-legend__swatch']
    ]);
  });

  test('limits the problem bar to its rate while drawing all enabled key slices', async () => {
    const problems = {
      failed: 1,
      retry: 1,
      review: 1,
      human: 1,
      verify: 1,
      duration: 1,
      cost: 1,
      pin: 1
    };
    const effective = Object.fromEntries(
      Object.entries(DEFAULT_PROBLEM_CRITERIA).map(([key, value]) => [
        key,
        { ...value, on: true }
      ])
    );
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({ problem_rate: 0.5, problem_count: 2, problems })
      ],
      criteria: { effective, is_default: false, baselines: {} }
    });

    await view.refresh();

    const bar = /** @type {HTMLElement} */ (
      root.querySelector('[data-metric="problem"] .cmp-bar__fill')
    );
    expect(bar.style.width).toBe('50%');
    expect(bar.querySelectorAll('.cmp-segment')).toHaveLength(8);
    expect(
      Array.from(bar.querySelectorAll('.cmp-segment')).every(
        (slice) => /** @type {HTMLElement} */ (slice).style.width === '12.5%'
      )
    ).toBe(true);
    expect(bar.parentElement?.title).toContain(
      '한 작업이 여러 종류에 걸릴 수 있음'
    );
  });

  test('opens on the implementation model view with two view buttons', async () => {
    const { root, view, transport } = mountComparison({
      groups: [
        comparisonGroup(),
        comparisonGroup({
          key: 'impl_model:opus 직접 구현',
          name: 'opus 직접 구현'
        })
      ]
    });

    await view.refresh();

    const buttons = Array.from(root.querySelectorAll('.cmp-group-by button'));
    expect(buttons.map((button) => button.textContent?.trim())).toEqual([
      '구현 모델',
      '프리셋'
    ]);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(transport.mock.calls[0]).toEqual([
      'get-compare',
      {
        range: '30d',
        root_dirs: [],
        routes: ['spec_backed', 'full_plan'],
        group_by: 'impl_model'
      }
    ]);
    expect(
      Array.from(root.querySelectorAll('.cmp-group-name')).map(
        (name) => name.textContent
      )
    ).toEqual(['opus → sol', 'opus 직접 구현']);
  });

  test('requests the preset view as group_by preset', async () => {
    const { root, view, transport } = mountComparison();

    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelectorAll('.cmp-group-by button')[1]
    ).click();
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({ group_by: 'preset' })
    );
  });

  test('omits both quality columns without verdicts, unknown verdicts or coverage', async () => {
    const { root, view } = mountComparison();

    await view.refresh();

    const head = root.querySelector('.cmp-table-head')?.textContent || '';
    expect(head).not.toContain('첫 리뷰');
    expect(head).not.toContain('스펙 충족');
    expect(root.querySelector('[data-metric="first_review"]')).toBeNull();
    expect(root.querySelector('[data-metric="coverage"]')).toBeNull();
  });

  test('omits the coverage column while drawing first review from verdict samples', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          first_review: {
            sample: 5,
            passed: 3,
            rate: 0.6,
            inferred: 0,
            unknown: 0,
            findings_sample: 0,
            blocking_mean: null
          }
        })
      ]
    });

    await view.refresh();

    const head = root.querySelector('.cmp-table-head')?.textContent || '';
    expect(head).toContain('첫 리뷰');
    expect(head).not.toContain('스펙 충족');
    expect(root.querySelector('[data-metric="coverage"]')).toBeNull();
    expect(
      root.querySelector('.cmp-grid')?.classList.contains('has-coverage')
    ).toBe(false);
  });

  test('draws a dash and the unknown count when every first review is unknown', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          first_review: {
            sample: 0,
            passed: 0,
            rate: null,
            inferred: 0,
            unknown: 3,
            findings_sample: 0,
            blocking_mean: null
          }
        })
      ]
    });

    await view.refresh();

    const tile = /** @type {HTMLElement} */ (
      root.querySelector('.cmp-card [data-metric="first_review"]')
    );
    expect(root.querySelector('.cmp-table-head')?.textContent).toContain(
      '첫 리뷰'
    );
    expect(tile.querySelector('.cmp-kpi__value')?.textContent).toBe('—');
    expect(tile.querySelector('.cmp-kpi__note')?.textContent).toBe(
      '판정 모름 3'
    );
    expect(tile.querySelector('.cmp-bar')).toBeNull();
  });

  test('draws both quality columns with their notes and best marks', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          best: ['first_review', 'coverage'],
          first_review: {
            sample: 5,
            passed: 3,
            rate: 0.6,
            inferred: 1,
            unknown: 1,
            findings_sample: 4,
            blocking_mean: 1.25
          },
          coverage: {
            sample: 4,
            met: 14,
            partial: 1,
            missing: 1,
            rate: 14 / 16,
            partial_mean: 0.25,
            missing_mean: 0.25
          }
        })
      ]
    });

    await view.refresh();

    const card = /** @type {HTMLElement} */ (root.querySelector('.cmp-card'));
    expect(
      card.querySelector('[data-metric="first_review"]')?.textContent
    ).toContain('60%');
    expect(
      card.querySelector('[data-metric="first_review"] .cmp-kpi__note')
        ?.textContent
    ).toBe('통과 3/5 · 추정 1 · 판정 모름 1 · 차단 평균 1.3(n=4)');
    expect(
      card.querySelector('[data-metric="coverage"] .cmp-kpi__note')?.textContent
    ).toBe('작업당 부분 0.3 · 누락 0.3 · n=4');
    expect(
      Array.from(card.querySelectorAll('.is-best')).map((tile) =>
        tile.getAttribute('data-metric')
      )
    ).toEqual(['first_review', 'coverage']);
    expect(root.querySelector('.cmp-grid')?.className).toContain(
      'has-first-review has-coverage'
    );
  });

  test('keeps child rows collapsed until their group opens', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          children: [comparisonGroup({ key: 'child', name: 'high' })]
        })
      ]
    });

    await view.refresh();

    expect(root.querySelector('.cmp-children')).toBeNull();
    expect(root.querySelector('.cmp-tasks')).toBeNull();
  });

  test('lists the tasks of an open group without their sessions', async () => {
    const { root, view } = mountComparison({
      tasks: [
        comparisonTask({
          session_count: 2,
          first_review: {
            verdict: 'revise',
            source: 'record',
            reviewer: 'codex',
            blocking: 2,
            minor: 1,
            coverage: { met: 14, partial: 1, missing: 1 }
          }
        })
      ]
    });

    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();

    const task = /** @type {HTMLElement} */ (root.querySelector('.cmp-task'));
    expect(task.querySelector('.cmp-task__title')?.textContent).toBe(
      'UI-one긴 제목의 작업'
    );
    expect(task.querySelector('.cmp-task__first')?.textContent).toBe(
      '첫 리뷰 반려 · 차단 2 · 경미 1'
    );
    expect(task.querySelector('.cmp-task__coverage')?.textContent).toBe(
      '충족 14 · 부분 1 · 누락 1'
    );
    expect(task.querySelector('.cmp-task__reviewer')?.textContent).toBe(
      '리뷰어 codex'
    );
    expect(root.querySelector('.cmp-session')).toBeNull();
  });

  test('labels the restored reviewer with the verified source', async () => {
    const { root, view } = mountComparison({
      tasks: [
        comparisonTask({
          reviewer: 'neon',
          reviewer_source: 'historical_evidence'
        })
      ]
    });

    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();

    expect(root.querySelector('.cmp-task__reviewer')?.textContent).toBe(
      '리뷰어 neon · 원본 확인'
    );
  });

  test('shows the sessions of a task in session rows when its row is pressed', async () => {
    const second = { ...sessionRow(), attempt_id: 'session-2' };
    const { root, view } = mountComparison({
      tasks: [
        comparisonTask({
          session_count: 2,
          sessions: [sessionRow(), second]
        })
      ]
    });

    await view.refresh();
    openSessions(root);

    expect(
      root.querySelector('.cmp-task__head')?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(root.querySelectorAll('.cmp-task .cmp-session')).toHaveLength(2);
    expect(
      root.querySelector('.cmp-session .cmp-session__outcome')?.textContent
    ).toBe('착지 · PR #291 · verify 통과');
  });

  test('warns in the findings when the compared first reviewers differ', async () => {
    /** @param {string} reviewer */
    const first = (reviewer) => ({
      sample: 5,
      passed: 4,
      rate: 0.8,
      inferred: 0,
      unknown: 0,
      findings_sample: 5,
      blocking_mean: 0,
      reviewers: [reviewer]
    });
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({ n: 5, first_review: first('codex') }),
        comparisonGroup({
          key: 'impl_model:opus 직접 구현',
          name: 'opus 직접 구현',
          n: 5,
          first_review: first('opus')
        })
      ]
    });

    await view.refresh();

    expect(root.querySelector('.cmp-findings')?.textContent).toContain(
      '리뷰어가 달라 품질 수치에 리뷰어 차이가 섞여 있습니다.'
    );
  });

  test('shows the single effort row and its view description when a model group opens', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          children: [
            comparisonGroup({ key: 'impl_model:opus → sol/high', name: 'high' })
          ]
        })
      ]
    });
    await view.refresh();

    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();

    const children = root.querySelectorAll('.cmp-children .cmp-card');
    expect(children).toHaveLength(1);
    expect(children[0].textContent).toContain('high');
    expect(
      root.querySelector('.cmp-view-description')?.textContent?.trim()
    ).toBe(
      '오케스트레이터와 구현 모델로 작업을 묶습니다. 그룹을 펼치면 오케스트레이터 강도별 결과를 볼 수 있습니다.'
    );
  });

  test('lists a task once when its group and its only effort row are both open', async () => {
    const { root, view } = mountComparison({
      groups: [
        comparisonGroup({
          task_keys: ['task-1'],
          children: [
            comparisonGroup({
              key: 'child',
              name: 'high',
              task_keys: ['task-1']
            })
          ]
        })
      ]
    });
    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();

    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-children .cmp-expand')
    ).click();

    expect(root.querySelectorAll('.cmp-task')).toHaveLength(1);
    expect(root.querySelector('.cmp-children .cmp-task')).not.toBeNull();
  });

  test('draws an inferred first-review rate without a delta or a tick', async () => {
    const inferred = {
      sample: 5,
      passed: 4,
      rate: 0.8,
      inferred: 2,
      unknown: 0,
      findings_sample: 3,
      blocking_mean: 0,
      reviewers: ['codex']
    };
    const { root, view } = mountComparison({
      summary: comparisonGroup({ first_review: inferred }),
      groups: [
        comparisonGroup({
          first_review: { ...inferred, rate: 0.6, passed: 3 },
          children: [
            comparisonGroup({
              key: 'child',
              name: 'high · high',
              first_review: inferred
            })
          ]
        })
      ]
    });

    await view.refresh();
    /** @type {HTMLButtonElement} */ (
      root.querySelector('.cmp-expand')
    ).click();

    const tile = root.querySelector(
      '.cmp-children [data-metric="first_review"]'
    );
    expect(tile?.querySelector('.cmp-kpi__value')?.textContent).toBe('80%');
    expect(tile?.querySelector('.cmp-delta')).toBeNull();
    expect(tile?.querySelector('.cmp-bar__tick')).toBeNull();
  });

  test('sends a picked orchestrator with the next request', async () => {
    const { root, view, transport } = mountComparison({
      filter_options: {
        orchestrators: [
          { name: 'opus', count: 3 },
          { name: 'sol', count: 1 }
        ],
        reviewers: []
      }
    });
    await view.refresh();

    const box = /** @type {HTMLInputElement} */ (
      root.querySelector('[data-pick="orchestrators"] input[type="checkbox"]')
    );
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(transport).toHaveBeenLastCalledWith(
      'get-compare',
      expect.objectContaining({ orchestrators: ['opus'] })
    );
    expect(
      root.querySelector('[data-pick="orchestrators"] .cmp-pick__value')
        ?.textContent
    ).toBe('opus');
  });

  test('explains empty comparison data and retains the glossary', async () => {
    const { root, view } = mountComparison({
      groups: [],
      tasks: [],
      summary: null
    });

    await view.refresh();

    expect(root.querySelector('.cmp-empty')?.textContent).toContain(
      '실행 기록이 없어'
    );
    expect(root.querySelector('.cmp-glossary')?.textContent).toContain(
      '직접 구현'
    );
  });
});

describe('compare view read failure', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
  });

  test('shows a read failure with a retry button', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const failing = createCompareView(root, {
      transport: vi.fn(async () => {
        throw { code: 'compare_projection_failed', message: 'boom' };
      })
    });

    failing.load();
    await settle();

    expect(root.querySelector('.cmp-error')?.textContent).toContain(
      '비교 데이터'
    );
    failing.destroy();
  });
});
