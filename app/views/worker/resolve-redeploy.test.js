import { render } from 'lit-html';
import { expect, test } from 'vitest';
import { createWorkerQueueStore } from '../../data/worker-queue-store.js';
import { workerTimelineTemplate } from '../detail-panel/worker-timeline.js';
import { createMonitorView } from '../monitor/index.js';
import { createWorkerView } from './index.js';
import { buildLanes } from './lane-model.js';
import { miniRow, repoOpsStripModel } from './lanes.js';
import { prWaitRowsOf } from './pr-wait-row.js';
import {
  repoOpsTimelineTemplate,
  timelineEvents
} from './repo-ops-timeline.js';
import { conversationPayload } from './tile-resolve.js';

const sha = 'a'.repeat(40);
const base = {
  schema: 1,
  kind: 'deploy',
  repo_id: 'repo',
  target_base: 'main',
  target_sha: sha,
  subjects: [{ bead_id: 'A', merged_sha: sha }]
};
const retry = { ...base, state: 'running', attempt_id: 'two', retry_of: 'old' };
const queue = {
  root_dir: 'repo',
  revision: 4,
  pr_wait: [
    {
      bead_id: 'A',
      merge_sha: sha,
      cleanup_cursor: 'repo_operations',
      target_base: 'main'
    }
  ],
  pr_observations: { A: { gate: { tier: 'merged' } } },
  cleanup_failed: {
    A: {
      step: 'repo_operations',
      deploy_operation_id: 'old',
      reason: '{"old":"/tmp/log"}'
    }
  }
};

/** @param {any} snapshot */
function card(snapshot) {
  const model = buildLanes([snapshot], []);
  const group = model.groups_by_root.get('repo');
  const [row] = prWaitRowsOf({
    root_dir: 'repo',
    queue: snapshot,
    group: group || null,
    model,
    isPending: () => false,
    dependencyChipsOf: () => null
  });
  const host = document.createElement('div');
  render(miniRow(row), host);
  return {
    row,
    host,
    strip: repoOpsStripModel(group?.repo_operations, group?.cleanup_failures)
  };
}

test.each(['worker', 'monitor'])(
  'keeps a newer deployment across reversed responses in %s',
  async (tab) => {
    const initial = {
      ...queue,
      root_dir: '/repo',
      name: 'repo',
      revision: 1,
      queue: [{ bead_id: 'B' }, { bead_id: 'C' }],
      slots: 2,
      serial_lanes: [],
      attempts: {},
      done: [],
      runnable: [],
      cleanup_failed: {}
    };
    const mount = document.createElement('div');
    document.body.append(mount);
    const queueStore = createWorkerQueueStore();
    queueStore.setSnapshot({
      root_dir: '/repo',
      queue: /** @type {any} */ (initial)
    });
    /** @type {Array<(response:any)=>void>} */
    const replies = [];
    const options = {
      getWorkspacePath: () => '/repo',
      transport: (/** @type {string} */ type) =>
        type === 'worker-queue-remove'
          ? new Promise((resolve) => replies.push(resolve))
          : Promise.resolve({})
    };
    const view =
      tab === 'worker'
        ? createWorkerView(mount, { ...options, queueStore })
        : createMonitorView(mount, {
            ...options,
            gotoIssue: () => {},
            pipelineStore: /** @type {any} */ ({
              get: () => [initial],
              getWorkspacesState: () => [initial],
              subscribe: () => () => {}
            })
          });
    try {
      view.load();
      for (const button of Array.from(
        mount.querySelectorAll('.worker-mini__rowops-remove')
      )) {
        button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }
      expect(replies).toHaveLength(2);
      for (const revision of [3, 2]) {
        const operation = {
          ...retry,
          operation_id: 'retry',
          state: revision === 3 ? 'succeeded' : 'running',
          deployment: { subjects: base.subjects, retry: true }
        };
        replies[revision - 2]({
          applied: true,
          queue: { ...initial, revision, repo_operations: [operation] }
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      expect(mount.textContent).toContain('배포 완료');
      expect(mount.textContent).not.toContain('재배포 중');
    } finally {
      if ('clear' in view) {
        view.clear();
      } else {
        view.destroy();
      }
      mount.remove();
    }
  }
);

test('두 탭과 상세에서 같은 스레드를 열고 종료 후 이력으로 찾는다', () => {
  const discord_url = 'https://discord.com/channels/1/2';
  const record = {
    kind: 'resolve',
    bead_id: 'B',
    state: 'live',
    session_id: 'id',
    discord_state: 'ready',
    discord_url,
    shared_resolution: {
      kind: 'deploy',
      current: 'B',
      beads: ['A', 'B', 'C'],
      operations: ['old']
    }
  };

  const { host } = card({ ...queue, interactive_sessions: { b: record } });
  const history = document.createElement('div');
  render(
    workerTimelineTemplate({
      events: [
        {
          event_id: 'a',
          kind: 'interactive_session',
          summary: '배포',
          discord_url
        }
      ]
    }),
    history
  );

  expect(
    host.querySelectorAll('.worker-mini__head a.interactive-session-discord')
  ).toHaveLength(1);
  expect(host.textContent?.replace(/\s+/g, ' ')).toContain('관련 이슈 3개');
  expect(host.textContent).toContain('대기');
  expect(history.querySelector('a')?.getAttribute('href')).toBe(discord_url);
});

test('keeps focus and history for a legacy URL with unknown relay health', () => {
  const record = {
    kind: 'resolve',
    state: 'live',
    bead_id: 'A',
    session_id: 'a',
    discord_url: 'https://discord.com/channels/1/2'
  };

  const { row, host } = card({ ...queue, interactive_sessions: { a: record } });

  expect(row.resolve_action).toBe(true);
  expect(host.textContent).toContain('연결 확인 중');
  expect(host.textContent).toContain('Discord 기록 보기');
});

test('keeps window identity before the session id and through bridge recovery', () => {
  const first = {
    kind: 'resolve',
    bead_id: 'A',
    tmux_window: 'first',
    state: 'live',
    settled_at: null,
    session_id: 'id'
  };
  const second = {
    ...first,
    kind: 'inquiry',
    tmux_window: 'second',
    session_id: null
  };
  /** @param {any} other */
  function draw(other) {
    return card({
      ...queue,
      interactive_sessions: {
        first: {
          ...first,
          discord_url: 'https://discord.com/channels/1/2',
          discord_state: 'ready'
        },
        second: {
          ...other,
          discord_state: other.session_id ? 'ready' : 'pending'
        }
      }
    });
  }

  const { host, row } = draw(second);

  expect(
    host.querySelectorAll('.worker-mini__head .resolve-discord')
  ).toHaveLength(2);
  expect(host.querySelectorAll('a.interactive-session-discord')).toHaveLength(
    1
  );
  expect(host.textContent).toContain('Discord 연결 중');
  expect(row.resolve_action).toBe(true);
  expect(
    draw({
      ...second,
      session_id: 'late',
      discord_url: 'https://discord.com/channels/1/3'
    }).host.querySelectorAll('a.interactive-session-discord')
  ).toHaveLength(2);
  expect(
    draw({ ...second, state: 'exiting' }).host.querySelectorAll(
      '.resolve-discord'
    )
  ).toHaveLength(1);
});

test('pins a focus request to the unconnected window beside a healthy conversation', () => {
  const first = {
    kind: 'resolve',
    bead_id: 'A',
    state: 'live',
    discord_url: 'https://discord.com/channels/1/2',
    discord_state: 'ready'
  };
  const second = {
    ...first,
    kind: 'inquiry',
    launched_at: 3,
    discord_state: 'stopped'
  };

  const request = conversationPayload(
    { interactive_sessions: { first, second } },
    'A',
    { bead_id: 'A' }
  );

  expect(request).toEqual({
    bead_id: 'A',
    focus_only: 'inquiry',
    focus_started: 3
  });
});

test('keeps focus available when a stopped bridge has a readable thread', () => {
  const record = {
    kind: 'resolve',
    bead_id: 'A',
    state: 'live',
    settled_at: null,
    session_id: 'id'
  };

  const { host, row } = card({
    ...queue,
    interactive_sessions: {
      first: {
        ...record,
        discord_url: 'https://discord.com/channels/1/2',
        discord_state: 'stopped'
      }
    }
  });

  expect(row.resolve_action).toBe(true);
  expect(host.textContent).toContain('Discord 연결 실패');
  expect(
    host.querySelector('a.interactive-session-discord')?.textContent
  ).toContain('기록');
});

test.each([
  ['starting', null, '해소 세션 기동 중'],
  ['live', 'idle', '해소 세션 열림 · Claude · 대기 중'],
  ['live', 'question', '해소 세션 열림 · Claude · 사용자 답변 대기'],
  ['live', 'limit', '해소 세션 열림 · Claude · 사용 한도 대기'],
  ['exiting', null, '해소 세션 종료 중'],
  ['live', 'fix_wait', '수정 대기']
])(
  'reports only confirmed PR resolution activity (%s, %s)',
  (state, turn, expected) => {
    const session = {
      kind: 'resolve',
      provider: 'claude',
      state,
      closing: state === 'exiting',
      settled_at: null,
      turn_state: turn === 'fix_wait' ? 'idle' : turn,
      conversation: {
        early_diagnosis: true,
        result: turn === 'fix_wait' ? { kind: 'fix_wait' } : null
      }
    };
    const operation = {
      ...retry,
      operation_id: 'retry',
      execution_hold: 'deployment_unconfirmed',
      exit_code: 0,
      resolve: { interactive_sessions: [session] }
    };

    const { host } = card({
      ...queue,
      cleanup_failed: {},
      repo_operations: [operation]
    });

    expect(host.textContent).toContain(expected);
    expect(host.textContent).not.toMatch(/자동 해소|원인 확인 중/);
    if (state !== 'live') {
      expect(host.textContent).not.toContain('세션 열림');
    }
  }
);

test('stops PR deployment progress on exit while keeping cleanup locked', () => {
  const operation = {
    ...retry,
    operation_id: 'retry',
    exit_code: 0,
    deployment: { subjects: base.subjects, retry: true }
  };

  const { host, row } = card({
    ...queue,
    cleanup_failed: {},
    repo_operations: [operation]
  });

  expect(host.textContent).toContain('배포 결과 확인 중');
  expect(host.textContent).toContain(
    'Worker가 서비스에 반영됐는지 자동으로 확인하고 있습니다.'
  );
  expect(
    host.querySelector('.act-dot,[role=progressbar],.worker-mini--merging')
  ).toBeNull();
  expect(row.merge_action).toBe(false);
});

test('keeps an old exclusion off a new PR deployment for the same commit', () => {
  const operation = {
    ...retry,
    operation_id: 'retry',
    deployment: { subjects: base.subjects, retry: true }
  };
  const previous = {
    action: 'cancel',
    target: {
      root_dir: 'repo',
      operation_id: 'old',
      bead_id: 'A',
      merged_sha: sha
    }
  };

  const { host } = card({
    ...queue,
    cleanup_failed: {},
    repo_operations: [operation],
    deploy_cards: { old: previous }
  });

  expect(host.textContent).toContain('재배포 중');
  expect(host.querySelector('[data-deploy-action]')).toBeNull();
});

test.each([
  ['queued', '재배포 대기'],
  ['running', '재배포 중'],
  ['succeeded', '배포 완료'],
  ['failed', '배포 실패']
])('agrees on the current deploy in the row and strip (%s)', (state, label) => {
  const operation = {
    ...retry,
    state,
    operation_id: 'retry',
    deployment: {
      retry: true,
      subjects: base.subjects,
      evidence: ['{"old":"/tmp/log"}']
    }
  };
  const stopped = { ...queue.cleanup_failed.A, deploy_operation_id: 'retry' };
  const snapshot = {
    ...queue,
    repo_operations: [operation],
    cleanup_failed: state === 'failed' ? { A: stopped } : {}
  };

  const { host, row, strip } = card(snapshot);

  expect(row.merge_action).toBe(state === 'failed');
  expect(strip?.unresolved).toBe(state === 'failed' ? 1 : 0);
  expect(host.textContent).toContain(label);
  expect(host.innerHTML).not.toContain('/tmp/log');
});

test.each([true, false])(
  'keeps the stopped cleanup actionable after deployment success (covered=%s)',
  (covered) => {
    const operation = {
      ...retry,
      operation_id: 'success',
      state: 'succeeded',
      deployment: {
        subjects: base.subjects,
        retry: !covered,
        covered,
        evidence: ['previous output']
      }
    };
    const snapshot = {
      ...queue,
      repo_operations: [operation],
      cleanup_failed: {
        A: {
          step: 'repo_operations',
          deploy_operation_id: 'success',
          reason: ''
        }
      }
    };
    const group = buildLanes([snapshot], []).groups_by_root.get('repo');
    const events = timelineEvents(
      group?.repo_operations,
      group?.cleanup_failures
    );
    const drawer = document.createElement('div');

    const { row, host, strip } = card(snapshot);
    render(repoOpsTimelineTemplate({ events, repo: 'repo' }), drawer);

    expect(row).toMatchObject({
      merge_action: true,
      merge_enabled: true,
      merge_label: '정리 재시도',
      cleanup_stopped: null,
      alert: false
    });
    expect(strip?.unresolved).toBe(1);
    expect(drawer.querySelectorAll('.worker-cleanup__resume')).toHaveLength(1);
    expect(drawer.querySelectorAll('.worker-ev')).toHaveLength(1);
    expect(drawer.querySelector('details:not([open])')?.textContent).toContain(
      'previous output'
    );
    for (const element of [host, drawer]) {
      expect(element.textContent).toContain('배포 성공 · 정리 대기');
      expect(element.textContent).not.toMatch(/배포 실패|재배포/);
    }
  }
);

test('follows an advancing cleanup after the stopped entry clears', () => {
  const operation = {
    ...retry,
    operation_id: 'success',
    state: 'succeeded',
    deployment: { subjects: base.subjects, retry: true }
  };
  const snapshot = {
    ...queue,
    repo_operations: [operation],
    cleanup_failed: {},
    pr_activity: { A: { merge_progress: { step: 'branch_cleanup' } } }
  };

  const { row, strip } = card(snapshot);

  expect(row.merge_step).toMatchObject({ step: 'branch', active: true });
  expect(row.merge_action).toBe(false);
  expect(strip?.unresolved).toBe(0);
});

test('keeps a cleanup request in flight locked after the deployment succeeds', () => {
  const operation = {
    ...retry,
    operation_id: 'success',
    state: 'succeeded',
    deployment: { subjects: base.subjects, retry: true }
  };
  const snapshot = {
    ...queue,
    repo_operations: [operation],
    cleanup_failed: {
      A: { step: 'repo_operations', deploy_operation_id: 'success', reason: '' }
    },
    pr_activity: { A: { queueing: 'cleanup' } }
  };

  const { row } = card(snapshot);

  expect(row.merge_enabled).toBe(false);
});

test('shows remaining post-merge work while waiting for the next activity update', () => {
  const operation = {
    ...retry,
    operation_id: 'success',
    state: 'succeeded',
    deployment: { subjects: base.subjects, retry: true }
  };
  const snapshot = {
    ...queue,
    repo_operations: [operation],
    cleanup_failed: {},
    pr_wait: [{ ...queue.pr_wait[0], cleanup_cursor: 'post_merge_jobs' }]
  };

  const { row } = card(snapshot);

  expect(row.merge_step).toMatchObject({
    step: 'job',
    active: false,
    failed: false
  });
  expect(row.merge_action).toBe(false);
});

test('keeps history inside a closed disclosure without duplicating the stopped action', () => {
  const operation = {
    ...retry,
    state: 'failed',
    log_path: '/tmp/current',
    operation_id: 'retry',
    deployment: { subjects: base.subjects, evidence: ['{"old":"/tmp/log"}'] }
  };
  const stopped = {
    ...queue.cleanup_failed.A,
    deploy_operation_id: 'retry',
    summary: '최종 점검이 중단됐습니다.'
  };
  const model = buildLanes(
    [
      { ...queue, repo_operations: [operation], cleanup_failed: { A: stopped } }
    ],
    []
  );
  const group = model.groups_by_root.get('repo');
  const events = timelineEvents(
    group?.repo_operations,
    group?.cleanup_failures
  );
  const host = document.createElement('div');

  render(repoOpsTimelineTemplate({ events, repo: 'repo' }), host);

  expect(host.querySelectorAll('.worker-ev')).toHaveLength(1);
  expect(host.querySelectorAll('.worker-cleanup__resume')).toHaveLength(1);
  expect(host.querySelector('details [data-log-id="retry"]')).not.toBeNull();
  expect(host.querySelector('.worker-ev__cause')?.textContent).toContain(
    stopped.summary
  );
  expect(host.querySelector('details:not([open])')?.textContent).toContain(
    '/tmp/log'
  );
  host.querySelector('details')?.remove();
  expect(host.innerHTML).not.toContain('/tmp/log');
});

test('keeps ambiguous deployment failure dumps inside details', () => {
  const reason = '{"old":"/tmp/log"}';
  const operation = {
    ...retry,
    operation_id: 'retry',
    state: 'failed',
    failure: { code: reason },
    retry: { blocked_reason: reason }
  };
  const events = timelineEvents(
    [operation],
    [{ bead_id: 'A', step: 'repo_operations', reason }]
  );
  const host = document.createElement('div');

  render(repoOpsTimelineTemplate({ events, repo: 'repo' }), host);

  expect(host.querySelectorAll('details')).toHaveLength(2);
  for (const detail of Array.from(host.querySelectorAll('details'))) {
    expect(detail.textContent).toContain(reason);
    detail.remove();
  }
  expect(host.innerHTML).not.toContain('/tmp/log');
});
