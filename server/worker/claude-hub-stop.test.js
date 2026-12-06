import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { readClaudeTurn } from './claude-hub-turn.js';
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
  fs.rmSync(dir, { recursive: true, force: true });
});

test.each(['before', 'after'])(
  'attributes the Stop list arriving %s its answer and corrects once after delivery',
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
    expect(stop('작업이 끝났습니다', [])).toBe('block');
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

test('keeps the one correction spent before a background wait', () => {
  answer('먼저 기록한 설명');
  expect(stop('먼저 기록한 설명', [])).toBe('block');
  append({
    type: 'user',
    isMeta: true,
    message: {
      content: 'Stop hook feedback:\n작업 상태에 맞는 결과 줄로 마무리해 주세요'
    }
  });
  answer(waiting);
  stop(waiting, [task]);
  append({
    type: 'user',
    origin: { kind: 'task-notification' },
    message: {
      content:
        '<task-notification><task-id>shell-one</task-id><status>completed</status></task-notification>'
    }
  });
  answer('결과 줄이 없는 최종 답변');

  expect(stop('결과 줄이 없는 최종 답변', [])).toBeNull();
  expect(turn()?.feedback).toBe(true);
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

  expect(stop('마지막 응답', [])).toBe('block');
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

  expect(stop('새 작업 응답', [task])).toBe('block');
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
