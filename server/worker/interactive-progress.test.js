import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import results from '../../generated/contracts/common-settings-result-cases.json' with { type: 'json' };
import turns from '../../generated/contracts/common-settings-turn-cases.json' with { type: 'json' };
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  PROGRESS_TAIL_BYTES,
  parseConversationResult,
  readLastAssistantMessage
} from './interactive-progress.js';
import {
  negotiatedResultFormat,
  readResultRecord,
  resultBinding,
  resultTurn
} from './result-record.js';

describe('parseConversationResult', () => {
  test('reads the fix Bead from a self-repair result', () => {
    const line = '수정 대기 · dotfiles-abc12 — deploy script defect';

    expect(parseConversationResult(line)).toEqual({
      kind: 'fix_wait',
      line,
      bead_id: 'dotfiles-abc12'
    });
  });

  test.each(['수정 대기 ·', '수정 대기 · ??? — unknown'])(
    'rejects an unreadable fix id in %s',
    (line) => {
      expect(parseConversationResult(line)).toBeNull();
    }
  );
  test.each([
    ['워커가 이어감 · 범위 확장 승인', 'handoff'],
    ['이 대화에서 마무리 · 내가 끝까지 간다', 'takeover'],
    ['나중에 · 내일 본다', 'hold'],
    ['인계 · 범위 확장 승인', 'handoff'],
    ['인수 · 내가 끝까지 간다', 'takeover'],
    ['보류 · 내일 본다', 'hold']
  ])('reads %s as a %s result line', (line, kind) => {
    const result = parseConversationResult(line);

    expect(result).toEqual({ kind, line });
  });

  test('returns null for a prose question', () => {
    const result = parseConversationResult('어느 쪽으로 갈까요?');

    expect(result).toBeNull();
  });

  test('ignores a result word that is not the line prefix', () => {
    const result = parseConversationResult('다음 턴에 인계 · 하겠습니다');

    expect(result).toBeNull();
  });

  test.each([
    '자동 진행 · 실패 단계 재실행 — 원격 호스트가 다시 응답한다 — 되돌리기: 없음 — 같은 커밋을 다시 배포할 뿐이다',
    '자동 진행 · 실패 단계 재실행 — 되돌리기: 이전 커밋 재배포'
  ])('reads %s as an automatic proceed line', (line) => {
    const result = parseConversationResult(line);

    expect(result).toEqual({ kind: 'auto_proceed', line });
  });

  test.each([
    '자동 진행 ·',
    '자동 진행 · 실패 단계 재실행',
    '자동 진행 · 실패 단계 재실행 — 되돌리기:',
    '자동 진행 · 실패 단계 재실행 — 되돌리기: 없음',
    '자동 진행 · 실패 단계 재실행 — 되돌리기: 없음 —',
    '자동 진행 · — 되돌리기: 없음 — 사유',
    '자동 진행 · 실패 단계 재실행 — 되돌리기: — 사유'
  ])('rejects the malformed automatic proceed line %s', (line) => {
    const result = parseConversationResult(line);

    expect(result).toBeNull();
  });
});

/** @type {string[]} */
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    removeTempDir(root);
  }
});

/**
 * @param {string} contents
 * @returns {string}
 */
function transcriptFile(contents) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'interactive-progress-'));
  roots.push(root);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, contents);
  return file;
}

/**
 * @param {string} text
 * @param {string} [timestamp]
 */
function claudeAssistant(text, timestamp = '2026-09-29T08:00:00.000Z') {
  return JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { role: 'assistant', content: [{ type: 'text', text }] }
  });
}

/**
 * @param {string} message
 * @param {string} [phase]
 */
function codexAgentMessage(message, phase = 'final_answer') {
  return JSON.stringify({
    timestamp: '2026-09-29T08:05:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'AgentMessage',
        content: [{ type: 'Text', text: message }],
        phase
      }
    }
  });
}

/** @param {string[]} events */
function sharedAnswer(events) {
  const context = { session: 'shared', row: 'UI-one', confirmed: {} };
  const text =
    '인계\n@workflow-result ' +
    JSON.stringify({
      v: 1,
      kind: 'handoff',
      target: context.row,
      session: context.session,
      turn: 'first'
    });
  const file = transcriptFile(
    [
      { type: 'session_meta', payload: { id: context.session } },
      ...events.map((type) => {
        if (type === 'prompt') {
          return {
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: '개설 표식: fresh' }]
            }
          };
        }
        if (type === 'answer') {
          return {
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              phase: 'final_answer',
              content: [{ type: 'output_text', text }]
            }
          };
        }
        return { type: 'event_msg', payload: { type, turn_id: 'first' } };
      })
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n')
  );
  return readLastAssistantMessage({
    provider: 'codex',
    file,
    opening_id: 'fresh',
    result_context: context
  });
}

describe('readLastAssistantMessage', () => {
  test('개설 표식 앞에서 시작된 Codex 첫 턴의 인계를 확인한다', () => {
    const events = ['task_started', 'prompt', 'answer', 'task_complete'];

    const answer = sharedAnswer(events);

    expect(answer?.result_evidence?.outcome).toMatchObject({
      status: 'confirmed',
      kind: 'handoff'
    });
  });

  test.each([
    ['이전 개설', ['task_started', 'answer', 'task_complete', 'prompt']],
    ['미완료', ['task_started', 'prompt', 'answer']],
    ['중단', ['task_started', 'prompt', 'answer', 'turn_aborted']],
    [
      '시작 누락',
      ['task_started', 'task_complete', 'prompt', 'answer', 'task_complete']
    ],
    [
      '후속 입력',
      ['task_started', 'prompt', 'answer', 'task_complete', 'user_message']
    ],
    [
      '다음 턴',
      ['task_started', 'prompt', 'answer', 'task_complete', 'task_started']
    ]
  ])('개설 표식으로 제한한 Codex 인계를 거절한다 (%s)', (_, events) => {
    const answer = sharedAnswer(events);

    expect(answer?.result_evidence?.outcome.status).not.toBe('confirmed');
  });

  test('reads the last agy assistant message time from its own record', () => {
    const created_at = '2026-11-26T00:00:01Z';
    const file = transcriptFile(
      [
        { type: 'PLANNER_RESPONSE', content: '이전 메시지' },
        { type: 'PLANNER_RESPONSE', content: '마지막 메시지', created_at },
        {
          type: 'USER_INPUT',
          content: '확인',
          created_at: '2026-11-26T00:00:02Z'
        }
      ]
        .map((record) => JSON.stringify(record))
        .join('\n')
    );

    const message = readLastAssistantMessage({ provider: 'agy', file });

    expect(message).toMatchObject({
      text: '마지막 메시지',
      at: Date.parse(created_at)
    });
  });

  test('returns the first line of the last Claude assistant text', () => {
    const file = transcriptFile(
      [
        claudeAssistant('첫 메시지'),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'go' }
        }),
        claudeAssistant(
          '\nmake test 재실행 중\n둘째 줄',
          '2026-09-29T08:01:00.000Z'
        ),
        ''
      ].join('\n')
    );

    const result = readLastAssistantMessage({ provider: 'claude', file });

    expect(result).toEqual({
      text: 'make test 재실행 중',
      at: Date.parse('2026-09-29T08:01:00.000Z'),
      first_line: 'make test 재실행 중',
      excerpt: 'make test 재실행 중 둘째 줄'
    });
  });

  test('returns the last Codex agent message', () => {
    const file = transcriptFile(
      [
        codexAgentMessage('검증을 다시 돌립니다'),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'UserMessage',
              content: [{ type: 'text', text: '이어가자' }]
            }
          }
        }),
        ''
      ].join('\n')
    );

    const result = readLastAssistantMessage({ provider: 'codex', file });

    expect(result).toEqual({
      text: '검증을 다시 돌립니다',
      at: Date.parse('2026-09-29T08:05:00.000Z'),
      first_line: '검증을 다시 돌립니다',
      excerpt: '검증을 다시 돌립니다'
    });
  });

  test('reads a Codex handoff result after commentary and reasoning', () => {
    const file = transcriptFile(
      [
        codexAgentMessage('확인 중입니다', 'commentary'),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: { type: 'Reasoning', summary_text: ['진행 조건 확인'] }
          }
        }),
        codexAgentMessage('인계 · 승인 범위에서 계속\n확인 완료'),
        ''
      ].join('\n')
    );

    const result = readLastAssistantMessage({ provider: 'codex', file });

    expect(result?.first_line).toBe('인계 · 승인 범위에서 계속');
    expect(parseConversationResult(result?.first_line)).toEqual({
      kind: 'handoff',
      line: '인계 · 승인 범위에서 계속'
    });
  });

  test('cuts the line to 160 characters', () => {
    const file = transcriptFile(`${claudeAssistant('가'.repeat(200))}\n`);

    const result = readLastAssistantMessage({ provider: 'claude', file });

    expect(result?.text).toBe('가'.repeat(160));
  });

  test('keeps the first line whole for a long result line', () => {
    const line = `인계 · ${'결'.repeat(300)}`;
    const file = transcriptFile(`${claudeAssistant(`${line}\n근거`)}\n`);

    const result = readLastAssistantMessage({ provider: 'claude', file });

    expect(result?.first_line).toBe(line);
  });

  test('collapses whitespace and cuts the excerpt to 400 code points', () => {
    const file = transcriptFile(
      `${claudeAssistant(`질문\n\n  ${'😀'.repeat(500)}`)}\n`
    );

    const result = readLastAssistantMessage({ provider: 'claude', file });

    expect(Array.from(result?.excerpt || '')).toHaveLength(400);
    expect(result?.excerpt.startsWith('질문 😀')).toBe(true);
  });

  test('returns null when the tail has no assistant message', () => {
    const file = transcriptFile(
      `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`
    );

    const result = readLastAssistantMessage({ provider: 'claude', file });

    expect(result).toBeNull();
  });

  test('ignores the record cut by the tail boundary', () => {
    const cut = claudeAssistant(`잘린 줄 ${'x'.repeat(PROGRESS_TAIL_BYTES)}`);
    const filler = JSON.stringify({ type: 'user', message: { content: 'y' } });
    const file = transcriptFile(`${cut}\n${filler}\n`);

    const result = readLastAssistantMessage({ provider: 'claude', file });

    expect(result).toBeNull();
  });
});

test('hides the record from the saved excerpt before clipping', () => {
  const file = transcriptFile(
    claudeAssistant('보류 · 확인\n@workflow-result {"v":1}\n본문')
  );

  const message = readLastAssistantMessage({ provider: 'claude', file });

  expect(message?.excerpt).toBe('보류 · 확인 본문');
});

test.each(results.cases)('reads contract example $name', (example) => {
  const opening = { ...results.opening_context, ...example.open };
  const context = { ...opening };
  const format = negotiatedResultFormat(opening);
  /** @type {Record<string, import('./result-record.js').ConfirmedRecord>} */
  const confirmed = {};

  const outcomes = example.observations.map((observation) => {
    if ('context_update' in observation) {
      Object.assign(context, observation.context_update);
    }
    const read = readResultRecord(
      observation.message,
      resultBinding(opening, context.turn),
      format,
      confirmed,
      (value) => createHash('sha256').update(value).digest('hex')
    );
    if (read.confirmation) {
      confirmed[read.confirmation.binding] = read.confirmation.record;
    }
    return read.outcome;
  });

  expect(format).toBe(example.format);
  expect(outcomes).toEqual(
    example.observations.map((observation) => observation.expected)
  );
});

test.each([
  'refs/heads/main',
  'main.',
  'a//b',
  'a/..b',
  'a/.b',
  'a/b.lock/c',
  'a/b/',
  'a\n',
  '-a',
  'a@b'
])('rejects a merge branch outside the short-name contract (%j)', (branch) => {
  const binding = { session: 's', turn: 't', row: 'UI-one' };
  const payload = {
    v: 1,
    kind: 'handoff',
    target: binding.row,
    session: 's',
    turn: 't',
    prerequisite: {
      items: [
        {
          id: 'UI-two',
          condition: '주 브랜치 반영',
          check: { kind: 'merge', branch, sha: 'merge_sha' }
        }
      ],
      source: 'user',
      progress: '조사',
      remaining: '검증',
      decision_ref: null
    }
  };

  const read = readResultRecord(
    {
      ...binding,
      text: '인계\n@workflow-result ' + JSON.stringify(payload),
      role: 'assistant',
      final: true,
      complete: true,
      event_id: 'entry'
    },
    { ...binding, prerequisite_handoff: true, prerequisite_check: true },
    'v1',
    {},
    (value) => value
  );

  expect(read.outcome).toMatchObject({
    status: 'deferred',
    reason: 'invalid_record'
  });
});

test.each(turns)('binds the answer to its turn in $name', (example) => {
  const runtime = /** @type {'claude'|'codex'|'agy'} */ (example.runtime);

  const answer = resultTurn(
    runtime,
    example.entries,
    example.answer_index,
    example.text
  );

  expect(answer).toEqual(example.expected);
});
