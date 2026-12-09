import { expect, test } from 'vitest';
import { terminalResultOf } from './session.js';

const RESOLVED_PR = {
  status: 'resolved',
  pr_url: 'https://github.com/o/r/pull/467'
};

test('recovers a misspelled success word from the recorded PR number', () => {
  const result = terminalResultOf(
    '\n 成공 · PR #467\nmore evidence',
    RESOLVED_PR
  );

  expect(result).toEqual({ kind: 'success' });
});

test.each([
  ['成공 · PR #46', RESOLVED_PR],
  ['成공 · PR #4670', RESOLVED_PR],
  ['成공 · PR #0467', RESOLVED_PR],
  ['成공 · PR #467 extra', RESOLVED_PR],
  ['작업 완료\n成공 · PR #467', RESOLVED_PR],
  ['대기 · PR #467', RESOLVED_PR],
  ['대기: · PR #467', RESOLVED_PR],
  ['**실패** · PR #467', RESOLVED_PR],
  ['대기 · recovery:?! · PR #467', RESOLVED_PR],
  ['成공 · PR #467', { ...RESOLVED_PR, status: 'in_progress' }],
  ['成공 · PR #467', { status: 'resolved' }],
  [
    '成공 · PR #467',
    { ...RESOLVED_PR, pr_url: 'https://github.com/o/r/issues/467' }
  ],
  ['成공 · PR #467', undefined]
])('rejects an uncorroborated PR result %j', (line, issue) => {
  const result = terminalResultOf(line, issue);

  expect(result).toBeNull();
});

test.each([
  ['성공 · PR #46', 'success'],
  ['파킹 · PR #467', 'parked'],
  ['실패 · PR #467', 'failure'],
  ['환경 · PR #467', 'environment'],
  ['대기 · blocks:UI-1 · PR #467', 'waiting_blocks']
])('preserves a canonical result when a PR is recorded %j', (line, kind) => {
  const result = terminalResultOf(line, RESOLVED_PR);

  expect(result?.kind).toBe(kind);
});

test('parses the external wait identifier from the first result line', () => {
  const wait_id = 'w-012345abcdef';

  const result = terminalResultOf(
    `\n  대기 · external:${wait_id}\nmore evidence`
  );

  expect(result).toEqual({ kind: 'waiting_external', wait_id });
});

test.each([
  '',
  'w-012345abcde',
  'w-012345abcdef0',
  'w-012345abcdeg',
  'w-012345ABCDEF',
  '012345abcdef',
  'w-012345abcdef extra'
])('rejects a malformed external wait identifier %j', (wait_id) => {
  const result = terminalResultOf(`대기 · external:${wait_id}`);

  expect(result).toBeNull();
});

test.each([
  'provider',
  'unclassified',
  'reconcile',
  'no_progress',
  'unknown_token'
])('parses recovery wait token %s without judging its authority', (reason) => {
  const result = terminalResultOf(
    `\n  대기 · recovery:${reason}\nmore evidence`
  );

  expect(result).toEqual({ kind: 'recovery_wait', reason });
});

test.each(['', 'UPPER', 'provider-more', 'provider1', 'provider extra'])(
  'rejects malformed recovery token %j',
  (reason) => {
    const result = terminalResultOf(`대기 · recovery:${reason}`);

    expect(result).toBeNull();
  }
);

test.each([
  ['실패 · failed', { kind: 'failure' }],
  ['환경 · failed', { kind: 'environment' }],
  ['대기 · blocks:UI-1', { kind: 'waiting_blocks' }],
  [
    `대기 · base_moved:${'a'.repeat(40)}:${'b'.repeat(40)}`,
    {
      kind: 'base_moved',
      candidate_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40)
    }
  ]
])('preserves the existing terminal grammar %s', (line, expected) => {
  const result = terminalResultOf(line);

  expect(result).toEqual(expected);
});
