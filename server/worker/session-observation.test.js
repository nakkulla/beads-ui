import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createIncrementalCodexChildObserver } from './codex-children/reader.js';
import { createQueueStore } from './queue-store.js';
import { createTailReader } from './runner/tail-reader.js';
import { createSessionMonitors } from './session-monitor.js';
import {
  createSessionObservationStore,
  createWorkerSessionObservationStore,
  foldCodexAttemptUsage,
  foldSessionObservation,
  readTerminalObservation
} from './session-observation.js';
import { readSessionSnapshot } from './session-ref.js';
import { codexSessionsRoot } from './state-paths.js';

const FIXTURE = new URL(
  './__fixtures__/codex-native-child-rollout.jsonl',
  import.meta.url
);

test('keeps complete durable parent and child models without looking up provider files', async () => {
  const sessionsRootFor = vi.fn(() => '/unused');
  const store = createWorkerSessionObservationStore({ sessionsRootFor });
  const attempt = {
    attempt_id: 'durable-models',
    runner: 'codex',
    session_id: 'parent-thread',
    started_at: 1000,
    finished_at: 2000,
    model_observations: [
      {
        provider: 'codex',
        source: 'turn_context',
        turn_id: 'parent-turn',
        model: 'gpt-6.3-astra'
      }
    ],
    codex_children: [
      {
        thread_id: 'child-thread',
        model_observations: [
          {
            provider: 'codex',
            source: 'turn_context',
            turn_id: 'child-turn',
            model: 'gpt-6.2-sol'
          }
        ]
      }
    ]
  };

  const found = await store.prepareModels('/unused', attempt);

  expect(found).toEqual([]);
  expect(sessionsRootFor).not.toHaveBeenCalled();
});

test('uses the dedicated model log without falling back to a provider lookup', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dedicated-models-'));
  const file = path.join(root, 'attempt.jsonl');
  const sessionsRootFor = vi.fn(() => '/unused');
  const store = createWorkerSessionObservationStore({ sessionsRootFor });
  const attempt = {
    attempt_id: 'dedicated-models',
    runner: 'codex',
    session_id: 'parent-thread',
    started_at: 1000,
    finished_at: 2000,
    log_path: file
  };
  const turn = {
    type: 'turn_context',
    timestamp: new Date(1500).toISOString(),
    payload: { turn_id: 'parent-turn', model: 'gpt-6.3-astra' }
  };
  try {
    fs.writeFileSync(file, JSON.stringify(turn));

    const found = await store.prepareModels(root, attempt);

    expect(found).toMatchObject([{ model: 'gpt-6.3-astra' }]);
    expect(sessionsRootFor).not.toHaveBeenCalled();
  } finally {
    removeTempDir(root);
  }
});

/**
 * The interactive transcript line that launches a backgrounded `Agent`.
 *
 * @param {string} launch_id
 */
function backgroundAgentLaunch(launch_id) {
  return {
    type: 'assistant',
    timestamp: '2026-11-17T06:49:00.000Z',
    message: {
      id: 'm-launch',
      model: 'claude-opus-4-8',
      content: [
        {
          type: 'tool_use',
          name: 'Agent',
          id: launch_id,
          input: { subagent_type: 'codex-runner', run_in_background: true }
        }
      ]
    }
  };
}

/**
 * The immediate `async_launched` tool_result the interactive transcript records.
 *
 * @param {string} launch_id
 */
function backgroundAgentAck(launch_id) {
  return {
    type: 'user',
    timestamp: '2026-11-17T06:49:01.000Z',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: launch_id, content: 'started' }
      ]
    },
    toolUseResult: { isAsync: true, status: 'async_launched' }
  };
}

/**
 * The queued `task-notification` attachment that ends a backgrounded task.
 *
 * @param {string} launch_id
 * @param {string} status
 */
function transcriptTaskNotification(launch_id, status) {
  return {
    type: 'attachment',
    isSidechain: false,
    timestamp: '2026-11-17T06:57:40.645Z',
    attachment: {
      type: 'queued_command',
      commandMode: 'task-notification',
      prompt: `<task-notification>\n<task-id>ab79adc9c0591c7b1</task-id>\n<tool-use-id>${launch_id}</tool-use-id>\n<status>${status}</status>\n</task-notification>`,
      usage: { totalTokens: 42770, toolUses: 4, durationMs: 516358 }
    }
  };
}

describe('terminal transcript folding', () => {
  /**
   * Replay the terminal collector on the same persisted attempt.
   *
   * @param {string} root
   * @param {Record<string, any>} fields
   * @param {number} finished_at
   */
  function collectHubTwice(root, fields, finished_at) {
    const workspace = path.join(root, 'workspace');
    const store = createQueueStore();
    const attempt_id = 'attempt-usage';
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: {
        attempt_id,
        bead_id: 'B1',
        transport: 'hub',
        status: 'running',
        interactive: {
          mux: 'herdr',
          pane_id: 'w1:p1',
          tmux_session: 'worker',
          tmux_window: 'B1',
          gone_at: null
        },
        ...fields
      }
    });
    store.updateAttempt(workspace, {
      attempt_id,
      patch: { status: 'done', finished_at }
    });
    const first = store.snapshot(workspace).attempts[attempt_id];
    const replay = readTerminalObservation(first);
    expect(replay.cause).toBeNull();
    store.updateAttempt(workspace, { attempt_id, patch: replay.patch });
    const second = store.snapshot(workspace).attempts[attempt_id];
    expect(second.usage).toEqual(first.usage);
    expect(second.usage_legs).toEqual(first.usage_legs);
    expect(second.codex_children).toEqual(first.codex_children);
    return second;
  }

  test('attributes the Claude hub transcript and nested tool receipt once to the originating attempt', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hub-usage-'));
    const home = vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.stubEnv('XDG_STATE_HOME', root);
    try {
      const session_id = '7c1f0b52-1c8f-4a55-9c1e-1a2b3c4d5e6f';
      const project = path.join(root, '.claude', 'projects', '-repo');
      fs.mkdirSync(project, { recursive: true });
      fs.copyFileSync(
        new URL('./__fixtures__/claude-subagent.jsonl', import.meta.url),
        path.join(project, session_id + '.jsonl')
      );
      const model = 'claude-opus-4-5-20251101';

      const saved = collectHubTwice(
        root,
        {
          runner: 'claude',
          claude_account: 'parent@example.com',
          session_id,
          model,
          effort: 'high',
          started_at: Date.parse('2026-08-24T01:00:00Z')
        },
        Date.parse('2026-08-24T01:01:00Z')
      );

      expect(saved).toMatchObject({
        transport: 'hub',
        attempt_id: 'attempt-usage',
        claude_account: 'parent@example.com',
        model,
        effort: 'high',
        session_id,
        usage: { input_tokens: 54, output_tokens: 184 }
      });
      const children = saved.usage_legs.filter(
        (leg) =>
          leg.role === 'subagent' &&
          leg.usage &&
          'input_tokens' in leg.usage &&
          leg.usage.input_tokens > 0
      );
      expect(children).toMatchObject([
        {
          model: 'claude-sonnet-4-5-20250929',
          usage: { input_tokens: 30, output_tokens: 200 }
        }
      ]);
      const child_usage = children[0].usage;
      expect(
        (saved.usage?.output_tokens ?? 0) +
          (child_usage && 'output_tokens' in child_usage
            ? child_usage.output_tokens
            : 0)
      ).toBe(384);
    } finally {
      home.mockRestore();
      vi.unstubAllEnvs();
      removeTempDir(root);
    }
  });

  test('attributes Codex hub responses once across the account rollout and its delegated child', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-usage-'));
    vi.stubEnv('XDG_STATE_HOME', root);
    try {
      const codex_account = 'account-slot';
      const day = '2026-09-15';
      const dir = path.join(
        codexSessionsRoot({ codex_account }),
        '2026',
        '09',
        '15'
      );
      fs.mkdirSync(dir, { recursive: true });
      for (const child of [false, true]) {
        const thread_id = child ? 'child-thread' : 'root-thread';
        const model = child ? 'sol' : 'astra';
        const effort = child ? 'medium' : 'high';
        const timestamp = day + 'T00:00:03.000Z';
        const turn_id = thread_id + '-turn';
        const shared = {
          timestamp,
          type: 'token_usage_record',
          payload: {
            thread_id,
            turn_id,
            response_id: 'both-claim',
            usage: { input_tokens: 100, output_tokens: 100 }
          }
        };
        const owned = {
          ...shared,
          payload: {
            ...shared.payload,
            response_id: thread_id + '-response',
            usage: { input_tokens: child ? 3 : 5, output_tokens: child ? 2 : 1 }
          }
        };
        const rows = [
          {
            timestamp: day + 'T00:00:00.000Z',
            type: 'session_meta',
            payload: {
              id: thread_id,
              ...(child
                ? {
                    parent_thread_id: 'root-thread',
                    thread_source: 'subagent',
                    agent_path: '/root/child'
                  }
                : {})
            }
          },
          {
            timestamp: day + 'T00:00:01.000Z',
            type: 'turn_context',
            payload: { turn_id, model, effort }
          },
          shared,
          owned,
          owned
        ];
        const file = path.join(dir, 'rollout-' + thread_id + '.jsonl');
        fs.writeFileSync(
          file,
          rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
        );
        fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
      }

      const saved = collectHubTwice(
        root,
        {
          runner: 'codex',
          codex_account,
          model: 'astra',
          effort: 'high',
          session_id: 'root-thread',
          started_at: Date.parse(day + 'T00:00:00Z')
        },
        Date.parse(day + 'T00:01:00Z')
      );

      expect(saved).toMatchObject({
        transport: 'hub',
        attempt_id: 'attempt-usage',
        codex_account,
        model: 'astra',
        effort: 'high',
        usage: { input_tokens: 5, output_tokens: 1 },
        codex_children: [
          {
            thread_id: 'child-thread',
            model: 'sol',
            effort: 'medium',
            usage: { input_tokens: 3, output_tokens: 2 },
            usage_partial_reasons: expect.arrayContaining(['response_conflict'])
          }
        ]
      });
      expect(
        (saved.usage?.output_tokens ?? 0) +
          (saved.codex_children?.[0].usage?.output_tokens ?? 0)
      ).toBe(3);
    } finally {
      vi.unstubAllEnvs();
      removeTempDir(root);
    }
  });

  test('counts each agy planner step once inside the attempt interval', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-attempt-'));
    const file = path.join(root, 'transcript_full.jsonl');
    const at = '2026-12-05T16:15:23Z';
    const step = {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      step_index: 131,
      created_at: at,
      model: 'sample-model',
      input_tokens: 3593,
      cache_read_tokens: 140717,
      output_tokens: 160
    };
    fs.writeFileSync(
      file,
      [
        { ...step, step_index: 129, created_at: '2026-12-05T16:15:16Z' },
        step,
        step
      ]
        .map((row) => JSON.stringify(row))
        .join('\n')
    );
    try {
      const result = readTerminalObservation(
        {
          runner: 'agy',
          session_id: 'conversation',
          started_at: Date.parse(at)
        },
        { file }
      );

      expect(result.patch.usage).toEqual({
        input_tokens: 3593,
        cache_read_input_tokens: 140717,
        output_tokens: 160
      });
      expect(result.patch.usage_segments).toHaveLength(1);
    } finally {
      removeTempDir(root);
    }
  });

  test('leaves agy usage partial when only Claude records are available', () => {
    const file = new URL(
      './__fixtures__/claude-subagent.jsonl',
      import.meta.url
    );

    const result = readTerminalObservation(
      { runner: 'agy', session_id: 'agy-session' },
      { file: file.pathname }
    );

    expect(result).toEqual({ patch: {}, cause: 'usage_missing' });
  });

  test('reuses the Claude fold for root segments and child legs', () => {
    const file = new URL(
      './__fixtures__/claude-subagent.jsonl',
      import.meta.url
    );

    const result = readTerminalObservation(
      { runner: 'claude', session_id: 'terminal-session' },
      { file: file.pathname }
    );

    expect(result.cause).toBeNull();
    expect(result.patch.usage_segments.length).toBeGreaterThan(0);
    expect(
      result.patch.usage_legs.some(
        (/** @type {any} */ leg) => leg.role === 'subagent'
      )
    ).toBe(true);
  });

  test('keeps actual Claude responses without usage inside the attempt window', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-evidence-'));
    const file = path.join(root, 'conversation.jsonl');
    /**
     * @param {string} id
     * @param {string} model
     * @param {number} at
     * @param {any} [extra]
     */
    const assistant = (id, model, at, extra = {}) => ({
      type: 'assistant',
      timestamp: new Date(at).toISOString(),
      sessionId: 'conversation',
      message: { id, model },
      ...extra
    });
    try {
      fs.writeFileSync(
        file,
        [
          assistant('old', 'claude-opus-5-4', 100),
          assistant('a', 'claude-opus-5-5', 200),
          assistant('b', 'claude-opus-5-6', 300),
          assistant('c', '<synthetic>', 400),
          assistant('d', 'claude-sonnet-5-5', 450, {
            parent_tool_use_id: 'launch'
          }),
          assistant('later', 'claude-opus-5-7', 500)
        ]
          .map((record) => JSON.stringify(record))
          .join('\n')
      );

      const result = readTerminalObservation(
        {
          runner: 'claude',
          session_id: 'conversation',
          started_at: 200,
          finished_at: 500
        },
        { file }
      );

      expect(result.patch.model_observations).toEqual([
        {
          provider: 'claude',
          source: 'response',
          turn_id: 'a',
          model: 'claude-opus-5-5'
        },
        {
          provider: 'claude',
          source: 'response',
          turn_id: 'b',
          model: 'claude-opus-5-6'
        },
        {
          provider: 'claude',
          source: 'response',
          turn_id: 'd',
          model: 'claude-sonnet-5-5',
          execution_id: 'launch'
        }
      ]);
    } finally {
      removeTempDir(root);
    }
  });

  test('keeps child legs from the interactive project transcript shape', () => {
    const source = new URL(
      './__fixtures__/claude-subagent.jsonl',
      import.meta.url
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-transcript-'));
    const file = path.join(dir, 'terminal-session.jsonl');
    const project_lines = fs
      .readFileSync(source, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const { tool_use_result, ...record } = JSON.parse(line);
        return JSON.stringify(
          tool_use_result
            ? { ...record, toolUseResult: tool_use_result }
            : record
        );
      });
    fs.writeFileSync(file, project_lines.join('\n'));

    const result = readTerminalObservation(
      { runner: 'claude', session_id: 'terminal-session' },
      { file }
    );
    removeTempDir(dir);

    expect(
      result.patch.usage_legs.find(
        (/** @type {any} */ leg) => leg.role === 'subagent'
      )
    ).toMatchObject({ model: 'claude-sonnet-4-5-20250929' });
  });

  test('reports missing local transcripts without inventing observations', () => {
    const result = readTerminalObservation(
      { runner: 'claude', session_id: 'missing-transcript' },
      { home_dir: '/nonexistent-home' }
    );

    expect(result).toEqual({ patch: {}, cause: 'file_missing' });
  });

  test('reports transcript read failures separately from absence', () => {
    const result = readTerminalObservation(
      { runner: 'claude', session_id: 'unreadable-transcript' },
      { file: '/nonexistent-transcript' }
    );

    expect(result).toEqual({ patch: {}, cause: 'read_failure' });
  });
});

describe('historical observation retention', () => {
  /** @type {string} */
  let root;
  /** @type {ReturnType<typeof createWorkerSessionObservationStore>} */
  let store;
  const sessionsRootFor = vi.fn(() => root);
  const attempt = {
    attempt_id: 'history',
    runner: 'codex',
    session_id: 'history-session',
    status: 'paused',
    started_at: Date.parse('2026-09-15T00:00:00Z')
  };
  const ended = {
    ...attempt,
    status: 'done',
    finished_at: Date.parse('2026-09-15T00:01:00Z')
  };

  beforeEach(() => {
    vi.useFakeTimers();
    sessionsRootFor.mockClear();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-history-retention-'));
    const dir = path.join(root, '2026', '09', '15');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'rollout-history-session.jsonl'),
      `${JSON.stringify({ timestamp: '2026-09-15T00:00:01Z', type: 'turn_context', payload: { turn_id: 't1', model: 'astra' } })}\n${JSON.stringify({ timestamp: '2026-09-15T00:00:02Z', type: 'token_usage_record', payload: { thread_id: 'history-session', turn_id: 't1', response_id: 'r1', usage: { input_tokens: 40, output_tokens: 4 } } })}\n`
    );
    store = createWorkerSessionObservationStore({
      sessionsRootFor,
      historicalTtlMs: 10,
      createReader: () => ({
        start() {},
        pump() {},
        drain() {},
        stop() {},
        offset: () => 0
      })
    });
  });

  afterEach(() => {
    store.clear();
    vi.useRealTimers();
    removeTempDir(root);
  });

  test('retains ended observations without rereading after the TTL', async () => {
    const value = await store.prepareHistorical('/workspace', ended);

    await vi.advanceTimersByTimeAsync(100);
    const retry = await store.prepareHistorical('/workspace', ended);

    expect(value?.usage).toMatchObject({ input_tokens: 40 });
    expect(retry).toEqual(value);
    expect(store.historicalStats()).toMatchObject({
      entries: 1,
      body_reads: 1
    });
  });

  test('retains a missing ended rollout without rereading after the TTL', async () => {
    const missing = { ...ended, session_id: 'missing-session' };
    await store.prepareHistorical('/workspace', missing);

    await vi.advanceTimersByTimeAsync(100);
    const retry = await store.prepareHistorical('/workspace', missing);

    expect(store.get('/workspace', missing.attempt_id)).toBeNull();
    expect(retry).toBeNull();
    expect(store.historicalStats()).toMatchObject({
      entries: 1,
      body_reads: 0
    });
  });

  test('revalidates an ended rollout on a later independent request', async () => {
    await store.prepareHistorical('/workspace', ended);
    fs.appendFileSync(
      path.join(root, '2026', '09', '15', 'rollout-history-session.jsonl'),
      `${JSON.stringify({ timestamp: '2026-09-15T00:00:03Z', type: 'token_usage_record', payload: { thread_id: 'history-session', turn_id: 't1', response_id: 'r2', usage: { input_tokens: 20, output_tokens: 2 } } })}\n`
    );

    const value = await store.prepareHistorical('/workspace', ended);

    expect(value?.usage).toMatchObject({ input_tokens: 60 });
  });

  test.each(['before', 'during'])(
    'settles ended preparation when a live observer attaches %s preparation',
    async (timing) => {
      const running = { ...attempt, status: 'running' };
      if (timing === 'before') {
        store.observe('/workspace', running);
      }
      const pending = store.prepareHistorical('/workspace', ended);
      if (timing === 'during') {
        store.observe('/workspace', running);
      }
      const live_value = store.get('/workspace', attempt.attempt_id);
      sessionsRootFor.mockClear();

      const value = await pending;
      if (timing === 'before') {
        expect(value?.usage).toMatchObject({ input_tokens: 40 });
      } else {
        expect(value).toBeNull();
      }
      expect(store.get('/workspace', attempt.attempt_id)).toBe(live_value);
    }
  );

  test('refreshes live usage after an ended preparation settles', async () => {
    store = createWorkerSessionObservationStore({ sessionsRootFor });
    const running = { ...attempt, status: 'running' };
    store.observe('/workspace', running);
    await store.prepareHistorical('/workspace', ended);
    fs.appendFileSync(
      path.join(root, '2026', '09', '15', 'rollout-history-session.jsonl'),
      `${JSON.stringify({ timestamp: '2026-09-15T00:00:03Z', type: 'token_usage_record', payload: { thread_id: 'history-session', turn_id: 't1', response_id: 'r2', usage: { input_tokens: 20, output_tokens: 2 } } })}\n`
    );

    const refreshed = store.observe('/workspace', running);

    expect(refreshed?.usage).toMatchObject({
      input_tokens: 60,
      output_tokens: 6
    });
  });

  test('keeps the last paused observation while allowing a TTL refresh', async () => {
    const [value] = await Promise.all(
      store.trackHistoricalQueue('/workspace', [attempt], () => {})
    );

    await vi.advanceTimersByTimeAsync(11);
    const retained = store.get('/workspace', attempt.attempt_id);
    const retry = store.prepareHistorical('/workspace', attempt);
    await retry;

    expect(retained).toEqual(value);
    expect(retry).not.toBeNull();
    expect(store.historicalStats()).toMatchObject({
      entries: 0,
      body_reads: 2
    });
  });

  test('retries a missing paused rollout after the TTL', async () => {
    const missing = { ...attempt, session_id: 'missing-session' };
    await Promise.all(
      store.trackHistoricalQueue('/workspace', [missing], () => {})
    );

    await vi.advanceTimersByTimeAsync(11);
    const retry = store.prepareHistorical('/workspace', missing);
    await retry;

    expect(retry).not.toBeNull();
    expect(store.historicalStats()).toMatchObject({ entries: 0 });
  });

  test('bounds retained values across repeated queue transfers', async () => {
    for (let index = 0; index < 5; index += 1) {
      const current = { ...ended, attempt_id: `history-${index}` };
      await Promise.all(
        store.trackHistoricalQueue('/workspace', [current], () => {})
      );

      for (let old = 0; old < index; old += 1) {
        expect(store.get('/workspace', `history-${old}`)).toBeNull();
      }
      expect(store.get('/workspace', current.attempt_id)).not.toBeNull();
    }
  });

  test('evicts a missing result when deletion from both stores is confirmed', async () => {
    const missing = {
      ...ended,
      bead_id: 'UI-1',
      session_id: 'missing-session'
    };
    await Promise.all(
      store.trackHistoricalQueue('/workspace', [missing], () => {})
    );

    store.trackHistoricalQueue(
      '/workspace',
      [],
      () => {},
      () => true
    );

    expect(store.historicalStats().entries).toBe(0);
  });

  test('prunes paused values retained past their TTL', async () => {
    await Promise.all(
      store.trackHistoricalQueue('/workspace', [attempt], () => {})
    );
    await vi.advanceTimersByTimeAsync(11);

    store.trackHistoricalQueue('/workspace', [], () => {});

    expect(store.get('/workspace', attempt.attempt_id)).toBeNull();
  });

  test('preserves another workspace with the same path prefix', async () => {
    await Promise.all(
      store.trackHistoricalQueue('/workspace-other', [ended], () => {})
    );

    store.trackHistoricalQueue('/workspace', [], () => {});

    expect(store.get('/workspace-other', ended.attempt_id)).not.toBeNull();
  });

  test('preserves a value held by a live observer during pruning', () => {
    store.observe('/workspace', { ...attempt, status: 'running' });
    const value = store.get('/workspace', attempt.attempt_id);

    store.trackHistoricalQueue('/workspace', [], () => {});

    expect(value).not.toBeNull();
    expect(store.get('/workspace', attempt.attempt_id)).toBe(value);
  });

  test('prevents a pending preparation from restoring a pruned attempt', async () => {
    const [pending] = store.trackHistoricalQueue(
      '/workspace',
      [ended],
      () => {}
    );

    store.trackHistoricalQueue('/workspace', [], () => {});
    await pending;

    expect(store.get('/workspace', ended.attempt_id)).toBeNull();
  });
});

describe('worker/session-observation', () => {
  test('discovers incremental child files after midnight without rereading the root', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-child-midnight-'));
    const root_dir = path.join(dir, '2026/09/10');
    const child_dir = path.join(dir, '2026/09/11');
    fs.mkdirSync(root_dir, { recursive: true });
    fs.mkdirSync(child_dir, { recursive: true });
    const root = path.join(root_dir, 'rollout-root.jsonl');
    const child = path.join(child_dir, 'rollout-child.jsonl');
    fs.writeFileSync(root, '');
    const rows = [
      {
        type: 'session_meta',
        payload: {
          id: 'child',
          parent_thread_id: 'root',
          thread_source: 'subagent',
          agent_path: '/root/child'
        }
      },
      {
        timestamp: '2026-09-11T00:01:00.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-5.6-terra' }
      }
    ];
    fs.writeFileSync(
      child,
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );
    const readSnapshot = vi.fn(readSessionSnapshot);
    const observer = createIncrementalCodexChildObserver({
      root_thread_id: 'root',
      root_file: root,
      readSnapshot,
      started_at: Date.parse('2026-09-10T23:59:00.000Z'),
      now: () => Date.parse('2026-09-11T00:02:00.000Z')
    });

    try {
      observer.scan();
      observer.scan();

      expect(observer.snapshot()).toMatchObject([
        { thread_id: 'child', model: 'gpt-5.6-terra' }
      ]);
      expect(readSnapshot.mock.calls.map(([file]) => file)).toEqual([child]);
    } finally {
      observer.stop();
      removeTempDir(dir);
    }
  });

  test('deduplicates Codex raw usage forms and keeps live cumulative values', () => {
    const text = fs
      .readFileSync(FIXTURE, 'utf8')
      .split('\n')
      .slice(0, 33)
      .join('\n');

    const observed = foldSessionObservation('codex', text);

    expect(observed.usage).toMatchObject({
      input_tokens: 56733,
      cache_read_input_tokens: 37376,
      output_tokens: 448,
      reasoning_output_tokens: 146,
      total_tokens: 57181
    });
    expect(observed.usage_legs).toHaveLength(1);
    expect(observed.usage_legs[0].model).toBe('gpt-5.6-sol');
  });

  test('deduplicates response ids and keeps model boundaries', () => {
    const rows = [
      { type: 'session_meta', payload: { id: 'root' } },
      {
        timestamp: '2026-09-15T00:00:00.000Z',
        type: 'turn_context',
        payload: { turn_id: 't1', model: 'sol' }
      },
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'r1',
          usage: { input_tokens: 10, output_tokens: 1 },
          turn_token_usage: { input_tokens: 10, output_tokens: 1 },
          thread_token_usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'r1',
          usage: { input_tokens: 10, output_tokens: 1 },
          thread_token_usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      { type: 'turn_context', payload: { turn_id: 't2', model: 'astra' } },
      {
        timestamp: '2026-09-15T00:00:02.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't2',
          response_id: 'r2',
          usage: { input_tokens: 20, output_tokens: 2 },
          thread_token_usage: { input_tokens: 30, output_tokens: 3 }
        }
      }
    ];

    const observed = foldSessionObservation(
      'codex',
      rows.map((row) => JSON.stringify(row)).join('\n')
    );

    expect(observed.usage_legs.map((leg) => [leg.model, leg.usage])).toEqual([
      ['sol', { input_tokens: 10, output_tokens: 1 }],
      ['astra', { input_tokens: 20, output_tokens: 2 }]
    ]);
  });

  test('keeps the original model when a response repeats after a context change', () => {
    const response = {
      type: 'token_usage_record',
      timestamp: '2026-09-15T00:00:01.000Z',
      payload: {
        thread_id: 'root',
        turn_id: 't1',
        response_id: 'r1',
        usage: { input_tokens: 10, output_tokens: 1 }
      }
    };
    const records = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'astra' } },
      response,
      { type: 'turn_context', payload: { turn_id: 't1', model: 'sol' } },
      response
    ];

    const observed = foldSessionObservation(
      'codex',
      records.map((record) => JSON.stringify(record)).join('\n')
    );

    expect(observed.usage_legs).toEqual([
      expect.objectContaining({
        model: 'astra',
        usage: { input_tokens: 10, output_tokens: 1 }
      })
    ]);
  });

  test('excludes a conflicting response contribution and preserves its reason', () => {
    const base = {
      timestamp: '2026-09-15T00:00:01.000Z',
      type: 'token_usage_record',
      payload: {
        thread_id: 'root',
        turn_id: 't1',
        response_id: 'r1',
        usage: { input_tokens: 10, output_tokens: 1 }
      }
    };
    const rows = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'sol' } },
      base,
      {
        ...base,
        payload: {
          ...base.payload,
          usage: { input_tokens: 11, output_tokens: 1 }
        }
      }
    ];

    const observed = foldSessionObservation(
      'codex',
      rows.map((row) => JSON.stringify(row)).join('\n')
    );

    expect(observed.usage_legs).toEqual([
      expect.objectContaining({
        partial: true,
        partial_reasons: ['response_conflict']
      })
    ]);
  });

  test('folds anonymized 29-response parent and 3-response child fixtures', () => {
    /**
     * @param {string} thread_id
     * @param {number} count
     * @param {{ input: number, cache: number, output: number }} totals
     */
    const fixture = (thread_id, count, totals) => {
      /** @type {any[]} */
      const records = [
        { type: 'session_meta', payload: { id: thread_id } },
        {
          type: 'turn_context',
          payload: { turn_id: `${thread_id}-turn`, model: 'astra' }
        }
      ];
      for (let index = 0; index < count; index += 1) {
        const last = index === count - 1;
        records.push({
          timestamp: `2026-09-15T00:00:${String(index).padStart(2, '0')}.000Z`,
          type: 'token_usage_record',
          payload: {
            thread_id,
            turn_id: `${thread_id}-turn`,
            response_id: `${thread_id}-response-${index}`,
            usage: {
              input_tokens: last ? totals.input - (count - 1) : 1,
              cached_input_tokens: last ? totals.cache : 0,
              output_tokens: last ? totals.output : 0
            }
          }
        });
      }
      return records.map((record) => JSON.stringify(record)).join('\n');
    };

    const parent = foldSessionObservation(
      'codex',
      fixture('parent', 29, {
        input: 2_442_197,
        cache: 2_339_968,
        output: 11_953
      })
    );
    const child = foldSessionObservation(
      'codex',
      fixture('child', 3, {
        input: 86_154,
        cache: 29_440,
        output: 1_085
      })
    );

    expect(parent.usage_legs).toHaveLength(1);
    expect(parent.usage_legs[0].usage).toMatchObject({
      input_tokens: 2_442_197,
      cache_read_input_tokens: 2_339_968,
      output_tokens: 11_953
    });
    expect(child.usage_legs).toHaveLength(1);
    expect(child.usage_legs[0].usage).toMatchObject({
      input_tokens: 86_154,
      cache_read_input_tokens: 29_440,
      output_tokens: 1_085
    });
  });

  test('uses a half-open attempt end boundary for historical responses', () => {
    const records = [
      { type: 'session_meta', payload: { id: 'root' } },
      {
        timestamp: '2026-09-15T00:00:05.500Z',
        type: 'turn_context',
        payload: { turn_id: 't1', model: 'astra' }
      },
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'r1',
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        timestamp: '2026-09-15T00:00:10.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'r2',
          usage: { input_tokens: 20, output_tokens: 2 }
        }
      }
    ];

    const legs = /** @type {any[]} */ (
      foldCodexAttemptUsage(
        records,
        Date.parse('2026-09-15T00:00:00.000Z'),
        Date.parse('2026-09-15T00:00:05.000Z')
      )
    );

    expect(legs).toHaveLength(1);
    expect(legs[0].usage).toMatchObject({
      input_tokens: 10,
      output_tokens: 1
    });
  });

  test('assigns a response at an adjacent boundary to only the later attempt', () => {
    const records = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'astra' } },
      {
        timestamp: '2026-09-15T00:00:05.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'boundary-response',
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      }
    ];
    const boundary = Date.parse('2026-09-15T00:00:05.000Z');

    const earlier = foldCodexAttemptUsage(records, boundary - 5_000, boundary);
    const later = foldCodexAttemptUsage(records, boundary, boundary + 5_000);

    expect(earlier).toEqual([]);
    expect(later).toHaveLength(1);
  });

  test('keeps same-turn model segments separate across resume baseline', () => {
    const records = [
      { type: 'session_meta', payload: { id: 'root' } },
      {
        timestamp: '2026-09-15T00:00:00.000Z',
        type: 'turn_context',
        payload: { turn_id: 't1', model: 'sol' }
      },
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'r1',
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        timestamp: '2026-09-15T00:00:05.500Z',
        type: 'turn_context',
        payload: { turn_id: 't1', model: 'astra' }
      },
      {
        timestamp: '2026-09-15T00:00:06.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'r2',
          usage: { input_tokens: 20, output_tokens: 2 }
        }
      }
    ];

    const legs = /** @type {any[]} */ (
      foldCodexAttemptUsage(
        records,
        Date.parse('2026-09-15T00:00:05.000Z'),
        Date.parse('2026-09-15T00:00:10.000Z')
      )
    );

    expect(legs.map((leg) => [leg.model, leg.usage.input_tokens])).toEqual([
      ['astra', 20]
    ]);
  });

  test('replaces one turn and adds a later model turn', () => {
    const rows = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'model-a' } },
      {
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          turn_token_usage: { input_tokens: 10, output_tokens: 1 },
          thread_token_usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          turn_token_usage: { input_tokens: 20, output_tokens: 2 },
          thread_token_usage: { input_tokens: 20, output_tokens: 2 }
        }
      },
      { type: 'turn_context', payload: { turn_id: 't2', model: 'model-b' } },
      {
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't2',
          turn_token_usage: { input_tokens: 5, output_tokens: 3 },
          thread_token_usage: { input_tokens: 25, output_tokens: 5 }
        }
      }
    ];

    const observed = foldSessionObservation(
      'codex',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );

    expect(observed.usage).toMatchObject({
      input_tokens: 25,
      output_tokens: 5
    });
    expect(
      observed.usage_legs.map((leg) => [leg.model, leg.usage.input_tokens])
    ).toEqual([
      ['model-a', 20],
      ['model-b', 5]
    ]);
  });

  test('uses turn.completed as a cumulative contrast without direct attribution', () => {
    const rows = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'model-a' } },
      {
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          turn_token_usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 12,
          cached_input_tokens: 4,
          output_tokens: 2
        }
      }
    ];

    const observed = foldSessionObservation(
      'codex',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );

    expect(observed.usage).toMatchObject({
      input_tokens: 12,
      cache_read_input_tokens: 4,
      output_tokens: 2
    });
    let attributed_input = 0;
    for (const leg of observed.usage_legs) {
      attributed_input += Number(leg.usage.input_tokens || 0);
    }
    expect(attributed_input).toBe(12);
  });

  test('keeps the latest cumulative turn completion instead of summing it', () => {
    const rows = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'astra' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 0 } },
      { type: 'turn_context', payload: { turn_id: 't2', model: 'astra' } },
      { type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 0 } }
    ];

    const observed = foldSessionObservation(
      'codex',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );

    expect(observed.usage).toMatchObject({
      input_tokens: 30,
      output_tokens: 0
    });
    expect(observed.usage_legs).toEqual([
      expect.objectContaining({
        usage: { input_tokens: 30, output_tokens: 0 },
        partial: true,
        partial_reasons: ['attempt_boundary_unproven']
      })
    ]);
  });

  test('keeps an unknown thread-total residual as an unpriced partial segment', () => {
    const rows = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'model-a' } },
      {
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          turn_token_usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 15, output_tokens: 2 } }
        }
      }
    ];

    const observed = foldSessionObservation(
      'codex',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );

    expect(observed.usage_legs[1]).toMatchObject({
      model: null,
      partial: true,
      usage: { input_tokens: 5, output_tokens: 1 }
    });
  });

  test('keeps direct responses and marks an unattributed cumulative gap without adding it', () => {
    const rows = [
      { type: 'session_meta', payload: { id: 'root' } },
      { type: 'turn_context', payload: { turn_id: 't1', model: 'astra' } },
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          response_id: 'r1',
          usage: { input_tokens: 10, output_tokens: 1 },
          thread_token_usage: { input_tokens: 15, output_tokens: 2 }
        }
      }
    ];

    const observed = foldSessionObservation(
      'codex',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );

    expect(observed.usage).toMatchObject({
      input_tokens: 10,
      output_tokens: 1
    });
    expect(observed.usage_legs).toHaveLength(2);
    expect(observed.usage_legs[1]).toMatchObject({
      usage: {},
      partial: true,
      partial_reasons: ['cumulative_gap']
    });
  });

  test('subtracts a resumed attempt baseline within the same turn', () => {
    const rows = [
      {
        timestamp: '2026-09-11T00:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'root' }
      },
      {
        timestamp: '2026-09-11T00:00:01.000Z',
        type: 'turn_context',
        payload: { turn_id: 't1', model: 'gpt-5.6-sol' }
      },
      {
        timestamp: '2026-09-11T00:00:02.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          turn_token_usage: { input_tokens: 100, output_tokens: 10 }
        }
      },
      {
        timestamp: '2026-09-11T00:00:04.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 't1',
          turn_token_usage: { input_tokens: 140, output_tokens: 14 }
        }
      }
    ];

    const legs = foldCodexAttemptUsage(
      rows,
      Date.parse('2026-09-11T00:00:03.000Z'),
      null
    );

    expect(legs).toHaveLength(1);
    expect(/** @type {any} */ (legs[0]).usage).toMatchObject({
      input_tokens: 40,
      output_tokens: 4
    });
  });

  test('keeps Claude root and Agent lifecycle accounting separate', () => {
    const text = fs.readFileSync(
      new URL('./__fixtures__/claude-subagent.jsonl', import.meta.url),
      'utf8'
    );

    const observed = foldSessionObservation('claude', text, {
      session_id: 'claude-root'
    });

    expect(observed.usage).not.toBeNull();
    expect(observed.delegations.length).toBeGreaterThan(0);
    expect(observed.usage_legs.some((leg) => leg.role === 'subagent')).toBe(
      true
    );
    expect(
      observed.delegations.some(
        (session) =>
          session.status === 'done' && /** @type {any} */ (session).usage
      )
    ).toBe(true);
  });

  test('shares a reader and disposes it after the last reference', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-observation-'));
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'root' } })}\n`
    );
    const stop = vi.fn();
    const createReader = vi.fn(() => ({
      start: vi.fn(),
      stop,
      pump: vi.fn(),
      drain: vi.fn(),
      offset: vi.fn(() => 0)
    }));
    const store = createSessionObservationStore({ createReader });

    store.reconcile('/workspace', [
      { bead_id: 'A', provider: 'codex', session_id: 'root', file },
      { bead_id: 'B', provider: 'codex', session_id: 'root', file }
    ]);
    store.reconcile('/workspace', [
      { bead_id: 'B', provider: 'codex', session_id: 'root', file }
    ]);

    expect(createReader).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();

    store.reconcile('/workspace', []);

    expect(stop).toHaveBeenCalledTimes(1);
    removeTempDir(dir);
  });

  test('detaches an old reader when one card switches session reference', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-switch-'));
    const first = path.join(dir, 'first.jsonl');
    const second = path.join(dir, 'second.jsonl');
    fs.writeFileSync(first, '{"type":"session_meta","payload":{"id":"a"}}\n');
    fs.writeFileSync(second, '{"type":"session_meta","payload":{"id":"b"}}\n');
    const readers = new Map();
    const createReader = vi.fn((input) => {
      const reader = {
        start: vi.fn(),
        stop: vi.fn(),
        pump: vi.fn(),
        drain: vi.fn(),
        offset: vi.fn(() => 0)
      };
      readers.set(input.file, { input, reader });
      return reader;
    });
    const store = createSessionObservationStore({ createReader });

    store.reconcile('/workspace', [
      { bead_id: 'A', provider: 'codex', session_id: 'a', file: first }
    ]);
    store.reconcile('/workspace', [
      { bead_id: 'A', provider: 'codex', session_id: 'b', file: second }
    ]);
    readers
      .get(first)
      .input.onLine('{"type":"session_meta","payload":{"id":"a-old"}}');

    expect(store.readerCount()).toBe(1);
    expect(readers.get(first).reader.stop).toHaveBeenCalledTimes(1);
    expect(store.get('/workspace', 'A')?.session_id).toBe('b');
    removeTempDir(dir);
  });

  test.each(
    /** @type {const} */ ([
      [
        'claude',
        {
          type: 'assistant',
          sessionId: 'root',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Grep',
                input: { pattern: 'secret', path: 'app' }
              }
            ]
          }
        }
      ],
      [
        'agy',
        {
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          tool_calls: [
            {
              name: 'grep_search',
              args: { SearchPath: 'app', Query: 'secret' }
            }
          ]
        }
      ],
      [
        'codex',
        {
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 't',
            name: 'exec',
            input: 'text(await tools.exec_command({cmd:"rg secret app"}))'
          }
        }
      ]
    ])
  )(
    'projects only verified %s activity on the current session',
    (provider, row) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
      const file = path.join(dir, 'session.jsonl');
      const store = createSessionObservationStore();
      try {
        const timestamp = '2026-12-01T00:00:00Z';
        const records = [
          ...(provider === 'codex'
            ? [{ type: 'session_meta', payload: { id: 'root' } }]
            : []),
          {
            ...row,
            ...(provider === 'agy' ? { created_at: timestamp } : { timestamp })
          },
          {
            ...row,
            timestamp: '2026-12-02T00:00:00Z',
            session_id: 'wrong',
            sessionId: 'wrong'
          }
        ];
        fs.writeFileSync(
          file,
          records.map((record) => JSON.stringify(record)).join('\n') + '\n'
        );

        store.reconcile(dir, [
          { bead_id: 'A', provider, session_id: 'root', file }
        ]);
        const activity = store.get(dir, 'A')?.last_activity;

        expect(activity).toEqual({
          kind: 'tool',
          state: 'started',
          at: Date.parse(timestamp),
          tool: '검색',
          path: 'app'
        });
      } finally {
        store.clear();
        removeTempDir(dir);
      }
    }
  );

  test('reads one snapshot for simultaneous consumers and no snapshot on append', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-shared-'));
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, '{"type":"session_meta","payload":{"id":"root"}}\n');
    /** @type {any} */
    /** @type {any} */
    /** @type {any} */
    let input;
    const readSnapshot = vi.fn(readSessionSnapshot);
    const store = createSessionObservationStore({
      readSnapshot,
      createReader: (/** @type {any} */ value) => {
        input = value;
        return {
          start: vi.fn(),
          stop: vi.fn(),
          pump: vi.fn(),
          drain: vi.fn(),
          offset: vi.fn(() => 0)
        };
      }
    });

    store.reconcile('/workspace', [
      { bead_id: 'A', provider: 'codex', session_id: 'root', file },
      { bead_id: 'B', provider: 'codex', session_id: 'root', file }
    ]);
    input.onLine(
      '{"type":"turn_context","payload":{"turn_id":"t1","model":"sol"}}'
    );

    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(store.readerCount()).toBe(1);
    removeTempDir(dir);
  });

  test('rebuilds observation from an atomically replaced actual file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-replace-'));
    const file = path.join(dir, 'session.jsonl');
    /** @param {string} turn_id - Turn. @param {number} input_tokens - Usage. */
    const record = (turn_id, input_tokens) =>
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'root' } })}\n${JSON.stringify({ type: 'turn_context', payload: { turn_id, model: 'sol' } })}\n${JSON.stringify({ type: 'token_usage_record', payload: { thread_id: 'root', turn_id, turn_token_usage: { input_tokens } } })}\n`;
    fs.writeFileSync(file, record('old', 100));
    /** @type {any} */
    let tail;
    const store = createSessionObservationStore({
      createReader: (/** @type {any} */ input) => {
        tail = createTailReader({ ...input, poll_ms: 60_000 });
        return tail;
      }
    });
    store.reconcile('/workspace', [
      { bead_id: 'A', provider: 'codex', session_id: 'root', file }
    ]);

    const replacement = path.join(dir, 'replacement.jsonl');
    fs.writeFileSync(replacement, record('new', 3));
    fs.renameSync(replacement, file);
    tail.pump();

    const observed = /** @type {any} */ (store.get('/workspace', 'A'));
    expect(observed?.usage_legs).toHaveLength(1);
    expect(observed?.usage_legs[0]).toMatchObject({
      turn_id: 'new',
      usage: { input_tokens: 3 }
    });
    store.clear();
    removeTempDir(dir);
  });

  test('tracks Claude message models and every Agent block separately', () => {
    /**
     * @param {string} id
     * @param {string} model
     * @param {any[]} content
     * @param {string|undefined} [parent_tool_use_id]
     */
    const assistant = (id, model, content, parent_tool_use_id = undefined) => ({
      type: 'assistant',
      ...(parent_tool_use_id ? { parent_tool_use_id } : {}),
      message: {
        id,
        model,
        usage: { input_tokens: 10, output_tokens: 2 },
        content
      }
    });
    const rows = [
      assistant('m1', 'claude-opus-4-8', [
        { type: 'tool_use', name: 'Agent', id: 'agent-a', input: {} },
        { type: 'tool_use', name: 'Agent', id: 'agent-b', input: {} }
      ]),
      assistant('m2', 'claude-opus-4-6', []),
      assistant('child', 'claude-opus-4-6', [], 'agent-a')
    ];

    const observed = foldSessionObservation(
      'claude',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      { session_id: 'root' }
    );

    expect(observed.model).toBe('claude-opus-4-6');
    expect(
      observed.usage_legs
        .filter((leg) => leg.role === 'orchestrator')
        .map((leg) => leg.model)
    ).toEqual(['claude-opus-4-8', 'claude-opus-4-6']);
    expect(observed.delegations.map((row) => row.launch_id)).toEqual([
      'agent-a',
      'agent-b'
    ]);
    expect(
      /** @type {any} */ (observed.delegations[0]).usage.input_tokens
    ).toBe(10);
  });

  test('keeps forwarder launch facts through live Claude usage projection', () => {
    const rows = [
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'Agent',
              id: 'toolu_forwarder',
              input: {
                subagent_type: 'codex-runner',
                model: 'sonnet',
                prompt:
                  'Launch: --launch-id leaf --cwd /tmp/repo --mode implement --model gpt-5.6-sol --effort high --speed default'
              }
            }
          ]
        }
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_forwarder',
        message: {
          id: 'child',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 10, output_tokens: 2 },
          content: []
        }
      }
    ];

    const observed = foldSessionObservation(
      'claude',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      { session_id: 'root' }
    );

    expect(observed.delegations).toMatchObject([
      {
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 10 },
        forwarded: {
          launch_id: 'leaf',
          runtime: 'codex',
          model: 'gpt-5.6-sol',
          effort: 'high'
        }
      }
    ]);
  });

  test('closes a backgrounded Agent on its transcript task-notification attachment', () => {
    const rows = [
      backgroundAgentLaunch('toolu_bg'),
      backgroundAgentAck('toolu_bg'),
      transcriptTaskNotification('toolu_bg', 'completed')
    ];

    const observed = foldSessionObservation(
      'claude',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      { session_id: 'root' }
    );

    expect(observed.delegations).toHaveLength(1);
    expect(observed.delegations[0]).toMatchObject({
      launch_id: 'toolu_bg',
      status: 'done',
      completed_at: Date.parse('2026-11-17T06:57:40.645Z'),
      usage: { total_tokens: 42770 }
    });
  });

  test('ignores a transcript task-notification for a launch it never saw start', () => {
    const rows = [
      backgroundAgentLaunch('toolu_bg'),
      backgroundAgentAck('toolu_bg'),
      transcriptTaskNotification('toolu_bash', 'completed')
    ];

    const observed = foldSessionObservation(
      'claude',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      { session_id: 'root' }
    );

    expect(observed.delegations.map((row) => row.launch_id)).toEqual([
      'toolu_bg'
    ]);
    expect(observed.delegations[0]).toMatchObject({ status: 'running' });
  });

  test('keeps sidechain-only Claude records out of root usage and model', () => {
    const rows = [
      {
        type: 'assistant',
        message: {
          id: 'root',
          model: 'claude-opus-4-8',
          usage: { input_tokens: 10, output_tokens: 2 },
          content: []
        }
      },
      {
        type: 'assistant',
        isSidechain: true,
        message: {
          id: 'unattached-child',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 90, output_tokens: 8 },
          content: []
        }
      }
    ];

    const observed = foldSessionObservation(
      'claude',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      { session_id: 'root' }
    );

    expect(observed.model).toBe('claude-opus-4-8');
    expect(observed.usage).toMatchObject({
      input_tokens: 10,
      output_tokens: 2
    });
    expect(observed.usage_legs).toHaveLength(1);
  });

  test('tails linked Codex children once and shares their incremental readers', () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-child-tail-'));
    const root = path.join(dir, 'rollout-root.jsonl');
    const child = path.join(dir, 'rollout-child.jsonl');
    const grandchild = path.join(dir, 'rollout-grandchild.jsonl');
    const unrelated = path.join(dir, 'rollout-unrelated.jsonl');
    /** @param {string} id - Thread. @param {string|null} [parent] - Parent thread. @param {string|null} [agent_path] - Agent path. */
    const meta = (id, parent = null, agent_path = null) => ({
      timestamp: '2026-09-11T00:00:00.000Z',
      type: 'session_meta',
      payload: {
        id,
        ...(parent
          ? {
              parent_thread_id: parent,
              agent_path,
              thread_source: 'subagent'
            }
          : {})
      }
    });
    fs.writeFileSync(root, `${JSON.stringify(meta('root'))}\n`);
    fs.writeFileSync(
      child,
      `${JSON.stringify(meta('child', 'root', '/root/child'))}\n${JSON.stringify({ timestamp: '2026-09-11T00:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.6-terra', effort: 'medium' } })}\n`
    );
    fs.writeFileSync(
      grandchild,
      `${JSON.stringify(meta('grandchild', 'child', '/root/child/grand'))}\n${JSON.stringify({ timestamp: '2026-09-11T00:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.6-luna', effort: 'low' } })}\n`
    );
    fs.writeFileSync(unrelated, `${JSON.stringify(meta('other'))}\n`);
    const readers = new Map();
    const readSnapshot = vi.fn(readSessionSnapshot);
    const store = createSessionObservationStore({
      readSnapshot,
      createReader(input) {
        const reader = {
          start: vi.fn(),
          stop: vi.fn(),
          pump: vi.fn(),
          drain: vi.fn(),
          offset: vi.fn(() => 0)
        };
        readers.set(input.file, { input, reader });
        return reader;
      }
    });

    store.reconcile('/workspace', [
      { bead_id: 'A', provider: 'codex', session_id: 'root', file: root },
      { bead_id: 'B', provider: 'codex', session_id: 'root', file: root }
    ]);
    vi.advanceTimersByTime(6000);

    expect(readSnapshot.mock.calls.map(([file]) => file).sort()).toEqual(
      [root, child, grandchild].sort()
    );
    expect(readers.size).toBe(3);
    readers.get(child).input.onLine(
      JSON.stringify({
        timestamp: '2026-09-11T00:00:01.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'c',
          arguments: '{"cmd":"cat app/a.js"}'
        }
      })
    );

    const observed = store.get('/workspace', 'B');
    expect(observed?.last_activity).toBeUndefined();
    expect(
      observed?.delegations.find(
        (/** @type {any} */ row) => row.thread_id === 'child'
      ).last_activity
    ).toMatchObject({ tool: '파일 읽기', state: 'started', path: 'app/a.js' });
    readers.get(child).input.onLine(
      JSON.stringify({
        timestamp: '2026-09-11T00:00:02.000Z',
        type: 'token_usage_record',
        payload: { thread_token_usage: { input_tokens: 7, output_tokens: 2 } }
      })
    );
    expect(store.get('/workspace', 'A')?.delegations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          thread_id: 'child',
          usage: expect.objectContaining({ input_tokens: 7, output_tokens: 2 })
        }),
        expect.objectContaining({ thread_id: 'grandchild' })
      ])
    );
    /** @type {any[]} */
    const replacement_rows = [
      meta('child', 'root', '/root/child'),
      {
        timestamp: '2026-09-11T00:00:03.000Z',
        type: 'token_usage_record',
        payload: { thread_token_usage: { input_tokens: 3, output_tokens: 1 } }
      }
    ];
    fs.writeFileSync(
      child,
      `${replacement_rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );
    readers.get(child).input.onReset();
    for (const row of replacement_rows) {
      readers.get(child).input.onLine(JSON.stringify(row));
    }
    /** @param {any} row */
    const is_child = (row) => row.thread_id === 'child';
    expect(
      store.get('/workspace', 'A')?.delegations.find(is_child)?.usage
    ).toMatchObject({ input_tokens: 3, output_tokens: 1 });
    expect(readSnapshot.mock.calls.map(([file]) => file).sort()).toEqual(
      [root, child, grandchild].sort()
    );

    store.reconcile('/workspace', []);
    expect(
      [...readers.values()].every(
        ({ reader }) => reader.stop.mock.calls.length === 1
      )
    ).toBe(true);
    removeTempDir(dir);
    vi.useRealTimers();
  });

  test('excludes root and child response conflicts in a direct live publish', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-direct-owner-'));
    const root_file = path.join(dir, 'rollout-direct-root.jsonl');
    const child_file = path.join(dir, 'rollout-direct-child.jsonl');
    /** @param {Record<string, any>} record */
    const line = (record) => `${JSON.stringify(record)}\n`;
    fs.writeFileSync(
      root_file,
      line({ type: 'session_meta', payload: { id: 'direct-root' } }) +
        line({
          type: 'turn_context',
          payload: { turn_id: 't1', model: 'astra' }
        }) +
        line({
          timestamp: '2026-09-15T00:00:01.000Z',
          type: 'token_usage_record',
          payload: {
            thread_id: 'direct-root',
            turn_id: 't1',
            response_id: 'shared-live',
            usage: { input_tokens: 10, output_tokens: 1 }
          }
        }) +
        line({
          timestamp: '2026-09-15T00:00:02.000Z',
          type: 'token_usage_record',
          payload: {
            thread_id: 'direct-root',
            turn_id: 't1',
            response_id: 'safe-live',
            usage: { input_tokens: 5, output_tokens: 1 }
          }
        })
    );
    fs.writeFileSync(
      child_file,
      line({
        type: 'session_meta',
        payload: {
          id: 'direct-child',
          parent_thread_id: 'direct-root',
          thread_source: 'subagent'
        }
      }) +
        line({
          type: 'turn_context',
          payload: { turn_id: 'ct1', model: 'astra' }
        }) +
        line({
          timestamp: '2026-09-15T00:00:01.000Z',
          type: 'token_usage_record',
          payload: {
            thread_id: 'direct-child',
            turn_id: 'ct1',
            response_id: 'shared-live',
            usage: { input_tokens: 10, output_tokens: 1 }
          }
        })
    );
    const direct_child_mtime = new Date('2026-09-15T00:00:03.000Z');
    fs.utimesSync(child_file, direct_child_mtime, direct_child_mtime);
    const store = createSessionObservationStore({
      createReader: () => ({
        start() {},
        stop() {},
        pump() {},
        drain() {},
        offset: () => 0
      })
    });

    store.reconcile('/workspace', [
      {
        bead_id: 'A',
        provider: 'codex',
        session_id: 'direct-root',
        file: root_file
      }
    ]);

    const observed = /** @type {any} */ (store.get('/workspace', 'A'));
    expect(observed.usage).toMatchObject({ input_tokens: 5, output_tokens: 1 });
    expect(observed.usage_legs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          usage: { input_tokens: 5, output_tokens: 1 }
        }),
        expect.objectContaining({ partial_reasons: ['response_conflict'] })
      ])
    );
    expect(observed.delegations[0].usage_partial_reasons).toContain(
      'response_conflict'
    );
    store.clear();
    removeTempDir(dir);
  });

  test('applies each direct record once and coalesces append notifications', () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-incremental-'));
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-8' })}\n${JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-4-8', usage: { input_tokens: 2 }, content: [] } })}\n`
    );
    /** @type {any} */
    let input;
    const onApply = vi.fn();
    const onChange = vi.fn();
    const store = createSessionObservationStore({
      onApply,
      onChange,
      createReader(value) {
        input = value;
        return {
          start() {},
          stop() {},
          pump() {},
          drain() {},
          offset() {
            return 0;
          }
        };
      }
    });
    store.reconcile('/workspace', [
      { bead_id: 'A', provider: 'claude', session_id: 'root', file }
    ]);
    onChange.mockClear();

    input.onLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-opus-4-8',
          usage: { input_tokens: 4 },
          content: []
        }
      })
    );
    input.onLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm2',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 3 },
          content: []
        }
      })
    );

    expect(onApply).toHaveBeenCalledTimes(4);
    expect(store.get('/workspace', 'A')?.usage.input_tokens).toBe(7);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(onChange).toHaveBeenCalledTimes(1);
    store.clear();
    removeTempDir(dir);
    vi.useRealTimers();
  });

  test('keeps Claude result scopes replaceable across multiple turns', () => {
    const rows = [
      {
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-opus-4-8',
          usage: { input_tokens: 10, output_tokens: 1 },
          content: []
        }
      },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-opus-4-8',
          usage: { input_tokens: 12, output_tokens: 2 },
          content: []
        }
      },
      {
        type: 'result',
        usage: { input_tokens: 15, output_tokens: 3 },
        total_cost_usd: 0.5
      },
      {
        type: 'assistant',
        message: {
          id: 'm2',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 7, output_tokens: 1 },
          content: []
        }
      },
      {
        type: 'result',
        usage: { input_tokens: 9, output_tokens: 2 },
        total_cost_usd: 0.25
      },
      {
        type: 'assistant',
        message: {
          id: 'm3',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 5, output_tokens: 1 },
          content: []
        }
      }
    ];

    const observed = foldSessionObservation(
      'claude',
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      { session_id: 'root' }
    );

    expect(observed.usage).toMatchObject({
      input_tokens: 29,
      output_tokens: 6,
      total_cost_usd: 0.75
    });
    expect(
      observed.usage_legs.filter((leg) => leg.turn_id === 'm1')
    ).toHaveLength(1);
    expect(
      observed.usage_legs.filter((leg) => leg.turn_id === 'm2')
    ).toHaveLength(1);
    expect(
      observed.usage_legs.filter((leg) =>
        String(leg.turn_id).endsWith('reported-cost')
      )
    ).toHaveLength(2);
    expect(
      observed.usage_legs.filter((leg) => leg.cost_covered === true)
    ).toHaveLength(4);
    expect(
      observed.usage_legs.find((leg) => leg.turn_id === 'm3')
    ).not.toHaveProperty('cost_covered');
  });

  test('actual monitor refolds the root rollout at its terminal boundary', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-worker-root-'));
    const started_at = Date.parse('2026-09-11T00:00:00.000Z');
    const dir = path.join(root, '2026', '09', '11');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'rollout-test-root-session.jsonl');
    const rows = [
      {
        timestamp: '2026-09-11T00:00:01.000Z',
        type: 'session_meta',
        payload: { id: 'root-session' }
      },
      {
        timestamp: '2026-09-11T00:00:02.000Z',
        type: 'turn_context',
        payload: { turn_id: 't1', model: 'gpt-5.6-sol' }
      },
      {
        timestamp: '2026-09-11T00:00:03.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'root-session',
          turn_id: 't1',
          turn_token_usage: { input_tokens: 100, output_tokens: 10 }
        }
      }
    ];
    fs.writeFileSync(
      file,
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root
    });
    const attempt = {
      attempt_id: 'a1',
      runner: 'codex',
      session_id: 'root-session',
      started_at,
      pid: 12,
      status: 'running'
    };
    const log_file = path.join(root, 'worker.jsonl');
    fs.writeFileSync(log_file, '');
    const monitors = createSessionMonitors({
      store: { snapshot: () => ({ attempts: { a1: attempt } }) },
      sessionLog: { pathFor: () => log_file, publish() {} },
      workerSessionObservations: store,
      observeCodexChildren: () => [],
      probePid: () => ({ alive: true, started_at }),
      now: () => Date.parse('2026-09-11T00:00:04.500Z'),
      poll_ms: 60_000
    });

    expect(monitors.start('/workspace', attempt)).toBe(true);
    fs.appendFileSync(
      file,
      `${JSON.stringify({ timestamp: '2026-09-11T00:00:04.000Z', type: 'turn_context', payload: { turn_id: 't2', model: 'gpt-6-astra' } })}\n${JSON.stringify({ timestamp: '2026-09-11T00:00:05.000Z', type: 'token_usage_record', payload: { thread_id: 'root-session', turn_id: 't2', turn_token_usage: { input_tokens: 50, output_tokens: 5 }, thread_token_usage: { input_tokens: 150, output_tokens: 15 } } })}\n`
    );
    monitors.stop('/workspace', 'a1');

    const prepared = store.get('/workspace', 'a1');
    expect(prepared?.usage).toMatchObject({
      input_tokens: 100,
      output_tokens: 10
    });
    expect(
      prepared?.usage_segments.map((/** @type {any} */ leg) => [
        leg.model,
        leg.usage.input_tokens
      ])
    ).toEqual([['gpt-5.6-sol', 100]]);
    store.clear();
    removeTempDir(root);
  });

  test('single-flights an ended attempt and releases its temporary reader', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-worker-history-'));
    const dir = path.join(root, '2026', '09', '15');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'rollout-history-session.jsonl'),
      `${JSON.stringify({ timestamp: '2026-09-15T00:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-5.6-sol' } })}\n${JSON.stringify({ timestamp: '2026-09-15T00:00:02.000Z', type: 'token_usage_record', payload: { thread_id: 'history-session', turn_id: 't1', response_id: 'r1', usage: { input_tokens: 40, output_tokens: 4 } } })}\n`
    );
    let stopped = 0;
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root,
      createReader: () => ({
        start() {},
        pump() {},
        drain() {},
        stop() {
          stopped += 1;
        },
        offset: () => 0
      })
    });
    const attempt = {
      attempt_id: 'a-history',
      runner: 'codex',
      session_id: 'history-session',
      started_at: Date.parse('2026-09-15T00:00:00.000Z'),
      finished_at: Date.parse('2026-09-15T00:01:00.000Z'),
      status: 'done'
    };

    const [first] = store.trackHistoricalQueue(
      '/workspace',
      [attempt],
      () => {}
    );
    const second = store.prepareHistorical('/workspace', attempt);
    expect(second).toBe(first);
    await first;

    expect(store.get('/workspace', 'a-history')?.usage).toMatchObject({
      input_tokens: 40,
      output_tokens: 4
    });
    expect(stopped).toBe(0);
    store.releaseHistorical('/workspace');
    expect(store.get('/workspace', 'a-history')).toBeNull();
    store.clear();
    removeTempDir(root);
  });

  test('keeps stored usage when a historical rollout has no complete usage record', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'bdui-worker-truncated-')
    );
    const dir = path.join(root, '2026', '09', '15');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'rollout-truncated-session.jsonl'),
      '{"type":"token_usage_record","payload":'
    );
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root
    });
    const attempt = {
      attempt_id: 'a-truncated',
      runner: 'codex',
      session_id: 'truncated-session',
      started_at: Date.parse('2026-09-15T00:00:00.000Z'),
      status: 'done',
      usage: { input_tokens: 12, output_tokens: 3 },
      codex_children: [{ thread_id: 'stored-child' }]
    };

    const value = await store.prepareHistorical('/workspace', attempt);

    expect(value).toMatchObject({
      usage: { input_tokens: 12, output_tokens: 3 },
      codex_children: [{ thread_id: 'stored-child' }]
    });
    store.clear();
    removeTempDir(root);
  });

  test('merges historical children by thread without erasing missing stored usage', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-worker-merge-'));
    const dir = path.join(root, '2026', '09', '15');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'rollout-merge-root.jsonl'),
      `${JSON.stringify({ timestamp: '2026-09-15T00:00:00.000Z', type: 'session_meta', payload: { id: 'merge-root' } })}\n`
    );
    const child_file = path.join(dir, 'rollout-observed-child.jsonl');
    fs.writeFileSync(
      child_file,
      `${JSON.stringify({ timestamp: '2026-09-15T00:00:01.000Z', type: 'session_meta', payload: { id: 'observed-child', parent_thread_id: 'merge-root', thread_source: 'subagent' } })}\n${JSON.stringify({ timestamp: '2026-09-15T00:00:02.000Z', type: 'turn_context', payload: { turn_id: 'ct1', model: 'astra' } })}\n${JSON.stringify({ timestamp: '2026-09-15T00:00:03.000Z', type: 'token_usage_record', payload: { thread_id: 'observed-child', turn_id: 'ct1', response_id: 'observed-r1', usage: { input_tokens: 7, output_tokens: 1 } } })}\n`
    );
    const child_mtime = new Date('2026-09-15T00:00:04.000Z');
    fs.utimesSync(child_file, child_mtime, child_mtime);
    /**
     * @param {string} thread_id - Child thread.
     * @param {number} input_tokens - Stored input.
     */
    const saved_segment = (thread_id, input_tokens) => ({
      scope_id: `thread:${thread_id}:saved`,
      turn_id: 'saved',
      model: 'astra',
      usage: { input_tokens, output_tokens: 0 }
    });
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root
    });
    const attempt = {
      attempt_id: 'a-merge',
      runner: 'codex',
      session_id: 'merge-root',
      started_at: Date.parse('2026-09-15T00:00:00.000Z'),
      finished_at: Date.parse('2026-09-15T00:01:00.000Z'),
      status: 'done',
      codex_children: [
        {
          thread_id: 'observed-child',
          usage: { input_tokens: 1, output_tokens: 0 },
          usage_segments: [saved_segment('observed-child', 1)]
        },
        {
          thread_id: 'missing-child',
          usage: { input_tokens: 20, output_tokens: 0 },
          usage_segments: [saved_segment('missing-child', 20)]
        },
        { thread_id: 'usage-less-child', usage: null, usage_segments: [] }
      ]
    };

    const value = await store.prepareHistorical('/workspace', attempt);

    const children = /** @type {any[]} */ (value?.codex_children || []);
    expect(
      children.find(
        (/** @type {any} */ child) => child.thread_id === 'observed-child'
      ).usage
    ).toMatchObject({ input_tokens: 7, output_tokens: 1 });
    expect(
      children.find(
        (/** @type {any} */ child) => child.thread_id === 'missing-child'
      )
    ).toMatchObject({
      usage: { input_tokens: 20, output_tokens: 0 },
      usage_partial: true,
      usage_partial_reasons: expect.arrayContaining(['usage_missing'])
    });
    expect(
      children.find(
        (/** @type {any} */ child) => child.thread_id === 'usage-less-child'
      )
    ).toMatchObject({
      usage: null,
      usage_partial: true,
      usage_partial_reasons: expect.arrayContaining(['usage_missing'])
    });
    store.clear();
    removeTempDir(root);
  });

  test('does not expire a historical value after a live observer takes ownership', async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-worker-live-'));
    const dir = path.join(root, '2026', '09', '15');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'rollout-live-session.jsonl'),
      `${JSON.stringify({ timestamp: '2026-09-15T00:00:00.000Z', type: 'session_meta', payload: { id: 'live-session' } })}\n${JSON.stringify({ timestamp: '2026-09-15T00:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'astra' } })}\n${JSON.stringify({ timestamp: '2026-09-15T00:00:02.000Z', type: 'token_usage_record', payload: { thread_id: 'live-session', turn_id: 't1', response_id: 'r1', usage: { input_tokens: 10, output_tokens: 1 } } })}\n`
    );
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root,
      historicalTtlMs: 10,
      createReader: () => ({
        start() {},
        pump() {},
        drain() {},
        stop() {},
        offset: () => 0
      })
    });
    const attempt = {
      attempt_id: 'a-live',
      runner: 'codex',
      session_id: 'live-session',
      started_at: Date.parse('2026-09-15T00:00:00.000Z'),
      finished_at: Date.parse('2026-09-15T00:01:00.000Z'),
      status: 'done'
    };

    const pending = store.prepareHistorical('/workspace', attempt);
    store.observe('/workspace', {
      ...attempt,
      finished_at: null,
      status: 'running'
    });
    await pending;
    await vi.advanceTimersByTimeAsync(20);

    expect(store.get('/workspace', 'a-live')?.usage).toMatchObject({
      input_tokens: 10,
      output_tokens: 1
    });
    store.clear();
    vi.useRealTimers();
    removeTempDir(root);
  });

  test('excludes a response claimed by both root and child owners', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-worker-owner-'));
    const dir = path.join(root, '2026', '09', '15');
    fs.mkdirSync(dir, { recursive: true });
    const root_rows = [
      {
        timestamp: '2026-09-15T00:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'owner-root' }
      },
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'turn_context',
        payload: { turn_id: 't1', model: 'astra' }
      },
      {
        timestamp: '2026-09-15T00:00:02.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'owner-root',
          turn_id: 't1',
          response_id: 'shared-response',
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      },
      {
        timestamp: '2026-09-15T00:00:03.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'owner-root',
          turn_id: 't1',
          response_id: 'safe-root-response',
          usage: { input_tokens: 5, output_tokens: 1 }
        }
      }
    ];
    const child_rows = [
      {
        timestamp: '2026-09-15T00:00:01.000Z',
        type: 'session_meta',
        payload: {
          id: 'owner-child',
          parent_thread_id: 'owner-root',
          thread_source: 'subagent',
          agent_path: '/root/child'
        }
      },
      {
        timestamp: '2026-09-15T00:00:01.500Z',
        type: 'turn_context',
        payload: { turn_id: 'ct1', model: 'astra' }
      },
      {
        timestamp: '2026-09-15T00:00:02.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'owner-child',
          turn_id: 'ct1',
          response_id: 'shared-response',
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      }
    ];
    fs.writeFileSync(
      path.join(dir, 'rollout-owner-root.jsonl'),
      `${root_rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );
    const child_file = path.join(dir, 'rollout-owner-child.jsonl');
    fs.writeFileSync(
      child_file,
      `${child_rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );
    const child_mtime = new Date('2026-09-15T00:00:03.000Z');
    fs.utimesSync(child_file, child_mtime, child_mtime);
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root
    });
    const attempt = {
      attempt_id: 'a-owner',
      runner: 'codex',
      session_id: 'owner-root',
      started_at: Date.parse('2026-09-15T00:00:00.000Z'),
      finished_at: Date.parse('2026-09-15T00:01:00.000Z'),
      status: 'done'
    };

    const running = /** @type {any} */ (
      store.observe('/workspace', {
        ...attempt,
        finished_at: null,
        status: 'running'
      })
    );
    expect(running.usage).toMatchObject({ input_tokens: 5, output_tokens: 1 });
    expect(running.usage_segments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ partial_reasons: ['response_conflict'] })
      ])
    );

    const terminal = /** @type {any} */ (
      store.observe('/workspace', attempt, { parent_terminated: true })
    );
    expect(terminal.usage).toMatchObject({ input_tokens: 5, output_tokens: 1 });
    expect(terminal.usage_segments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ partial_reasons: ['response_conflict'] })
      ])
    );
    store.delete('/workspace', 'a-owner');
    const value = await store.prepareHistorical('/workspace', attempt);

    expect(value?.usage).toMatchObject({
      input_tokens: 5,
      output_tokens: 1
    });
    expect(value?.usage_segments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          usage: { input_tokens: 5, output_tokens: 1 }
        }),
        expect.objectContaining({
          usage: {},
          partial_reasons: ['response_conflict']
        })
      ])
    );
    expect(value?.codex_children[0].usage_partial_reasons).toContain(
      'response_conflict'
    );
    store.clear();
    removeTempDir(root);
  });

  test('memoizes a missing rollout and prevents late cache resurrection', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-worker-missing-'));
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root
    });
    const attempt = {
      attempt_id: 'a-missing',
      runner: 'codex',
      session_id: 'missing-session',
      started_at: Date.parse('2026-09-15T00:00:00.000Z'),
      finished_at: Date.parse('2026-09-15T00:01:00.000Z'),
      status: 'done'
    };

    const [pending] = store.trackHistoricalQueue(
      '/workspace',
      [attempt],
      () => {}
    );
    store.releaseHistorical('/workspace');
    expect(await pending).toBeNull();
    expect(store.get('/workspace', 'a-missing')).toBeNull();
    expect(store.historicalStats().entries).toBe(0);

    const completed = store.prepareHistorical('/workspace', attempt);
    expect(await completed).toBeNull();
    expect(store.historicalStats().entries).toBe(1);
    store.clear();
    removeTempDir(root);
  });

  test('releases only the pending historical workspace', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'bdui-worker-isolated-')
    );
    const store = createWorkerSessionObservationStore({
      sessionsRootFor: () => root
    });
    const first = {
      attempt_id: 'a-first',
      runner: 'codex',
      session_id: 'missing-first',
      status: 'done'
    };
    const second = {
      attempt_id: 'a-second',
      runner: 'codex',
      session_id: 'missing-second',
      status: 'done'
    };

    const [first_pending] = store.trackHistoricalQueue(
      '/workspace-first',
      [first],
      () => {}
    );
    const [second_pending] = store.trackHistoricalQueue(
      '/workspace-second',
      [second],
      () => {}
    );
    store.releaseHistorical('/workspace-first');

    expect(await first_pending).toBeNull();
    expect(await second_pending).toBeNull();
    expect(store.get('/workspace-first', first.attempt_id)).toBeNull();
    store.clear();
    removeTempDir(root);
  });
});
