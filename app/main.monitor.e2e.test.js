import { beforeEach, describe, expect, test, vi } from 'vitest';
import { bootstrap } from './main.js';
import { createWsClient } from './ws.js';

/**
 * 모니터 탭·Worker 탭 단독 진입 배선 (UI-53es §2, UI-nprg).
 *
 * 모니터는 이제 서버 전역 `monitor-pipeline` 집계 구독 하나로 산다. Board를 한
 * 번도 거치지 않고 `#/monitor`로 바로 들어와도 화면이 그려져야 하고, 탭을 떠나면
 * 구독이 해제되어야 한다. 여기서 검증하는 것은 "구독이 나갔는가"만이 아니라 "그
 * 구독으로 들어온 데이터가 실제로 렌더되는가"다.
 */
vi.mock('./ws.js', () => {
  /** @type {Record<string, (p: any) => void>} */
  const handlers = {};
  /** @type {Set<(s: 'connecting'|'open'|'closed'|'reconnecting') => void>} */
  const conn_handlers = new Set();
  /** @type {Array<{ type: string, payload: any }>} */
  const sent = [];
  /** @type {Map<string, any>} */
  const fail_once = new Map();
  /** @type {Map<string, any>} */
  const replies = new Map();
  const singleton = {
    /**
     * @param {string} type
     * @param {any} payload
     */
    async send(type, payload) {
      sent.push({ type, payload });
      if (fail_once.has(type)) {
        const error = fail_once.get(type);
        fail_once.delete(type);
        throw error;
      }
      if (replies.has(type)) {
        const reply = replies.get(type);
        return typeof reply === 'function' ? await reply(payload) : reply;
      }
      if (type === 'list-workspaces') {
        return { workspaces: [], current: null, hidden: [] };
      }
      return null;
    },
    /**
     * @param {string} type
     * @param {(p: any) => void} handler
     */
    on(type, handler) {
      handlers[type] = handler;
      return () => {
        delete handlers[type];
      };
    },
    /**
     * @param {string} type
     * @param {any} payload
     */
    _trigger(type, payload) {
      if (handlers[type]) {
        handlers[type](payload);
      }
    },
    _sent() {
      return sent;
    },
    _reset() {
      sent.length = 0;
      fail_once.clear();
      replies.clear();
      conn_handlers.clear();
      for (const key of Object.keys(handlers)) {
        delete handlers[key];
      }
    },
    _clearSent() {
      sent.length = 0;
    },
    /**
     * @param {string} type
     * @param {any} error
     */
    _failOnce(type, error) {
      fail_once.set(type, error);
    },
    /** @param {string} type - @param {any} reply */
    _reply(type, reply) {
      replies.set(type, reply);
    },
    /**
     * @param {(s: 'connecting'|'open'|'closed'|'reconnecting') => void} fn
     */
    onConnection(fn) {
      conn_handlers.add(fn);
      return () => conn_handlers.delete(fn);
    },
    /**
     * @param {'connecting'|'open'|'closed'|'reconnecting'} state
     */
    _emitConn(state) {
      for (const fn of Array.from(conn_handlers)) {
        fn(state);
      }
    },
    close() {},
    getState() {
      return 'open';
    }
  };
  return { createWsClient: () => singleton };
});

/**
 * The REAL pipeline store, with a handle on the instance `bootstrap` built.
 * `main.js` keeps it private, so this is the only way to assert what the push
 * handler actually forwarded — mocking the store's behaviour instead would test
 * the mock, not the wiring (UI-qrfo §4 전송 경로).
 */
vi.mock('./data/monitor-pipeline-store.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  /** @type {any} */
  let instance = null;
  return {
    createMonitorPipelineStore: () => {
      instance = actual.createMonitorPipelineStore();
      return instance;
    },
    __currentMonitorPipelineStore: () => instance
  };
});

const NOW = 1_700_000_000_000;

/**
 * Let every queued microtask (and the macrotask boundary behind it) settle —
 * `subscribeList` resolves through several of them before its `finally` clears
 * the pending guard, so a fixed number of `Promise.resolve()` hops is not a
 * reliable "subscriptions are settled" point.
 *
 * @returns {Promise<void>}
 */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The `subscribe-list` client ids the app asked for.
 *
 * @param {any} client
 * @returns {string[]}
 */
function subscribedListIds(client) {
  return client
    ._sent()
    .filter((/** @type {any} */ m) => m.type === 'subscribe-list')
    .map((/** @type {any} */ m) => m.payload && m.payload.id);
}

beforeEach(() => {
  const client = /** @type {any} */ (createWsClient());
  client._reset();
  window.localStorage.clear();
  // 완료 레인은 기본 접힘이고 (UI-5ksp §3-3) 접힌 pane은 본문도 header control도
  // 그리지 않는다 — 완료 행이나 기간 select를 읽는 테스트는 레인을 먼저 편다.
  window.localStorage.setItem(
    'beads-ui.monitor.lane-collapsed',
    JSON.stringify({ lanes: { done: false }, areas: {} })
  );
});

/**
 * The message types the app sent.
 *
 * @param {any} client
 * @returns {string[]}
 */
function sentTypes(client) {
  return client._sent().map((/** @type {any} */ m) => m.type);
}

describe('monitor tab direct entry (UI-nprg)', () => {
  test.each(['monitor', 'compare', 'adr'])(
    'opens Worker from %s after the picker switches the workspace',
    async (view) => {
      const client = /** @type {any} */ (createWsClient());
      client._reply('list-workspaces', {
        workspaces: [
          { path: '/tmp/ws-a', database: '/tmp/ws-a/.beads/a.db' },
          { path: '/tmp/ws-b', database: '/tmp/ws-b/.beads/b.db' }
        ],
        current: { root_dir: '/tmp/ws-a', db_path: '/tmp/ws-a/.beads/a.db' },
        hidden: []
      });
      client._reply('set-workspace', {
        changed: true,
        workspace: { root_dir: '/tmp/ws-b', db_path: '/tmp/ws-b/.beads/b.db' }
      });
      window.location.hash = `#/${view}`;
      document.body.innerHTML =
        '<div id="workspace-picker"></div><main id="app"></main>';
      bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
      await flush();

      const select = /** @type {HTMLSelectElement} */ (
        document.querySelector('.workspace-picker__select')
      );
      select.value = '/tmp/ws-b';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();

      expect(window.location.hash).toBe('#/worker');
    }
  );

  test.each(['monitor', 'compare', 'adr'])(
    'stays on %s when the picker switch fails',
    async (view) => {
      const client = /** @type {any} */ (createWsClient());
      client._reply('list-workspaces', {
        workspaces: [
          { path: '/tmp/ws-a', database: '/tmp/ws-a/.beads/a.db' },
          { path: '/tmp/ws-b', database: '/tmp/ws-b/.beads/b.db' }
        ],
        current: { root_dir: '/tmp/ws-a', db_path: '/tmp/ws-a/.beads/a.db' },
        hidden: []
      });
      client._failOnce('set-workspace', new Error('switch failed'));
      window.location.hash = `#/${view}`;
      document.body.innerHTML =
        '<div id="workspace-picker"></div><main id="app"></main>';
      bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
      await flush();

      const select = /** @type {HTMLSelectElement} */ (
        document.querySelector('.workspace-picker__select')
      );
      select.value = '/tmp/ws-b';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();

      expect(window.location.hash).toBe(`#/${view}`);
    }
  );

  test('preserves a newer tab intent while a picker switch is pending', async () => {
    const client = /** @type {any} */ (createWsClient());
    client._reply('list-workspaces', {
      workspaces: [
        { path: '/tmp/ws-a', database: '/tmp/ws-a/.beads/a.db' },
        { path: '/tmp/ws-b', database: '/tmp/ws-b/.beads/b.db' }
      ],
      current: { root_dir: '/tmp/ws-a', db_path: '/tmp/ws-a/.beads/a.db' },
      hidden: []
    });
    /** @type {(value: any) => void} */
    let finish = () => {};
    client._reply(
      'set-workspace',
      () => new Promise((resolve) => (finish = resolve))
    );
    window.location.hash = '#/monitor';
    document.body.innerHTML =
      '<div id="workspace-picker"></div><main id="app"></main>';
    bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
    await flush();

    const select = /** @type {HTMLSelectElement} */ (
      document.querySelector('.workspace-picker__select')
    );
    select.value = '/tmp/ws-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    window.location.hash = '#/worker';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    finish({
      changed: true,
      workspace: { root_dir: '/tmp/ws-b', db_path: '/tmp/ws-b/.beads/b.db' }
    });
    await flush();

    expect(window.location.hash).toBe('#/worker');
  });

  test('preserves Worker then Monitor navigation while a picker switch is pending', async () => {
    const client = /** @type {any} */ (createWsClient());
    client._reply('list-workspaces', {
      workspaces: [
        { path: '/tmp/ws-a', database: '/tmp/ws-a/.beads/a.db' },
        { path: '/tmp/ws-b', database: '/tmp/ws-b/.beads/b.db' }
      ],
      current: { root_dir: '/tmp/ws-a', db_path: '/tmp/ws-a/.beads/a.db' },
      hidden: []
    });
    /** @type {(value: any) => void} */
    let finish = () => {};
    client._reply(
      'set-workspace',
      () => new Promise((resolve) => (finish = resolve))
    );
    window.location.hash = '#/monitor';
    document.body.innerHTML =
      '<div id="workspace-picker"></div><main id="app"></main>';
    bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
    await flush();

    const select = /** @type {HTMLSelectElement} */ (
      document.querySelector('.workspace-picker__select')
    );
    select.value = '/tmp/ws-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    window.location.hash = '#/worker';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    window.location.hash = '#/monitor';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    finish({
      changed: true,
      workspace: { root_dir: '/tmp/ws-b', db_path: '/tmp/ws-b/.beads/b.db' }
    });
    await flush();

    expect(window.location.hash).toBe('#/monitor');
  });

  test('keeps the latest picker selection when replies arrive in reverse', async () => {
    const client = /** @type {any} */ (createWsClient());
    client._reply('list-workspaces', {
      workspaces: [
        { path: '/tmp/ws-a', database: '/tmp/ws-a/.beads/a.db' },
        { path: '/tmp/ws-b', database: '/tmp/ws-b/.beads/b.db' }
      ],
      current: { root_dir: '/tmp/ws-a', db_path: '/tmp/ws-a/.beads/a.db' },
      hidden: []
    });
    /** @type {Record<string, (value: any) => void>} */
    const finish = {};
    client._reply(
      'set-workspace',
      (/** @type {any} */ payload) =>
        new Promise((resolve) => (finish[payload.path] = resolve))
    );
    window.location.hash = '#/monitor';
    document.body.innerHTML =
      '<div id="workspace-picker"></div><main id="app"></main>';
    bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
    await flush();
    const select = /** @type {HTMLSelectElement} */ (
      document.querySelector('.workspace-picker__select')
    );

    select.value = '/tmp/ws-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    select.value = '/tmp/ws-a';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    finish['/tmp/ws-a']({
      changed: false,
      workspace: { root_dir: '/tmp/ws-a', db_path: '/tmp/ws-a/.beads/a.db' }
    });
    await flush();
    finish['/tmp/ws-b']({
      changed: true,
      workspace: { root_dir: '/tmp/ws-b', db_path: '/tmp/ws-b/.beads/b.db' }
    });
    await flush();

    expect(window.location.hash).toBe('#/worker');
    expect(
      client
        ._sent()
        .filter(
          (/** @type {any} */ message) => message.type === 'set-workspace'
        )
    ).toHaveLength(2);
  });

  test.each([
    null,
    { changed: true, workspace: { root_dir: '/tmp/wrong', db_path: '/tmp/x' } }
  ])('stays on Monitor for an invalid picker response %#', async (reply) => {
    const client = /** @type {any} */ (createWsClient());
    client._reply('list-workspaces', {
      workspaces: [
        { path: '/tmp/ws-a', database: '/tmp/ws-a/.beads/a.db' },
        { path: '/tmp/ws-b', database: '/tmp/ws-b/.beads/b.db' }
      ],
      current: { root_dir: '/tmp/ws-a', db_path: '/tmp/ws-a/.beads/a.db' },
      hidden: []
    });
    client._reply('set-workspace', reply);
    window.location.hash = '#/monitor';
    document.body.innerHTML =
      '<div id="workspace-picker"></div><main id="app"></main>';
    bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
    await flush();
    const select = /** @type {HTMLSelectElement} */ (
      document.querySelector('.workspace-picker__select')
    );

    select.value = '/tmp/ws-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(window.location.hash).toBe('#/monitor');
  });

  test('subscribes the aggregated pipeline instead of the issue list', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await Promise.resolve();

    expect(sentTypes(client)).toContain('subscribe-monitor-pipeline');
    expect(subscribedListIds(client)).not.toContain('tab:monitor:in-progress');
    // 모니터는 자신의 집계로 살아간다 — 연결 workspace의 worker 큐 구독은 Worker
    // 탭만의 것이다.
    expect(sentTypes(client)).not.toContain('subscribe-worker-queue');
  });

  test('renders a lane pane per stage from the pushed snapshot', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await Promise.resolve();

    const monitor_root = /** @type {HTMLElement} */ (
      document.getElementById('monitor-root')
    );
    expect(monitor_root.hidden).toBe(false);

    client._trigger('monitor-pipeline-snapshot', {
      type: 'monitor-pipeline-snapshot',
      id: 'tab:monitor:pipeline',
      workspaces: [
        {
          root_dir: '/tmp/ws-a',
          name: 'ws-a',
          queue: [{ bead_id: 'UI-wait', added_at: NOW }],
          pr_wait: [],
          done: [],
          attempts: {
            a1: {
              attempt_id: 'a1',
              bead_id: 'UI-run',
              status: 'running',
              started_at: Date.now() - 30_000,
              last_event_at: Date.now() - 2_000
            }
          },
          bead_titles: { 'UI-run': '워커 실행중' },
          pr_observations: {}
        }
      ]
    });
    await Promise.resolve();

    // 모니터는 Worker 템플릿을 그대로 쓴다 (UI-eey2 §3) — 실행중은 `.rtile`,
    // 대기는 `.worker-mini`이고 좌표는 `data-bead-id`다.
    const running = monitor_root.querySelector(
      '#monitor-running .rtile[data-bead-id="UI-run"]'
    );
    // 레포 배지는 슬롯 1 정체성이라 `.rtile__hd`가 싣는다 (UI-us7l §4.2).
    expect(
      running?.querySelector('.rtile__hd .rtile__repo')?.textContent
    ).toContain('ws-a');
    expect(running?.querySelector('.rtile__meta .rtile__repo')).toBe(null);
    expect(running?.querySelector('.rtile__elapsed')).not.toBe(null);
    expect(
      monitor_root.querySelector(
        '#monitor-queue .worker-mini[data-bead-id="UI-wait"]'
      )
    ).not.toBe(null);
    // 폐기된 모니터 전용 카드 템플릿의 잔재가 없어야 한다.
    expect(monitor_root.querySelector('.mon-card')).toBe(null);
    // 마스터 자동화 토글은 UI에서 사라졌다 (서버 op는 그대로).
    expect(monitor_root.querySelector('.mon-auto-all')).toBe(null);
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

  test.each(['queue', 'running'])(
    'renders external work on the %s consumer',
    async (lane) => {
      const client = /** @type {any} */ (createWsClient());
      window.location.hash = '#/monitor';
      document.body.innerHTML = '<main id="app"></main>';
      const root = /** @type {HTMLElement} */ (document.getElementById('app'));
      bootstrap(root);
      await Promise.resolve();
      const record = externalWait({
        root_dir: '/tmp/ws-a',
        bead_id: 'Analysis-xz9d'
      });

      client._trigger('monitor-pipeline-snapshot', {
        type: 'monitor-pipeline-snapshot',
        id: 'tab:monitor:pipeline',
        workspaces: [
          {
            root_dir: '/tmp/ws-a',
            name: 'ws-a',
            queue:
              lane === 'queue'
                ? [{ bead_id: record.bead_id, added_at: NOW }]
                : [],
            pr_wait: [],
            done: [],
            pr_observations: {},
            attempts:
              lane === 'running'
                ? {
                    a: {
                      attempt_id: 'a',
                      bead_id: record.bead_id,
                      status: 'running',
                      started_at: NOW
                    }
                  }
                : {},
            bead_titles: { [record.bead_id]: '분석' },
            external_waits: [record],
            wait_reasons: [
              {
                kind: 'external_job',
                subject: { root_dir: record.root_dir, bead_id: record.bead_id },
                headline: 'wallace 작업 42 · RUNNING',
                release: '완료되면 같은 세션을 이어간다',
                verdict: 'normal',
                actions: [],
                targets: []
              }
            ]
          }
        ]
      });
      await Promise.resolve();

      const consumer = root.querySelector('[data-bead-id="Analysis-xz9d"]');
      expect(consumer?.textContent).toContain('⏳ 외부 작업');
      expect(
        Array.from(
          consumer?.querySelectorAll('.external-job > span') || []
        ).map((cell) => (cell.textContent || '').trim())
      ).toEqual(['◐', 'wallace', '42', '실행 중', expect.any(String)]);
      expect(consumer?.querySelector('.wait-reason__release')).toBeNull();
      expect(consumer?.textContent).not.toContain('ssh wallace');
      expect(root.querySelector('[data-lane="external_wait"]')).toBeNull();
      expect(
        root.querySelector('#monitor-queue .worker-pane__count')?.textContent
      ).toBe(lane === 'queue' ? '1' : '0');
    }
  );

  test('sends a resolution request from a parked monitor tile', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await Promise.resolve();

    client._trigger('monitor-pipeline-snapshot', {
      type: 'monitor-pipeline-snapshot',
      id: 'tab:monitor:pipeline',
      workspaces: [
        {
          root_dir: '/tmp/ws-a',
          name: 'ws-a',
          revision: 4,
          queue: [],
          pr_wait: [],
          done: [],
          attempts: {
            parked: {
              attempt_id: 'parked',
              bead_id: 'UI-parked',
              status: 'parked',
              cause: 'session_parked',
              cause_detail: {
                awaiting_user: 'implementation_question',
                summary: '사람 판단 대기'
              }
            }
          },
          bead_titles: { 'UI-parked': '파킹 작업' },
          pr_observations: {}
        }
      ],
      workspaces_state: [
        { root_dir: '/tmp/ws-a', name: 'ws-a', revision: 4, slots: 1 }
      ]
    });
    await flush();
    const review_target = { runtime: 'claude', mode: 'conversation' };
    client._reply('worker-resolve-in-session', (/** @type {any} */ payload) =>
      payload.precheck
        ? { review_target, review_stages: {} }
        : { launched: true }
    );
    client._clearSent();

    /** @type {HTMLButtonElement} */ (
      document.querySelector('.rtile__resolve')
    ).click();
    await flush();

    expect(client._sent()).toContainEqual({
      type: 'worker-resolve-in-session',
      payload: {
        bead_id: 'UI-parked',
        root_dir: '/tmp/ws-a',
        expected_revision: 4,
        attempt_id: 'parked',
        review_target,
        review_answers: {}
      }
    });
  });

  // 서버가 만든 workspaces_state가 store까지 도달하지 않으면 파이프라인이 빈
  // 레포의 그룹 헤더는 revision도 exec_defaults도 없이 렌더된다.
  test('keeps the pushed workspaces_state in the pipeline store', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await Promise.resolve();

    client._trigger('monitor-pipeline-snapshot', {
      type: 'monitor-pipeline-snapshot',
      id: 'tab:monitor:pipeline',
      workspaces: [],
      workspaces_state: [
        {
          root_dir: '/tmp/ws-idle',
          name: 'ws-idle',
          auto_advance: false,
          auto_merge: false,
          slots: 2,
          revision: 7,
          exec_defaults: { orchestration_model: 'opus' }
        }
      ]
    });
    await Promise.resolve();

    const store = /** @type {any} */ (
      await import('./data/monitor-pipeline-store.js')
    ).__currentMonitorPipelineStore();
    expect(store.getWorkspacesState()).toEqual([
      {
        root_dir: '/tmp/ws-idle',
        name: 'ws-idle',
        auto_advance: false,
        auto_merge: false,
        slots: 2,
        revision: 7,
        exec_defaults: { orchestration_model: 'opus' }
      }
    ]);
  });

  test('leaves the workspaces_state empty when the server omits it', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await Promise.resolve();

    client._trigger('monitor-pipeline-snapshot', {
      type: 'monitor-pipeline-snapshot',
      id: 'tab:monitor:pipeline',
      workspaces: []
    });
    await Promise.resolve();

    const store = /** @type {any} */ (
      await import('./data/monitor-pipeline-store.js')
    ).__currentMonitorPipelineStore();
    expect(store.getWorkspacesState()).toEqual([]);
  });

  test.each([
    {
      from: 'worker',
      to: 'monitor',
      expected: ['subscribe-monitor-pipeline', 'unsubscribe-worker-queue']
    },
    {
      from: 'monitor',
      to: 'worker',
      expected: ['subscribe-worker-queue', 'unsubscribe-monitor-pipeline']
    }
  ])('subscribes $to before leaving $from', async ({ from, to, expected }) => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = `#/${from}`;
    document.body.innerHTML = '<main id="app"></main>';
    bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
    await flush();
    client._clearSent();

    window.location.hash = `#/${to}`;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flush();

    const types = sentTypes(client);
    expect(types.indexOf(expected[0])).toBeGreaterThanOrEqual(0);
    expect(types.indexOf(expected[0])).toBeLessThan(types.indexOf(expected[1]));
  });

  test('unsubscribes the pipeline when the tab is left', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();
    client._clearSent();

    window.location.hash = '#/worker';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flush();

    expect(sentTypes(client)).toContain('unsubscribe-monitor-pipeline');
  });

  test('renders an unready candidate without queue or drag actions', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();
    client._trigger('monitor-pipeline-snapshot', {
      type: 'monitor-pipeline-snapshot',
      id: 'tab:monitor:pipeline',
      workspaces: [
        {
          root_dir: '/tmp/ws-a',
          name: 'ws-a',
          revision: 3,
          queue: [],
          serial_lanes: [],
          pr_wait: [],
          done: [],
          runnable: [
            {
              bead_id: 'UI-unready',
              title: '준비 필요 후보',
              route: 'spec_backed',
              spec_state: 'draft',
              has_description: false,
              awaiting_user: false,
              worker_ineligible: false
            }
          ],
          attempts: {},
          bead_titles: {},
          bead_blocked_by: {},
          pr_observations: {}
        }
      ],
      workspaces_state: [
        { root_dir: '/tmp/ws-a', name: 'ws-a', revision: 3, slots: 1 }
      ]
    });
    await flush();

    const card = /** @type {HTMLElement} */ (
      document.querySelector(
        '#monitor-runnable .worker-card[data-bead-id="UI-unready"]'
      )
    );
    const place = /** @type {HTMLButtonElement} */ (
      card.querySelector('.worker-card__place')
    );

    expect(card).not.toBeNull();
    expect(card.getAttribute('draggable')).toBe('false');
    expect(place.disabled).toBe(true);
    expect(card.textContent).not.toContain('대기 큐에 넣을 수 없습니다');
  });
});

describe('monitor 완료 기간 select (UI-qrfo §7)', () => {
  test("persists a period change to the monitor's own localStorage key", async () => {
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await Promise.resolve();

    const monitor_root = /** @type {HTMLElement} */ (
      document.getElementById('monitor-root')
    );
    const select = /** @type {HTMLSelectElement} */ (
      monitor_root.querySelector('.mon-done-range')
    );

    select.value = '7d';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(window.localStorage.getItem('bdui.monitor.done-range')).toBe('7d');
    // Worker 탭의 기간 키와는 분리되어 있다 — 이 변경이 그쪽 값을 건드리면 안
    // 된다 (§7).
    expect(window.localStorage.getItem('bdui.worker.done-range')).toBe(null);
  });

  test('restores the persisted period on a fresh mount', async () => {
    window.localStorage.setItem('bdui.monitor.done-range', '7d');
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await Promise.resolve();

    const monitor_root = /** @type {HTMLElement} */ (
      document.getElementById('monitor-root')
    );
    const select = /** @type {HTMLSelectElement} */ (
      monitor_root.querySelector('.mon-done-range')
    );

    expect(select.value).toBe('7d');
  });

  test('names the selected period in the 완료 lane header control', async () => {
    window.localStorage.setItem('bdui.monitor.done-range', '7d');
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await Promise.resolve();

    const monitor_root = /** @type {HTMLElement} */ (
      document.getElementById('monitor-root')
    );
    const select = /** @type {HTMLSelectElement} */ (
      monitor_root.querySelector(
        '#monitor-done .worker-pane__hd .mon-done-range'
      )
    );

    // 제목 어휘는 두 탭 공통이고 (UI-5ksp §4.5) 기간은 header_control이 싣는다.
    expect(
      monitor_root
        .querySelector('#monitor-done .worker-pane__title')
        ?.textContent?.trim()
    ).toBe('완료');
    expect(select.value).toBe('7d');
  });
});

describe('monitor keyed patch lifecycle', () => {
  async function mountMonitor() {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
    await flush();
    const store = /** @type {any} */ (
      await import('./data/monitor-pipeline-store.js')
    ).__currentMonitorPipelineStore();
    return { client, store };
  }

  /** @param {number} seq */
  function snapshot(seq) {
    return {
      seq,
      workspaces: [
        {
          root_dir: '/tmp/ws-a',
          name: 'ws-a',
          queue: [{ bead_id: 'UI-wait', added_at: NOW }],
          pr_wait: [],
          done: [],
          attempts: {},
          bead_titles: {},
          pr_observations: {},
          placement_status: {}
        }
      ],
      workspaces_state: [{ root_dir: '/tmp/ws-a', revision: 1 }]
    };
  }

  test('clears the monitor pause notice when a patch confirms the stop', async () => {
    const { client } = await mountMonitor();
    const initial = snapshot(1);
    const attempt = {
      attempt_id: 'a1',
      bead_id: 'UI-wait',
      status: 'running',
      session_id: 'sid',
      started_at: NOW
    };
    initial.workspaces[0].attempts = { a1: attempt };
    client._trigger('monitor-pipeline-snapshot', initial);
    client._reply('worker-attempt-pause', {
      paused: false,
      phase: 'signaled',
      reason: 'hub_window_closing'
    });
    await flush();
    const notice = () =>
      document.querySelector('#monitor-root .action-feedback');

    /** @type {HTMLButtonElement} */ (
      document.querySelector('#monitor-root .rtile__pause')
    ).click();
    await flush();
    const waiting = notice()?.textContent;
    client._trigger('monitor-pipeline-patch', {
      seq: 2,
      set: { 'ws//tmp/ws-a/attempts/a1': { ...attempt, status: 'paused' } },
      unset: []
    });
    await flush();

    expect(waiting).toBe('일시정지 중…');
    expect(notice()).toBeNull();
  });

  async function startRefresh() {
    const { client } = await mountMonitor();
    client._trigger('monitor-pipeline-snapshot', snapshot(1));
    await flush();
    client._reply('worker-placement-rejudge', (/** @type {any} */ payload) => ({
      ...payload,
      cleared: 0,
      total: 1
    }));
    const button = () =>
      /** @type {HTMLButtonElement} */ (
        document.querySelector('#monitor-queue .mon-plan__rejudge')
      );
    button().click();
    await flush();
    const { payload } = client
      ._sent()
      .find(
        (/** @type {any} */ msg) => msg.type === 'worker-placement-rejudge'
      );
    expect(button().textContent.trim()).toBe('판정 중 0/1');
    return { client, button, payload };
  }

  test('discards late placement progress after returning to the monitor', async () => {
    const { client, button, payload } = await startRefresh();

    window.location.hash = '#/worker';
    await flush();
    window.location.hash = '#/monitor';
    await flush();
    client._trigger('monitor-pipeline-snapshot', snapshot(1));
    client._trigger('worker-placement-refresh-progress', {
      ...payload,
      total: 1,
      done: 1,
      failed: 0,
      changed: 0
    });
    await flush();

    expect(button().textContent.trim()).toBe('판정 새로고침');
    expect(button().disabled).toBe(false);
    expect(document.querySelector('.toast')).toBeNull();
  });

  test('restores placement refresh after the socket closes following receipt', async () => {
    const { client, button } = await startRefresh();

    client._emitConn('closed');
    await flush();

    expect(button().disabled).toBe(false);
    expect(
      Array.from(
        document.querySelectorAll('.toast'),
        (toast) => toast.textContent
      )
    ).toContain('판정 결과를 확인할 수 없습니다');
  });

  test('renders a consecutive patch from an explicit snapshot sequence', async () => {
    const { client, store } = await mountMonitor();
    client._trigger('monitor-pipeline-snapshot', snapshot(8));
    await flush();
    client._clearSent();

    client._trigger('monitor-pipeline-patch', {
      seq: 9,
      set: { 'ws//tmp/ws-a/queue': [] },
      unset: []
    });
    await flush();

    expect(store.get()[0].queue).toEqual([]);
    expect(
      document.querySelector(
        '#monitor-queue .worker-mini[data-bead-id="UI-wait"]'
      )
    ).toBeNull();
    expect(sentTypes(client)).not.toContain('subscribe-monitor-pipeline');
  });

  test('waits for a recovery snapshot across repeated mismatched patches', async () => {
    const { client, store } = await mountMonitor();
    client._trigger('monitor-pipeline-snapshot', snapshot(1));
    client._clearSent();

    for (const seq of [3, 4, 5]) {
      client._trigger('monitor-pipeline-patch', { seq, set: {}, unset: [] });
      await flush();
    }

    expect(
      sentTypes(client).filter((type) => type.endsWith('monitor-pipeline'))
    ).toEqual(['unsubscribe-monitor-pipeline', 'subscribe-monitor-pipeline']);
    expect(store.get()).toBeNull();
    expect(
      document.querySelector('#monitor-root [role="status"] time')
    ).not.toBeNull();
    expect(
      document
        .querySelector('#monitor-queue .worker-mini[data-bead-id="UI-wait"]')
        ?.closest('[inert]')
    ).toBeTruthy();
  });

  test('shows a fatal error and releases a rejected recovery subscription', async () => {
    const listener_spy = vi.spyOn(window, 'addEventListener');
    const { client } = await mountMonitor();
    const hash_listener = /** @type {EventListener} */ (
      listener_spy.mock.calls.find(([type]) => type === 'hashchange')?.[1]
    );
    listener_spy.mockRestore();
    client._trigger('monitor-pipeline-snapshot', snapshot(1));
    client._failOnce(
      'subscribe-monitor-pipeline',
      new Error('monitor recovery rejected')
    );

    client._trigger('monitor-pipeline-patch', { seq: 3, set: {}, unset: [] });
    await flush();

    expect(document.querySelector('#fatal-error-dialog[open]')).not.toBeNull();
    expect(document.querySelector('#fatal-error-title')?.textContent).toBe(
      'Failed to load monitor'
    );
    expect(document.querySelector('#fatal-error-message')?.textContent).toBe(
      'monitor recovery rejected'
    );

    client._clearSent();
    // Other tests leave routers alive; drive only this bootstrap's listener.
    window.history.replaceState(null, '', '#/adr');
    hash_listener(new HashChangeEvent('hashchange'));
    await flush();

    expect(sentTypes(client)).not.toContain('unsubscribe-monitor-pipeline');
  });

  test.each([1, 3])(
    'resubscribes once after mismatched seq %i and accepts recovery',
    async (seq) => {
      const { client, store } = await mountMonitor();
      client._trigger('monitor-pipeline-snapshot', snapshot(1));
      await flush();
      client._clearSent();

      client._trigger('monitor-pipeline-patch', { seq, set: {}, unset: [] });
      const cleared = store.get();
      const cleared_state = store.getWorkspacesState();
      client._trigger('monitor-pipeline-snapshot', snapshot(1));
      client._trigger('monitor-pipeline-patch', {
        seq: 2,
        set: { 'ws//tmp/ws-a/queue': [] },
        unset: []
      });
      await flush();

      expect(cleared).toBeNull();
      expect(cleared_state).toEqual([]);
      expect(
        sentTypes(client).filter((type) => type.endsWith('monitor-pipeline'))
      ).toEqual(['unsubscribe-monitor-pipeline', 'subscribe-monitor-pipeline']);
      expect(store.get()[0].queue).toEqual([]);
      expect(
        document.querySelector('#monitor-queue')?.closest('[inert]')
      ).toBeNull();
    }
  );

  test('preserves the monitor channel, map and seq across a workspace switch', async () => {
    const { client, store } = await mountMonitor();
    client._trigger('monitor-pipeline-snapshot', snapshot(8));
    await flush();
    const previous = store.get();
    const previous_state = store.getWorkspacesState();
    client._clearSent();

    client._trigger('workspace-changed', {
      root_dir: '/tmp/ws-b',
      db_path: '/tmp/ws-b/.beads/ui.db'
    });
    await flush();
    const after_switch = store.get();
    const state_after_switch = store.getWorkspacesState();
    client._trigger('monitor-pipeline-patch', {
      seq: 9,
      set: { 'ws//tmp/ws-a/queue': [] },
      unset: []
    });
    await flush();

    expect(after_switch).toBe(previous);
    expect(state_after_switch).toBe(previous_state);
    expect(store.get()[0]).toEqual({ ...previous[0], queue: [] });
    expect(store.getWorkspacesState()).toBe(previous_state);
    expect(
      sentTypes(client).filter((type) => type.endsWith('monitor-pipeline'))
    ).toEqual([]);
  });

  test('restarts sequencing from the snapshot after reconnect', async () => {
    const { client, store } = await mountMonitor();
    client._trigger('monitor-pipeline-snapshot', snapshot(8));

    client._emitConn('reconnecting');
    client._emitConn('open');
    await flush();
    client._trigger('monitor-pipeline-snapshot', snapshot(1));
    client._clearSent();
    client._trigger('monitor-pipeline-patch', {
      seq: 2,
      set: { 'ws//tmp/ws-a/queue': [] },
      unset: []
    });
    await flush();

    expect(store.get()[0].queue).toEqual([]);
    expect(sentTypes(client)).not.toContain('subscribe-monitor-pipeline');
  });
});

describe('subscription lifecycle after a reconnect', () => {
  // 재접속하면 이전 socket의 unsub 클로저는 죽는다. 그 map을 그대로 두면
  // `ensure*Subscriptions`가 "이미 구독됨"으로 읽고 건너뛰어, 활성 탭이 데이터
  // 없이 얼어붙는다.
  test('re-sends the monitor pipeline subscription on the new socket', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();

    expect(sentTypes(client)).toContain('subscribe-monitor-pipeline');

    // 재접속 이후에 나간 메시지만 센다.
    client._clearSent();
    client._emitConn('reconnecting');
    client._emitConn('open');
    await flush();

    expect(sentTypes(client)).toContain('subscribe-monitor-pipeline');
  });

  test('re-sends the Worker column subscriptions too', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/worker';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();

    expect(subscribedListIds(client)).toContain('tab:worker:in-progress');

    client._clearSent();
    client._emitConn('reconnecting');
    client._emitConn('open');
    await flush();

    expect(subscribedListIds(client)).toContain('tab:worker:in-progress');
  });

  test('restores the Worker closed subscription after reconnect', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/worker';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();

    expect(subscribedListIds(client)).toContain('tab:worker:closed');

    client._clearSent();
    client._emitConn('reconnecting');
    client._emitConn('open');
    await flush();

    expect(subscribedListIds(client)).toContain('tab:worker:closed');
  });

  test('restores the Worker closed subscription after a workspace event', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/worker';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();

    client._clearSent();
    client._trigger('workspace-changed', {
      root_dir: '/tmp/worker-next',
      db_path: '/tmp/worker-next/.beads/ui.db'
    });
    await flush();

    expect(subscribedListIds(client)).toContain('tab:worker:closed');
  });

  // 구독 요청이 도는 중에 탭을 떠나면 그 결과는 이미 주인이 없다. 저장해 버리면
  // 재진입이 "구독 있음"으로 착각해 영구히 건너뛴다.
  test('re-subscribes after leaving and re-entering a tab mid-request', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/worker';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    // 구독 요청은 나갔지만 아직 resolve되지 않은 시점에 탭을 떠난다.
    window.location.hash = '#/monitor';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await Promise.resolve();
    await Promise.resolve();

    window.location.hash = '#/worker';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flush();

    expect(subscribedListIds(client)).toContain('tab:worker:in-progress');
  });
});

describe('worker tab direct entry (UI-53es §2)', () => {
  test('subscribes the in-progress and resolved columns and renders the running tile without a child rollup', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/worker';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await vi.waitFor(() => {
      expect(subscribedListIds(client)).toContain('tab:worker:in-progress');
    });

    expect(subscribedListIds(client)).toContain('tab:worker:resolved');
    expect(subscribedListIds(client)).toContain('tab:worker:closed');

    client._trigger('snapshot', {
      type: 'snapshot',
      id: 'tab:worker:in-progress',
      revision: 1,
      issues: [
        {
          id: 'UI-run.2',
          title: 'T2: 서버 배선',
          status: 'in_progress',
          parent: 'UI-run',
          updated_at: Date.now()
        }
      ]
    });
    client._trigger('worker-queue-snapshot', {
      type: 'worker-queue-snapshot',
      id: 'worker:queue',
      root_dir: '/tmp/ws',
      queue: {
        revision: 1,
        queue: [{ bead_id: 'UI-run', added_at: 0 }],
        done: [],
        attempts: {
          a1: {
            attempt_id: 'a1',
            bead_id: 'UI-run',
            status: 'running',
            started_at: Date.now() - 30_000
          }
        }
      }
    });
    await Promise.resolve();

    const tile = document.querySelector(
      '#worker-root .rtile[data-bead-id="UI-run"]'
    );
    expect(tile).not.toBeNull();
    expect(tile?.querySelector('.worker-card__roll')).toBeNull();
  });
});

describe('상세가 여는 집계 채널 생명주기 (UI-lx45 §3.2)', () => {
  test('subscribes the pipeline when a detail opens off the monitor tab', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/compare';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();
    client._clearSent();

    window.location.hash = '#/compare?issue=UI-1';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flush();

    expect(sentTypes(client)).toContain('subscribe-monitor-pipeline');
  });

  test('unsubscribes the pipeline when the detail closes off the monitor tab', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/compare?issue=UI-1';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();
    client._clearSent();

    window.location.hash = '#/compare';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flush();

    expect(sentTypes(client)).toContain('unsubscribe-monitor-pipeline');
  });

  test('keeps the pipeline on the monitor tab when the detail closes', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor?issue=UI-1';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();
    client._clearSent();

    window.location.hash = '#/monitor';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flush();

    expect(sentTypes(client)).not.toContain('unsubscribe-monitor-pipeline');
  });
});

describe('상세 의존성 칩의 타 레포 이동 (UI-lx45 §4.1)', () => {
  // Monitor에서 열린 상세만 가시 레포 전체를 후보로 본다 (§3.2) — 타 레포
  // 선행 칩의 `root_dir`이 나오는 자리도 거기다.
  test('switches workspace before navigating to a chip from another repo', async () => {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor?issue=UI-1';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await flush();
    await flush();
    client._trigger('monitor-pipeline-snapshot', {
      type: 'monitor-pipeline-snapshot',
      id: 'tab:monitor:pipeline',
      workspaces: [
        {
          root_dir: '/tmp/ws-b',
          name: 'ws-b',
          queue: [],
          pr_wait: [],
          runnable: [{ bead_id: 'UI-0', title: '타 레포 선행' }],
          attempts: {},
          bead_titles: {},
          pr_observations: {}
        }
      ]
    });
    client._trigger('snapshot', {
      type: 'snapshot',
      id: 'detail:UI-1',
      revision: 1,
      issues: [
        {
          id: 'UI-1',
          title: '상세',
          dependencies: [{ id: 'UI-0', dependency_type: 'blocks' }]
        }
      ]
    });
    await flush();
    client._trigger('workspace-changed', {
      root_dir: '/tmp/ws-a',
      db_path: '/tmp/ws-a/.beads/a.db'
    });
    client._clearSent();

    const chip = /** @type {HTMLElement} */ (
      document.querySelector(
        '#detail-panel .detail-dep--pred .detail-dep__link'
      )
    );
    chip.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    // 이동보다 전환이 먼저다 — 그렇지 않으면 현재 레포에서 없는 ID를 연다.
    expect(
      client
        ._sent()
        .filter((/** @type {any} */ m) => m.type === 'set-workspace')
        .map((/** @type {any} */ m) => m.payload.path)
    ).toEqual(['/tmp/ws-b']);
    expect(window.location.hash).toBe('#/monitor?issue=UI-1');

    await flush();

    expect(window.location.hash).toBe('#/monitor?issue=UI-0');
  });
});

/**
 * 모니터 대기·완료 행의 실행 사실 (UI-q1tg §3.1·§3.4). 집계 스냅샷이 `bead_overlay`를
 * 실어 오면 두 탭이 같은 파생식으로 같은 칩을 그린다 — 대기 행은 오버레이의
 * 핀에서, 완료 행은 그 완료를 만든 구현 attempt의 기록에서.
 */
const EXEC_DEFAULTS = {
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
};

describe('monitor 실행 재료 (UI-q1tg §3.1)', () => {
  /**
   * @returns {Promise<HTMLElement>}
   */
  async function mountPipeline() {
    const client = /** @type {any} */ (createWsClient());
    window.location.hash = '#/monitor';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await Promise.resolve();

    client._trigger('monitor-pipeline-snapshot', {
      type: 'monitor-pipeline-snapshot',
      id: 'tab:monitor:pipeline',
      workspaces: [
        {
          root_dir: '/tmp/ws-a',
          name: 'ws-a',
          queue: [{ bead_id: 'UI-wait', added_at: Date.now() }],
          pr_wait: [],
          done: [{ bead_id: 'UI-done', added_at: Date.now() - 1_000 }],
          attempts: {
            a1: {
              attempt_id: 'a1',
              bead_id: 'UI-done',
              status: 'done',
              started_at: Date.now() - 60_000,
              finished_at: Date.now() - 10_000,
              runner: 'codex',
              model: 'sonnet'
            }
          },
          bead_overlay: {
            'UI-wait': { route: 'spec_backed', metadata: {} }
          },
          bead_titles: { 'UI-wait': '대기', 'UI-done': '완료' },
          pr_observations: {}
        }
      ],
      workspaces_state: [
        {
          root_dir: '/tmp/ws-a',
          name: 'ws-a',
          auto_advance: false,
          auto_merge: false,
          slots: 2,
          revision: 4,
          orchestration_model: 'sonnet',
          runner_catalog: { runtimes: {} },
          session_defaults: {},
          execution_defaults: EXEC_DEFAULTS
        }
      ]
    });
    await Promise.resolve();

    return /** @type {HTMLElement} */ (document.getElementById('monitor-root'));
  }

  test('draws the orchestration chip on a monitor waiting row', async () => {
    const monitor_root = await mountPipeline();

    expect(
      monitor_root.querySelector(
        '#monitor-queue .worker-mini[data-bead-id="UI-wait"] .exec-chip--orch'
      )?.textContent
    ).toContain('sonnet');
  });

  test('draws the attempt orchestration chip on a monitor done row', async () => {
    const monitor_root = await mountPipeline();

    expect(
      monitor_root.querySelector(
        '#monitor-done .worker-mini[data-bead-id="UI-done"] .worker-mini__row3 .exec-chip--orch'
      )?.textContent
    ).toContain('codex · sonnet');
  });
});
