import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { removeTempDir } from '../test/remove-temp-dir.js';
import {
  createAutomationScheduleStore,
  parseAutomationSchedule
} from './automation-schedule-store.js';

/** @type {string} */
let tmp_dir;
/** @type {string} */
let file;
/** @type {string[]} */
let warnings;

function makeStore() {
  return createAutomationScheduleStore({
    filePath: () => file,
    warn: (message) => warnings.push(message)
  });
}

beforeEach(() => {
  tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-automation-sched-'));
  file = path.join(tmp_dir, 'bdui', 'automation-schedule.json');
  warnings = [];
});

afterEach(() => {
  removeTempDir(tmp_dir);
});

describe('automation schedule store (UI-c4ic3)', () => {
  test('reads no schedule without a file', () => {
    const store = makeStore();

    const schedule = store.snapshot();

    expect(schedule).toEqual({ on_at: null, off_at: null, missed_on_at: null });
    expect(warnings).toEqual([]);
  });

  test('keeps a schedule across a restart', () => {
    makeStore().update({ on_at: 1000, off_at: 2000 });
    const restarted = makeStore();

    const schedule = restarted.snapshot();

    expect(schedule).toEqual({ on_at: 1000, off_at: 2000, missed_on_at: null });
  });

  test('reads a corrupt file as no schedule with one warning', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');

    const schedule = makeStore().snapshot();

    expect(schedule).toEqual({ on_at: null, off_at: null, missed_on_at: null });
    expect(warnings).toHaveLength(1);
  });

  test('throws a strict change it cannot write and keeps the old schedule', () => {
    const store = makeStore();
    store.update({ off_at: 5000 });
    removeTempDir(path.dirname(file));
    fs.writeFileSync(path.dirname(file), 'not a directory');

    expect(() => store.clear({ strict: true })).toThrow(
      /schedule write failed/
    );
    expect(store.snapshot().off_at).toBe(5000);
  });

  test('holds a non-strict change in memory when the write fails', () => {
    const store = makeStore();
    store.snapshot();
    fs.writeFileSync(path.dirname(file), 'not a directory');

    store.update({ off_at: 5000 });

    expect(store.snapshot().off_at).toBe(5000);
    expect(warnings).toHaveLength(1);
  });

  test('tells listeners only about an effective change', () => {
    const store = makeStore();
    /** @type {any[]} */
    const seen = [];
    store.onChange((schedule) => seen.push(schedule));

    store.update({ off_at: 5000 });
    store.update({ off_at: 5000 });
    store.clear();

    expect(seen).toEqual([
      { on_at: null, off_at: 5000, missed_on_at: null },
      { on_at: null, off_at: null, missed_on_at: null }
    ]);
  });
});

describe('parseAutomationSchedule (UI-c4ic3)', () => {
  test('drops a stored turn-off that is not after the turn-on', () => {
    const schedule = parseAutomationSchedule({ on_at: 2000, off_at: 1000 });

    expect(schedule).toEqual({ on_at: null, off_at: null, missed_on_at: null });
  });

  test('reads a malformed field as null', () => {
    const schedule = parseAutomationSchedule({
      on_at: 'soon',
      off_at: 3000,
      missed_on_at: -1
    });

    expect(schedule).toEqual({ on_at: null, off_at: 3000, missed_on_at: null });
  });
});
