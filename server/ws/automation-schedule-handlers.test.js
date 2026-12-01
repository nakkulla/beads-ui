import { afterEach, describe, expect, test, vi } from 'vitest';
import { createAutomationScheduleStore } from '../automation-schedule-store.js';
import { createAutomationSchedule } from '../automation-schedule.js';
import {
  __resetAutomationScheduleForTest,
  bindAutomationSchedule,
  detachAutomationSchedule,
  handleAutomationScheduleCancel,
  handleAutomationScheduleSet,
  handleSubscribeAutomationSchedule
} from './automation-schedule-handlers.js';
import { handleMessage } from './connection.js';

vi.mock('../bd.js', () => ({ runBd: vi.fn(), runBdJson: vi.fn() }));

const NOW = 1_800_000_000_000;

/**
 * @returns {{ sent: string[], readyState: number, OPEN: number, send(msg: string): void }}
 */
function fakeSocket() {
  return {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      this.sent.push(String(msg));
    }
  };
}

/**
 * @param {string} id
 * @param {string} type
 * @param {Record<string, unknown>} [payload]
 * @returns {any}
 */
function request(id, type, payload = {}) {
  return { id, type, payload };
}

/**
 * @param {{ sent: string[] }} sock
 * @returns {any[]}
 */
function snapshots(sock) {
  return sock.sent
    .map((m) => JSON.parse(m))
    .filter((m) => m.type === 'automation-schedule-snapshot')
    .map((m) => m.payload);
}

/**
 * @param {{ sent: string[] }} sock
 * @param {string} id
 * @returns {any}
 */
function replyOf(sock, id) {
  return sock.sent.map((m) => JSON.parse(m)).find((m) => m.id === id);
}

function bindFresh() {
  const schedule = createAutomationSchedule({
    store: createAutomationScheduleStore({ filePath: null }),
    listWorkspaces: () => [],
    applyAutoAdvance: () => 'unchanged',
    now: () => NOW,
    setTimer: () => null,
    clearTimer: () => {}
  });
  bindAutomationSchedule(schedule);
  return schedule;
}

afterEach(() => {
  __resetAutomationScheduleForTest();
});

describe('automation schedule channel (UI-c4ic3)', () => {
  test('answers a subscribe with the current schedule', () => {
    bindFresh();
    const sock = fakeSocket();

    handleSubscribeAutomationSchedule(
      /** @type {any} */ (sock),
      request('s1', 'subscribe-automation-schedule', { id: 'deck' })
    );

    expect(snapshots(sock)).toEqual([
      {
        type: 'automation-schedule-snapshot',
        id: 'deck',
        on_at: null,
        off_at: null,
        missed_on_at: null
      }
    ]);
  });

  test('pushes a set schedule to every subscriber', () => {
    bindFresh();
    const watcher = fakeSocket();
    const setter = fakeSocket();
    handleSubscribeAutomationSchedule(
      /** @type {any} */ (watcher),
      request('s1', 'subscribe-automation-schedule')
    );

    handleAutomationScheduleSet(
      /** @type {any} */ (setter),
      request('m1', 'automation-schedule-set', {
        on_at: NOW + 1000,
        off_at: NOW + 2000
      })
    );

    expect(replyOf(setter, 'm1')).toMatchObject({
      ok: true,
      payload: { on_at: NOW + 1000, off_at: NOW + 2000 }
    });
    expect(snapshots(watcher).at(-1)).toMatchObject({
      on_at: NOW + 1000,
      off_at: NOW + 2000
    });
  });

  test('answers a refused set with bad_request and the current schedule', () => {
    bindFresh();
    const sock = fakeSocket();

    handleAutomationScheduleSet(
      /** @type {any} */ (sock),
      request('m1', 'automation-schedule-set', {
        on_at: NOW + 2000,
        off_at: NOW + 1000
      })
    );

    expect(replyOf(sock, 'm1')).toMatchObject({
      ok: false,
      error: { code: 'bad_request', message: 'off_at must be after on_at' }
    });
  });

  test('clears the schedule on cancel', () => {
    const schedule = bindFresh();
    schedule.set({ on_at: null, off_at: NOW + 1000 });
    const sock = fakeSocket();

    handleAutomationScheduleCancel(
      /** @type {any} */ (sock),
      request('c1', 'automation-schedule-cancel')
    );

    expect(schedule.snapshot()).toEqual({
      on_at: null,
      off_at: null,
      missed_on_at: null
    });
  });

  test('stops pushing to a detached connection', () => {
    const schedule = bindFresh();
    const sock = fakeSocket();
    handleSubscribeAutomationSchedule(
      /** @type {any} */ (sock),
      request('s1', 'subscribe-automation-schedule')
    );

    detachAutomationSchedule(/** @type {any} */ (sock));
    schedule.set({ on_at: null, off_at: NOW + 1000 });

    expect(snapshots(sock)).toHaveLength(1);
  });

  test('sends the schedule to a tab that subscribed before the binding', () => {
    const sock = fakeSocket();
    handleSubscribeAutomationSchedule(
      /** @type {any} */ (sock),
      request('s1', 'subscribe-automation-schedule')
    );

    bindFresh();

    expect(replyOf(sock, 's1')).toMatchObject({ ok: true });
    expect(snapshots(sock)).toEqual([
      {
        type: 'automation-schedule-snapshot',
        id: 'automation-schedule',
        on_at: null,
        off_at: null,
        missed_on_at: null
      }
    ]);
  });

  test('refuses requests while no schedule is running', () => {
    const sock = fakeSocket();

    handleAutomationScheduleSet(
      /** @type {any} */ (sock),
      request('m1', 'automation-schedule-set', { on_at: NOW + 1000 })
    );

    expect(replyOf(sock, 'm1')).toMatchObject({
      ok: false,
      error: { code: 'unavailable' }
    });
  });

  test('routes the cancel message through the connection switch', async () => {
    const schedule = bindFresh();
    schedule.set({ on_at: NOW + 1000, off_at: null });
    const sock = fakeSocket();

    await handleMessage(
      /** @type {any} */ (sock),
      Buffer.from(
        JSON.stringify({
          id: 'c1',
          type: 'automation-schedule-cancel',
          payload: {}
        })
      )
    );

    expect(replyOf(sock, 'c1')).toMatchObject({ ok: true });
    expect(schedule.snapshot().on_at).toBeNull();
  });
});
