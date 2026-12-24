import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseTranscript } from '../../app/utils/transcript-lines.js';
import { createDelegationStore } from './delegation-store.js';
import { liftDelegation } from './runner/claude.js';
import { classifyProviderRecoveryOutage } from './runner/provider-outage.js';
import {
  createLiveActivity,
  createSessionRefTranscript
} from './session-ref-transcript.js';

test('pairs a dated agy command result with its single preceding planner call', () => {
  const stream = createLiveActivity('a');
  const created_at = '2026-12-15T00:00:00Z';
  const completed = '2026-12-15T00:00:04Z';

  stream.apply({
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    step_index: 1,
    created_at,
    status: 'DONE',
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
  });
  stream.apply({
    type: 'GENERIC',
    source: 'MODEL',
    step_index: 2,
    created_at,
    status: 'DONE',
    content:
      (
        'Created At: ' +
        created_at +
        '\nCompleted At: ' +
        completed +
        '\n'
      ).repeat(2) + 'Command exited with code 0.\nsecret'
  });

  expect(stream.snapshot()).toEqual({
    kind: 'tool',
    tool: '테스트',
    state: 'completed',
    at: Date.parse(completed),
    exit_code: 0
  });
});

test('rejects a foreign Codex rollout even if the filename matched', () => {
  const stream = createLiveActivity('a');

  stream.apply({ type: 'session_meta', payload: { id: 'b' } });
  stream.apply({
    type: 'response_item',
    timestamp: '2026-12-15T00:00:00Z',
    payload: {
      type: 'function_call',
      name: 'exec_command',
      call_id: 'a',
      arguments: '{"cmd":"npm test"}'
    }
  });
  stream.apply(
    {
      type: 'item.started',
      item: { type: 'command_execution', command: 'npm test' }
    },
    10
  );

  expect(stream.snapshot()).toBeNull();
});

test('passes the requested Codex command to the Worker guard before its output arrives', () => {
  const adapter = createSessionRefTranscript('codex', { command_starts: true });
  const input = JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'function_call',
      name: 'exec_command',
      call_id: 'call-1',
      arguments: '{"cmd":"pwd"}'
    }
  });

  const events = adapter.project(input);

  expect(events).toEqual([
    {
      type: 'item.started',
      item: { type: 'command_execution', id: 'call-1', command: 'pwd' }
    }
  ]);
});

describe('Hermes message projection', () => {
  test('projects user text and assistant tool calls with their paired output', () => {
    const adapter = createSessionRefTranscript('hermes');
    const rows = [
      { id: 1, timestamp: 1, role: 'user', content: 'inspect this' },
      {
        id: 2,
        timestamp: 2,
        role: 'assistant',
        content: 'Checking',
        tool_calls: JSON.stringify([
          {
            id: 'call1',
            type: 'function',
            function: { name: 'terminal', arguments: '{"command":"pwd"}' }
          }
        ])
      },
      {
        id: 3,
        timestamp: 3,
        role: 'tool',
        tool_call_id: 'call1',
        content: '/repo'
      }
    ];

    const lines = parseTranscript(
      rows.flatMap((row) => adapter.project(JSON.stringify(row)))
    );

    expect(lines).toMatchObject([
      { kind: 'user', text: 'inspect this' },
      { kind: 'assistant', text: 'Checking' },
      {
        kind: 'tool',
        tool: 'terminal',
        input: { command: 'pwd' },
        output: '/repo'
      }
    ]);
  });

  test('decodes structured text content without rendering images', () => {
    const adapter = createSessionRefTranscript('hermes');
    const row = {
      role: 'user',
      content:
        '\u0000json:[{"type":"text","text":"hi"},{"type":"image_url","image_url":{"url":"private"}}]'
    };

    const lines = parseTranscript(adapter.project(JSON.stringify(row)));

    expect(lines).toEqual([{ kind: 'user', text: 'hi' }]);
  });

  test('drops copied handoff messages while retaining distinct repeated turns', () => {
    const adapter = createSessionRefTranscript('hermes');
    const original = {
      message_uid: 'u1',
      timestamp: 1,
      role: 'user',
      content: 'again'
    };

    const result = [
      original,
      { ...original, id: 9 },
      { ...original, message_uid: 'u2', timestamp: 2 }
    ].flatMap((row) => adapter.project(JSON.stringify(row)));

    expect(result).toHaveLength(2);
  });

  test.each([
    { role: 'system', content: 'system prompt' },
    { role: 'assistant', content: 'summary', _compressed_summary: 1 },
    { role: 'user', content: 'hidden input', display_kind: 'hidden' },
    { role: 'assistant', content: 'unpublished reply', display_kind: 'hidden' },
    {
      role: 'user',
      content: 'model context',
      display_metadata: '{"model_only":true}'
    },
    { role: 'assistant', content: null, tool_calls: 'invalid' }
  ])('omits non-display data %j', (row) => {
    expect(
      createSessionRefTranscript('hermes').project(JSON.stringify(row))
    ).toEqual([]);
  });
});

/**
 * @param {'claude'|'codex'} provider
 * @param {unknown} record
 */
function projectOne(provider, record) {
  return createSessionRefTranscript(provider).project(JSON.stringify(record));
}

/**
 * @param {string} type - `event_msg` or `response_item`.
 * @param {Record<string, unknown>} payload
 */
function rollout(type, payload) {
  return JSON.stringify({
    timestamp: '2026-08-25T00:00:00.000Z',
    type,
    payload
  });
}

describe('claude pass filter', () => {
  test('passes an assistant record through unchanged', () => {
    const record = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hi' }] }
    };

    const result = projectOne('claude', record);

    expect(result).toEqual([record]);
  });

  test('passes a user record through unchanged', () => {
    const record = { type: 'user', message: { content: 'run the tests' } };

    expect(projectOne('claude', record)).toEqual([record]);
  });

  test('drops a record marked isMeta', () => {
    const record = { type: 'user', isMeta: true, message: { content: 'x' } };

    expect(projectOne('claude', record)).toEqual([]);
  });

  test('drops a record marked isSidechain', () => {
    const record = {
      type: 'assistant',
      isSidechain: true,
      message: { content: [] }
    };

    expect(projectOne('claude', record)).toEqual([]);
  });

  test('drops record types the runner stream never carries', () => {
    for (const type of [
      'attachment',
      'ai-title',
      'file-history-snapshot',
      'mode',
      'system'
    ]) {
      expect(projectOne('claude', { type })).toEqual([]);
    }
  });

  test('drops an unparsable line', () => {
    const adapter = createSessionRefTranscript('claude');

    expect(adapter.project('{not json')).toEqual([]);
    expect(adapter.project('')).toEqual([]);
  });
});

describe('claude background task notifications (UI-w3g9)', () => {
  const NOTICE =
    '<task-notification>\n<task-id>agent-1</task-id>\n<tool-use-id>toolu_advisor</tool-use-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>';
  const queued = {
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: '2026-12-09T08:40:14.659Z',
    sessionId: 's-1',
    content: NOTICE
  };
  const attached = {
    type: 'attachment',
    timestamp: '2026-12-09T08:40:23.311Z',
    sessionId: 's-1',
    attachment: {
      type: 'queued_command',
      commandMode: 'task-notification',
      prompt: NOTICE
    }
  };

  test('closes a backgrounded subagent whose notification arrived mid-turn', () => {
    const adapter = createSessionRefTranscript('claude', {
      task_notifications: true
    });
    const store = createDelegationStore();
    const lines = [
      {
        type: 'assistant',
        timestamp: '2026-12-09T08:27:13.545Z',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_advisor',
              name: 'Agent',
              input: { subagent_type: 'advisor', model: 'opus' }
            }
          ]
        }
      },
      {
        type: 'user',
        timestamp: '2026-12-09T08:27:13.644Z',
        toolUseResult: { isAsync: true, status: 'async_launched' },
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_advisor' }]
        }
      },
      queued,
      attached
    ];

    for (const line of lines) {
      for (const event of adapter.project(JSON.stringify(line))) {
        store.apply('w', 'a', liftDelegation(event));
      }
    }

    expect(store.get('w', 'a').sessions).toMatchObject([
      { launch_id: 'toolu_advisor', status: 'done' }
    ]);
  });

  test('renders no drawer line for a passed notification', () => {
    const adapter = createSessionRefTranscript('claude', {
      task_notifications: true
    });

    const events = [queued, attached].flatMap((line) =>
      adapter.project(JSON.stringify(line))
    );

    expect(events).toHaveLength(2);
    expect(parseTranscript(events)).toEqual([]);
  });

  test('keeps dropping notifications for consumers that did not ask for them', () => {
    expect(projectOne('claude', queued)).toEqual([]);
    expect(projectOne('claude', attached)).toEqual([]);
  });

  test('keeps dropping queue and attachment records that are not notifications', () => {
    const adapter = createSessionRefTranscript('claude', {
      task_notifications: true
    });

    for (const record of [
      { type: 'queue-operation', operation: 'enqueue', content: 'next prompt' },
      { type: 'queue-operation', operation: 'remove', content: NOTICE },
      { type: 'attachment', attachment: { type: 'todo_reminder' } },
      { ...attached, isSidechain: true }
    ]) {
      expect(adapter.project(JSON.stringify(record))).toEqual([]);
    }
  });
});

describe('codex rollout projection', () => {
  test.each(['commentary', 'final_answer'])(
    'projects an AgentMessage in phase %s',
    (phase) => {
      const adapter = createSessionRefTranscript('codex');

      const result = adapter.project(
        rollout('event_msg', {
          type: 'item_completed',
          item: {
            type: 'AgentMessage',
            phase,
            content: [
              { type: 'Text', text: '인계 · ' },
              { type: 'Text', text: '계속 진행' }
            ]
          }
        })
      );

      expect(result).toEqual([
        {
          type: 'item.completed',
          item: { type: 'agent_message', text: '인계 · 계속 진행' }
        }
      ]);
    }
  );

  test('projects UserMessage text parts regardless of their type casing', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', {
        type: 'item_completed',
        item: {
          type: 'UserMessage',
          content: [
            { type: 'text', text: '이어' },
            { type: 'Text', text: '가자' },
            { type: 'image', url: 'image.png' },
            { text: 42 },
            null
          ]
        }
      })
    );

    expect(result).toEqual([
      {
        type: 'item.completed',
        item: { type: 'user_message', text: '이어가자' }
      }
    ]);
  });

  test('projects Reasoning summary strings onto a reasoning item', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', {
        type: 'item_completed',
        item: {
          type: 'Reasoning',
          summary_text: ['첫 요약', '둘째 요약'],
          raw_content: ['private reasoning']
        }
      })
    );

    expect(result).toEqual([
      {
        type: 'item.completed',
        item: { type: 'reasoning', text: '첫 요약\n둘째 요약' }
      }
    ]);
  });

  test.each([
    null,
    {},
    { type: 'AgentMessage', content: [] },
    { type: 'UserMessage', content: null },
    { type: 'Reasoning', summary_text: [] },
    { type: 'Reasoning', summary_text: ['', ' '] },
    { type: 'Reasoning', summary_text: [null, { text: 'unknown' }] },
    { type: 'Reasoning', raw_content: ['private reasoning'] },
    { type: 'CommandExecution', content: [{ text: 'duplicate command' }] },
    { type: 'FileChange', content: [{ text: 'untracked event' }] }
  ])('drops an unsupported or empty completed item %j', (item) => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', { type: 'item_completed', item })
    );

    expect(result).toEqual([]);
  });

  test('projects user_message onto the extension item', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', { type: 'user_message', message: 'do it' })
    );

    expect(result).toEqual([
      { type: 'item.completed', item: { type: 'user_message', text: 'do it' } }
    ]);
  });

  test('projects agent_message onto an agent_message item', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', { type: 'agent_message', message: 'done' })
    );

    expect(result).toEqual([
      { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }
    ]);
  });

  test('projects agent_reasoning onto a reasoning item', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', { type: 'agent_reasoning', text: '**Thinking**' })
    );

    expect(result).toEqual([
      {
        type: 'item.completed',
        item: { type: 'reasoning', text: '**Thinking**' }
      }
    ]);
  });

  test('projects task_complete.error as a failed turn', () => {
    const adapter = createSessionRefTranscript('codex');
    const message = 'Your workspace is out of credits.';

    const result = adapter.project(
      rollout('event_msg', {
        type: 'task_complete',
        turn_id: 't1',
        error: message
      })
    );

    expect(result).toEqual([{ type: 'turn.failed', error: { message } }]);
  });

  test('projects an object task_complete.error as a failed turn', () => {
    const adapter = createSessionRefTranscript('codex');
    const message =
      'Your workspace is out of credits. Add credits to continue.';

    const result = adapter.project(
      rollout('event_msg', {
        type: 'task_complete',
        turn_id: 't1',
        last_agent_message: null,
        error: { message, codex_error_info: 'usage_limit_exceeded' }
      })
    );

    expect(result).toEqual([{ type: 'turn.failed', error: { message } }]);
  });

  test('projects task_complete onto turn.completed', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', { type: 'task_complete', turn_id: 't1' })
    );

    expect(result).toEqual([{ type: 'turn.completed' }]);
  });

  test('projects error onto an error event', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('event_msg', { type: 'error', message: 'stream broke' })
    );

    expect(result).toEqual([{ type: 'error', message: 'stream broke' }]);
  });

  test('emits nothing for a custom_tool_call and pairs its output', () => {
    const adapter = createSessionRefTranscript('codex');

    const call = adapter.project(
      rollout('response_item', {
        type: 'custom_tool_call',
        call_id: 'c1',
        name: 'exec',
        input: 'ls -al'
      })
    );
    const output = adapter.project(
      rollout('response_item', {
        type: 'custom_tool_call_output',
        call_id: 'c1',
        output: [
          { type: 'input_text', text: 'a\n' },
          { type: 'input_text', text: 'b\n' }
        ]
      })
    );

    expect(call).toEqual([]);
    expect(output).toEqual([
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'ls -al',
          aggregated_output: 'a\nb\n',
          status: 'completed'
        }
      }
    ]);
  });

  test('accepts a string output', () => {
    const adapter = createSessionRefTranscript('codex');
    adapter.project(
      rollout('response_item', {
        type: 'custom_tool_call',
        call_id: 'c1',
        name: 'exec',
        input: 'pwd'
      })
    );

    const result = adapter.project(
      rollout('response_item', {
        type: 'function_call_output',
        call_id: 'c1',
        output: '/repo\n'
      })
    );

    expect(result[0]).toEqual({
      type: 'item.completed',
      item: {
        type: 'command_execution',
        command: 'pwd',
        aggregated_output: '/repo\n',
        status: 'completed'
      }
    });
  });

  test('extracts the command from a function_call arguments payload', () => {
    const adapter = createSessionRefTranscript('codex');
    adapter.project(
      rollout('response_item', {
        type: 'function_call',
        call_id: 'f1',
        name: 'shell',
        arguments: JSON.stringify({ cmd: 'npm test', workdir: '/repo' })
      })
    );

    const result = adapter.project(
      rollout('response_item', {
        type: 'function_call_output',
        call_id: 'f1',
        output: 'ok'
      })
    );

    expect(/** @type {any} */ (result[0]).item.command).toBe('npm test');
  });

  test('drops an output whose call was never paired', () => {
    const adapter = createSessionRefTranscript('codex');

    const result = adapter.project(
      rollout('response_item', {
        type: 'custom_tool_call_output',
        call_id: 'orphan',
        output: 'x'
      })
    );

    expect(result).toEqual([]);
  });

  test('drops a function_call that names no command', () => {
    const adapter = createSessionRefTranscript('codex');
    adapter.project(
      rollout('response_item', {
        type: 'function_call',
        call_id: 'f2',
        name: 'apply_patch',
        arguments: JSON.stringify({ patch: '---' })
      })
    );

    const result = adapter.project(
      rollout('response_item', {
        type: 'function_call_output',
        call_id: 'f2',
        output: 'applied'
      })
    );

    expect(result).toEqual([]);
  });

  test('drops the record kinds the drawer has no line for', () => {
    const adapter = createSessionRefTranscript('codex');

    const dropped = [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 's' } }),
      JSON.stringify({ type: 'turn_context', payload: { effort: 'high' } }),
      JSON.stringify({ type: 'world_state', payload: {} }),
      rollout('event_msg', { type: 'token_count', info: {} }),
      rollout('event_msg', { type: 'task_started' }),
      rollout('event_msg', { type: 'patch_apply_end', success: true }),
      rollout('response_item', { type: 'message', role: 'user', content: [] }),
      rollout('response_item', { type: 'reasoning', encrypted_content: 'x' })
    ];

    expect(dropped.flatMap((line) => adapter.project(line))).toEqual([]);
  });
});

describe('pairing state across snapshot and append', () => {
  test('pairs an output appended after the snapshot with its earlier call', () => {
    const adapter = createSessionRefTranscript('codex');
    const snapshot_lines = [
      rollout('event_msg', { type: 'agent_message', message: 'starting' }),
      rollout('response_item', {
        type: 'custom_tool_call',
        call_id: 'c9',
        name: 'exec',
        input: 'make build'
      })
    ];

    const snapshot = snapshot_lines.flatMap((line) => adapter.project(line));
    const append = adapter.project(
      rollout('response_item', {
        type: 'custom_tool_call_output',
        call_id: 'c9',
        output: [{ text: 'built' }]
      })
    );

    expect(snapshot).toHaveLength(1);
    expect(/** @type {any} */ (append[0]).item).toEqual({
      type: 'command_execution',
      command: 'make build',
      aggregated_output: 'built',
      status: 'completed'
    });
  });
});

describe('agy transcript projection (UI-6o70)', () => {
  test('projects a USER_INPUT record onto a user input event', () => {
    const adapter = createSessionRefTranscript('agy');
    const record = {
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      step_index: 0,
      created_at: '2026-11-26T00:00:00Z',
      content: 'fix the failing test'
    };

    const events = adapter.project(JSON.stringify(record));
    const lines = parseTranscript(events);

    expect(lines).toEqual([{ kind: 'user', text: 'fix the failing test' }]);
    expect(events[0]).toMatchObject({ timestamp: record.created_at });
  });

  test('projects a PLANNER_RESPONSE record onto an assistant response event', () => {
    const adapter = createSessionRefTranscript('agy');
    const record = {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      step_index: 1,
      created_at: '2026-11-26T00:00:01Z',
      content: 'The test now passes.'
    };

    const events = adapter.project(JSON.stringify(record));
    const lines = parseTranscript(events);

    expect(lines).toMatchObject([
      { kind: 'assistant', text: 'The test now passes.' }
    ]);
    expect(events[0]).toMatchObject({ timestamp: record.created_at });
  });

  test.each([
    {
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      tool_calls: [{ name: 'run_command', args: { command: 'ls' } }]
    },
    { type: 'GENERIC', source: 'MODEL', content: 'bookkeeping' },
    { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'system prompt' },
    { type: 'CHECKPOINT', source: 'SYSTEM', content: 'checkpoint' },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '' }
  ])('omits agy records the drawer has no line for %j', (record) => {
    const adapter = createSessionRefTranscript('agy');

    const result = adapter.project(JSON.stringify(record));

    expect(result).toEqual([]);
  });
});

test.each(['attachment', 'compacted'])(
  'preserves agy notification evidence in projected Claude records (%s)',
  (fixture) => {
    const adapter = createSessionRefTranscript('claude', {
      task_notifications: true
    });
    const text = readFileSync(
      new URL(
        './__fixtures__/claude-leaf-limit-' + fixture + '.jsonl',
        import.meta.url
      ),
      'utf8'
    );

    const raw = text.trim().split('\n').flatMap(adapter.project);

    expect(raw.map((/** @type {any} */ event) => event.type)).toEqual(
      expect.arrayContaining(['queue-operation', 'attachment'])
    );
    expect(classifyProviderRecoveryOutage({ raw })?.leaf).toMatchObject({
      runner: 'agy',
      account_key:
        '9a88bddc3086f55377d3eac77d1a8a2aeab59ec1426d064a013aca41a66ae057'
    });
  }
);

describe('the permission of a resumed Worker (UI-npf7)', () => {
  const grant = {
    id: 'grant-1',
    stop: 'stop-1',
    source: 'ui',
    text: 'main에 push해도 된다.',
    at: 1
  };
  const prompt = '첫 지시\n' + JSON.stringify(grant);
  const control = JSON.stringify({ version: 1, grant });
  /** @param {Record<string, any>} payload */
  const codexItem = (payload) => ({ type: 'response_item', payload });

  test.each([
    [
      'claude',
      [
        { type: 'user', message: { role: 'user', content: prompt } },
        {
          type: 'user',
          toolUseResult: { stdout: control },
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'a', content: control }
            ]
          }
        }
      ]
    ],
    [
      'codex',
      [
        {
          type: 'event_msg',
          payload: { type: 'user_message', message: prompt }
        },
        codexItem({
          type: 'function_call',
          call_id: 'a',
          name: 'exec_command',
          arguments: '{"cmd":"cat control.json"}'
        }),
        codexItem({
          type: 'function_call_output',
          call_id: 'a',
          output: JSON.stringify({ output: control })
        })
      ]
    ],
    ['agy', [{ type: 'USER_INPUT', content: prompt }]]
  ])('shows its id but not its text in a %s session', (provider, records) => {
    const adapter = createSessionRefTranscript(
      /** @type {'claude'|'codex'|'agy'} */ (provider)
    );

    const shown = JSON.stringify(
      records.flatMap((record) => adapter.project(JSON.stringify(record)))
    );

    expect(shown).toContain('grant-1');
    expect(shown).not.toContain('push해도');
  });
});
