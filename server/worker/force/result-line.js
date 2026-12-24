/**
 * The one sentence a card shows for a forced request (worker-force-api spec
 * §4). The server writes it, so a button, the 강제 조작 창 and both tabs say the
 * same thing and no screen judges the steps again.
 *
 * @import { ForceRequestRecord } from './records.js'
 */

/** @type {Readonly<Record<string, string>>} */
const DONE_WORDS = Object.freeze({
  'attempt.end': '시도를 닫았습니다',
  'attempt.discard': '폐기했습니다',
  'bead.clear': 'Worker 기록을 모두 치웠습니다',
  'bead.pass': '이 Bead만 통과로 확정했습니다',
  'bead.fail': '이 Bead만 실패로 확정했습니다',
  'bead.skip': '이 Bead만 건너뛰었습니다',
  'queue_entry.remove': '자리에서 뺐습니다',
  'provider_hold.release': '공급자 보류를 풀었습니다',
  'review_hold.release': '이 커밋의 리뷰 조건을 넘겼습니다',
  'pr_wait.merge': '머지했습니다',
  'pr_wait.settle': '완료로 내렸습니다',
  'pr_wait.remove': '행을 뺐습니다',
  'repo_operation.pass': '통과로 확정했습니다',
  'repo_operation.fail': '실패로 확정했습니다',
  'repo_operation.skip': '건너뛰었습니다',
  'repo_operation.cancel': '작업을 끝냈습니다',
  'cleanup.run': '정리를 마쳤습니다',
  'cleanup.skip': '남은 정리를 건너뛰고 완료로 내렸습니다',
  'discard.abandon': '폐기를 포기했습니다',
  'discard.finish': '폐기를 마쳤습니다',
  'conversation.settle': '대화 기록을 정산했습니다',
  'external_wait.end': '대기를 끝냈습니다',
  'queue.patch': '값을 바꿨습니다'
});

/** @type {Readonly<Record<string, string>>} */
const CUT_WORDS = Object.freeze({
  verify: '검증을',
  deploy: '배포를',
  job: '일회성 작업을'
});

/** What a request that only set something going says. */
const STARTED_WORDS = '시작했습니다';

/**
 * @param {ForceRequestRecord} record
 * @returns {string}
 */
export function resultLine(record) {
  const notes = record.notes ?? [];
  if (record.outcome === 'queued') {
    return record.waiting_for?.own
      ? '차례가 오면 실행'
      : record.waiting_for?.unconfirmed
        ? '앞선 작업의 종료가 확인되면 실행'
        : '앞선 작업이 끝나면 실행';
  }
  if (record.outcome === 'failed') {
    const { step, reason } = record.failure ?? {
      step: 'request',
      reason: 'unknown'
    };
    return ['실패', step, reason, ...notes].join(' · ');
  }
  // A row taken down without a confirmed merge is not finished, and its note
  // says what happened instead.
  const unproven = record.steps.some(
    (step) => step.step === 'confirm:landing' && step.result === 'unconfirmed'
  );
  const done =
    record.outcome === 'started'
      ? STARTED_WORDS
      : unproven
        ? ''
        : (DONE_WORDS[`${record.target.kind}.${record.action}`] ?? '');
  const attempts = record.steps.filter((step) => step.data?.ended === true);
  const cut = record.steps.find((step) => step.step.startsWith('interrupt:'))
    ?.data?.cut;
  const ended = [
    attempts.length > 0 ? `시도 ${attempts.length}개를` : '',
    CUT_WORDS[String(cut)] ?? ''
  ]
    .filter(Boolean)
    .map((what) => `실행 중이던 ${what} 끝내고`);
  const sentence = [...ended, done].filter(Boolean).join(' ');
  return [sentence, ...notes].filter(Boolean).join(' · ') || '처리했습니다';
}
