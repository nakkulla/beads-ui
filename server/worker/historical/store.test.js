import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../../test/remove-temp-dir.js';
import {
  createWorkerSessionObservationStore,
  readTerminalObservation
} from '../session-observation.js';
import { readHistoricalRollout } from './rollout.js';
import { createHistoricalObservationStore } from './store.js';

const STARTED = Date.parse('2026-09-15T23:59:55Z');

/** @type {string} */
let root;
/** @type {Array<ReturnType<typeof createHistoricalObservationStore>>} */
const stores = [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-historical-'));
});

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.clear();
  }
  vi.useRealTimers();
  removeTempDir(root);
});

/** @param {string} id */
function attemptFor(id) {
  return {
    attempt_id: id,
    bead_id: 'UI-1',
    status: 'done',
    runner: 'codex',
    session_id: id,
    started_at: STARTED,
    finished_at: STARTED + 60_000
  };
}

/**
 * @param {string} id
 * @param {number} tokens
 * @param {{ account?: string, parent?: string }} [options]
 */
function rollout(id, tokens, { account = 'default', parent } = {}) {
  const dir = path.join(root, account, '2026', '09', parent ? '16' : '15');
  const file = path.join(dir, `rollout-${id}.jsonl`);
  fs.mkdirSync(dir, { recursive: true });
  const records = [
    {
      timestamp: new Date(STARTED + 7000),
      type: 'session_meta',
      payload: {
        id,
        ...(parent
          ? { parent_thread_id: parent, thread_source: 'subagent' }
          : {})
      }
    },
    {
      timestamp: new Date(STARTED + 8000),
      type: 'turn_context',
      payload: { turn_id: 't1', model: 'gpt-5.6-sol' }
    },
    {
      timestamp: new Date(STARTED + 9000),
      type: 'token_usage_record',
      payload: {
        thread_id: id,
        turn_id: 't1',
        response_id: `${id}-r1`,
        usage: { input_tokens: tokens, output_tokens: 1 }
      }
    }
  ];
  fs.writeFileSync(
    file,
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
  );
  const at = new Date(STARTED + 10_000);
  fs.utimesSync(file, at, at);
  return file;
}

/** @param {import('./store.js').HistoricalOptions} [options] */
function history(options = {}) {
  const store = createHistoricalObservationStore({
    sessionsRootFor: (attempt) =>
      path.join(root, attempt.codex_account ?? 'default'),
    ...options
  });
  stores.push(store);
  return store;
}

test('rereads only linked rollouts after the last queue subscriber leaves', async () => {
  const store = history();
  const workspace = path.join(root, 'workspace');
  const a = attemptFor('a');
  const b = attemptFor('b');
  const missing = attemptFor('missing');
  const notify = () => {};
  const a_file = rollout('a', 10);
  rollout('b', 20);
  await Promise.all(
    store.trackHistoricalQueue(workspace, [a, b, missing], notify)
  );
  store.releaseHistorical(workspace);
  expect(store.get(workspace, a.attempt_id)).toBeNull();

  await Promise.all(
    store.trackHistoricalQueue(workspace, [a, b, missing], notify)
  );
  expect(store.historicalStats().body_reads).toBe(2);
  store.releaseHistorical(workspace);

  const old = store.historicalStats();
  rollout('unrelated', 99, { parent: 'different-root' });
  await Promise.all(
    store.trackHistoricalQueue(workspace, [a, b, missing], notify)
  );
  expect(store.historicalStats().body_reads).toBe(old.body_reads);
  expect(store.historicalStats().head_reads).toBe(old.head_reads + 2);
  store.releaseHistorical(workspace);

  fs.renameSync(a_file, `${a_file}.old`);
  rollout('a', 11);
  const child = rollout('child', 13, { parent: 'a' });
  rollout('missing', 12);
  const [updated, unchanged, recovered] = await Promise.all(
    store.trackHistoricalQueue(workspace, [a, b, missing], notify)
  );
  expect(updated?.usage.input_tokens).toBe(11);
  expect(updated?.codex_children[0].usage.input_tokens).toBe(13);
  expect(unchanged?.usage.input_tokens).toBe(20);
  expect(recovered?.usage.input_tokens).toBe(12);
  expect(store.historicalStats().body_reads).toBe(5);
  store.releaseHistorical(workspace);

  fs.unlinkSync(child);
  fs.unlinkSync(a_file);
  const [removed] = await Promise.all(
    store.trackHistoricalQueue(workspace, [a, b, missing], notify)
  );
  expect(removed).toBeNull();
  expect(store.historicalStats().body_reads).toBe(5);
});

test('recomputes a changed stored fallback and a replaced account input', async () => {
  const store = history();
  const attempt = attemptFor('a');
  const workspace = path.join(root, 'workspace');
  const file = rollout('a', 10);
  fs.writeFileSync(file, '');
  await store.prepareHistorical(workspace, {
    ...attempt,
    usage: { input_tokens: 2 }
  });

  const updated = await store.prepareHistorical(workspace, {
    ...attempt,
    usage: { input_tokens: 5 }
  });
  rollout('a', 46, { account: 'other' });
  const switched = await store.prepareHistorical(workspace, {
    ...attempt,
    codex_account: 'other'
  });

  expect(updated?.usage.input_tokens).toBe(5);
  expect(switched?.usage.input_tokens).toBe(46);
  expect(store.historicalStats().body_reads).toBe(3);
});

test('bounds reusable records by count and recomputes an evicted body', async () => {
  const store = history({ maxEntries: 2 });
  const workspace = path.join(root, 'workspace');
  for (const id of ['a', 'b', 'c']) {
    rollout(id, 30);
  }

  for (const id of ['a', 'b', 'c', 'a']) {
    await store.prepareHistorical(workspace, attemptFor(id));
  }

  expect(store.historicalStats()).toMatchObject({
    entries: 2,
    evictions: 2,
    body_reads: 4
  });
});

test('bounds reusable records by serialized size and returns an oversized result once', async () => {
  const workspace = path.join(root, 'workspace');
  const reference = history();
  rollout('a', 10);
  rollout('b', 20);
  await reference.prepareHistorical(workspace, attemptFor('a'));
  const max_bytes = reference.historicalStats().bytes + 100;
  const limited = history({ maxBytes: max_bytes });
  const large = {
    ...attemptFor('a'),
    codex_children: [{ thread_id: 'saved', note: 's'.repeat(max_bytes) }]
  };

  await limited.prepareHistorical(workspace, attemptFor('a'));
  await limited.prepareHistorical(workspace, attemptFor('b'));
  const oversized = await limited.prepareHistorical(workspace, large);

  expect(oversized?.codex_children[0].thread_id).toBe('saved');
  expect(limited.historicalStats()).toMatchObject({
    entries: 1,
    evictions: 1,
    body_reads: 3
  });
  expect(limited.historicalStats().bytes).toBeLessThanOrEqual(max_bytes);
});

test('rejects an observation whose rollout changes during the body read', () => {
  const file = rollout('a', 10);
  const file_system = {
    ...fs,
    readFileSync: /** @type {typeof fs.readFileSync} */ (
      (/** @type {string} */ filename) => {
        const body = fs.readFileSync(filename, 'utf8');
        fs.appendFileSync(file, '\n');
        return body;
      }
    )
  };

  const read = readHistoricalRollout(
    { sessions_root: path.join(root, 'default'), attempt: attemptFor('a') },
    file_system
  );

  expect(read).toMatchObject({ result: null, body_reads: 1 });
});

test('drains every waiter after a thread exits and only restarts on new demand', async () => {
  vi.useFakeTimers();
  /** @type {Worker[]} */
  const threads = [];
  const store = history({
    createThread: () => {
      const worker =
        threads.length === 0
          ? new Worker('process.exit(2)', { eval: true })
          : new Worker(new URL('./thread.js', import.meta.url), {
              execArgv: []
            });
      threads.push(worker);
      return worker;
    }
  });
  rollout('a', 10);
  const workspace = path.join(root, 'workspace');
  const [a] = store.trackHistoricalQueue(
    workspace,
    [attemptFor('a')],
    () => {}
  );
  const b = store.prepareHistorical(workspace, attemptFor('b'));
  const c = store.prepareHistorical(path.join(root, 'other'), attemptFor('c'));

  expect(await Promise.all([a, b, c])).toEqual([null, null, null]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(store.historicalStats().entries).toBe(0);
  expect(threads).toHaveLength(1);
  const recovered = await store.prepareHistorical(workspace, attemptFor('a'));
  expect(recovered?.usage.input_tokens).toBe(10);
  expect(threads).toHaveLength(2);
});

test.each(['replaced', 'reconnected'])(
  'discards a %s queue input while preserving the independent lookup',
  async (operation) => {
    const phase = new Int32Array(new SharedArrayBuffer(4));
    const rollout_module = new URL('./rollout.js', import.meta.url).href;
    const store = history({
      createThread: () =>
        new Worker(
          `
      const { parentPort, workerData } = require('node:worker_threads');
      const phase = new Int32Array(workerData.phase);
      import(workerData.rollout).then(({ readHistoricalRollout }) => {
        parentPort.on('message', (input) => {
          const result = readHistoricalRollout(input);
          if (Atomics.compareExchange(phase, 0, 0, 1) === 0) {
            Atomics.wait(phase, 0, 1, 5000);
          } else if (input.attempt.session_id === 'replacement') {
            Atomics.store(phase, 0, 3);
            Atomics.wait(phase, 0, 3, 5000);
          }
          parentPort.postMessage(result);
        });
      });
    `,
          {
            eval: true,
            workerData: { phase: phase.buffer, rollout: rollout_module }
          }
        )
    });
    rollout('a', 10);
    rollout('replacement', 17);
    rollout('explicit', 23);
    const workspace = path.join(root, 'workspace');
    const a = attemptFor('a');
    const notify = vi.fn();
    const [cancelled] = store.trackHistoricalQueue(workspace, [a], notify);
    await vi.waitFor(() => expect(Atomics.load(phase, 0)).toBe(1));

    const independent = store.prepareHistorical(
      workspace,
      attemptFor('explicit')
    );
    if (operation === 'reconnected') {
      store.releaseHistorical(workspace);
    }
    const replacement = { ...a, session_id: 'replacement' };
    const [latest] = store.trackHistoricalQueue(
      workspace,
      [replacement],
      notify
    );
    Atomics.store(phase, 0, 2);
    Atomics.notify(phase, 0);

    expect(await cancelled).toBeNull();
    expect((await independent)?.usage.input_tokens).toBe(23);
    await vi.waitFor(() => expect(Atomics.load(phase, 0)).toBe(3));
    expect(store.get(workspace, a.attempt_id, replacement)).toBeNull();
    expect(store.historicalStats()).toMatchObject({
      entries: 1,
      body_reads: 2
    });

    Atomics.store(phase, 0, 4);
    Atomics.notify(phase, 0);
    expect((await latest)?.usage.input_tokens).toBe(17);
    expect(
      store.get(workspace, a.attempt_id, replacement)?.usage.input_tokens
    ).toBe(17);
    expect(store.historicalStats()).toMatchObject({
      entries: 2,
      body_reads: 3
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  }
);

test('coalesces completed queue values and delivers the saved value after a rollout is deleted', async () => {
  vi.useFakeTimers();
  const store = history();
  const workspace = path.join(root, 'workspace');
  const a = { ...attemptFor('a'), usage: { input_tokens: 5 } };
  const b = { ...attemptFor('b'), usage: { input_tokens: 7 } };
  const attempts = [a, b];
  const a_file = rollout('a', 20);
  rollout('b', 30);
  const notify = vi.fn(() =>
    attempts.map(
      (attempt) =>
        (
          store.get(workspace, attempt.attempt_id, attempt)?.usage ??
          attempt.usage
        ).input_tokens
    )
  );

  await Promise.all(store.trackHistoricalQueue(workspace, attempts, notify));
  await vi.advanceTimersByTimeAsync(99);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(notify.mock.results.map(({ value }) => value)).toEqual([[20, 30]]);

  expect(store.trackHistoricalQueue(workspace, attempts, notify)).toEqual([]);
  fs.unlinkSync(a_file);
  await store.prepareHistorical(workspace, a);
  await vi.advanceTimersByTimeAsync(99);
  expect(notify).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(notify.mock.results.map(({ value }) => value)).toEqual([
    [20, 30],
    [5, 30]
  ]);
});

test('keeps the queue quiet when the supplemented fields match durable evidence', async () => {
  vi.useFakeTimers();
  const store = history();
  const workspace = path.join(root, 'workspace');
  const attempt = attemptFor('a');
  rollout('a', 20);
  const previous = await store.prepareHistorical(workspace, attempt);
  const saved = {
    ...attempt,
    usage: previous?.usage,
    usage_segments: previous?.usage_segments,
    codex_children: previous?.codex_children
  };
  const notify = vi.fn();

  await Promise.all(store.trackHistoricalQueue(workspace, [saved], notify));
  await vi.advanceTimersByTimeAsync(100);

  expect(notify).not.toHaveBeenCalled();
});

test('projects bounded history once while the live observer retains its later usage', async () => {
  vi.useFakeTimers();
  const store = createWorkerSessionObservationStore({
    sessionsRootFor: () => path.join(root, 'default')
  });
  const workspace = path.join(root, 'workspace');
  const ended = attemptFor('a');
  const running = { ...ended, status: 'running', finished_at: null };
  const file = rollout('a', 10);
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      timestamp: new Date(STARTED + 70_000),
      type: 'token_usage_record',
      payload: {
        thread_id: 'a',
        turn_id: 't1',
        response_id: 'later',
        usage: { input_tokens: 40, output_tokens: 1 }
      }
    })}\n`
  );
  const notify = vi.fn();

  try {
    expect(store.observe(workspace, running)?.usage.input_tokens).toBe(50);
    await Promise.all(store.trackHistoricalQueue(workspace, [ended], notify));
    await vi.advanceTimersByTimeAsync(100);

    expect(
      store.get(workspace, ended.attempt_id, ended)?.usage.input_tokens
    ).toBe(10);
    expect(
      store.get(workspace, running.attempt_id, running)?.usage.input_tokens
    ).toBe(50);
    expect(store.trackHistoricalQueue(workspace, [ended], notify)).toEqual([]);
    await store.prepareHistorical(workspace, ended);
    await vi.advanceTimersByTimeAsync(100);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(store.historicalStats().body_reads).toBe(1);
  } finally {
    store.clear();
  }
});

test('refreshes an observed workspace at the periodic boundary without waiting on projection', async () => {
  vi.useFakeTimers();
  const store = history();
  const workspace = path.join(root, 'workspace');
  const attempt = attemptFor('a');
  const notify = vi.fn();
  rollout('a', 10);
  await Promise.all(store.trackHistoricalQueue(workspace, [attempt], notify));
  await vi.advanceTimersByTimeAsync(100);
  notify.mockClear();

  rollout('a', 15);
  expect(store.trackHistoricalQueue(workspace, [attempt], notify)).toEqual([]);
  expect(store.get(workspace, 'a', attempt)?.usage.input_tokens).toBe(10);
  await vi.advanceTimersByTimeAsync(29_900);
  await vi.waitFor(() =>
    expect(store.get(workspace, 'a', attempt)?.usage.input_tokens).toBe(15)
  );
  await vi.advanceTimersByTimeAsync(100);

  expect(notify).toHaveBeenCalledTimes(1);
  store.releaseHistorical(workspace);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(store.historicalStats().body_reads).toBe(2);
});

test('keeps resident work and reusable results during terminal settlement', async () => {
  rollout('a', 10);
  rollout('b', 15);
  fs.renameSync(path.join(root, 'default'), path.join(root, 'sessions'));
  vi.stubEnv('CODEX_HOME', root);
  const store = createWorkerSessionObservationStore();
  const workspace = path.join(root, 'workspace');
  const a = attemptFor('a');

  try {
    await store.prepareHistorical(workspace, a);
    const pending = store.prepareHistorical(workspace, attemptFor('b'));
    await new Promise((resolve) => setImmediate(resolve));
    const settled = readTerminalObservation(attemptFor('b'));

    expect(settled.patch.usage.input_tokens).toBe(15);
    expect((await pending)?.usage.input_tokens).toBe(15);
    expect(
      (await store.prepareHistorical(workspace, a))?.usage.input_tokens
    ).toBe(10);
    expect(store.historicalStats()).toMatchObject({
      entries: 2,
      body_reads: 2
    });
  } finally {
    store.clear();
    vi.unstubAllEnvs();
  }
});

test('releases live observations while the ended projection is still preparing', async () => {
  const store = createWorkerSessionObservationStore({
    sessionsRootFor: () => path.join(root, 'default')
  });
  const workspace = path.join(root, 'workspace');
  const attempt = attemptFor('a');
  rollout('a', 10);
  store.set(workspace, attempt.attempt_id, { usage: { input_tokens: 2 } });

  try {
    const [pending] = store.trackHistoricalQueue(
      workspace,
      [attempt],
      () => {}
    );
    store.releaseLive(workspace, attempt.attempt_id);
    await pending;

    expect(
      store.get(workspace, attempt.attempt_id, attempt)?.usage.input_tokens
    ).toBe(10);
  } finally {
    store.clear();
  }
});
