import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { describe, expect, test } from 'vitest';
import {
  FAILURE_NEXT_ACTIONS,
  FAILURE_SENTENCES,
  RECOVERY_WAIT_SENTENCES,
  RESUME_REFUSALS,
  UNKNOWN_FAILURE_TEXT,
  failureCauseSentence,
  failureCodeWords,
  failureSummaryWords,
  isFailureCodeOnly,
  priorWindowDelayLines,
  providerWaitResumeSentence,
  recoveryWords,
  reportedFailureSummary,
  resumeRefusalSentence,
  scriptExitSentence
} from './failure-sentences.js';

test.each([0, 1])(
  'names the provider wait automatic resume rung %i',
  (step) => {
    const sentence = providerWaitResumeSentence(step, 2);

    expect(sentence).toBe(
      `공급자·사용량 조건 해제를 기다리며, 예정 시각에 자동으로 이어갑니다(${step + 1}/2).`
    );
  }
);

/**
 * The `QuickfixLandingReason` tokens, read from the typedef that declares them
 * so a token added there without a sentence fails here.
 *
 * @returns {string[]}
 */
function quickfixLandingReasons() {
  const source = readFileSync(
    path.resolve(process.cwd(), 'server/worker/quickfix-landing.js'),
    'utf8'
  );
  const match = source.match(/@typedef \{([^}]+)\} QuickfixLandingReason/);
  if (!match) {
    throw new Error('QuickfixLandingReason typedef not found');
  }
  return match[1].split('|').map((token) => token.trim().replace(/'/g, ''));
}

/**
 * The last colon segment with an entry, the precedence every caller uses.
 *
 * @param {Readonly<Record<string, string>>} table
 * @param {string} token
 * @returns {string|null}
 */
function lastSegmentEntry(table, token) {
  /** @type {string|null} */
  let found = null;
  for (const segment of token.split(':')) {
    if (Object.hasOwn(table, segment)) {
      found = table[segment];
    }
  }
  return found;
}

test('gives every quick_fix landing reason a cause sentence', () => {
  const reasons = quickfixLandingReasons();

  const missing = reasons.filter(
    (token) => lastSegmentEntry(FAILURE_SENTENCES, token) === null
  );

  expect(reasons.length).toBeGreaterThan(10);
  expect(missing).toEqual([]);
});

test('gives every quick_fix landing reason a next action', () => {
  const reasons = quickfixLandingReasons();

  const missing = reasons.filter(
    (token) => lastSegmentEntry(FAILURE_NEXT_ACTIONS, token) === null
  );

  expect(missing).toEqual([]);
});

test('names the no-change close in the invalid_impl_review next action', () => {
  const guidance = FAILURE_NEXT_ACTIONS.invalid_impl_review;

  expect(guidance).toContain('no-delta');
  expect(guidance).toContain('직접 닫아야');
});

test('keeps the shared recovery release sentences immutable', () => {
  expect(Object.isFrozen(RECOVERY_WAIT_SENTENCES)).toBe(true);
});

test('keeps the session decision in the recovery release sentence', () => {
  expect(RECOVERY_WAIT_SENTENCES.unclassified).toContain('세션에서');
});

test('names no control outside the card in the script_failed next action', () => {
  const guidance = FAILURE_NEXT_ACTIONS.script_failed;

  expect(guidance).not.toMatch(/\[배포 실행\]|Worker 설정/);
});

test.each([
  [
    'quickfix_landing_failed:script_failed',
    '스크립트가 0이 아닌 코드로 끝났습니다'
  ],
  ['quickfix_landing_failed:mystery_token', '착지 실패'],
  ['mystery_token', UNKNOWN_FAILURE_TEXT],
  ['', UNKNOWN_FAILURE_TEXT],
  [null, UNKNOWN_FAILURE_TEXT]
])('says the failure code %j in dictionary words only', (code, words) => {
  const result = failureSummaryWords(code);

  expect(result).toBe(words);
});

test('reads a composite code segment by segment for the detail row', () => {
  const words = failureCodeWords('quickfix_landing_failed:script_failed');

  expect(words).toBe('착지 실패 › 스크립트가 0이 아닌 코드로 끝났습니다');
});

test('reads an unknown code segment as the unknown words', () => {
  const words = failureCodeWords('quickfix_landing_failed:mystery_token');

  expect(words).toBe(`착지 실패 › ${UNKNOWN_FAILURE_TEXT}`);
});

test.each([
  ['script_failed', true],
  ['quickfix_landing_failed:script_failed', true],
  ['API Error: 529', false],
  ['restart', false],
  ['', false]
])('tells whether the summary %j holds only a code', (text, code_only) => {
  const result = isFailureCodeOnly(text);

  expect(result).toBe(code_only);
});

test('names which script exited and its exit code', () => {
  const sentence = scriptExitSentence('deploy', 2);

  expect(sentence).toBe('배포 스크립트가 exit 2로 끝났습니다.');
});

test('says a recovery classification as its disposition and reason words', () => {
  const words = recoveryWords('wait', 'provider');

  expect(words).toBe('대기 · 공급자·사용량');
});

test('says an unknown recovery disposition as unclassified', () => {
  const words = recoveryWords('mystery', 'mystery');

  expect(words).toBe('미분류');
});

test('gives the last known segment sentence of a composite cause', () => {
  expect(failureCauseSentence('quickfix_landing_failed:script_failed')).toBe(
    '스크립트가 0이 아닌 코드로 끝났습니다.'
  );
});

test.each(['prior_window_active', 'session_launch_failed:prior_window_active'])(
  'explains the previous window in a %s failure record',
  (code) => {
    const sentence = failureCauseSentence(code);

    expect(sentence).toContain('이전 실행 창');
    expect(failureSummaryWords(code)).toContain('이전 실행 창');
  }
);

test.each([
  ['shell_busy', '작업이나 입력', '작업 중이면 마친 뒤'],
  ['state_changed', '상태가 바뀌었습니다', '작업 중이면 마친 뒤'],
  ['query_failed', '조회하지 못했습니다', 'Herdr 연결'],
  ['unsupported', '지원하지', '직접 확인'],
  ['confirmation_required', '닫기 확인', '직접 확인'],
  ['marker_mismatch', '실행 표지', '직접 확인'],
  ['identity_missing', 'released.json.pane_group', '직접 확인'],
  ['original_alive', '프로세스 그룹', '창을 닫아'],
  ['close_unconfirmed', '사라졌는지', '다음 점검'],
  ['unknown', '상태를 확인하지 못했습니다', '직접 확인']
])('explains a delayed window with cause %s', (cause, reason, action) => {
  const lines = priorWindowDelayLines({
    cause,
    pane_id: 'wX:pC1',
    window_name: '이전 창',
    missing: ['released.json.pane_group']
  });

  expect(lines[0]).toContain(reason);
  expect(lines[1]).toBe('이전 창');
  expect(lines[2]).toContain(action);
});

test('gives the default sentence for a cause no dictionary knows', () => {
  expect(failureCauseSentence('quickfix_landing_failed:mystery_token')).toBe(
    UNKNOWN_FAILURE_TEXT
  );
});

test('gives no sentence without a cause', () => {
  expect(failureCauseSentence(null)).toBe('');
});

test('reports no summary a classifier made from another code with a raw token', () => {
  const summary = reportedFailureSummary(
    '원격 base 브랜치를 fetch하지 못했습니다. (foreign_path)',
    'quickfix_landing_failed:script_failed'
  );

  expect(summary).toBe('');
});

test('reports the script output a failure record carries', () => {
  const summary = reportedFailureSummary(
    '  Error: deploy target missing  ',
    'script_failed'
  );

  expect(summary).toBe('Error: deploy target missing');
});

describe('resumeRefusalSentence (UI-npf7)', () => {
  test.each([
    'stop_changed',
    'grant_not_accepted',
    'already_resumed',
    'continuation_source_stale',
    'conversation_live',
    'owner_mismatch',
    'prerequisite_unmet',
    'hub_blocker_unconfirmed',
    'hub_window_closing',
    'discard_in_progress',
    'human_wait',
    'worktree_missing',
    'worktree_unowned',
    'worktree_branch_unreadable',
    'worktree_branch_mismatch',
    'resume_reserved',
    'reservation_failed',
    'no_attachment',
    'error',
    'awaiting_user',
    'external_wait',
    'worker_ineligible',
    'git_error',
    'not_resumable',
    'hub_owner_unconfirmed',
    'other_operation',
    'observe_only',
    'session_unconfirmed',
    'awaiting_quiescence',
    'user_typing',
    'record_changed',
    'unconfirmed',
    'reconcile_request',
    'refused',
    'target_changed',
    'recovery_requires_inquiry',
    'original_conversation_missing',
    'worker_continuity_unconfirmed',
    'resume_unconfirmed',
    'exec_override_refused',
    'withdrawn',
    'bd_snapshot_failed',
    'not_ready:closed',
    'session_owned',
    'session_owner_unobservable',
    'bead_running',
    'serial_lane_invalid',
    'landing_deploy_wait',
    'prior_claude_account_unrecorded',
    'prior_session_unavailable',
    'continuation_settings_changed',
    'continuation_decision_stale',
    'worker_decision_unconfirmed',
    'provider_gate',
    'claim_cancelled',
    'bead_claim_failed',
    'session_launch_failed:new_session'
  ])('says %s in words of its own', (reason) => {
    const sentence = resumeRefusalSentence(reason, '이어하기');

    expect(Object.hasOwn(RESUME_REFUSALS, reason.split(':')[0])).toBe(true);
    expect(sentence).not.toMatch(/[a-z]+_[a-z]+|이어하기 거부/);
    for (const part of reason.split(':')) {
      expect(sentence).not.toContain(part);
    }
  });

  test('adds what to do next to a refusal it has no words for', () => {
    const sentence = resumeRefusalSentence('no_session_id', '이어하기');

    expect(sentence).toBe(
      '이어하기 거부: no_session_id — 다시 시도하거나 세션에서 이어가 주세요'
    );
  });
});
