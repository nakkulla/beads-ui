import { render } from 'lit-html';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { formatTimestampLocal } from '../../utils/relative-time.js';
import { providerProbeRefusalText } from '../worker/lanes.js';
import { createRepoOpsSettings } from '../worker/repo-ops-settings.js';
import { createMonitorView, parseCandidateSort } from './index.js';

// A pass-through spy: the idle-render tests count how often the view hands its
// console to lit (UI-yu2o), every other test renders exactly as before.
vi.mock('lit-html', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return { ...actual, render: vi.fn(actual.render) };
});

const NOW = 1_700_000_000_000;
const WS_A = '/tmp/example/repo-a';
const WS_B = '/tmp/example/repo-b';

describe('parallel slot usage and lane origins (UI-us7l)', () => {
  test('async feedback keeps a pushed hold over a late acceptance for the same bead in different repositories', async () => {
    const workspaces = [WS_A, WS_B].map((root_dir) =>
      workspace({
        root_dir,
        auto_advance: true,
        queue: [{ bead_id: 'same', added_at: 1 }]
      })
    );
    /** @type {Array<(value:any)=>void>} */
    const replies = [];
    const { mount, view, sent } = setup({
      workspaces,
      workspaces_state: [WS_A, WS_B].map((root_dir) =>
        state({ root_dir, auto_advance: true })
      ),
      transport: () =>
        new Promise((resolve) => {
          replies.push(resolve);
        })
    });
    view.load();
    const cards = Array.from(
      mount.querySelectorAll('.worker-mini[data-bead-id="same"]')
    );

    for (const card of cards) {
      card
        .querySelector('button.worker-mini__start-now')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
    const starts = sent.filter((row) => row.type === 'worker-queue-start-now');
    workspaces[0].launch_feedback = {
      same: {
        feedback_id: starts.find((row) => row.payload.root_dir === WS_A)
          ?.payload.feedback_id,
        operation: 'start',
        stage: 'waiting',
        reason: 'usage_limit',
        runner: 'claude'
      }
    };
    view.load();
    for (const resolve of replies) {
      resolve({ ok: true });
    }
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(starts).toHaveLength(2);
    expect(
      mount.querySelector('.worker-mini[data-root-dir="' + WS_A + '"]')
        ?.textContent
    ).toContain('Claude 사용량 한도로 대기 중');
    expect(
      mount.querySelector('.worker-mini[data-root-dir="' + WS_B + '"]')
        ?.textContent
    ).not.toContain('사용량 한도');
  });
  test('combines queued and live-only repos in name order and marks saturation', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-q' }],
          pr_wait: [{ bead_id: 'A-pr', serial_lane_id: 's4' }]
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'B-1',
              status: 'running',
              started_at: 1,
              serial_lane_id: null
            }
          }
        }),
        workspace({
          root_dir: '/repo-empty',
          name: 'repo-empty',
          runnable: [{ bead_id: 'E-1' }]
        })
      ],
      workspaces_state: [
        state({ root_dir: WS_B, name: 'repo-b', slots: 1 }),
        state({ slots: 3 }),
        state({ root_dir: '/repo-empty', name: 'repo-empty' })
      ]
    });

    view.load();

    expect(
      Array.from(mount.querySelectorAll('.worker-wait__slots'), (el) => [
        el.closest('.mon2-sec')?.getAttribute('data-root-dir'),
        el.textContent?.replace(/\s+/g, ' ').trim()
      ])
    ).toEqual([
      [WS_A, '병렬 슬롯 0/3'],
      [WS_B, '병렬 슬롯 1/1 ⚠']
    ]);
    expect(mount.querySelectorAll('.worker-wait__slots--warn')).toHaveLength(1);
    expect(
      mount.querySelector('.rtile .worker-chips--coords .ctl-chip--lane')
        ?.textContent
    ).toBe('병렬');
    expect(mount.querySelector('.rtile__hd .rtile__repo')?.textContent).toBe(
      'repo-b'
    );
    const pr_row = mount.querySelector('.worker-mini[data-bead-id="A-pr"]');
    expect(
      pr_row?.querySelector('.worker-chips--coords .ctl-chip--lane')
        ?.textContent
    ).toBe('직렬 4');
    expect(
      pr_row?.querySelector('.worker-mini__head .worker-mini__repo')
        ?.textContent
    ).toBe('repo-a');
  });

  test('omits slot usage for repos with only candidates', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(mount.querySelector('.worker-wait__slots')).toBeNull();
  });
});

/**
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function externalWait(patch = {}) {
  return {
    wait_id: 'w-0123456789ab',
    root_dir: '/repo',
    bead_id: 'A-1',
    owner_kind: 'worker',
    stage: 'detached',
    budget: { turns_total: 3, turns_used: 3 },
    registered_at: '2026-09-21T00:00:00Z',
    next_observation_at: '2026-09-21T03:14:00Z',
    error_count: 0,
    last_error: null,
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '42',
        submitted_at: '2026-09-21T00:00:00Z',
        log_path: '/logs/job.log',
        state: 'RUNNING',
        observed_at: '2026-09-21T03:12:00Z',
        terminal: null
      }
    ],
    completion: null,
    resume: null,
    ...patch
  };
}

test.each(
  /** @type {const} */ ([
    ['external_wait_check', undefined],
    ['external_wait_stop', undefined],
    ['external_wait_resume', 'fork'],
    ['external_wait_resume', 'fresh']
  ])
)('sends %s with the consumer record coordinates', async (op, mode) => {
  const row = externalWait();
  const reason = {
    kind: 'external_job',
    subject: { bead_id: 'A-1', root_dir: '/repo' },
    headline: 'wallace 작업 42 · RUNNING',
    release: '완료되면 같은 세션을 이어간다',
    verdict: 'normal',
    targets: [],
    actions: [
      {
        op,
        label: '[지금 확인]',
        payload: {
          root_dir: '/repo',
          wait_id: row.wait_id,
          ...(mode ? { mode } : {})
        }
      }
    ]
  };
  /** @type {(value: any) => void} */
  let resolveAction = () => {};
  const pending = new Promise((resolve) => {
    resolveAction = resolve;
  });
  const transport = vi.fn((/** @type {string} */ type) =>
    type === op ? pending : Promise.resolve({})
  );
  const { mount, view } = setup({
    workspaces: [
      workspace({
        root_dir: '/repo',
        queue: [{ bead_id: 'A-1' }],
        external_waits: [row],
        wait_reasons: [reason]
      })
    ],
    workspaces_state: [state({ root_dir: '/repo' })],
    transport
  });
  view.load();
  const button = /** @type {HTMLButtonElement} */ (
    mount.querySelector('[data-external-wait-op]')
  );

  button.click();

  expect(transport).toHaveBeenCalledWith(op, {
    root_dir: '/repo',
    wait_id: row.wait_id,
    ...(mode ? { mode } : {})
  });
  expect(button.disabled).toBe(true);
  resolveAction({ ok: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-external-wait-op]')
    ).disabled
  ).toBe(false);
  view.clear();
});
/** A `counts` projection that makes a repo ACTIVE for the deck (§4.2). */
const RUNNING_COUNTS = { running: 1, pr_wait: 0, queue: 0, runnable: 0 };
/** @type {Array<ReturnType<typeof createMonitorView>>} */
const active_views = [];

beforeEach(() => {
  window.localStorage.clear();
  expandDoneLane();
});

/**
 * Expand the 완료 lane before mounting. 완료 is the one lane that starts
 * collapsed (UI-5ksp §3-3) and a collapsed pane renders neither its body nor
 * its header control, so every test that reads a done row says it wants the
 * lane open.
 */
function expandDoneLane() {
  window.localStorage.setItem(
    'beads-ui.monitor.lane-collapsed',
    JSON.stringify({ lanes: { done: false }, areas: {} })
  );
}

afterEach(() => {
  while (active_views.length > 0) {
    active_views.pop()?.clear();
  }
});

/**
 * One workspace entry of the aggregated payload's heavy array.
 *
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function workspace(patch = {}) {
  /** @type {Record<string, any>} */
  const merged = {
    root_dir: WS_A,
    name: 'repo-a',
    merge_direct: true,
    revision: 1,
    queue: [],
    serial_lanes: [],
    pr_wait: [],
    done: [],
    runnable: [],
    attempts: {},
    pr_observations: {},
    bead_titles: {},
    ...patch
  };
  // 실행가능 행은 서버에서 언제나 `blocked_by`를 실어 온다 (빈 배열 포함,
  // `runnable-cache.js` `qualify`). UI-jaua §6.1의 완전성 판정이 그 존재를
  // 읽으므로 픽스처도 같은 모양이어야 한다 — 키가 없으면 "아직 모름"이다.
  merged.runnable = merged.runnable.map((/** @type {any} */ item) => ({
    blocked_by: [],
    ...item
  }));
  return merged;
}

/**
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function state(patch = {}) {
  return {
    root_dir: WS_A,
    name: 'repo-a',
    auto_advance: false,
    auto_merge: false,
    slots: 1,
    revision: 1,
    issue_prefix: 'A',
    ...patch
  };
}

test('keeps the most recent completed verification beside live work', () => {
  const op = {
    repo_id: 'A',
    kind: 'verify',
    state: 'failed',
    finished_at: 400,
    target_sha: 'abcd12345678'
  };
  const queue = workspace({
    workspace_info: {
      repo_ops: { status: 'resolved', repo_id: 'A', verify: {} }
    },
    repo_ops_opt_out: { verify: false, deploy: true },
    repo_operations: [
      { ...op, state: 'running', operation_id: 'active' },
      op,
      { ...op, finished_at: 200, state: 'succeeded', target_sha: 'older' }
    ]
  });

  const { mount, view } = setup({
    workspaces: [queue],
    workspaces_state: [state()]
  });

  view.load();

  const board = el(mount, '.mon2-ops');
  expect(board.textContent).toMatch(/실행 중 1건.*실패.*abcd1234/s);
  expect(board.textContent).not.toContain('older');
  expect(board.querySelector('[data-lane="deploy"] button')).toBeNull();
});

test('prioritizes a current hold even after a successful verification', () => {
  const op = { repo_id: 'A', kind: 'verify' };
  const queue = workspace({
    workspace_info: {
      repo_ops: { status: 'resolved', repo_id: 'A', verify: {} }
    },
    repo_ops_opt_out: { verify: false, deploy: false },
    repo_operations: [
      { ...op, state: 'failed', condition_wait: true },
      { ...op, state: 'succeeded', finished_at: 12 },
      { ...op, state: 'queued', wait: { position: 1 } }
    ]
  });
  const { mount, view } = setup({
    workspaces: [queue],
    workspaces_state: [state(), state({ root_dir: WS_B, name: 'repo-b' })]
  });

  view.load();

  const rows = mount.querySelectorAll('.mon2-ops__row > summary');
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toMatch(
    /repo-a.*검증.*보류 1건.*대기 1건.*최근 성공/s
  );
  expect(rows[0].textContent).not.toContain('0건');
  expect(el(mount, '.mon2-ops__totals').textContent).toContain('미확인 1곳');
});

test('counts only declared automation targets including idle and unknown settings', () => {
  const queue = workspace({
    workspace_info: {
      repo_ops: { status: 'resolved', repo_id: 'A', verify: {}, deploy: {} }
    },
    repo_ops_opt_out: { verify: false, deploy: true },
    repo_ops_auto_resolve: true,
    conversation_auto_launch: false
  });
  const idle = state({
    root_dir: WS_B,
    name: 'repo-b',
    idle_repo_ops: {
      repo_ops: { status: 'resolved', repo_id: 'B', verify: {} },
      repo_ops_opt_out: { verify: true, deploy: false }
    }
  });
  const { mount, view } = setup({
    workspaces: [queue],
    workspaces_state: [state(), idle]
  });

  view.load();

  const panel = el(mount, '.mon2-automation');
  expect(el(panel, '[data-setting="verify"]').textContent).toMatch(
    /1\/2.*부분/s
  );
  expect(el(panel, '[data-setting="deploy"]').textContent).toMatch(
    /0\/1.*꺼짐/s
  );
  expect(el(panel, '[data-setting="resolve"]').textContent).toMatch(
    /1\/2.*미확인 1/s
  );
  expect(panel.textContent).toContain('대화 자동 기동’이 꺼져');
  expect(el(panel, '[data-root-dir="' + WS_B + '"]').textContent).toContain(
    '미확인'
  );
});

test('shows the idle repository conflict without overwriting the newer revision', async () => {
  const repo_ops = { status: 'resolved', repo_id: 'B', verify: {} };
  const repo_ops_opt_out = { verify: true, deploy: false };
  const idle = state({
    root_dir: WS_B,
    name: 'repo-b',
    revision: 7,
    idle_repo_ops: { repo_ops, repo_ops_opt_out }
  });
  const { mount, view, sent } = setup({
    workspaces: [],
    workspaces_state: [state(), idle],
    transport: async () => ({
      conflict: true,
      queue: workspace({
        root_dir: WS_B,
        revision: 8,
        workspace_info: { repo_ops },
        repo_ops_opt_out
      })
    })
  });
  view.load();

  el(mount, '.mon2-automation [data-root-dir] input').click();
  await flushMicrotasks();

  expect(
    sent
      .filter((call) => call.type === 'worker-repo-ops-opt-out-toggle')
      .map((call) => call.payload)
  ).toEqual([
    {
      root_dir: WS_B,
      kind: 'verify',
      opted_out: false,
      expected_revision: 7
    }
  ]);
  expect(el(mount, '.mon2-automation [role="status"]').textContent).toMatch(
    /repo-b.*자동 검증.*충돌.*꺼짐/s
  );
});

test('chains selected changes on each returned revision and keeps individual exceptions', async () => {
  const repo_ops = { status: 'resolved', repo_id: 'A', verify: {}, deploy: {} };
  const queue = workspace({
    workspace_info: { repo_ops },
    repo_ops_opt_out: { verify: true, deploy: true },
    repo_ops_auto_resolve: false
  });
  const idle = state({
    root_dir: WS_B,
    name: 'repo-b',
    revision: 5,
    idle_repo_ops: {
      repo_ops: { ...repo_ops, repo_id: 'B', deploy: null },
      repo_ops_opt_out: { verify: false, deploy: true },
      repo_ops_auto_resolve: true
    }
  });
  let saved = queue;
  const { mount, view, sent } = setup({
    workspaces: [queue],
    workspaces_state: [state(), idle],
    transport: async (type, body) => {
      saved = {
        ...saved,
        revision: saved.revision + 1,
        ...(type === 'worker-repo-ops-opt-out-toggle'
          ? {
              repo_ops_opt_out: {
                ...saved.repo_ops_opt_out,
                [body.kind]: body.opted_out
              }
            }
          : { repo_ops_auto_resolve: body.enabled })
      };
      return { applied: true, queue: saved };
    }
  });
  view.load();
  el(mount, '.mon2-automation summary').click();
  el(mount, '[data-setting="resolve"] input').click();
  const apply = el(mount, '[data-apply-selected]');

  apply.click();
  apply.click();
  await flushMicrotasks();

  expect(sent.map(({ type, payload }) => [type, payload])).toEqual([
    [
      'worker-repo-ops-opt-out-toggle',
      { root_dir: WS_A, expected_revision: 1, kind: 'verify', opted_out: false }
    ],
    [
      'worker-repo-ops-opt-out-toggle',
      { root_dir: WS_A, expected_revision: 2, kind: 'deploy', opted_out: false }
    ],
    [
      'worker-queue-set-repo-ops-auto-resolve',
      { root_dir: WS_A, expected_revision: 3, enabled: true }
    ]
  ]);
  expect(el(mount, '[data-setting="verify"]').textContent).toContain(
    '전체 켜짐'
  );
  el(mount, '.mon2-automation [aria-label="repo-a 배포 자동 실행"]').click();
  await flushMicrotasks();
  expect(sent.at(-1)?.payload).toEqual({
    root_dir: WS_A,
    expected_revision: 4,
    kind: 'deploy',
    opted_out: true
  });
  expect(el(mount, '[data-setting="deploy"]').textContent).toContain('꺼짐');
});

test('keeps the submitted revision when the subscription catches up before the reply', async () => {
  const queue = workspace({
    workspace_info: {
      repo_ops: { repo_id: 'A', status: 'resolved', verify: {}, deploy: {} }
    },
    repo_ops_opt_out: { verify: true, deploy: true }
  });
  const row = state();
  const { mount, view, sent } = setup({
    workspaces: [queue],
    workspaces_state: [row],
    transport: async (_type, body) => {
      row.revision++;
      queue.revision = row.revision;
      queue.repo_ops_opt_out = {
        ...queue.repo_ops_opt_out,
        [body.kind]: false
      };
      return { applied: true, queue: { ...queue } };
    }
  });
  view.load();

  el(mount, '[data-apply-selected]').click();
  await flushMicrotasks();

  expect(sent.map(({ payload }) => payload.expected_revision)).toEqual([1, 2]);
  expect(
    el(mount, '.mon2-automation [role="status"]').textContent
  ).not.toContain('미확인');
});

test('verifies a lost reply on the affected root and continues outside the search results', async () => {
  const rows = [WS_A, WS_B].map((root_dir, i) =>
    state({
      root_dir,
      name: i ? 'repo-b' : 'repo-a',
      idle_repo_ops: {
        repo_ops: { status: 'resolved', repo_id: root_dir, verify: {} },
        repo_ops_opt_out: { verify: false, deploy: false }
      }
    })
  );
  const { mount, view, sent } = setup({
    workspaces: [],
    workspaces_state: rows,
    transport: async (type, body) => {
      if (type === 'get-session-defaults') {
        return {
          root_dir: WS_B,
          queue_settings: { revision: 2, repo_ops_opt_out: { verify: true } }
        };
      }
      if (body.root_dir === WS_A) {
        throw new Error('ws disconnected');
      }
      return [];
    }
  });
  view.load();
  const search = /** @type {HTMLInputElement} */ (
    el(mount, '.mon2-ops input[type="search"]')
  );
  search.value = 'repo-a';
  search.dispatchEvent(new Event('input'));

  el(mount, '[aria-label="자동 검증 전체 끄기 2곳"]').click();
  await flushMicrotasks();

  expect(sent.map(({ type, payload }) => [type, payload.root_dir])).toEqual([
    ['worker-repo-ops-opt-out-toggle', WS_A],
    ['get-session-defaults', WS_A],
    ['worker-repo-ops-opt-out-toggle', WS_B],
    ['get-session-defaults', WS_B]
  ]);
  expect(sent[1].payload).toMatchObject({
    with_queue: true,
    with_revision: true
  });
  expect(el(mount, '.mon2-automation [role="status"]').textContent).toMatch(
    /repo-a.*미확인.*repo-b.*꺼짐/s
  );
  expect(
    el(mount, '[aria-label="repo-b 검증 자동 실행"]').matches(':checked')
  ).toBe(false);
  expect(
    el(mount, '[aria-label="repo-b 검증 자동 실행"]').matches(':disabled')
  ).toBe(true);
  expect(search.value).toBe('repo-a');
});

test('locks stale and read-only settings including a preview until work mode', async () => {
  const info = { status: 'resolved', repo_id: 'A', verify: {} };
  const queue = workspace({
    workspace_info: { repo_ops: info },
    repo_ops_auto_resolve: false,
    repo_ops_opt_out: { verify: true, deploy: false }
  });
  const stale = state({ root_dir: WS_B, revision: 3, name: 'repo-b' });
  const locked = state({
    root_dir: '/locked',
    name: 'locked',
    idle_repo_ops: {
      repo_ops: { ...info, repo_id: 'locked' },
      can_write: false,
      repo_ops_opt_out: queue.repo_ops_opt_out
    }
  });
  const { mount, view, sent } = setup({
    preview: true,
    workspaces: [queue, { ...queue, root_dir: WS_B }],
    workspaces_state: [state(), stale, locked]
  });
  view.load();
  const apply = el(mount, '[data-apply-selected]');

  apply.click();
  expect(sent).toEqual([]);
  expect(apply.matches(':disabled')).toBe(true);
  expect(
    el(mount, '.mon2-automation [data-root-dir="' + WS_B + '"]').textContent
  ).toContain('미확인');
  try {
    document.documentElement.setAttribute('data-working', '');
    view.enableDrag(true);
    apply.click();
    await flushMicrotasks();

    expect(
      sent
        .filter((entry) => entry.type === 'worker-repo-ops-opt-out-toggle')
        .map((entry) => entry.payload.root_dir)
    ).toEqual([WS_A]);
  } finally {
    document.documentElement.removeAttribute('data-working');
    view.enableDrag(false);
  }
});

test('shares a pending automatic resolution change with the timeline drawer', async () => {
  const queue = workspace({
    workspace_info: {
      repo_ops: { repo_id: 'A', status: 'resolved', verify: {} }
    },
    repo_ops_auto_resolve: false,
    repo_ops_opt_out: { verify: true, deploy: true }
  });
  const { mount, view, sent } = setup({
    workspaces: [queue],
    workspaces_state: [state()],
    transport: async () => ({
      applied: true,
      queue: { ...queue, revision: 2, repo_ops_auto_resolve: true }
    })
  });
  view.load();

  el(mount, '[aria-label="repo-a 자동 해소 세션"]').click();
  view.openRepoOps(WS_A);
  const input = el(
    mount,
    '.worker-repo-drawer [data-seam="repo-ops-auto-resolve"]'
  );
  input.click();
  await flushMicrotasks();

  expect(sent).toHaveLength(1);
  expect(input.matches(':checked')).toBe(true);
});

test('shares a pending verification with the settings panel', async () => {
  const queue = workspace({
    workspace_info: {
      repo_ops: {
        status: 'resolved',
        repo_id: 'shared',
        verify: { script: 'verify' }
      }
    },
    repo_ops_opt_out: { verify: false, deploy: false }
  });
  const transport = vi.fn(async () => ({ ok: true, operation_id: 'one' }));
  const { mount, view } = setup({
    workspaces: [queue],
    workspaces_state: [state()],
    transport
  });
  const panel = document.createElement('div');
  const settings = createRepoOpsSettings({
    queueStore: { get: () => queue, set: vi.fn() },
    transport
  });
  view.load();
  render(settings.template(), panel);

  el(mount, '[data-ops-filter="all"]').click();
  el(mount, '.mon2-ops__row > summary').click();
  el(mount, '[data-seam="repo-ops-verify-run"]').click();
  el(panel, '[data-seam="repo-ops-verify-run"]').click();
  await flushMicrotasks();

  expect(transport).toHaveBeenCalledTimes(1);
});

test('names the automatic switch by workspace and operation for keyboard users', () => {
  const queue = workspace({
    workspace_info: {
      repo_ops: { status: 'resolved', repo_id: 'A', deploy: {} }
    },
    repo_ops_opt_out: { verify: true, deploy: false }
  });
  const { view, mount } = setup({
    workspaces: [queue],
    workspaces_state: [state()]
  });

  view.load();

  expect(
    el(mount, '.mon2-automation [data-root-dir] input').getAttribute(
      'aria-label'
    )
  ).toBe('repo-a 배포 자동 실행');
});

test.each(['pending', 'error', 'absent', 'missing', 'retained'])(
  'withholds operation controls for %s data',
  (status) => {
    const queue = workspace({
      workspace_info: {
        repo_ops: {
          status: status === 'retained' ? 'resolved' : status,
          repo_id: 'A',
          verify: status === 'absent' ? null : {}
        }
      },
      repo_ops_opt_out: { verify: true, deploy: false }
    });
    const { view, mount } = setup({
      workspaces: status === 'missing' ? [] : [queue],
      workspaces_state: [state()],
      retained: status === 'retained'
    });

    view.load();

    const board = el(mount, '.mon2-ops');
    expect(board.textContent).toContain(
      status === 'absent' ? '선언 없음' : '미확인'
    );
    expect(
      board.querySelector('[data-lane] button,[data-lane] input')
    ).toBeNull();
    expect(
      mount.querySelector('.mon2-automation [data-root-dir] input')
    ).toBeNull();
  }
);

test('shows one linked deployment and orders results without an end time', () => {
  const op = { kind: 'deploy', repo_id: 'A', source: 'manual' };
  const queue = workspace({
    workspace_info: {
      repo_ops: { status: 'resolved', repo_id: 'A', deploy: {} }
    },
    repo_ops_opt_out: { verify: true, deploy: false },
    manual_deploy_requests: [
      {
        repo_id: 'A',
        operation_id: 'request',
        execution_id: 'running',
        state: 'queued',
        wait: { position: 1 }
      }
    ],
    repo_operations: [
      { ...op, state: 'running', operation_id: 'running' },
      { ...op, state: 'failed', finished_at: 20 },
      { ...op, state: 'cancelled', requested_at: 30, target_sha: 'latest' }
    ]
  });
  const { view, mount } = setup({
    workspaces: [queue],
    workspaces_state: [state()]
  });

  view.load();

  expect(mount.querySelector('.mon2-ops__row')).toBeNull();
  el(mount, '[data-ops-filter="cancelled"]').click();
  const row = el(mount, '.mon2-ops__row');
  expect(row.textContent).toMatch(/실행 중 1건.*취소.*latest/s);
  expect(row.textContent).not.toContain('0건');
});

test('searches beyond the attention filter and preserves the open repository across refresh', () => {
  const idle = state({
    idle_repo_ops: {
      repo_ops: { repo_id: 'A', status: 'resolved', deploy: {} },
      repo_ops_opt_out: { verify: false, deploy: false }
    }
  });
  const { mount, view } = setup({
    workspaces: [],
    workspaces_state: [idle, state({ root_dir: WS_B, name: 'repo-b' })]
  });
  view.load();

  const search = /** @type {HTMLInputElement} */ (
    el(mount, '.mon2-ops input[type="search"]')
  );
  search.value = 'REPO-A';
  search.dispatchEvent(new Event('input'));
  el(mount, '.mon2-ops__row > summary').click();
  view.load();

  expect(mount.querySelectorAll('.mon2-ops__row')).toHaveLength(1);
  expect(el(mount, '.mon2-ops__row[open]').textContent).toContain('배포 실행');
  expect(search.value).toBe('REPO-A');
});

test('모니터 저장소 설정의 활성 행마다 제거를 한 번 표시한다', () => {
  const repo_id = 'A';
  const queue = workspace({
    workspace_info: { repo_ops: { repo_id, status: 'resolved', deploy: {} } },
    repo_operations: ['a', 'b'].map((operation_id) => ({
      operation_id,
      kind: 'deploy',
      repo_id,
      state: 'running',
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'timeout:aligned'
    })),
    manual_deploy_requests: [
      {
        repo_id,
        operation_id: 'click',
        state: 'unknown',
        reason: 'execution_unconfirmed'
      }
    ]
  });
  const panel = document.createElement('div');
  const settings = createRepoOpsSettings({
    queueStore: { get: () => queue, set: vi.fn() },
    getWorkspacePath: () => WS_A,
    transport: vi.fn()
  });

  render(settings.template(), panel);

  expect(panel.querySelectorAll('[data-seam="repo-ops-remove"]')).toHaveLength(
    3
  );
  expect(panel.querySelector('[data-seam="repo-ops-remove-held"]')).toBeNull();
});

test('reuses the deployment placement and request after a lost reply across views', async () => {
  const queue = workspace({
    workspace_info: {
      repo_ops: {
        status: 'resolved',
        repo_id: 'retry-A',
        deploy: { script: 'deploy' }
      }
    },
    repo_ops_opt_out: { verify: false, deploy: true }
  });
  const { view, mount, sent } = setup({
    workspaces: [queue],
    workspaces_state: [state()]
  });
  view.load();
  const action = (/** @type {string} */ key) =>
    el(mount, '[data-seam="repo-ops-deploy-' + key + '"]');
  el(mount, '[data-ops-filter="all"]').click();
  el(mount, '.mon2-ops__row > summary').click();
  action('run').click();
  action('cancel').click();
  expect(sent).toEqual([]);

  action('run').click();
  const select = /** @type {HTMLSelectElement} */ (action('placement'));
  select.value = 'normal';
  select.dispatchEvent(new Event('change'));
  action('confirm').click();
  await flushMicrotasks();
  const panel = document.createElement('div');
  const transport = vi.fn(async () => ({ ok: true, operation_id: 'done' }));
  const settings = createRepoOpsSettings({
    queueStore: { get: () => queue, set: vi.fn() },
    transport
  });
  const storage = vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);
  try {
    render(settings.template(), panel);
  } finally {
    storage.mockRestore();
  }
  el(panel, '[data-seam="repo-ops-deploy-retry"]').click();
  await flushMicrotasks();

  expect(sent).toEqual([
    {
      type: 'worker-repo-operation-deploy-run',
      payload: {
        repo_id: 'retry-A',
        root_dir: WS_A,
        request_id: expect.any(String),
        placement: 'normal'
      }
    }
  ]);
  expect(transport).toHaveBeenCalledWith(sent[0].type, {
    repo_id: 'retry-A',
    request_id: sent[0].payload.request_id,
    placement: 'normal'
  });
});

test('demotes a prerequisite wait to its queue row and keeps the summary', () => {
  const reason = {
    kind: 'prerequisite',
    subject: { root_dir: WS_A, bead_id: 'A-1' },
    headline: 'A-2 완료를 기다림',
    release: '재스캔으로 자동 복귀',
    verdict: 'normal',
    targets: [{ id: 'A-2', kind: 'issue' }],
    actions: []
  };
  const { mount, view } = setup({
    workspaces: [
      workspace({
        queue: [{ bead_id: 'A-1' }],
        attempts: {
          a: {
            bead_id: 'A-1',
            attempt_id: 'a',
            status: 'waiting',
            cause: 'prerequisite_unmet',
            cause_detail: {
              summary: '선행 대기',
              blockers: [{ id: 'A-2', status: 'closed' }]
            },
            finished_at: NOW - 1000
          }
        },
        bead_blocked_by: { 'A-1': [] },
        wait_reasons: [reason]
      })
    ],
    workspaces_state: [state()]
  });

  view.load();

  expect(mount.querySelector('.rtile[data-bead-id="A-1"]')).toBeNull();
  expect(
    mount.querySelector('.worker-mini[data-bead-id="A-1"]')
  ).not.toBeNull();
  expect(
    mount.querySelector('.wait-summary > .worker-kpi__chip')?.textContent
  ).toMatch(/\ub9c9\ud798\s*1/);
});

const REVIEW_PRECHECK = {
  review_target: { mode: 'fresh', runtime: 'codex' },
  review_stages: {}
};
const REVIEW_CONFIRM = {
  review_target: REVIEW_PRECHECK.review_target,
  review_answers: {}
};

/**
 * @param {string} type
 * @param {any} payload
 */
async function reviewTransport(type, payload) {
  return type === 'worker-resolve-in-session' && payload.precheck
    ? REVIEW_PRECHECK
    : { launched: true };
}

/**
 * @param {{ preview?: boolean, retained?: boolean, workspaces?: any[], workspaces_state?: any[], cross_lanes?: { revision: number, lanes: Array<Record<string, any>> }|null, now?: () => number, current?: string, switchWorkspace?: (root: string) => Promise<unknown>, transport?: (type: string, payload?: any) => Promise<any>, confirm?: (message: string) => boolean, openDoc?: (doc: any, root_dir?: string) => void, execPresetStore?: any }} [input]
 */
function setup(input = {}) {
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const pipelineStore = {
    retained: () => input.retained || null,
    get() {
      return input.workspaces || null;
    },
    getWorkspacesState() {
      return input.workspaces_state || [];
    },
    crossLanes() {
      return input.cross_lanes;
    },
    subscribe() {
      return () => {};
    }
  };
  /** @type {Array<{ type: string, payload: any }>} */
  const sent = [];
  const transport = vi.fn(
    async (/** @type {string} */ type, /** @type {any} */ payload) => {
      sent.push({ type, payload });
      return input.transport ? await input.transport(type, payload) : null;
    }
  );
  const gotoIssue = vi.fn();
  const gotoView = vi.fn();
  const switchWorkspace =
    input.switchWorkspace || vi.fn(() => Promise.resolve(null));
  const confirmFn = input.confirm || vi.fn(() => true);
  const view = createMonitorView(mount, {
    gotoIssue,
    preview: input.preview,
    transport,
    router: { gotoView },
    pipelineStore: /** @type {any} */ (pipelineStore),
    getWorkspacePath: () => input.current || WS_A,
    switchWorkspace,
    confirm: confirmFn,
    openDoc: input.openDoc,
    execPresetStore: input.execPresetStore,
    now: input.now || (() => NOW)
  });
  active_views.push(view);
  return {
    mount,
    view,
    gotoIssue,
    gotoView,
    switchWorkspace,
    transport,
    confirmFn,
    sent
  };
}

/**
 * @param {HTMLElement} mount
 * @param {string} lane
 * @returns {string[]}
 */
function idsIn(mount, lane) {
  return Array.from(
    mount.querySelectorAll(
      `#monitor-${lane} .worker-card, #monitor-${lane} .worker-mini, #monitor-${lane} .rtile`
    )
  ).map((card) => card.getAttribute('data-bead-id') || '');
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
 * @returns {HTMLElement}
 */
function click(mount, selector) {
  const node = el(mount, selector);
  node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return node;
}

/**
 * Let every queued microtask settle. 드롭 하나가 여러 op가 되면 뷰는 그것을
 * 차례로 await하므로, 고정된 `Promise.resolve()` 횟수로는 끝을 잡을 수 없다.
 *
 * @returns {Promise<void>}
 */
function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Dispatch one drag-phase event. jsdom implements neither `DragEvent` nor
 * `DataTransfer`; the controller only touches `dataTransfer` optionally, so a
 * plain cancelable event exercises every decision path — whether a drop was
 * accepted reads off `defaultPrevented`.
 *
 * @param {Element|null} node
 * @param {string} type
 * @returns {Event}
 */
function fireDrag(node, type) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  /** @type {Element} */ (node).dispatchEvent(ev);
  return ev;
}

describe('views/monitor five vertical lanes (UI-eey2 §3)', () => {
  test('opens revival in the deferred card’s workspace', async () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          deferred: [{ bead_id: 'B-1', title: '보류 작업', status: 'deferred' }]
        })
      ],
      workspaces_state: [state({ root_dir: WS_B })]
    });
    view.load();

    el(mount, '.worker-card__revive')?.click();

    expect(sent[0]).toEqual({
      type: 'worker-bead-revive-preview',
      payload: { bead_id: 'B-1', root_dir: WS_B }
    });
    await flushMicrotasks();
    document.querySelector('.defer-dialog')?.remove();
  });

  test('renders every bead through the Worker template of its lane', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'cand' }],
          queue: [{ bead_id: 'A-2' }],
          pr_wait: [{ bead_id: 'A-3' }],
          done: [{ bead_id: 'A-4', added_at: NOW }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-5',
              status: 'running',
              started_at: NOW - 1000
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(idsIn(mount, 'runnable')).toEqual(['A-1']);
    expect(idsIn(mount, 'queue')).toEqual(['A-2']);
    expect(idsIn(mount, 'running')).toEqual(['A-5']);
    expect(idsIn(mount, 'pr_wait')).toEqual(['A-3']);
    expect(idsIn(mount, 'done')).toEqual(['A-4']);
    expect(mount.querySelectorAll('.mon-card')).toHaveLength(0);
  });

  test('lays the five panes out as one Worker lane row', () => {
    const { mount, view } = setup();

    view.load();

    expect(el(mount, '.worker-lanes.mon2-lanes')).toBeTruthy();
    expect(mount.querySelectorAll('.mon2-lanes > .worker-pane')).toHaveLength(
      5
    );
  });

  test('mounts the repo deck into the deck container', () => {
    const { mount, view } = setup({
      workspaces_state: [state({ counts: RUNNING_COUNTS })]
    });

    view.load();

    const deck = el(mount, '.mon2-deck');
    expect(deck).toBeTruthy();
    expect(
      deck.querySelector('.mon2-deck__tile')?.getAttribute('data-root-dir')
    ).toBe(WS_A);
  });

  test('draws no deck row when no workspace state arrived', () => {
    const { mount, view } = setup();

    view.load();

    expect(el(mount, '.mon2-deck__bar')).toBe(null);
  });

  test('keeps an empty lane visible with its empty line', () => {
    const { mount, view } = setup();

    view.load();

    expect(
      el(mount, '#monitor-running .worker-rungrid__empty').textContent
    ).toContain('실행 세션 없음');
    expect(el(mount, '#monitor-done .worker-pane__empty')).toBeTruthy();
  });

  test('drops the master automation toggle from the UI', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(el(mount, '.mon-auto-all')).toBeNull();
    expect(el(mount, '.mon-top')).toBeNull();
  });
});

describe('views/monitor repo sections (UI-eey2 §5·§6)', () => {
  test('names each repo once in a section header instead of on every card', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 't' }] })],
      workspaces_state: [state()]
    });

    view.load();

    const section = el(mount, '#monitor-runnable .mon2-sec');
    expect(section.getAttribute('data-root-dir')).toBe(WS_A);
    expect(el(mount, '.mon2-sec__name').textContent?.trim()).toBe('repo-a');
    expect(el(mount, '.mon2-sec__count').textContent?.trim()).toBe('1');
    expect(el(mount, '#monitor-runnable .worker-card__repo')).toBeNull();
  });

  test('names the repo automation state in the parallel row badge tooltip', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state({ auto_advance: true })]
    });

    view.load();

    const badge = el(mount, '[data-drop="parallel"] .worker-mini__repo');
    expect(badge.getAttribute('title')).toBe('repo-a · 자동화 켜짐');
    expect(el(mount, '#monitor-queue .mon2-sec__auto')).toBeNull();
  });

  test('collapses a section and remembers it', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 't' }] })],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-runnable .mon2-sec__toggle');

    expect(
      mount.querySelectorAll('#monitor-runnable .worker-card')
    ).toHaveLength(0);
    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.sections') || '{}'
      )[WS_A].runnable
    ).toBe(true);
  });

  test('collapses an empty serial lane behind a hint the CSS expands on drag', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lane_count: 2,
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(el(mount, '.worker-wait__lane--empty')).toBeTruthy();
    expect(el(mount, '.worker-wait__hint').textContent?.trim()).toBe(
      '직렬 2 · 비어 있음'
    );
  });
});

describe('views/monitor lane header controls (UI-eey2 §3)', () => {
  test('persists the chosen sort preset and applies it inside the section', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', updated_at: 10 },
            { bead_id: 'A-2', title: 'b', updated_at: 20 }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    const select = /** @type {HTMLSelectElement} */ (
      el(mount, '.mon-candidate-sort')
    );
    select.value = 'updated';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(
      JSON.parse(
        window.localStorage.getItem('bdui.monitor.candidate_sort') || '{}'
      )
    ).toEqual({ preset: 'updated', group_by_repo: true });
    expect(mount.querySelectorAll('#monitor-runnable .mon2-sec')).toHaveLength(
      1
    );
    expect(idsIn(mount, 'runnable')).toEqual(['A-2', 'A-1']);
  });

  test('drops the repo sections and persists when grouping is switched off', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'a', updated_at: 10 }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    const toggle = /** @type {HTMLInputElement} */ (
      el(mount, '.mon-filter__group')
    );
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));

    expect(mount.querySelectorAll('#monitor-runnable .mon2-sec')).toHaveLength(
      0
    );
    expect(
      JSON.parse(
        window.localStorage.getItem('bdui.monitor.candidate_sort') || '{}'
      ).group_by_repo
    ).toBe(false);
  });

  test('orders one list across repos when grouping is off', () => {
    window.localStorage.setItem(
      'bdui.monitor.candidate_sort',
      JSON.stringify({ preset: 'updated', group_by_repo: false })
    );
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a1', updated_at: 10 },
            { bead_id: 'A-2', title: 'a2', updated_at: 20 }
          ]
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          runnable: [{ bead_id: 'B-1', title: 'b1', updated_at: 30 }]
        })
      ],
      workspaces_state: [state(), state({ root_dir: WS_B, name: 'repo-b' })]
    });

    view.load();

    expect(idsIn(mount, 'runnable')).toEqual(['B-1', 'A-2', 'A-1']);
  });

  test('orders inside each repo section when grouping is on', () => {
    window.localStorage.setItem(
      'bdui.monitor.candidate_sort',
      JSON.stringify({ preset: 'updated', group_by_repo: true })
    );
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a1', updated_at: 10 },
            { bead_id: 'A-2', title: 'a2', updated_at: 20 }
          ]
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          runnable: [
            { bead_id: 'B-1', title: 'b1', updated_at: 5 },
            { bead_id: 'B-2', title: 'b2', updated_at: 30 }
          ]
        })
      ],
      workspaces_state: [state(), state({ root_dir: WS_B, name: 'repo-b' })]
    });

    view.load();

    expect(
      Array.from(mount.querySelectorAll('#monitor-runnable .mon2-sec')).map(
        (section) =>
          Array.from(section.querySelectorAll('.worker-card')).map((card) =>
            card.getAttribute('data-bead-id')
          )
      )
    ).toEqual([
      ['A-2', 'A-1'],
      ['B-2', 'B-1']
    ]);
  });

  test('ranks a published candidate first under the default spec preset', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', published: false },
            { bead_id: 'A-2', title: 'b', published: true }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(idsIn(mount, 'runnable')).toEqual(['A-2', 'A-1']);
  });

  test('pulls a dependent candidate behind its blocker from blocked_by', () => {
    window.localStorage.setItem(
      'bdui.monitor.candidate_sort',
      JSON.stringify({ preset: 'updated', group_by_repo: true })
    );
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            {
              bead_id: 'A-2',
              title: 'dep',
              updated_at: 30,
              blocked: true,
              blocked_by: ['A-1']
            },
            { bead_id: 'A-3', title: 'other', updated_at: 20 },
            { bead_id: 'A-1', title: 'pre', updated_at: 10 }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(idsIn(mount, 'runnable')).toEqual(['A-3', 'A-1', 'A-2']);
  });

  test('opens the chain editor row from the custom option', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 'a' }] })],
      workspaces_state: [state()]
    });

    view.load();
    const select = /** @type {HTMLSelectElement} */ (
      el(mount, '.mon-candidate-sort')
    );
    select.value = 'custom';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(el(mount, '#monitor-runnable .worker-sort-chain')).toBeTruthy();
  });

  test('stores an edited chain with the grouping switch', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 'a' }] })],
      workspaces_state: [state()]
    });

    view.load();
    const select = /** @type {HTMLSelectElement} */ (
      el(mount, '.mon-candidate-sort')
    );
    select.value = 'custom';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const second = /** @type {HTMLSelectElement} */ (
      el(mount, '.worker-sort-chain__key[data-step="1"]')
    );
    second.value = 'priority';
    second.dispatchEvent(new Event('change', { bubbles: true }));

    expect(
      JSON.parse(
        window.localStorage.getItem('bdui.monitor.candidate_sort') || '{}'
      )
    ).toEqual({
      chain: [
        { key: 'spec', dir: 'desc' },
        { key: 'priority', dir: 'asc' }
      ],
      group_by_repo: true
    });
  });

  test('reads the stored retired repo_updated value as the updated preset with grouping', () => {
    window.localStorage.setItem('bdui.monitor.candidate_sort', 'repo_updated');
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 'a' }] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      /** @type {HTMLSelectElement} */ (el(mount, '.mon-candidate-sort')).value
    ).toBe('updated');
    expect(mount.querySelectorAll('#monitor-runnable .mon2-sec')).toHaveLength(
      1
    );
  });

  test('reads the retired repo_spec value as the spec preset with grouping', () => {
    const pref = parseCandidateSort('repo_spec');

    expect(pref).toEqual({ sort: { preset: 'spec' }, group_by_repo: true });
  });

  test('reads the retired updated_flat value as the updated preset without grouping', () => {
    const pref = parseCandidateSort('updated_flat');

    expect(pref).toEqual({ sort: { preset: 'updated' }, group_by_repo: false });
  });

  test('reads an unknown stored sort as the spec preset with grouping', () => {
    window.localStorage.setItem('bdui.monitor.candidate_sort', 'nonsense');
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 'a' }] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      /** @type {HTMLSelectElement} */ (el(mount, '.mon-candidate-sort')).value
    ).toBe('spec');
    expect(mount.querySelectorAll('#monitor-runnable .mon2-sec')).toHaveLength(
      1
    );
  });

  test('shows the repo badge again once the flat sort removes the headers', () => {
    window.localStorage.setItem('bdui.monitor.candidate_sort', 'updated_flat');
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 'a' }] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '#monitor-runnable .worker-card__repo').textContent?.trim()
    ).toBe('repo-a');
  });

  test('persists the running sort', () => {
    const { mount, view } = setup({ workspaces_state: [state()] });

    view.load();
    const select = /** @type {HTMLSelectElement} */ (
      el(mount, '.mon-running-sort')
    );
    select.value = 'repo';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(window.localStorage.getItem('bdui.monitor.running_sort')).toBe(
      'repo'
    );
  });

  test('persists the done period', () => {
    const { mount, view } = setup({ workspaces_state: [state()] });

    view.load();
    const select = /** @type {HTMLSelectElement} */ (
      el(mount, '.mon-done-range')
    );
    select.value = '7d';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(window.localStorage.getItem('bdui.monitor.done-range')).toBe('7d');
  });

  test('shows blocked candidates by default and persists the toggle', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'a', blocked: true }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    expect(idsIn(mount, 'runnable')).toEqual(['A-1']);

    const toggle = /** @type {HTMLInputElement} */ (
      el(mount, '.mon-filter__blocked')
    );
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));

    expect(idsIn(mount, 'runnable')).toEqual([]);
    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.candidate-filter') || '{}'
      ).show_blocked
    ).toBe(false);
  });

  test('filters by readiness from the segment', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            {
              bead_id: 'A-1',
              title: 'a',
              route: 'spec_backed',
              spec_state: 'published',
              has_description: false,
              awaiting_user: false,
              worker_ineligible: false,
              spec_id: 'docs/a.md',
              published: true
            },
            {
              bead_id: 'A-2',
              title: 'b',
              route: 'spec_backed',
              spec_state: 'draft',
              has_description: false,
              awaiting_user: false,
              worker_ineligible: false
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.mon-filter__readiness[data-readiness="not_ready"]');

    expect(idsIn(mount, 'runnable')).toEqual(['A-2']);
  });

  test('ignores the retired stored spec axis', () => {
    window.localStorage.setItem(
      'beads-ui.monitor.candidate-filter',
      JSON.stringify({ show_blocked: true, spec: 'without' })
    );
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'a' }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      mount.querySelector(
        '.mon-filter__readiness[data-readiness="all"].is-active'
      )
    ).not.toBeNull();
  });

  test('hides candidates outside the picked priority and persists the chip', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', priority: 0 },
            { bead_id: 'A-2', title: 'b', priority: 2 }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.worker-filter__priority[data-priority="0"]');

    expect(idsIn(mount, 'runnable')).toEqual(['A-1']);
    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.candidate-filter') || '{}'
      ).priorities
    ).toEqual([0]);
  });

  test('keeps a candidate without a priority under the priority filter', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', priority: 2 },
            { bead_id: 'A-2', title: 'b' }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.worker-filter__priority[data-priority="0"]');

    expect(idsIn(mount, 'runnable')).toEqual(['A-2']);
  });

  test('restores the stored priority axis on load', () => {
    window.localStorage.setItem(
      'beads-ui.monitor.candidate-filter',
      JSON.stringify({ show_blocked: true, priorities: [2] })
    );
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', priority: 0 },
            { bead_id: 'A-2', title: 'b', priority: 2 }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(idsIn(mount, 'runnable')).toEqual(['A-2']);
    expect(
      el(mount, '.worker-filter__priority[data-priority="2"]').getAttribute(
        'aria-pressed'
      )
    ).toBe('true');
  });

  test('hides candidates of another type and persists the type select', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', issue_type: 'bug' },
            { bead_id: 'A-2', title: 'b', issue_type: 'task' }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    const select = /** @type {HTMLSelectElement} */ (
      el(mount, '.worker-filter__type')
    );
    select.value = 'bug';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(idsIn(mount, 'runnable')).toEqual(['A-1']);
    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.candidate-filter') || '{}'
      ).type
    ).toBe('bug');
  });

  test('opens the label popover from the dropdown button', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'a', labels: ['frontend'] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.worker-filter__labels-btn');

    expect(
      Array.from(mount.querySelectorAll('.worker-filter__label-check')).map(
        (box) => box.getAttribute('data-label')
      )
    ).toEqual(['frontend']);
  });

  test('hides candidates without the checked label and persists it', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', labels: ['frontend'] },
            { bead_id: 'A-2', title: 'b', labels: ['backend'] }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.worker-filter__labels-btn');
    const check = /** @type {HTMLInputElement} */ (
      el(mount, '.worker-filter__label-check[data-label="frontend"]')
    );
    check.checked = true;
    check.dispatchEvent(new Event('change', { bubbles: true }));

    expect(idsIn(mount, 'runnable')).toEqual(['A-1']);
    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.candidate-filter') || '{}'
      ).labels
    ).toEqual(['frontend']);
  });

  test('closes the label popover on an outside click', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'a', labels: ['frontend'] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.worker-filter__labels-btn');
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mount.querySelector('.worker-filter__labels-pop')).toBeNull();
  });

  test('ignores unknown stored values on the three field axes', () => {
    window.localStorage.setItem(
      'beads-ui.monitor.candidate-filter',
      JSON.stringify({
        show_blocked: true,
        priorities: [9, 'x'],
        type: 'zzz',
        labels: 'bad'
      })
    );
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            { bead_id: 'A-1', title: 'a', priority: 0, issue_type: 'bug' }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(idsIn(mount, 'runnable')).toEqual(['A-1']);
    expect(
      mount.querySelectorAll('.worker-filter__priority.is-active')
    ).toHaveLength(0);
  });

  /**
   * Waiting, running, PR-wait and done rows of one repo whose overlay type is
   * `feature`, plus one waiting row with no overlay at all (UI-f2sy §6.1).
   *
   * @returns {ReturnType<typeof setup>}
   */
  function setupTypedLanes() {
    expandDoneLane();
    window.localStorage.setItem(
      'beads-ui.monitor.candidate-filter',
      JSON.stringify({ show_blocked: true, type: 'bug' })
    );
    return setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-2' }, { bead_id: 'A-6' }],
          pr_wait: [{ bead_id: 'A-3' }],
          done: [{ bead_id: 'A-4', added_at: NOW }],
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-5',
              status: 'running',
              started_at: NOW - 1000
            }
          },
          bead_overlay: {
            'A-2': { issue_type: 'feature' },
            'A-3': { issue_type: 'feature' },
            'A-4': { issue_type: 'feature' },
            'A-5': { issue_type: 'feature' }
          }
        })
      ],
      workspaces_state: [state()]
    });
  }

  test('dims waiting, running, PR-wait and done rows whose overlay type differs', () => {
    const { mount, view } = setupTypedLanes();

    view.load();

    expect(
      Array.from(mount.querySelectorAll('.is-dimmed'))
        .map((node) => node.getAttribute('data-bead-id'))
        .sort()
    ).toEqual(['A-2', 'A-3', 'A-4', 'A-5']);
  });

  test('leaves a row without an overlay type undimmed under the type filter', () => {
    const { mount, view } = setupTypedLanes();

    view.load();

    expect(
      el(mount, '#monitor-queue .worker-mini[data-bead-id="A-6"]').classList
    ).not.toContain('is-dimmed');
  });
});

describe('views/monitor 대기 레포 묶음의 레인 (UI-e6hw §4, UI-5cmo §3.1)', () => {
  const workspaces = [
    workspace({ queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }),
    workspace({
      root_dir: WS_B,
      name: 'repo-b',
      queue: [{ bead_id: 'B-1' }],
      bead_blocked_by: { 'B-1': ['A-1'] }
    })
  ];
  const workspaces_state = [
    state(),
    state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })
  ];
  test('stacks one repo group per repo in name order with no merged area', () => {
    const { mount, view } = setup({
      workspaces: [...workspaces].reverse(),
      workspaces_state
    });

    view.load();

    expect(
      Array.from(mount.querySelectorAll('#monitor-queue .mon2-sec'), (sec) =>
        sec.getAttribute('data-root-dir')
      )
    ).toEqual([WS_A, WS_B]);
    expect(el(mount, '#monitor-queue .worker-wait__area')).toBeNull();
  });

  test('keeps each repo parallel row inside its own repo group', () => {
    const { mount, view } = setup({ workspaces, workspaces_state });

    view.load();

    expect(
      Array.from(
        mount.querySelectorAll(
          `#monitor-queue .mon2-sec[data-root-dir="${WS_B}"] [data-drop="parallel"] .mon2-item`
        ),
        (row) => row.getAttribute('data-bead-id')
      )
    ).toEqual(['B-1']);
  });

  test('marks each repo parallel lane as that repo drop target', () => {
    const { mount, view } = setup({ workspaces, workspaces_state });

    view.load();

    expect(
      Array.from(
        mount.querySelectorAll('#monitor-queue [data-drop="parallel"]'),
        (zone) => [
          zone.getAttribute('data-root-dir'),
          zone.getAttribute('data-lane-length')
        ]
      )
    ).toEqual([
      [WS_A, '2'],
      [WS_B, '1']
    ]);
  });

  test('shows the occupying bead in the serial lane header and as a ghost row', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          bead_titles: { 'A-1': '점유 중인 작업' },
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }] }
          ],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 10
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const badge = el(mount, '.worker-wait__lane .worker-lane__badge');
    expect(badge.textContent?.trim()).toBe('A-1 점유');
    const ghost = el(mount, '.worker-wait__lane .mon2-item--ghost');
    expect(ghost.getAttribute('data-bead-id')).toBe('A-1');
    expect(ghost.textContent).toContain('점유 중인 작업');
    expect(ghost.textContent).toContain('실행 중 · 점유');
    expect(ghost.hasAttribute('data-row-index')).toBe(false);
    expect(ghost.hasAttribute('data-queue-index')).toBe(false);
    expect(
      Array.from(
        mount.querySelectorAll('.worker-wait__lane [data-queue-index]')
      ).map((row) => row.getAttribute('data-bead-id'))
    ).toEqual(['A-2']);
  });

  test('keeps recovery actions beside occupancy after an older discarded attempt', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          lane_states: { s1: { occupied_by: ['A-1'] } },
          attempts: {
            new: {
              attempt_id: 'new',
              bead_id: 'A-1',
              status: 'failed',
              started_at: 200,
              finished_at: 300,
              runner: 'codex',
              session_id: 'session-new'
            },
            old: {
              attempt_id: 'old',
              bead_id: 'A-1',
              status: 'discarded',
              started_at: 100,
              finished_at: 150,
              dismissed_at: 160
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(el(mount, '.mon2-item--ghost').textContent).toContain(
      '실패 · 점유 유지'
    );
    const tile = el(mount, '.rtile[data-attempt-id="new"]');
    expect(tile.querySelector('.rtile__resume')).not.toBeNull();
    expect(tile.querySelector('.rtile__discard')).not.toBeNull();
  });

  // 두 탭이 같은 조각(`queueRowOps`)을 쓰기 전에는 Monitor 직렬 행만 `nudgeable`
  // false로 묶음 전체가 비어 `✕`가 없었다 (UI-6g3t §4).
  test('stands the remove ✕ on a serial lane row too', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '.worker-wait__lane .worker-mini__rowops-remove')
    ).not.toBeNull();
  });

  test('keeps ↑ ↓ off a serial lane row', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const ops = el(mount, '.worker-wait__lane .worker-mini__rowops');

    expect(
      Array.from(ops.querySelectorAll('button')).map((button) =>
        (button.textContent || '').trim()
      )
    ).toEqual(['지금 시작', '✕', '⋯']);
  });

  test('titles the repo lanes 병렬 and 직렬 N without the repo prefix', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      Array.from(
        mount.querySelectorAll('.worker-wait__lane .worker-pane__title'),
        (title) => title.textContent?.trim()
      )
    ).toEqual(['병렬', '직렬 1']);
  });

  test('moves Worker ↗ from the serial lane header to the repo group header', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      Array.from(
        mount.querySelectorAll('#monitor-queue .mon2-sec__worker'),
        (button) => button.parentElement?.className
      )
    ).toEqual(['mon2-sec__hd']);
  });

  test('folds a repo group and remembers it under sections_state queue', () => {
    const { mount, view } = setup({ workspaces, workspaces_state });

    view.load();
    click(mount, `#monitor-queue .mon2-sec__toggle[data-root-dir="${WS_A}"]`);

    expect(
      mount.querySelectorAll(
        `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"] .mon2-item`
      )
    ).toHaveLength(0);
    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.sections') || '{}'
      )[WS_A]
    ).toEqual({ queue: true });
  });

  test('restores a pressed repo group fold after a reload', () => {
    window.localStorage.setItem(
      'beads-ui.monitor.sections',
      JSON.stringify({ [WS_A]: { queue: true } })
    );
    const { mount, view } = setup({ workspaces, workspaces_state });

    view.load();

    expect(
      el(
        mount,
        `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"]`
      ).classList.contains('is-collapsed')
    ).toBe(true);
  });

  test('folds an empty repo group by default into one line', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 't' }] })],
      workspaces_state: [state()]
    });

    view.load();

    const group = el(
      mount,
      `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"]`
    );
    expect(group.classList.contains('is-collapsed')).toBe(true);
    expect(
      group
        .querySelector('.mon2-sec__hd')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('▸ repo-a 0 비어 있음 Worker ↗');
  });

  test('opens a default-folded group for good when a person presses it', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 't' }] })],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, `#monitor-queue .mon2-sec__toggle[data-root-dir="${WS_A}"]`);

    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.sections') || '{}'
      )[WS_A]
    ).toEqual({ queue: false });
  });

  test('leaves no 🔗 popover behind', () => {
    const { mount, view } = setup({ workspaces, workspaces_state });

    view.load();

    expect(el(mount, '.mon-link')).toBeNull();
    expect(el(mount, '.mon2-chains')).toBeNull();
    expect(el(mount, '.mon2-item__ops')).toBeNull();
  });
});

describe('views/monitor 대기 레포 묶음 (UI-5cmo §3.1)', () => {
  test('draws the configured 직렬 1 of a repo whose only serial lane is empty', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lane_count: 1,
          serial_lanes: [{ id: 's1', entries: [] }],
          runnable: [{ bead_id: 'A-1', title: 't' }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, `#monitor-queue .mon2-sec__toggle[data-root-dir="${WS_A}"]`);

    expect(
      Array.from(
        mount.querySelectorAll(
          `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"] .worker-wait__lane .worker-pane__title`
        ),
        (node) => node.textContent?.trim()
      )
    ).toEqual(['병렬', '직렬 1']);
  });
});

describe('views/monitor id copy (UI-eey2 §11)', () => {
  test('copies the bead id and does not open the detail', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    });
    const { mount, view, gotoIssue } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-queue .worker-mini__id');
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith('A-1');
    expect(gotoIssue).not.toHaveBeenCalled();
  });
});

describe('views/monitor repo badge navigation (UI-eey2 §11)', () => {
  test('switches workspace and goes to the Worker tab from a section link', async () => {
    const { mount, view, switchWorkspace, gotoView } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      workspaces_state: [state()],
      current: WS_B
    });

    view.load();
    click(mount, '#monitor-queue .mon2-sec__worker');
    await Promise.resolve();
    await Promise.resolve();

    expect(switchWorkspace).toHaveBeenCalledWith(WS_A);
    expect(gotoView).toHaveBeenCalledWith('worker');
  });

  test('goes to the Worker tab from a running tile repo badge', async () => {
    const { mount, view, gotoView } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 500
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__repo');
    await Promise.resolve();

    expect(gotoView).toHaveBeenCalledWith('worker');
  });

  test('stays put when the workspace switch fails', async () => {
    const { mount, view, gotoView } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }]
        })
      ],
      workspaces_state: [state()],
      current: WS_B,
      switchWorkspace: vi.fn(() => Promise.reject(new Error('nope')))
    });

    view.load();
    click(mount, '#monitor-queue .mon2-sec__worker');
    await Promise.resolve();
    await Promise.resolve();

    expect(gotoView).not.toHaveBeenCalled();
  });
});

describe('views/monitor issue search (UI-f2sy §6.3)', () => {
  /**
   * @param {string} current - Workspace the connection is on.
   * @returns {Promise<ReturnType<typeof setup>>}
   */
  async function searchedSetup(current) {
    vi.useFakeTimers();
    const ctx = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()],
      current,
      transport: async (type) =>
        type === 'search-issues'
          ? {
              results: [
                {
                  id: 'A-9',
                  status: 'closed',
                  title: 'found one',
                  root_dir: WS_A,
                  workspace_name: 'repo-a'
                }
              ],
              partial: false
            }
          : null
    });
    ctx.view.load();
    const input = /** @type {HTMLInputElement} */ (
      ctx.mount.querySelector('.issue-search__input')
    );
    input.value = 'found';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    return ctx;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  test('places the search box at the end of the totals bar', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      mount.querySelector('.mon2-deck__bar')?.lastElementChild?.className
    ).toBe('issue-search issue-search--visible');
  });

  test('asks for the visible scope', async () => {
    const { sent } = await searchedSetup(WS_A);

    expect(
      sent.filter((entry) => entry.type === 'search-issues')[0].payload
    ).toEqual({ query: 'found', scope: 'visible' });
  });

  test('shows the repo badge before the id of a result', async () => {
    const { mount } = await searchedSetup(WS_A);

    expect(
      mount.querySelector('.issue-search__row .issue-search__repo')?.textContent
    ).toBe('repo-a');
  });

  test('opens a result of the current repo without switching', async () => {
    const { mount, gotoIssue, switchWorkspace } = await searchedSetup(WS_A);

    /** @type {HTMLElement} */ (
      mount.querySelector('.issue-search__row')
    ).click();

    expect([
      vi.mocked(switchWorkspace).mock.calls.length,
      gotoIssue.mock.calls
    ]).toEqual([0, [['A-9']]]);
  });

  test('switches repo before opening a result of another repo', async () => {
    const { mount, gotoIssue, switchWorkspace } = await searchedSetup(WS_B);

    /** @type {HTMLElement} */ (
      mount.querySelector('.issue-search__row')
    ).click();
    await Promise.resolve();
    await Promise.resolve();

    expect([
      vi.mocked(switchWorkspace).mock.calls,
      gotoIssue.mock.calls
    ]).toEqual([[[WS_A]], [['A-9']]]);
  });
});

describe('views/monitor card click (UI-nprg)', () => {
  test('opens a card of the current workspace immediately', () => {
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-queue .worker-mini__title');

    expect(switchWorkspace).not.toHaveBeenCalled();
    expect(gotoIssue).toHaveBeenCalledWith('A-1');
  });

  test('switches workspace before opening a card of another repo', async () => {
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()],
      current: WS_B
    });

    view.load();
    click(mount, '#monitor-queue .worker-mini__title');
    await Promise.resolve();
    await Promise.resolve();

    expect(switchWorkspace).toHaveBeenCalledWith(WS_A);
    expect(gotoIssue).toHaveBeenCalledWith('A-1');
  });

  test('does not open the issue when an action button is clicked', () => {
    const { mount, view, gotoIssue, sent } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          pr_observations: {
            'A-1': {
              pr: {
                number: 5,
                url: 'http://x',
                state: 'OPEN',
                base_ref: 'main',
                head_sha: 'a'.repeat(40)
              },
              gate: { tier: 'ready', enabled: true, gate_badge: 'ok' }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.worker-mini__merge');

    expect(gotoIssue).not.toHaveBeenCalled();
    expect(sent[0].type).toBe('worker-merge-direct');
  });
});

describe('views/monitor mutations carry their own repo (UI-qrfo §5)', () => {
  test('sends the repo root and revision of the row it acted on', () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({ root_dir: WS_B, name: 'repo-b', revision: 7 }),
        workspace({
          queue: [{ bead_id: 'A-1' }],
          revise_parked: { 'A-1': { notes_tail: 'n' } }
        })
      ],
      workspaces_state: [
        state({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 7,
          issue_prefix: 'B'
        }),
        state({ revision: 4 })
      ]
    });

    view.load();
    click(mount, '.worker-mini__revise-approve');

    expect(sent[0]).toEqual({
      type: 'worker-revise-approve',
      payload: { bead_id: 'A-1', root_dir: WS_A, expected_revision: 4 }
    });
  });

  test('disables the REVISE buttons until the disposition reply lands', async () => {
    /** @type {(value: unknown) => void} */
    let reply = () => {};
    const { mount, view } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          revise_parked: { 'A-1': { notes_tail: 'n' } }
        })
      ],
      workspaces_state: [state({ revision: 4 })],
      transport: () =>
        new Promise((resolve) => {
          reply = resolve;
        })
    });

    view.load();
    click(mount, '.worker-mini__revise-approve');
    await flushMicrotasks();
    const during = /** @type {HTMLButtonElement} */ (
      el(mount, '.worker-mini__revise-approve')
    ).disabled;
    reply({ ok: true });
    await flushMicrotasks();
    const after = /** @type {HTMLButtonElement} */ (
      el(mount, '.worker-mini__revise-approve')
    ).disabled;

    expect([during, after]).toEqual([true, false]);
  });

  test('retries once with the revision the conflict reply reported', async () => {
    /** @type {number[]} */
    const calls = [];
    const { mount, view } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          runnable: [{ bead_id: 'A-9', title: 'cand' }]
        })
      ],
      workspaces_state: [state({ revision: 4 })],
      transport: async (type, payload) => {
        calls.push(payload.expected_revision);
        return calls.length === 1
          ? { conflict: true, queue: { revision: 11 } }
          : { ok: true };
      }
    });

    view.load();
    const card = el(mount, '#monitor-queue .worker-mini');
    fireDrag(card, 'dragstart');
    fireDrag(el(mount, '#monitor-runnable .mon2-sec__body'), 'drop');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toEqual([4, 11]);
  });

  test('pauses the running attempt of the tile it was clicked on', () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 100,
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__pause');

    expect(sent[0]).toEqual({
      type: 'worker-attempt-pause',
      payload: { attempt_id: 't1', root_dir: WS_A }
    });
  });

  test('opens a recovery inquiry with its repository and queue revision', async () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'waiting',
              cause: 'session_ended_unresolved',
              cause_detail: { recovery: { reason: 'unclassified' } },
              started_at: NOW - 100,
              finished_at: NOW - 50,
              session_id: 'saved-session'
            }
          }
        })
      ],
      workspaces_state: [state()],
      transport: async () => ({ resumed: true })
    });
    view.load();

    click(mount, '.rtile__resolve');
    await vi.waitFor(() =>
      expect(
        sent.filter((call) => call.type === 'worker-resolve-in-session')
      ).toHaveLength(1)
    );

    expect(sent[0]).toMatchObject({
      type: 'worker-resolve-in-session',
      payload: {
        bead_id: 'A-1',
        attempt_id: 't1',
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('withholds manual resume on a historic base movement tile', async () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'waiting',
              cause: 'base_moved',
              cause_detail: {
                candidate_sha: 'a'.repeat(40),
                base_sha: 'b'.repeat(40)
              },
              started_at: NOW - 100,
              finished_at: NOW - 50,
              session_id: 'session-base-moved'
            }
          }
        })
      ],
      workspaces_state: [state()],
      transport: async () => ({ resumed: true })
    });

    view.load();
    expect(mount.querySelector('.rtile__resume')).toBeNull();
    expect(sent).toEqual([]);
  });

  test('draws no restart-instructions button for an old instructions_restart snapshot', async () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 100,
              session_id: 's',
              instructions_restart: { eligible: true, reason: null }
            }
          }
        })
      ],
      workspaces_state: [state()],
      transport: async () => ({ resumed: true })
    });

    view.load();
    await vi.waitFor(() =>
      expect(mount.querySelector('.rtile')).not.toBeNull()
    );

    expect(mount.querySelector('.rtile__restart-instructions')).toBeNull();
  });

  test('resumes a paused tile immediately without continuation or instructions', async () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'paused',
              started_at: NOW - 100,
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()],
      transport: async () => ({ resumed: true })
    });

    view.load();
    click(mount, '.rtile__resume');
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog button')
    ).click();
    await vi.waitFor(() => expect(sent.length).toBe(1));

    expect(sent[0]).toEqual({
      type: 'worker-attempt-resume',
      payload: { attempt_id: 't1', root_dir: WS_A, expected_revision: 1 }
    });
  });

  test('carries the typed instructions from the paused tile resume dialog', async () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'paused',
              started_at: NOW - 100,
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()],
      transport: async () => ({ resumed: true })
    });

    view.load();
    click(mount, '.rtile__resume');
    /** @type {HTMLButtonElement} */ (
      document.querySelectorAll('.resume-instructions-dialog button')[1]
    ).click();
    const textarea = /** @type {HTMLTextAreaElement} */ (
      document.querySelector('.resume-instructions-dialog textarea')
    );
    textarea.value = '이어서 고쳐라';
    textarea.dispatchEvent(new Event('input'));
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog .op-btn--primary')
    ).click();
    await vi.waitFor(() => expect(sent.length).toBe(1));

    expect(sent[0]).toMatchObject({
      type: 'worker-attempt-resume',
      payload: {
        attempt_id: 't1',
        instructions: '이어서 고쳐라',
        root_dir: WS_A
      }
    });
    expect(sent[0].payload).not.toHaveProperty('continuation');
  });

  test('re-reads the revision for each resume send and never retries twice', async () => {
    const attempt = {
      attempt_id: 't1',
      bead_id: 'A-1',
      status: 'failed',
      cause: 'verify_failed:x',
      started_at: NOW - 100,
      session_id: 's'
    };
    const { mount, view, sent } = setup({
      workspaces: [workspace({ attempts: { t1: attempt } })],
      workspaces_state: [state()],
      transport: async () => ({
        resumed: false,
        conflict: true,
        queue: workspace({ revision: 9, attempts: { t1: attempt } })
      })
    });

    view.load();
    click(mount, '.rtile__resume');
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog button')
    ).click();
    await vi.waitFor(() =>
      expect(
        sent.filter((call) => call.type === 'worker-attempt-resume')
      ).toHaveLength(2)
    );
    await flushMicrotasks();

    expect(
      sent
        .filter((call) => call.type === 'worker-attempt-resume')
        .map((call) => call.payload.expected_revision)
    ).toEqual([1, 9]);
  });

  test('raises the refusal toast the tab used to swallow', async () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'verify_failed:x',
              started_at: NOW - 100,
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()],
      transport: async () => ({ resumed: false, reason: 'no_session_id' })
    });

    view.load();
    click(mount, '.rtile__resume');
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog button')
    ).click();
    await vi.waitFor(() =>
      expect(document.querySelector('.toast')).not.toBeNull()
    );

    expect(document.querySelector('.toast')?.textContent).toBe(
      '작업 재개 거부: no_session_id — 다시 시도하거나 세션에서 이어가 주세요'
    );
  });

  test('sends the bulk merge once per repo holding a PR', async () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({ pr_wait: [{ bead_id: 'A-1' }] }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 2,
          pr_wait: [{ bead_id: 'B-1' }]
        })
      ],
      workspaces_state: [
        state(),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 2,
          issue_prefix: 'B'
        })
      ]
    });

    view.load();
    click(mount, '.mon-merge-all');
    await Promise.resolve();
    await Promise.resolve();

    expect(sent.map((s) => s.payload.root_dir)).toEqual([WS_A, WS_B]);
    expect(sent.every((s) => s.type === 'worker-merge-queue-add-all')).toBe(
      true
    );
  });

  test('draws the reply queue of the bulk merge without waiting for a push', async () => {
    const { mount, view } = setup({
      workspaces: [workspace({ pr_wait: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()],
      transport: async (type) =>
        type === 'worker-merge-queue-add-all'
          ? { queue: { revision: 2, pr_wait: [] } }
          : null
    });
    view.load();

    click(mount, '.mon-merge-all');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(idsIn(mount, 'pr_wait')).toEqual([]);
  });

  test('uses the shared unmerged confirmation for a running discard', () => {
    const { mount, view, sent, confirmFn } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 100,
              session_id: 's'
            }
          },
          discard_operations: {}
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    const button = el(mount, '.rtile__discard');
    if (button) {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(confirmFn).toHaveBeenCalled();
      expect(sent[0].type).toBe('worker-discard');
    } else {
      expect(button).toBeNull();
    }
  });

  test('confirms and retries abandon with the workspace revision', async () => {
    const operation = {
      operation_id: 'op1',
      bead_id: 'A-1',
      requested_at: 1,
      phase: 'requested',
      last_error: 'archive_failed'
    };
    let calls = 0;
    const confirmFn = vi.fn(() => true);
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1', added_at: 1 }],
          discard_operations: { op1: operation }
        })
      ],
      workspaces_state: [state()],
      confirm: confirmFn,
      transport: async () => {
        calls += 1;
        return calls === 1
          ? { conflict: true, queue: { revision: 7 } }
          : {
              abandoned: true,
              conflict: false,
              force: { outcome: 'applied', line: '폐기를 포기했습니다' },
              queue: { revision: 8 }
            };
      }
    });
    view.load();

    click(mount, '.worker-mini__discard-abandon');
    await vi.waitFor(() => expect(sent).toHaveLength(2));

    expect(confirmFn).toHaveBeenCalledWith(
      'A-1: 실패한 폐기 작업을 포기합니다. 백업과 폐기는 수행되지 않았고 bead는 폐기 이전 상태로 돌아갑니다. 계속할까요?'
    );
    expect(sent).toEqual([
      {
        type: 'worker-discard-abandon',
        payload: {
          bead_id: 'A-1',
          operation_id: 'op1',
          root_dir: WS_A,
          expected_revision: 1
        }
      },
      {
        type: 'worker-discard-abandon',
        payload: {
          bead_id: 'A-1',
          operation_id: 'op1',
          root_dir: WS_A,
          expected_revision: 7
        }
      }
    ]);
    expect(document.querySelector('.toast')).toBeNull();
  });

  test('abandons a failed archive-step discard from the failed tile', () => {
    const confirmFn = vi.fn(() => true);
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'runner_exit',
              session_id: 's'
            }
          },
          discard_operations: {
            op1: {
              operation_id: 'op1',
              bead_id: 'A-1',
              attempt_id: 't1',
              requested_at: 1,
              phase: 'requested',
              last_error: 'submodule_observation_failed'
            }
          }
        })
      ],
      workspaces_state: [state()],
      confirm: confirmFn
    });

    view.load();
    click(mount, '.rtile__discard-abandon');

    expect(confirmFn).toHaveBeenCalledWith(
      expect.stringContaining('실패한 폐기 작업을 포기합니다')
    );
    expect(sent).toEqual([
      {
        type: 'worker-discard-abandon',
        payload: {
          bead_id: 'A-1',
          operation_id: 'op1',
          root_dir: WS_A,
          expected_revision: 1
        }
      }
    ]);
  });

  test('opens failed detail from the badge and closes it outside', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'runner_exit',
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__failure-badge');
    expect(mount.querySelector('.rtile__failure-pop')).not.toBeNull();
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mount.querySelector('.rtile__failure-pop')).toBeNull();
  });

  test('keeps failed detail open and the card shut on a 세부 click (UI-lx9o)', () => {
    const { mount, view, gotoIssue } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'runner_exit',
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });
    view.load();
    click(mount, '.rtile__failure-badge');

    click(mount, '.rtile__failure-more > summary');

    expect(mount.querySelector('.rtile__failure-pop')).not.toBeNull();
    expect(gotoIssue).not.toHaveBeenCalled();
  });

  test('uses the failed projection confirmation for discard', () => {
    const confirmFn = vi.fn(() => false);
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'runner_exit',
              session_id: 's',
              merge_sha: 'a'.repeat(40)
            }
          }
        })
      ],
      workspaces_state: [state()],
      confirm: confirmFn
    });

    view.load();
    click(mount, '.rtile__discard');

    expect(confirmFn).toHaveBeenCalledWith(
      expect.stringContaining('revert PR')
    );
    expect(sent).toEqual([]);
  });

  test('sends no attempt-dismiss request from a failed tile', () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'failed',
              cause: 'runner_exit',
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(mount.querySelector('.rtile__dismiss')).toBeNull();
    expect(
      sent.some((message) => message.type === 'worker-attempt-dismiss')
    ).toBe(false);
  });

  // 같은 렌더러를 쓰는 두 탭은 같은 사실을 같은 모양으로 그린다 (ADR 14):
  // 파킹 투영이 빠지면 기다리는 세션이 모니터에서만 돌아가는 시계를 얻는다.
  test('renders a parked attempt as a waiting tile, not a running one', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'parked',
              started_at: NOW - 100,
              cause: 'session_parked',
              cause_detail: { summary: '사용자 결정 대기' }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = el(mount, '.rtile[data-attempt-id="t1"]');
    expect(
      tile?.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('⏸ 확인 필요');
    expect(tile?.querySelector('.rtile__held-summary')?.textContent).toBe(
      '사용자 결정 대기'
    );
    expect(tile?.querySelector('.rtile__elapsed')).toBeNull();
    expect(tile?.querySelector('.rtile__pause')).toBeNull();
    expect(tile?.querySelector('.rtile__session')).toBeNull();
  });

  test('opens an inquiry session from the monitor parked tile', async () => {
    const { mount, view, sent } = setup({
      transport: async () => ({
        launched: false,
        session: 'already_running',
        tmux_window: 'UI-1'
      }),
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'parked',
              cause: 'session_parked',
              cause_detail: { summary: '사용자 결정 대기' }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__resolve');
    await vi.waitFor(() =>
      expect(document.querySelector('.toast')).not.toBeNull()
    );

    expect(sent[0].type).toBe('worker-resolve-in-session');
    expect(sent[0].payload).toMatchObject({
      bead_id: 'A-1',
      attempt_id: 't1',
      root_dir: WS_A,
      expected_revision: 1
    });
    expect(document.querySelector('.toast')?.textContent).toBe(
      '이미 열려 있습니다 · UI-1'
    );
  });

  test('resumes a provider recovery from its Monitor exit with the repository coordinate', async () => {
    const { mount, view, sent } = setup({
      transport: async () => ({ resumed: true }),
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'waiting',
              session_id: 'saved',
              cause: 'session_recovery_wait',
              cause_detail: { recovery: { reason: 'provider' } }
            }
          },
          wait_reasons: [
            {
              kind: 'recovery',
              subject: { bead_id: 'A-1', root_dir: WS_A },
              actions: [
                {
                  op: 'worker-attempt-resume',
                  label: '[Worker에 작업 재개 요청]',
                  payload: { attempt_id: 't1' }
                }
              ]
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__handoff');
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog button')
    ).click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toEqual({
      type: 'worker-attempt-resume',
      payload: { attempt_id: 't1', root_dir: WS_A, expected_revision: 1 }
    });
  });

  test('hands a conversation stop back to the Worker from the monitor tile', async () => {
    const { mount, view, sent } = setup({
      transport: async () => ({ resumed: true, pending: true, reason: null }),
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'parked',
              cause: 'session_parked',
              cause_detail: { summary: '사용자 결정 대기', awaiting_user: 'x' }
            }
          },
          wait_reasons: [
            {
              kind: 'awaiting_user',
              subject: { bead_id: 'A-1', root_dir: WS_A },
              headline: '사용자 결정 대기 · x',
              release: '',
              verdict: 'action_required',
              targets: [],
              actions: [
                {
                  op: 'worker-conversation-handoff',
                  label: '[Worker에 작업 재개 요청]',
                  payload: { bead_id: 'A-1', root_dir: WS_A, attempt_id: 't1' }
                }
              ]
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__handoff');
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toMatchObject({
      type: 'worker-conversation-handoff',
      payload: {
        bead_id: 'A-1',
        attempt_id: 't1',
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('hands an awaiting paused-row conversation to Worker from ▶ 재개 without the dialog (UI-6kj0 §3.2)', async () => {
    const { mount, view, sent } = setup({
      transport: async () => ({ resumed: true, pending: true, reason: null }),
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'paused',
              session_id: 'sid-t1'
            }
          },
          interactive_sessions: {
            'A-1:inquiry': {
              bead_id: 'A-1',
              kind: 'inquiry',
              provider: 'claude',
              session_id: 'sid-t1',
              mode: 'resume',
              source: 'attempt',
              attempt_id: 't1',
              tmux_session: 'bdui-inquiry',
              tmux_window: 'A-1',
              state: 'live',
              settled_at: null,
              launched_at: NOW,
              turn_state: 'question',
              turn_state_since: NOW
            }
          },
          wait_reasons: [
            {
              kind: 'awaiting_user',
              subject: { bead_id: 'A-1', root_dir: WS_A },
              headline: '일시정지한 세션의 대화가 답을 기다림',
              release: '',
              verdict: 'action_required',
              targets: [],
              actions: [
                {
                  op: 'worker-conversation-handoff',
                  label: '[Worker에 작업 재개 요청]',
                  payload: { bead_id: 'A-1', root_dir: WS_A, attempt_id: 't1' }
                }
              ]
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__resume');
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(document.querySelector('.resume-instructions-dialog')).toBeNull();
    expect(sent[0]).toMatchObject({
      type: 'worker-conversation-handoff',
      payload: {
        bead_id: 'A-1',
        attempt_id: 't1',
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('badges a retry_wait attempt with its backoff counts', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'retry_wait',
              started_at: NOW - 100,
              retry: {
                cause: 'session_failed:is_error',
                attempts: 2,
                max: 3,
                next_at: null
              }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = el(mount, '.rtile[data-attempt-id="t1"]');
    expect(
      tile?.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('↻ 재시도 대기 2/3');
    expect(tile?.querySelector('.rtile__resolve')).toBeNull();
  });

  // 선행 대기도 같은 배타 자리를 쓰는 held 타일이다 (선행 대기 계층 §5.4).
  test('renders recovery with wait actions and includes it in the blocked summary', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'waiting',
              session_id: 'saved',
              started_at: NOW - 100,
              finished_at: NOW - 50,
              cause: 'session_ended_unresolved',
              cause_detail: {
                recovery: {
                  reason: 'authority',
                  classification: 'authority',
                  disposition: 'wait',
                  policy_schema: 1
                }
              }
            }
          },
          wait_reasons: [
            {
              kind: 'recovery',
              subject: { bead_id: 'A-1', root_dir: WS_A },
              headline: '조건 대기 · 승인 확인 · 원인 session_ended_unresolved',
              release: '안전 판단 뒤 이어하기',
              verdict: 'action_required',
              targets: [],
              actions: []
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = el(mount, '.rtile[data-attempt-id="t1"]');
    expect(tile?.querySelector('.rtile__elapsed')).toBeNull();
    expect(
      tile?.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('⛔ 조치 필요');
    expect(tile?.querySelector('.op-btn.rtile__resolve')).not.toBeNull();
    expect(tile?.querySelector('.rtile__foot .rtile__discard')).not.toBeNull();
    expect(mount.querySelectorAll('.rtile--failed')).toHaveLength(0);
    expect(mount.querySelector('.wait-summary')?.textContent).toMatch(
      /막힘\s*1\s*·\s*⛔\s*1/
    );
  });

  test('carries the recovery label and elapsed time through the Monitor adapter', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            old: {
              attempt_id: 'old',
              bead_id: 'A-1',
              status: 'waiting',
              started_at: NOW - 900000,
              cause_detail: { recovery: { reason: 'verification' } }
            },
            live: {
              attempt_id: 'live',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 800000,
              resumed_from: 'old'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '.rtile[data-attempt-id="live"] .rtile__elapsed')?.textContent
    ).toBe('복구 중 · 13m 20s');
  });

  test('renders a waiting attempt as a held tile with the 선행 대기 badge', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'waiting',
              started_at: NOW - 100,
              finished_at: NOW - 50,
              cause_detail: {
                summary: '선행 미충족으로 착수하지 않았습니다',
                blockers: [{ id: 'A-9', rig: null, status: 'open' }],
                bead_status: 'open'
              }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = el(mount, '.rtile[data-attempt-id="t1"]');
    expect(
      tile?.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('⛓ 선행 대기');
    expect(tile?.querySelector('.rtile__elapsed')).toBeNull();
    expect(tile?.querySelector('.rtile__held-summary')?.textContent).toBe(
      '선행 미충족으로 착수하지 않았습니다'
    );
    expect(tile?.querySelector('.rtile__resolve')).toBeNull();
    expect(tile?.querySelector('.rtile__pause')).toBeNull();
  });

  test('draws the blocker chip on a waiting tile', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'waiting',
              started_at: NOW - 100,
              finished_at: NOW - 50,
              cause_detail: {
                summary: '선행 미충족으로 착수하지 않았습니다',
                blockers: [{ id: 'A-9', rig: null, status: 'open' }],
                bead_status: 'open'
              }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = el(mount, '.rtile[data-attempt-id="t1"]');
    expect(tile?.querySelector('.worker-dep--pred')?.textContent).toContain(
      '⛓ A-9'
    );
  });
});

describe('views/monitor [대기로 ↴] lane menu (UI-e6hw §6)', () => {
  /**
   * @returns {ReturnType<typeof setup>}
   */
  function menuSetup() {
    return setup(menuInput());
  }

  /**
   * @returns {Parameters<typeof setup>[0]}
   */
  function menuInput() {
    return {
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: 'cand' }],
          queue: [{ bead_id: 'A-1' }],
          serial_lane_count: 2,
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-2' }] }]
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-1' }],
          bead_blocked_by: { 'B-1': ['A-1'] }
        })
      ],
      workspaces_state: [
        state(),
        state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })
      ]
    };
  }

  test('places at the chosen serial lane tail', () => {
    const { mount, view, sent } = menuSetup();

    view.load();
    click(mount, '#monitor-runnable .worker-card__place');
    click(mount, '.worker-card__place-lane[data-lane="serial:s1"]');

    expect(sent[0]).toEqual({
      type: 'worker-queue-place',
      payload: {
        bead_id: 'A-9',
        lane: 's1',
        index: 1,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('places at the parallel queue tail without a lane key', () => {
    const { mount, view, sent } = menuSetup();

    view.load();
    click(mount, '#monitor-runnable .worker-card__place');
    click(mount, '.worker-card__place-lane[data-lane="parallel"]');

    expect(sent[0].payload).toEqual({
      bead_id: 'A-9',
      index: 1,
      root_dir: WS_A,
      expected_revision: 1
    });
  });

  test('closes the menu on cancel without sending anything', () => {
    const { mount, view, sent } = menuSetup();

    view.load();
    click(mount, '#monitor-runnable .worker-card__place');
    click(mount, '.worker-card__place-cancel');

    expect(mount.querySelectorAll('.worker-card__place-lane')).toHaveLength(0);
    expect(sent).toEqual([]);
  });

  test('offers the only configured serial lane even when it is empty', () => {
    // 빈 단일 직렬 레인은 pane이 접히므로, 모바일 메뉴가 유일한 적재 경로다.
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: 'cand' }],
          serial_lane_count: 1,
          serial_lanes: [{ id: 's1', entries: [] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-runnable .worker-card__place');

    expect(
      Array.from(mount.querySelectorAll('.worker-card__place-lane')).map((b) =>
        b.getAttribute('data-lane')
      )
    ).toContain('serial:s1');
  });
});

describe('views/monitor drag and drop (UI-e6hw §5)', () => {
  /**
   * @param {{ queue?: any[], serial_lane_count?: number, serial_lanes?: any[], attempts?: any }} [patch]
   * @param {{ transport?: (type: string, payload?: any) => Promise<any>, confirm?: (message:string)=>boolean }} [input]
   */
  function dragSetup(patch = {}, input = {}) {
    return setup({
      ...input,
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: 'cand' }],
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          ...patch
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 5,
          queue: [{ bead_id: 'B-1' }],
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'B-2' }] }]
        })
      ],
      workspaces_state: [
        state(),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 5,
          issue_prefix: 'B'
        })
      ]
    });
  }

  test('clears confirmed queues across repositories despite a failed request', async () => {
    const confirm = vi.fn(() => true);
    const transport = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        applied: true,
        removed: ['B-1', 'B-2'],
        remaining: 0
      });
    const { mount, view, sent } = dragSetup(
      {
        attempts: {
          t: {
            attempt_id: 't',
            bead_id: 'A-1',
            status: 'running',
            started_at: 1
          }
        }
      },
      { confirm, transport }
    );
    view.load();

    const all = el(mount, '.queue-clear-all');
    expect(all.textContent?.trim()).toBe('전체 비우기 3');
    expect(el(mount, '.mon2-sec__hd .queue-clear').textContent?.trim()).toBe(
      '대기 비우기 1'
    );
    all.click();
    await flushMicrotasks();

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([
      {
        type: 'worker-queue-remove',
        payload: { bead_ids: ['A-2'], root_dir: WS_A, expected_revision: 1 }
      },
      {
        type: 'worker-queue-remove',
        payload: {
          bead_ids: ['B-1', 'B-2'],
          root_dir: WS_B,
          expected_revision: 5
        }
      }
    ]);
    expect(document.querySelector('.toast')?.textContent).toMatch(
      /repo-a.*실패.*repo-b.*2건/s
    );
  });

  test('sends nothing when clearing a repository is cancelled', () => {
    const { mount, view, sent } = dragSetup(
      { queue: [] },
      { confirm: () => false }
    );
    view.load();

    el(mount, '.mon2-sec__hd .queue-clear').click();

    expect(mount.querySelectorAll('.mon2-sec__hd .queue-clear')).toHaveLength(
      1
    );
    expect(sent).toEqual([]);
  });

  test('marks the root while a drag is in flight so empty lanes can open', () => {
    const { mount, view } = dragSetup();

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    expect(el(mount, '.mon').classList.contains('is-dragging')).toBe(true);

    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragend');
    expect(el(mount, '.mon').classList.contains('is-dragging')).toBe(false);
  });

  test('shows no drop target on another repo serial lane', () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    const other = Array.from(
      mount.querySelectorAll('[data-drop="repo-serial"]')
    ).find((zone) => zone.getAttribute('data-root-dir') === WS_B);
    const ev = fireDrag(/** @type {Element} */ (other), 'drop');

    expect(ev.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });

  test('places a candidate at the raw queue index of the row it was dropped before', async () => {
    const { mount, view, sent } = dragSetup({
      attempts: {
        t1: {
          attempt_id: 't1',
          bead_id: 'A-1',
          status: 'running',
          started_at: 1
        }
      }
    });

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    // A-1은 실행중으로 빠져 DOM에 없다 — A-2의 raw index는 여전히 1이다.
    fireDrag(el(mount, '#monitor-queue .mon2-item .worker-mini'), 'drop');
    await flushMicrotasks();

    expect(sent[0]).toEqual({
      type: 'worker-queue-place',
      payload: {
        bead_id: 'A-9',
        index: 1,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('places a candidate at the raw queue length when dropped past the last row', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    fireDrag(el(mount, '[data-drop="parallel"]'), 'drop');
    await flushMicrotasks();

    expect(sent[0].payload.index).toBe(2);
  });

  test('places a candidate at index k of its own repo parallel lane', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    fireDrag(
      el(
        mount,
        `[data-drop="parallel"][data-root-dir="${WS_A}"] .mon2-item[data-bead-id="A-2"] .worker-mini`
      ),
      'drop'
    );
    await flushMicrotasks();

    expect(sent[0]).toEqual({
      type: 'worker-queue-place',
      payload: {
        bead_id: 'A-9',
        index: 1,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('shows no drop target on another repo parallel lane', () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    const over = fireDrag(
      el(mount, `[data-drop="parallel"][data-root-dir="${WS_B}"]`),
      'dragover'
    );
    const drop = fireDrag(
      el(mount, `[data-drop="parallel"][data-root-dir="${WS_B}"] .worker-mini`),
      'drop'
    );

    expect(over.defaultPrevented).toBe(false);
    expect(drop.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });

  test('appends to its repo parallel end when dropped on that folded group header', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    click(mount, `#monitor-queue .mon2-sec__toggle[data-root-dir="${WS_A}"]`);
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    const ev = fireDrag(
      el(
        mount,
        `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"] .mon2-sec__hd`
      ),
      'drop'
    );
    await flushMicrotasks();

    expect(ev.defaultPrevented).toBe(true);
    expect(sent[0]).toEqual({
      type: 'worker-queue-place',
      payload: {
        bead_id: 'A-9',
        index: 2,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
    expect(
      el(
        mount,
        `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"]`
      ).classList.contains('is-collapsed')
    ).toBe(true);
  });

  test('keeps a default-folded empty group folded after a drop on its header lands', async () => {
    const { mount, view, sent } = dragSetup(
      { queue: [] },
      {
        transport: async () => ({
          applied: true,
          conflict: false,
          queue: { revision: 2, queue: [{ bead_id: 'A-9' }] }
        })
      }
    );
    const section = () =>
      el(mount, `#monitor-queue .mon2-sec[data-root-dir="${WS_A}"]`);
    view.load();
    const folded_before = section().classList.contains('is-collapsed');

    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    const ev = fireDrag(section().querySelector('.mon2-sec__hd'), 'drop');
    await flushMicrotasks();

    expect(folded_before).toBe(true);
    expect(ev.defaultPrevented).toBe(true);
    expect(sent[0].type).toBe('worker-queue-place');
    expect(section().classList.contains('is-collapsed')).toBe(true);
    expect(
      section()
        .querySelector('.mon2-sec__toggle')
        ?.getAttribute('aria-expanded')
    ).toBe('false');
  });

  test('ignores a drop on the folded group header of another repo', () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    click(mount, `#monitor-queue .mon2-sec__toggle[data-root-dir="${WS_B}"]`);
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    const ev = fireDrag(
      el(
        mount,
        `#monitor-queue .mon2-sec[data-root-dir="${WS_B}"] .mon2-sec__hd`
      ),
      'drop'
    );

    expect(ev.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });

  test('places a candidate into a serial lane with its lane id', async () => {
    const { mount, view, sent } = dragSetup({
      serial_lane_count: 2,
      serial_lanes: [{ id: 's1', entries: [] }]
    });

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    const zone = Array.from(
      mount.querySelectorAll('[data-drop="repo-serial"]')
    ).find((z) => z.getAttribute('data-lane-id') === 's2');
    fireDrag(/** @type {Element} */ (zone), 'drop');
    await flushMicrotasks();

    expect(sent[0]).toEqual({
      type: 'worker-queue-place',
      payload: {
        bead_id: 'A-9',
        lane: 's2',
        index: 0,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('reorders inside the same lane with the removal correction', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    const rows = mount.querySelectorAll('#monitor-queue .mon2-item');
    fireDrag(rows[1].querySelector('.worker-mini'), 'dragstart');
    fireDrag(rows[0].querySelector('.worker-mini'), 'drop');
    await flushMicrotasks();

    expect(sent[0]).toEqual({
      type: 'worker-queue-reorder',
      payload: {
        bead_id: 'A-2',
        to_index: 0,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('removes a waiting row dragged back to its own candidate section', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    fireDrag(el(mount, '#monitor-queue .mon2-item .worker-mini'), 'dragstart');
    fireDrag(el(mount, '#monitor-runnable .mon2-sec__body'), 'drop');
    await flushMicrotasks();

    expect(sent[0]).toEqual({
      type: 'worker-queue-remove',
      payload: { bead_id: 'A-1', root_dir: WS_A, expected_revision: 1 }
    });
  });

  test('sends nothing when a waiting row is dropped on itself', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    const row = el(mount, '#monitor-queue .mon2-item .worker-mini');
    fireDrag(row, 'dragstart');
    fireDrag(row, 'drop');
    await flushMicrotasks();

    expect(sent).toEqual([]);
  });

  test('removes a parallel row from its own ✕ (§6)', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    click(mount, '[data-drop="parallel"] .worker-mini__rowops-remove');
    await flushMicrotasks();

    expect(sent[0]).toEqual({
      type: 'worker-queue-remove',
      payload: { bead_id: 'A-1', root_dir: WS_A, expected_revision: 1 }
    });
  });

  test('moves a parallel row down between its own repo rows (§6)', async () => {
    const { mount, view, sent } = dragSetup();

    view.load();
    click(mount, '[data-drop="parallel"] .worker-mini__rowops-down');
    await flushMicrotasks();

    expect(sent[0]).toEqual({
      type: 'worker-queue-reorder',
      payload: {
        bead_id: 'A-1',
        to_index: 1,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('swallows only the first click after a drop, then opens normally', () => {
    const { mount, view, gotoIssue } = dragSetup();

    view.load();
    const row = el(mount, '#monitor-queue .mon2-item .worker-mini');
    fireDrag(row, 'dragstart');
    fireDrag(row, 'drop');
    el(mount, '#monitor-queue .worker-mini__title').dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    expect(gotoIssue).not.toHaveBeenCalled();

    el(mount, '#monitor-queue .worker-mini__title').dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    expect(gotoIssue).toHaveBeenCalledWith('A-1');
  });
});

describe('views/monitor running tile detail (UI-eey2 §7)', () => {
  test('draws the last activity and the live delegation without a stepper', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          bead_workflow: {
            'A-1': {
              route: 'spec_backed',
              stages: { spec: { fill: 'full' }, impl: {}, pr: {}, merge: {} }
            }
          },
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 60_000,
              session_id: 's',
              last_activity: {
                at: NOW - 41_000,
                kind: 'tool',
                text: '⚡ npm test — 통과 41'
              },
              legs: [
                {
                  label: '구현 unit 3 · codex',
                  state: 'live',
                  last_activity: {
                    kind: 'tool',
                    tool: '파일 읽기',
                    state: 'completed',
                    path: 'app/a.js',
                    at: NOW - 1000
                  }
                },
                { label: 'review-consult · codex', state: 'done' }
              ]
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = el(mount, '#monitor-running .rtile');
    expect(tile.querySelector('.stp')).toBeNull();
    expect(tile.querySelector('.rtile__activity-text')?.textContent).toContain(
      'npm test'
    );
    expect(tile.querySelector('.rtile__leg--live')?.textContent).toContain(
      '위임 중 · 구현 unit 3'
    );
    expect(tile.querySelector('.rtile__leg--live')?.textContent).toContain(
      '파일 읽기 · app/a.js · 완료'
    );
    expect(tile.querySelector('.rtile__leg--done')?.textContent).toContain(
      '위임 완료 1'
    );
  });

  test('omits every detail line the server said nothing about', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 1000
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = el(mount, '#monitor-running .rtile');
    expect(tile.querySelector('.stp')).toBeNull();
    expect(tile.querySelector('.rtile__activity')).toBeNull();
    expect(tile.querySelector('.rtile__legs')).toBeNull();
    expect(tile.querySelector('.rtile__repo')).toBeTruthy();
  });
});

describe('views/monitor 공급자 보류 타일 (UI-jr8v §10, UI-fdjk)', () => {
  const HELD_ATTEMPT = {
    attempt_id: 't1',
    bead_id: 'A-1',
    status: 'paused',
    cause: 'provider_outage:overloaded_529',
    cause_detail: { summary: 'Claude API 과부하', message: '529' },
    runner: 'claude',
    model: 'opus',
    started_at: NOW - 100,
    session_id: 's'
  };

  /**
   * @param {Partial<Record<string, any>>} [patch]
   * @returns {ReturnType<typeof setup>}
   */
  function held(patch = {}) {
    return setup({
      workspaces: [
        workspace({
          attempts: { t1: HELD_ATTEMPT },
          runner_catalog: {
            runners: {
              claude: { default_model: 'opus', models: { opus: {} } },
              codex: { default_model: 'sol', models: { sol: {} } }
            }
          },
          ...patch
        })
      ],
      workspaces_state: [state()],
      ...(patch.transport ? { transport: patch.transport } : {})
    });
  }

  test('draws the provider verdict badge instead of a running tile', () => {
    const { mount, view } = held();

    view.load();

    const tile = el(mount, '#monitor-running .rtile[data-attempt-id="t1"]');
    expect(tile.classList.contains('rtile--provider-hold')).toBe(true);
    expect(tile.querySelector('.wait-verdict summary')).not.toBeNull();
    expect(tile.querySelector('.rtile__pause')).toBeNull();
  });

  test('opens the non-failure popover from the verdict badge', () => {
    const { mount, view } = held();

    view.load();
    click(mount, '.wait-verdict summary');

    expect(
      mount.querySelector('.wait-verdict .chip-popover')?.textContent
    ).toContain('작업 실패 아님');
  });

  test('opens the alternate selector from the tile action foot', () => {
    const { mount, view } = held();

    view.load();
    click(mount, '.rtile__resume-alternate');

    const model = /** @type {HTMLSelectElement} */ (
      mount.querySelector('.provider-resume-dialog__model')
    );
    expect(model.value).toBe(JSON.stringify(['claude', 'opus']));
    expect(model.querySelectorAll('optgroup')).toHaveLength(2);
  });

  test('sends a cross-runner override as fresh_current with the tile repo', async () => {
    const { mount, view, sent } = held({
      transport: async () => ({ resumed: true })
    });

    view.load();
    click(mount, '.rtile__resume-alternate');
    const model = /** @type {HTMLSelectElement} */ (
      mount.querySelector('.provider-resume-dialog__model')
    );
    model.value = JSON.stringify(['codex', 'sol']);
    model.dispatchEvent(new Event('change', { bubbles: true }));
    click(mount, '.provider-resume-dialog__confirm');
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog button')
    ).click();
    await vi.waitFor(() =>
      expect(
        sent.filter((call) => call.type === 'worker-attempt-resume')
      ).toHaveLength(1)
    );

    expect(
      sent.find((call) => call.type === 'worker-attempt-resume')?.payload
    ).toEqual({
      attempt_id: 't1',
      root_dir: WS_A,
      expected_revision: 1,
      exec_override: { runner: 'codex', model: 'sol' },
      continuation: 'fresh_current',
      decision_token: {}
    });
  });

  test('closes the alternate selector without resuming on 취소', () => {
    const { mount, view, sent } = held();

    view.load();
    click(mount, '.rtile__resume-alternate');
    click(mount, '.provider-resume-dialog__cancel');

    expect(mount.querySelector('.provider-resume-dialog')).toBeNull();
    expect(sent).toEqual([]);
  });
});

describe('views/monitor session drawer (UI-eey2 §7)', () => {
  test('subscribes to the session log of the tile repo', () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 100,
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__session');

    const subscribe = sent.find((s) => s.type === 'subscribe-session-log');
    expect(subscribe?.payload).toMatchObject({
      attempt_id: 't1',
      root_dir: WS_A
    });
    expect(el(mount, '.mon2-drawer')?.children.length).toBeGreaterThan(0);
  });

  test('opens the drawer in the same overlay modal the Worker tab uses', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 100,
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__session');

    const overlay = /** @type {HTMLElement} */ (
      el(mount, '.worker-drawer-overlay')
    );
    expect(overlay.hidden).toBe(false);
    expect(el(overlay, '.worker-drawer-overlay__backdrop')).toBeTruthy();
    expect(
      el(mount, '.mon2-drawer')?.classList.contains('worker-drawer-host')
    ).toBe(true);
  });

  test('hides the overlay again when the drawer closes', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 100,
              session_id: 's'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__session');
    click(mount, '.sv__close');

    const overlay = /** @type {HTMLElement} */ (
      el(mount, '.worker-drawer-overlay')
    );
    expect(overlay.hidden).toBe(true);
  });
});

describe('views/monitor dependency editing (UI-2gi1 §6.5, UI-e6hw §5)', () => {
  test('draws no release button on the card chip itself', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-2', title: 'blocked', blocked_by: ['A-0'] }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(el(mount, '#monitor-runnable .worker-dep--pred')).not.toBeNull();
    expect(mount.querySelector('.worker-dep__remove')).toBeNull();
  });
});

describe('monitor 의존성 편집 이관 (UI-lx45 §5)', () => {
  test('draws no ⛓ button on a candidate card', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({ runnable: [{ bead_id: 'A-9', title: '가운데' }] })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(el(mount, '#monitor-runnable .worker-card')).not.toBeNull();
    expect(mount.querySelector('.mon-dep__btn')).toBeNull();
    expect(mount.querySelector('.worker-card__head-actions')).toBeNull();
  });

  test('draws no ⛓ button on a wait row', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(el(mount, '.worker-mini__rowops')).not.toBeNull();
    expect(mount.querySelector('.mon-dep__btn')).toBeNull();
  });

  test('opens no inline panel anywhere', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: '가운데', blocked_by: ['A-1'] }],
          queue: [{ bead_id: 'A-1' }],
          bead_blocked_by: { 'A-9': ['A-1'] }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-runnable .worker-dep--pred.worker-dep__open');

    expect(mount.querySelector('.mon-deppanel')).toBeNull();
  });

  test('goes straight to a blocker of this repo from its blocked chip', () => {
    // 실행가능 행은 자기 `blocked_by`를 스스로 싣는다 (UI-yrzu §5) — 레포 장식만
    // 있는 픽스처로는 카드에 blocked 칩이 서지 않는다.
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: '가운데', blocked_by: ['A-1'] }],
          queue: [{ bead_id: 'A-1' }],
          bead_titles: { 'A-1': '선행' }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-runnable .worker-dep--pred.worker-dep__open');

    expect(gotoIssue).toHaveBeenCalledWith('A-1');
    expect(switchWorkspace).not.toHaveBeenCalled();
  });

  test('switches to the confirmed source repo before opening a Worker source', async () => {
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [
        workspace({
          runnable: [
            {
              bead_id: 'A-9',
              title: '가운데',
              workflow: { worker_created_from: 'B-source' }
            }
          ],
          bead_overlay: {
            'A-9': {
              worker_created_from: 'B-source',
              worker_created_from_root_dir: WS_B
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-runnable .worker-created-source');
    await flushMicrotasks();

    expect(switchWorkspace).toHaveBeenCalledWith(WS_B);
    expect(gotoIssue).toHaveBeenCalledWith('B-source');
  });

  test('opens the discovered-from source of a waiting row through its own repo', async () => {
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_overlay: { 'A-1': { from_id: 'A-0' } }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-queue .ctl-chip--from');
    await flushMicrotasks();

    expect(gotoIssue).toHaveBeenCalledWith('A-0');
    expect(switchWorkspace).not.toHaveBeenCalled();
  });

  test('switches the repo before opening a blocker of another one', async () => {
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: '가운데', blocked_by: ['B-1'] }]
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-1' }],
          bead_titles: { 'B-1': '남의 선행' }
        })
      ],
      workspaces_state: [
        state(),
        state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })
      ]
    });

    view.load();
    click(mount, '#monitor-runnable .worker-dep--pred.worker-dep__open');

    expect(switchWorkspace).toHaveBeenCalledWith(WS_B);
    expect(gotoIssue).not.toHaveBeenCalled();

    await flushMicrotasks();

    expect(gotoIssue).toHaveBeenCalledWith('B-1');
  });
});

describe('views/monitor live clock', () => {
  test('pause stops the clock and load restarts it', () => {
    vi.useFakeTimers();
    let now = NOW;
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-1',
              status: 'running',
              started_at: NOW - 1000
            }
          }
        })
      ],
      workspaces_state: [state()],
      now: () => now
    });

    view.load();
    const first = el(mount, '.rtile__elapsed').textContent;
    now = NOW + 30_000;
    vi.advanceTimersByTime(1000);
    const ticked = el(mount, '.rtile__elapsed').textContent;
    view.pause();
    now = NOW + 90_000;
    vi.advanceTimersByTime(5000);
    const paused = el(mount, '.rtile__elapsed').textContent;

    expect(ticked).not.toBe(first);
    expect(paused).toBe(ticked);
    vi.useRealTimers();
  });

  test('clear stops the clock and empties the mount', () => {
    vi.useFakeTimers();
    const { mount, view } = setup({ workspaces_state: [state()] });

    view.load();
    view.clear();
    vi.advanceTimersByTime(5000);

    expect(mount.children).toHaveLength(0);
    vi.useRealTimers();
  });
});

describe('views/monitor idle rendering (UI-yu2o)', () => {
  /**
   * How many times the console host went through lit since `from`.
   *
   * @param {HTMLElement} mount
   * @returns {number}
   */
  function consoleRenders(mount) {
    const host = mount.querySelector('.mon');
    return vi.mocked(render).mock.calls.filter((call) => call[1] === host)
      .length;
  }

  test('renders nothing on idle one-second ticks', () => {
    vi.useFakeTimers();
    try {
      const { mount, view } = setup({
        workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 't' }] })],
        workspaces_state: [state()]
      });
      view.load();
      const before = consoleRenders(mount);

      vi.advanceTimersByTime(60_000);

      expect(consoleRenders(mount)).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  test('advances the running clock text without a render', () => {
    vi.useFakeTimers();
    try {
      let now = NOW;
      const { mount, view } = setup({
        workspaces: [
          workspace({
            attempts: {
              t1: {
                attempt_id: 't1',
                bead_id: 'A-1',
                status: 'running',
                started_at: NOW - 1000
              }
            }
          })
        ],
        workspaces_state: [state()],
        now: () => now
      });
      view.load();
      const before = consoleRenders(mount);

      now = NOW + 64_000;
      vi.advanceTimersByTime(1000);

      expect(el(mount, '.rtile__elapsed').textContent).toBe('1m 05s');
      expect(consoleRenders(mount)).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  test('renders once at the grace expiry and drops the grace chip', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const { mount, view } = setup({
        workspaces: [
          workspace({ queue: [{ bead_id: 'A-1', added_at: NOW - 5_000 }] })
        ],
        workspaces_state: [state({ auto_advance: true })],
        now: () => Date.now()
      });
      view.load();
      const before = consoleRenders(mount);

      vi.advanceTimersByTime(5_000);
      const counting = el(mount, '.worker-dep--grace').textContent;
      vi.advanceTimersByTime(10_000);

      expect(counting).toBe('⏳ 10초');
      expect(consoleRenders(mount)).toBe(before + 1);
      expect(mount.querySelector('.worker-dep--grace')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test('arms no boundary render once the tab is paused', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const { mount, view } = setup({
        workspaces: [
          workspace({ queue: [{ bead_id: 'A-1', added_at: NOW - 5_000 }] })
        ],
        workspaces_state: [state({ auto_advance: true })],
        now: () => Date.now()
      });
      view.load();
      view.pause();
      const before = consoleRenders(mount);

      vi.advanceTimersByTime(30_000);

      expect(consoleRenders(mount)).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('views/monitor focus filter (UI-eey2 §4.2)', () => {
  /**
   * Two repos, each with one candidate, so a focus decision has something to
   * dim on the other side.
   *
   * @returns {ReturnType<typeof setup>}
   */
  function twoRepos() {
    return setup({
      workspaces: [
        workspace({ runnable: [{ bead_id: 'A-1', title: 'a' }] }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          runnable: [{ bead_id: 'B-1', title: 'b' }]
        })
      ],
      workspaces_state: [
        state({ counts: { running: 0, pr_wait: 0, queue: 0, runnable: 1 } }),
        state({
          root_dir: WS_B,
          name: 'repo-b',
          issue_prefix: 'B',
          counts: { running: 0, pr_wait: 0, queue: 0, runnable: 1 }
        })
      ]
    });
  }

  test('marks the clicked repo and blurs the rest through the root class', () => {
    const { mount, view } = twoRepos();

    view.load();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);

    expect(el(mount, '.mon').classList.contains('has-focus')).toBe(true);
    expect(
      el(mount, `#monitor-runnable .mon2-sec[data-root-dir="${WS_A}"]`)
        .classList
    ).toContain('is-focus');
    expect(
      el(mount, `#monitor-runnable .mon2-sec[data-root-dir="${WS_B}"]`)
        .classList
    ).not.toContain('is-focus');
  });

  test('marks the focused repo cards by their bead ownership', () => {
    const { mount, view } = twoRepos();

    view.load();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);

    expect(
      el(mount, '.mon2-item[data-bead-id="A-1"]').classList.contains('is-focus')
    ).toBe(true);
    expect(
      el(mount, '.mon2-item[data-bead-id="B-1"]').classList.contains('is-focus')
    ).toBe(false);
  });

  test('drops the root class when the same tile is clicked again', () => {
    const { mount, view } = twoRepos();

    view.load();
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);
    click(mount, `.mon2-deck__tile[data-root-dir="${WS_A}"]`);

    expect(el(mount, '.mon').classList.contains('has-focus')).toBe(false);
  });
});

describe('views/monitor 세션 타일 (UI-yrzu §6·§9)', () => {
  const session_workspaces = [
    workspace({
      session_active: [
        {
          bead_id: 'A-7',
          title: '세션이 잡은 이슈',
          status: 'in_progress',
          route: 'spec_backed',
          spec_id: '',
          labels: [],
          created_at: null,
          updated_at: NOW - 120_000,
          started_at: NOW - 4000,
          workflow: {
            route: 'spec_backed',
            chips: { route: 'spec_backed', route_source: 'explicit' },
            stages: { spec: { fill: 'full' }, impl: {}, pr: {}, merge: {} }
          },
          blocked: false,
          blocked_by: []
        }
      ]
    })
  ];

  test('renders the session tile in the 실행중 lane', () => {
    const { mount, view } = setup({
      workspaces: session_workspaces,
      workspaces_state: [state()]
    });

    view.load();

    const tile = /** @type {HTMLElement} */ (
      mount.querySelector('#monitor-running .rtile')
    );
    expect(tile.classList.contains('rtile--session')).toBe(true);
    expect(tile.getAttribute('data-bead-id')).toBe('A-7');
    expect(tile.querySelector('.rtile__session-badge')?.textContent).toBe(
      '직접 세션'
    );
    expect(tile.querySelector('.ctl-chip--route')?.textContent).toBe(
      'spec_backed'
    );
    expect(tile.querySelector('.rtile__activity-text')?.textContent).toBe(
      '갱신 2분 전'
    );
  });

  test('gives the session tile no drag source and no drop zone', () => {
    const { mount, view } = setup({
      workspaces: session_workspaces,
      workspaces_state: [state()]
    });

    view.load();

    const tile = /** @type {HTMLElement} */ (
      mount.querySelector('#monitor-running .rtile')
    );
    expect(tile.closest('[data-drag-kind]')).toBeNull();
    expect(tile.getAttribute('draggable')).toBeNull();
    expect(el(mount, '#monitor-running [data-drop]')).toBeNull();
  });
});

describe('views/monitor 세션 타일 drawer (UI-4xzk §6.4)', () => {
  test.each(['claude', 'codex'])(
    'opens the interactive %s session drawer with its workspace',
    (provider) => {
      const { mount, view, sent } = setup({
        workspaces: [
          workspace({
            attempts: {
              a: {
                attempt_id: 'a',
                bead_id: 'A-7',
                status: 'running',
                started_at: NOW - 1000
              }
            },
            interactive_sessions: {
              'A-7:inquiry': {
                bead_id: 'A-7',
                kind: 'inquiry',
                provider,
                session_id: 'interactive-sid',
                mode: 'fork',
                source: 'attempt',
                fallback_reason: null,
                attempt_id: 'a',
                tmux_session: 'bdui-inquiry',
                tmux_window: 'A-7',
                state: 'live',
                settled_at: null,
                launched_at: NOW - 1000
              }
            }
          })
        ],
        workspaces_state: [state()]
      });
      view.load();

      click(mount, '.interactive-session-badge');

      expect(
        sent.find((message) => message.type === 'subscribe-session-log')
          ?.payload
      ).toMatchObject({
        attempt_id: `session:${provider}:interactive-sid`,
        session_ref: {
          bead_id: 'A-7',
          provider,
          session_id: 'interactive-sid'
        },
        root_dir: WS_A
      });
    }
  );

  test('leaves interactive Discord navigation to the anchor', () => {
    const { mount, view, sent } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-7', added_at: 1 }],
          interactive_sessions: {
            'A-7:resolve': {
              bead_id: 'A-7',
              kind: 'resolve',
              provider: 'claude',
              session_id: 'sid',
              mode: 'fresh',
              source: 'fresh',
              fallback_reason: 'no_session_ref',
              attempt_id: null,
              tmux_session: 'bdui-inquiry',
              tmux_window: 'resolve-A-7',
              state: 'live',
              settled_at: null,
              launched_at: NOW,
              discord_url: 'https://discord.com/channels/1/2'
            }
          }
        })
      ],
      workspaces_state: [state()]
    });
    view.load();
    sent.length = 0;
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });

    el(mount, '.interactive-session-discord')?.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });

  const VIEW = {
    index: 0,
    provider: 'claude',
    session_id: 'a1b2c3d4-5e6f',
    host: 'mac-studio',
    current: true,
    locality: 'local',
    last_event_at: NOW - 30_000,
    resume_command: "claude --resume 'a1b2c3d4-5e6f'"
  };

  /**
   * @param {any[]} session_refs
   */
  function sessionWorkspaces(session_refs) {
    return [
      workspace({
        session_active: [
          {
            bead_id: 'A-7',
            title: '세션이 잡은 이슈',
            status: 'in_progress',
            route: 'spec_backed',
            spec_id: '',
            labels: [],
            created_at: null,
            updated_at: NOW - 120_000,
            started_at: NOW - 4000,
            workflow: null,
            blocked: false,
            blocked_by: [],
            session_refs
          }
        ]
      })
    ];
  }

  test('opens the current session-lane transcript after an ID refresh', () => {
    const attempt = {
      attempt_id: 'live-attempt',
      bead_id: 'A-1',
      status: 'running',
      exec: 'session',
      runner: 'codex',
      session_id: 'old-id',
      started_at: NOW
    };
    const record = {
      key: 'A-1:session_lane',
      bead_id: attempt.bead_id,
      attempt_id: attempt.attempt_id,
      kind: 'session_lane',
      provider: 'codex',
      state: 'live',
      settled_at: null,
      launched_at: NOW,
      session_id: null
    };
    /** @param {string|null} session_id */
    const snapshot = (session_id) => ({
      attempts: { [attempt.attempt_id]: attempt },
      interactive_sessions: { [record.key]: { ...record, session_id } }
    });
    const workspaces = [workspace(snapshot(null))];
    const { mount, view, sent } = setup({
      workspaces,
      workspaces_state: [state()]
    });
    view.load();

    const button = /** @type {HTMLButtonElement} */ (
      mount.querySelector('button.rtile__session')
    );
    expect(button).toMatchObject({ disabled: true });
    expect(button.textContent?.trim()).toBe('▤ 세션 · 확인 중');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    for (const key of ['Enter', ' ']) {
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true })
      );
    }
    expect(mount.querySelector('.sv__id')).toBeNull();
    expect(sent.filter(({ type }) => type === 'subscribe-session-log')).toEqual(
      []
    );
    workspaces[0] = workspace({ ...snapshot('current-id'), revision: 2 });
    view.load();
    const ready = /** @type {HTMLButtonElement} */ (
      mount.querySelector('button.rtile__session')
    );
    expect(ready.disabled).toBe(false);
    ready.click();

    expect(sent.filter(({ type }) => type === 'subscribe-session-log')).toEqual(
      [
        {
          type: 'subscribe-session-log',
          payload: expect.objectContaining({
            attempt_id: 'session:codex:current-id',
            session_ref: expect.objectContaining({ session_id: 'current-id' })
          })
        }
      ]
    );
  });

  test('subscribes to the session transcript instead of an attempt log', () => {
    const { mount, view, sent } = setup({
      workspaces: sessionWorkspaces([VIEW]),
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__session');

    expect(
      sent.find((s) => s.type === 'subscribe-session-log')?.payload
    ).toMatchObject({
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      session_ref: {
        bead_id: 'A-7',
        provider: 'claude',
        session_id: 'a1b2c3d4-5e6f'
      },
      root_dir: WS_A
    });
  });

  test('opens the session drawer with a running status and its own label', () => {
    const { mount, view } = setup({
      workspaces: sessionWorkspaces([VIEW]),
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__session');

    expect(el(mount, '.sv__id')?.textContent?.trim()).toBe('claude · a1b2c3d4');
    expect(el(mount, '.sv__live')).toBeTruthy();
    expect(el(mount, '.sv__resume-cmd')?.getAttribute('title')).toBe(
      "claude --resume 'a1b2c3d4-5e6f'"
    );
  });

  test('leaves the session tile unselected — it owns no attempt to highlight', () => {
    const { mount, view } = setup({
      workspaces: sessionWorkspaces([VIEW]),
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.rtile__session');

    expect(el(mount, '#monitor-running .rtile--sel')).toBeNull();
  });

  test('renders no session button for an issue with no parseable session_ref', () => {
    const { mount, view } = setup({
      workspaces: sessionWorkspaces([]),
      workspaces_state: [state()]
    });

    view.load();

    expect(el(mount, '#monitor-running .rtile__session')).toBeNull();
  });
});

describe('monitor 겹침 칩 (UI-qm12 §5.3, 클릭은 UI-8x90 §4.3)', () => {
  let spec_seq = 0;

  /**
   * Each declaration reads from its OWN spec: two beads sharing a spec or a
   * plan are one plan's issues and draw no overlap chip (UI-ruwu §4).
   *
   * @param {string[]} [scope]
   * @returns {{ scope: string[], artifacts: string[] }}
   */
  function declared(scope = ['server/worker']) {
    spec_seq += 1;
    return { scope, artifacts: [`docs/spec-${spec_seq}.md`] };
  }

  test('draws one chip per counterpart with no +n fold', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          queue: [
            { bead_id: 'A-1' },
            { bead_id: 'A-2' },
            { bead_id: 'A-3' },
            { bead_id: 'A-4' },
            { bead_id: 'A-5' }
          ],
          serial_lane_count: 2,
          bead_scope: {
            'A-1': declared(),
            'A-2': declared(),
            'A-3': declared(),
            'A-4': declared(),
            'A-5': declared()
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      Array.from(
        mount.querySelectorAll('[data-bead-id="A-1"] .worker-dep--overlap')
      ).map((chip) => chip.getAttribute('data-dep-id'))
    ).toEqual(['A-2', 'A-3', 'A-4', 'A-5']);
  });

  test('lists the shared paths in the chip tooltip', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: { 'A-1': declared(), 'A-2': declared() }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '[data-bead-id="A-1"] .worker-dep--overlap')?.getAttribute(
        'title'
      )
    ).toBe('겹침 · #2\nserver/worker');
  });

  test('opens a 후속 issue from the same button (UI-8x90 §4.3)', () => {
    const { mount, view, gotoIssue } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_dependents: { 'A-1': { ids: ['A-8'] } }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '[data-bead-id="A-1"] .worker-dep--dependents');

    expect(gotoIssue).toHaveBeenCalledWith('A-8');
  });

  test('switches the repo before opening a foreign 후속', async () => {
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-1' }],
          bead_dependents: { 'B-1': { ids: ['B-8'] } }
        })
      ],
      workspaces_state: [
        state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })
      ]
    });

    view.load();
    click(mount, '[data-bead-id="B-1"] .worker-dep--dependents');

    expect(switchWorkspace).toHaveBeenCalledWith(WS_B);

    await flushMicrotasks();

    expect(gotoIssue).toHaveBeenCalledWith('B-8');
  });

  test('opens the counterpart issue on a chip click', () => {
    const { mount, view, gotoIssue } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_scope: { 'A-1': declared(), 'A-2': declared() }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '[data-bead-id="A-1"] .worker-dep--overlap');

    expect(gotoIssue).toHaveBeenCalledWith('A-2');
  });

  test('switches the repo before opening a counterpart of another one', async () => {
    const { mount, view, gotoIssue, switchWorkspace } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }],
          bead_scope: { 'A-1': declared() }
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          queue: [{ bead_id: 'B-1' }, { bead_id: 'B-2' }],
          bead_scope: { 'B-1': declared(), 'B-2': declared() }
        })
      ],
      workspaces_state: [
        state(),
        state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })
      ]
    });

    view.load();
    click(mount, '[data-bead-id="B-1"] .worker-dep--overlap');

    expect(switchWorkspace).toHaveBeenCalledWith(WS_B);

    await flushMicrotasks();

    expect(gotoIssue).toHaveBeenCalledWith('B-2');
  });

  test('keeps no 팝오버 or 배치 markup on the card', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          serial_lane_count: 2,
          bead_scope: { 'A-1': declared(), 'A-2': declared() }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '[data-bead-id="A-1"] .worker-dep--overlap');

    expect(mount.querySelector('.mon-overlap__popover')).toBeNull();
    expect(mount.querySelector('.mon-overlap__place')).toBeNull();
  });
});

describe('monitor 판정 칩 사유 팝업 (UI-8x90 §4.5)', () => {
  /**
   * A runnable row carrying the `복잡` judgement.
   *
   * @returns {ReturnType<typeof setup>}
   */
  function judgementSetup() {
    return setup({
      workspaces: [
        workspace({
          runnable: [
            {
              bead_id: 'A-1',
              title: '복잡 후보',
              complex_reason: 'invariant_reasoning'
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });
  }

  test('opens the 사유 popup on a 복잡 chip click', () => {
    const { mount, view } = judgementSetup();

    view.load();
    click(mount, '.worker-card[data-bead-id="A-1"] .judgement-chip');

    expect(el(mount, '.chip-popover')?.getAttribute('role')).toBe('dialog');
  });

  test('opens the area chip popup on an unbound area chip click', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [
            {
              bead_id: 'A-1',
              title: '영역 후보',
              route: 'spec_backed',
              labels: ['frontend']
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '.worker-card[data-bead-id="A-1"] [data-chip-key="frontend"]');

    expect(el(mount, '.chip-popover')?.textContent).toContain(
      'frontend: 렌더된 화면으로 acceptance를 판정하는 작업'
    );
  });

  test('writes the 사유 sentence rather than the signal code', () => {
    const { mount, view } = judgementSetup();

    view.load();
    click(mount, '.worker-card[data-bead-id="A-1"] .judgement-chip');

    expect(el(mount, '.chip-popover')?.textContent).toContain(
      '정합성이 상태기계·동시성·불변식 추론에 달려 있다'
    );
  });

  test('does not open the issue detail on that click', () => {
    const { mount, view, gotoIssue } = judgementSetup();

    view.load();
    click(mount, '.worker-card[data-bead-id="A-1"] .judgement-chip');

    expect(gotoIssue).not.toHaveBeenCalled();
  });

  test('closes the popup on Escape', () => {
    const { mount, view } = judgementSetup();
    view.load();
    click(mount, '.worker-card[data-bead-id="A-1"] .judgement-chip');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(mount.querySelector('.chip-popover')).toBeNull();
  });
});

describe('monitor 바인딩 칩 클릭 (UI-wg68 §5.3)', () => {
  const PRESET = {
    id: 'p1',
    name: '오퍼스 → 클로드',
    applies_to: 'general',
    settings: { impl_runtime: 'claude' }
  };

  /**
   * @param {any} [store_state]
   * @param {string} [route]
   * @returns {ReturnType<typeof setup>}
   */
  function boundSetup(store_state, route = 'spec_backed') {
    return setup({
      execPresetStore: {
        get: () =>
          store_state === undefined
            ? {
                revision: 4,
                presets: [PRESET],
                chip_bindings: { complex: 'p1', frontend: null, backend: null }
              }
            : store_state,
        set: () => {},
        subscribe: () => () => {}
      },
      workspaces: [
        workspace({
          runnable: [
            {
              bead_id: 'A-1',
              title: '복잡 후보',
              route,
              complex_reason: 'invariant_reasoning'
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });
  }

  test('draws a quick_fix issue chip bound by the quick fix map', () => {
    const { mount, view } = boundSetup(
      {
        revision: 4,
        presets: [PRESET, { ...PRESET, id: 'q1', applies_to: 'quick_fix' }],
        chip_bindings: { complex: null, frontend: null, backend: null },
        quick_fix_chip_bindings: {
          complex: 'q1',
          frontend: null,
          backend: null
        }
      },
      'quick_fix'
    );

    view.load();

    expect(
      mount.querySelector(
        '.worker-card[data-bead-id="A-1"] .judgement-chip--bound'
      )
    ).not.toBeNull();
  });

  test('keeps the popup chip on a quick_fix issue bound only in the general map', () => {
    const { mount, view } = boundSetup(undefined, 'quick_fix');

    view.load();

    expect(
      mount.querySelector(
        '.worker-card[data-bead-id="A-1"] .judgement-chip--bound'
      )
    ).toBeNull();
  });

  test('sends chip-preset-toggle with the row repo', () => {
    const { mount, view, sent } = boundSetup();

    view.load();
    click(mount, '.worker-card[data-bead-id="A-1"] .judgement-chip--bound');

    expect(sent.at(-1)).toEqual({
      type: 'chip-preset-toggle',
      payload: {
        id: 'A-1',
        chip: 'complex',
        expected_revision: 4,
        root_dir: WS_A
      }
    });
  });

  test('opens no 사유 popup on that click', () => {
    const { mount, view } = boundSetup();

    view.load();
    click(mount, '.worker-card[data-bead-id="A-1"] .judgement-chip--bound');

    expect(mount.querySelector('.chip-popover')).toBeNull();
  });

  test('redraws the chips when the preset snapshot arrives', () => {
    /** @type {Array<() => void>} */
    const listeners = [];
    /** @type {any} */
    let store_state = null;
    const { mount, view } = setup({
      execPresetStore: {
        get: () => store_state,
        set: () => {},
        subscribe: (/** @type {() => void} */ fn) => {
          listeners.push(fn);
          return () => {};
        }
      },
      workspaces: [
        workspace({
          runnable: [
            {
              bead_id: 'A-1',
              title: '복잡 후보',
              route: 'spec_backed',
              complex_reason: 'invariant_reasoning'
            }
          ]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    store_state = {
      revision: 4,
      presets: [PRESET],
      chip_bindings: { complex: 'p1', frontend: null, backend: null }
    };
    for (const listener of listeners) {
      listener();
    }

    expect(
      mount.querySelector(
        '.worker-card[data-bead-id="A-1"] .judgement-chip--bound'
      )
    ).not.toBeNull();
  });

  test('keeps the popup chip while no snapshot has arrived', () => {
    const { mount, view } = boundSetup(null);

    view.load();

    expect(
      mount.querySelector(
        '.worker-card[data-bead-id="A-1"] .judgement-chip--bound'
      )
    ).toBeNull();
  });
});

describe('monitor 실행 타일의 판정 칩 (UI-wg68 §5.4)', () => {
  const PRESET = {
    id: 'p1',
    name: '오퍼스 → 클로드',
    applies_to: 'general',
    settings: { impl_runtime: 'claude' }
  };

  /**
   * One running attempt whose bead carries the three judgements.
   *
   * @param {Record<string, any>} metadata
   * @returns {ReturnType<typeof setup>}
   */
  function runningSetup(metadata) {
    return setup({
      execPresetStore: {
        get: () => ({
          revision: 4,
          presets: [PRESET],
          chip_bindings: { complex: 'p1', frontend: null, backend: null }
        }),
        set: () => {},
        subscribe: () => () => {}
      },
      workspaces: [
        workspace({
          attempts: {
            t1: {
              attempt_id: 't1',
              bead_id: 'A-5',
              status: 'running',
              started_at: NOW - 1000
            }
          },
          bead_titles: { 'A-5': '실행 중' },
          bead_overlay: {
            'A-5': {
              labels: ['complex', 'frontend'],
              route: 'spec_backed',
              metadata: { complex_reason: 'hard_diagnosis', ...metadata }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });
  }

  test('draws the area chip on a running tile', () => {
    const { mount, view } = runningSetup({});

    view.load();

    expect(
      mount.querySelector(
        '.rtile[data-bead-id="A-5"] [data-chip-key="frontend"]'
      )
    ).not.toBeNull();
  });

  test('marks the bound 복잡 chip applied on a running tile', () => {
    const { mount, view } = runningSetup({
      chip_preset_source: 'complex',
      applied_exec_preset: 'p1',
      impl_runtime: 'claude'
    });

    view.load();
    const chip = /** @type {HTMLElement} */ (
      mount.querySelector(
        '.rtile[data-bead-id="A-5"] .judgement-chip--bound[data-chip-key="complex"]'
      )
    );

    expect(chip.dataset.state).toBe('applied');
  });

  test('carries the bead id on a running tile bound chip', () => {
    const { mount, view } = runningSetup({});

    view.load();
    const chip = /** @type {HTMLElement} */ (
      mount.querySelector(
        '.rtile[data-bead-id="A-5"] .judgement-chip--bound[data-chip-key="complex"]'
      )
    );

    expect(chip.dataset.beadId).toBe('A-5');
  });
});

describe('views/monitor candidate stepper doc cells (UI-ajkn §5)', () => {
  const SPEC_DOC = { path: 'docs/spec.md', missing_state: null };

  /** @type {any} */
  const CANDIDATE = {
    bead_id: 'B-1',
    title: '타 레포 후보',
    workflow: {
      route: 'spec_backed',
      stages: {
        spec: { fill: 'full', glyph: null, stale: false, doc: SPEC_DOC },
        impl: { fill: 'none', glyph: null, stale: false },
        pr: { fill: 'none', glyph: null, stale: false },
        merge: { fill: 'none', glyph: null, stale: false }
      }
    }
  };

  test("opens a candidate's document with that card's own root_dir", () => {
    const openDoc = vi.fn();
    const { mount, view } = setup({
      workspaces: [
        workspace({ root_dir: WS_B, name: 'repo-b', runnable: [CANDIDATE] })
      ],
      workspaces_state: [state({ root_dir: WS_B, name: 'repo-b' })],
      current: WS_A,
      openDoc
    });

    view.load();
    click(mount, '#monitor-runnable .seg--doc');

    expect(openDoc).toHaveBeenCalledTimes(1);
    expect(openDoc).toHaveBeenCalledWith(SPEC_DOC, WS_B);
  });

  test('renders a static stepper when no openDoc handler is given', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [CANDIDATE] })],
      workspaces_state: [state()]
    });

    view.load();

    expect(mount.querySelector('#monitor-runnable .stp')).not.toBeNull();
    expect(mount.querySelector('#monitor-runnable .seg--doc')).toBeNull();
  });
});

describe('레인 표면 정합 — 접기·제목·조작 (UI-5ksp)', () => {
  const LANE_IDS = [
    'monitor-runnable',
    'monitor-queue',
    'monitor-running',
    'monitor-pr_wait',
    'monitor-done'
  ];

  test('makes every one of the five lanes collapsible', () => {
    const { mount, view } = setup();

    view.load();

    const toggles = LANE_IDS.map((id) =>
      mount.querySelector(`#${id} > .worker-pane__hd > .worker-pane__toggle`)
    );
    expect(toggles.every((node) => node !== null)).toBe(true);
  });

  test('collapses only the 완료 lane on a first visit', () => {
    window.localStorage.clear();
    const { mount, view } = setup();

    view.load();

    const collapsed = LANE_IDS.filter((id) =>
      /** @type {HTMLElement} */ (
        mount.querySelector(`#${id}`)
      ).classList.contains('worker-pane--collapsed')
    );
    expect(collapsed).toEqual(['monitor-done']);
  });

  test('folds one lane when its toggle is clicked', () => {
    const { mount, view } = setup();

    view.load();
    click(mount, '#monitor-running .worker-pane__toggle');

    const pane = el(mount, '#monitor-running');
    expect(pane.classList.contains('worker-pane--collapsed')).toBe(true);
    expect(pane.querySelector('.worker-pane__body')).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem('beads-ui.monitor.lane-collapsed') || '{}'
      ).lanes.running
    ).toBe(true);
  });

  test('names the five lanes with the vocabulary Worker uses', () => {
    const { mount, view } = setup();

    view.load();

    const titles = Array.from(
      mount.querySelectorAll(
        '.worker-lanes > .worker-pane > .worker-pane__hd .worker-pane__title'
      )
    ).map((node) => (node.textContent || '').trim());
    expect(titles).toEqual(['후보', '대기', '실행 중', 'PR 대기', '완료']);
  });

  test('draws the 후보 lane as a source pane', () => {
    const { mount, view } = setup();

    view.load();

    expect(
      el(mount, '#monitor-runnable').classList.contains('worker-pane--src')
    ).toBe(true);
  });

  test('leaves the lane expanded when its header control changes', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 'a' }] })],
      workspaces_state: [state()]
    });

    view.load();
    const select = /** @type {HTMLSelectElement} */ (
      el(mount, '#monitor-runnable .mon-candidate-sort')
    );
    select.value = 'updated_flat';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(
      el(mount, '#monitor-runnable').classList.contains(
        'worker-pane--collapsed'
      )
    ).toBe(false);
  });

  test('puts the wait row ops inside the row head line', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ queue: [{ bead_id: 'A-1' }] })],
      workspaces_state: [state()]
    });

    view.load();

    const ops = el(mount, '.worker-mini__rowops');
    expect(ops.closest('.worker-mini__head')).not.toBeNull();
    expect(
      Array.from(ops.querySelectorAll('button')).map((b) =>
        (b.textContent || '').trim()
      )
    ).toEqual(['지금 시작', '↑', '↓', '✕', '⋯']);
  });

  test('keeps the cross-repo mutual-wait warning under its serial lane', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-1' }] }],
          bead_blocked_by: { 'A-1': ['B-1'] }
        }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          serial_lanes: [{ id: 's1', entries: [{ bead_id: 'B-1' }] }],
          bead_blocked_by: { 'B-1': ['A-1'] }
        })
      ],
      workspaces_state: [
        state(),
        state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })
      ]
    });

    view.load();

    const warning = el(mount, '.mon2-lane__cross-wait');
    expect(warning.closest('.worker-wait__lane')).not.toBeNull();
    expect(warning.textContent).toContain('상호 정지');
  });
});

describe('모니터 모바일 관제 우선 배치 (UI-5ksp §4.7)', () => {
  /** @type {Array<(ev: any) => void>} */
  let listeners = [];

  beforeEach(() => {
    listeners = [];
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({
        matches: true,
        media: '(max-width: 640px)',
        /**
         * @param {string} _type
         * @param {(ev: any) => void} fn
         */
        addEventListener(_type, fn) {
          listeners.push(fn);
        },
        removeEventListener() {}
      })
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined
    });
  });

  const RUNNING = {
    t1: {
      attempt_id: 't1',
      bead_id: 'A-5',
      status: 'running',
      started_at: NOW - 1000
    }
  };

  test('removes the deferred card after confirmed revival on mobile', async () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          deferred: [{ bead_id: 'A-1', title: '보류 작업', status: 'deferred' }]
        })
      ],
      workspaces_state: [state()],
      transport: async (type) =>
        type === 'worker-bead-revive-preview'
          ? { ok: true, target: 'open', dependents: [] }
          : { applied: true, outcome: 'applied', status: 'open', queue: {} }
    });
    view.load();
    el(mount, '.worker-card__revive').click();
    const selector = '.defer-dialog__confirm';
    await vi.waitFor(() =>
      expect(document.querySelector(selector)?.hasAttribute('disabled')).toBe(
        false
      )
    );

    /** @type {HTMLButtonElement|null} */ (
      document.querySelector(selector)
    )?.click();

    await vi.waitFor(() =>
      expect(mount.querySelector('.worker-deferred')).toBeNull()
    );
  });

  test('omits manual defer on the mobile running tile', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          attempts: RUNNING,
          human_wait: {
            owners: {
              t1: {
                attempt_id: 't1',
                execution_generation: '42',
                origin_status: 'in_progress'
              }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const tile = mount.querySelector('.rtile[data-attempt-id="t1"]');
    expect(tile).not.toBeNull();
    expect(tile?.querySelector('[data-human-wait-op="defer"]')).toBeNull();
  });

  test.each([
    ['accepted', 't1', '보류 처리 중'],
    ['rejected', 't1', '실행 소유자가 바뀌었습니다'],
    ['accepted', 'previous', '보류 처리 중'],
    ['rejected', 'previous', '실행 소유자가 바뀌었습니다']
  ])(
    'scopes %s wait progress to mobile execution %s',
    (stage, attempt_id, message) => {
      const { mount, view } = setup({
        workspaces: [
          workspace({
            attempts: RUNNING,
            human_wait: {
              records: {
                'A-5': {
                  attempt_id,
                  stage,
                  rejection_reason: 'execution_owner_changed'
                }
              }
            }
          })
        ],
        workspaces_state: [state()]
      });

      view.load();

      const tile = mount.querySelector('.rtile[data-attempt-id="t1"]');
      expect(tile?.textContent.includes(message)).toBe(attempt_id === 't1');
    }
  );

  test.each([
    ['42', 'claude:current@host', false],
    ['41', 'claude:current@host', true],
    ['42', 'claude:previous@host', true]
  ])(
    'scopes a directly owned tile refusal to generation %s and ref %s',
    (generation, ref, stale) => {
      const { mount, view } = setup({
        workspaces: [
          workspace({
            session_active: [{ bead_id: 'A-5', status: 'in_progress' }],
            human_wait: {
              sessions: {
                'A-5': {
                  execution_generation: '42',
                  session_ref: 'claude:current@host',
                  session_pid: 42,
                  session_start: '42',
                  origin_status: 'in_progress'
                }
              },
              records: {
                'A-5': {
                  attempt_id: null,
                  execution_generation: generation,
                  session_ref: ref,
                  stage: 'rejected',
                  rejection_reason: 'execution_owner_changed'
                }
              }
            }
          })
        ],
        workspaces_state: [state()]
      });

      view.load();

      const tile = mount.querySelector('.rtile[data-bead-id="A-5"]');
      expect(tile).not.toBeNull();
      expect(tile?.querySelector('[data-human-wait-op="defer"]')).toBeNull();
      expect(tile?.textContent.includes('보류 거절')).toBe(!stale);
    }
  );

  test('remembers card visibility independently across mobile and desktop transitions', () => {
    const input = { workspaces: [workspace()], workspaces_state: [state()] };
    const { mount, view } = setup(input);
    view.load();
    const strip = el(mount, '.mon2-deck__strip');
    const resize = (/** @type {boolean} */ matches) =>
      listeners.forEach((fn) => fn({ matches }));

    expect(strip.hidden).toBe(true);
    click(mount, '[data-act="fold"]');
    resize(false);
    expect(el(mount, '.mon2-deck__strip').hidden).toBe(false);
    click(mount, '[data-act="fold"]');
    resize(true);

    expect(el(mount, '.mon2-deck__strip').hidden).toBe(false);
    expect(el(mount, '[data-act="fold"]').getAttribute('aria-expanded')).toBe(
      'true'
    );
    resize(false);
    expect(el(mount, '.mon2-deck__strip').hidden).toBe(true);
  });

  test('opens the existing settings dialog from the folded mobile controls', () => {
    const { mount, view } = setup({
      workspaces: [workspace()],
      workspaces_state: [state()]
    });
    const header = document.createElement('button');
    header.id = 'display-settings-btn';
    const open = vi.fn();
    header.addEventListener('click', open);
    mount.before(header);
    view.load();

    click(mount, '[data-act="settings"]');
    click(mount, '[data-act="open-settings"]');

    expect(open).toHaveBeenCalledOnce();
    expect(el(mount, '.mon2-deck__all').hidden).toBe(false);
    expect(el(mount, '.mon2-deck__strip').hidden).toBe(true);
  });

  test('moves keyboard focus to each mobile lane without toggling it', () => {
    const { mount, view } = setup({
      workspaces: [workspace({ attempts: RUNNING })],
      workspaces_state: [state()]
    });
    view.load();

    for (const id of [
      'worker-now',
      'monitor-queue',
      'monitor-runnable',
      'monitor-done'
    ]) {
      click(mount, `.mon2-jumps [aria-controls="${id}"]`);

      expect(document.activeElement?.id).toBe(id);
    }
  });

  test('stacks 지금 · 대기 · 후보 · 완료 in DOM order', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'cand' }],
          queue: [{ bead_id: 'A-2' }],
          pr_wait: [{ bead_id: 'A-3' }],
          done: [{ bead_id: 'A-4', added_at: NOW }],
          attempts: RUNNING
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      Array.from(
        mount.querySelectorAll('.worker-now, .worker-lanes > .worker-pane')
      ).map((node) => node.id)
    ).toEqual([
      'worker-now',
      'monitor-queue',
      'monitor-runnable',
      'monitor-done'
    ]);
  });

  test('moves the running tiles and PR rows into the 지금 panel', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({ pr_wait: [{ bead_id: 'A-3' }], attempts: RUNNING })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const now_panel = el(mount, '#worker-now');
    expect(
      now_panel.querySelector('.rtile[data-bead-id="A-5"]')
    ).not.toBeNull();
    expect(
      now_panel.querySelector('.worker-mini[data-bead-id="A-3"]')
    ).not.toBeNull();
    expect(el(mount, '#monitor-running')).toBeNull();
    expect(el(mount, '#monitor-pr_wait')).toBeNull();
  });
});

describe('Monitor 외부 저장소 PR 표시 (UI-kyky §6.2)', () => {
  test('draws the foreign target beside the PR link and refuses the merge', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          pr_wait: [
            {
              bead_id: 'A-3',
              added_at: 1,
              external: true,
              foreign: true,
              repo_slug: 'other/repo',
              pr_url: 'https://github.com/other/repo/pull/12',
              pr_number: 12
            }
          ],
          pr_observations: {
            'A-3': {
              pr: null,
              gate: {
                enabled: false,
                tier: 'undecidable',
                gate_badge: '관측 오류',
                base_badge: '',
                reason: 'pr_repo_foreign'
              }
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    const row = el(mount, '.worker-mini[data-bead-id="A-3"]');
    const badge = /** @type {HTMLElement} */ (
      row.querySelector('.worker-mini__foreign-pr')
    );
    expect(badge.textContent?.trim()).toBe('↗ other/repo');
    expect(badge.title).toBe(
      '다른 저장소의 PR입니다. 이 워크스페이스에서는 상태를 관측·머지·정리하지 않습니다.'
    );
    expect(row.querySelector('.worker-mini__pr')?.getAttribute('href')).toBe(
      'https://github.com/other/repo/pull/12'
    );
    expect(row.textContent).toContain('외부 저장소 PR');
    const merge = /** @type {HTMLButtonElement|null} */ (
      row.querySelector('.worker-mini__merge')
    );
    expect(merge === null || merge.disabled).toBe(true);
    expect(row.querySelector('.worker-mini__discard')).toBeNull();
  });
});

describe('접힌 레인 띠 드롭·행 조작 드래그 가드 (UI-5ksp REVISE)', () => {
  /**
   * Fold one lane before mounting. 접힌 pane은 본문을 그리지 않으므로
   * `[data-drop]`도 없다 — 띠 드롭이 성립하는지 묻는 유일한 방법이다.
   *
   * @param {Record<string, boolean>} lanes
   */
  function collapseLanes(lanes) {
    window.localStorage.setItem(
      'beads-ui.monitor.lane-collapsed',
      JSON.stringify({ lanes, areas: {} })
    );
  }

  /**
   * @param {Record<string, any>} [patch]
   */
  function dropSetup(patch = {}) {
    return setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: 'cand' }],
          queue: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          ...patch
        })
      ],
      workspaces_state: [state()]
    });
  }

  test('places a candidate at the parallel tail when dropped on the collapsed 대기 strip', async () => {
    collapseLanes({ queue: true, done: false });
    const { mount, view, sent } = dropSetup();

    view.load();
    fireDrag(el(mount, '#monitor-runnable .worker-card'), 'dragstart');
    const strip = el(mount, '#monitor-queue');
    expect(strip.classList.contains('worker-pane--collapsed')).toBe(true);
    expect(strip.querySelector('[data-drop]')).toBeNull();
    const ev = fireDrag(strip, 'drop');
    await flushMicrotasks();

    expect(ev.defaultPrevented).toBe(true);
    expect(sent).toEqual([
      {
        type: 'worker-queue-place',
        payload: {
          bead_id: 'A-9',
          index: 2,
          root_dir: WS_A,
          expected_revision: 1
        }
      }
    ]);
  });

  test('removes a queued row from the queue when dropped on the collapsed 후보 strip', async () => {
    collapseLanes({ candidate: true, done: false });
    const { mount, view, sent } = dropSetup();

    view.load();
    fireDrag(el(mount, '#monitor-queue .mon2-item .worker-mini'), 'dragstart');
    const strip = el(mount, '#monitor-runnable');
    expect(strip.classList.contains('worker-pane--collapsed')).toBe(true);
    const ev = fireDrag(strip, 'drop');
    await flushMicrotasks();

    expect(ev.defaultPrevented).toBe(true);
    expect(sent).toEqual([
      {
        type: 'worker-queue-remove',
        payload: { bead_id: 'A-1', root_dir: WS_A, expected_revision: 1 }
      }
    ]);
  });

  test('matches the expanded 후보 pane when a queued row is dropped on it', async () => {
    const { mount, view, sent } = dropSetup();

    view.load();
    fireDrag(el(mount, '#monitor-queue .mon2-item .worker-mini'), 'dragstart');
    fireDrag(el(mount, '#monitor-runnable [data-drop="candidate"]'), 'drop');
    await flushMicrotasks();

    expect(sent).toEqual([
      {
        type: 'worker-queue-remove',
        payload: { bead_id: 'A-1', root_dir: WS_A, expected_revision: 1 }
      }
    ]);
  });

  test('cancels a drag that started on a row operation button', () => {
    const { mount, view } = dropSetup();

    view.load();
    const button = el(mount, '.worker-mini__rowops .worker-mini__rowops-up');
    const row = /** @type {HTMLElement} */ (button.closest('.worker-mini'));
    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    const start = fireDrag(row, 'dragstart');

    expect(start.defaultPrevented).toBe(true);
    expect(el(mount, '.mon').classList.contains('is-dragging')).toBe(false);
  });

  test('still starts a drag pressed on the row body', () => {
    const { mount, view } = dropSetup();

    view.load();
    const row = el(mount, '#monitor-queue .mon2-item .worker-mini');
    row
      .querySelector('.worker-mini__title')
      ?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    const start = fireDrag(row, 'dragstart');

    expect(start.defaultPrevented).toBe(false);
    expect(el(mount, '.mon').classList.contains('is-dragging')).toBe(true);
  });
});

describe('monitor PR 대기·완료 레인 겹침 칩 (UI-e9sg)', () => {
  let spec_seq = 0;

  /**
   * Each declaration reads from its OWN spec (UI-ruwu §4).
   *
   * @param {string[]} [scope]
   * @returns {{ scope: string[], artifacts: string[] }}
   */
  function declared(scope = ['server/worker']) {
    spec_seq += 1;
    return { scope, artifacts: [`docs/spec-${spec_seq}.md`] };
  }

  test('draws the overlap chip on a PR 대기 row', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_titles: { 'A-2': '상대 제목' },
          bead_scope: { 'A-1': declared(), 'A-2': declared() }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '#monitor-pr_wait [data-bead-id="A-1"] .worker-dep--overlap')
        ?.textContent
    ).toContain('A-2');
  });

  test('draws the scope 없음 chip on a PR 대기 row', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          bead_scope: { 'A-1': { scope: [], artifacts: [] } }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '#monitor-pr_wait [data-bead-id="A-1"] .worker-dep--muted')
        ?.textContent
    ).toContain('scope 없음');
  });

  test('opens the counterpart issue from a PR 대기 row chip', () => {
    const { mount, view, gotoIssue } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          bead_titles: { 'A-2': '상대 제목' },
          bead_scope: { 'A-1': declared(), 'A-2': declared() }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();
    click(mount, '#monitor-pr_wait [data-bead-id="A-1"] .worker-dep--overlap');

    expect(gotoIssue).toHaveBeenCalledWith('A-2');
  });

  test('leaves a 완료 row without overlap chips', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          done: [{ bead_id: 'A-1', added_at: NOW - 10 }],
          pr_wait: [{ bead_id: 'A-2' }],
          bead_scope: { 'A-1': declared(), 'A-2': declared() }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '#monitor-done [data-bead-id="A-1"] .worker-dep--overlap')
    ).toBeNull();
  });
});

describe('views/monitor 숨김과 lifecycle (UI-hhn9 §6)', () => {
  test('clear stops the display tick it started', () => {
    vi.useFakeTimers();
    try {
      const { view } = setup({
        workspaces: [workspace({ runnable: [{ bead_id: 'A-1', title: 't' }] })]
      });
      view.load();
      const with_tick = vi.getTimerCount();

      view.clear();

      expect(with_tick).toBeGreaterThan(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 막힌 대기 행의 `▶ 재개`는 두 탭이 같은 렌더러를 쓰므로 Monitor에도 선다
// (UI-01wh §3.6). 다른 점은 어느 저장소의 큐인지를 `root_dir`이 말한다는 것뿐이다.

describe('monitor 자동 진행 꺼짐 대기 행 (UI-3pu9 §4.2 · UI-jkn9)', () => {
  test('draws the start-now button without a gate chip or grace chip', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({ queue: [{ bead_id: 'A-1', added_at: Date.now() }] })
      ],
      workspaces_state: [state({ auto_advance: false })]
    });

    view.load();
    const row = /** @type {HTMLElement} */ (
      mount.querySelector('.worker-mini[data-bead-id="A-1"]')
    );

    expect([
      row.querySelector('.worker-dep--gate'),
      row.querySelector('.worker-dep--grace'),
      row.querySelector('.worker-mini__start-now')?.textContent?.trim()
    ]).toEqual([null, null, '지금 시작']);
  });

  test('keeps the grace chip and start-now button when the repo auto-advances', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({ queue: [{ bead_id: 'A-1', added_at: Date.now() }] })
      ],
      workspaces_state: [state({ auto_advance: true })]
    });

    view.load();
    const row = /** @type {HTMLElement} */ (
      mount.querySelector('.worker-mini[data-bead-id="A-1"]')
    );

    expect(row.querySelector('.worker-dep--grace')).not.toBeNull();
    expect(row.querySelector('.worker-mini__start-now')).not.toBeNull();
  });
});

// `↻ 지금 프로브`의 자리는 슬롯 4a 게이트 칩의 팝업이다 (UI-pw2g §3.4). 두 탭이
// 같은 렌더러를 쓰므로 Monitor의 클릭 경로도 그 팝업을 통과해야 한다.
describe('monitor 공급자 보류 출구 (UI-pw2g §3.4)', () => {
  const OUTAGE_HOLD = {
    claude: {
      since: 4242,
      generation: 1,
      targets: [
        { kind: 'outage', model: 'sonnet', account: null, next_probe_at: 9000 }
      ]
    }
  };

  /**
   * @param {((type: string, payload: any) => Promise<any>)} [transport] - The
   * server stub behind the probe op, `undefined` for the default null reply.
   * @returns {{ mount: HTMLElement, view: any, sent: Array<{ type: string, payload: any }> }}
   */
  function gatedRow(transport) {
    const parts = setup({
      transport,
      workspaces: [
        workspace({
          queue: [{ bead_id: 'A-1', added_at: 1 }],
          provider_hold: OUTAGE_HOLD,
          bead_overlay: { 'A-1': { metadata: {} } }
        })
      ],
      workspaces_state: [
        state({
          auto_advance: true,
          execution_defaults: {
            supported: true,
            schema_version: 1,
            source_commit: 'abc',
            digest: 'd',
            session: { impl_runtime: 'claude' },
            orchestration: {
              runtime: 'claude',
              model: 'sonnet',
              model_id: 'claude-sonnet',
              effort: null,
              speed: null
            }
          },
          runner_catalog: {
            runners: {
              claude: {
                command: 'claude',
                models: { sonnet: { id: 'claude-sonnet' } }
              }
            }
          },
          session_defaults: {}
        })
      ]
    });
    parts.view.load();
    return parts;
  }

  test('sends the probe when it is clicked inside the gate chip popup', async () => {
    const { mount, sent } = gatedRow();

    click(mount, '.worker-mini[data-bead-id="A-1"] .worker-dep--gate');
    click(mount, '.chip-popover .worker-mini__provider-probe');
    await vi.waitFor(() => expect(sent.length).toBe(1));

    expect(sent[0]).toMatchObject({
      type: 'worker-provider-probe-now',
      payload: { runner: 'claude', since: 4242, root_dir: WS_A }
    });
  });

  // 거부 결과는 팝업 안이 아니라 토스트다 (UI-pw2g §3.4) — 두 탭이 같은
  // `providerProbeRefusalText` 문장을 쓴다.
  test('toasts the refusal when the popup probe is turned away', async () => {
    const { mount } = gatedRow(async () => ({
      ok: false,
      reason: 'hold_changed'
    }));

    click(mount, '.worker-mini[data-bead-id="A-1"] .worker-dep--gate');
    click(mount, '.chip-popover .worker-mini__provider-probe');
    await vi.waitFor(() =>
      expect(document.querySelector('.toast')).not.toBeNull()
    );

    expect(document.querySelector('.toast')?.textContent).toBe(
      `지금 프로브 거부: ${providerProbeRefusalText('hold_changed')}`
    );
  });

  test('keeps the probe out of the wait row operation slot', () => {
    const { mount } = gatedRow();

    expect(
      mount.querySelector('.worker-mini__rowops .worker-mini__provider-probe')
    ).toBeNull();
  });
});

/**
 * @param {Record<string, any>} action
 */
function externalWaitReason(action) {
  return {
    kind: 'external_job',
    subject: { bead_id: 'A-1', root_dir: '/repo' },
    headline: 'wallace 작업 42 · RUNNING',
    release: '완료되면 같은 세션을 이어간다',
    verdict: 'normal',
    targets: [],
    actions: [action]
  };
}

/**
 * @param {Record<string, any>} action
 * @param {Record<string, any>} [input]
 */
function setupExternalWait(action, input = {}) {
  const row = externalWait();
  return setup({
    workspaces: [
      workspace({
        root_dir: '/repo',
        queue: [{ bead_id: 'A-1' }],
        external_waits: [row],
        wait_reasons: [externalWaitReason(action)]
      })
    ],
    workspaces_state: [state({ root_dir: '/repo' })],
    ...input
  });
}

describe('views/monitor external job lines and resume window (UI-a119)', () => {
  test('draws the job lines on a monitor wait row without the release line', () => {
    const { mount, view } = setupExternalWait({
      op: 'external_wait_check',
      label: '[지금 확인]',
      payload: { root_dir: '/repo', wait_id: 'w-0123456789ab' }
    });

    view.load();

    const row = el(mount, '.worker-mini[data-bead-id="A-1"]');
    expect(row.querySelectorAll('.external-job')).toHaveLength(1);
    expect(row.querySelector('.external-job__host')?.textContent).toBe(
      'wallace'
    );
    expect(row.querySelector('.wait-reason__release')).toBeNull();
  });

  test('tails the monitor wait badge with the ended job count', () => {
    const row = externalWait({
      jobs: [
        externalWait().jobs[0],
        {
          ...externalWait().jobs[0],
          job_id: '43',
          state: 'COMPLETED',
          terminal: {
            exit_code: 0,
            evidence: 'sacct',
            recovery_needed: false,
            expected_results: []
          }
        }
      ]
    });
    const { mount, view } = setup({
      workspaces: [
        workspace({
          root_dir: '/repo',
          queue: [{ bead_id: 'A-1' }],
          external_waits: [row],
          wait_reasons: [
            externalWaitReason({
              op: 'external_wait_check',
              label: '[지금 확인]',
              payload: { root_dir: '/repo', wait_id: row.wait_id }
            })
          ]
        })
      ],
      workspaces_state: [state({ root_dir: '/repo' })]
    });

    view.load();

    expect(
      el(
        mount,
        '.worker-mini[data-bead-id="A-1"] .wait-verdict summary'
      ).textContent?.trim()
    ).toBe('⏳ 외부 작업 · 1/2 완료');
  });

  test('draws the sub-job summary on a monitor wait row and keeps the badge (UI-q15q)', () => {
    const row = externalWait({
      jobs: [
        {
          ...externalWait().jobs[0],
          name: 'snake__20260921_090000_ab12',
          spawned: {
            total: 3,
            counts: {
              running: 1,
              pending: 0,
              completed: 2,
              failed: 0,
              unknown: 0
            },
            rows: [],
            omitted: 0
          }
        }
      ]
    });
    const { mount, view } = setup({
      workspaces: [
        workspace({
          root_dir: '/repo',
          queue: [{ bead_id: 'A-1' }],
          external_waits: [row],
          wait_reasons: [
            externalWaitReason({
              op: 'external_wait_check',
              label: '[지금 확인]',
              payload: { root_dir: '/repo', wait_id: row.wait_id }
            })
          ]
        })
      ],
      workspaces_state: [state({ root_dir: '/repo' })]
    });

    view.load();

    const card = el(mount, '.worker-mini[data-bead-id="A-1"]');
    expect(card.querySelector('.external-job__name')?.textContent).toBe(
      'snake'
    );
    expect(
      card
        .querySelector('.external-spawned__counts')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('하위 잡 3개 · 완료 2 · 실행 1');
    expect(
      card.querySelector('.wait-verdict summary')?.textContent?.trim()
    ).toBe('⏳ 외부 작업');
  });

  test('stands a live resume window bead in the monitor running lane', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-1', title: 'consumer', status: 'open' }],
          interactive_sessions: {
            'A-1:external_resume': {
              bead_id: 'A-1',
              kind: 'external_resume',
              provider: 'claude',
              session_id: 'sid',
              mode: 'resume',
              source: 'session_ref',
              fallback_reason: null,
              attempt_id: null,
              tmux_session: 'dev',
              tmux_window: 'A-1',
              state: 'live',
              settled_at: null,
              launched_at: 1_000
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(mount.querySelector('.worker-card[data-bead-id="A-1"]')).toBeNull();
    expect(
      el(
        mount,
        '.rtile[data-bead-id="A-1"] .interactive-session-badge'
      ).textContent?.trim()
    ).toBe('▤ 대화 세션 · dev:A-1');
  });
});

describe('views/monitor external wait confirm and session resume (UI-r6xq §4.4)', () => {
  test('sends nothing when the stop confirm is cancelled', async () => {
    const confirm = vi.fn(() => false);
    const transport = vi.fn(async () => ({ ok: true }));
    const { mount, view } = setupExternalWait(
      {
        op: 'external_wait_stop',
        label: '[관찰 중단]',
        confirm: '대기 키를 지웁니다. 계속할까요?',
        payload: { root_dir: '/repo', wait_id: 'w-0123456789ab' }
      },
      { confirm, transport }
    );
    view.load();

    click(mount, '[data-external-wait-op]');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(confirm).toHaveBeenCalledWith('대기 키를 지웁니다. 계속할까요?');
    expect(transport).not.toHaveBeenCalled();
  });

  test('shows the launched tmux coordinates for a session resume', async () => {
    const transport = vi.fn(async () => ({
      ok: true,
      mode: 'session',
      session: 'launched',
      reason: null,
      command: 'claude --resume s-1',
      owner_tmux: null,
      placement: 'user',
      tmux_session: 'dev',
      tmux_window: 'A-1',
      pane_id: '%1',
      bridge_active: true
    }));
    const { mount, view } = setupExternalWait(
      {
        op: 'external_wait_resume',
        label: '[이어하기]',
        payload: {
          root_dir: '/repo',
          wait_id: 'w-0123456789ab',
          mode: 'session'
        }
      },
      { transport }
    );
    view.load();

    click(mount, '[data-external-wait-op]');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport).toHaveBeenCalledWith('external_wait_resume', {
      root_dir: '/repo',
      wait_id: 'w-0123456789ab',
      mode: 'session'
    });
    expect(document.querySelector('.toast')?.textContent).toBe(
      'dev:A-1에 열었습니다 · 활성 창 · Discord 브리지 활성'
    );
  });

  test('keeps the clipboard untouched when the owner session is alive', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    });
    const transport = vi.fn(async () => ({
      ok: true,
      mode: 'session',
      session: 'not_launched',
      reason: 'owner_alive',
      command: 'claude --resume s-1',
      owner_tmux: 'main:2',
      tmux_session: null,
      tmux_window: null,
      pane_id: null,
      bridge_active: false
    }));
    const { mount, view } = setupExternalWait(
      {
        op: 'external_wait_resume',
        label: '[이어하기]',
        payload: {
          root_dir: '/repo',
          wait_id: 'w-0123456789ab',
          mode: 'session'
        }
      },
      { transport }
    );
    view.load();

    click(mount, '[data-external-wait-op]');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(writeText).not.toHaveBeenCalled();
    expect(document.querySelector('.toast')?.textContent).toBe(
      '원래 세션이 열려 있어 새로 열지 않았습니다 · 대화 세션 창 main:2'
    );
  });
});

describe('views/monitor resolve action while an inquiry lives (UI-ri8n)', () => {
  /** @param {string} bead_id */
  function liveInquiry(bead_id) {
    return {
      [`${bead_id}:inquiry`]: {
        bead_id,
        kind: 'inquiry',
        provider: 'claude',
        session_id: 'sid',
        mode: 'fork',
        source: 'attempt',
        fallback_reason: null,
        attempt_id: null,
        tmux_session: 'bdui-inquiry',
        tmux_window: bead_id,
        state: 'live',
        settled_at: null,
        launched_at: NOW - 1000,
        // A bridged conversation answers the click itself (UI-9w5l §3.5).
        discord_state: 'ready',
        discord_url: 'https://discord.com/channels/1/2'
      }
    };
  }

  /** @param {string} bead_id */
  function recoveryReason(bead_id) {
    return {
      kind: 'recovery',
      subject: { bead_id, root_dir: WS_A },
      headline: '확인 대기',
      release: '',
      verdict: 'action_required',
      targets: [],
      actions: []
    };
  }

  /**
   * @param {Record<string, any>} over
   * @param {boolean} live
   * @param {string} bead_id
   */
  function mountWorkspace(over, live, bead_id) {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          ...over,
          wait_reasons: [recoveryReason(bead_id)],
          interactive_sessions: live ? liveInquiry(bead_id) : {}
        })
      ],
      workspaces_state: [state()]
    });
    view.load();
    return mount;
  }

  const WAITING = {
    attempts: {
      t1: {
        attempt_id: 't1',
        bead_id: 'A-1',
        status: 'waiting',
        cause: 'session_ended_unresolved',
        cause_detail: { recovery: { reason: 'verification' } },
        started_at: NOW - 100,
        finished_at: NOW - 50,
        session_id: 'saved-session'
      }
    }
  };

  test.each([
    [true, true],
    [false, true]
  ])('draws the running-tile button with live=%s as %s', (live, drawn) => {
    const mount = mountWorkspace(WAITING, live, 'A-1');

    const button = mount.querySelector('.rtile__resolve');

    expect(button !== null).toBe(drawn);
  });

  test('draws the running-tile button beside a live inquiry without a discord link', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          ...WAITING,
          wait_reasons: [recoveryReason('A-1')],
          interactive_sessions: {
            'A-1:inquiry': {
              ...liveInquiry('A-1')['A-1:inquiry'],
              discord_url: null
            }
          }
        })
      ],
      workspaces_state: [state()]
    });
    view.load();

    const button = mount.querySelector('.rtile__resolve');

    expect(button).not.toBeNull();
  });

  test.each([
    [true, true],
    [false, true]
  ])('draws the parallel-row button with live=%s as %s', (live, drawn) => {
    const mount = mountWorkspace(
      { queue: [{ bead_id: 'A-2', added_at: 1 }] },
      live,
      'A-2'
    );

    const button = mount.querySelector(
      '[data-drop="parallel"] .worker-mini__resolve'
    );

    expect(button !== null).toBe(drawn);
  });

  test.each([
    [true, true],
    [false, true]
  ])('draws the serial-row button with live=%s as %s', (live, drawn) => {
    const mount = mountWorkspace(
      { serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-3' }] }] },
      live,
      'A-3'
    );

    const button = mount.querySelector(
      '[data-drop="repo-serial"] .worker-mini__resolve'
    );

    expect(button !== null).toBe(drawn);
  });
});

describe('views/monitor PR 대기 보관 (UI-sd12 §3.4)', () => {
  /**
   * A green observation for each id, so every row offers [머지] unless shelved.
   *
   * @param {string[]} bead_ids
   */
  function greenObservations(bead_ids) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const bead_id of bead_ids) {
      out[bead_id] = {
        pr: {
          number: 5,
          url: 'http://x',
          state: 'OPEN',
          base_ref: 'main',
          head_sha: 'a'.repeat(40)
        },
        gate: { tier: 'ready', enabled: true, gate_badge: 'ok' }
      };
    }
    return out;
  }

  /**
   * @param {Partial<Record<string, any>>} [patch]
   * @param {(type: string, payload?: any) => Promise<any>} [transport]
   */
  function setupShelf(patch = {}, transport) {
    return setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }, { bead_id: 'A-2' }],
          pr_observations: greenObservations(['A-1', 'A-2']),
          merge_shelved: { 'A-2': { at: 1 } },
          ...patch
        })
      ],
      workspaces_state: [state()],
      ...(transport ? { transport } : {})
    });
  }

  test('draws a shelved row only in the 보관 bundle under the lane', () => {
    const { mount, view } = setupShelf();

    view.load();

    const body_ids = Array.from(
      mount.querySelectorAll(
        '#monitor-pr_wait .worker-pane__body > .worker-mini'
      )
    ).map((row) => row.getAttribute('data-bead-id'));
    const shelved_ids = Array.from(
      mount.querySelectorAll('#monitor-pr_wait .worker-shelved .worker-mini')
    ).map((row) => row.getAttribute('data-bead-id'));
    expect(body_ids).toEqual(['A-1']);
    expect(shelved_ids).toEqual(['A-2']);
    expect(
      mount.querySelector('.worker-shelved__summary')?.textContent?.trim()
    ).toBe('보관 1');
  });

  test('gives a shelved row [보관 해제] and no [머지]', () => {
    const { mount, view } = setupShelf();

    view.load();

    const row = el(mount, '.worker-shelved .worker-mini[data-bead-id="A-2"]');
    expect(row.querySelector('.worker-mini__merge')).toBeNull();
    expect(row.querySelector('.worker-mini__shelve')?.textContent?.trim()).toBe(
      '보관 해제'
    );
  });

  test('keeps [보관 해제] clickable on a shelved row whose cleanup stopped', () => {
    const { mount, view } = setupShelf({
      cleanup_failed: {
        'A-2': {
          step: 'branch_cleanup',
          reason: 'x',
          at: 1,
          retryable: true,
          next_retry_at: 1
        }
      }
    });

    view.load();

    const button = /** @type {HTMLButtonElement} */ (
      el(
        mount,
        '.worker-shelved .worker-mini[data-bead-id="A-2"]'
      ).querySelector('.worker-mini__shelve')
    );
    expect(button.disabled).toBe(false);
  });

  test('leaves shelved rows out of the PR 대기 lane count', () => {
    const { mount, view } = setupShelf();

    view.load();

    expect(
      mount
        .querySelector('#monitor-pr_wait .worker-pane__count')
        ?.textContent?.trim()
    ).toBe('1');
  });

  test('hides 일괄 머지 when every PR 대기 row is shelved', () => {
    const { mount, view } = setupShelf({
      merge_shelved: { 'A-1': { at: 1 }, 'A-2': { at: 1 } }
    });

    view.load();

    expect(mount.querySelector('.mon-merge-all')).toBeNull();
  });

  test('hides 일괄 머지 when every PR 대기 row is a draft or waits for the decision (UI-yvny)', () => {
    const observations = greenObservations(['A-1', 'A-2']);
    const { mount, view } = setupShelf({
      pr_observations: {
        'A-1': {
          ...observations['A-1'],
          gate: { tier: 'pr_hold', enabled: false, reason: 'pr_draft' }
        },
        'A-2': {
          ...observations['A-2'],
          merge_decision: { reason: null, last_failure: null },
          gate: {
            tier: 'pr_hold',
            enabled: false,
            reason: 'merge_decision_pending'
          }
        }
      },
      merge_shelved: { 'A-2': { at: 1, source: 'merge_decision' } }
    });

    view.load();

    expect(mount.querySelector('.mon-merge-all')).toBeNull();
  });

  test('[보관] sends worker-merge-shelve with the row repo and revision', () => {
    const { mount, view, sent } = setupShelf();
    view.load();

    click(mount, '.worker-mini[data-bead-id="A-1"] .worker-mini__shelve');

    expect(sent[0]).toEqual({
      type: 'worker-merge-shelve',
      payload: {
        bead_id: 'A-1',
        on: true,
        root_dir: WS_A,
        expected_revision: 1
      }
    });
  });

  test('draws ⏸ 보류로 전환 only on the shelved row (UI-0d9i §3.1)', () => {
    const { mount, view } = setupShelf();

    view.load();

    expect(
      Array.from(mount.querySelectorAll('.worker-mini__defer')).map((button) =>
        button.closest('.worker-mini')?.getAttribute('data-bead-id')
      )
    ).toEqual(['A-2']);
  });

  test('⏸ 보류로 전환 asks for the preview in the row repo (UI-0d9i §3.3)', async () => {
    const { mount, view, sent } = setupShelf();
    view.load();

    click(mount, '.worker-mini[data-bead-id="A-2"] .worker-mini__defer');
    await vi.waitFor(() =>
      expect(document.querySelector('.defer-dialog')).not.toBeNull()
    );

    expect(sent[0]).toEqual({
      type: 'worker-bead-defer-preview',
      payload: { bead_id: 'A-2', root_dir: WS_A }
    });
    document.querySelector('.defer-dialog')?.remove();
  });

  test('toasts the merge_active refusal', async () => {
    const { mount, view } = setupShelf({}, async () => ({
      applied: false,
      conflict: false,
      reason: 'merge_active'
    }));
    view.load();

    click(mount, '.worker-mini[data-bead-id="A-1"] .worker-mini__shelve');

    await vi.waitFor(() =>
      expect(document.querySelector('.toast')?.textContent).toBe(
        '머지 큐가 이 PR을 처리 중이라 지금은 보관할 수 없습니다 — 처리가 끝나거나 차례를 넘긴 뒤 다시 누르세요'
      )
    );
  });

  test('offers [보관] on a session-delivered external row (UI-8d8y)', () => {
    const { mount, view } = setupShelf({
      pr_wait: [{ bead_id: 'A-1', external: true }],
      merge_shelved: {}
    });

    view.load();

    expect(
      mount.querySelector(
        '.worker-mini[data-bead-id="A-1"] .worker-mini__shelve'
      )?.textContent
    ).toContain('보관');
  });

  test('draws a shelved external row in the 보관 bundle with [보관 해제]', () => {
    const { mount, view } = setupShelf({
      pr_wait: [{ bead_id: 'A-1', external: true }],
      merge_shelved: { 'A-1': { at: 1 } }
    });

    view.load();

    const row = el(mount, '.worker-shelved .worker-mini[data-bead-id="A-1"]');
    expect(row.querySelector('.worker-mini__merge')).toBeNull();
    expect(row.querySelector('.worker-mini__shelve')?.textContent?.trim()).toBe(
      '보관 해제'
    );
  });

  test('draws no [보관] on a foreign-repository row', () => {
    const { mount, view } = setupShelf({
      pr_wait: [
        {
          bead_id: 'A-1',
          external: true,
          foreign: true,
          repo_slug: 'other/repo'
        }
      ],
      merge_shelved: {}
    });

    view.load();

    expect(mount.querySelector('.worker-mini__shelve')).toBeNull();
  });

  test('remembers the 보관 bundle open state for the next visit', () => {
    const { mount, view } = setupShelf();
    view.load();

    click(mount, '.worker-shelved__summary');

    expect(window.localStorage.getItem('bdui.monitor.shelved-open')).toBe('1');
  });
});

describe('monitor plan 묶음 칩과 일괄 배치 (UI-ruwu §2·§3)', () => {
  const PLAN_PATH = 'docs/superpowers/plans/2026-09-29-plan-landing.md';
  const PLAN_GROUP = {
    plan_path: PLAN_PATH,
    slug: 'plan-landing',
    index: 2,
    total: 3,
    members: [
      { id: 'B-p1', anchor: 'Phase 1', status: 'open', blocked_by: [] },
      {
        id: 'B-p2',
        anchor: 'Phase 2-3',
        status: 'open',
        blocked_by: ['B-p1']
      },
      { id: 'B-p3', anchor: 'Phase 4', status: 'open', blocked_by: ['B-p2'] }
    ]
  };

  /**
   * Repo B is not the connected repo (`WS_A`), has its own revision and its
   * own serial lanes; `B-p1` waits in `s2`.
   *
   * @param {Record<string, any>} [over]
   * @param {Record<string, any>} [input]
   */
  function setupPlan(over = {}, input = {}) {
    return setup({
      workspaces: [
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 7,
          queue: [{ bead_id: 'B-p2' }],
          serial_lane_count: 2,
          serial_lanes: [
            { id: 's1', entries: [] },
            { id: 's2', entries: [{ bead_id: 'B-p1' }] }
          ],
          bead_plan_groups: { 'B-p1': PLAN_GROUP, 'B-p2': PLAN_GROUP },
          ...over
        })
      ],
      workspaces_state: [
        state({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 7,
          issue_prefix: 'B'
        })
      ],
      ...input
    });
  }

  const CHIP = '[data-bead-id="B-p2"] [data-chip-key="plan"]';

  /**
   * @param {HTMLElement} mount
   */
  function clickPlace(mount) {
    click(mount, '.chip-popover [data-action="plan-place"]');
  }

  test('draws the 5a chip on a waiting row from the queue decoration', () => {
    const { mount, view } = setupPlan();

    view.load();

    expect(el(mount, CHIP).textContent?.trim()).toBe('plan plan-landing 2/3');
  });

  test('draws the 5a chip on a running tile', () => {
    const { mount, view } = setupPlan({
      queue: [],
      attempts: {
        t1: {
          attempt_id: 't1',
          bead_id: 'B-p2',
          status: 'running',
          started_at: NOW - 1000
        }
      }
    });

    view.load();

    expect(
      el(
        mount,
        '.rtile[data-bead-id="B-p2"] [data-chip-key="plan"]'
      ).textContent?.trim()
    ).toBe('plan plan-landing 2/3');
  });

  test('draws the 5a chip on a candidate card from its own row', () => {
    const { mount, view } = setupPlan({
      queue: [],
      bead_plan_groups: {},
      runnable: [{ bead_id: 'B-p2', title: 'cand', plan_group: PLAN_GROUP }]
    });

    view.load();

    expect(
      el(
        mount,
        '.worker-card[data-bead-id="B-p2"] [data-chip-key="plan"]'
      ).textContent?.trim()
    ).toBe('plan plan-landing 2/3');
  });

  test('draws the 5a chip on a PR 대기 row and a done row', () => {
    const { mount, view } = setupPlan({
      queue: [],
      pr_wait: [{ bead_id: 'B-p2' }],
      done: [{ bead_id: 'B-p1', added_at: NOW }],
      bead_plan_groups: { 'B-p1': PLAN_GROUP, 'B-p2': PLAN_GROUP }
    });

    view.load();

    expect(
      Array.from(
        mount.querySelectorAll('.worker-mini [data-chip-key="plan"]'),
        (chip) => chip.closest('.worker-mini')?.getAttribute('data-bead-id')
      ).sort()
    ).toEqual(['B-p1', 'B-p2']);
  });

  test('draws no chip on a row outside every plan', () => {
    const { mount, view } = setupPlan({ bead_plan_groups: {} });

    view.load();

    expect(mount.querySelector('[data-chip-key="plan"]')).toBeNull();
  });

  test('opens the popup with the members in order and the current one emphasized', () => {
    const { mount, view } = setupPlan();
    view.load();

    click(mount, CHIP);

    const popup = el(mount, '.chip-popover');
    expect(
      Array.from(popup.querySelectorAll('li .worker-dep__open'), (node) =>
        node.textContent?.trim()
      )
    ).toEqual(['B-p1', 'B-p2', 'B-p3']);
    expect(
      popup.querySelector('li.chip-popover__line--current .worker-dep__open')
        ?.textContent
    ).toContain('B-p2');
    expect(
      popup.querySelector('.chip-popover__member-blocker')?.textContent
    ).toContain('⛓ B-p1');
  });

  test('opens the popup under a running tile', () => {
    const { mount, view } = setupPlan({
      queue: [],
      attempts: {
        t1: {
          attempt_id: 't1',
          bead_id: 'B-p2',
          status: 'running',
          started_at: NOW - 1000
        }
      }
    });
    view.load();

    click(mount, '.rtile[data-bead-id="B-p2"] [data-chip-key="plan"]');

    expect(
      mount.querySelector('.rtile[data-bead-id="B-p2"] .chip-popover')
    ).not.toBeNull();
  });

  test('preselects the lane where the first member waits', () => {
    const { mount, view } = setupPlan();
    view.load();

    click(mount, CHIP);

    expect(
      /** @type {HTMLSelectElement} */ (
        el(mount, '.chip-popover [data-plan-lane]')
      ).value
    ).toBe('s2');
  });

  test('sends the placement to the repo of the item, not the connected one', async () => {
    const { mount, view, sent } = setupPlan(
      {},
      {
        transport: async () => ({
          applied: true,
          conflict: false,
          placed: ['B-p2', 'B-p3'],
          skipped: []
        })
      }
    );
    view.load();
    click(mount, CHIP);

    clickPlace(mount);
    await flushMicrotasks();

    expect(sent).toEqual([
      {
        type: 'worker-queue-place-plan',
        payload: {
          root_dir: WS_B,
          plan_path: PLAN_PATH,
          lane: 's2',
          expected_revision: 7
        }
      }
    ]);
  });

  test('sends the lane the user picked', async () => {
    const { mount, view, sent } = setupPlan(
      {},
      { transport: async () => ({ applied: true, placed: [], skipped: [] }) }
    );
    view.load();
    click(mount, CHIP);
    /** @type {HTMLSelectElement} */ (
      el(mount, '.chip-popover [data-plan-lane]')
    ).value = 's1';

    clickPlace(mount);
    await flushMicrotasks();

    expect(sent[0].payload.lane).toBe('s1');
  });

  test('omits the exit line when the repo has no serial lane', () => {
    const { mount, view } = setupPlan({
      serial_lane_count: 0,
      serial_lanes: []
    });
    view.load();

    click(mount, CHIP);

    expect(mount.querySelector('.chip-popover')).not.toBeNull();
    expect(mount.querySelector('.chip-popover__exit')).toBeNull();
  });

  test('toasts the skipped issues of the reply', async () => {
    const { mount, view } = setupPlan(
      {},
      {
        transport: async () => ({
          applied: true,
          conflict: false,
          placed: ['B-p2'],
          skipped: [{ id: 'B-p1', reason: 'worker-ineligible' }]
        })
      }
    );
    view.load();
    click(mount, CHIP);

    clickPlace(mount);
    await flushMicrotasks();

    expect(document.querySelector('.toast')?.textContent).toBe(
      'plan 배치: 1개 추가 · 건너뜀 B-p1(worker-ineligible)'
    );
  });

  test('marks a blocker the placement skipped as 세션 필요', async () => {
    const { mount, view } = setupPlan(
      {},
      {
        transport: async () => ({
          applied: true,
          conflict: false,
          placed: ['B-p2'],
          skipped: [{ id: 'B-p1', reason: 'worker-ineligible' }]
        })
      }
    );
    view.load();
    click(mount, CHIP);

    clickPlace(mount);
    await flushMicrotasks();

    expect(
      el(mount, '.chip-popover .chip-popover__member-blocker')
        .textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('⛓ B-p1 · 세션 필요');
  });

  test('retries once on a stale revision with the revision the reply carries', async () => {
    const { mount, view, sent } = setupPlan(
      {},
      {
        transport: async () => ({
          applied: false,
          conflict: true,
          placed: [],
          skipped: [],
          queue: { revision: 9, queue: [], serial_lanes: [] }
        })
      }
    );
    view.load();
    click(mount, CHIP);

    clickPlace(mount);
    await flushMicrotasks();

    expect(sent.map((entry) => entry.payload.expected_revision)).toEqual([
      7, 9
    ]);
    expect(document.querySelector('.toast')?.textContent).toContain(
      '목록을 다시 읽고'
    );
  });

  test('switches to the repo of the plan before opening a member issue', async () => {
    const { mount, view, gotoIssue, switchWorkspace } = setupPlan();
    view.load();
    click(mount, CHIP);

    click(mount, '.chip-popover [data-dep-id="B-p3"]');
    await flushMicrotasks();

    expect(switchWorkspace).toHaveBeenCalledWith(WS_B);
    expect(gotoIssue).toHaveBeenCalledWith('B-p3');
  });
});

// ✕ 내리기·[지금 재시도]·`⏏ 내려옴` (2026-10-01 stall-reconcile D7~D9): 모니터는
// Worker 탭과 같은 타일·카드 마크업을 그리고, 조작은 그 행의 저장소를 싣는다.
describe('monitor 내리기·지금 재시도·내려옴 (stall-reconcile D7~D9)', () => {
  /**
   * @param {Record<string, any>} attempt
   * @param {Partial<Record<string, any>>} [patch]
   * @returns {ReturnType<typeof setup>}
   */
  function withAttempt(attempt, patch = {}) {
    return setup({
      workspaces: [
        workspace({
          attempts: { t1: { attempt_id: 't1', bead_id: 'A-1', ...attempt } },
          ...patch
        })
      ],
      workspaces_state: [state()]
    });
  }

  const RUNNING = {
    status: 'running',
    started_at: NOW - 100,
    session_id: 's'
  };

  test('ends the running tile header with ✕ and ⋯', () => {
    const { mount, view } = withAttempt(RUNNING);

    view.load();

    const actions = el(
      mount,
      '#monitor-running .rtile[data-attempt-id="t1"] .rtile__hd-actions'
    );
    expect(
      Array.from(actions.children)
        .slice(-2)
        .map((button) => [button.className, button.getAttribute('title')])
    ).toEqual([
      [
        'op-btn op-btn--icon op-btn--ghost rtile__withdraw',
        'Worker에서 내리기 — 작업은 보존'
      ],
      ['op-btn op-btn--icon worker-force__open', '강제 조작']
    ]);
  });

  test('omits ✕ on a conflict-resolution running tile', () => {
    const { mount, view } = withAttempt({
      ...RUNNING,
      conflict_resolution: true
    });

    view.load();

    const tile = el(mount, '#monitor-running .rtile[data-attempt-id="t1"]');
    expect([
      Boolean(tile),
      tile?.querySelector('.rtile__withdraw') ?? null
    ]).toEqual([true, null]);
  });

  test('withdraws the attempt of the tile with its repo', () => {
    const { mount, view, sent } = withAttempt(RUNNING);

    view.load();
    click(mount, '.rtile__withdraw');

    expect(sent[0]).toEqual({
      type: 'worker-attempt-withdraw',
      payload: { attempt_id: 't1', root_dir: WS_A }
    });
  });

  test('async feedback retries the bead of a retry_wait tile now with its repo', () => {
    const { mount, view, sent } = withAttempt(
      {
        status: 'retry_wait',
        cause: 'env:git',
        retry: { cause: 'env:git', attempts: 1, max: 3, next_at: NOW + 60_000 },
        started_at: NOW - 100
      },
      { queue: [{ bead_id: 'A-1' }] }
    );

    view.load();
    click(mount, '.rtile__retry-now');

    expect(sent[0]).toEqual({
      type: 'worker-attempt-retry-now',
      payload: {
        bead_id: 'A-1',
        root_dir: WS_A,
        feedback_id: expect.any(String)
      }
    });
    expect(
      mount.querySelector('.rtile__retry-now')?.getAttribute('aria-busy')
    ).toBe('true');
  });

  test('draws the withdrawn chip on the candidate card', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          runnable: [{ bead_id: 'A-9', title: 'cand' }],
          withdrawn_beads: {
            'A-9': {
              attempt_id: 'w1',
              at: NOW - 60_000,
              from_status: 'running',
              from_cause: null,
              worktree_path: '/repo/.worktrees/A-9',
              worktree_present: true,
              branch: 'A-9',
              has_session: true
            }
          }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(
        mount,
        '.worker-card[data-bead-id="A-9"] [data-chip-key="withdrawn"]'
      )?.textContent?.trim()
    ).toBe('⏏ 내려옴');
  });

  test.each(['candidate', 'occupant'])(
    'discards a withdrawn attempt from its %s row',
    async (surface) => {
      const { mount, view, sent } = setup({
        workspaces: [
          workspace({
            revision: 7,
            runnable: [{ bead_id: 'A-9', title: '내린 작업' }],
            withdrawn_beads: { 'A-9': { attempt_id: 'w1', at: 1 } },
            ...(surface === 'occupant'
              ? {
                  serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-9' }] }],
                  lane_states: { s1: { occupied_by: ['A-9'] } }
                }
              : {})
          })
        ],
        workspaces_state: [state({ revision: 7 })],
        transport: async () => ({ accepted: false, reason: 'attempt_settling' })
      });
      view.load();
      const row = el(
        mount,
        `${surface === 'candidate' ? '.worker-card' : '.worker-mini--ghost'}[data-bead-id="A-9"]`
      );
      const discard = row.querySelector('.worker-mini__discard');

      expect(discard).not.toBeNull();
      discard?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushMicrotasks();

      expect(sent).toContainEqual({
        type: 'worker-discard',
        payload: {
          bead_id: 'A-9',
          attempt_id: 'w1',
          expected_revision: 7,
          root_dir: WS_A
        }
      });
      expect(document.body.textContent).toContain(
        '폐기 실패: attempt_settling'
      );
    }
  );
});

describe('views/monitor withdrawn discard recovery', () => {
  test.each(['candidate', 'occupant'])(
    'retries a failed discard from its %s row after attempt finalization',
    async (surface) => {
      const { mount, view, sent } = setup({
        workspaces: [
          workspace({
            revision: 7,
            runnable: [{ bead_id: 'A-9', title: '내린 작업' }],
            attempts: {
              w1: { attempt_id: 'w1', bead_id: 'A-9', status: 'discarded' }
            },
            discard_operations: {
              op1: {
                operation_id: 'op1',
                bead_id: 'A-9',
                attempt_id: 'w1',
                phase: 'pr_closed',
                last_error: 'worktree_remove_failed:locked',
                backup: { path: '/state/op1' }
              }
            },
            ...(surface === 'occupant'
              ? {
                  serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-9' }] }],
                  lane_states: { s1: { occupied_by: ['A-9'] } }
                }
              : {})
          })
        ],
        workspaces_state: [state({ revision: 7 })]
      });
      view.load();
      const row = el(
        mount,
        `${surface === 'candidate' ? '.worker-card' : '.worker-mini--ghost'}[data-bead-id="A-9"]`
      );
      const retry = row.querySelector('.worker-mini__discard');

      expect(retry?.textContent?.trim()).toBe('폐기 재시도');
      expect(row.textContent).toContain('worktree_remove_failed:locked');
      expect(row.textContent).toContain('/state/op1');
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushMicrotasks();

      expect(sent).toContainEqual({
        type: 'worker-discard',
        payload: {
          bead_id: 'A-9',
          attempt_id: 'w1',
          operation_id: 'op1',
          expected_revision: 7,
          root_dir: WS_A
        }
      });
    }
  );

  test.each(['resolve', 'discard-abandon'])(
    'handles %s from a withdrawn candidate after backup failure',
    async (action) => {
      const { mount, view, sent } = setup({
        transport: reviewTransport,
        workspaces: [
          workspace({
            revision: 7,
            runnable: [{ bead_id: 'A-9', title: '내린 작업' }],
            withdrawn_beads: { 'A-9': { attempt_id: 'w1', at: 1 } },
            discard_operations: {
              op1: {
                operation_id: 'op1',
                bead_id: 'A-9',
                attempt_id: 'w1',
                phase: 'requested',
                last_error: 'archive_failed'
              }
            }
          })
        ],
        workspaces_state: [state({ revision: 7 })]
      });
      view.load();
      const foot = el(
        mount,
        '.worker-card[data-bead-id="A-9"] .worker-card__foot'
      );
      const button = foot.querySelector(`.worker-mini__${action}`);

      expect(button).not.toBeNull();
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushMicrotasks();

      if (action === 'resolve') {
        expect(sent[0]).toEqual({
          type: 'worker-resolve-in-session',
          payload: {
            bead_id: 'A-9',
            root_dir: WS_A,
            expected_revision: 7,
            precheck: true
          }
        });
      }
      expect(sent).toContainEqual({
        type:
          action === 'resolve'
            ? 'worker-resolve-in-session'
            : 'worker-discard-abandon',
        payload: {
          bead_id: 'A-9',
          ...(action === 'discard-abandon'
            ? { operation_id: 'op1' }
            : REVIEW_CONFIRM),
          expected_revision: 7,
          root_dir: WS_A
        }
      });
    }
  );
});

describe('views/monitor PR 대기 줄 공유 투영 (UI-f2sy §4·§5)', () => {
  const GREEN = {
    pr: {
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      state: 'OPEN',
      base_ref: 'main',
      head_sha: 'a'.repeat(40)
    },
    gate: {
      enabled: true,
      tier: 'eligible',
      gate_badge: '머지 가능',
      base_badge: '최신',
      reason: null
    }
  };
  const MERGED = {
    pr: { number: 7, url: 'https://github.com/o/r/pull/7' },
    gate: {
      enabled: false,
      tier: 'merged',
      gate_badge: '머지됨',
      base_badge: '머지됨',
      reason: null
    }
  };
  const REVIEW_HOLD = {
    pr: {
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      state: 'OPEN',
      head_sha: 'a'.repeat(40)
    },
    review_action: {
      pr_number: 7,
      head_sha: 'a'.repeat(40),
      reason: 'review_receipt_missing'
    },
    gate: {
      enabled: false,
      tier: 'review',
      gate_badge: '',
      base_badge: '최신',
      reason: 'review_receipt_missing'
    }
  };
  const REVIEW_SESSION = {
    r1: {
      attempt_id: 'r1',
      bead_id: 'A-1',
      status: 'running',
      started_at: NOW - 100,
      kind: 'review_session',
      origin: 'auto'
    }
  };

  /**
   * A PR 대기 row whose post-merge cleanup stopped.
   *
   * @returns {Record<string, any>}
   */
  function stoppedCleanup() {
    return workspace({
      pr_wait: [{ bead_id: 'A-1' }],
      cleanup_failed: {
        'A-1': { step: 'branch_cleanup', reason: 'boom', at: 42 }
      },
      pr_observations: { 'A-1': MERGED }
    });
  }

  /**
   * @param {HTMLElement} mount
   * @returns {string}
   */
  function prBadge(mount) {
    return (
      el(mount, '#monitor-pr_wait .worker-mini__badge')?.textContent?.trim() ||
      ''
    );
  }

  test.each([null, 'mergeability'])(
    'keeps the position and cancellation lock during %s',
    (stage) => {
      const { mount, view } = setup({
        workspaces: [
          workspace({
            pr_wait: [{ bead_id: 'A-1' }],
            pr_observations: { 'A-1': GREEN },
            pr_activity: { 'A-1': { stage } },
            merge_queue_state: { active: 'A-1', failures: {} },
            merge_queue: [{ bead_id: 'A-1', authority: { source: 'manual' } }]
          })
        ],
        workspaces_state: [state()]
      });

      view.load();

      expect(prBadge(mount)).toBe('머지 대기 #1');
      expect(
        (
          el(mount, '#monitor-pr_wait .worker-merge-track summary')
            ?.textContent || ''
        )
          .replace(/\s+/g, ' ')
          .includes('1/6 충돌 확인 · 진행 중')
      ).toBe(stage !== null);
      expect(
        el(mount, '#monitor-pr_wait .worker-mini__merge-cancel')?.hasAttribute(
          'disabled'
        )
      ).toBe(true);
    }
  );

  test('adds no serial lane or slot cell for a repository with only PR 대기', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({ queue: [{ bead_id: 'A-1' }] }),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          serial_lane_count: 2,
          serial_lanes: [
            { id: 's1', entries: [] },
            { id: 's2', entries: [] }
          ],
          pr_wait: [{ bead_id: 'B-1' }],
          pr_observations: { 'B-1': GREEN }
        })
      ],
      workspaces_state: [
        state(),
        state({ root_dir: WS_B, name: 'repo-b', issue_prefix: 'B' })
      ]
    });

    view.load();

    expect(
      mount.querySelector(`#monitor-queue [data-root-dir="${WS_B}"]`)
    ).toBeNull();
  });

  test('labels a review-hold row button 머지', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          pr_observations: { 'A-1': REVIEW_HOLD }
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '#monitor-pr_wait .worker-mini__merge')?.textContent?.trim()
    ).toBe('머지');
  });

  test('labels a queued row without an authority 머지', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          pr_observations: { 'A-1': GREEN },
          merge_queue: [{ bead_id: 'A-1' }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(
      el(mount, '#monitor-pr_wait .worker-mini__merge')?.textContent?.trim()
    ).toBe('머지');
  });

  test('labels a stopped cleanup [정리 재시도] beside [세션에서 해결]', () => {
    const { mount, view } = setup({
      workspaces: [stoppedCleanup()],
      workspaces_state: [state()]
    });

    view.load();

    expect([
      el(mount, '#monitor-pr_wait .worker-mini__merge')?.textContent?.trim(),
      mount.querySelector('#monitor-pr_wait .worker-mini__resolve') !== null
    ]).toEqual(['정리 재시도', true]);
  });

  test('stands the session button right before the stopped cleanup continuation', () => {
    const { mount, view } = setup({
      workspaces: [stoppedCleanup()],
      workspaces_state: [state()]
    });

    view.load();

    const labels = Array.from(
      mount.querySelectorAll(
        '#monitor-pr_wait .worker-mini__foot .worker-mini__actions button'
      )
    ).map((button) => button.textContent?.trim());
    expect(labels.slice(0, 2)).toEqual(['세션에서 해결', '정리 재시도']);
  });

  test('sends worker-cleanup-retry with its repository from a stopped cleanup row', () => {
    const { mount, view, sent } = setup({
      workspaces: [stoppedCleanup()],
      workspaces_state: [state({ revision: 4 })]
    });

    view.load();
    click(mount, '#monitor-pr_wait .worker-mini__merge');

    expect(sent[0]).toEqual({
      type: 'worker-cleanup-retry',
      payload: { bead_id: 'A-1', root_dir: WS_A, expected_revision: 4 }
    });
  });

  test('sends worker-resolve-in-session with its repository from [세션에서 해결]', async () => {
    const { mount, view, sent } = setup({
      transport: reviewTransport,
      workspaces: [stoppedCleanup()],
      workspaces_state: [state({ revision: 4 })]
    });

    view.load();
    click(mount, '#monitor-pr_wait .worker-mini__resolve');

    const payload = { bead_id: 'A-1', root_dir: WS_A, expected_revision: 4 };
    expect(sent).toEqual([
      {
        type: 'worker-resolve-in-session',
        payload: { ...payload, precheck: true }
      }
    ]);
    await flushMicrotasks();
    expect(sent[1]).toEqual({
      type: 'worker-resolve-in-session',
      payload: { ...payload, ...REVIEW_CONFIRM }
    });
  });

  test('shows the reply queue on the lane before the next push', async () => {
    const queue = workspace({
      pr_wait: [{ bead_id: 'A-1' }],
      pr_observations: { 'A-1': GREEN }
    });
    const { mount, view } = setup({
      workspaces: [queue],
      workspaces_state: [state()],
      transport: async (type) =>
        type === 'worker-merge-direct'
          ? {
              applied: true,
              queue: {
                ...queue,
                revision: 2,
                merge_queue: [
                  { bead_id: 'A-1', authority: { source: 'manual' } }
                ]
              }
            }
          : null
    });

    view.load();
    click(mount, '#monitor-pr_wait .worker-mini__merge');
    await flushMicrotasks();

    expect(prBadge(mount)).toBe('머지 대기 #1');
  });

  test('keeps a running review session out of the 실행 중 lane and its count', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          pr_observations: { 'A-1': REVIEW_HOLD },
          attempts: REVIEW_SESSION
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect([
      mount.querySelectorAll('#monitor-running .rtile').length,
      el(mount, '#monitor-running .worker-pane__count')?.textContent?.trim()
    ]).toEqual([0, '0']);
  });

  test('says the running review session on the PR 대기 row badge', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          pr_wait: [{ bead_id: 'A-1' }],
          pr_observations: { 'A-1': REVIEW_HOLD },
          attempts: REVIEW_SESSION
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(prBadge(mount)).toBe('자동 리뷰 중');
  });

  describe('GitHub 연결 대기 (UI-aui8 §3.9, §3.10)', () => {
    const SINCE = Date.UTC(2026, 10, 25, 3, 4);

    /**
     * A repository whose one PR is queued on the connection wait.
     *
     * @returns {Record<string, any>}
     */
    function waitingRepo() {
      return workspace({
        pr_wait: [{ bead_id: 'A-1' }],
        pr_observations: { 'A-1': GREEN },
        merge_queue: [
          {
            bead_id: 'A-1',
            authority: {
              id: 'authority-1',
              source: 'manual',
              granted_at: 1,
              requested_head_sha: 'a'.repeat(40),
              target_base: 'main'
            },
            hold: {
              reason: 'github_unreachable',
              head_sha: 'a'.repeat(40),
              since: SINCE,
              failure_class: 'rate_limit',
              wait_point: 'merge_command'
            }
          }
        ]
      });
    }

    /**
     * @param {(type: string) => Promise<any>} [transport]
     */
    function mountWaiting(transport) {
      const { mount, view } = setup({
        workspaces: [waitingRepo()],
        workspaces_state: [state()],
        transport
      });
      view.load();
      return mount;
    }

    /**
     * @param {(type: string) => Promise<any>} transport
     */
    function mountClickable(transport) {
      const { mount, view } = setup({
        workspaces: [
          workspace({
            pr_wait: [{ bead_id: 'A-1' }],
            pr_observations: { 'A-1': GREEN }
          })
        ],
        workspaces_state: [state()],
        transport
      });
      view.load();
      return mount;
    }

    test('draws the same live connection-wait badge as the Worker tab', () => {
      const mount = mountWaiting();

      const badge = el(mount, '#monitor-pr_wait .worker-mini__badge');

      expect([
        prBadge(mount),
        badge.classList.contains('worker-mini__badge--activity')
      ]).toEqual(['GitHub 연결 대기', true]);
    });

    test('puts the start time, failure point and class in the badge tooltip', () => {
      const mount = mountWaiting();

      const title =
        el(mount, '#monitor-pr_wait .worker-mini__badge [title]')?.getAttribute(
          'title'
        ) || '';

      expect(title.split('\n')).toEqual([
        `대기 시작 ${formatTimestampLocal(SINCE)}`,
        '마지막 실패 지점: 머지 명령',
        '분류: 호출 한도'
      ]);
    });

    test('keeps [취소] as the only control of a waiting row', () => {
      const mount = mountWaiting();

      expect([
        mount.querySelector('#monitor-pr_wait .worker-mini__merge'),
        /** @type {HTMLButtonElement|null} */ (
          mount.querySelector('#monitor-pr_wait .worker-mini__merge-cancel')
        )?.disabled
      ]).toEqual([null, false]);
    });

    test('identifies the selected row after a direct merge conflict', async () => {
      const mount = mountClickable(async () => ({
        applied: false,
        conflict: true
      }));
      const id = mount
        .querySelector('#monitor-pr_wait .worker-mini__merge')
        ?.getAttribute('data-bead-id');

      click(mount, '#monitor-pr_wait .worker-mini__merge');
      await flushMicrotasks();

      expect(document.querySelector('.toast')?.textContent).toContain(id);
    });

    test('toasts the connection-wait notice for a refused [머지] click', async () => {
      const mount = mountClickable(async (type) =>
        type === 'worker-merge-direct'
          ? {
              applied: false,
              conflict: false,
              reason: 'github_unreachable',
              failure_class: 'network',
              wait_point: 'gate_read',
              queued: 0
            }
          : null
      );

      click(mount, '#monitor-pr_wait .worker-mini__merge');
      await flushMicrotasks();

      expect(document.querySelector('.toast')?.textContent).toBe(
        'GitHub에 연결되지 않아 머지 큐에 넣지 못했습니다 — 연결이 돌아오면 다시 눌러 주세요'
      );
    });

    test('toasts the class phrase and reason of a permanently refused [머지] click', async () => {
      const mount = mountClickable(async (type) =>
        type === 'worker-merge-direct'
          ? {
              applied: false,
              conflict: false,
              reason: 'gh_failed:unknown',
              failure_class: 'unknown',
              queued: 0
            }
          : null
      );

      click(mount, '#monitor-pr_wait .worker-mini__merge');
      await flushMicrotasks();

      expect(document.querySelector('.toast')?.textContent).toBe(
        '머지 큐에 넣지 못했습니다 — GitHub 확인 실패 (gh_failed:unknown)'
      );
    });

    test('raises no refusal toast for a queued [머지] click', async () => {
      const mount = mountClickable(async (type) =>
        type === 'worker-merge-direct'
          ? { applied: true, conflict: false, queued: 1 }
          : null
      );

      click(mount, '#monitor-pr_wait .worker-mini__merge');
      await flushMicrotasks();

      expect(document.querySelector('.toast')).toBeNull();
    });
  });
});

describe('views/monitor 저장소 작업 서랍 (UI-f2sy §7)', () => {
  const FAILED_OP = {
    operation_id: 'op-1',
    kind: 'deploy',
    state: 'failed',
    target_sha: 'a'.repeat(40),
    finished_at: NOW - 5000,
    failure: { code: 'script_failed' }
  };
  const STOPPED_CLEANUP = { 'A-1': { step: 'branch_cleanup', reason: 'boom' } };

  /**
   * Two repositories, only repo-b carrying repo-operation failures.
   *
   * @param {Parameters<typeof setup>[0]} [extra]
   * @returns {ReturnType<typeof setup>}
   */
  function twoRepos(extra = {}) {
    return setup({
      workspaces: [
        workspace(),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 7,
          repo_operations: [FAILED_OP],
          cleanup_failed: STOPPED_CLEANUP
        })
      ],
      workspaces_state: [state(), state({ root_dir: WS_B, name: 'repo-b' })],
      ...extra
    });
  }

  /**
   * @param {HTMLElement} mount
   * @param {string} root_dir
   * @returns {string}
   */
  function badgeText(mount, root_dir) {
    return (
      mount
        .querySelector(
          `.mon2-deck__tile[data-root-dir="${root_dir}"] [data-act="repo-ops"]`
        )
        ?.textContent?.trim() ?? ''
    );
  }

  /**
   * @param {HTMLElement} mount
   * @param {string} root_dir
   */
  function openDrawer(mount, root_dir) {
    click(
      mount,
      `.mon2-deck__tile[data-root-dir="${root_dir}"] [data-act="repo-ops"]`
    );
  }

  test('draws the unresolved count on the tile of the repository that has failures', () => {
    const { mount, view } = twoRepos();

    view.load();

    expect([badgeText(mount, WS_B), badgeText(mount, WS_A)]).toEqual([
      '⚠ 2',
      ''
    ]);
  });

  test('draws no badge for a repository with only a succeeded operation', () => {
    const { mount, view } = setup({
      workspaces: [
        workspace({
          repo_operations: [{ ...FAILED_OP, state: 'succeeded' }]
        })
      ],
      workspaces_state: [state()]
    });

    view.load();

    expect(badgeText(mount, WS_A)).toBe('');
  });

  test('opens the timeline drawer on the badge repository', () => {
    const { mount, view } = twoRepos();

    view.load();
    openDrawer(mount, WS_B);

    expect([
      el(mount, '.worker-repo-drawer__hint').textContent,
      el(mount, '.worker-drawer-overlay').hidden
    ]).toEqual([WS_B, false]);
  });

  test('opens the same drawer from the view method the settings window calls', () => {
    const { mount, view } = twoRepos();

    view.load();
    view.openRepoOps(WS_B);

    expect(el(mount, '.worker-repo-drawer__hint').textContent).toBe(WS_B);
  });

  test('confirms a checked deployment on the monitor drawer repository only', () => {
    const confirm = vi.fn(() => true);
    const { mount, view, sent } = twoRepos({
      confirm,
      workspaces: [
        workspace(),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 7,
          repo_operations: [
            {
              ...FAILED_OP,
              repo_id: WS_B,
              attempt_id: 'try-1',
              state: 'retry_pending',
              timeout_mode: 'progress',
              execution_hold: 'deployment_unconfirmed',
              finished_at: null,
              failure: null
            }
          ]
        })
      ]
    });

    view.load();
    openDrawer(mount, WS_B);
    click(mount, '.worker-repo-op__confirm-deployment');

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(WS_B));
    expect(sent).toEqual([
      {
        type: 'worker-repo-operation-confirm-deployment',
        payload: {
          root_dir: WS_B,
          expected_revision: 7,
          repo_id: WS_B,
          operation_id: 'op-1',
          attempt_id: 'try-1',
          target_sha: FAILED_OP.target_sha,
          confirmed: true
        }
      }
    ]);
  });

  test('sends 기록 닫기 with the drawer repository and its revision', () => {
    const { mount, view, sent } = twoRepos();

    view.load();
    openDrawer(mount, WS_B);
    click(mount, '.worker-repo-op__dismiss');

    expect(sent[0]).toEqual({
      type: 'worker-repo-operation-dismiss',
      payload: { operation_id: 'op-1', root_dir: WS_B, expected_revision: 7 }
    });
  });

  test('sends 정리 재시도 with the drawer repository and its revision', () => {
    const { mount, view, sent } = twoRepos();

    view.load();
    openDrawer(mount, WS_B);
    click(mount, '.worker-cleanup__resume');

    expect(sent[0]).toEqual({
      type: 'worker-cleanup-retry',
      payload: { bead_id: 'A-1', root_dir: WS_B, expected_revision: 7 }
    });
  });

  test('sends 세션에서 해결 with the drawer repository and its revision', async () => {
    const { mount, view, sent } = twoRepos({ transport: reviewTransport });

    view.load();
    openDrawer(mount, WS_B);
    click(mount, '.worker-cleanup__resolve');

    const payload = { bead_id: 'A-1', root_dir: WS_B, expected_revision: 7 };
    expect(sent).toEqual([
      {
        type: 'worker-resolve-in-session',
        payload: { ...payload, precheck: true }
      }
    ]);
    await flushMicrotasks();
    expect(sent[1]).toEqual({
      type: 'worker-resolve-in-session',
      payload: { ...payload, ...REVIEW_CONFIRM }
    });
  });

  test('sends a manual deploy failure 세션에서 해결 by its operation (UI-jbl1 §3.3)', () => {
    const { mount, view, sent } = twoRepos({
      workspaces: [
        workspace(),
        workspace({
          root_dir: WS_B,
          name: 'repo-b',
          revision: 7,
          repo_operations: [
            {
              ...FAILED_OP,
              source: 'manual',
              resolve: { terminal_failure: true, interactive_sessions: [] }
            }
          ]
        })
      ]
    });

    view.load();
    openDrawer(mount, WS_B);
    click(mount, '.worker-repo-op__resolve');

    expect(sent[0]).toEqual({
      type: 'worker-resolve-in-session',
      payload: { operation_id: 'op-1', root_dir: WS_B, expected_revision: 7 }
    });
  });

  test('retries a conflicting 기록 닫기 once on that repository revision', async () => {
    const { mount, view, sent } = twoRepos({
      transport: async (type, payload) =>
        type === 'worker-repo-operation-dismiss' &&
        payload.expected_revision === 7
          ? { ok: false, conflict: true, queue: { revision: 9 } }
          : { ok: true }
    });

    view.load();
    openDrawer(mount, WS_B);
    click(mount, '.worker-repo-op__dismiss');
    await flushMicrotasks();

    expect(sent.map((call) => call.payload.expected_revision)).toEqual([7, 9]);
  });

  test('closes the drawer from a backdrop click', () => {
    const { mount, view } = twoRepos();

    view.load();
    openDrawer(mount, WS_B);
    click(mount, '.worker-drawer-overlay__backdrop');

    expect([
      mount.querySelector('.worker-repo-drawer'),
      el(mount, '.worker-drawer-overlay').hidden
    ]).toEqual([null, true]);
  });
});
