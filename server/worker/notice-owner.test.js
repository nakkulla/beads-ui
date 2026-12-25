import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createHistoryFeed } from './history-feed.js';
import { hubAttemptDirectory, writeHubRecord } from './hub-attempt.js';
import {
  createNoticeOwner,
  issueProgress,
  returnWindowOf
} from './notice-owner.js';
import { createQueueStore } from './queue-store.js';
import { autoProceedBasis } from './resolve-session.js';
import { noticeOwnerPath, queueFilePath } from './state-paths.js';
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

describe('the end of what a notice asks for (UI-n22x)', () => {
  const MERGED = '1'.repeat(40);
  const FAILURE = {
    bead_id: 'UI-1',
    failure_class: '배포 실패',
    reason: 'cleanup_failed:script_failed'
  };

  /** @param {Record<string, any>} [patch] */
  function deployment(patch = {}) {
    return {
      schema: 1,
      kind: 'deploy',
      repo_id: ROOT,
      attempt_id: 'run-1',
      state: 'failed',
      subjects: [{ bead_id: 'UI-1', merged_sha: MERGED }],
      effective_base_sha: 'b'.repeat(40),
      target_base: 'main',
      target_sha: MERGED,
      source: 'automatic',
      script_mode: '100755',
      script_blob_sha: 'c'.repeat(40),
      requested_at: 1,
      started_at: 2,
      finished_at: 3,
      failure: {
        code: 'script_failed',
        fingerprint: 'f',
        detail: '',
        interrupted: false,
        summary: 'relay request exhausted'
      },
      ...patch
    };
  }

  /** An issue whose deployment after the merge failed. */
  function stoppedQueue() {
    return {
      pr_wait: [
        {
          bead_id: 'UI-1',
          added_at: 1,
          pr_url: 'https://github.com/o/r/pull/1',
          merge_sha: MERGED,
          cleanup_cursor: 'repo_operations'
        }
      ],
      repo_operations: { run: deployment() },
      cleanup_failed: {
        'UI-1': {
          step: 'repo_operations',
          reason: 'script_failed',
          at: 10,
          deploy_operation_id: 'run'
        }
      }
    };
  }

  /** The same deployment, run again and failed again. */
  function failAgain(/** @type {any} */ queue, summary = 'other reason') {
    queue.repo_operations.again = deployment({
      attempt_id: 'run-2',
      retry_of: 'run',
      failure: { ...deployment().failure, summary }
    });
    queue.cleanup_failed['UI-1'] = {
      ...queue.cleanup_failed['UI-1'],
      at: 30,
      deploy_operation_id: 'again'
    };
  }

  /**
   * A repository on issue threads over a queue file the test writes, as the
   * store reads it.
   */
  function stoppedIssue() {
    /** @type {any} */
    const fields = stoppedQueue();
    const state = {
      readable: true,
      events: /** @type {any[]} */ ([]),
      attempt: /** @type {any} */ (null)
    };
    const feed = createHistoryFeed({ workspace_root: ROOT });
    const append = vi.fn(feed.append);
    const sends = {
      needsHuman: vi.fn(async () => {}),
      hold: vi.fn(async () => {}),
      awaitingUser: vi.fn(async () => {}),
      enabled: () => false
    };
    function queue() {
      if (!state.readable) {
        throw new Error('queue unreadable');
      }
      const file = queueFilePath(ROOT);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(fields));
      return createQueueStore().snapshot(ROOT);
    }
    const questions = createThreadQuestions({
      root_dir: ROOT,
      hub: async () => ({ ok: true, events: state.events }),
      windowRecord: (tmux_window) => ({ bead_id: 'UI-1', tmux_window })
    });
    function open() {
      return createNoticeOwner({
        workspace_root: ROOT,
        notifier: /** @type {any} */ (sends),
        feed: { ...feed, append },
        questions,
        attempt: () => state.attempt,
        queue,
        facts: () => ({ repo: ROOT })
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
    /** @returns {any[]} */
    const closed = () =>
      feed.read().events.filter((event) => event.kind === 'notice_closed');
    const keys = () => Object.keys(saved().records);
    const requests = () =>
      feed.read().events.filter((event) => event.kind === 'notice_request');
    return {
      fields,
      state,
      append,
      service,
      open,
      closed,
      keys,
      requests,
      queue
    };
  }

  const RUNNING = {
    ...FAILURE,
    conversation: { session: 'already_running', tmux_window: 'resolve' }
  };
  const WINDOW = {
    id: 'opened',
    kind: 'opened',
    delivery_mode: 'discord_only',
    window_id: 'w',
    answer: null
  };
  const QUESTION = {
    ...WINDOW,
    id: 'question',
    kind: 'question',
    discord: 'sent',
    answer: 'answered'
  };

  /** @param {Record<string, any>} [overrides] */
  function live(overrides = {}) {
    return {
      bead_id: 'UI-1',
      kind: 'resolve',
      failure_class: '배포 실패',
      provider: 'claude',
      tmux_session: 'work',
      tmux_window: 'resolve',
      pane_id: '%1',
      launched_at: 25,
      state: 'live',
      settled_at: null,
      automatic: true,
      ...overrides
    };
  }

  test.each([
    'implementation',
    'other class',
    'same class',
    'other fingerprint',
    'no opening'
  ])(
    'posts immediately without borrowing a question from %s',
    async (other) => {
      const { fields, state, service, requests, queue, closed } =
        stoppedIssue();
      const basis = autoProceedBasis(queue(), 'UI-1', ROOT);
      const attempt = {
        bead_id: 'UI-1',
        attempt_id: 'UI-1-1',
        session_id: 's',
        status: 'done',
        finished_at: 5,
        continuity: { question: true }
      };
      state.attempt = attempt;
      state.events = [WINDOW, { ...QUESTION, answer: 'waiting' }];
      const dir = hubAttemptDirectory(ROOT, attempt.attempt_id);
      fs.mkdirSync(dir, { recursive: true });
      writeHubRecord(dir, 'control.json', {
        ...attempt,
        active: true,
        root_dir: ROOT,
        question_id: 'q',
        event_id: 'event',
        window_id: 'w',
        generation: 1
      });
      fields.attempts = { 'UI-1-1': attempt };
      fields.interactive_sessions = {
        window: live({
          kind: other === 'implementation' ? 'session_lane' : 'resolve',
          attempt_id: attempt.attempt_id,
          failure_class: other === 'other class' ? '폐기 실패' : '배포 실패',
          conversation: {
            stop: 'deploy',
            opened_failure:
              other === 'same class'
                ? {
                    ...basis,
                    target: {
                      kind: 'cleanup',
                      identity: 'cleanup:repo_operations:9'
                    }
                  }
                : other === 'other fingerprint'
                  ? { ...basis, fingerprint: 'different' }
                  : null
          }
        })
      };

      await service.notifier.needsHuman(RUNNING);
      const immediate = requests();
      service.observe();
      await vi.advanceTimersByTimeAsync(15_000);

      expect(immediate).toMatchObject([{ state: 'pending' }]);
      for (const field of [
        'window_id',
        'session_id',
        'generation',
        'call_id'
      ]) {
        expect(immediate[0]).not.toHaveProperty(field);
      }
      expect(immediate[0].refs).not.toHaveProperty('action_id');
      expect(closed()).toEqual([]);
    }
  );

  function investigating() {
    const issue = stoppedIssue();
    const { state, queue, fields } = issue;
    state.events = [WINDOW];
    fields.interactive_sessions = {
      window: live({
        conversation: {
          stop: 'deploy',
          opened_failure: autoProceedBasis(queue(), 'UI-1', ROOT)
        }
      })
    };
    return issue;
  }

  /** @param {any} fields */
  function startOtherRun(fields) {
    fields.attempts = {
      other: {
        attempt_id: 'other',
        bead_id: 'UI-1',
        repo: ROOT,
        started_at: Date.now(),
        status: 'running'
      }
    };
  }

  test.each(['pending', 'bridge', 'cancelled'])(
    'keeps the previous buttons until the next request is published (%s)',
    async (ending) => {
      const { service, state, fields, requests, keys, closed } = stoppedIssue();
      await service.notifier.needsHuman(FAILURE);
      const [first] = keys();
      state.events = [WINDOW];
      await service.notifier.needsHuman({
        ...FAILURE,
        conversation: { session: 'launched', tmux_window: 'resolve' }
      });
      await vi.advanceTimersByTimeAsync(1000);
      service.observe();
      const waiting = await service.actions(first);
      const early = closed();

      if (ending === 'bridge') {
        state.events.push(QUESTION);
      } else if (ending === 'cancelled') {
        startOtherRun(fields);
      }
      await vi.advanceTimersByTimeAsync(600_000);
      const result = await service.actions(first);

      expect(waiting?.state).toBe('open');
      expect(early).toEqual([]);
      if (ending === 'cancelled') {
        expect(requests()).toHaveLength(1);
        expect(result?.state).toBe('open');
        expect(closed()).toEqual([]);
      } else {
        expect(requests().map((event) => event.state)).toEqual([
          'pending',
          ending
        ]);
        expect(result).toMatchObject({ state: 'closed', outcome: 'replaced' });
        expect(closed()).toMatchObject([
          { reason: 'replaced', refs: { notice_key: first } }
        ]);
      }
    }
  );

  test('preserves immediate replacement by a windowless request', async () => {
    const { service, keys, closed } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    const [first] = keys();

    await service.notifier.needsHuman(FAILURE);

    expect(closed()).toMatchObject([
      { reason: 'replaced', refs: { notice_key: first } }
    ]);
  });

  test('keeps a published deployment notice open during an unrelated run', async () => {
    const { fields, service, keys, closed, requests } = investigating();
    await service.notifier.needsHuman(RUNNING);
    await vi.advanceTimersByTimeAsync(600_000);

    startOtherRun(fields);
    await vi.advanceTimersByTimeAsync(15_000);

    expect(requests()).toMatchObject([{ state: 'pending' }]);
    expect(closed()).toEqual([]);
    expect(await service.actions(keys()[0])).toMatchObject({ state: 'open' });
  });

  /** @param {boolean} asking */
  function parkedAttempt(asking) {
    const issue = stoppedIssue();
    const { fields, state } = issue;
    const attempt_id = 'UI-1-1';
    const attempt = {
      bead_id: 'UI-1',
      attempt_id,
      repo: ROOT,
      status: 'parked',
      transport: 'hub',
      session_id: 's',
      finished_at: 20,
      cause_detail: { awaiting_user: 'pick' },
      continuity: { phase: 'conversation', slot: false, question: asking }
    };
    state.attempt = attempt;
    fields.attempts = { [attempt_id]: attempt };
    fields.interactive_sessions = {
      lane: live({ kind: 'session_lane', attempt_id, tmux_window: 'UI-1' })
    };
    const dir = hubAttemptDirectory(ROOT, attempt_id);
    fs.mkdirSync(dir, { recursive: true });
    writeHubRecord(dir, 'control.json', {
      root_dir: ROOT,
      active: true,
      attempt_id,
      bead_id: 'UI-1',
      session_id: 's',
      window_id: 'w',
      generation: 1,
      question_id: asking ? 'q' : null,
      event_id: asking ? 'question' : null
    });
    return issue;
  }

  const REDISPATCH = {
    bead_id: 'UI-1',
    awaiting_user: 'pick',
    session: 'not_launched',
    reason: 'redispatch_refused'
  };

  test('preserves immediate redispatch refusal with a silent live attempt', async () => {
    const { service, requests } = parkedAttempt(false);

    await service.notifier.awaitingUser(REDISPATCH);

    expect(requests()).toMatchObject([{ state: 'pending' }]);
    expect(requests()[0]).not.toHaveProperty('window_id');
  });

  test('follows the active question by its control window without a launch', async () => {
    const { service, requests, state } = parkedAttempt(true);
    state.events = [{ ...QUESTION, answer: 'waiting' }];

    await service.notifier.awaitingUser(REDISPATCH);
    await vi.advanceTimersByTimeAsync(1000);

    expect(requests()).toMatchObject([
      { state: 'bridge', window_id: 'w', call_id: 'q' }
    ]);
  });

  test.each(['close', 'deadline'])(
    'keeps one actionable key through %s and retry',
    async (end) => {
      const { service, fields, requests, keys, closed } = investigating();
      await service.notifier.needsHuman(RUNNING);
      const [key] = keys();
      const early = requests();

      if (end === 'close') {
        fields.interactive_sessions = {};
      }
      await vi.advanceTimersByTimeAsync(end === 'close' ? 15_000 : 600_000);
      const view = await service.actions(key);
      failAgain(fields);
      service.observe();
      service.observe();

      expect(early).toEqual([]);
      expect(requests()).toMatchObject([
        {
          source_event_id: 'notice_request:' + key,
          state: 'pending',
          refs: { notice_key: key }
        }
      ]);
      const at = requests()[0].at;
      expect(service.get(key)).toMatchObject({
        first_requested_at: at,
        deadline_at: at + 10000,
        owner: 'bridge'
      });
      expect(view?.actions.map((action) => action.id)).toContain('retry');
      expect(closed()).toMatchObject([
        { source_event_id: 'notice_closed:' + key, reason: 'retried' }
      ]);
    }
  );

  test('closes on an answered question after the timeout and restart with channel pushes off', async () => {
    const { service, state, open, closed, keys, requests } = investigating();
    await service.notifier.needsHuman(RUNNING);
    await vi.advanceTimersByTimeAsync(600_000);
    service.stop();

    const restored = open();
    state.events.push(QUESTION);
    await vi.advanceTimersByTimeAsync(30_000);
    restored.observe();

    expect(requests()).toMatchObject([{ state: 'pending' }]);
    expect(closed()).toMatchObject([
      { refs: { notice_key: keys()[0] }, reason: 'session' }
    ]);
  });

  test('stops watching a silent window that closed after the deadline', async () => {
    const { fields, service, state, closed, keys } = investigating();
    await service.notifier.needsHuman(RUNNING);
    await vi.advanceTimersByTimeAsync(600_000);

    fields.interactive_sessions = {};
    await vi.advanceTimersByTimeAsync(15_000);
    state.events.push(QUESTION);
    await vi.advanceTimersByTimeAsync(15_000);

    expect(closed()).toEqual([]);
    expect(await service.actions(keys()[0])).toMatchObject({ state: 'open' });
  });

  test('keeps the retry result when a question comes later', async () => {
    const { fields, service, state, closed } = investigating();
    await service.notifier.needsHuman(RUNNING);
    await vi.advanceTimersByTimeAsync(600_000);

    failAgain(fields);
    service.observe();
    state.events.push(QUESTION);
    await vi.advanceTimersByTimeAsync(15_000);

    expect(closed()).toMatchObject([{ reason: 'retried' }]);
  });

  test.each(['before decision', 'before append', 'after append'])(
    'recovers a single request across a restart %s',
    async (when) => {
      const { service, open, append, keys, requests, state } = investigating();
      await service.notifier.needsHuman(RUNNING);
      const [key] = keys();
      await vi.advanceTimersByTimeAsync(599_999);
      const before = requests();
      if (when !== 'before decision') {
        const write = append.getMockImplementation();
        append.mockImplementationOnce((fact) => {
          if (when === 'after append') {
            write?.(fact);
          }
          throw new Error('interrupted');
        });
        await vi.advanceTimersByTimeAsync(1);
        state.events.push(QUESTION);
      }
      service.stop();

      open();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(before).toEqual([]);
      expect(requests()).toMatchObject([
        { source_event_id: 'notice_request:' + key, state: 'pending' }
      ]);
    }
  );

  test('preserves an already-running notice saved before deferred requests', async () => {
    const { service, open, requests, keys } = stoppedIssue();
    service.stop();
    const data = saved();
    const key = 'notice:UI-1:0123456789abcdef';
    data.records[key] = {
      key,
      method: 'needs_human',
      input: RUNNING,
      bead_id: 'UI-1',
      owner: 'bridge',
      state: 'bridge',
      owner_at: 50,
      window: true,
      first_requested_at: 50,
      deadline_at: 10050
    };
    fs.writeFileSync(noticeOwnerPath(ROOT), JSON.stringify(data));

    const restored = open();
    restored.observe();
    await vi.advanceTimersByTimeAsync(630_000);

    expect(restored.get(key)).toMatchObject({
      owner: 'bridge',
      first_requested_at: 50
    });
    expect(keys()).toEqual([key]);
    expect(requests()).toEqual([]);
  });

  test.each(
    /** @type {[string, (queue: any) => void][]} */ ([
      [
        'retried',
        (queue) => {
          queue.repo_operations.again = deployment({
            attempt_id: 'run-2',
            state: 'running',
            failure: null,
            retry_of: 'run'
          });
          queue.cleanup_failed = {};
        }
      ],
      [
        'session',
        (queue) => {
          const opening = {
            opening_id: 'opening-1',
            provider: 'claude',
            session_id: 'session-1',
            launched_at: 200
          };
          queue.interactive_sessions = {
            'UI-1:resolve': {
              ...opening,
              bead_id: 'UI-1',
              kind: 'resolve',
              shared_kind: 'deploy',
              tmux_session: 'interactive',
              tmux_window: 'resolve',
              pane_id: '%1',
              state: 'live',
              settled_at: null
            }
          };
          queue.repo_resolutions = {
            deploy: {
              repo: ROOT,
              kind: 'deploy',
              active: {
                ...opening,
                item: {
                  kind: 'deploy',
                  row: 'UI-1',
                  operation_id: 'run',
                  id: 'item',
                  pin: 'pin',
                  beads: ['UI-1'],
                  stage: 'repo_operations',
                  early: false,
                  summary: {}
                },
                recovered: false,
                closed: []
              },
              pending: [],
              history: [],
              links: []
            }
          };
        }
      ],
      [
        'replaced',
        (queue) => {
          queue.cleanup_failed['UI-1'] = {
            step: 'branch_cleanup',
            reason: 'worktree_remove_failed',
            at: 40
          };
        }
      ],
      [
        'settled',
        (queue) => {
          queue.cleanup_failed = {};
          queue.pr_wait = [];
          queue.done = [{ bead_id: 'UI-1', added_at: 40 }];
        }
      ]
    ])
  )(
    'closes a notice once as %s, also across a restart',
    async (reason, change) => {
      const { fields, service, open, closed, keys } = stoppedIssue();
      await service.notifier.needsHuman(FAILURE);
      service.observe();
      const standing = closed();
      change(fields);
      vi.setSystemTime(300);

      service.observe();
      service.observe();
      service.stop();
      const restored = open();
      restored.observe();

      expect(standing).toEqual([]);
      expect(closed()).toMatchObject([
        {
          source_event_id: 'notice_closed:' + keys()[0],
          bead_id: 'UI-1',
          state: 'resolved',
          reason,
          at: 300,
          attempt_id: null,
          refs: { notice_key: keys()[0] }
        }
      ]);
      expect(await restored.actions(keys()[0])).toMatchObject({
        state: 'closed',
        outcome: reason,
        actions: []
      });
    }
  );

  test('writes a close that failed at the next look, by the reason it first had', async () => {
    const { fields, service, append, closed, keys } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    await service.notifier.needsHuman({ ...FAILURE, bead_id: 'UI-2' });
    failAgain(fields);
    append.mockReturnValueOnce({ ok: false, reason: 'write_failed' });

    service.observe();
    const first = closed().map((event) => event.bead_id);
    fields.repo_operations = {};
    service.observe();

    expect(first).toEqual(['UI-2']);
    expect(closed()).toMatchObject([
      { bead_id: 'UI-2', reason: 'settled' },
      { bead_id: 'UI-1', reason: 'retried', refs: { notice_key: keys()[0] } }
    ]);
  });

  test('closes nothing while the queue cannot be read', async () => {
    const { state, service, closed } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    state.readable = false;

    service.observe();

    expect(closed()).toEqual([]);
  });

  test('leaves a notice whose window asks for itself out of the history', async () => {
    const { fields, service, closed } = stoppedIssue();
    await service.notifier.needsHuman({
      ...FAILURE,
      conversation: { session: 'launched', tmux_window: 'resolve' }
    });
    fields.cleanup_failed = {};

    service.observe();

    expect(closed()).toEqual([]);
  });

  test('looks again when the queue changes, once per turn', async () => {
    const { fields, service, append, closed } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    /** @type {() => void} */
    let changed = () => {};
    service.start((listener) => {
      changed = listener;
      return () => {
        changed = () => {};
      };
    });
    failAgain(fields);
    append.mockClear();

    changed();
    changed();
    await Promise.resolve();

    expect(closed()).toHaveLength(1);
    expect(append).toHaveBeenCalledTimes(1);
  });

  test('keeps an open notice past seven days and forgets a closed one', async () => {
    const { fields, service, keys } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    const [open_key] = keys();
    vi.setSystemTime(Date.now() + 8 * 86400000);
    await service.notifier.needsHuman({ ...FAILURE, bead_id: 'UI-2' });
    const kept = keys();
    failAgain(fields);
    service.observe();
    await service.notifier.needsHuman({ ...FAILURE, bead_id: 'UI-3' });

    expect(kept).toContain(open_key);
    expect(keys()).not.toContain(open_key);
  });

  /** Drop the marks, as a server from before they were kept wrote the file. */
  function forgetMarks() {
    const data = saved();
    for (const row of Object.values(data.records)) {
      delete (/** @type {any} */ (row).halt);
    }
    fs.writeFileSync(noticeOwnerPath(ROOT), JSON.stringify(data));
  }

  test('closes an old notice without a mark behind a newer one, and the newer one with its stop', async () => {
    const { fields, service, open, closed, keys } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    failAgain(fields);
    const [older] = keys();
    const data = saved();
    const newer = 'notice:UI-1:' + 'f'.repeat(16);
    data.records[newer] = { ...data.records[older], key: newer };
    fs.writeFileSync(noticeOwnerPath(ROOT), JSON.stringify(data));
    forgetMarks();
    service.stop();
    const restored = open();

    restored.observe();
    const first = closed().map(({ refs, reason }) => [refs.notice_key, reason]);
    const waiting = await restored.actions(newer);
    fields.cleanup_failed = {};
    fields.pr_wait = [];
    fields.done = [{ bead_id: 'UI-1', added_at: 40 }];
    restored.observe();

    expect(first).toEqual([[older, 'replaced']]);
    expect(waiting).toMatchObject({ state: 'open', actions: [] });
    expect(
      closed().map(({ refs, reason }) => [refs.notice_key, reason])
    ).toEqual([
      [older, 'replaced'],
      [newer, 'settled']
    ]);
  });

  test.each([
    ['relay request exhausted', '같은 이유로'],
    ['another host refused', '다른 이유로']
  ])(
    'tells the next notice how the retry before it ended (%s)',
    async (summary, words) => {
      const { fields, service, closed, keys } = stoppedIssue();
      await service.notifier.needsHuman(FAILURE);
      const [first] = keys();
      const before = await service.actions(first);
      failAgain(fields, summary);

      await service.notifier.needsHuman(FAILURE);
      const [, second] = keys();
      const after = await service.actions(second);

      expect(before?.note).toBeNull();
      expect(closed()).toMatchObject([
        { reason: 'retried', refs: { notice_key: first } }
      ]);
      expect(after?.note).toContain(words);
      expect(after?.actions.map((action) => action.id)).toContain('retry');
    }
  );

  test('says nothing of a retry the notice before did not end by', async () => {
    const { fields, service, keys } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    fields.cleanup_failed['UI-1'].at = 30;

    await service.notifier.needsHuman(FAILURE);

    expect(await service.actions(keys()[1])).toMatchObject({
      state: 'open',
      note: null
    });
  });

  test('says nothing of a check before the merge that passed when the deployment stops later', async () => {
    const { fields, service, closed, keys } = stoppedIssue();
    const HEAD = '2'.repeat(40);
    const after_merge = { ...fields };
    const check = deployment({
      kind: 'verify',
      verify_stage: 'pre_merge',
      verify_head_sha: HEAD,
      verify_head_shas: [HEAD]
    });
    Object.assign(fields, {
      cleanup_failed: {},
      repo_operations: { check },
      completion_intents: {
        'UI-1': {
          target_base: 'main',
          phase: 'holding',
          subject: {
            role: 'root',
            bead_id: 'UI-1',
            pr_url: 'https://github.com/o/r/pull/1',
            head_sha: HEAD,
            base_sha: 'b'.repeat(40),
            merged_sha: null
          },
          active_op: null,
          terminal_reason: null,
          hold: {
            class: 'pre_merge_hold',
            cause: 'verify_failure',
            reason: 'script_failed',
            summary: null,
            operation_id: 'check',
            log_path: null,
            head_sha: HEAD,
            base_sha: 'b'.repeat(40),
            at: 5,
            comment_at: 5
          }
        }
      }
    });
    await service.notifier.hold({
      bead_id: 'UI-1',
      failure_class: '머지 전 검증 실패',
      reason: 'script_failed'
    });
    fields.repo_operations.passed = deployment({
      ...check,
      attempt_id: 'run-2',
      state: 'succeeded',
      failure: null,
      exit_code: 0,
      retry_of: 'check',
      force_request: 'person'
    });
    service.observe();
    const [first] = closed();
    delete fields.completion_intents;
    Object.assign(fields, after_merge, {
      repo_operations: {
        ...fields.repo_operations,
        ...after_merge.repo_operations
      }
    });

    await service.notifier.needsHuman(FAILURE);

    expect(first).toMatchObject({ reason: 'retried' });
    expect(await service.actions(keys()[1])).toMatchObject({
      state: 'open',
      note: null
    });
  });

  test('says nothing of a retry when the issue only went on from a question', async () => {
    const { fields, service, closed, keys } = stoppedIssue();
    const after_merge = { ...fields };
    const attempt = {
      attempt_id: 'UI-1-1',
      bead_id: 'UI-1',
      status: 'parked',
      repo: ROOT,
      cause_detail: { awaiting_user: 'pick' }
    };
    Object.assign(fields, {
      cleanup_failed: {},
      pr_wait: [],
      repo_operations: {},
      attempts: { 'UI-1-1': attempt }
    });
    await service.notifier.needsHuman({
      bead_id: 'UI-1',
      failure_class: '사용자 확인',
      reason: 'pick'
    });
    fields.attempts['UI-1-1'] = { ...attempt, parked_resumed_at: 20 };
    service.observe();
    const [first] = closed();
    Object.assign(fields, after_merge);

    await service.notifier.needsHuman(FAILURE);

    expect(first).toMatchObject({ reason: 'retried' });
    expect(await service.actions(keys()[1])).toMatchObject({
      state: 'open',
      note: null
    });
  });

  test('keeps an old notice open behind one that went to the channel alone', async () => {
    const { service, open, closed, keys } = stoppedIssue();
    await service.notifier.needsHuman(FAILURE);
    const [older] = keys();
    const data = saved();
    const later = 'notice:UI-1:' + 'f'.repeat(16);
    data.records[later] = {
      ...data.records[older],
      key: later,
      owner: 'worker',
      state: 'sent'
    };
    fs.writeFileSync(noticeOwnerPath(ROOT), JSON.stringify(data));
    forgetMarks();
    service.stop();
    const restored = open();

    restored.observe();

    expect(closed()).toEqual([]);
    expect(await restored.actions(older)).toMatchObject({ state: 'open' });
  });

  test('asks who owns the issue only for what it could offer', async () => {
    const { fields, service, keys } = stoppedIssue();
    const ownerRefusal = vi.fn(async () => 'session_owned');
    await service.notifier.needsHuman(FAILURE);
    service.stop();
    const asking = createNoticeOwner({
      workspace_root: ROOT,
      notifier: /** @type {any} */ ({}),
      feed: createHistoryFeed({ workspace_root: ROOT }),
      queue: () => {
        const file = queueFilePath(ROOT);
        fs.writeFileSync(file, JSON.stringify(fields));
        return createQueueStore().snapshot(ROOT);
      },
      facts: () => ({ repo: ROOT }),
      ownerRefusal
    });

    const owned = await asking.actions(keys()[0]);
    ownerRefusal.mockClear();
    failAgain(fields);
    await asking.actions(keys()[0]);

    expect(owned).toMatchObject({ state: 'open', actions: [] });
    expect(owned?.note).toContain('다른 세션');
    expect(ownerRefusal).not.toHaveBeenCalled();
  });
});

describe('channel post of a failure whose question goes to the thread (UI-r7q6)', () => {
  const FAILURE = { ...INPUT, failure_class: '배포 실패' };
  const OPENED = {
    ...FAILURE,
    conversation: { session: 'launched', tmux_window: 'resolve-UI-1' }
  };
  const WINDOW = {
    id: 'opened-1',
    kind: 'opened',
    delivery_mode: 'discord_only',
    answer: null,
    window_id: 'window-1'
  };
  const QUESTION = {
    id: 'question-1',
    kind: 'question',
    delivery_mode: 'discord_only',
    answer: 'waiting',
    discord: 'sent',
    bead_id: 'UI-1',
    window_id: 'window-1'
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
        stops: ['needs_human:deploy_failed'],
        done: false
      },
      /** @type {{ tmux_window: string }|'due'|null} */ return_window: null,
      open: true,
      unavailable: false,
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
        if (state.unavailable) {
          throw new Error('hub unavailable');
        }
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
        attempt: () => ({
          attempt_id: 'UI-1-1',
          interactive: { tmux_window: 'UI-1' }
        }),
        progress: () => structuredClone(state.progress),
        returnWindow: () => state.return_window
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
      owns_window: false,
      attempt_id: 'UI-1-1',
      key: expect.stringMatching(/^notice:UI-1:/)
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

  test('gives a deferred notice thirty seconds to reach the thread after ten minutes', async () => {
    const { state, sends, service, feed } = threaded();
    state.issue = [WINDOW];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(630_000 - 1);
    const early = sends.needsHuman.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);

    expect(early).toBe(0);
    expect(
      feed.read().events.filter((event) => event.kind === 'notice_request')
    ).toMatchObject([{ state: 'pending' }]);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: true })
    );
  });

  test('posts once without a mention and closes when the silent window asks later', async () => {
    const { state, sends, service, feed } = threaded();
    state.issue = [WINDOW];
    await service.notifier.needsHuman(OPENED);

    await vi.advanceTimersByTimeAsync(601_000);
    state.notice = noticeEvent('waiting');
    await vi.advanceTimersByTimeAsync(30_000);
    const sent = sends.needsHuman.mock.calls.length;
    state.issue.push(QUESTION);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sent).toBe(1);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: false })
    );
    expect(
      feed.read().events.filter((event) => event.kind === 'notice_closed')
    ).toMatchObject([{ reason: 'session' }]);
  });

  test('posts one request even when the window lookup never answers', async () => {
    const { state, service, feed } = threaded();
    state.stuck = true;

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(630_000);

    expect(
      feed.read().events.filter((event) => event.kind === 'notice_request')
    ).toMatchObject([{ state: 'pending' }]);
  });

  test('looks again at the deadline before choosing pending', async () => {
    const { state, service, feed } = threaded();
    state.issue = [WINDOW];
    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(599_999);
    const early = feed.read().events;

    state.issue.push({ ...QUESTION, answer: 'answered' });
    await vi.advanceTimersByTimeAsync(1);

    expect(early).toEqual([]);
    expect(
      feed.read().events.filter((event) => event.kind === 'notice_request')
    ).toMatchObject([{ state: 'bridge' }]);
  });

  test.each(['unavailable', 'skipped permission'])(
    'falls back to pending with %s at the last look',
    async (reason) => {
      const { state, service, feed } = threaded();
      state.issue = [
        WINDOW,
        {
          ...QUESTION,
          kind: 'permission',
          discord: 'skipped',
          answer: 'cancelled'
        }
      ];
      await service.notifier.needsHuman(OPENED);
      await vi.advanceTimersByTimeAsync(599_999);

      state.unavailable = reason === 'unavailable';
      await vi.advanceTimersByTimeAsync(1);

      expect(
        feed.read().events.filter((event) => event.kind === 'notice_request')
      ).toMatchObject([{ state: 'pending' }]);
    }
  );

  test.each([{ running: ['UI-1-1'] }, { stops: [] }, { done: true }])(
    'leaves no action when the issue moves during the window wait %j',
    async (change) => {
      const { state, service, feed } = threaded();
      state.issue = [WINDOW];
      await service.notifier.needsHuman(OPENED);

      Object.assign(state.progress, change);
      await vi.advanceTimersByTimeAsync(630_000);

      expect(
        feed.read().events.filter((event) => event.state === 'pending')
      ).toEqual([]);
    }
  );

  test('stays quiet once the opened window asked, even if it closed since', async () => {
    const { state, sends, service } = threaded();
    state.issue = [WINDOW];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(60_000);
    const early = sends.needsHuman.mock.calls.length;
    state.open = false;
    state.issue = [
      { ...WINDOW, id: 'closed-1', kind: 'closed' },
      { ...QUESTION, answer: 'answered' },
      WINDOW
    ];
    await vi.advanceTimersByTimeAsync(15_000);

    expect(early).toBe(0);
    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: false })
    );
  });

  test('counts an answered text question posted at turn end', async () => {
    const { state, service, feed } = threaded();
    state.issue = [
      WINDOW,
      { ...QUESTION, kind: 'turn_end', answer: 'answered' }
    ];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(1000);

    expect(
      feed.read().events.filter((event) => event.kind === 'notice_request')
    ).toMatchObject([{ state: 'bridge' }]);
  });

  test('ignores completion and progress posts without a question', async () => {
    const { state, service, feed } = threaded();
    state.issue = [
      WINDOW,
      { ...QUESTION, kind: 'turn_end', answer: null },
      { ...QUESTION, id: 'progress', kind: 'worker', answer: null }
    ];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(600_000);

    expect(
      feed.read().events.filter((event) => event.kind === 'notice_request')
    ).toMatchObject([{ state: 'pending' }]);
  });

  test('counts what the opened window had asked before the first look', async () => {
    const { state, sends, service } = threaded();
    state.issue = [{ ...QUESTION, answer: 'answered' }, WINDOW];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(1000);

    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: false })
    );
  });

  test('rings although another window of the issue asks meanwhile', async () => {
    const { state, sends, service } = threaded();
    state.issue = [WINDOW];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(60_000);
    state.issue = [{ ...QUESTION, window_id: 'window-2' }, WINDOW];
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: true })
    );
  });

  test.each([
    ['stays quiet when the already open window was asking', {}, false],
    [
      'counts the attempt post answered just after the stop',
      { answer: 'answered', discord_id: '1500000000000000000' },
      false
    ],
    [
      'ignores an attempt post answered before the stop',
      { answer: 'answered', discord_id: '1499999999900000000' },
      null
    ],
    [
      'waits past a question another window was asking',
      { window_id: 'window-2' },
      null
    ],
    [
      'waits past a question the already open window had ended',
      { answer: 'answered' },
      null
    ]
  ])('%s', async (_name, question, mention) => {
    vi.setSystemTime(1777698268651);
    const { state, sends, service } = threaded();
    state.issue = [{ ...QUESTION, ...question }, WINDOW];

    await service.notifier.awaitingUser({
      bead_id: 'UI-1',
      awaiting_user: 'pick',
      tmux_window: 'UI-1',
      session: 'already_running'
    });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(
      /** @type {any[][]} */ (sends.awaitingUser.mock.calls).map(
        ([, options]) => options.mention
      )
    ).toEqual(mention === null ? [] : [mention]);
  });

  test('keeps watching the automatic hold conversation after the channel post', async () => {
    const { state, service, sends, feed } = threaded();
    state.notice = noticeEvent('waiting');
    state.return_window = 'due';
    await service.notifier.hold(FAILURE);
    await vi.advanceTimersByTimeAsync(5000);

    state.return_window = { tmux_window: 'resolve-UI-1' };
    state.issue = [WINDOW];
    await vi.advanceTimersByTimeAsync(15_000);
    const early = feed
      .read()
      .events.filter((event) => event.kind === 'notice_closed');
    state.issue.push(QUESTION);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(early).toEqual([]);
    expect(sends.hold).toHaveBeenCalledExactlyOnceWith(
      FAILURE,
      expect.objectContaining({ mention: false })
    );
    expect(
      feed.read().events.filter((event) => event.kind === 'notice_closed')
    ).toMatchObject([{ reason: 'session' }]);
  });

  test('finds the question of a window filed under a shared failure', async () => {
    const { state, sends, service } = threaded();
    state.windows['resolve-UI-1'] = [WINDOW];

    await service.notifier.needsHuman(OPENED);
    await vi.advanceTimersByTimeAsync(1000);
    state.windows['resolve-UI-1'] = [QUESTION, WINDOW];
    await vi.advanceTimersByTimeAsync(15_000);

    expect(sends.needsHuman).toHaveBeenCalledExactlyOnceWith(
      OPENED,
      expect.objectContaining({ mention: false })
    );
  });

  test.each([
    ['its return window asked', QUESTION, 75_000, false],
    ['its return window asked nothing', null, 10 * 60_000, true]
  ])(
    'posts a merge hold once when %s',
    async (_name, question, after, mention) => {
      const { state, sends, service } = threaded();
      state.notice = noticeEvent(null);
      state.return_window = 'due';

      await service.notifier.hold(FAILURE);
      await vi.advanceTimersByTimeAsync(9000);
      state.return_window = { tmux_window: 'resolve-UI-1' };
      state.issue = [WINDOW];
      await vi.advanceTimersByTimeAsync(51_000);
      const early = sends.hold.mock.calls.length;
      state.issue = question ? [question, WINDOW] : [WINDOW];
      await vi.advanceTimersByTimeAsync(after - 60_000);

      expect(early).toBe(0);
      expect(sends.hold).toHaveBeenCalledExactlyOnceWith(
        FAILURE,
        expect.objectContaining({ mention })
      );
    }
  );

  test('rings for a merge hold whose return window never opened', async () => {
    const { state, sends, service } = threaded();
    state.notice = noticeEvent(null);
    state.return_window = 'due';

    await service.notifier.hold(FAILURE);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sends.hold).toHaveBeenCalledExactlyOnceWith(
      FAILURE,
      expect.objectContaining({ mention: true })
    );
  });

  test.each([
    ['runs again', { running: ['UI-1-2'] }],
    ['has a new attempt', { attempt_id: 'UI-1-2' }],
    ['is taken up again', { stops: [] }],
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
      owns_window: false,
      attempt_id: 'UI-1-1',
      key: expect.stringMatching(/^notice:UI-1:/)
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

describe('where a stopped issue stands (UI-r7q6)', () => {
  /** @param {Record<string, any>} [fields] */
  function queue(fields = {}) {
    return /** @type {import('./queue-store.js').Queue} */ (
      /** @type {unknown} */ ({
        attempts: {},
        repo_operations: {},
        completion_intents: {},
        discard_operations: {},
        interactive_sessions: {},
        done: [],
        ...fields
      })
    );
  }

  test.each([
    [
      'a merge a person asked for again',
      { phase: 'needs_human', terminal_reason: { reason: 'deploy_failed' } },
      { phase: 'gating', terminal_reason: null }
    ],
    [
      'a held merge whose head moved',
      { phase: 'holding', hold: { head_sha: 'a' } },
      { phase: 'holding', hold: { head_sha: 'b' } }
    ]
  ])('drops the stop of %s', (_name, before, after) => {
    const [stopped, resumed] = [before, after].map(
      (intent) =>
        issueProgress(queue({ completion_intents: { 'UI-1': intent } }), 'UI-1')
          .stops
    );

    expect(stopped).toHaveLength(1);
    expect(resumed).not.toContain(stopped[0]);
  });

  test('drops the stop of a discard that is tried again', () => {
    const operation = { operation_id: 'd-1', bead_id: 'UI-1', phase: 'backup' };

    const stops = ['push_failed', null].map(
      (last_error) =>
        issueProgress(
          queue({
            discard_operations: { 'd-1': { ...operation, last_error } }
          }),
          'UI-1'
        ).stops
    );

    expect(stops).toEqual([['discard:d-1'], []]);
  });

  test.each([
    ['UI-1', [{ bead_id: 'UI-1', merged_sha: 'a' }]],
    ['manual', []]
  ])('counts a repository operation of %s as running', (bead_id, subjects) => {
    const progress = issueProgress(
      queue({
        repo_operations: {
          'op-1': { state: 'failed', subjects },
          'op-2': { state: 'running', subjects }
        }
      }),
      bead_id
    );

    expect(progress.running).toEqual(['op-2']);
  });

  test('finds the window a merge hold opened, and until then that it is due', () => {
    const subject = { head_sha: 'a', pr_url: 'https://github.com/o/r/pull/7' };
    const intent = {
      phase: 'holding',
      hold: { head_sha: 'a' },
      subject,
      hold_return: { ...subject, requested_at: 100 }
    };
    const opened = {
      bead_id: 'UI-1',
      kind: 'conversation',
      tmux_window: 'resolve-UI-1',
      launched_at: 120,
      settled_at: null
    };

    const found = [{}, { 'UI-1:inquiry': opened }].map((interactive_sessions) =>
      returnWindowOf(
        queue({ completion_intents: { 'UI-1': intent }, interactive_sessions }),
        'UI-1',
        110
      )
    );

    expect(found).toEqual(['due', { tmux_window: 'resolve-UI-1' }]);
  });
});
