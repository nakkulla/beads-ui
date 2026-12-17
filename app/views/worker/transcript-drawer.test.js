import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createLiveSessionLogs } from '../../data/live-session-logs.js';
import { createSessionLogStore } from '../../data/session-log-store.js';
import { createTranscriptDrawer } from './transcript-drawer.js';

/** @type {HTMLElement} */
let mount;
/** @type {ReturnType<typeof createSessionLogStore>} */
let store;
/** @type {Array<{ type: string, payload: any }>} */
let sends;

/**
 * @returns {(type: string, payload?: unknown) => Promise<any>}
 */
function mockTransport() {
  return (type, payload) => {
    sends.push({ type, payload: /** @type {any} */ (payload) });
    return Promise.resolve({ ok: true });
  };
}

const READ_EVENT = {
  type: 'assistant',
  message: {
    content: [
      {
        type: 'tool_use',
        id: 't1',
        name: 'Read',
        input: { file_path: '/repo/server/auth.js' }
      }
    ]
  }
};
const TEXT_EVENT = {
  type: 'assistant',
  message: {
    content: [{ type: 'text', text: 'issueToken 경로를 구현합니다.' }]
  }
};
const RESULT_EVENT = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'DONE'
};

/**
 * One `tool_use` block; `id` pairs it with {@link toolResult}.
 *
 * @param {string} id
 * @param {string} name
 */
function toolUse(id, name = 'Read') {
  return {
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id,
          name,
          input: { file_path: `/repo/${id}.js` }
        }
      ]
    }
  };
}

/**
 * The `tool_result` that closes a {@link toolUse}.
 *
 * @param {string} id
 */
function toolResult(id) {
  return {
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]
    }
  };
}

beforeEach(() => {
  document.body.innerHTML = '<div id="drawer"></div>';
  mount = /** @type {HTMLElement} */ (document.getElementById('drawer'));
  store = createSessionLogStore();
  sends = [];
});

describe('transcript drawer', () => {
  test('feedback lifetime preserves a read error when the session ends on a disconnected socket', () => {
    const attempt = {
      attempt_id: 'a',
      bead_id: 'B',
      status: 'running',
      session_id: 's',
      runner: 'claude'
    };
    const logs = createLiveSessionLogs({
      connectedRoot: () => '/one',
      queueFor: () => ({ attempts: { a: attempt } }),
      send: mockTransport()
    });
    const drawer = createTranscriptDrawer(mount, {
      sessionLogStore: logs.store
    });
    drawer.open({
      attempt_id: 'a',
      meta: { status: 'running', session_id: 's' }
    });
    logs.snapshot({ ...sends[0].payload, lines: [], read_error: 'unreadable' });

    logs.pause();
    attempt.status = 'done';
    logs.refresh(false);
    const text = mount.textContent;
    drawer.destroy();

    expect(text).toContain('읽지 못');
    expect(text).not.toContain('세션 로그 없음');
  });
  test('async feedback distinguishes a pending snapshot, a live empty log and its first event', () => {
    const drawer = createTranscriptDrawer(mount, { sessionLogStore: store });

    drawer.open({ attempt_id: 'live', meta: { status: 'running' } });
    const pending = mount.textContent;
    const busy = mount.querySelector('.sv__body')?.getAttribute('aria-busy');
    store.set('live', []);
    const waiting = mount.textContent;
    store.append('live', TEXT_EVENT);

    expect(busy).toBe('true');
    expect(pending).toContain('세션 로그 불러오는 중');
    expect(waiting).toContain('첫 기록');
    expect(mount.textContent).not.toContain('첫 기록');
    expect(mount.querySelector('.sv__as')?.textContent).toContain('issueToken');
    drawer.destroy();
  });

  test('async feedback reports a settled empty session separately from hidden events', () => {
    const drawer = createTranscriptDrawer(mount, { sessionLogStore: store });
    drawer.open({ attempt_id: 'done', meta: { status: 'running' } });
    store.set('done', []);

    drawer.updateMeta({ status: 'done' });
    const empty = mount.textContent;
    store.set('done', [{ type: 'unknown' }]);

    expect(empty).toContain('세션 로그 없음');
    expect(mount.textContent).toContain('표시할 기록 없음');
    drawer.destroy();
  });

  test('async feedback retries an unreadable subscription with a fresh wire id and isolates expiry', () => {
    const logs = createLiveSessionLogs({
      connectedRoot: () => '/repo',
      queueFor: () => null,
      send: mockTransport()
    });
    const drawer = createTranscriptDrawer(mount, {
      sessionLogStore: logs.store
    });
    drawer.open({ attempt_id: 'a' });
    const first = sends[0].payload;

    logs.snapshot({ ...first, lines: [], read_error: 'unreadable' });
    const error = mount.textContent;
    mount
      .querySelector('button.sv__reload')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const next = sends.at(-1)?.payload;
    logs.snapshot({ ...first, lines: [TEXT_EVENT] });
    logs.snapshot({ ...next, lines: [], expired: true });

    expect(error).toContain('읽지 못');
    expect(next.id).not.toBe(first.id);
    expect(mount.textContent).toContain('만료');
    expect(mount.textContent).not.toContain('issueToken');
    expect(mount.querySelector('.sv__reload')).toBeNull();
    drawer.destroy();
  });

  test('async feedback ends a delayed subscription only on its own snapshot or close', () => {
    vi.useFakeTimers();
    const logs = createLiveSessionLogs({
      connectedRoot: () => '/repo',
      queueFor: () => null,
      send: mockTransport()
    });
    const drawer = createTranscriptDrawer(mount, {
      sessionLogStore: logs.store
    });
    try {
      drawer.open({ attempt_id: 'a' });
      drawer.open({ attempt_id: 'b' });

      logs.snapshot({ ...sends[0].payload, lines: [TEXT_EVENT] });
      vi.advanceTimersByTime(30000);
      const delayed = mount.querySelector('.sv__reload');
      drawer.close();
      vi.advanceTimersByTime(30000);

      expect(delayed).not.toBeNull();
      expect(mount.textContent).toBe('');
    } finally {
      drawer.destroy();
      vi.useRealTimers();
    }
  });

  test('open() subscribes and renders the persisted (Done) log', () => {
    // A Done session: its log is already in the store (from the snapshot push).
    store.set('session-log:att-1', [TEXT_EVENT, READ_EVENT, RESULT_EVENT]);

    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({
      attempt_id: 'att-1',
      meta: { runner: 'claude', model: 'opus' }
    });

    // Subscribed via the ws transport.
    expect(sends.find((s) => s.type === 'subscribe-session-log')).toMatchObject(
      {
        payload: { id: 'session-log:att-1', attempt_id: 'att-1' }
      }
    );
    // Rendered the drawer with an id bar + the three line kinds.
    expect(mount.querySelector('.sv__id')?.textContent).toContain('att-1');
    expect(mount.querySelector('.sv__as')?.textContent).toContain('issueToken');
    const tool = mount.querySelector('.sv__tool');
    expect(tool?.textContent).toContain('Read');
    expect(tool?.textContent).toContain('/repo/server/auth.js');
    expect(mount.querySelector('.sv__result--ok')).toBeTruthy();
    expect(drawer.isOpen()).toBe(true);
  });

  test('live append re-renders with the new line', () => {
    store.set('session-log:att-2', [TEXT_EVENT]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-2' });
    expect(mount.querySelectorAll('.sv__tool')).toHaveLength(0);

    // A server append push lands in the store → drawer follows live.
    store.append('session-log:att-2', READ_EVENT);
    expect(mount.querySelectorAll('.sv__tool')).toHaveLength(1);
    store.append('session-log:att-2', RESULT_EVENT);
    expect(mount.querySelector('.sv__result--ok')).toBeTruthy();
  });

  test('tool line click expands input/output', () => {
    store.set('session-log:att-3', [READ_EVENT]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-3' });
    const tool = /** @type {HTMLElement} */ (mount.querySelector('.sv__tool'));
    expect(mount.querySelector('.sv__tool-expand')).toBeFalsy();
    tool.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(mount.querySelector('.sv__tool--expanded')).toBeTruthy();
    expect(mount.querySelector('.sv__tool-expand')?.textContent).toContain(
      'auth.js'
    );
  });

  test('follow pill toggles OFF on click', () => {
    store.set('session-log:att-4', [TEXT_EVENT]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-4' });
    const pill = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__follow')
    );
    expect(pill.classList.contains('sv__follow--on')).toBe(true);
    pill.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(
      mount.querySelector('.sv__follow')?.classList.contains('sv__follow--on')
    ).toBe(false);
  });

  test('shows the session id short (first 8) and copies the full value on click (§2)', async () => {
    store.set('session-log:att-9', [TEXT_EVENT]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    });
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({
      attempt_id: 'att-9',
      meta: { session_id: 'sid-abcdef123456' }
    });

    const sid = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__session')
    );
    expect(sid).not.toBeNull();
    // Short display = first 8 chars; the full value rides the title attribute.
    expect(sid.textContent).toContain('sid-abcd');
    expect(sid.getAttribute('title')).toBe('sid-abcdef123456');

    sid.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('sid-abcdef123456');
  });

  test('updateMeta refreshes an already-open bar with a late-arriving session id (§2)', () => {
    store.set('session-log:att-10', [TEXT_EVENT]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    // Opened before the session id arrives (stream first event lands later).
    drawer.open({ attempt_id: 'att-10', meta: { runner: 'claude' } });
    expect(mount.querySelector('.sv__session')).toBeNull();

    drawer.updateMeta({ runner: 'claude', session_id: 'sid-late01xy' });
    const sid = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__session')
    );
    expect(sid).not.toBeNull();
    expect(sid.getAttribute('title')).toBe('sid-late01xy');
  });

  test('a live attempt shows the heartbeat and how long ago it moved', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T00:00:00Z'));
    store.set('session-log:att-live', [TEXT_EVENT], Date.now() - 3000);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-live', meta: { status: 'running' } });

    expect(mount.querySelector('.sv__live-dot')).toBeTruthy();
    expect(mount.querySelector('.sv__live-ago')?.textContent).toContain(
      '3초 전'
    );
    drawer.destroy();
    vi.useRealTimers();
  });

  test('a snapshot-only attempt shows no heartbeat', () => {
    store.set('session-log:att-done2', [TEXT_EVENT, RESULT_EVENT], 1);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-done2', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__live-dot')).toBeFalsy();
    expect(mount.querySelector('.sv__live-ago')).toBeFalsy();
  });

  test('the elapsed label advances while the session is quiet', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T00:00:00Z'));
    store.set('session-log:att-quiet', [TEXT_EVENT], Date.now());
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-quiet', meta: { status: 'running' } });
    expect(mount.querySelector('.sv__live-ago')?.textContent).toContain('0초');

    // No new event lands — only time passes.
    vi.advanceTimersByTime(7000);

    expect(mount.querySelector('.sv__live-ago')?.textContent).toContain(
      '7초 전'
    );
    drawer.destroy();
    vi.useRealTimers();
  });

  test('a running→done meta refresh drops the heartbeat and its timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T00:00:00Z'));
    store.set('session-log:att-fin', [TEXT_EVENT], Date.now());
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-fin', meta: { status: 'running' } });
    expect(mount.querySelector('.sv__live-dot')).toBeTruthy();

    drawer.updateMeta({ status: 'done' });

    expect(mount.querySelector('.sv__live-dot')).toBeFalsy();
    expect(vi.getTimerCount()).toBe(0);
    drawer.destroy();
    vi.useRealTimers();
  });

  test('close() releases the heartbeat timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T00:00:00Z'));
    store.set('session-log:att-t', [TEXT_EVENT], Date.now());
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-t', meta: { status: 'running' } });
    expect(vi.getTimerCount()).toBe(1);

    drawer.close();

    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  test('pins the unfinished tool line to the drawer foot', () => {
    store.set('session-log:att-now', [TEXT_EVENT, toolUse('t9', 'Bash')]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-now', meta: { status: 'running' } });

    const now = mount.querySelector('.sv__now');
    expect(now?.textContent).toContain('Bash');
  });

  test('unpins the tool line once its result arrives', () => {
    store.set('session-log:att-now2', [TEXT_EVENT, toolUse('t9', 'Bash')]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-now2', meta: { status: 'running' } });
    expect(mount.querySelector('.sv__now')).toBeTruthy();

    store.append('session-log:att-now2', toolResult('t9'));

    expect(mount.querySelector('.sv__now')).toBeFalsy();
  });

  test('pins nothing once the attempt stops being live', () => {
    store.set('session-log:att-stop', [TEXT_EVENT, toolUse('t9', 'Bash')]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-stop', meta: { status: 'running' } });
    expect(mount.querySelector('.sv__now')).toBeTruthy();

    // The attempt finished (or was paused) while its last tool never reported.
    drawer.updateMeta({ status: 'done' });

    expect(mount.querySelector('.sv__now')).toBeFalsy();
    drawer.destroy();
  });

  test('treats an empty tool output as finished, not pending', () => {
    store.set('session-log:att-empty', [
      toolUse('t1', 'Bash'),
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: '' }]
        }
      }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-empty', meta: { status: 'running' } });

    expect(mount.querySelector('.sv__now')).toBeFalsy();
    drawer.destroy();
  });

  test('finds the still-open tool when a later one finished first', () => {
    store.set('session-log:att-par', [
      toolUse('slow', 'Bash'),
      toolUse('fast', 'Grep'),
      toolResult('fast')
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-par', meta: { status: 'running' } });

    expect(mount.querySelector('.sv__now')?.textContent).toContain('Bash');
    drawer.destroy();
  });

  test('folds a run of 5+ same-tool lines into one group', () => {
    /** @type {unknown[]} */
    const lines = [];
    for (let i = 0; i < 6; i += 1) {
      lines.push(toolUse(`r${i}`, 'Read'), toolResult(`r${i}`));
    }
    store.set('session-log:att-fold', lines);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-fold' });

    const group = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__group')
    );
    expect(group?.textContent).toContain('Read');
    expect(group?.textContent).toContain('6');
    expect(mount.querySelectorAll('.sv__tool')).toHaveLength(0);
  });

  test('folds a run of identical delegation activity lines', () => {
    const base = {
      schema: 'codex-delegation-monitor-v1',
      attempt_id: 'att-delegation-fold',
      launch_id: 'launch-1',
      provider: 'codex',
      role: 'implementation',
      model: 'gpt-5.6-sol',
      thread_id: 'thread-1',
      turn_id: 'turn-1',
      recorded_at: 1
    };
    /** @type {unknown[]} */
    const lines = [];
    for (let i = 0; i < 6; i += 1) {
      const item = {
        id: `i${i}`,
        kind: 'activity',
        activity: 'command_execution'
      };
      lines.push(
        { ...base, event: { type: 'item.started', item } },
        {
          ...base,
          event: {
            type: 'item.completed',
            item: { ...item, status: 'completed' }
          }
        }
      );
    }
    store.set('session-log:att-delegation-fold:launch-1', lines);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'att-delegation-fold',
      launch_id: 'launch-1'
    });

    const group = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__group')
    );
    expect(group?.textContent).toContain('명령 실행 · 완료');
    expect(group?.textContent).toContain('6');
    expect(mount.querySelectorAll('.sv__tool')).toHaveLength(0);
  });

  test('a folded group expands on click', () => {
    /** @type {unknown[]} */
    const lines = [];
    for (let i = 0; i < 5; i += 1) {
      lines.push(toolUse(`r${i}`, 'Read'), toolResult(`r${i}`));
    }
    store.set('session-log:att-fold2', lines);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-fold2' });

    /** @type {HTMLElement} */ (
      mount.querySelector('.sv__group')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mount.querySelectorAll('.sv__tool')).toHaveLength(5);
  });

  test('a run of 4 stays unfolded', () => {
    /** @type {unknown[]} */
    const lines = [];
    for (let i = 0; i < 4; i += 1) {
      lines.push(toolUse(`r${i}`, 'Read'), toolResult(`r${i}`));
    }
    store.set('session-log:att-fold3', lines);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-fold3' });

    expect(mount.querySelector('.sv__group')).toBeFalsy();
    expect(mount.querySelectorAll('.sv__tool')).toHaveLength(4);
  });

  test('close() unsubscribes and clears the mount', () => {
    store.set('session-log:att-5', [TEXT_EVENT]);
    let closed = false;
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store,
      onClose: () => {
        closed = true;
      }
    });
    drawer.open({ attempt_id: 'att-5' });
    drawer.close();
    expect(
      sends.find((s) => s.type === 'unsubscribe-session-log')
    ).toMatchObject({ payload: { id: 'session-log:att-5' } });
    expect(mount.querySelector('.sv')).toBeFalsy();
    expect(drawer.isOpen()).toBe(false);
    expect(closed).toBe(true);
  });

  test('unsubscribes the prior subscription when a row switch replaces it', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-1' });
    drawer.open({ attempt_id: 'att-1', launch_id: 'launch-1' });

    expect(sends).toEqual([
      {
        type: 'subscribe-session-log',
        payload: { id: 'session-log:att-1', attempt_id: 'att-1' }
      },
      {
        type: 'unsubscribe-session-log',
        payload: { id: 'session-log:att-1' }
      },
      {
        type: 'subscribe-session-log',
        payload: {
          id: 'session-log:att-1:launch-1',
          attempt_id: 'att-1',
          launch_id: 'launch-1'
        }
      }
    ]);
  });

  test('uses one delegation subscription id for subscribe close and reopen', () => {
    const subscription_id = 'session-log:att-1:launch-1';
    store.set(subscription_id, [TEXT_EVENT]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-1', launch_id: 'launch-1' });
    drawer.close();
    drawer.open({ attempt_id: 'att-1', launch_id: 'launch-1' });

    expect(sends).toEqual([
      {
        type: 'subscribe-session-log',
        payload: {
          id: subscription_id,
          attempt_id: 'att-1',
          launch_id: 'launch-1'
        }
      },
      { type: 'unsubscribe-session-log', payload: { id: subscription_id } },
      {
        type: 'subscribe-session-log',
        payload: {
          id: subscription_id,
          attempt_id: 'att-1',
          launch_id: 'launch-1'
        }
      }
    ]);
    expect(mount.querySelector('.sv__as')?.textContent).toContain('issueToken');
  });

  test('shows delegation identity instead of the outer attempt id', () => {
    store.set('session-log:att-1:launch-1', [TEXT_EVENT]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'att-1',
      launch_id: 'launch-1',
      meta: {
        role: 'implementation',
        model: 'gpt-5.6-sol',
        effort: 'high',
        session_id: 'session-1234567890'
      }
    });

    expect(mount.querySelector('.sv__id')?.textContent).toBe('implementation');
    expect(mount.querySelector('.sv__head')?.textContent).not.toContain(
      'att-1'
    );
    expect(mount.querySelector('.sv__session')?.textContent).toContain(
      'session-'
    );
    expect(mount.querySelector('.sv__session')?.getAttribute('title')).toBe(
      'session-1234567890'
    );
    expect(mount.querySelector('.sv__meta')?.textContent).toBe(
      'gpt-5.6-sol · high'
    );
    expect(
      mount.querySelector('[data-seam="attempt-prompt-toggle"]')
    ).toBeNull();
  });

  test('hides the attempt prompt toggle when opened with hide_prompt', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'analysis-1', hide_prompt: true });

    expect(
      mount.querySelector('[data-seam="attempt-prompt-toggle"]')
    ).toBeNull();
    expect(mount.querySelector('.sv__id')?.textContent).toContain('analysis-1');
  });

  test('renders the attempt prompt toggle for an ordinary attempt', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-1' });

    expect(
      mount.querySelector('[data-seam="attempt-prompt-toggle"]')
    ).not.toBeNull();
  });

  test('renders delegation messages reasoning activity and terminal events', () => {
    const base = {
      schema: 'codex-delegation-monitor-v1',
      attempt_id: 'att-1',
      launch_id: 'launch-1',
      provider: 'codex',
      role: 'implementation',
      model: 'gpt-5.6-sol',
      thread_id: 'thread-1',
      turn_id: 'turn-1',
      recorded_at: 1
    };
    store.set('session-log:att-1:launch-1', [
      {
        ...base,
        event: {
          type: 'item.completed',
          item: { id: 'i1', kind: 'agent_message', text: '위임 응답' }
        }
      },
      {
        ...base,
        event: {
          type: 'item.completed',
          item: { id: 'i2', kind: 'reasoning', text: '위임 판단' }
        }
      },
      {
        ...base,
        event: {
          type: 'item.completed',
          item: {
            id: 'i3',
            kind: 'activity',
            activity: 'file_change',
            status: 'completed'
          }
        }
      },
      { ...base, event: { type: 'turn.completed', status: 'completed' } }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-1', launch_id: 'launch-1' });

    expect(mount.querySelector('.sv__as')?.textContent).toContain('위임 응답');
    expect(mount.querySelector('.sv__think')?.textContent).toContain(
      '위임 판단'
    );
    expect(mount.querySelector('.sv__tool')?.textContent).toContain(
      '파일 변경 · 완료'
    );
    expect(mount.querySelector('.sv__result--ok')?.textContent).toContain(
      'DONE'
    );
  });
});

/**
 * One `tool_use` block with an arbitrary input payload.
 *
 * @param {string} id
 * @param {string} name
 * @param {Record<string, unknown>} input
 */
function toolWith(id, name, input) {
  return {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id, name, input }]
    }
  };
}

/**
 * The `tool_result` that closes a {@link toolWith} with a chosen body.
 *
 * @param {string} id
 * @param {string} content
 */
function resultWith(id, content) {
  return {
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, content }]
    }
  };
}

/**
 * A claude `thinking` content block.
 *
 * @param {string} text
 */
function thinking(text) {
  return {
    type: 'assistant',
    message: { content: [{ type: 'thinking', thinking: text }] }
  };
}

describe('transcript drawer — 마크다운·thinking·멀티라인 (UI-dixx 변경 1·2)', () => {
  test('renders an assistant line as markdown DOM', () => {
    store.set('session-log:att-md', [
      {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: '## 결론\n\n**머지 가능** 상태.' }]
        }
      }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-md' });

    expect(mount.querySelector('.sv__as h2')?.textContent).toContain('결론');
    expect(mount.querySelector('.sv__as strong')?.textContent).toContain(
      '머지 가능'
    );
  });

  test('renders the result body as markdown and keeps its verdict glyph', () => {
    store.set('session-log:att-md2', [
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '**완료** — 검증 통과'
      }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-md2' });

    const res = mount.querySelector('.sv__result--ok');
    expect(res?.textContent).toContain('✓');
    expect(res?.querySelector('strong')?.textContent).toContain('완료');
  });

  test('keeps the failure glyph and colour on an errored result', () => {
    store.set('session-log:att-md3', [
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: '**실패** — tsc'
      }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-md3' });

    const res = mount.querySelector('.sv__result--fail');
    expect(res?.textContent).toContain('✗');
    expect(res?.querySelector('strong')?.textContent).toContain('실패');
  });

  test('shows a thinking line as its first line and expands on click', () => {
    store.set('session-log:att-th', [thinking('첫 줄 판단\n둘째 줄 세부')]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-th' });

    const think = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__think')
    );
    expect(think.textContent).toContain('💭');
    expect(think.textContent).toContain('첫 줄 판단');
    expect(think.textContent).not.toContain('둘째 줄 세부');

    think.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mount.querySelector('.sv__think-expand')?.textContent).toContain(
      '둘째 줄 세부'
    );
  });

  test('keeps a thinking line out of the tool fold groups', () => {
    /** @type {unknown[]} */
    const lines = [];
    for (let i = 0; i < 6; i += 1) {
      lines.push(toolUse(`r${i}`, 'Read'), toolResult(`r${i}`));
    }
    lines.push(thinking('중간 판단'));
    store.set('session-log:att-th2', lines);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-th2' });

    expect(mount.querySelector('.sv__group')).toBeTruthy();
    expect(mount.querySelector('.sv__think')?.textContent).toContain(
      '중간 판단'
    );
  });

  test('shows a multi-line Bash command as its first line plus a line-count badge', () => {
    store.set('session-log:att-bash', [
      toolWith('b1', 'Bash', {
        command: 'cat <<EOF > /tmp/x\nline two\nline three\nEOF'
      })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-bash' });

    expect(mount.querySelector('.sv__tool-detail')?.textContent).toContain(
      'cat <<EOF'
    );
    expect(mount.querySelector('.sv__tool-detail')?.textContent).not.toContain(
      'line two'
    );
    expect(mount.querySelector('.sv__tool-more')?.textContent).toContain(
      '⋯ 4줄'
    );
  });

  test('expands a Bash line to the verbatim command, not its input JSON', () => {
    store.set('session-log:att-bash2', [
      toolWith('b1', 'Bash', { command: 'echo one\necho two' }),
      resultWith('b1', 'one\ntwo')
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-bash2' });

    /** @type {HTMLElement} */ (mount.querySelector('.sv__tool')).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );

    const body = mount.querySelector('.sv__tool-expand')?.textContent || '';
    expect(body).toContain('echo one\necho two');
    expect(body).not.toContain('"command"');
    expect(body).toContain('출력');
  });

  test('pairs the pending tool with the latest thinking in the 지금 bar', () => {
    store.set('session-log:att-now-th', [
      thinking('테스트 먼저 돌린다\n세부'),
      toolWith('b1', 'Bash', { command: 'npm test' })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-now-th', meta: { status: 'running' } });

    expect(mount.querySelector('.sv__now-name')?.textContent).toContain('Bash');
    const think = mount.querySelector('.sv__now-think')?.textContent || '';
    expect(think).toContain('테스트 먼저 돌린다');
    expect(think).not.toContain('세부');
    drawer.destroy();
  });

  test('shows the 지금 bar for a latest thinking with no pending tool', () => {
    store.set('session-log:att-now-th2', [
      toolWith('b1', 'Bash', { command: 'npm test' }),
      resultWith('b1', 'ok'),
      thinking('결과 읽는 중')
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-now-th2', meta: { status: 'running' } });

    expect(mount.querySelector('.sv__now')).toBeTruthy();
    expect(mount.querySelector('.sv__now-name')).toBeFalsy();
    expect(mount.querySelector('.sv__now-think')?.textContent).toContain(
      '결과 읽는 중'
    );
    drawer.destroy();
  });

  test('shows no 지금 bar for a finished session with thinking', () => {
    store.set('session-log:att-now-th3', [thinking('끝난 세션 판단')]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-now-th3', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__now')).toBeFalsy();
  });
});

/**
 * A TaskCreate tool_use whose input carries only subject/activeForm — the
 * real shape (no taskId until the tool_result comes back).
 *
 * @param {string} id
 * @param {string} subject
 * @param {string} activeForm
 */
function taskCreate(id, subject, activeForm) {
  return toolWith(id, 'TaskCreate', { subject, activeForm });
}

/**
 * A TaskUpdate tool_use whose input carries only taskId/status.
 *
 * @param {string} id
 * @param {number} taskId
 * @param {string} status
 */
function taskUpdate(id, taskId, status) {
  return toolWith(id, 'TaskUpdate', { taskId, status });
}

describe('transcript drawer — 현재 단계 칩 (UI-dixx 변경 3)', () => {
  test('1층: shows the last phase/gate line as an exact stage chip', () => {
    store.set('session-log:att-chip1', [
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Phase 1/3 · 파서 확장' }] }
      },
      {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'Phase 2/3 · 드로어 렌더' }]
        }
      }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip1', meta: { status: 'done' } });

    const chip = mount.querySelector('.sv__stage');
    expect(chip?.textContent).toContain('Phase 2/3');
    expect(chip?.classList.contains('sv__stage--guess')).toBe(false);
  });

  test('2층: shows the in_progress task activeForm resolved through Task #N', () => {
    store.set('session-log:att-chip2', [
      taskCreate('c1', '파서 확장', '파서 확장하는 중'),
      resultWith('c1', 'Task #1 created: 파서 확장'),
      taskUpdate('u1', 1, 'in_progress')
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip2', meta: { status: 'done' } });

    const chip = mount.querySelector('.sv__stage');
    expect(chip?.textContent).toContain('파서 확장하는 중');
    expect(chip?.classList.contains('sv__stage--guess')).toBe(false);
  });

  test('2층: falls through to the lower tier once the task completes', () => {
    store.set('session-log:att-chip3', [
      taskCreate('c1', '파서 확장', '파서 확장하는 중'),
      resultWith('c1', 'Task #1 created: 파서 확장'),
      taskUpdate('u1', 1, 'in_progress'),
      taskUpdate('u2', 1, 'completed'),
      toolWith('e1', 'Edit', {
        file_path: '/a.js',
        old_string: 'a',
        new_string: 'b'
      })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip3', meta: { status: 'done' } });

    const chip = mount.querySelector('.sv__stage');
    expect(chip?.textContent).toContain('~ 구현 중');
    expect(chip?.classList.contains('sv__stage--guess')).toBe(true);
  });

  test('2층: ignores a TaskCreate whose tool_result never carried a Task #N', () => {
    store.set('session-log:att-chip4', [
      taskCreate('c1', '파서 확장', '파서 확장하는 중'),
      taskUpdate('u1', 1, 'in_progress'),
      toolWith('r1', 'Read', { file_path: '/a.js' })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip4', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')?.textContent).toContain(
      '~ 탐색 중'
    );
  });

  test('3층: the majority bucket beats a single more-recent signal', () => {
    /** @type {unknown[]} */
    const lines = [];
    for (let i = 0; i < 6; i += 1) {
      lines.push(toolWith(`g${i}`, 'Grep', { pattern: `p${i}` }));
    }
    lines.push(
      toolWith('e1', 'Edit', {
        file_path: '/a.js',
        old_string: 'a',
        new_string: 'b'
      })
    );
    store.set('session-log:att-chip5', lines);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip5', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')?.textContent).toContain(
      '~ 탐색 중'
    );
  });

  test('3층: a tie resolves to the more recent signal', () => {
    store.set('session-log:att-chip6', [
      toolWith('e1', 'Edit', {
        file_path: '/a.js',
        old_string: 'a',
        new_string: 'b'
      }),
      toolWith('e2', 'Write', { file_path: '/b.js', content: 'x' }),
      toolWith('r1', 'Read', { file_path: '/c.js' }),
      toolWith('r2', 'Grep', { pattern: 'q' })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip6', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')?.textContent).toContain(
      '~ 탐색 중'
    );
  });

  test('3층: a single verification bucket reads 검증 중', () => {
    store.set('session-log:att-chip7', [
      toolWith('b1', 'Bash', { command: 'npm test' })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip7', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')?.textContent).toContain(
      '~ 검증 중'
    );
  });

  test('3층: a PR/publish bucket reads PR/게시 중', () => {
    store.set('session-log:att-chip8', [
      toolWith('b1', 'Bash', { command: 'gh pr create --base main' })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip8', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')?.textContent).toContain(
      '~ PR/게시 중'
    );
  });

  test('3층: no bucket signal hides the chip', () => {
    store.set('session-log:att-chip9', [
      toolWith('b1', 'Bash', { command: 'echo hi' }),
      TEXT_EVENT
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip9', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')).toBeFalsy();
  });

  test('층간 우선순위: an exact tier-1 signal wins over task and activity', () => {
    store.set('session-log:att-chip10', [
      taskCreate('c1', '파서 확장', '파서 확장하는 중'),
      resultWith('c1', 'Task #1 created'),
      taskUpdate('u1', 1, 'in_progress'),
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Phase 3/3 · 마감' }] }
      },
      toolWith('e1', 'Edit', {
        file_path: '/a.js',
        old_string: 'a',
        new_string: 'b'
      })
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip10', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')?.textContent).toContain(
      'Phase 3/3'
    );
  });

  test('층간 우선순위: a tier-2 task wins over the activity fallback', () => {
    /** @type {unknown[]} */
    const lines = [
      taskCreate('c1', '검증', '검증하는 중'),
      resultWith('c1', 'Task #1 created'),
      taskUpdate('u1', 1, 'in_progress')
    ];
    for (let i = 0; i < 6; i += 1) {
      lines.push(toolWith(`r${i}`, 'Read', { file_path: `/f${i}.js` }));
    }
    store.set('session-log:att-chip11', lines);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-chip11', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__stage')?.textContent).toContain(
      '검증하는 중'
    );
  });
});

/**
 * UI-eey2 §9.5: the monitor opens sessions of repos the connection is NOT
 * pointed at, so both reads carry the owning workspace root. Omitting it keeps
 * the server's own connection scope, which is what the Worker console wants.
 */
describe('transcript drawer root_dir (UI-eey2 §9.5)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="d"></div>';
    mount = /** @type {HTMLElement} */ (document.getElementById('d'));
    store = createSessionLogStore();
    sends = [];
  });

  test('carries root_dir on the session-log subscription', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'a1', root_dir: '/tmp/other-repo' });

    expect(
      sends.find((s) => s.type === 'subscribe-session-log')?.payload
    ).toMatchObject({ attempt_id: 'a1', root_dir: '/tmp/other-repo' });
    drawer.destroy();
  });

  test('carries root_dir on the recorded prompt read', async () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'a1', root_dir: '/tmp/other-repo' });
    /** @type {HTMLElement|null} */ (
      mount.querySelector('[data-seam="attempt-prompt-toggle"]')
    )?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();

    expect(
      sends.find((s) => s.type === 'get-attempt-prompt')?.payload
    ).toMatchObject({ attempt_id: 'a1', root_dir: '/tmp/other-repo' });
    drawer.destroy();
  });

  test('omits root_dir when the opener does not name one', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'a1' });

    expect(
      sends.find((s) => s.type === 'subscribe-session-log')?.payload
    ).not.toHaveProperty('root_dir');
    drawer.destroy();
  });
});

describe('transcript drawer subagent folding (UI-2mpn §6.4)', () => {
  const AGENT_EVENT = {
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'toolu_agent_1',
          name: 'Agent',
          input: { description: '스펙 조사', subagent_type: 'general-purpose' }
        }
      ]
    }
  };

  /**
   * @param {string} text
   */
  function childText(text) {
    return {
      type: 'assistant',
      parent_tool_use_id: 'toolu_agent_1',
      message: { content: [{ type: 'text', text }] }
    };
  }

  test('folds a subagent under its Agent call by default', () => {
    store.set('session-log:att-sub', [
      TEXT_EVENT,
      AGENT_EVENT,
      childText('첫 줄'),
      childText('둘째 줄')
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-sub' });

    const head = mount.querySelector('.sv__sub-head');
    expect(head?.textContent).toContain('general-purpose');
    expect(head?.textContent).toContain('2줄');
    expect(mount.querySelector('.sv__sub-body')).toBe(null);
  });

  test('shows the child lines after the header is clicked', () => {
    store.set('session-log:att-sub2', [
      AGENT_EVENT,
      childText('첫 줄'),
      childText('둘째 줄')
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-sub2' });

    /** @type {HTMLElement} */ (mount.querySelector('.sv__sub-head')).click();

    expect(mount.querySelector('.sv__sub-body')?.textContent).toContain(
      '둘째 줄'
    );
  });

  test('reports a running subagent whose Agent call has no result yet', () => {
    store.set('session-log:att-sub3', [AGENT_EVENT, childText('작업 중')]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-sub3' });

    expect(mount.querySelector('.sv__sub-state')?.textContent).toBe('⟳');
  });

  test('reports a finished subagent once its tool_result landed', () => {
    store.set('session-log:att-sub4', [
      AGENT_EVENT,
      childText('작업 중'),
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_agent_1',
              content: '요약'
            }
          ]
        }
      }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-sub4' });

    expect(mount.querySelector('.sv__sub-state')?.textContent).toBe('✓');
  });

  test('groups orphaned child lines under an anonymous header', () => {
    store.set('session-log:att-sub5', [childText('스냅샷 경계 이후')]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'att-sub5' });

    expect(mount.querySelector('.sv__sub-name')?.textContent).toBe('subagent');
    expect(mount.querySelector('.sv__sub-state')).toBe(null);
  });

  test('folds a same-tool run inside a subagent group independently', () => {
    /**
     * @param {number} n
     */
    const childRead = (n) => ({
      type: 'assistant',
      parent_tool_use_id: 'toolu_agent_1',
      message: {
        content: [
          {
            type: 'tool_use',
            id: `c${n}`,
            name: 'Read',
            input: { file_path: `/repo/c${n}.js` }
          }
        ]
      }
    });
    store.set('session-log:att-sub6', [
      AGENT_EVENT,
      childRead(1),
      childRead(2),
      childRead(3),
      childRead(4),
      childRead(5)
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-sub6' });

    /** @type {HTMLElement} */ (mount.querySelector('.sv__sub-head')).click();

    expect(
      mount.querySelector('.sv__sub-body .sv__group-count')?.textContent
    ).toBe('5');
  });
});

describe('transcript drawer 바깥 클릭 닫기', () => {
  /**
   * @param {Element} target
   */
  function mousedownOn(target) {
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  }

  test('closes on a mousedown outside the mount', () => {
    store.set('session-log:att-oc1', [TEXT_EVENT]);
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const onClose = vi.fn();
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store,
      onClose
    });
    drawer.open({ attempt_id: 'att-oc1' });

    mousedownOn(outside);

    expect(drawer.isOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(
      sends.some(
        (s) =>
          s.type === 'unsubscribe-session-log' &&
          s.payload.id === 'session-log:att-oc1'
      )
    ).toBe(true);
    drawer.destroy();
  });

  test('stays open on a mousedown inside the drawer', () => {
    store.set('session-log:att-oc2', [TEXT_EVENT]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-oc2' });

    mousedownOn(/** @type {Element} */ (mount.querySelector('.sv__body')));

    expect(drawer.isOpen()).toBe(true);
    drawer.destroy();
  });

  test('stays open on a mousedown inside a dialog above it', () => {
    store.set('session-log:att-oc3', [TEXT_EVENT]);
    const dialog = document.createElement('dialog');
    const dialog_button = document.createElement('button');
    dialog.appendChild(dialog_button);
    document.body.appendChild(dialog);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });
    drawer.open({ attempt_id: 'att-oc3' });

    mousedownOn(dialog_button);

    expect(drawer.isOpen()).toBe(true);
    drawer.destroy();
  });

  test('stops listening once the drawer is closed', () => {
    store.set('session-log:att-oc4', [TEXT_EVENT]);
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const onClose = vi.fn();
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store,
      onClose
    });
    drawer.open({ attempt_id: 'att-oc4' });
    drawer.close();

    mousedownOn(outside);

    expect(onClose).toHaveBeenCalledTimes(1);
    drawer.destroy();
  });
});

describe('transcript drawer session_ref 변형 (UI-4xzk §6.2)', () => {
  const SESSION_REF = {
    bead_id: 'UI-4xzk',
    provider: 'claude',
    session_id: 'a1b2c3d4-5e6f'
  };

  beforeEach(() => {
    document.body.innerHTML = '<div id="d"></div>';
    mount = /** @type {HTMLElement} */ (document.getElementById('d'));
    store = createSessionLogStore();
    sends = [];
  });

  test('carries the session_ref verbatim into the subscribe payload', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      session_ref: SESSION_REF,
      root_dir: '/tmp/repo-a'
    });

    expect(
      sends.find((s) => s.type === 'subscribe-session-log')?.payload
    ).toMatchObject({
      id: 'session-log:session:claude:a1b2c3d4-5e6f',
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      session_ref: SESSION_REF,
      root_dir: '/tmp/repo-a'
    });
    drawer.destroy();
  });

  test.each(['snapshot', 'append'])(
    'ends a Hermes %s despite the running card metadata',
    (delivery) => {
      vi.useFakeTimers();
      const attempt_id = 'session:hermes:chat';
      const key = `session-log:${attempt_id}`;
      store.set(
        key,
        delivery === 'snapshot' ? [TEXT_EVENT, RESULT_EVENT] : [TEXT_EVENT]
      );
      const drawer = createTranscriptDrawer(mount, {
        transport: mockTransport(),
        sessionLogStore: store
      });

      drawer.open({
        attempt_id,
        session_ref: {
          bead_id: 'UI-1',
          provider: 'hermes',
          session_id: 'chat'
        },
        meta: { status: 'running' }
      });
      if (delivery === 'append') {
        expect(mount.querySelector('.sv__live-dot')).not.toBeNull();
        store.append(key, RESULT_EVENT);
      }

      expect(mount.querySelector('.sv__live-dot')).toBeNull();
      expect(mount.querySelector('.sv__state--done')).not.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      drawer.destroy();
      vi.useRealTimers();
    }
  );

  test('refuses to open when a launch_id arrives with a session_ref', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      launch_id: 'toolu_01',
      session_ref: SESSION_REF
    });

    expect(drawer.isOpen()).toBe(false);
    expect(
      sends.find((s) => s.type === 'subscribe-session-log')
    ).toBeUndefined();
    drawer.destroy();
  });

  test('omits the session_ref key from an ordinary attempt subscription', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'a1' });

    expect(
      sends.find((s) => s.type === 'subscribe-session-log')?.payload
    ).not.toHaveProperty('session_ref');
    drawer.destroy();
  });

  test('shows the meta label instead of the synthetic attempt id', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      session_ref: SESSION_REF,
      meta: { label: 'claude · a1b2c3d4' }
    });

    expect(mount.querySelector('.sv__id')?.textContent?.trim()).toBe(
      'claude · a1b2c3d4'
    );
    drawer.destroy();
  });

  test('copies the full resume command from the bar button', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    });
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      session_ref: SESSION_REF,
      meta: {
        session_id: 'a1b2c3d4-5e6f',
        resume_command: "claude --resume 'a1b2c3d4-5e6f'"
      }
    });
    const button = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__resume-cmd')
    );
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();

    expect(button.getAttribute('title')).toBe(
      "claude --resume 'a1b2c3d4-5e6f'"
    );
    expect(mount.querySelector('.sv__session')).not.toBeNull();
    expect(writeText).toHaveBeenCalledWith("claude --resume 'a1b2c3d4-5e6f'");
    drawer.destroy();
  });

  test('renders no resume button without a resume command', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({ attempt_id: 'a1', meta: { session_id: 'sid-1' } });

    expect(mount.querySelector('.sv__resume-cmd')).toBeNull();
    drawer.destroy();
  });

  test('hides the prompt toggle for a session that has no dispatched prompt', () => {
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      session_ref: SESSION_REF,
      hide_prompt: true
    });

    expect(
      mount.querySelector('[data-seam="attempt-prompt-toggle"]')
    ).toBeNull();
    drawer.destroy();
  });

  test('renders a human input turn as a collapsed user line that expands', () => {
    store.set('session-log:session:claude:a1b2c3d4-5e6f', [
      {
        type: 'user',
        message: { content: '첫 줄 지시\n둘째 줄 세부' }
      }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: mockTransport(),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'session:claude:a1b2c3d4-5e6f',
      session_ref: SESSION_REF
    });
    const line = /** @type {HTMLElement} */ (
      mount.querySelector('.sv__line--user')
    );

    expect(line.querySelector('.sv__user-line')?.textContent).toContain(
      '▷ 첫 줄 지시'
    );
    expect(line.querySelector('.sv__user-expand')).toBeNull();

    line.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mount.querySelector('.sv__user-expand')?.textContent).toBe(
      '첫 줄 지시\n둘째 줄 세부'
    );
    drawer.destroy();
  });
});

/**
 * A claude assistant text block.
 *
 * @param {string} text
 */
function assistantText(text) {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] }
  };
}

/**
 * A `tool_result` that reports a failure for a {@link toolWith}.
 *
 * @param {string} id
 * @param {string} content
 */
function failedResult(id, content) {
  return {
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: id, content, is_error: true }
      ]
    }
  };
}

/** A top-level `result` event that ended the session in failure. */
const FAILED_RESULT_EVENT = {
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  result: 'tsc 실패'
};

/**
 * A drawer over one stored transcript, not yet opened.
 *
 * @param {string} attempt
 * @param {unknown[]} lines
 */
function drawerOver(attempt, lines) {
  store.set(`session-log:${attempt}`, lines);
  return createTranscriptDrawer(mount, {
    transport: mockTransport(),
    sessionLogStore: store
  });
}

test('folds each Claude compaction independently in transcript order', () => {
  const drawer = drawerOver('att-compaction', [
    {
      type: 'user',
      isCompactSummary: true,
      message: { content: '첫 번째 요약\n계속할 일' }
    },
    assistantText('중간 응답'),
    {
      type: 'user',
      isCompactSummary: true,
      message: { content: [{ type: 'text', text: '두 번째 요약' }] }
    }
  ]);

  drawer.open({ attempt_id: 'att-compaction' });

  const rows = mount.querySelectorAll('.sv__compaction button, .sv__as');
  expect(
    Array.from(rows, (row) =>
      (row.querySelector('.sv__work-title') || row).textContent?.trim()
    )
  ).toEqual(['자동 압축', '중간 응답', '자동 압축']);
  expect(mount.querySelectorAll('.sv__compaction pre')).toHaveLength(0);

  const first = /** @type {HTMLButtonElement} */ (rows[0]);
  const second = /** @type {HTMLButtonElement} */ (rows[2]);
  first.click();
  expect(first.parentElement?.querySelector('pre')?.textContent).toBe(
    '첫 번째 요약\n계속할 일'
  );
  expect(second.getAttribute('aria-expanded')).toBe('false');

  second.click();
  first.click();
  expect(first.getAttribute('aria-expanded')).toBe('false');
  expect(second.parentElement?.querySelector('pre')?.textContent).toBe(
    '두 번째 요약'
  );
  drawer.destroy();
});

/**
 * Four tool lines of distinct tools, so no same-tool fold hides a row.
 *
 * @param {string} prefix
 */
function fourDistinctTools(prefix) {
  return [
    toolWith(`${prefix}r`, 'Read', { file_path: '/a.js' }),
    toolWith(`${prefix}b`, 'Bash', { command: 'npm test' }),
    toolWith(`${prefix}g`, 'Grep', { pattern: 'x' }),
    toolWith(`${prefix}e`, 'Edit', {
      file_path: '/a.js',
      old_string: 'a',
      new_string: 'b'
    })
  ];
}

describe('transcript drawer 작업 묶음 (UI-2dbn §4.3)', () => {
  test('gathers the tool and thinking lines between assistant lines into one bundle', () => {
    const drawer = drawerOver('att-w1', [
      assistantText('앞 본문'),
      thinking('판단'),
      toolWith('r1', 'Read', { file_path: '/a.js' }),
      toolWith('b1', 'Bash', { command: 'npm test' }),
      assistantText('뒤 본문')
    ]);

    drawer.open({ attempt_id: 'att-w1' });

    const bundles = mount.querySelectorAll('.sv__work');
    const narrative = Array.from(mount.querySelectorAll('.sv__as'));
    expect(bundles).toHaveLength(1);
    expect(bundles[0].querySelectorAll('.sv__tool')).toHaveLength(2);
    expect(bundles[0].querySelectorAll('.sv__think')).toHaveLength(1);
    expect(narrative).toHaveLength(2);
    expect(narrative.every((el) => el.closest('.sv__work') === null)).toBe(
      true
    );
  });

  test('collapses a past bundle of four or more rows to its summary', () => {
    const drawer = drawerOver('att-w2', [
      assistantText('앞 본문'),
      ...fourDistinctTools('w2'),
      assistantText('뒤 본문')
    ]);

    drawer.open({ attempt_id: 'att-w2' });

    expect(mount.querySelector('.sv__work .sv__work-sum')).not.toBeNull();
    expect(mount.querySelector('.sv__work-rows')).toBeNull();
    expect(mount.querySelectorAll('.sv__tool')).toHaveLength(0);
  });

  test('opens the trailing bundle of a transcript that ends in work', () => {
    const drawer = drawerOver('att-w3', [
      assistantText('앞 본문'),
      ...fourDistinctTools('w3')
    ]);

    drawer.open({ attempt_id: 'att-w3', meta: { status: 'running' } });

    expect(mount.querySelectorAll('.sv__work .sv__tool')).toHaveLength(4);
    drawer.destroy();
  });

  test('opens a past bundle of three rows or fewer', () => {
    const drawer = drawerOver('att-w4', [
      assistantText('앞 본문'),
      ...fourDistinctTools('w4').slice(0, 3),
      assistantText('뒤 본문')
    ]);

    drawer.open({ attempt_id: 'att-w4' });

    expect(mount.querySelectorAll('.sv__work .sv__tool')).toHaveLength(3);
  });

  test('counts tool calls and the top three tools in the bundle summary', () => {
    /** @type {unknown[]} */
    const reads = [];
    for (let i = 0; i < 5; i += 1) {
      reads.push(toolWith(`r${i}`, 'Read', { file_path: `/f${i}.js` }));
    }
    const drawer = drawerOver('att-w5', [
      assistantText('앞 본문'),
      ...reads,
      toolWith('b1', 'Bash', { command: 'npm test' }),
      toolWith('b2', 'Bash', { command: 'npm run lint' }),
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_agent_w5',
              name: 'Agent',
              input: { description: '조사', subagent_type: 'general-purpose' }
            }
          ]
        }
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_agent_w5',
        message: { content: [{ type: 'text', text: '자식 줄' }] }
      },
      toolWith('g1', 'Grep', { pattern: 'x' }),
      assistantText('뒤 본문')
    ]);

    drawer.open({ attempt_id: 'att-w5' });

    const summary = mount.querySelector('.sv__work-sum')?.textContent || '';
    expect(summary).toContain('작업 9');
    expect(summary).toContain('Read 5 · Bash 2 · Agent 1');
    expect(summary).not.toContain('Grep');
  });

  test('counts the thinking lines in the bundle summary', () => {
    const drawer = drawerOver('att-w6', [
      assistantText('앞 본문'),
      thinking('첫 판단'),
      toolWith('b1', 'Bash', { command: 'npm test' }),
      thinking('둘째 판단'),
      assistantText('뒤 본문')
    ]);

    drawer.open({ attempt_id: 'att-w6' });

    expect(mount.querySelector('.sv__work-sum')?.textContent).toContain(
      '생각 2'
    );
  });

  test('counts failed tools in the bundle summary, folded lines included', () => {
    /** @type {unknown[]} */
    const reads = [];
    for (let i = 0; i < 5; i += 1) {
      reads.push(toolWith(`r${i}`, 'Read', { file_path: `/f${i}.js` }));
    }
    const drawer = drawerOver('att-w7', [
      assistantText('앞 본문'),
      ...reads,
      failedResult('r2', 'ENOENT'),
      toolWith('b1', 'Bash', { command: 'npm test' }),
      failedResult('b1', 'FAIL 2'),
      assistantText('뒤 본문')
    ]);

    drawer.open({ attempt_id: 'att-w7' });

    expect(mount.querySelector('.sv__work-err')?.textContent).toContain('✗ 2');
  });

  test('keeps a bundle the reader opened open across a store append', () => {
    const drawer = drawerOver('att-w8', [
      assistantText('앞 본문'),
      ...fourDistinctTools('w8'),
      assistantText('뒤 본문')
    ]);
    drawer.open({ attempt_id: 'att-w8' });
    /** @type {HTMLElement} */ (
      mount.querySelector('.sv__work-sum')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    store.append('session-log:att-w8', assistantText('다음 본문'));

    expect(mount.querySelectorAll('.sv__work .sv__tool')).toHaveLength(4);
  });

  // A collapsed bundle hides rows by default, so its toggle must answer the
  // keyboard too — a native button does, a clickable div does not.
  test('makes the bundle summary a native button', () => {
    const drawer = drawerOver('att-w10', [
      assistantText('앞 본문'),
      ...fourDistinctTools('w10'),
      assistantText('뒤 본문')
    ]);

    drawer.open({ attempt_id: 'att-w10' });

    const summary = mount.querySelector('.sv__work-sum');
    expect(summary?.tagName).toBe('BUTTON');
    expect(summary?.getAttribute('type')).toBe('button');
    expect(summary?.getAttribute('aria-expanded')).toBe('false');
  });

  test('draws a thinking-only run without a work bundle', () => {
    const drawer = drawerOver('att-w9', [
      thinking('세션 시작 판단'),
      assistantText('본문')
    ]);

    drawer.open({ attempt_id: 'att-w9' });

    expect(mount.querySelector('.sv__work')).toBeNull();
    expect(mount.querySelector('.sv__think')?.textContent).toContain(
      '세션 시작 판단'
    );
  });
});

describe('transcript drawer 머리줄 상태 (UI-2dbn §4.2)', () => {
  test('marks a finished session with a successful top-level result as done', () => {
    const drawer = drawerOver('att-s1', [assistantText('끝'), RESULT_EVENT]);

    drawer.open({ attempt_id: 'att-s1', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__state--done')?.textContent).toContain(
      '✓ 완료'
    );
  });

  test('marks a session whose top-level result failed as failed', () => {
    const drawer = drawerOver('att-s2', [
      assistantText('끝'),
      FAILED_RESULT_EVENT
    ]);

    drawer.open({ attempt_id: 'att-s2', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__state--failed')?.textContent).toContain(
      '✗ 실패'
    );
  });

  test('marks a failed attempt with no top-level result as failed', () => {
    const drawer = drawerOver('att-s3', [assistantText('중단')]);

    drawer.open({ attempt_id: 'att-s3', meta: { status: 'failed' } });

    expect(mount.querySelector('.sv__state--failed')?.textContent).toContain(
      '✗ 실패'
    );
  });

  test('judges the state by the top-level result, not a subagent result', () => {
    const drawer = drawerOver('att-s4', [
      toolWith('toolu_agent_s4', 'Agent', {
        description: '조사',
        subagent_type: 'general-purpose'
      }),
      FAILED_RESULT_EVENT,
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '자식 완료',
        parent_tool_use_id: 'toolu_agent_s4'
      }
    ]);

    drawer.open({ attempt_id: 'att-s4', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__state--failed')?.textContent).toContain(
      '✗ 실패'
    );
  });

  test('shows the live heartbeat as the state of a running session', () => {
    const drawer = drawerOver('att-s5', [assistantText('진행'), RESULT_EVENT]);

    drawer.open({ attempt_id: 'att-s5', meta: { status: 'running' } });

    expect(mount.querySelector('.sv__live')).not.toBeNull();
    expect(mount.querySelector('.sv__state--done')).toBeNull();
    drawer.destroy();
  });

  test('draws no state for a done session with no top-level result', () => {
    const drawer = drawerOver('att-s6', [assistantText('대화형 세션')]);

    drawer.open({ attempt_id: 'att-s6', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__state')).toBeNull();
  });

  test('draws no done state from a subagent result alone', () => {
    const drawer = drawerOver('att-s7', [
      toolWith('toolu_agent_s7', 'Agent', {
        description: '조사',
        subagent_type: 'general-purpose'
      }),
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '자식 완료',
        parent_tool_use_id: 'toolu_agent_s7'
      }
    ]);

    drawer.open({ attempt_id: 'att-s7', meta: { status: 'done' } });

    expect(mount.querySelector('.sv__state--done')).toBeNull();
  });
});

describe('transcript drawer 도구 줄 (UI-2dbn §4.3)', () => {
  test('carries the full tool detail in the detail title', () => {
    const command = 'cat <<EOF > /tmp/x\nline two\nEOF';
    const drawer = drawerOver('att-t1', [toolWith('b1', 'Bash', { command })]);

    drawer.open({ attempt_id: 'att-t1' });

    expect(mount.querySelector('.sv__tool-detail')?.getAttribute('title')).toBe(
      command
    );
  });

  test('marks a tool line whose result reported an error', () => {
    const drawer = drawerOver('att-t2', [
      toolWith('b1', 'Bash', { command: 'npm test' }),
      failedResult('b1', 'FAIL 2')
    ]);

    drawer.open({ attempt_id: 'att-t2' });

    expect(
      mount.querySelector('.sv__tool')?.classList.contains('sv__tool--error')
    ).toBe(true);
  });
});

describe('transcript drawer 결과 카드 (UI-2dbn §4.3)', () => {
  test('heads a successful result card with 완료', () => {
    const drawer = drawerOver('att-r1', [RESULT_EVENT]);

    drawer.open({ attempt_id: 'att-r1' });

    expect(
      mount.querySelector('.sv__result--ok .sv__result-head')?.textContent
    ).toContain('✓ 완료');
  });

  test('heads a failed result card with 실패', () => {
    const drawer = drawerOver('att-r2', [FAILED_RESULT_EVENT]);

    drawer.open({ attempt_id: 'att-r2' });

    expect(
      mount.querySelector('.sv__result--fail .sv__result-head')?.textContent
    ).toContain('✗ 실패');
  });

  test('draws no result body for an empty result text', () => {
    const drawer = drawerOver('att-r3', [
      { type: 'result', subtype: 'error_during_execution', is_error: true }
    ]);

    drawer.open({ attempt_id: 'att-r3' });

    expect(mount.querySelector('.sv__result')).not.toBeNull();
    expect(mount.querySelector('.sv__result-body')).toBeNull();
  });
});

describe('transcript drawer 게이트 알약 (UI-2dbn §4.3)', () => {
  test('colours an APPROVE verdict as ok', () => {
    const drawer = drawerOver('att-g1', [
      assistantText('✓ spec 게이트 — codex APPROVE · 14:03')
    ]);

    drawer.open({ attempt_id: 'att-g1' });

    expect(mount.querySelector('.sv__gate .sv__verdict--ok')?.textContent).toBe(
      'APPROVE'
    );
  });

  test('colours a REVISE verdict as a warning', () => {
    const drawer = drawerOver('att-g2', [
      assistantText('✗ impl 게이트 — astra REVISE')
    ]);

    drawer.open({ attempt_id: 'att-g2' });

    expect(
      mount.querySelector('.sv__gate .sv__verdict--warn')?.textContent
    ).toBe('REVISE');
  });
});

test.each([
  ['assistant', assistantText('결과\n@workflow-result {"v":1}'), '.sv__as'],
  [
    'result',
    { ...RESULT_EVENT, result: '결과\n@workflow-result {"v":1}' },
    '.sv__result-body'
  ]
])('hides the record from the rendered %s text', (_kind, event, selector) => {
  const drawer = drawerOver('record-line', [event]);

  drawer.open({ attempt_id: 'record-line' });

  expect(mount.querySelector(selector)?.textContent?.trim()).toBe('결과');
});

test('hides the record when the publisher tool output expands', () => {
  const drawer = drawerOver('record-tool', [
    toolWith('result-publisher', 'Bash', {
      command: 'workflow-result.py hold'
    }),
    resultWith('result-publisher', '결과\n@workflow-result {"v":1}\n본문')
  ]);
  drawer.open({ attempt_id: 'record-tool' });

  mount
    .querySelector('.sv__tool')
    ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

  const output = mount.querySelector('.sv__tool-expand')?.textContent;
  expect(output).toContain('본문');
  expect(output).not.toContain('@workflow-result');
});
