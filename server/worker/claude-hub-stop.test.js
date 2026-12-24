import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { readClaudeTurn, sessionActivity } from './claude-hub-turn.js';
import { writeHubRecord } from './hub-attempt.js';

let dir = '';
let file = '';
const attempt_id = 'current';
const session_id = 'resumed';
const task_prompt = '실행을 시작합니다';
const waiting = '셸을 기다립니다';
const task = { id: 'shell-one', status: 'running', type: 'shell' };

/** @param {Record<string,any>} record */
function append(record) {
  fs.appendFileSync(
    file,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      sessionId: session_id,
      ...record
    }) + '\n'
  );
}

/** @param {string} text */
function answer(text) {
  append({
    type: 'assistant',
    message: { content: text, stop_reason: 'end_turn' }
  });
}

/**
 * @param {string} text
 * @param {Array<typeof task>} [tasks]
 */
function stop(text, tasks) {
  const result = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, 'claude-hub-stop.js'), dir, attempt_id],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        HERDR_PANE_ID: 'pane',
        BDUI_ATTEMPT_ID: attempt_id
      },
      input: JSON.stringify({
        hook_event_name: 'Stop',
        session_id,
        transcript_path: file,
        last_assistant_message: text,
        background_tasks: tasks
      })
    }
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout ? JSON.parse(result.stdout).decision : null;
}

function turn() {
  return readClaudeTurn(file, { dir, attempt_id, session_id });
}

/** @param {string} text */
function resume(text) {
  append({ type: 'user', message: { content: text } });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-stop-'));
  file = path.join(dir, 'transcript.jsonl');
  writeHubRecord(dir, 'owner.json', { attempt_id, pane_id: 'pane' });
  writeHubRecord(dir, 'turn.json', {
    attempt_id,
    session_id,
    task_prompt,
    launched_at: 0,
    offset: 0
  });
  append({ type: 'user', message: { content: task_prompt } });
  append({
    type: 'assistant',
    message: {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', name: 'Bash', id: 'bash-one' }]
    }
  });
  append({
    type: 'user',
    toolUseResult: { backgroundTaskId: task.id },
    message: { content: [{ type: 'tool_result', tool_use_id: 'bash-one' }] }
  });
});

afterEach(() => {
  removeTempDir(dir);
});

test.each(['before', 'after'])(
  'attributes the Stop list arriving %s its answer and keeps the completed window after delivery',
  (order) => {
    if (order === 'before') {
      stop(waiting, [task]);
    }
    answer(waiting);
    if (order === 'after') {
      stop(waiting, [task]);
    }
    const first = turn()?.background_since;
    expect(first).toEqual(expect.any(Number));
    expect(stop(waiting, [task])).toBeNull();
    expect(turn()?.background_since).toBe(first);
    expect(stop(waiting)).toBeNull();
    const prompt =
      '<task-notification><task-id>shell-one</task-id><tool-use-id>bash-one</tool-use-id><status>failed</status></task-notification>';
    append({
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        commandMode: 'task-notification',
        prompt
      }
    });

    answer('작업이 끝났습니다');

    expect(turn()?.background_since).toBeNull();
    expect(stop('작업이 끝났습니다', [])).toBeNull();
    expect(stop('작업이 끝났습니다', [])).toBeNull();
  }
);

test('ignores a late Stop snapshot whose next answer differs', () => {
  stop(waiting, [task]);
  answer('다른 답변');
  turn();

  answer(waiting);

  expect(turn()?.background_since).toBeNull();
});

test('leaves a completed explanation in the window without a correction prompt', () => {
  answer('먼저 기록한 설명');

  expect(stop('먼저 기록한 설명', [])).toBeNull();
  expect(turn()?.reservation).toBeNull();
});

test('observes a completed human turn after its tool and inherited background task finish', () => {
  answer(waiting);
  resume('사람이 PR을 확인합니다');
  append({
    type: 'assistant',
    message: {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', name: 'Read', id: 'read-one' }]
    }
  });
  append({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'read-one' }] }
  });
  append({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.id,
    tool_use_id: 'bash-one',
    status: 'completed'
  });
  answer('PR 확인을 끝냈습니다');

  const observed = turn();

  expect(observed?.resumed?.idle_key).toEqual(expect.any(String));
  expect(observed?.answer).toBeNull();
});

test.each([
  '[Request interrupted by user for tool use]',
  '[Request interrupted by user]'
])('resumes a human turn typed after the first turn ends with %s', (marker) => {
  append({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.id,
    status: 'completed'
  });
  append({
    type: 'assistant',
    message: {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', name: 'Bash', id: 'bash-two' }]
    }
  });
  append({
    type: 'user',
    toolUseResult: 'User rejected tool use',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'bash-two',
          is_error: true,
          content: 'The user does not want to proceed with this tool use.'
        }
      ]
    }
  });
  append({
    type: 'user',
    message: { content: [{ type: 'text', text: marker }] }
  });
  append({
    type: 'user',
    origin: { kind: 'human' },
    message: { content: '최신 요청을 반영해 주세요' }
  });
  append({
    type: 'assistant',
    message: {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', name: 'Bash', id: 'bash-three' }]
    }
  });
  append({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'bash-three' }]
    }
  });

  answer('성공 · push 0123abc');

  const observed = turn();
  expect(observed?.resumed?.answer?.text).toBe('성공 · push 0123abc');
  expect(observed?.resumed?.idle_key).toEqual(expect.any(String));
});

test('keeps a resumed turn active while a new human input is queued', () => {
  append({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.id,
    status: 'completed'
  });
  answer(waiting);
  resume('사람이 작업을 이어갑니다');
  answer('확인을 끝냈습니다');

  append({
    type: 'queue-operation',
    operation: 'enqueue',
    content: '한 번 더 확인해 주세요'
  });

  expect(turn()?.resumed?.idle_key).toBeNull();
});

test('waits for the answer after a queued automatic continuation of a human turn', () => {
  append({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.id,
    status: 'completed'
  });
  answer(waiting);
  resume('작업을 이어갑니다');
  answer('첫 답');
  append({ type: 'queue-operation', operation: 'enqueue' });
  append({ type: 'queue-operation', operation: 'dequeue' });
  append({
    type: 'user',
    isMeta: true,
    origin: { kind: 'auto-continuation' },
    message: { content: 'continue' }
  });

  expect(turn()?.resumed?.idle_key).toBeNull();
  answer('최종 답');
  expect(turn()?.resumed?.idle_key).toEqual(expect.any(String));
});

test('keeps the window while a second queued human input awaits delivery', () => {
  append({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.id,
    status: 'completed'
  });
  answer(waiting);
  resume('재개');
  answer('완료');
  for (const content of ['첫 요청', '둘째 요청']) {
    append({ type: 'queue-operation', operation: 'enqueue', content });
  }
  resume('첫 요청');
  answer('첫 답');

  expect(turn()?.resumed?.idle_key).toBeNull();
  resume('둘째 요청');
  answer('둘째 답');
  expect(turn()?.resumed?.idle_key).toEqual(expect.any(String));
});

/** Leaves a person's resumed turn waiting on a tool, with no background work. */
function resumeWithTool() {
  append({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.id,
    status: 'completed'
  });
  answer(waiting);
  resume('작업을 이어갑니다');
  append({
    type: 'assistant',
    message: {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', name: 'Read', id: 'read-one' }]
    }
  });
}

function finishTool() {
  append({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'read-one' }] }
  });
}

/**
 * @param {'enqueue'|'dequeue'|'remove'|'popAll'} operation
 * @param {string} [content]
 */
function queue(operation, content) {
  append({ type: 'queue-operation', operation, content });
}

test.each([
  [
    'an agent message',
    undefined,
    '<agent-message from="leaf">\n보고\n</agent-message>'
  ],
  ['a typed message', '이것도 봐 주세요', '이것도 봐 주세요']
])(
  'releases the window after %s joins the running turn',
  (_name, queued, delivered) => {
    resumeWithTool();
    queue('enqueue', queued);
    finishTool();
    queue('remove', delivered);
    append({
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        prompt: delivered
      }
    });

    answer('성공 · PR #1');

    expect(turn()).toMatchObject({
      pr_idle_key: expect.any(String),
      resumed: { idle_key: expect.any(String) }
    });
  }
);

test('keeps the window for the message left behind when another joins the turn', () => {
  resumeWithTool();
  queue('enqueue', '첫 요청');
  queue('enqueue', '둘째 요청');
  finishTool();
  queue('remove', '첫 요청');

  answer('첫 답');

  expect(turn()?.pr_idle_key).toBeNull();
});

test('waits for the answer of a turn that a scheduled wakeup starts', () => {
  resumeWithTool();
  finishTool();
  answer('첫 답');
  queue('enqueue');
  queue('dequeue');
  append({
    type: 'user',
    isMeta: true,
    promptSource: 'system',
    message: { content: '# Autonomous loop check' }
  });

  expect(turn()?.resumed?.idle_key).toBeNull();
  answer('성공 · PR #1');
  expect(turn()?.resumed?.idle_key).toEqual(expect.any(String));
});

test('keeps the window until a dequeued message arrives after the late answer before it', () => {
  resumeWithTool();
  finishTool();
  queue('enqueue', '한 번 더 확인해 주세요');
  queue('dequeue');

  answer('앞 턴의 답');

  expect(turn()).toMatchObject({
    pr_idle_key: null,
    resumed: { idle_key: null }
  });
});

test('keeps the window until a dequeued message arrives after the interruption before it', () => {
  resumeWithTool();
  queue('enqueue', '방향을 바꿔 주세요');
  queue('dequeue');
  finishTool();
  resume('[Request interrupted by user for tool use]');
  answer('알림에 대한 답');

  const before = turn();
  resume('방향을 바꿔 주세요');
  answer('성공 · PR #1');

  expect(before?.pr_idle_key).toBeNull();
  expect(turn()?.pr_idle_key).toEqual(expect.any(String));
});

test.each([
  [
    'a usage limit note',
    { turnCompanion: true, usageLimitNote: 'wrap_up' },
    '[Usage limit reached]'
  ],
  ['hook feedback', { rowSource: 'hook' }, 'Stop hook feedback:\n이어서 하세요']
])(
  'keeps the window until a dequeued message arrives after %s',
  (_name, marks, content) => {
    resumeWithTool();
    finishTool();
    queue('enqueue', '한 번 더 확인해 주세요');
    queue('dequeue');
    append({ type: 'user', isMeta: true, ...marks, message: { content } });

    answer('앞 턴의 답');

    expect(turn()).toMatchObject({
      pr_idle_key: null,
      resumed: { idle_key: null }
    });
  }
);

test('releases the window after the person pulls the queue back into the prompt', () => {
  resumeWithTool();
  queue('enqueue', '취소할 요청');
  queue('popAll', '취소할 요청');
  finishTool();

  answer('성공 · PR #1');

  expect(turn()?.pr_idle_key).toEqual(expect.any(String));
});

test('keeps a resumed turn active when its Stop hook reports an untracked background task', () => {
  append({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.id,
    status: 'completed'
  });
  answer(waiting);
  resume('사람이 작업을 이어갑니다');
  answer('확인을 끝냈습니다');

  stop('확인을 끝냈습니다', [{ ...task, id: 'later-task' }]);

  expect(turn()?.resumed?.idle_key).toBeNull();
});
test('does not apply an old duration to a later answer on the same attempt', () => {
  append({
    type: 'assistant',
    uuid: 'first',
    message: { content: '첫 응답', stop_reason: 'end_turn' }
  });
  append({
    type: 'assistant',
    uuid: 'next',
    parentUuid: 'first',
    message: { content: '둘째 응답', stop_reason: 'end_turn' }
  });
  append({
    type: 'system',
    subtype: 'turn_duration',
    uuid: 'late',
    parentUuid: 'first',
    pendingBackgroundAgentCount: 1
  });

  expect(turn()?.background_since).toBeNull();
});

test('uses a scoped positive counter when a stopped turn has no final text', () => {
  append({
    type: 'system',
    subtype: 'turn_duration',
    pendingBackgroundAgentCount: 1
  });

  expect(turn()?.background_since).toEqual(expect.any(Number));
});

test('binds a Stop without final text to its current shell launch', () => {
  stop('', [task]);

  expect(turn()?.background_since).toEqual(expect.any(Number));
});

test('releases a wait when a later final answer explicitly reports no tasks', () => {
  answer(waiting);
  stop(waiting, [task]);
  answer('마지막 응답');

  expect(stop('마지막 응답', [])).toBeNull();
  expect(turn()?.background_since).toBeNull();
});

test('releases only the next matching answer when its empty Stop arrives before the transcript', () => {
  answer(waiting);
  stop(waiting, [task]);
  expect(stop('최종 응답', [])).toBeNull();
  expect(turn()?.background_since).toEqual(expect.any(Number));

  answer('최종 응답');

  expect(turn()?.background_since).toBeNull();
});

test('does not adopt the response to another task in a resumed conversation', () => {
  answer(waiting);
  stop(waiting, [task]);
  append({
    type: 'user',
    origin: { kind: 'task-notification' },
    message: {
      content:
        '<task-notification><task-id>previous-attempt</task-id><status>completed</status></task-notification>'
    }
  });
  answer('성공 · 이전 작업');

  expect(turn()?.answer?.text).toBe(waiting);
  expect(turn()?.background_since).toEqual(expect.any(Number));
});

test('excludes a shell already launched before the attempt offset from a Stop list', () => {
  const offset = fs.statSync(file).size;
  writeHubRecord(dir, 'turn.json', {
    attempt_id,
    session_id,
    task_prompt,
    offset,
    launched_at: 1
  });
  append({ type: 'user', message: { content: task_prompt } });
  answer('새 작업 응답');

  expect(stop('새 작업 응답', [task])).toBeNull();
  expect(turn()?.background_since).toBeNull();
});

test('keeps an agent counted at turn end after a separate shell completes', () => {
  answer(waiting);
  append({
    type: 'system',
    subtype: 'turn_duration',
    pendingBackgroundAgentCount: 1
  });
  append({
    type: 'attachment',
    attachment: {
      type: 'queued_command',
      commandMode: 'task-notification',
      prompt:
        '<task-notification><task-id>shell-one</task-id><tool-use-id>bash-one</tool-use-id><status>completed</status></task-notification>'
    }
  });

  expect(turn()?.background_since).toEqual(expect.any(Number));
});

const shell_done =
  '<task-notification><task-id>shell-one</task-id><tool-use-id>bash-one</tool-use-id><status>completed</status></task-notification>';

function rejectUsage() {
  append({
    type: 'assistant',
    isApiErrorMessage: true,
    apiError: 'usage_limit_reached',
    apiErrorParams: {
      rate_limit_info: {
        status: 'rejected',
        resetsAt: 1796767200,
        rateLimitType: 'five_hour'
      }
    },
    message: {
      role: 'assistant',
      model: '<synthetic>',
      content: [{ type: 'text', text: 'Usage limit reached' }]
    }
  });
}

test('settles a usage-limit rejection after its shell notice leaves the queue undelivered', () => {
  append({
    type: 'queue-operation',
    operation: 'enqueue',
    content: shell_done
  });
  append({ type: 'queue-operation', operation: 'remove', content: shell_done });

  rejectUsage();

  expect(turn()?.rejection?.outage).toMatchObject({ detail: 'usage_limit' });
});

test('settles a usage-limit rejection whose remaining shell has queued its completion notice', () => {
  rejectUsage();

  append({
    type: 'queue-operation',
    operation: 'enqueue',
    content: shell_done
  });

  expect(turn()?.rejection?.outage).toMatchObject({ detail: 'usage_limit' });
});

test('keeps waiting on a usage-limit rejection while its shell has not reported completion', () => {
  rejectUsage();

  const observed = turn();

  expect(observed?.limit).toMatchObject({ detail: 'usage_limit' });
  expect(observed?.rejection).toBeNull();
});

test('clears the background wait when an advisor call shared the message of a foreground tool', () => {
  const message_id = 'msg-advisor';
  append({
    type: 'assistant',
    uuid: 'bash-block',
    parentUuid: null,
    message: {
      id: message_id,
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', name: 'Bash', id: 'bash-check' }]
    }
  });
  append({
    type: 'assistant',
    uuid: 'advisor-block',
    parentUuid: 'bash-block',
    message: {
      id: message_id,
      stop_reason: 'tool_use',
      content: [{ type: 'server_tool_use', name: 'advisor', id: 'advisor-one' }]
    }
  });
  append({
    type: 'user',
    uuid: 'bash-result',
    parentUuid: 'bash-block',
    message: { content: [{ type: 'tool_result', tool_use_id: 'bash-check' }] }
  });
  append({
    type: 'assistant',
    uuid: 'waiting-answer',
    parentUuid: 'bash-result',
    message: { id: 'msg-waiting', content: waiting, stop_reason: 'end_turn' }
  });
  stop(waiting, [task]);
  append({
    type: 'user',
    uuid: 'shell-notice',
    parentUuid: 'waiting-answer',
    origin: { kind: 'task-notification' },
    message: {
      content:
        '<task-notification><task-id>shell-one</task-id><tool-use-id>bash-one</tool-use-id><status>completed</status></task-notification>'
    }
  });

  append({
    type: 'assistant',
    uuid: 'done-answer',
    parentUuid: 'shell-notice',
    message: {
      id: 'msg-done',
      content: '작업이 끝났습니다',
      stop_reason: 'end_turn'
    }
  });

  expect(turn()?.background_since).toBeNull();
});

/** What an idle Claude session writes when it compacts itself (UI-f4a5). */
function compact() {
  append({ type: 'system', subtype: 'compact_boundary' });
  append({
    type: 'user',
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
    message: { role: 'user', content: 'This session is being continued' }
  });
  append({ type: 'attachment', attachment: { type: 'invoked_skills' } });
}

/** @param {string} content */
const say = (content) =>
  append({ type: 'user', message: { role: 'user', content } });

test.each([
  ['nothing', () => {}, 'none'],
  ['bookkeeping', () => append({ type: 'ai-title' }), 'none'],
  [
    'closing the window',
    () => say('<command-name>/exit</command-name>'),
    'none'
  ],
  ['an automatic compaction', compact, 'compaction'],
  [
    'a compaction someone asked for',
    () => {
      compact();
      append({ type: 'user', isMeta: true, message: { content: 'caveat' } });
      say('<command-name>/compact</command-name>');
      say('<local-command-stdout>Compacted</local-command-stdout>');
    },
    'compaction'
  ],
  ['a prompt', () => say('계속해 줘'), 'work'],
  [
    'a prompt before a compaction',
    () => {
      say('계속해 줘');
      compact();
    },
    'work'
  ],
  [
    'work that went on after a compaction',
    () => {
      compact();
      answer('이어서 진행했습니다');
    },
    'work'
  ]
])('reads %s in an idle session', (_label, happen, expected) => {
  answer('대기 · recovery:authority');
  const from = fs.statSync(file).size;

  happen();

  expect(sessionActivity(file, session_id, from)).toBe(expected);
});

test('refuses to judge a session whose transcript was cut or is half written', () => {
  const size = fs.statSync(file).size;
  fs.appendFileSync(file, '{"type":"user"');

  expect(() => sessionActivity(file, session_id, size)).toThrow();
  expect(() => sessionActivity(file, session_id, size + 1000)).toThrow();
});
