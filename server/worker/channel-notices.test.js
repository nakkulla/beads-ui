import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createChannelNotices, noticeName } from './channel-notices.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MESSAGE = { channel: '111111111111111111', id: '333333333333333333' };

/** @type {string} */
let file;

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-notices-'));
  file = path.join(root, 'bdui', 'channel-notices.json');
  vi.useFakeTimers({ now: Date.parse('2026-12-24T12:00:00Z') });
  return () => {
    vi.useRealTimers();
    removeTempDir(root);
  };
});

/** @param {Partial<Parameters<typeof createChannelNotices>[0]>} [options] */
function open(options = {}) {
  return createChannelNotices({
    filePath: () => file,
    log: () => {},
    ...options
  });
}

describe('channel notices sending', () => {
  test('sends one name once across a restart', async () => {
    const deliver = vi.fn(async () => MESSAGE);

    const first = await open().once('pr', deliver);
    const second = await open().once('pr', deliver);

    expect([first, second]).toEqual([true, false]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test('sends one name once when two callers race', async () => {
    const notices = open();
    const deliver = vi.fn(async () => MESSAGE);

    await Promise.all([
      notices.once('pr', deliver),
      notices.once('pr', deliver)
    ]);

    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test('records the name privately before the post leaves', async () => {
    /** @type {string[]} */
    const during = [];

    await open().once('pr', async () => {
      during.push(JSON.parse(fs.readFileSync(file, 'utf8')).notices.pr.state);
      return MESSAGE;
    });

    expect(during).toEqual(['sending']);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test.each([
    ['a lost answer', async () => null],
    [
      'a rejected transport',
      async () => {
        throw new Error('socket closed');
      }
    ]
  ])('never resends after %s', async (_name, lose) => {
    const deliver = vi.fn(lose);

    await open().once('pr', deliver);
    await open().once('pr', deliver);

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(open().get('pr')).toMatchObject({ state: 'unknown' });
  });

  test('sends nothing when the name cannot be saved', async () => {
    const deliver = vi.fn(async () => MESSAGE);
    const renameSync = vi.fn(() => {
      throw new Error('disk full');
    });

    const sent = await open({ fs: { ...fs, renameSync } }).once('pr', deliver);

    expect(sent).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('sends nothing for a name only recorded as seen', async () => {
    const deliver = vi.fn(async () => MESSAGE);
    open().see('pr');

    await open().once('pr', deliver);

    expect(deliver).not.toHaveBeenCalled();
  });

  test('keeps writing the file it read when the state home moves', async () => {
    const other = path.join(
      path.dirname(file),
      'other',
      'channel-notices.json'
    );
    let current = file;
    const notices = open({ filePath: () => current });
    notices.see('old');

    current = other;
    await notices.once('pr', async () => MESSAGE);

    expect(
      Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).notices)
    ).toEqual(['old', 'pr']);
    expect(fs.existsSync(other)).toBe(false);
  });

  test('sets a damaged file aside without repeating a name it still shows', async () => {
    const old = noticeName.failed({
      bead_id: 'UI-1',
      attempt_id: 'UI-1-1',
      kind: 'hold',
      reason: '"검사" 실패'
    });
    const notices = open();
    await notices.once(old, async () => MESSAGE);
    notices.see(noticeName.directScanStart('/repo'));
    notices.see('later');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, -20));

    const restarted = open();
    const sent = [
      await restarted.once(old, async () => MESSAGE),
      await restarted.once('pr', async () => MESSAGE)
    ];

    expect(sent).toEqual([false, true]);
    expect(restarted.get(noticeName.directScanStart('/repo'))).toBeNull();
    expect(
      fs
        .readdirSync(path.dirname(file))
        .some((name) => name.startsWith('channel-notices.json.corrupt-'))
    ).toBe(true);
  });
});

describe('channel notices editing', () => {
  test('rewrites the saved message after a restart', async () => {
    await open().once('group', async () => MESSAGE);
    const edit = vi.fn(async () => MESSAGE);

    const edited = await open().revise('group', '두 건', edit);

    expect(edited).toBe(true);
    expect(edit).toHaveBeenCalledExactlyOnceWith('두 건', MESSAGE);
  });

  test('retries a failed edit twice, one minute apart', async () => {
    const notices = open();
    await notices.once('group', async () => MESSAGE);
    const edit = vi.fn(async () => null);

    const edited = notices.revise('group', '두 건', edit);
    await vi.advanceTimersByTimeAsync(59_999);
    const before_minute = edit.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(before_minute).toBe(1);
    expect(edit).toHaveBeenCalledTimes(3);
    expect(await edited).toBe(false);
  });

  test('uses only the tries a restart left of the same content', async () => {
    const edit = vi.fn(async () => null);
    const first = open({ setTimer: () => /** @type {any} */ ({}) });
    await first.once('group', async () => MESSAGE);
    void first.revise('group', '두 건', edit);
    await vi.advanceTimersByTimeAsync(0);

    void open().revise('group', '두 건', edit);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const tried = edit.mock.calls.length;
    await open().revise('group', '두 건', edit);

    expect(tried).toBe(3);
    expect(edit).toHaveBeenCalledTimes(3);
  });

  test('gives a new content its own tries', async () => {
    const notices = open();
    await notices.once('group', async () => MESSAGE);
    const given_up = notices.revise('group', '두 건', async () => null);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await given_up;

    const edited = await open().revise('group', '세 건', async () => MESSAGE);

    expect(edited).toBe(true);
  });

  test('drops the retry of an edit that a newer one replaced', async () => {
    const notices = open();
    await notices.once('group', async () => MESSAGE);
    /** @type {string[]} */
    const written = [];
    let online = false;
    const edit = async (/** @type {string} */ content) => {
      if (!online) {
        return null;
      }
      written.push(content);
      return MESSAGE;
    };

    void notices.revise('group', '두 건', edit);
    await vi.advanceTimersByTimeAsync(1000);
    online = true;
    await notices.revise('group', '세 건', edit);
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(written).toEqual(['세 건']);
  });

  test('edits only after the first post has its message number', async () => {
    const notices = open();
    /** @type {(value: typeof MESSAGE) => void} */
    let answer = () => {};
    const sending = notices.once(
      'group',
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const edit = vi.fn(async () => MESSAGE);

    const edited = notices.revise('group', '두 건', edit);
    await vi.advanceTimersByTimeAsync(0);
    const early = edit.mock.calls.length;
    answer(MESSAGE);
    await sending;

    expect(early).toBe(0);
    expect(await edited).toBe(true);
  });

  test('refuses an edit when the first post has no message number', async () => {
    const notices = open();
    await notices.once('group', async () => null);
    const edit = vi.fn(async () => MESSAGE);

    const edited = await notices.revise('group', '두 건', edit);

    expect(edited).toBe(false);
    expect(edit).not.toHaveBeenCalled();
  });
});

describe('channel notices retention', () => {
  test('keeps a listed name past thirty days and across a restart', async () => {
    const deliver = vi.fn(async () => MESSAGE);
    const notices = open();
    await notices.once('pr', deliver);
    notices.retain('/repo', ['pr']);

    vi.advanceTimersByTime(31 * DAY_MS);
    const restarted = open();
    await restarted.once('other', deliver);
    await restarted.once('pr', deliver);

    expect(deliver).toHaveBeenCalledTimes(2);
    expect(restarted.get('pr')).toMatchObject({ used_by: '/repo' });
  });

  test('marks a listed name that is recorded only later', async () => {
    const notices = open();
    notices.retain('/repo', ['pr']);

    await notices.once('pr', async () => MESSAGE);

    expect(open().get('pr')).toMatchObject({ used_by: '/repo' });
  });

  test('forgets a name thirty days after it left its list', async () => {
    const notices = open();
    notices.see('pr');
    notices.retain('/repo', ['pr']);
    vi.advanceTimersByTime(31 * DAY_MS);
    notices.retain('/repo', []);

    vi.advanceTimersByTime(29 * DAY_MS);
    notices.see('first');
    const kept = notices.get('pr');
    vi.advanceTimersByTime(2 * DAY_MS);
    notices.see('second');

    expect(kept).not.toBeNull();
    expect(notices.get('pr')).toBeNull();
  });

  test('leaves the names of another list alone', () => {
    const notices = open();
    notices.see('pr');
    notices.retain('/repo', ['pr']);

    notices.retain('/other', []);

    expect(notices.get('pr')).toMatchObject({ used_by: '/repo' });
  });
});

describe('channel notice names', () => {
  test('gives one PR one name however its address is written', () => {
    expect(noticeName.prSubmitted('https://github.com/O/r/pull/7/')).toBe(
      noticeName.prSubmitted('https://github.com/o/R/pull/7')
    );
  });

  test('separates a PR that newly waits for a merge decision', () => {
    const url = 'https://github.com/o/r/pull/7';

    expect(noticeName.prSubmitted(url, true)).not.toBe(
      noticeName.prSubmitted(url)
    );
  });
});
