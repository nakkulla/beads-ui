import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createHistoryFeed } from './history-feed.js';
import { createNoticeOwner } from './notice-owner.js';
import { noticeOwnerPath } from './state-paths.js';
import { createThreadQuestions } from './worker-delivery.js';

const ROOT = '/workspace/example';
const INPUT = { bead_id: 'UI-1', failure_class: 'hold', title: 'private' };

beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-owner-'));
  vi.stubEnv('XDG_STATE_HOME', home);
  vi.useFakeTimers({ now: 100 });
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  };
});

function saved() {
  return JSON.parse(fs.readFileSync(noticeOwnerPath(ROOT), 'utf8'));
}

/**
 * @param {boolean} [enabled]
 * @param {typeof fs} [storage]
 */
function fixture(enabled = true, storage = fs) {
  const sends = {
    needsHuman: vi.fn().mockResolvedValue(undefined),
    hold: vi.fn().mockResolvedValue(undefined),
    awaitingUser: vi.fn().mockResolvedValue(undefined),
    conversationTakeover: vi.fn().mockResolvedValue(true)
  };
  const feed = createHistoryFeed({ workspace_root: ROOT });
  function open() {
    return createNoticeOwner({
      workspace_root: ROOT,
      fs: storage,
      notifier: /** @type {any} */ (sends),
      feed
    });
  }
  const service = open();
  if (enabled) {
    service.setCutover(true);
  }
  function key() {
    return Object.keys(saved().records)[0];
  }
  return { service, notify: service.notifier, sends, feed, open, key };
}

test('passes all direct calls through without creating state before cutover', async () => {
  const { notify, sends, feed } = fixture(false);

  for (const method of /** @type {const} */ ([
    'needsHuman',
    'hold',
    'awaitingUser'
  ])) {
    await notify[method](INPUT);
    expect(sends[method]).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(sends[method].mock.calls[0][0]).toBe(INPUT);
  }

  expect(fs.existsSync(noticeOwnerPath(ROOT))).toBe(false);
  expect(feed.read().events).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test('keeps the bridge claim across deadline, replay and restart', async () => {
  const { service, notify, sends, feed, open, key } = fixture();
  await notify.needsHuman(INPUT);
  const id = key();
  vi.advanceTimersByTime(9999);

  const first = service.claim(id);
  await vi.advanceTimersByTimeAsync(1);
  service.stop();
  const restored = open();

  expect(id).toMatch(/^notice:UI-1:[0-9a-f]{16}$/);
  expect(first).toEqual({ key: id, owner: 'bridge', claimed: true });
  expect(restored.claim(id)).toEqual({
    key: id,
    owner: 'bridge',
    claimed: false
  });
  expect(restored.handoffFailed(id)?.claimed).toBe(false);
  expect(sends.needsHuman).not.toHaveBeenCalled();
  expect(Object.keys(saved().records)).toEqual([id]);
  expect(feed.read().events).toMatchObject([
    {
      source_event_id: 'notice_request:' + id,
      reason: 'needs_human',
      state: 'pending',
      refs: { notice_key: id }
    },
    {
      source_event_id: 'notice_owner:' + id,
      reason: 'needs_human',
      state: 'bridge',
      refs: { notice_key: id }
    }
  ]);
});

test('leaves the claim open when the worker cannot persist ownership', async () => {
  const renameSync = vi.fn(fs.renameSync);
  const { service, notify, sends, key, feed } = fixture(true, {
    ...fs,
    renameSync
  });
  await notify.hold(INPUT);
  const id = key();
  renameSync.mockImplementationOnce(() => {
    throw new Error('write failed');
  });

  expect(() => service.handoffFailed(id)).toThrow();
  const claim = service.claim(id);
  await vi.advanceTimersByTimeAsync(10000);

  expect(claim).toEqual({ key: id, owner: 'bridge', claimed: true });
  expect(sends.hold).not.toHaveBeenCalled();
  expect(feed.read().events.map((row) => row.state)).toEqual([
    'pending',
    'bridge'
  ]);
});

test('sends directly once when the reservation cannot be persisted', async () => {
  const renameSync = vi.fn(fs.renameSync);
  const { notify, sends, feed } = fixture(true, { ...fs, renameSync });
  renameSync.mockImplementationOnce(() => {
    throw new Error('write failed');
  });

  await notify.hold(INPUT);
  await vi.advanceTimersByTimeAsync(10000);

  expect(sends.hold).toHaveBeenCalledExactlyOnceWith(INPUT);
  expect(saved().records).toEqual({});
  expect(feed.read().events).toEqual([]);
});

test('persists worker ownership before a single send after failed handoff', async () => {
  const { service, notify, sends, key } = fixture();
  const input = { ...INPUT };
  await notify.hold(input);
  input.title = 'changed';
  const id = key();
  const attempts = vi.fn();
  sends.hold.mockImplementation(async () => {
    attempts(saved().records[id]);
    throw new Error('rejected');
  });

  const first = service.handoffFailed(id);
  const duplicate = service.handoffFailed(id);
  await vi.advanceTimersByTimeAsync(10000);

  expect(first).toEqual({ key: id, owner: 'worker', claimed: true });
  expect(duplicate).toEqual({ key: id, owner: 'worker', claimed: false });
  expect(service.claim(id)).toEqual(duplicate);
  expect(attempts).toHaveBeenCalledWith(
    expect.objectContaining({ owner: 'worker', state: 'sending' })
  );
  expect(sends.hold).toHaveBeenCalledExactlyOnceWith(INPUT);
  expect(saved().records[id].state).toBe('sent');
});

test('gives only the worker ownership when the deadline wins the same tick', async () => {
  const { service, notify, sends, key, feed } = fixture();
  await notify.awaitingUser(INPUT);
  const id = key();

  vi.advanceTimersByTime(10000);
  const late = service.claim(id);

  expect(late).toEqual({ key: id, owner: 'worker', claimed: false });
  expect(sends.awaitingUser).toHaveBeenCalledExactlyOnceWith(INPUT);
  expect(feed.read().events.map((row) => row.state)).toEqual([
    'pending',
    'worker'
  ]);
});

test('turns interrupted sending into unknown without retry on read or restart', async () => {
  const { service, notify, sends, key, open } = fixture();
  sends.needsHuman.mockReturnValue(new Promise(() => {}));
  await notify.needsHuman(INPUT);
  const id = key();
  service.handoffFailed(id);
  service.stop();

  const restored = open();
  const view = restored.get(id);
  await vi.advanceTimersByTimeAsync(20000);

  expect(view).toEqual({
    key: id,
    owner: 'worker',
    state: 'unknown',
    first_requested_at: 100,
    deadline_at: 10100
  });
  expect(saved().records[id].state).toBe('unknown');
  expect(restored.handoffFailed(id)?.claimed).toBe(false);
  expect(sends.needsHuman).toHaveBeenCalledTimes(1);
});

test.each([6000, 12000])(
  'restores the original deadline after %i ms offline',
  async (elapsed) => {
    const { service, notify, sends, key, open, feed } = fixture();
    await notify.hold(INPUT);
    service.stop();
    vi.advanceTimersByTime(elapsed);
    expect(sends.hold).not.toHaveBeenCalled();

    const restored = open();
    if (elapsed < 10000) {
      vi.advanceTimersByTime(9999 - elapsed);
      expect(sends.hold).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
    }

    expect(restored.get(key())).toMatchObject({
      owner: 'worker',
      deadline_at: 10100
    });
    expect(sends.hold).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(feed.read().events).toHaveLength(2);
  }
);

test('reserves each launched question for the bridge from creation', async () => {
  const { notify, service, sends, feed } = fixture();

  await notify.needsHuman({ ...INPUT, conversation: { session: 'launched' } });
  await notify.needsHuman({
    ...INPUT,
    conversation: { session: 'already_running' }
  });
  await notify.awaitingUser({ ...INPUT, session: 'already_running' });
  await notify.awaitingUser({ ...INPUT, session: 'launched' });
  await vi.advanceTimersByTimeAsync(10000);

  const keys = Object.keys(saved().records);
  expect(keys).toHaveLength(4);
  for (const key of keys) {
    expect(service.get(key)).toMatchObject({
      owner: 'bridge',
      state: 'bridge'
    });
    expect(service.claim(key)?.claimed).toBe(false);
  }
  expect(sends.needsHuman).not.toHaveBeenCalled();
  expect(sends.awaitingUser).not.toHaveBeenCalled();
  expect(feed.read().events).toHaveLength(8);
});

test('rolls back only new calls and keeps the previous timer', async () => {
  const { service, notify, sends } = fixture();
  await notify.hold(INPUT);
  service.setCutover(false);

  await notify.hold({ ...INPUT, title: 'new' });
  expect(sends.hold).toHaveBeenCalledExactlyOnceWith({
    ...INPUT,
    title: 'new'
  });
  await vi.advanceTimersByTimeAsync(10000);

  expect(sends.hold).toHaveBeenCalledTimes(2);
  expect(sends.hold).toHaveBeenLastCalledWith(INPUT);
});

test('preserves the delivery stamp of conversation messages', async () => {
  const { notify, feed } = fixture();

  const result = await notify.conversationTakeover(INPUT);

  expect(result).toBe(true);
  expect(feed.read().events).toEqual([]);
});

test('forgets old owned keys on write without reviving delivery', async () => {
  const { notify, service, key, sends } = fixture();
  await notify.hold(INPUT);
  const id = key();
  service.claim(id);

  vi.setSystemTime(Date.now() + 7 * 86400000 + 1);
  await notify.hold(INPUT);

  expect(key()).not.toBe(id);
  expect(service.get(id)).toBeNull();
  expect(service.handoffFailed(id)).toBeNull();
  expect(sends.hold).not.toHaveBeenCalled();
});

test('ignores a damaged record while retaining the other deadline', async () => {
  const { service, notify, open, key, sends } = fixture();
  await notify.hold(INPUT);
  const id = key();
  await notify.hold(INPUT);
  service.stop();
  const data = saved();
  data.records[id].deadline_at = 0;
  fs.writeFileSync(noticeOwnerPath(ROOT), JSON.stringify(data));

  const restored = open();
  await vi.advanceTimersByTimeAsync(10000);

  expect(restored.get(id)).toBeNull();
  expect(sends.hold).toHaveBeenCalledTimes(1);
});

describe('channel post of a failure whose question goes to the thread (UI-r7q6)', () => {
  const FAILURE = { ...INPUT, failure_class: '배포 실패' };
  const OPENED = {
    ...FAILURE,
    conversation: { session: 'launched', tmux_window: 'resolve-UI-1' }
  };
  const QUESTION = {
    id: 'question-1',
    kind: 'question',
    delivery_mode: 'discord_only',
    answer: 'waiting',
    discord: 'sent',
    bead_id: 'UI-1'
  };

  /**
   * A repository on issue threads. `state` is what the hub and the queue answer
   * right now; the hub takes no notice in until `state.notice` is set.
   */
  function threaded() {
    const state = {
      /** @type {any} */ notice: null,
      /** @type {any[]} */ issue: [],
      /** @type {Record<string, any[]>} */ windows: {},
      progress: {
        attempt_id: 'UI-1-1',
        running: /** @type {string[]} */ ([]),
        done: false
      },
      open: false,
      stuck: false
    };
    const sends = {
      needsHuman: vi.fn(async () => {}),
      hold: vi.fn(async () => {}),
      awaitingUser: vi.fn(async () => {}),
      enabled: () => true
    };
    const feed = createHistoryFeed({ workspace_root: ROOT });
    const questions = createThreadQuestions({
      root_dir: ROOT,
      hub: async (_operation, query) => {
        if (state.stuck) {
          return new Promise(() => {});
        }
        const events = query.source_event_id
          ? state.notice
            ? [state.notice]
            : []
          : (state.windows[query.bead_id] ?? state.issue);
        return { ok: true, events };
      },
      windowSubject: (tmux_window) =>
        state.windows[tmux_window] ? tmux_window : null,
      windowRecord: (tmux_window) =>
        state.open ? { bead_id: 'UI-1', tmux_window } : null
    });
    function open() {
      return createNoticeOwner({
        workspace_root: ROOT,
        notifier: /** @type {any} */ (sends),
        feed,
        questions,
        progress: () => structuredClone(state.progress)
      });
    }
    const service = open();
    service.setBoundary({
      version: 1,
      root_dir: ROOT,
      workspace_id: 'example',
      epoch: 'epoch',
      state: 'active',
      history_seq: 0,
      hub_seq: 0,
      relay_connected: true,
      reconciled: true
    });
    return { state, sends, feed, service, open };
  }

  /** @param {any} answer */
  function noticeEvent(answer) {
    return {
      id: 'notice-event',
      kind: 'worker',
      delivery_mode: 'discord_only',
      answer
    };
  }

  test('asks the thread once and posts once, quietly, when the question exists', async () => {
    const { state, sends, feed, service } = threaded();

    await service.notifier.needsHuman(FAILURE);
    await vi.advanceTimersByTimeAsync(5000);
    const early = sends.needsHuman.mock.calls.length;
    state.notice = noticeEvent('waiting');
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(early).toBe(0);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(FAILURE, {
      mention: false,
      attempt_id: 'UI-1-1'
    });
    expect(
      feed.read().events.filter((row) => row.kind === 'notice_request')
    ).toHaveLength(1);
  });

  test.each(['answered', 'cancelled', 'superseded'])(
    'stays quiet for a question that already ended as %s',
    async (answer) => {
      const { state, sends, service } = threaded();
      state.notice = noticeEvent(answer);

      await service.notifier.hold(FAILURE);
      await vi.advanceTimersByTimeAsync(1000);

      expect(sends.hold).toHaveBeenCalledExactlyOnceWith(
        FAILURE,
        expect.objectContaining({ mention: false })
      );
    }
  );

  test('stays quiet when only posting the question failed', async () => {
    const { state, sends, service } = threaded();
    state.notice = {
      ...noticeEvent('waiting'),
      discord: 'failed',
      mention: 'failed',
      undelivered: true
    };

    await service.notifier.needsHuman(FAILURE);
    await vi.advanceTimersByTimeAsync(1000);

    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      FAILURE,
      expect.objectContaining({ mention: false })
    );
  });

  test('rings once the hub took the failure in without a question', async () => {
    const { state, sends, service } = threaded();
    state.notice = noticeEvent(null);

    await service.notifier.awaitingUser(INPUT);
    await vi.advanceTimersByTimeAsync(1000);

    expect(sends.awaitingUser).toHaveBeenCalledExactlyOnceWith(
      INPUT,
      expect.objectContaining({ mention: true })
    );
  });

  test.each([
    ['the hub never took the failure in', false],
    ['the hub lookup is stuck', true]
  ])('rings after thirty seconds when %s', async (_name, stuck) => {
    const { state, sends, service } = threaded();
    state.stuck = stuck;

    await service.notifier.needsHuman(FAILURE);
    await vi.advanceTimersByTimeAsync(29_999);
    const early = sends.needsHuman.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);

    expect(early).toBe(0);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      FAILURE,
      expect.objectContaining({ mention: true })
    );
  });

  test('waits ten minutes for the question of an opened window', async () => {
    const { state, sends, service } = threaded();
    state.issue = [{ ...QUESTION, id: 'question-0', answer: 'answered' }];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    const early = sends.needsHuman.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);

    expect(early).toBe(0);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: true })
    );
  });

  test('stays quiet once the opened window asks a new question', async () => {
    const { state, sends, service } = threaded();
    state.issue = [{ ...QUESTION, id: 'question-0' }];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(60_000);
    const early = sends.needsHuman.mock.calls.length;
    state.issue = [QUESTION, ...state.issue];
    await vi.advanceTimersByTimeAsync(15_000);

    expect(early).toBe(0);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: false })
    );
  });

  test.each([
    ['stays quiet when the already open window was asking', 'window-1', false],
    ['waits past a question another window was asking', 'window-2', null]
  ])('%s', async (_name, asking_window, mention) => {
    const { state, sends, service } = threaded();
    state.open = true;
    state.issue = [
      { ...QUESTION, window_id: asking_window },
      {
        id: 'opened-1',
        kind: 'opened',
        delivery_mode: 'discord_only',
        window_id: 'window-1'
      }
    ];

    await service.notifier.needsHuman({
      ...OPENED,
      conversation: { ...OPENED.conversation, session: 'already_running' }
    });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(
      /** @type {any[][]} */ (sends.needsHuman.mock.calls).map(
        ([, options]) => options.mention
      )
    ).toEqual(mention === null ? [] : [mention]);
  });

  test('finds the question of a window filed under a shared failure', async () => {
    const { state, sends, service } = threaded();
    state.windows['resolve-UI-1'] = [];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(1000);
    state.windows['resolve-UI-1'] = [QUESTION];
    await vi.advanceTimersByTimeAsync(15_000);

    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: false })
    );
  });

  test.each([
    ['runs again', { running: ['UI-1-2'] }],
    ['has a new attempt', { attempt_id: 'UI-1-2' }],
    ['finishes', { done: true }]
  ])('stays quiet when the issue %s meanwhile', async (_name, change) => {
    const { state, sends, service } = threaded();
    await service.notifier.needsHuman(FAILURE);
    await vi.advanceTimersByTimeAsync(1000);

    Object.assign(state.progress, change);
    state.notice = noticeEvent(null);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(FAILURE, {
      mention: false,
      attempt_id: 'UI-1-1'
    });
  });

  test('keeps the remaining wait and one post across a restart', async () => {
    const { sends, service, open } = threaded();
    await service.notifier.needsHuman(FAILURE);
    await vi.advanceTimersByTimeAsync(10_000);
    service.stop();

    const restored = open();
    await vi.advanceTimersByTimeAsync(19_999);
    const early = sends.needsHuman.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    restored.stop();
    open();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(early).toBe(0);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      FAILURE,
      expect.objectContaining({ mention: true })
    );
  });

  test('asks the hub once more when the wait ran out while the server was down', async () => {
    const { state, sends, service, open } = threaded();
    await service.notifier.needsHuman(FAILURE);
    service.stop();
    vi.advanceTimersByTime(60 * 60_000);
    state.notice = noticeEvent('answered');

    open();
    await vi.advanceTimersByTimeAsync(1000);

    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      FAILURE,
      expect.objectContaining({ mention: false })
    );
  });
});
