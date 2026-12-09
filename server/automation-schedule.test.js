import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../test/remove-temp-dir.js';
import { createAutomationScheduleStore } from './automation-schedule-store.js';
import {
  createAutomationSchedule,
  createQueueAutoAdvanceApplier
} from './automation-schedule.js';
import { createQueueStore } from './worker/queue-store.js';

const HOUR = 60 * 60 * 1000;

/**
 * A fake clock and timer: `advance` moves the clock and fires every due timer.
 */
function fakeClock(start = 10 * HOUR) {
  let t = start;
  /** @type {Array<{ at: number, fn: () => void, handle: number }>} */
  let timers = [];
  let next_handle = 1;
  return {
    now: () => t,
    /**
     * @param {() => void} fn
     * @param {number} ms
     */
    setTimer(fn, ms) {
      const handle = next_handle++;
      timers.push({ at: t + ms, fn, handle });
      return handle;
    },
    /** @param {number} handle */
    clearTimer(handle) {
      timers = timers.filter((timer) => timer.handle !== handle);
    },
    /** @param {number} ms */
    advance(ms) {
      t += ms;
      for (;;) {
        const due = timers.find((timer) => timer.at <= t);
        if (!due) {
          return;
        }
        timers = timers.filter((timer) => timer !== due);
        due.fn();
      }
    },
    pending: () => timers.length
  };
}

/**
 * A schedule over two repos whose `auto_advance` lives in `flags`.
 *
 * @param {{ store?: ReturnType<typeof createAutomationScheduleStore>, flags?: Record<string, boolean>, clock?: ReturnType<typeof fakeClock> }} [input]
 */
function setup(input = {}) {
  const clock = input.clock ?? fakeClock();
  const store =
    input.store ?? createAutomationScheduleStore({ filePath: null });
  /** @type {Record<string, boolean>} */
  const flags = input.flags ?? { '/tmp/repo-a': false, '/tmp/repo-b': true };
  /** @type {Array<[string, boolean]>} */
  const changed = [];
  const schedule = createAutomationSchedule({
    store,
    listWorkspaces: () => Object.keys(flags),
    applyAutoAdvance: (workspace, on) => {
      if (flags[workspace] === on) {
        return 'unchanged';
      }
      flags[workspace] = on;
      changed.push([workspace, on]);
      return 'changed';
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  });
  return { clock, store, flags, changed, schedule };
}

describe('automation schedule timer (UI-c4ic3)', () => {
  test('turns every repo on at the turn-on time, skipping repos already on', () => {
    const { clock, changed, schedule } = setup();
    schedule.start();
    schedule.set({ on_at: clock.now() + HOUR, off_at: null });

    clock.advance(HOUR);

    expect(changed).toEqual([['/tmp/repo-a', true]]);
    expect(schedule.snapshot().on_at).toBeNull();
  });

  test('turns every repo off at the turn-off time after the turn-on', () => {
    const { clock, flags, schedule } = setup();
    schedule.start();
    schedule.set({
      on_at: clock.now() + HOUR,
      off_at: clock.now() + 3 * HOUR
    });

    clock.advance(3 * HOUR);

    expect(flags).toEqual({ '/tmp/repo-a': false, '/tmp/repo-b': false });
    expect(schedule.snapshot()).toEqual({
      on_at: null,
      off_at: null,
      missed_on_at: null
    });
  });

  test('refuses a turn-off that is not after the turn-on', () => {
    const { clock, schedule } = setup();
    schedule.start();

    const result = schedule.set({
      on_at: clock.now() + 2 * HOUR,
      off_at: clock.now() + 2 * HOUR
    });

    expect(result).toEqual({
      ok: false,
      reason: 'off_at must be after on_at',
      schedule: { on_at: null, off_at: null, missed_on_at: null }
    });
  });

  test('refuses an empty schedule and a past time', () => {
    const { clock, schedule } = setup();
    schedule.start();

    const empty = schedule.set({ on_at: null, off_at: null });
    const past = schedule.set({ on_at: clock.now() - 1, off_at: null });

    expect([empty.ok, past.ok]).toEqual([false, false]);
  });

  test('cancels the pending times and disarms the timer', () => {
    const { clock, changed, schedule } = setup();
    schedule.start();
    schedule.set({ on_at: clock.now() + HOUR, off_at: null });

    schedule.cancel();
    clock.advance(2 * HOUR);

    expect(changed).toEqual([]);
    expect(clock.pending()).toBe(0);
  });

  test('turns a turn-on missed while down into a marker without running it', () => {
    const store = createAutomationScheduleStore({ filePath: null });
    const clock = fakeClock();
    store.update({ on_at: clock.now() - HOUR });
    const { changed, schedule } = setup({ store, clock });

    schedule.start();

    expect(changed).toEqual([]);
    expect(schedule.snapshot()).toEqual({
      on_at: null,
      off_at: null,
      missed_on_at: clock.now() - HOUR
    });
  });

  test('runs a turn-off missed while down right after start', () => {
    const store = createAutomationScheduleStore({ filePath: null });
    const clock = fakeClock();
    store.update({ off_at: clock.now() - HOUR });
    const { changed, schedule } = setup({ store, clock });

    schedule.start();

    expect(changed).toEqual([['/tmp/repo-b', false]]);
    expect(schedule.snapshot().off_at).toBeNull();
  });

  test('clears a missed marker when a new schedule is set', () => {
    const store = createAutomationScheduleStore({ filePath: null });
    const clock = fakeClock();
    store.update({ on_at: clock.now() - HOUR });
    const { schedule } = setup({ store, clock });
    schedule.start();

    schedule.set({ on_at: null, off_at: clock.now() + HOUR });

    expect(schedule.snapshot().missed_on_at).toBeNull();
  });

  test('keeps the turn-off stored until every repo was turned off', () => {
    const clock = fakeClock();
    const store = createAutomationScheduleStore({ filePath: null });
    /** @type {Array<number|null>} */
    const seen = [];
    const schedule = createAutomationSchedule({
      store,
      listWorkspaces: () => ['/tmp/repo-a', '/tmp/repo-b'],
      applyAutoAdvance: () => {
        seen.push(store.snapshot().off_at);
        return 'changed';
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    schedule.start();
    schedule.set({ on_at: null, off_at: clock.now() + HOUR });

    clock.advance(HOUR);

    expect(seen).toEqual([clock.now(), clock.now()]);
    expect(store.snapshot().off_at).toBeNull();
  });

  test('refuses a set it cannot write and keeps the old schedule', () => {
    const store = createAutomationScheduleStore({
      filePath: () => '/tmp/unwritable/automation-schedule.json',
      fs: /** @type {any} */ ({
        readFileSync: () => {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
        mkdirSync: () => {
          throw new Error('EROFS');
        }
      }),
      warn: () => {}
    });
    const { clock, schedule } = setup({ store });
    schedule.start();

    const result = schedule.set({ on_at: clock.now() + HOUR, off_at: null });

    expect(result).toMatchObject({ ok: false, write_failed: true });
    expect(schedule.snapshot().on_at).toBeNull();
  });

  test('keeps running the other repos when one repo throws', () => {
    const clock = fakeClock();
    /** @type {string[]} */
    const seen = [];
    const log = vi.fn();
    const schedule = createAutomationSchedule({
      store: createAutomationScheduleStore({ filePath: null }),
      listWorkspaces: () => ['/tmp/repo-a', '/tmp/repo-b'],
      applyAutoAdvance: (workspace) => {
        seen.push(workspace);
        if (workspace === '/tmp/repo-a') {
          throw new Error('boom');
        }
        return 'changed';
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log
    });
    schedule.start();
    schedule.set({ on_at: clock.now() + HOUR, off_at: null });

    clock.advance(HOUR);

    expect(seen).toEqual(['/tmp/repo-a', '/tmp/repo-b']);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('queue auto_advance applier (UI-c4ic3)', () => {
  /**
   * @param {{ auto_advance: boolean, conflicts?: number }} input
   */
  function fakeQueue(input) {
    let auto_advance = input.auto_advance;
    let revision = 1;
    let conflicts = input.conflicts ?? 0;
    return {
      snapshot: vi.fn(() => ({ revision, auto_advance })),
      toggleAutoAdvance: vi.fn(
        (
          /** @type {string} */ _workspace,
          /** @type {{ expected_revision: number, on: boolean }} */ req
        ) => {
          if (conflicts > 0) {
            conflicts -= 1;
            revision += 1;
            return { ok: false, conflict: true };
          }
          if (req.expected_revision !== revision) {
            return { ok: false, conflict: true };
          }
          auto_advance = req.on;
          revision += 1;
          return { ok: true, conflict: false };
        }
      )
    };
  }

  test('toggles under the snapshot revision and announces the change', async () => {
    const queue = fakeQueue({ auto_advance: false });
    const emitChanged = vi.fn();
    const tick = vi.fn();
    const apply = createQueueAutoAdvanceApplier({
      queueStore: () => queue,
      emitChanged,
      tick
    });

    const outcome = apply('/tmp/repo-a', true);
    await Promise.resolve();
    await Promise.resolve();

    expect(outcome).toBe('changed');
    expect(queue.toggleAutoAdvance).toHaveBeenCalledWith('/tmp/repo-a', {
      expected_revision: 1,
      on: true
    });
    expect(emitChanged).toHaveBeenCalledWith('/tmp/repo-a');
    expect(tick).toHaveBeenCalledWith('/tmp/repo-a');
  });

  test('retries once after a revision conflict', () => {
    const queue = fakeQueue({ auto_advance: true, conflicts: 1 });
    const apply = createQueueAutoAdvanceApplier({
      queueStore: () => queue,
      emitChanged: vi.fn(),
      tick: vi.fn()
    });

    const outcome = apply('/tmp/repo-a', false);

    expect(outcome).toBe('changed');
    expect(queue.toggleAutoAdvance).toHaveBeenCalledTimes(2);
  });

  test('leaves an already-off queue without restart intent unchanged', () => {
    const queue = fakeQueue({ auto_advance: false });
    const emitChanged = vi.fn();
    const apply = createQueueAutoAdvanceApplier({
      queueStore: () => queue,
      emitChanged,
      tick: vi.fn()
    });

    const outcome = apply('/tmp/repo-a', false);

    expect(outcome).toBe('unchanged');
    expect(queue.toggleAutoAdvance).not.toHaveBeenCalled();
    expect(emitChanged).not.toHaveBeenCalled();
  });

  test('persists and announces scheduled cancellation for only the selected workspace', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-schedule-'));
    const filePathFor = (/** @type {string} */ workspace) =>
      path.join(dir, workspace + '.json');
    try {
      const initial = createQueueStore({ filePathFor });
      initial.setAutoAdvance('a', true);
      initial.setAutoAdvance('b', true);
      const restarted = createQueueStore({ filePathFor });
      const emitChanged = vi.fn();
      const tick = vi.fn();
      const apply = createQueueAutoAdvanceApplier({
        queueStore: () => restarted,
        emitChanged,
        tick
      });

      const outcome = apply('a', false);

      const cold = createQueueStore({ filePathFor });
      expect(outcome).toBe('changed');
      expect(cold.restoreAutoAdvanceAfterRestart('a').ok).toBe(false);
      expect(cold.snapshot('b').auto_advance_restart_pending).toBe(true);
      expect(emitChanged.mock.calls).toEqual([['a']]);
      expect(tick).not.toHaveBeenCalled();
    } finally {
      removeTempDir(dir);
    }
  });

  test('reports a failed scheduled cancellation and announces a successful retry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-schedule-'));
    const file = path.join(dir, 'queue.json');
    const filePathFor = () => file;
    try {
      createQueueStore({ filePathFor }).setAutoAdvance('a', true);
      const restarted = createQueueStore({ filePathFor });
      const emitChanged = vi.fn();
      const apply = createQueueAutoAdvanceApplier({
        queueStore: () => restarted,
        emitChanged,
        tick: vi.fn()
      });
      fs.mkdirSync(file + '.tmp');

      const failed = apply('a', false);
      fs.rmdirSync(file + '.tmp');
      const retried = apply('a', false);

      expect(failed).toBe('failed');
      expect(retried).toBe('changed');
      expect(emitChanged.mock.calls).toEqual([['a']]);
      expect(
        createQueueStore({ filePathFor }).snapshot('a')
      ).not.toHaveProperty('auto_advance_restart_pending');
    } finally {
      removeTempDir(dir);
    }
  });
});
