import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { bootstrap } from './main.js';

/** @type {any} */
let CLIENT = null;

vi.mock('./ws.js', () => ({
  createWsClient: () => CLIENT
}));

function setupShell() {
  document.body.innerHTML = `
    <header>
      <div id="workspace-picker"></div>
      <nav id="top-nav"></nav>
      <div id="header-loading" hidden></div>
      <button id="display-settings-btn" type="button"></button>
    </header>
    <main id="app"></main>
  `;

  return /** @type {HTMLElement} */ (document.getElementById('app'));
}

/**
 * A ws client stub that records the message types it sent, lets a test push
 * server events, and lets a test drive the connection state machine.
 *
 * `options.current` is the workspace `list-workspaces` reports; `null` leaves
 * the client without one (the bootstrap state).
 *
 * @param {{ current?: string|null }} [options]
 */
function makeClient(options = {}) {
  const current = options.current ?? null;
  /** @type {Record<string, (p: any) => void>} */
  const handlers = {};
  /** @type {Set<(s: 'connecting'|'open'|'closed'|'reconnecting') => void>} */
  const conn_handlers = new Set();
  /** @type {string[]} */
  const sent = [];

  return {
    sent,
    send: vi.fn(
      async (/** @type {string} */ type, /** @type {any} */ payload) => {
        sent.push(String(type));
        if (type === 'list-workspaces') {
          if (!current) {
            return null;
          }
          return {
            workspaces: [
              { path: current, database: `${current}/.beads/ui.db` }
            ],
            current: { root_dir: current, db_path: `${current}/.beads/ui.db` },
            hidden: []
          };
        }
        if (type === 'set-workspace') {
          return {
            changed: false,
            workspace: {
              root_dir: payload.path,
              db_path: `${payload.path}/.beads/ui.db`
            }
          };
        }
        return null;
      }
    ),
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
    trigger(type, payload) {
      if (handlers[type]) {
        handlers[type](payload);
      }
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
    emitConn(state) {
      for (const fn of Array.from(conn_handlers)) {
        fn(state);
      }
    },
    close() {},
    getState() {
      return 'open';
    }
  };
}

/**
 * A queue snapshot push addressed to one workspace, carrying a single waiting
 * bead so the lane is observable in the DOM.
 *
 * @param {string} root_dir
 */
function queueSnapshotFor(root_dir) {
  return {
    type: 'worker-queue-snapshot',
    id: 'worker:queue',
    root_dir,
    queue: {
      revision: 1,
      auto_advance: false,
      slots: 2,
      queue: [{ bead_id: 'W1' }],
      pr_wait: [],
      done: [],
      attempts: {},
      admission: {},
      cleanup_failed: {}
    }
  };
}

/** @returns {number} Waiting-lane rows currently rendered. */
function waitingRowCount() {
  // 대기 pane은 직렬 레인까지 품는다 (UI-5ksp §4.2) — 병렬 영역만 센다.
  return document.querySelectorAll(
    '#worker-pane-queue .worker-wait__area--parallel .worker-mini'
  ).length;
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem('beads-ui.view', 'worker');
  window.location.hash = '#/worker';
  delete (/** @type {any} */ (window).__BDUI_BOOTSTRAP__);
});

afterEach(() => {
  CLIENT = null;
  delete (/** @type {any} */ (window).__BDUI_BOOTSTRAP__);
});

describe('worker-queue snapshot workspace guard', () => {
  test('loads settings opened before the connected workspace is known', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());

    document.getElementById('display-settings-btn')?.click();
    await settle();

    expect(CLIENT.send).toHaveBeenCalledWith('get-workspace-accounts', {
      root_dir: '/repo-a',
      with_revision: true
    });
    expect(CLIENT.send).toHaveBeenCalledWith('get-session-defaults', {
      root_dir: '/repo-a',
      with_revision: true
    });
  });

  test('allows an independent server setting during worker queue recovery', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    const original = CLIENT.send.getMockImplementation();
    CLIENT.send.mockImplementation(
      (/** @type {string} */ type, /** @type {any} */ payload) => {
        if (type === 'relay-defaults-get') {
          return Promise.resolve({
            ok: true,
            snapshot: {
              revision: 0,
              allowed: { 'claude.effort': ['low', 'high'] },
              overrides: {},
              effective: { 'claude.effort': 'high' }
            }
          });
        }
        return original(type, payload);
      }
    );
    bootstrap(setupShell());
    await settle();
    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
    document.getElementById('display-settings-btn')?.click();
    /** @type {HTMLElement} */ (
      document.querySelector('#settings-dialog [data-tab="session"]')
    ).click();
    await settle();

    CLIENT.trigger('worker-queue-patch', {
      root_dir: '/repo-a',
      seq: 3,
      set: {},
      unset: []
    });
    const select = /** @type {HTMLSelectElement} */ (
      document.querySelector('[data-key="claude.effort"] select')
    );
    select.value = 'low';
    select.dispatchEvent(new Event('change'));
    await settle();

    expect(CLIENT.send).toHaveBeenCalledWith('relay-defaults-set', {
      expected_revision: 0,
      values: { 'claude.effort': 'low' }
    });
  });

  test('ignores a snapshot addressed to another workspace', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();

    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-b'));
    await settle();

    expect(waitingRowCount()).toBe(0);
  });

  test('applies a snapshot addressed to the current workspace', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();

    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
    await settle();

    expect(waitingRowCount()).toBe(1);
  });

  test('accepts an older queue snapshot with no display projections', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();

    // `queueSnapshotFor` intentionally omits bead_labels and
    // execution_defaults: an older server must keep the queue usable because
    // both fields are display-only projections.
    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
    await settle();

    expect(waitingRowCount()).toBe(1);
    expect(
      document.querySelector(
        '#worker-pane-queue .worker-wait__area--parallel .exec-chip'
      )
    ).toBeNull();
  });

  test('applies the bootstrap snapshot that arrives before a workspace is known', async () => {
    CLIENT = makeClient({ current: null });
    bootstrap(setupShell());
    await settle();

    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
    await settle();

    expect(waitingRowCount()).toBe(1);
  });
});

describe('worker-queue resubscribe after reconnect', () => {
  test.each([
    ['running', 'replaced'],
    ['done', 'one']
  ])(
    'isolates the previous transcript when the session returns as %s / %s',
    async (status, session_id) => {
      CLIENT = makeClient({ current: '/repo-a' });
      bootstrap(setupShell());
      await settle();
      const queue = queueSnapshotFor('/repo-a');
      const attempt = {
        attempt_id: 'a1',
        bead_id: 'W1',
        runner: 'claude',
        status: 'running',
        session_id: 'one'
      };
      queue.queue.attempts = { a1: attempt };
      CLIENT.trigger('worker-queue-snapshot', queue);
      await settle();
      /** @type {HTMLElement} */ (
        document.querySelector('.rtile[data-attempt-id="a1"] .rtile__session')
      ).click();
      CLIENT.sent.length = 0;

      CLIENT.emitConn('closed');
      CLIENT.emitConn('open');
      await settle();
      queue.queue.attempts = { a1: { ...attempt, status, session_id } };
      CLIENT.trigger('worker-queue-snapshot', queue);
      await settle();

      expect(CLIENT.sent).not.toContain('subscribe-session-log');
      if (status === 'running') {
        expect(document.querySelector('.sv')).toBeNull();
      }
    }
  );

  test('async feedback resumes the open transcript at its reading position after the same run returns', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    const queue = queueSnapshotFor('/repo-a');
    queue.queue.attempts = {
      a1: {
        attempt_id: 'a1',
        bead_id: 'W1',
        runner: 'claude',
        status: 'running',
        session_id: 'one'
      }
    };
    CLIENT.trigger('worker-queue-snapshot', queue);
    await settle();
    const session = /** @type {HTMLElement} */ (
      document.querySelector('.rtile[data-attempt-id="a1"] .rtile__session')
    );
    session.click();
    const subscriptions = () =>
      CLIENT.send.mock.calls.filter(
        (/** @type {any[]} */ call) => call[0] === 'subscribe-session-log'
      );
    const previous = subscriptions()[0][1];
    const event = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'again' }] }
    };
    CLIENT.trigger('session-log-snapshot', { ...previous, lines: [event] });
    const body = /** @type {HTMLElement} */ (
      document.querySelector('.sv__body')
    );
    Object.defineProperty(body, 'scrollHeight', { value: 500 });
    body.scrollTop = 42;
    body.dispatchEvent(new Event('scroll'));

    CLIENT.emitConn('closed');
    expect(document.querySelector('.sv')?.textContent).toContain(
      '다시 연결 중'
    );
    CLIENT.emitConn('open');
    await settle();
    CLIENT.trigger('worker-queue-snapshot', { ...queue, root_dir: '/repo-b' });
    expect(subscriptions()).toHaveLength(1);
    CLIENT.trigger('worker-queue-snapshot', queue);
    await settle();

    expect(subscriptions()).toHaveLength(2);
    const next = subscriptions()[1][1];
    expect(next.id).not.toBe(previous.id);
    CLIENT.trigger('session-log-append', { ...next, event });
    expect(body.textContent?.match(/again/g)).toHaveLength(1);
    CLIENT.trigger('session-log-snapshot', { ...next, lines: [event, event] });
    CLIENT.trigger('session-log-append', { ...previous, event });
    CLIENT.trigger('session-log-append', { ...next, event });
    expect(body.textContent?.match(/again/g)).toHaveLength(3);
    expect(body.scrollTop).toBe(42);
    expect(
      document.querySelector('.sv__follow')?.getAttribute('aria-pressed')
    ).toBe('false');
    /** @type {HTMLElement} */ (document.querySelector('.sv__close')).click();
    CLIENT.emitConn('closed');
    CLIENT.emitConn('open');
    await settle();
    CLIENT.trigger('worker-queue-snapshot', queue);
    expect(subscriptions()).toHaveLength(2);
  });

  test('restarts patch sequencing from the reconnected snapshot', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    CLIENT.trigger('worker-queue-snapshot', {
      ...queueSnapshotFor('/repo-a'),
      seq: 7
    });

    CLIENT.emitConn('reconnecting');
    CLIENT.emitConn('open');
    await settle();
    CLIENT.trigger('worker-queue-snapshot', {
      ...queueSnapshotFor('/repo-a'),
      seq: 1
    });
    CLIENT.sent.length = 0;
    CLIENT.trigger('worker-queue-patch', {
      root_dir: '/repo-a',
      seq: 2,
      set: { 'queue/queue': [] },
      unset: []
    });
    await settle();

    expect(waitingRowCount()).toBe(0);
    expect(CLIENT.sent).not.toContain('subscribe-worker-queue');
  });

  test('subscribes the worker queue again on the new socket', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    CLIENT.sent.length = 0;

    CLIENT.emitConn('reconnecting');
    CLIENT.emitConn('open');
    await settle();

    expect(CLIENT.sent).toContain('subscribe-worker-queue');
  });

  test('restores the workspace before subscribing the worker queue', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    CLIENT.sent.length = 0;

    CLIENT.emitConn('reconnecting');
    CLIENT.emitConn('open');
    await settle();

    const restore_at = CLIENT.sent.indexOf('set-workspace');
    const subscribe_at = CLIENT.sent.indexOf('subscribe-worker-queue');
    expect(restore_at).toBeGreaterThanOrEqual(0);
    expect(subscribe_at).toBeGreaterThan(restore_at);
  });
});

describe('worker-queue keyed patches', () => {
  test('clears the worker pause notice when a patch confirms the stop', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    const initial = queueSnapshotFor('/repo-a');
    const attempt = {
      attempt_id: 'a1',
      bead_id: 'W1',
      status: 'running',
      session_id: 'sid',
      started_at: Date.now()
    };
    initial.queue.attempts = { a1: attempt };
    CLIENT.trigger('worker-queue-snapshot', initial);
    await settle();
    CLIENT.send.mockResolvedValueOnce({
      paused: false,
      phase: 'signaled',
      reason: 'hub_runner_stopping'
    });
    const notice = () =>
      document.querySelector('#worker-root .action-feedback');

    /** @type {HTMLButtonElement} */ (
      document.querySelector('#worker-root .rtile__pause')
    ).click();
    await settle();
    const waiting = notice()?.textContent;
    CLIENT.trigger('worker-queue-patch', {
      root_dir: '/repo-a',
      seq: 2,
      set: { 'attempts/a1': { ...attempt, status: 'paused' } },
      unset: []
    });
    await settle();

    expect(waiting).toBe('일시정지 중…');
    expect(notice()).toBeNull();
  });

  test.each(['/repo-a', null])(
    'renders a patch with workspace selection %s',
    async (current) => {
      CLIENT = makeClient({ current });
      bootstrap(setupShell());
      await settle();
      CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
      await settle();

      CLIENT.trigger('worker-queue-patch', {
        root_dir: '/repo-a',
        seq: 2,
        set: { 'queue/queue': [{ bead_id: 'W1' }, { bead_id: 'W2' }] },
        unset: []
      });
      await settle();

      expect(waitingRowCount()).toBe(2);
    }
  );

  test('drops another workspace patch before checking its sequence', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
    CLIENT.sent.length = 0;

    CLIENT.trigger('worker-queue-patch', {
      root_dir: '/repo-b',
      seq: 9,
      set: { 'queue/queue': [] },
      unset: []
    });
    await settle();

    expect(waitingRowCount()).toBe(1);
    expect(CLIENT.sent).not.toContain('subscribe-worker-queue');
  });

  test('waits for a recovery snapshot across repeated mismatched patches', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
    CLIENT.sent.length = 0;

    for (const seq of [3, 4, 5]) {
      CLIENT.trigger('worker-queue-patch', {
        root_dir: '/repo-a',
        seq,
        set: {},
        unset: []
      });
      await settle();
    }

    expect(
      CLIENT.sent.filter((/** @type {string} */ type) =>
        type.endsWith('worker-queue')
      )
    ).toEqual(['unsubscribe-worker-queue', 'subscribe-worker-queue']);
    expect(waitingRowCount()).toBe(1);
    expect(
      document.querySelector('#worker-root [role="status"] time')
    ).not.toBeNull();
    expect(
      document.querySelector('#worker-pane-queue')?.closest('[inert]')
    ).not.toBeNull();
    /** @type {HTMLElement} */ (document.querySelector('.worker-play')).click();
    expect(CLIENT.sent).not.toContain('worker-automation-toggle');
  });

  test('shows a fatal error and releases a rejected recovery subscription', async () => {
    CLIENT = makeClient({ current: '/repo-a' });
    bootstrap(setupShell());
    await settle();
    CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
    CLIENT.send
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('worker recovery rejected'));

    CLIENT.trigger('worker-queue-patch', {
      root_dir: '/repo-a',
      seq: 3,
      set: {},
      unset: []
    });
    await settle();

    expect(document.querySelector('#fatal-error-dialog[open]')).not.toBeNull();
    expect(document.querySelector('#fatal-error-title')?.textContent).toBe(
      'Failed to load worker'
    );
    expect(document.querySelector('#fatal-error-message')?.textContent).toBe(
      'worker recovery rejected'
    );

    CLIENT.sent.length = 0;
    window.location.hash = '#/adr';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await settle();

    expect(CLIENT.sent).not.toContain('unsubscribe-worker-queue');
  });

  test.each([1, 3])(
    'resubscribes once after mismatched seq %i and renders recovered patches',
    async (seq) => {
      CLIENT = makeClient({ current: '/repo-a' });
      bootstrap(setupShell());
      await settle();
      CLIENT.trigger('worker-queue-snapshot', queueSnapshotFor('/repo-a'));
      await settle();
      CLIENT.sent.length = 0;

      CLIENT.trigger('worker-queue-patch', {
        root_dir: '/repo-a',
        seq,
        set: {},
        unset: []
      });
      await settle();
      const retained_count = waitingRowCount();
      CLIENT.trigger('worker-queue-snapshot', {
        ...queueSnapshotFor('/repo-a'),
        seq: 1
      });
      CLIENT.trigger('worker-queue-patch', {
        root_dir: '/repo-a',
        seq: 2,
        set: { 'queue/queue': [{ bead_id: 'W1' }, { bead_id: 'W2' }] },
        unset: []
      });
      await settle();

      expect(retained_count).toBe(1);
      expect(
        document.querySelector('#worker-pane-queue')?.closest('[inert]')
      ).toBeNull();
      expect(
        CLIENT.sent.filter((/** @type {string} */ type) =>
          type.endsWith('worker-queue')
        )
      ).toEqual(['unsubscribe-worker-queue', 'subscribe-worker-queue']);
      expect(waitingRowCount()).toBe(2);
    }
  );
});

test('requests summary format on both queue channels with issue detail open', async () => {
  CLIENT = makeClient({ current: '/repo-a' });
  window.location.hash = '#/monitor?issue=W1';
  bootstrap(setupShell());
  await settle();
  const frames = CLIENT.send.mock.calls;

  expect(frames).toContainEqual([
    'subscribe-monitor-pipeline',
    expect.objectContaining({ format: 'summary' })
  ]);
  expect(frames).toContainEqual([
    'subscribe-worker-queue',
    expect.objectContaining({ format: 'summary' })
  ]);
});

test('requests summary queue subscriptions when settings and issue detail are open', async () => {
  CLIENT = makeClient({ current: '/repo-a' });
  window.location.hash = '#/adr?issue=W1';
  bootstrap(setupShell());
  await settle();
  const settings = /** @type {HTMLButtonElement} */ (
    document.getElementById('display-settings-btn')
  );
  settings.click();
  await settle();
  CLIENT.send.mockClear();

  CLIENT.emitConn('reconnecting');
  CLIENT.emitConn('open');
  await settle();

  expect(document.querySelector('#settings-dialog[open]')).not.toBeNull();
  expect(document.querySelector('#detail-panel:not([hidden])')).not.toBeNull();
  const subscriptions = CLIENT.send.mock.calls.filter(
    (/** @type {[string, any]} */ [type]) =>
      type === 'subscribe-monitor-pipeline' || type === 'subscribe-worker-queue'
  );
  expect(subscriptions).toEqual(
    expect.arrayContaining([
      [
        'subscribe-monitor-pipeline',
        expect.objectContaining({ format: 'summary' })
      ],
      ['subscribe-worker-queue', expect.objectContaining({ format: 'summary' })]
    ])
  );
});
